import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listMatchingDirs, ripgrepAvailable } from '../src/ripgrep';

const noRipgrep = !(await ripgrepAvailable());
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'arcremote-ripgrep-'));
  // `work` holds only folders, so no file sits directly in it.
  await mkdir(join(root, 'work/repo-a/src'), { recursive: true });
  await writeFile(join(root, 'work/repo-a/src/main.ts'), '');
  await mkdir(join(root, 'other'), { recursive: true });
  await writeFile(join(root, 'other/needle.txt'), '');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

test.skipIf(noRipgrep)('a folder that only holds folders is found', async () => {
  const { dirs } = await listMatchingDirs(root, 'work');
  expect(dirs).toEqual(['work']);
});

test.skipIf(noRipgrep)('a hit only in a file name does not surface its folder', async () => {
  const { dirs } = await listMatchingDirs(root, 'needle');
  expect(dirs).toEqual([]);
});
