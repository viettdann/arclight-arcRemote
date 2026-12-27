import { ancestorsOf, joinPath } from './project-path';

/** What one drop or pick uploads; every path is relative to the folder it goes to. */
export interface UploadBatch {
  files: { path: string; file: File }[];
  /** Folders to have in place first, each after the one holding it. */
  dirs: string[];
  /** Whether a `.git` or `node_modules` inside a chosen folder was left out, as a folder download does. */
  skipped: boolean;
}

const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

/** The files of an `<input type="file">`, with or without `webkitdirectory`. */
export function uploadBatchOfPicked(picked: Iterable<File>): UploadBatch {
  const files: UploadBatch['files'] = [];
  const dirs = new Set<string>();
  let skipped = false;
  for (const file of picked) {
    const path = file.webkitRelativePath || file.name;
    const above = ancestorsOf(path);
    // The chosen folder itself is wanted whatever its name; only what is nested in it is left out.
    if (above.slice(1).some((dir) => SKIPPED_DIRS.has(dir.slice(dir.lastIndexOf('/') + 1)))) {
      skipped = true;
      continue;
    }
    for (const dir of above) dirs.add(dir);
    files.push({ path, file });
  }
  return { files, dirs: [...dirs], skipped };
}

function fileOf(entry: FileSystemFileEntry): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function childrenOf(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader();
  const children: FileSystemEntry[] = [];
  for (;;) {
    // Chrome hands out 100 entries per call; only an empty answer means the end.
    const some = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (some.length === 0) return children;
    children.push(...some);
  }
}

export async function uploadBatchOfEntries(entries: Iterable<FileSystemEntry>): Promise<UploadBatch> {
  const batch: UploadBatch = { files: [], dirs: [], skipped: false };
  const visit = async (entry: FileSystemEntry, parent: string): Promise<void> => {
    const path = joinPath(parent, entry.name);
    if (entry.isFile) {
      batch.files.push({ path, file: await fileOf(entry as FileSystemFileEntry) });
      return;
    }
    if (parent !== '' && SKIPPED_DIRS.has(entry.name)) {
      batch.skipped = true;
      return;
    }
    batch.dirs.push(path);
    for (const child of await childrenOf(entry as FileSystemDirectoryEntry)) await visit(child, path);
  };
  for (const entry of entries) await visit(entry, '');
  return batch;
}

/** Must be called inside the drop event: the browser empties `items` as soon as the handler returns. */
export async function uploadBatchOfDrop(transfer: DataTransfer): Promise<UploadBatch> {
  const entries: FileSystemEntry[] = [];
  const loose: File[] = [];
  for (const item of transfer.items) {
    if (item.kind !== 'file') continue;
    const entry = item.webkitGetAsEntry();
    if (entry) entries.push(entry);
    else {
      const file = item.getAsFile();
      if (file) loose.push(file);
    }
  }
  const batch = await uploadBatchOfEntries(entries);
  for (const file of loose) batch.files.push({ path: file.name, file });
  return batch;
}
