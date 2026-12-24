import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_TEXT_MAX_BYTES, FILES_DIR_MAX_ENTRIES, FILES_ZIP_MAX_BYTES } from '@arcremote/shared/api';
import {
  downloadProjectPath,
  listProjectDir,
  openProjectImage,
  openProjectPageFile,
  ProjectFileError,
  readProjectTextFile,
  resolveProjectPath,
} from '../src/project-files';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A project folder beside a sibling holding a secret, so an escape has something real to reach. */
function fixture(): { project: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'arcremote-files-'));
  dirs.push(base);
  const project = join(base, 'project');
  const outside = join(base, 'outside');
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  writeFileSync(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
  return { project, outside };
}

async function codeOf(run: Promise<unknown>): Promise<string> {
  try {
    await run;
  } catch (error) {
    if (error instanceof ProjectFileError) return error.code;
    throw error;
  }
  throw new Error('expected a ProjectFileError');
}

test('a path climbing out with .. is refused', async () => {
  const { project } = fixture();
  expect(await codeOf(readProjectTextFile(project, '../outside/secret.txt'))).toBe('path_outside_project');
  expect(await codeOf(listProjectDir(project, 'src/../..'))).toBe('path_outside_project');
});

test('an absolute path or a NUL byte is refused before touching the disk', async () => {
  const { project, outside } = fixture();
  expect(await codeOf(readProjectTextFile(project, join(outside, 'secret.txt')))).toBe('invalid_path');
  expect(await codeOf(readProjectTextFile(project, 'src/a.ts\0'))).toBe('invalid_path');
});

test('a symlink leading out of the project is refused, and listed as other', async () => {
  const { project, outside } = fixture();
  symlinkSync(join(outside, 'secret.txt'), join(project, 'leak.txt'));
  symlinkSync(outside, join(project, 'leakdir'));
  expect(await codeOf(readProjectTextFile(project, 'leak.txt'))).toBe('path_outside_project');
  expect(await codeOf(listProjectDir(project, 'leakdir'))).toBe('path_outside_project');
  const listing = await listProjectDir(project, '');
  expect(listing.entries.find((entry) => entry.name === 'leak.txt')?.kind).toBe('other');
  expect(listing.entries.find((entry) => entry.name === 'leakdir')?.kind).toBe('other');
});

test('a symlink inside the project resolves under the name the browser used', async () => {
  const { project } = fixture();
  symlinkSync(join(project, 'src'), join(project, 'linked'));
  expect(await resolveProjectPath(project, 'linked/a.ts')).toMatchObject({ relative: 'linked/a.ts' });
  expect((await listProjectDir(project, '')).entries.map((entry) => [entry.name, entry.kind])).toEqual([
    ['linked', 'dir'],
    ['src', 'dir'],
  ]);
});

test('a listing hides .git, puts folders first and stops at the entry cap', async () => {
  const { project } = fixture();
  mkdirSync(join(project, '.git'));
  for (let i = 0; i <= FILES_DIR_MAX_ENTRIES; i++) writeFileSync(join(project, `f${i}`), '');
  const listing = await listProjectDir(project, '');
  expect(listing.entries.some((entry) => entry.name === '.git')).toBe(false);
  expect(listing.entries[0]).toMatchObject({ name: 'src', kind: 'dir' });
  expect(listing.entries).toHaveLength(FILES_DIR_MAX_ENTRIES);
  expect(listing.truncated).toBe(true);
});

test('text past the cap, binary bytes and invalid UTF-8 are refused with their own codes', async () => {
  const { project } = fixture();
  writeFileSync(join(project, 'big.txt'), 'x'.repeat(FILE_TEXT_MAX_BYTES + 1));
  writeFileSync(join(project, 'nul.bin'), new Uint8Array([0x61, 0, 0x62]));
  writeFileSync(join(project, 'latin1.txt'), new Uint8Array([0xe9]));
  expect(await codeOf(readProjectTextFile(project, 'big.txt'))).toBe('file_too_large');
  expect(await codeOf(readProjectTextFile(project, 'nul.bin'))).toBe('binary_file');
  expect(await codeOf(readProjectTextFile(project, 'latin1.txt'))).toBe('binary_file');
  expect(await codeOf(readProjectTextFile(project, 'src'))).toBe('not_a_file');
});

