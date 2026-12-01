import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  ArcremoteManifest,
  isArcremoteTarget,
  isReleaseVersion,
  type UpdateArcremoteErrorCode,
} from '@arcremote/shared/release';
import { arcremoteTarget } from './version';

export interface ApplyUpdateOptions {
  /** Origin of the server that serves `/arcremote/manifest.json` and `/arcremote/download/`. */
  serverUrl: string;
  execPath: string;
  currentVersion: string;
  fetch?: typeof fetch;
  manifestTimeoutMs?: number;
  downloadTimeoutMs?: number;
}

export type ApplyUpdateResult =
  | { ok: true; version: string }
  | { ok: false; code: Exclude<UpdateArcremoteErrorCode, 'not_supervised'>; message: string };

type Failure = Extract<ApplyUpdateResult, { ok: false }>;

function fail(code: Failure['code'], message: string): Failure {
  return { ok: false, code, message };
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Fetches and validates `${urlBase}/manifest.json`; any failure is `download_failed`. */
async function fetchManifest(
  opts: ApplyUpdateOptions,
  urlBase: string,
): Promise<{ ok: true; manifest: ArcremoteManifest } | Failure> {
  const doFetch = opts.fetch ?? fetch;
  try {
    const res = await doFetch(`${urlBase}/manifest.json`, {
      signal: AbortSignal.timeout(opts.manifestTimeoutMs ?? 30_000),
    });
    if (!res.ok) return fail('download_failed', `manifest request failed: HTTP ${res.status}`);
    return { ok: true, manifest: ArcremoteManifest.parse(await res.json()) };
  } catch (e) {
    return fail('download_failed', `manifest request failed: ${describe(e)}`);
  }
}

/** Installs the binary and install.sh; a failure before the rename leaves both as they were. */
export async function applyUpdate(opts: ApplyUpdateOptions): Promise<ApplyUpdateResult> {
  const urlBase = `${opts.serverUrl.replace(/\/+$/, '')}/arcremote`;
  const fetched = await fetchManifest(opts, urlBase);
  if (!fetched.ok) return fetched;
  const { manifest } = fetched;
  if (isReleaseVersion(opts.currentVersion) && Bun.semver.order(manifest.version, opts.currentVersion) <= 0) {
    return fail('up_to_date', `arcremote ${opts.currentVersion} is already the latest (${manifest.version})`);
  }
  return installArcremoteRelease(opts, urlBase, manifest);
}

/** Installs this platform's build of `manifest` from `${urlBase}/download/` with its install.sh, under the update lock. */
export async function installArcremoteRelease(
  opts: ApplyUpdateOptions,
  urlBase: string,
  manifest: ArcremoteManifest,
): Promise<ApplyUpdateResult> {
  const lock = join(dirname(opts.execPath), UPDATE_LOCK);
  let locked: boolean;
  try {
    locked = takeUpdateLock(lock);
  } catch (e) {
    return fail('download_failed', `cannot take ${lock}: ${describe(e)}`);
  }
  if (!locked) return fail('update_in_progress', `another update is running (${lock})`);
  try {
    return await installLocked(opts, urlBase, manifest);
  } finally {
    rmSync(lock, { force: true });
  }
}

// install.sh takes the same file in download(), so this process and install.sh never replace the binary at once.
const UPDATE_LOCK = 'update.lock';

/** Creates `path` holding this pid, taking over a lock whose pid no longer runs; false while another process holds it. */
function takeUpdateLock(path: string): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, `${process.pid}\n`, { flag: 'wx' });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    const holder = Number.parseInt(text, 10);
    // An empty file is a holder that has created it but not written its pid yet.
    if (!Number.isInteger(holder) || holder <= 0 || processRuns(holder)) return false;
    rmSync(path, { force: true });
  }
  return false;
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function installLocked(
  opts: ApplyUpdateOptions,
  urlBase: string,
  manifest: ArcremoteManifest,
): Promise<ApplyUpdateResult> {
  const target = arcremoteTarget;
  const entry = isArcremoteTarget(target) ? manifest.targets[target] : undefined;
  if (entry === undefined) return fail('no_target', `release ${manifest.version} has no build for ${target}`);

  const tarball = `${opts.execPath}.new.tar.gz`;
  const script = join(dirname(opts.execPath), 'install.sh');
  const stagedScript = `${script}.new`;
  let tmpDir: string | undefined;
  try {
    const failure = await download(
      opts.fetch ?? fetch,
      `${urlBase}/download/${entry.file}`,
      tarball,
      entry,
      opts.downloadTimeoutMs ?? 600_000,
    );
    if (failure) return failure;
    // Next to execPath so the final rename stays on one filesystem.
    tmpDir = mkdtempSync(`${opts.execPath}.new-`);
    const extracted = await extractArcremote(tarball, tmpDir);
    if (typeof extracted !== 'string') return extracted;
    chmodSync(extracted, 0o755);
    fsyncPath(extracted);
    const text = await scriptFrom(extracted);
    if (typeof text !== 'string') return text;
    const refused = await checkUpgrade(extracted);
    if (refused) return refused;
    writeFileSync(stagedScript, text);
    chmodSync(stagedScript, 0o755);
    fsyncPath(stagedScript);
    keepPreviousArcremote(opts.execPath);
    renameSync(extracted, opts.execPath);
    try {
      renameSync(stagedScript, script);
    } catch (e) {
      // The new binary rewrites install.sh when it starts.
      console.warn(`arcremote: could not replace install.sh: ${describe(e)}`);
    }
  } catch (e) {
    return fail('download_failed', `installing the update failed: ${describe(e)}`);
  } finally {
    rmSync(tarball, { force: true });
    rmSync(stagedScript, { force: true });
    if (tmpDir !== undefined) rmSync(tmpDir, { recursive: true, force: true });
  }
  return { ok: true, version: manifest.version };
}

