import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_TEXT_MAX_BYTES, FILES_DIR_MAX_ENTRIES } from '@arcremote/shared/api';
import {
  listProjectDir,
  openProjectImage,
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
