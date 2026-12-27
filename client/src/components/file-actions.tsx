import type { ProjectFileEntry } from '@arcremote/shared/api';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  CopyIcon,
  DownloadIcon,
  EllipsisVerticalIcon,
  FileDiffIcon,
  FilePlusIcon,
  FolderInputIcon,
  FolderPlusIcon,
  FolderUpIcon,
  LoaderCircleIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import {
  createProjectEntry,
  deleteProjectEntry,
  downloadProjectPath,
  errorMessage,
  listProjectDir,
  moveProjectEntry,
  qk,
} from '@/api';
import { DirList, PathBreadcrumb } from '@/components/folder-picker';
import { FileDiffs, type GitFile } from '@/components/git-patch';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  type DropdownMenuHandle,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { dirnameOf, joinPath, nameOf, projectEntryNameProblem } from '@/lib/project-path';
import type { UploadBatch } from '@/lib/upload-batch';

const ITEM_CLASS = 'min-h-10 md:min-h-8';
const BUTTON_CLASS = 'h-10 md:h-8';

export interface FileMenuTarget {
  path: string;
  kind: ProjectFileEntry['kind'];
}

export type FileMenuHandle = DropdownMenuHandle<FileMenuTarget>;

/** What the open dialog asks about; every path is relative to the project folder. */
export type FileDialog =
  | { kind: 'create'; entry: 'dir' | 'file'; dir: string }
  | { kind: 'rename'; path: string; isDir: boolean }
  /** No path is inside another one of them. */
  | { kind: 'move'; paths: string[] }
  | { kind: 'delete'; paths: string[] }
  | { kind: 'changes'; path: string; file: GitFile }
  /** `taken` holds the batch paths that would overwrite a file. */
  | { kind: 'replace'; dir: string; batch: UploadBatch; taken: string[] };

type PickUpload = (dir: string, what: 'files' | 'folder') => void;

function menuTriggerId(path: string): string {
  return `file-menu:${path}`;
}

/** Opens the row's menu from a right click or a long press. */
export function openFileMenu(menu: FileMenuHandle, path: string): void {
  menu.open(menuTriggerId(path));
}

export function FileMenuButton({ menu, target }: { menu: FileMenuHandle; target: FileMenuTarget }) {
  return (
    <DropdownMenuTrigger
      handle={menu}
      payload={target}
      id={menuTriggerId(target.path)}
      render={
        <Button
          variant="ghost"
          size="icon"
          title="Actions"
          className="size-10 shrink-0 text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100 md:size-8"
        />
      }
    >
      <EllipsisVerticalIcon />
    </DropdownMenuTrigger>
  );
}

async function copyPath(path: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(path);
    toast.add({ type: 'success', title: 'Path copied', description: path });
  } catch {
    toast.add({ type: 'error', title: 'Could not copy', description: path });
  }
}

function AddItems({
  dir,
  onDialog,
  onPickUpload,
}: {
  dir: string;
  onDialog: (dialog: FileDialog) => void;
  onPickUpload: PickUpload;
}) {
  return (
    <>
      <DropdownMenuItem className={ITEM_CLASS} onClick={() => onDialog({ kind: 'create', entry: 'file', dir })}>
        <FilePlusIcon />
        New file
      </DropdownMenuItem>
      <DropdownMenuItem className={ITEM_CLASS} onClick={() => onDialog({ kind: 'create', entry: 'dir', dir })}>
        <FolderPlusIcon />
        New folder
      </DropdownMenuItem>
      <DropdownMenuItem className={ITEM_CLASS} onClick={() => onPickUpload(dir, 'files')}>
        <UploadIcon />
        Upload files
      </DropdownMenuItem>
      <DropdownMenuItem
        className={ITEM_CLASS}
        title="Without the .git and node_modules inside it"
        onClick={() => onPickUpload(dir, 'folder')}
      >
        <FolderUpIcon />
        Upload folder
      </DropdownMenuItem>
    </>
  );
}

