import { describe, expect, test } from 'bun:test';
import { gitMarksByPath } from './git-marks';

const marks = (prefix: string | undefined, files: Record<string, string>) =>
  Object.fromEntries(
    gitMarksByPath({
      branch: 'main',
      upstream: null,
      ahead: 0,
      behind: 0,
      prefix,
      files: Object.entries(files).map(([path, xy]) => ({ path, index: xy[0] ?? '.', worktree: xy[1] ?? '.' })),
    }),
  );

describe('gitMarksByPath', () => {
  test('a change outside the project folder does not mark the same path inside it', () => {
    expect(marks('app/', { 'src/a.ts': '.M', 'app/lib/b.ts': '??' })).toEqual({ lib: 'new', 'lib/b.ts': 'new' });
  });

  test('marks nothing when an older arcremote does not say where the project sits', () => {
    expect(marks(undefined, { 'src/a.ts': '.M' })).toEqual({});
  });

  test('a folder keeps its most pressing mark whatever the order', () => {
    expect(marks('', { 'src/a.ts': 'UU', 'src/b.ts': '??', 'lib/c.ts': '??', 'lib/d.ts': '.M' })).toMatchObject({
      src: 'conflict',
      lib: 'modified',
    });
  });

  test('a deleted file, which has no row of its own, still marks its folder', () => {
    expect(marks('', { 'src/old/a.ts': '.D' })).toMatchObject({ src: 'modified', 'src/old': 'modified' });
  });

  test('marks an untracked nested repository by its folder', () => {
    expect(marks('', { 'vendor/tool/': '??' })).toEqual({ vendor: 'new', 'vendor/tool': 'new' });
  });
});
