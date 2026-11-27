// Names are the `<basename>` of each single-file `--asset` the release build passes.
import { chmod, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { arcremoteIsRelease } from './version';

export const EMBEDDED_CLAUDE_MANIFEST = 'claude-manifest.json';
export const EMBEDDED_INSTALL_SCRIPT = 'install.sh';

// A source run embeds nothing, so `install-script` prints the checkout's copy; the Claude manifest has no such fallback.
const SOURCE_INSTALL_SCRIPT = join(import.meta.dir, '..', 'release', 'install.sh');

export async function embeddedText(name: string, files?: readonly Blob[]): Promise<string | null> {
  const blob = (files ?? Bun.embeddedFiles).find((f) => (f as Blob & { name: string }).name === name);
  if (blob) return await blob.text();
  if (name === EMBEDDED_INSTALL_SCRIPT && !arcremoteIsRelease && files === undefined) {
    const file = Bun.file(SOURCE_INSTALL_SCRIPT);
    if (await file.exists()) return await file.text();
  }
  return null;
}

/** Keeps `install.sh` next to the binary at this release's version; true when it was written. */
export async function syncInstallScript(
  execPath: string,
  files: readonly Blob[] = Bun.embeddedFiles,
): Promise<boolean> {
  const blob = files.find((f) => (f as Blob & { name: string }).name === EMBEDDED_INSTALL_SCRIPT);
  if (!blob) return false;
  const target = join(dirname(execPath), 'install.sh');
  const bytes = Buffer.from(await blob.arrayBuffer());
  const current = Bun.file(target);
  if ((await current.exists()) && bytes.equals(Buffer.from(await current.arrayBuffer()))) return false;
  const staged = `${target}.new`;
  await Bun.write(staged, bytes);
  await chmod(staged, 0o755);
  await rename(staged, target);
  return true;
}
