/** Paths inside a project: relative to its folder, `/`-separated, `''` for the folder itself. */
export function joinPath(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

export function dirnameOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

export function nameOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function isAtOrUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/** Where `path` is once `from` became `to`; a path outside `from` is unchanged. */
export function movedPath(path: string, from: string, to: string): string {
  return isAtOrUnder(path, from) ? to + path.slice(from.length) : path;
}

/** Why a typed name cannot be one entry's name; the machine would read these as a path to somewhere else. */
export function projectEntryNameProblem(name: string): string | null {
  if (name.includes('/')) return 'A name cannot contain “/”.';
  if (name === '.' || name === '..') return `“${name}” already means a folder.`;
  return null;
}

/** The folders above `path`, outermost first. */
export function ancestorsOf(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** `paths` without those already inside another of them: moving or deleting the folder takes them along. */
export function topmostPaths(paths: Iterable<string>): string[] {
  const all = new Set(paths);
  return [...all].filter((path) => !ancestorsOf(path).some((dir) => all.has(dir)));
}
