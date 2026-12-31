import type { GitStatusResponse } from '@arcremote/shared/api';

export type GitMark = 'new' | 'modified' | 'conflict';

const MARK_RANK: Record<GitMark, number> = { new: 0, modified: 1, conflict: 2 };

export function gitMarkOf({ index, worktree }: GitStatusResponse['files'][number]): GitMark {
  const xy = index + worktree;
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict';
  // `.A` is a file added with intent-to-add; `AD` was staged, then deleted.
  return xy === '??' || xy === 'A.' || xy === 'AM' || xy === '.A' ? 'new' : 'modified';
}

/** A status path counted from the project folder; null when it lies outside, or an older arcremote sent no `prefix` to tell. */
export function pathInProject(prefix: string | undefined, path: string): string | null {
  return prefix !== undefined && path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** Marks by path from the project folder, for each changed file and every folder above it; a folder takes its most pressing mark. */
export function gitMarksByPath(status: GitStatusResponse | undefined): ReadonlyMap<string, GitMark> {
  const marks = new Map<string, GitMark>();
  for (const file of status?.files ?? []) {
    const inProject = pathInProject(status?.prefix, file.path);
    if (inProject === null) continue;
    const mark = gitMarkOf(file);
    // An untracked nested repository is listed as a folder, with a trailing slash.
    let path = inProject.replace(/\/$/, '');
    while (path !== '') {
      const current = marks.get(path);
      if (current === undefined || MARK_RANK[mark] > MARK_RANK[current]) marks.set(path, mark);
      path = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    }
  }
  return marks;
}
