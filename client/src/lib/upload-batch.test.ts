import { expect, test } from 'bun:test';
import { uploadBatchOfEntries, uploadBatchOfPicked } from './upload-batch';

const picked = (path: string) => {
  const file = new File([''], path.slice(path.lastIndexOf('/') + 1));
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
};

const fileEntry = (name: string) =>
  ({ name, isFile: true, file: (done: (file: File) => void) => done(new File([''], name)) }) as FileSystemFileEntry;

/** Answers like Chrome: at most 100 entries per `readEntries`, then an empty list. */
const dirEntry = (name: string, children: FileSystemEntry[]) =>
  ({
    name,
    isFile: false,
    createReader: () => {
      const left = [...children];
      return { readEntries: (done: (some: FileSystemEntry[]) => void) => done(left.splice(0, 100)) };
    },
  }) as unknown as FileSystemDirectoryEntry;

test('a picked folder lists its folders parents first and leaves out nested .git and node_modules', () => {
  const batch = uploadBatchOfPicked(
    ['app/src/lib/a.ts', 'app/node_modules/x/i.js', 'app/.git/HEAD', 'app/sub/.git'].map(picked),
  );
  expect(batch.files.map((file) => file.path)).toEqual(['app/src/lib/a.ts', 'app/sub/.git']);
  expect(batch.dirs).toEqual(['app', 'app/src', 'app/src/lib', 'app/sub']);
  expect(batch.skipped).toBe(true);
});

test('a folder chosen by name is uploaded even when it is a node_modules', () => {
  expect(uploadBatchOfPicked([picked('node_modules/x/i.js')])).toMatchObject({
    dirs: ['node_modules', 'node_modules/x'],
    skipped: false,
  });
});

test('a dropped folder of more than 100 files is read to the end, empty folders included', async () => {
  const many = Array.from({ length: 250 }, (_, i) => fileEntry(`f${i}`));
  const batch = await uploadBatchOfEntries([dirEntry('app', [...many, dirEntry('empty', []), dirEntry('.git', many)])]);
  expect(batch.files).toHaveLength(250);
  expect(batch.dirs).toEqual(['app', 'app/empty']);
  expect(batch.skipped).toBe(true);
});
