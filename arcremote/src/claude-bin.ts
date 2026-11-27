import { chmod, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
// The SDK does not export ./package.json, so a relative path is the only typed import; bun build inlines it.
import sdkPackage from '../node_modules/@anthropic-ai/claude-agent-sdk/package.json' with { type: 'json' };

/** The Claude Code version bundled with the installed Agent SDK. */
export const sdkClaudeCodeVersion: string = sdkPackage.claudeCodeVersion;

export interface ClaudeManifest {
  version: string;
  platforms: Record<string, { binary: string; checksum: string; size: number }>;
}

export const CLAUDE_DOWNLOAD_BASE = 'https://downloads.claude.ai/claude-code-releases';

function claudeRuntimeDir(dataDir: string): string {
  return join(dataDir, 'runtime', 'claude');
}

export async function ensureClaudeBin(
  dataDir: string,
  manifest: ClaudeManifest,
  deps: { fetch?: typeof fetch; platform?: string; idleTimeoutMs?: number } = {},
): Promise<string> {
  const platform = deps.platform ?? `${process.platform}-${process.arch}`;
  const entry = manifest.platforms[platform];
  if (entry === undefined) {
    throw new Error(`arcremote-claude: Claude Code ${manifest.version} has no build for platform ${platform}`);
  }
  const { binary, checksum, size } = entry;
  const root = claudeRuntimeDir(dataDir);
  const versionDir = join(root, manifest.version);
  const cliPath = join(versionDir, binary);

  const existing = await stat(cliPath).catch(() => null);
  if (existing?.isFile() && existing.size === size) return cliPath;

  console.log(`arcremote: downloading Claude Code ${manifest.version} for ${platform}`);
  await mkdir(versionDir, { recursive: true });
  for (const name of await readdir(versionDir)) {
    if (name.startsWith(`${binary}.tmp.`)) await rm(join(versionDir, name), { force: true });
  }

  const url = `${CLAUDE_DOWNLOAD_BASE}/${manifest.version}/${platform}/${binary}`;
  const tmpPath = `${cliPath}.tmp.${process.pid}`;
  const idleMs = deps.idleTimeoutMs ?? 30_000;
  const controller = new AbortController();
  let idleFired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restartTimer = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idleFired = true;
      controller.abort();
    }, idleMs);
  };

  try {
    restartTimer();
    const res = await (deps.fetch ?? fetch)(url, { signal: controller.signal });
    restartTimer();
    if (!res.ok) throw new Error(`arcremote-claude: download failed: GET ${url} returned ${res.status}`);
    if (res.body === null) throw new Error(`arcremote-claude: download failed: GET ${url} returned no body`);

    const hasher = new Bun.CryptoHasher('sha256');
    let received = 0;
    const file = await open(tmpPath, 'w');
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        restartTimer();
        hasher.update(value);
        received += value.byteLength;
        await file.write(value);
      }
    } finally {
      await file.close();
    }

    if (received !== size)
      throw new Error(`arcremote-claude: download size mismatch: expected ${size} bytes, got ${received}`);
    const digest = hasher.digest('hex');
    if (digest !== checksum)
      throw new Error(`arcremote-claude: download checksum mismatch: expected ${checksum}, got ${digest}`);
    await chmod(tmpPath, 0o755);
    await rename(tmpPath, cliPath);
  } catch (err) {
    await rm(tmpPath, { force: true });
    if (idleFired) {
      throw new Error(`arcremote-claude: download from ${url} stalled: no data for ${idleMs / 1000}s`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  for (const name of await readdir(root)) {
    if (name !== manifest.version) await rm(join(root, name), { recursive: true, force: true });
  }
  return cliPath;
}