// Same names as install.sh `run`, which restores `arcremote.prev` after repeated failed starts; rename both together.
const ARCREMOTE_PREVIOUS_SUFFIX = '.prev';
const ARCREMOTE_HEALTHY_FILE = 'arcremote.healthy';
const ARCREMOTE_BAD_FILE = 'arcremote.bad';
const ARCREMOTE_START_ATTEMPTS_FILE = 'start-attempts';

/** Keeps the installed binary as `<execPath>.prev` and restarts the failed-start count for the one replacing it. */
export function keepPreviousArcremote(execPath: string): void {
  const previous = `${execPath}${ARCREMOTE_PREVIOUS_SUFFIX}`;
  rmSync(previous, { force: true });
  try {
    linkSync(execPath, previous);
  } catch (e) {
    try {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') copyFileSync(execPath, previous);
    } catch (copyError) {
      console.warn(`arcremote: no rollback binary kept: ${describe(copyError)}`);
    }
  }
  rmSync(join(dirname(execPath), ARCREMOTE_START_ATTEMPTS_FILE), { force: true });
}

/** Records that this binary started, so install.sh stops counting it toward a rollback. */
export function markArcremoteHealthy(execPath: string, version: string): void {
  const dir = dirname(execPath);
  writeFileSync(join(dir, ARCREMOTE_HEALTHY_FILE), `${version}\n`);
  if (readKnownBadArcremote(execPath) === version) rmSync(join(dir, ARCREMOTE_BAD_FILE), { force: true });
}

/** The version install.sh last rolled back from, or null. */
export function readKnownBadArcremote(execPath: string): string | null {
  try {
    return readFileSync(join(dirname(execPath), ARCREMOTE_BAD_FILE), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function fsyncPath(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The install.sh embedded in `binary`, as printed by its `install-script` command. */
export async function scriptFrom(binary: string): Promise<string | Failure> {
  const proc = Bun.spawn([binary, 'install-script'], { stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 || stdout === '')
    return fail('download_failed', `new binary could not print install.sh: ${stderr.trim() || `exit ${code}`}`);
  return stdout;
}

/** Runs `binary check-upgrade` against this machine's DB; a non-zero exit refuses the update. */
async function checkUpgrade(binary: string): Promise<Failure | null> {
  const proc = Bun.spawn([binary, 'check-upgrade'], { stdout: 'pipe', stderr: 'pipe' });
  const [, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return code === 0 ? null : fail('upgrade_refused', stderr.trim() || `exit ${code}`);
}

const ARCREMOTE_MEMBER = 'arcremote/arcremote';

/** Extracts only the arcremote binary from a release tarball; returns its path or a failure. */
export async function extractArcremote(tarball: string, dir: string): Promise<string | Failure> {
  const proc = Bun.spawn(['tar', '-xzf', tarball, '-C', dir, ARCREMOTE_MEMBER], { stdout: 'ignore', stderr: 'pipe' });
  const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0)
    return fail(
      'download_failed',
      `could not extract ${ARCREMOTE_MEMBER} from the release archive: ${stderr.trim() || `tar exit ${code}`}`,
    );
  const path = join(dir, ARCREMOTE_MEMBER);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile())
    return fail('download_failed', `release archive has no ${ARCREMOTE_MEMBER}`);
  return path;
}

/** Streams the tarball to `path`; returns a failure, or null once size and sha256 match. */
export async function download(
  doFetch: typeof fetch,
  url: string,
  path: string,
  expected: { sha256: string; size: number },
  timeoutMs: number,
): Promise<Failure | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  const hasher = new Bun.CryptoHasher('sha256');
  let size = 0;
  const file = await open(path, 'w');
  try {
    let res: Response;
    try {
      res = await doFetch(url, { signal });
      if (!res.ok) return fail('download_failed', `download failed: HTTP ${res.status}`);
      if (res.body === null) return fail('download_failed', 'download failed: empty response');
      for await (const chunk of res.body) {
        hasher.update(chunk);
        size += chunk.byteLength;
        await file.write(chunk);
      }
    } catch (e) {
      return fail('download_failed', `download failed: ${describe(e)}`);
    }
  } finally {
    await file.close();
  }
  if (size !== expected.size) return fail('size_mismatch', `downloaded ${size} bytes, expected ${expected.size}`);
  if (hasher.digest('hex') !== expected.sha256)
    return fail('checksum_mismatch', 'downloaded file does not match the manifest sha256');
  return null;
}
