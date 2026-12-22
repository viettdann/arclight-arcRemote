import type { GitStatusResponse } from '@arcremote/shared/api';

export type GitMark = 'new' | 'modified' | 'conflict';

const MARK_RANK: Record<GitMark, number> = { new: 0, modified: 1, conflict: 2 };

function gitMarkOf({ index, worktree }: GitStatusResponse['files'][number]): GitMark {
  const xy = index + worktree;
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'conflict';
  // `.A` is a file added with intent-to-add; `AD` was staged, then deleted.
  return xy === '??' || xy === 'A.' || xy === 'AM' || xy === '.A' ? 'new' : 'modified';
}

/** Marks by path from the project folder, for each changed file and every folder above it; a folder takes its most pressing mark. */
export function gitMarksByPath(status: GitStatusResponse | undefined): ReadonlyMap<string, GitMark> {
  const marks = new Map<string, GitMark>();
  // Without a prefix the project may sit in a subfolder, where root paths would mark the wrong files.
  if (status?.prefix === undefined) return marks;
  for (const file of status.files) {
    if (!file.path.startsWith(status.prefix)) continue;
    const mark = gitMarkOf(file);
    // An untracked nested repository is listed as a folder, with a trailing slash.
    let path = file.path.slice(status.prefix.length).replace(/\/$/, '');
    while (path !== '') {
      const current = marks.get(path);
      if (current === undefined || MARK_RANK[mark] > MARK_RANK[current]) marks.set(path, mark);
      path = path.slice(0, Math.max(0, path.lastIndexOf('/')));
    }
  }
  return marks;
}
