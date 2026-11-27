import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/** A typed or pasted folder path, absolute or under `~`, resolved; null for any other relative path. */
export function resolveUserPath(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/')) return resolve(join(homedir(), trimmed.slice(2)));
  return isAbsolute(trimmed) ? resolve(trimmed) : null;
}