/** The toolbar's menu, adding to the project folder itself. */
export function AddMenu({
  onDialog,
  onPickUpload,
}: {
  onDialog: (dialog: FileDialog) => void;
  onPickUpload: PickUpload;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            className="size-10 shrink-0 md:size-8"
            title="New or upload; files can also be dropped on a folder below"
          />
        }
      >
        <PlusIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <AddItems dir="" onDialog={onDialog} onPickUpload={onPickUpload} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** One menu for the whole tree: a folder can list thousands of rows, and each holds only a trigger. */
export function FileMenu({
  machineId,
  projectId,
  menu,
  downloadable,
  writable,
  changedFiles,
  onDialog,
  onPickUpload,
}: {
  machineId: string;
  projectId: string;
  menu: FileMenuHandle;
  downloadable: boolean;
  writable: boolean;
  /** Tracked files with a diff to show, by path. */
  changedFiles: ReadonlyMap<string, GitFile>;
  onDialog: (dialog: FileDialog) => void;
  onPickUpload: PickUpload;
}) {
  const download = async ({ path, kind }: FileMenuTarget) => {
    // The machine walks a whole folder before its zip starts, which can take a while.
    const waiting =
      kind === 'dir' ? toast.add({ type: 'loading', title: 'Preparing the zip', description: path, timeout: 0 }) : null;
    try {
      await downloadProjectPath(machineId, projectId, path);
    } catch (error) {
      toast.add({ type: 'error', title: 'Download failed', description: errorMessage(error) });
    } finally {
      if (waiting !== null) toast.close(waiting);
    }
  };

  return (
    <DropdownMenu handle={menu}>
      {({ payload }) => {
        if (payload === undefined) return null;
        const { path, kind } = payload;
        const isDir = kind === 'dir';
        const changed = changedFiles.get(path);
        return (
          <DropdownMenuContent align="end" className="w-52">
            {writable && isDir ? (
              <>
                <AddItems dir={path} onDialog={onDialog} onPickUpload={onPickUpload} />
                <DropdownMenuSeparator />
              </>
            ) : null}
            {writable ? (
              <>
                <DropdownMenuItem className={ITEM_CLASS} onClick={() => onDialog({ kind: 'rename', path, isDir })}>
                  <PencilIcon />
                  Rename
                </DropdownMenuItem>
                <DropdownMenuItem className={ITEM_CLASS} onClick={() => onDialog({ kind: 'move', paths: [path] })}>
                  <FolderInputIcon />
                  Move to…
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuItem className={ITEM_CLASS} onClick={() => void copyPath(path)}>
              <CopyIcon />
              Copy path
            </DropdownMenuItem>
            {changed ? (
              <DropdownMenuItem
                className={ITEM_CLASS}
                onClick={() => onDialog({ kind: 'changes', path, file: changed })}
              >
                <FileDiffIcon />
                View changes
              </DropdownMenuItem>
            ) : null}
            {downloadable && kind !== 'other' ? (
              <DropdownMenuItem
                className={ITEM_CLASS}
                title={isDir && !path.split('/').includes('node_modules') ? 'Without .git and node_modules' : undefined}
                onClick={() => void download(payload)}
              >
                <DownloadIcon />
                {isDir ? 'Download as zip' : 'Download'}
              </DropdownMenuItem>
            ) : null}
            {writable ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className={ITEM_CLASS}
                  variant="destructive"
                  onClick={() => onDialog({ kind: 'delete', paths: [path] })}
                >
                  <Trash2Icon />
                  Delete
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        );
      }}
    </DropdownMenu>
  );
}

/** Runs `change` on each path in turn; one refusal does not stop the rest. Throws only when every one was refused. */
async function changeEach(paths: string[], change: (path: string) => Promise<unknown>) {
  const done: string[] = [];
  const errors: unknown[] = [];
  for (const path of paths) {
    try {
      await change(path);
      done.push(path);
    } catch (error) {
      errors.push(error);
    }
  }
  if (done.length === 0) throw errors[0];
  return { done, errors };
}

function reportRefused(title: string, errors: unknown[], total: number): void {
  if (errors.length === 0) return;
  const rest = errors.length > 1 ? ` (and ${errors.length - 1} more)` : '';
  toast.add({
    type: 'error',
    title: `${errors.length} of ${total} ${title}`,
    description: `${errorMessage(errors[0])}${rest}`,
  });
}

/** The first few names in full, the rest as a count. */
function shortList(names: string[]): string {
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
}

interface Move {
  from: string;
  to: string;
}

export function FileDialogs({
  machineId,
  projectId,
  projectName,
  dialog,
  open,
  onOpenChange,
  onCreated,
  onMoved,
  onDeleted,
  onUpload,
}: {
  machineId: string;
  projectId: string;
  projectName: string;
  dialog: FileDialog;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (path: string) => void;
  onMoved: (moves: Move[]) => void;
  onDeleted: (paths: string[]) => void;
  onUpload: (dir: string, batch: UploadBatch, replace: ReadonlySet<string>) => void;
}) {
  switch (dialog.kind) {
    case 'create': {
      const what = dialog.entry === 'dir' ? 'folder' : 'file';
      return (
        <NameDialog
          open={open}
          onOpenChange={onOpenChange}
          title={`New ${what}`}
          description={`In ${dialog.dir === '' ? projectName : dialog.dir}`}
          initial=""
          submitLabel="Create"
          save={async (name) => {
            const path = joinPath(dialog.dir, name);
            await createProjectEntry(machineId, projectId, path, dialog.entry);
            onCreated(path);
          }}
        />
      );
    }
    case 'rename':
      return (
        <NameDialog
          open={open}
          onOpenChange={onOpenChange}
          title={dialog.isDir ? 'Rename folder' : 'Rename file'}
          description={dialog.path}
          initial={nameOf(dialog.path)}
          submitLabel="Rename"
          save={async (name) => {
            const to = joinPath(dirnameOf(dialog.path), name);
            await moveProjectEntry(machineId, projectId, dialog.path, to);
            onMoved([{ from: dialog.path, to }]);
          }}
        />
      );
    case 'move':
      return (
        <MoveDialog
          machineId={machineId}
          projectId={projectId}
          projectName={projectName}
          paths={dialog.paths}
          open={open}
          onOpenChange={onOpenChange}
          onMoved={onMoved}
        />
      );
    case 'delete':
      return (
        <DeleteDialog
          paths={dialog.paths}
          open={open}
          onOpenChange={onOpenChange}
          remove={async () => {
            const { done, errors } = await changeEach(dialog.paths, (path) =>
              deleteProjectEntry(machineId, projectId, path),
            );
            onDeleted(done);
            reportRefused('not deleted', errors, dialog.paths.length);
          }}
        />
      );
    case 'changes':
      return (
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent className="sm:max-w-3xl">
            <DialogHeader className="min-w-0 pr-8">
              <DialogTitle>Changes</DialogTitle>
              <DialogDescription className="wrap-anywhere">{dialog.path}</DialogDescription>
            </DialogHeader>
            <div className="-mx-3 min-w-0">
              <FileDiffs machineId={machineId} projectId={projectId} file={dialog.file} />
            </div>
          </DialogContent>
        </Dialog>
      );
    case 'replace': {
      const { dir, batch, taken } = dialog;
      const others = batch.files.filter((file) => !taken.includes(file.path));
      const upload = (chosen: UploadBatch, replace: string[]) => {
        onOpenChange(false);
        onUpload(dir, chosen, new Set(replace));
      };
      return (
        <AlertDialog open={open} onOpenChange={onOpenChange}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{taken.length === 1 ? 'Replace this file?' : 'Replace these files?'}</AlertDialogTitle>
              <AlertDialogDescription className="min-w-0 wrap-anywhere">
                Already in {dir === '' ? projectName : dir}: {shortList(taken)}. Replacing overwrites what is there now.
                This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className={BUTTON_CLASS}>Cancel</AlertDialogCancel>
              {others.length > 0 ? (
                <Button
                  variant="outline"
                  className={BUTTON_CLASS}
                  onClick={() => upload({ ...batch, files: others }, [])}
                >
                  Upload the others
                </Button>
              ) : null}
              <AlertDialogAction variant="destructive" className={BUTTON_CLASS} onClick={() => upload(batch, taken)}>
                Replace
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      );
    }
  }
}

function NameDialog({
  open,
  onOpenChange,
  title,
  description,
  initial,
  submitLabel,
  save,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  initial: string;
  submitLabel: string;
  save: (name: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState(initial);
  const [submitted, setSubmitted] = useState(false);
  const mutation = useMutation({ mutationFn: save, onSuccess: () => onOpenChange(false) });
  const name = draft.trim();
  const problem = projectEntryNameProblem(name);
  // The dialog stays open on a refusal, so the typed name is there to correct.
  const shownError = submitted && problem !== null ? problem : mutation.isError ? errorMessage(mutation.error) : null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (name === '' || name === initial || mutation.isPending) return;
    setSubmitted(true);
    if (problem === null) mutation.mutate(name);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !mutation.isPending && onOpenChange(next)}>
      <DialogContent showCloseButton={false}>
        <form onSubmit={handleSubmit} className="grid min-w-0 gap-4">
          <DialogHeader className="min-w-0">
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
          </DialogHeader>
          <div className="flex min-w-0 flex-col gap-2">
            <Input
              value={draft}
              onChange={(event) => {
                mutation.reset();
                setDraft(event.target.value);
              }}
              // Selects the name without its extension, the part a rename usually changes.
              onFocus={(event) => {
                const dot = event.target.value.lastIndexOf('.');
                event.target.setSelectionRange(0, dot > 0 ? dot : event.target.value.length);
              }}
              placeholder="Name"
              className={BUTTON_CLASS}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="done"
            />
            {shownError !== null ? <p className="wrap-anywhere text-destructive text-sm">{shownError}</p> : null}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className={BUTTON_CLASS}
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className={BUTTON_CLASS}
              disabled={name === '' || name === initial || mutation.isPending}
            >
              {mutation.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function MoveDialog({
  machineId,
  projectId,
  projectName,
  paths,
  open,
  onOpenChange,
  onMoved,
}: {
  machineId: string;
  projectId: string;
  projectName: string;
  paths: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMoved: (moves: Move[]) => void;
}) {
  const [dir, setDir] = useState(dirnameOf(paths[0] ?? ''));
  // What is in the shown folder already stays where it is.
  const moving = paths.filter((path) => dirnameOf(path) !== dir);
  const listing = useQuery({
    queryKey: qk.fileDir(machineId, projectId, dir),
    queryFn: () => listProjectDir(machineId, projectId, dir),
    enabled: open,
  });
  const move = useMutation({
    mutationFn: async () => {
      const target = (path: string) => joinPath(dir, nameOf(path));
      const { done, errors } = await changeEach(moving, (path) =>
        moveProjectEntry(machineId, projectId, path, target(path)),
      );
      onMoved(done.map((path) => ({ from: path, to: target(path) })));
      reportRefused('not moved', errors, moving.length);
    },
    onSuccess: () => onOpenChange(false),
  });
  const go = (next: string) => {
    move.reset();
    setDir(next);
  };
  const parts = dir === '' ? [] : dir.split('/');
  const steps = [
    { name: projectName, path: '' },
    ...parts.map((name, index) => ({ name, path: parts.slice(0, index + 1).join('/') })),
  ];

  return (
    <Dialog open={open} onOpenChange={(next) => !move.isPending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader className="min-w-0">
          <DialogTitle className="wrap-anywhere">
            Move {paths.length === 1 ? nameOf(paths[0] ?? '') : `${paths.length} items`}
          </DialogTitle>
          <DialogDescription>Open the folder to move to.</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-2">
          <PathBreadcrumb steps={steps} onGo={go} />
          <div className="h-[45dvh] min-w-0 overflow-y-auto rounded-lg border p-1">
            {listing.isPending ? (
              <div className="flex flex-col gap-2 p-1">
                <Skeleton className="h-8 w-2/3" />
                <Skeleton className="h-8 w-1/2" />
                <Skeleton className="h-8 w-3/4" />
              </div>
            ) : listing.isError ? (
              <div className="flex flex-col items-start gap-3 p-2">
                <p className="break-words text-destructive text-sm">{errorMessage(listing.error)}</p>
                <Button variant="outline" className={BUTTON_CLASS} onClick={() => listing.refetch()}>
                  <RefreshCwIcon />
                  Try again
                </Button>
              </div>
            ) : (
              <DirList
                parent={dir === '' ? null : dirnameOf(dir)}
                // A folder cannot go into itself, so it is not offered.
                names={listing.data.entries
                  .filter((entry) => entry.kind === 'dir' && !paths.includes(joinPath(dir, entry.name)))
                  .map((entry) => entry.name)}
                onParent={go}
                onPick={(name) => go(joinPath(dir, name))}
              />
            )}
          </div>
          {move.isError ? <p className="wrap-anywhere text-destructive text-sm">{errorMessage(move.error)}</p> : null}
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            className={BUTTON_CLASS}
            disabled={move.isPending}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            className={BUTTON_CLASS}
            disabled={moving.length === 0 || !listing.isSuccess || move.isPending}
            onClick={() => move.mutate()}
          >
            {move.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            Move here
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({
  paths,
  open,
  onOpenChange,
  remove,
}: {
  paths: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  remove: () => Promise<void>;
}) {
  const mutation = useMutation({
    mutationFn: remove,
    onError: (error) => toast.add({ type: 'error', title: 'Could not delete', description: errorMessage(error) }),
    onSettled: () => onOpenChange(false),
  });
  return (
    <AlertDialog open={open} onOpenChange={(next) => !mutation.isPending && onOpenChange(next)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">
            {paths.length === 1 ? `Delete ${nameOf(paths[0] ?? '')}?` : `Delete ${paths.length} items?`}
          </AlertDialogTitle>
          <AlertDialogDescription className="min-w-0 wrap-anywhere">
            This deletes {shortList(paths)} from the machine, with everything inside a folder. Nothing goes to a trash,
            so it cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={BUTTON_CLASS} disabled={mutation.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            className={BUTTON_CLASS}
            disabled={mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'Deleting…' : 'Delete'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
