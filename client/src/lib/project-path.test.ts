import { expect, test } from 'bun:test';
import { movedPath, topmostPaths } from './project-path';

test('a picked folder covers what is picked inside it, but not a sibling sharing its name as a prefix', () => {
  expect(topmostPaths(['src/lib/a.ts', 'src', 'src/lib', 'src-old/b.ts'])).toEqual(['src', 'src-old/b.ts']);
});

test('moving a folder carries the paths under it and leaves lookalikes alone', () => {
  expect(movedPath('src/lib/a.ts', 'src/lib', 'docs/lib')).toBe('docs/lib/a.ts');
  expect(movedPath('src/lib2/a.ts', 'src/lib', 'docs/lib')).toBe('src/lib2/a.ts');
});
