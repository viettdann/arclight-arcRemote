import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listMatchingDirs, listProjectFiles, ripgrepAvailable } from '../src/ripgrep';

const noRipgrep = !(await ripgrepAvailable());
let root: string;
const freshRoots: string[] = [];

async function freshRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'arcremote-ripgrep-'));
  freshRoots.push(dir);
  return dir;
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'arcremote-ripgrep-'));
  // `work` holds only folders, so no file sits directly in it.
  await mkdir(join(root, 'work/repo-a/src'), { recursive: true });
  await writeFile(join(root, 'work/repo-a/src/main.ts'), '');
  await mkdir(join(root, 'other'), { recursive: true });
  await writeFile(join(root, 'other/needle.txt'), '');
  await writeFile(join(root, '.gitignore'), 'docs/\nnode_modules\n');
  await mkdir(join(root, 'docs/plans'), { recursive: true });
  await writeFile(join(root, 'docs/plans/search-plan.md'), '');
  await mkdir(join(root, 'docs/node_modules/pkg'), { recursive: true });
  await writeFile(join(root, 'docs/node_modules/pkg/search-plan.js'), '');
  await mkdir(join(root, 'node_modules/pkg'), { recursive: true });
  await writeFile(join(root, 'node_modules/pkg/search-plan.js'), '');
});

test.skipIf(noRipgrep)('a gitignored well-known folder is listed but node_modules stays out', async () => {
  const { files } = await listProjectFiles(root, 'searchplan');
  expect(files).toEqual(['docs/plans/search-plan.md']);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await Promise.all(freshRoots.map((dir) => rm(dir, { recursive: true, force: true })));
});

test.skipIf(noRipgrep)('a folder that only holds folders is found', async () => {
  const { dirs } = await listMatchingDirs(root, 'work');
  expect(dirs).toEqual(['work']);
});

test.skipIf(noRipgrep)('a hit only in a file name does not surface its folder', async () => {
  const { dirs } = await listMatchingDirs(root, 'needle');
  expect(dirs).toEqual([]);
});

test.skipIf(noRipgrep)('a file created during the reuse window appears once it ends', async () => {
  const dir = await freshRoot();
  try {
    expect((await listProjectFiles(dir, 'fresh')).files).toEqual([]);
    await writeFile(join(dir, 'fresh-file.ts'), '');
    expect((await listProjectFiles(dir, 'fresh')).files).toEqual([]);
    setSystemTime(new Date(Date.now() + 11_000));
    expect((await listProjectFiles(dir, 'fresh')).files).toEqual(['fresh-file.ts']);
  } finally {
    setSystemTime();
  }
});

test.skipIf(noRipgrep)('the reused listing matches the set the rg filter returned', async () => {
  const dir = await freshRoot();
  await mkdir(join(dir, 'src'));
  await mkdir(join(dir, 'lib'));
  await mkdir(join(dir, 'build'));
  await writeFile(join(dir, 'src/Main.ts'), '');
  await writeFile(join(dir, 'lib/x.ts'), '');
  await writeFile(join(dir, 'build/out.ts'), '');
  await writeFile(join(dir, '.gitignore'), 'build/\n');
  expect((await listProjectFiles(dir, 'SRCMAIN')).files).toEqual(['src/Main.ts']);
  expect((await listProjectFiles(dir, '.ts')).files.sort()).toEqual(['lib/x.ts', 'src/Main.ts']);
  expect((await listProjectFiles(dir, 'zzz')).files).toEqual([]);
  expect((await listProjectFiles(dir, '')).files.sort()).toEqual(['.gitignore', 'lib/x.ts', 'src/Main.ts']);
});

test.skipIf(noRipgrep)('aborting one caller leaves the shared walk to the other', async () => {
  const dir = await freshRoot();
  await writeFile(join(dir, 'shared-walk.ts'), '');
  const controller = new AbortController();
  const a = listProjectFiles(dir, 'shared', { signal: controller.signal });
  const b = listProjectFiles(dir, 'shared');
  controller.abort();
  expect(await a).toEqual({ files: [], truncated: false });
  expect((await b).files).toEqual(['shared-walk.ts']);
});