test('raw bytes are served only for image extensions, with the type set from the extension', async () => {
  const { project } = fixture();
  writeFileSync(join(project, 'page.html'), '<script>alert(1)</script>');
  writeFileSync(join(project, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  expect(await codeOf(openProjectImage(project, 'page.html'))).toBe('unsupported_file');
  const res = await openProjectImage(project, 'logo.svg');
  expect(res.headers.get('content-type')).toBe('image/svg+xml');
  expect(await res.text()).toContain('<svg');
});

test('a page file is served even where the image route refuses it, but never from outside the project', async () => {
  const { project } = fixture();
  writeFileSync(join(project, 'page.html'), '<script>alert(1)</script>');
  expect(await (await openProjectPageFile(project, 'page.html')).text()).toContain('<script>');
  expect(await codeOf(openProjectPageFile(project, '../outside/secret.txt'))).toBe('path_outside_project');
  symlinkSync(join(project, '..', 'outside', 'secret.txt'), join(project, 'secret.txt'));
  expect(await codeOf(openProjectPageFile(project, 'secret.txt'))).toBe('path_outside_project');
});

/** Extracts with the system's unzip, so the archive is checked by a reader this code did not write. */
async function unzipped(res: Response): Promise<{ dir: string; names: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), 'arcremote-unzip-'));
  dirs.push(dir);
  const archive = join(dir, 'out.zip');
  await Bun.write(archive, res);
  const test = Bun.spawnSync(['unzip', '-tq', archive]);
  expect(test.stderr.toString()).toBe('');
  expect(test.exitCode).toBe(0);
  const list = Bun.spawnSync(['unzip', '-Z1', archive]);
  Bun.spawnSync(['unzip', '-q', archive, '-d', join(dir, 'x')]);
  return { dir: join(dir, 'x'), names: list.stdout.toString().trim().split('\n').sort() };
}

test('a folder downloads as a zip that extracts to its files, without .git, node_modules or links out', async () => {
  const { project, outside } = fixture();
  mkdirSync(join(project, '.git'));
  writeFileSync(join(project, '.git', 'HEAD'), 'ref');
  mkdirSync(join(project, 'node_modules', 'dep', 'node_modules', 'inner'), { recursive: true });
  writeFileSync(join(project, 'node_modules', 'dep', 'node_modules', 'inner', 'i.js'), 'i');
  mkdirSync(join(project, 'empty'));
  writeFileSync(join(project, 'src', 'tiếng việt.md'), '# xin chào\n'.repeat(1000));
  symlinkSync(join(outside, 'secret.txt'), join(project, 'src', 'leak.txt'));
  symlinkSync(outside, join(project, 'leakdir'));

  const res = await downloadProjectPath(project, '');
  expect(res.headers.get('content-disposition')).toBe(
    `attachment; filename="project.zip"; filename*=UTF-8''project.zip`,
  );
  const { dir, names } = await unzipped(res);
  expect(names).toEqual(['empty/', 'src/', 'src/a.ts', 'src/tiếng việt.md']);
  expect(readFileSync(join(dir, 'src', 'tiếng việt.md'), 'utf8')).toBe('# xin chào\n'.repeat(1000));

  // Asked for by name, node_modules keeps the nested node_modules its packages need.
  const deps = await unzipped(await downloadProjectPath(project, 'node_modules'));
  expect(deps.names).toContain('dep/node_modules/inner/i.js');
});

test('a folder past the zip size cap is refused before any byte streams', async () => {
  const { project } = fixture();
  // Sparse: the size counts toward the cap without filling the disk.
  writeFileSync(join(project, 'src', 'huge.bin'), '');
  truncateSync(join(project, 'src', 'huge.bin'), FILES_ZIP_MAX_BYTES + 1);
  expect(await codeOf(downloadProjectPath(project, 'src'))).toBe('folder_too_large');
});

test('a file downloads as an attachment under its own name, never a link out', async () => {
  const { project, outside } = fixture();
  symlinkSync(join(outside, 'secret.txt'), join(project, 'leak.txt'));
  expect(await codeOf(downloadProjectPath(project, 'leak.txt'))).toBe('path_outside_project');
  const res = await downloadProjectPath(project, 'src/a.ts');
  expect(res.headers.get('content-type')).toBe('application/octet-stream');
  expect(res.headers.get('content-disposition')).toBe(`attachment; filename="a.ts"; filename*=UTF-8''a.ts`);
  expect(await res.text()).toBe('export const a = 1;\n');
});
