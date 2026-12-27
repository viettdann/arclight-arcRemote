import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILE_TEXT_MAX_BYTES, FILES_DIR_MAX_ENTRIES, FILES_ZIP_MAX_BYTES } from '@arcremote/shared/api';
import {
  createProjectEntry,
  deleteProjectEntry,
  downloadProjectPath,
  listProjectDir,
  moveProjectEntry,
  openProjectImage,
  openProjectPageFile,
  ProjectFileError,
  readProjectTextFile,
  resolveProjectPath,
  saveProjectUpload,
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

/** An upload of `text`; `size` and `end` let a test claim more bytes than arrive, or break the connection. */
function upload(text: string, options: { size?: number; overwrite?: boolean; end?: 'close' | 'error' } = {}) {
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
    },
    pull(controller) {
      if (options.end === 'error') controller.error(new Error('aborted'));
      else controller.close();
    },
  });
  return { body, size: options.size ?? bytes.byteLength, overwrite: options.overwrite ?? false };
}

test('no write reaches outside the project through .., a linked folder, or the project folder itself', async () => {
  const { project, outside } = fixture();
  symlinkSync(outside, join(project, 'leakdir'));
  for (const path of ['../outside/new.txt', 'leakdir/new.txt']) {
    expect(await codeOf(createProjectEntry(project, path, 'file'))).toBe('path_outside_project');
    expect(await codeOf(moveProjectEntry(project, 'src/a.ts', path))).toBe('path_outside_project');
    expect(await codeOf(saveProjectUpload(project, path, upload('x')))).toBe('path_outside_project');
  }
  expect(await codeOf(deleteProjectEntry(project, 'leakdir/secret.txt'))).toBe('path_outside_project');
  expect(await codeOf(moveProjectEntry(project, 'leakdir/secret.txt', 'stolen.txt'))).toBe('path_outside_project');
  for (const path of ['', '.', 'src/..']) expect(await codeOf(deleteProjectEntry(project, path))).toBe('invalid_path');
  expect(readdirSync(outside)).toEqual(['secret.txt']);
  expect(existsSync(join(project, 'src', 'a.ts'))).toBe(true);
});

test('deleting or renaming a symlink leaves what it points at alone', async () => {
  const { project, outside } = fixture();
  symlinkSync(outside, join(project, 'leakdir'));
  symlinkSync(outside, join(project, 'src', 'nested'));
  await moveProjectEntry(project, 'leakdir', 'renamed');
  expect(lstatSync(join(project, 'renamed')).isSymbolicLink()).toBe(true);
  await deleteProjectEntry(project, 'renamed');
  await deleteProjectEntry(project, 'src');
  expect(readdirSync(project)).toEqual([]);
  expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret');
});

test('creating or moving onto a taken name is refused and keeps both files', async () => {
  const { project } = fixture();
  writeFileSync(join(project, 'b.ts'), 'b');
  expect(await codeOf(createProjectEntry(project, 'b.ts', 'file'))).toBe('file_exists');
  expect(await codeOf(createProjectEntry(project, 'src', 'dir'))).toBe('file_exists');
  expect(await codeOf(moveProjectEntry(project, 'src/a.ts', 'b.ts'))).toBe('file_exists');
  expect(readFileSync(join(project, 'b.ts'), 'utf8')).toBe('b');
  expect(existsSync(join(project, 'src', 'a.ts'))).toBe(true);
});

test('a folder moves with its content, but never into itself or from a missing path', async () => {
  const { project } = fixture();
  await createProjectEntry(project, 'lib', 'dir');
  expect(await codeOf(moveProjectEntry(project, 'src', 'src/inner'))).toBe('cannot_move');
  expect(await codeOf(moveProjectEntry(project, 'gone', 'here'))).toBe('file_not_found');
  await moveProjectEntry(project, 'src', 'lib/src');
  expect(readFileSync(join(project, 'lib', 'src', 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
});

test('an upload that breaks off or falls short keeps the file it would replace and leaves nothing behind', async () => {
  const { project } = fixture();
  const before = readFileSync(join(project, 'src', 'a.ts'), 'utf8');
  const broken = [upload('partial', { overwrite: true, end: 'error' }), upload('short', { overwrite: true, size: 99 })];
  for (const body of broken) {
    expect(await codeOf(saveProjectUpload(project, 'src/a.ts', body))).toBe('upload_incomplete');
  }
  expect(await codeOf(saveProjectUpload(project, 'src/new.ts', upload('longer', { size: 2 })))).toBe(
    'upload_incomplete',
  );
  expect(readFileSync(join(project, 'src', 'a.ts'), 'utf8')).toBe(before);
  expect(readdirSync(join(project, 'src'))).toEqual(['a.ts']);
});

test('an upload replaces a file only when told to, keeping its mode and the link that led to it', async () => {
  const { project } = fixture();
  const script = join(project, 'src', 'a.ts');
  chmodSync(script, 0o755);
  symlinkSync(script, join(project, 'link.ts'));
  expect(await codeOf(saveProjectUpload(project, 'src/a.ts', upload('new')))).toBe('file_exists');
  await saveProjectUpload(project, 'link.ts', upload('new', { overwrite: true }));
  expect(readFileSync(script, 'utf8')).toBe('new');
  expect(statSync(script).mode & 0o777).toBe(0o755);
  expect(lstatSync(join(project, 'link.ts')).isSymbolicLink()).toBe(true);
  expect(await codeOf(saveProjectUpload(project, 'src', upload('x', { overwrite: true })))).toBe('not_a_file');
});

test('a name taken while the upload was still arriving is not overwritten', async () => {
  const { project } = fixture();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      writeFileSync(join(project, 'late.txt'), 'agent');
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    },
  });
  expect(await codeOf(saveProjectUpload(project, 'late.txt', { body, size: 1, overwrite: false }))).toBe('file_exists');
  expect(readFileSync(join(project, 'late.txt'), 'utf8')).toBe('agent');
});

test('an upload still arriving is not listed as a file of the project', async () => {
  const { project } = fixture();
  const arriving = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await arriving.promise;
      controller.enqueue(new Uint8Array([1]));
      controller.close();
    },
  });
  const saved = saveProjectUpload(project, 'big.bin', { body, size: 1, overwrite: false });
  while (readdirSync(project).length < 2) await Bun.sleep(1);
  expect((await listProjectDir(project, '')).entries.map((entry) => entry.name)).toEqual(['src']);
  arriving.resolve();
  await saved;
  expect((await listProjectDir(project, '')).entries.map((entry) => entry.name)).toEqual(['src', 'big.bin']);
});

test('an empty file uploads, with or without a body stream', async () => {
  const { project } = fixture();
  await saveProjectUpload(project, 'empty.txt', { body: null, size: 0, overwrite: false });
  expect(statSync(join(project, 'empty.txt')).size).toBe(0);
});
