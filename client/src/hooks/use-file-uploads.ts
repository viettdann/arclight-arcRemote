import type { ProjectFileEntry } from '@arcremote/shared/api';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError, createProjectEntry, errorMessage, listProjectDir, qk, uploadProjectFile } from '@/api';
import { toast } from '@/components/ui/toast';
import { dirnameOf, joinPath, nameOf } from '@/lib/project-path';
import type { UploadBatch } from '@/lib/upload-batch';

// After one of these every later request would only wait for the same answer.
const UNREACHABLE = new Set(['network_error', 'machine_unavailable']);

function codeOf(error: unknown): string | null {
  return error instanceof ApiError ? error.code : null;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** `start` uploads a batch into a folder file by file, handing it to `onConflict` first when some files would replace one already there. */
export function useFileUploads({
  machineId,
  projectId,
  onConflict,
  onUploaded,
}: {
  machineId: string;
  projectId: string;
  onConflict: (dir: string, batch: UploadBatch, taken: string[]) => void;
  onUploaded: (dir: string) => void;
}) {
  const queryClient = useQueryClient();

  /** `replace` holds the batch paths that may overwrite a file. */
  const send = async (dir: string, batch: UploadBatch, replace: ReadonlySet<string>) => {
    const { files, dirs } = batch;
    if (files.length === 0 && dirs.length === 0) return;
    const controller = new AbortController();
    const count = files.length === 0 ? plural(dirs.length, 'folder') : plural(files.length, 'file');
    // A toast, not part of the panel: closing the panel or opening another file must not hide a running upload.
    const progress = toast.add({
      type: 'loading',
      title: `Uploading ${count}`,
      timeout: 0,
      actionProps: { children: 'Cancel', onClick: () => controller.abort() },
    });
    const errors: string[] = [];
    let unreachable = false;
    for (const path of dirs) {
      if (controller.signal.aborted || unreachable) break;
      try {
        await createProjectEntry(machineId, projectId, joinPath(dir, path), 'dir');
      } catch (error) {
        // One already there is what was wanted; if it is a file instead, the uploads into it say so.
        if (codeOf(error) === 'file_exists') continue;
        errors.push(`${path}: ${errorMessage(error)}`);
        unreachable = UNREACHABLE.has(codeOf(error) ?? '');
      }
    }
    let uploaded = 0;
    for (const [index, { path, file }] of files.entries()) {
      if (controller.signal.aborted || unreachable) break;
      let shown = -1;
      const onProgress = (sentBytes: number) => {
        const percent = file.size === 0 ? 100 : Math.min(100, Math.floor((sentBytes / file.size) * 100));
        if (percent === shown) return;
        shown = percent;
        toast.update(progress, {
          title: files.length === 1 ? 'Uploading' : `Uploading ${index + 1} of ${files.length}`,
          description: `${path} · ${percent === 100 ? 'saving' : `${percent}%`}`,
        });
      };
      onProgress(0);
      try {
        await uploadProjectFile(machineId, projectId, joinPath(dir, path), file, {
          overwrite: replace.has(path),
          signal: controller.signal,
          onProgress,
        });
        uploaded += 1;
      } catch (error) {
        if (controller.signal.aborted) break;
        errors.push(`${path}: ${errorMessage(error)}`);
        unreachable = UNREACHABLE.has(codeOf(error) ?? '');
      }
    }
    toast.close(progress);
    onUploaded(dir);
    if (controller.signal.aborted) return;
    if (errors.length > 0) {
      const rest = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
      const title = files.length <= 1 ? 'Upload failed' : `${files.length - uploaded} of ${count} not uploaded`;
      toast.add({ type: 'error', title, description: `${errors[0]}${rest}` });
      return;
    }
    const notes = [dir, batch.skipped ? 'Without .git and node_modules' : ''].filter(Boolean).join(' · ');
    toast.add({ type: 'success', title: `Uploaded ${count}`, description: notes === '' ? undefined : notes });
  };

  const start = async (dir: string, reading: UploadBatch | Promise<UploadBatch>) => {
    // The folders of the batch that already exist, each with what it holds.
    const present = new Map<string, Map<string, ProjectFileEntry['kind']>>();
    let batch: UploadBatch;
    try {
      batch = await reading;
      if (batch.files.length === 0 && batch.dirs.length === 0) return;
      for (const sub of ['', ...batch.dirs]) {
        if (sub !== '' && present.get(dirnameOf(sub))?.get(nameOf(sub)) !== 'dir') continue;
        const path = sub === '' ? dir : joinPath(dir, sub);
        // Asked now rather than read from the tree, which can be older than what Claude just wrote.
        const { entries } = await queryClient.fetchQuery({
          queryKey: qk.fileDir(machineId, projectId, path),
          queryFn: () => listProjectDir(machineId, projectId, path),
        });
        present.set(sub, new Map(entries.map((entry) => [entry.name, entry.kind])));
      }
    } catch (error) {
      toast.add({ type: 'error', title: 'Upload failed', description: errorMessage(error) });
      return;
    }
    const taken = batch.files
      .map(({ path }) => path)
      .filter((path) => {
        const kind = present.get(dirnameOf(path))?.get(nameOf(path));
        return kind !== undefined && kind !== 'dir';
      });
    const missing = { ...batch, dirs: batch.dirs.filter((path) => !present.has(path)) };
    if (taken.length > 0) onConflict(dir, missing, taken);
    else await send(dir, missing, new Set());
  };

  return { start, send };
}
