import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ARCREMOTE_TARGETS, ArcremoteManifest, type ArcremoteTarget } from '@arcremote/shared/release';

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest('hex');
}

export interface ReleaseTargetView {
  target: ArcremoteTarget;
  file: string;
  size: number;
  sha256: string;
  status: 'ok' | 'missing' | 'size_mismatch' | 'checksum_mismatch';
  actual_size: number | null;
  actual_sha256: string | null;
}

export interface ReleasesView {
  configured: boolean;
  manifest: 'ok' | 'missing' | 'invalid';
  version: string | null;
  checked_at: string;
  targets: ReleaseTargetView[];
}

type ManifestRead = { status: 'ok'; manifest: ArcremoteManifest } | { status: 'missing' | 'invalid' };

async function loadManifest(dir: string): Promise<ManifestRead> {
  let text: string;
  try {
    text = await readFile(join(dir, 'manifest.json'), 'utf8');
  } catch (err) {
    return { status: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  try {
    const parsed = ArcremoteManifest.safeParse(JSON.parse(text));
    return parsed.success ? { status: 'ok', manifest: parsed.data } : { status: 'invalid' };
  } catch {
    return { status: 'invalid' };
  }
}

type CacheEntry = { mtimeMs: number; size: number; hash: Promise<string> };
type Entry = NonNullable<ArcremoteManifest['targets'][ArcremoteTarget]>;

export class ReleaseCatalog {
  readonly dir: string | undefined;
  private readonly hashFile: (path: string) => Promise<string>;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(dir: string | undefined, opts?: { hashFile?: (path: string) => Promise<string> }) {
    this.dir = dir;
    this.hashFile = opts?.hashFile ?? sha256File;
  }

  async verify(): Promise<ReleasesView> {
    return (await this.check()).view;
  }

  /** The manifest limited to targets whose tarball matches size and sha256; null when there is no readable manifest. */
  async servable(): Promise<ArcremoteManifest | null> {
    const { view, manifest } = await this.check();
    if (manifest === null) return null;
    const targets: ArcremoteManifest['targets'] = {};
    for (const t of view.targets) if (t.status === 'ok') targets[t.target] = manifest.targets[t.target];
    return { version: manifest.version, targets };
  }

  private async check(): Promise<{ view: ReleasesView; manifest: ArcremoteManifest | null }> {
    const checked_at = new Date().toISOString();
    const dir = this.dir;
    if (dir === undefined) {
      return {
        view: { configured: false, manifest: 'missing', version: null, checked_at, targets: [] },
        manifest: null,
      };
    }
    const read = await loadManifest(dir);
    if (read.status !== 'ok') {
      return {
        view: { configured: true, manifest: read.status, version: null, checked_at, targets: [] },
        manifest: null,
      };
    }
    const { manifest } = read;
    const listed = ARCREMOTE_TARGETS.flatMap((target) => {
      const entry = manifest.targets[target];
      return entry ? [{ target, entry }] : [];
    });
    const targets = await Promise.all(listed.map(({ target, entry }) => this.checkTarget(dir, target, entry)));
    return { view: { configured: true, manifest: 'ok', version: manifest.version, checked_at, targets }, manifest };
  }

  private async checkTarget(dir: string, target: ArcremoteTarget, entry: Entry): Promise<ReleaseTargetView> {
    const base = { target, file: entry.file, size: entry.size, sha256: entry.sha256 };
    const missing: ReleaseTargetView = { ...base, status: 'missing', actual_size: null, actual_sha256: null };
    // Never read outside the releases dir, whatever the manifest says.
    if (entry.file.includes('/') || entry.file.includes('\\') || entry.file.includes('..')) return missing;
    const path = join(dir, entry.file);
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(path);
    } catch {
      return missing;
    }
    if (!st.isFile()) return missing;
    if (st.size !== entry.size) return { ...base, status: 'size_mismatch', actual_size: st.size, actual_sha256: null };
    let actual: string;
    try {
      actual = await this.hashOnce(path, st.mtimeMs, st.size);
    } catch {
      return missing;
    }
    const status = actual === entry.sha256 ? 'ok' : 'checksum_mismatch';
    return { ...base, status, actual_size: st.size, actual_sha256: actual };
  }

  private hashOnce(path: string, mtimeMs: number, size: number): Promise<string> {
    const cached = this.cache.get(path);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.hash;
    // Set synchronously so a concurrent verify() reuses this promise instead of hashing again.
    const hash = this.hashFile(path);
    const entry: CacheEntry = { mtimeMs, size, hash };
    this.cache.set(path, entry);
    hash.catch(() => {
      // Drop the failure so the next verify() retries, unless a newer hash already replaced it.
      if (this.cache.get(path) === entry) this.cache.delete(path);
    });
    return hash;
  }
}
