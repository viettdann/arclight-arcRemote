import {
  FILE_PAGE_SANDBOX,
  FILE_TEXT_MAX_BYTES,
  FILES_DOWNLOAD_SINCE,
  FILES_PAGE_SINCE,
  FILES_SINCE,
  FILES_WRITE_SINCE,
  type ProjectFileEntry,
} from '@arcremote/shared/api';
import { isVersionAtLeast } from '@arcremote/shared/release';
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  CodeIcon,
  DownloadIcon,
  EyeIcon,
  FileDiffIcon,
  FileIcon,
  FileImageIcon,
  FileQuestionIcon,
  FileTextIcon,
  FolderIcon,
  FolderInputIcon,
  FolderOpenIcon,
  FolderTreeIcon,
  ListChecksIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SquareCheckIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import {
  createContext,
  type DragEvent,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { type Components, defaultRehypePlugins, Streamdown } from 'streamdown';
import {
  ApiError,
  downloadProjectPath,
  errorMessage,
  gitStatus,
  listMachines,
  listProjectDir,
  listProjects,
  projectFilePageUrl,
  projectFileRawUrl,
  qk,
  readProjectTextFile,
} from '@/api';
import { HighlightedLines, MARKDOWN_COMPONENTS } from '@/components/chat/blocks';
import {
  AddMenu,
  type FileDialog,
  FileDialogs,
  FileMenu,
  FileMenuButton,
  type FileMenuHandle,
  type FileMenuTarget,
  openFileMenu,
} from '@/components/file-actions';
import { Button } from '@/components/ui/button';
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block';
import { createDropdownMenuHandle } from '@/components/ui/dropdown-menu';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { WrapLinesButton } from '@/components/wrap-lines-button';
import { FileDiffs, type GitFile } from '@/components/git-patch';
import { useFileUploads } from '@/hooks/use-file-uploads';
import { type GitMark, gitMarksByPath, pathInProject } from '@/lib/git-marks';
import { ancestorsOf, isAtOrUnder, joinPath, movedPath, nameOf, topmostPaths } from '@/lib/project-path';
import { uploadBatchOfDrop, uploadBatchOfPicked } from '@/lib/upload-batch';
import { cn } from '@/lib/utils';
import { useWrapLines } from '@/lib/wrap-lines';

const ROW_CLASS =
  'flex min-h-10 w-full min-w-0 items-center gap-2 select-none rounded-md pr-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8';
const TOOLBAR_BUTTON_CLASS = 'size-10 shrink-0 md:size-8';
// Shiki tokenizes on the main thread; past this a file shows as plain text so opening it stays quick.
const HIGHLIGHT_MAX_CHARS = 100_000;

const IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'ico', 'jpeg', 'jpg', 'png', 'svg', 'webp']);
const MARKDOWN_EXTENSIONS = new Set(['markdown', 'md', 'mdx']);
const HTML_EXTENSIONS = new Set(['htm', 'html']);
// Extensions the highlighter does not already know by name or alias.
const LANGUAGE_ALIASES: Record<string, string> = {
  cjs: 'javascript',
  cts: 'typescript',
  htm: 'html',
  jsonc: 'json',
  mjs: 'javascript',
  mts: 'typescript',
  patch: 'diff',
};

const GIT_MARK_STYLE: Record<GitMark, { text: string; dot: string; file: string; dir: string }> = {
  new: { text: 'text-success', dot: 'bg-success', file: 'New file', dir: 'Contains new files' },
  modified: { text: 'text-warning', dot: 'bg-warning', file: 'Modified', dir: 'Contains changes' },
  conflict: {
    text: 'text-destructive',
    dot: 'bg-destructive',
    file: 'Merge conflict',
    dir: 'Contains merge conflicts',
  },
};

type ViewKind = 'image' | 'markdown' | 'html' | 'text';

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function viewKindOf(path: string): ViewKind {
  const extension = extensionOf(path);
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (HTML_EXTENSIONS.has(extension)) return 'html';
  return MARKDOWN_EXTENSIONS.has(extension) ? 'markdown' : 'text';
}

/** A text file with a rendered page besides its source. */
function hasRenderedView(kind: ViewKind | null): boolean {
  return kind === 'markdown' || kind === 'html';
}

// Streamdown's link hardening drops a bare relative URL unless it has an origin to resolve against; this one stands for the project folder.
const PROJECT_ORIGIN = 'https://arcremote.invalid';

/** The hardening plugins for a markdown file, resolving its relative links against the file's folder. */
function markdownPlugins(filePath: string) {
  const harden = defaultRehypePlugins.harden;
  if (!Array.isArray(harden)) return Object.values(defaultRehypePlugins);
  const [plugin, options] = harden;
  const dir = filePath.split('/').slice(0, -1).map(encodeURIComponent).join('/');
  const defaultOrigin = `${PROJECT_ORIGIN}/${dir === '' ? '' : `${dir}/`}`;
  const tuned = [plugin, { ...(options as object), defaultOrigin }] as typeof harden;
  return Object.values({ ...defaultRehypePlugins, harden: tuned });
}

/** The project path a hardened link points at, `''` for the folder itself; null for any other URL. */
function projectPathOf(url: string): string | null {
  let rest: string;
  if (url.startsWith(`${PROJECT_ORIGIN}/`)) rest = url.slice(PROJECT_ORIGIN.length);
  else if (url.startsWith('/') && !url.startsWith('//')) rest = url;
  else return null;
  try {
    return (rest.split(/[?#]/, 1)[0] ?? '').split('/').filter(Boolean).map(decodeURIComponent).join('/');
  } catch {
    return null;
  }
}

const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${sizeFormat.format(bytes / 1024)} KB`;
  return `${sizeFormat.format(bytes / (1024 * 1024))} MB`;
}

/** With a path, the panel opens on that file, its folders expanded behind it; without one it opens as it was left. */
type OpenFilePanel = (projectId: string, path?: string) => void;

const OpenFilePanelContext = createContext<OpenFilePanel | null>(null);

export function useOpenFilePanel(): OpenFilePanel {
  const openFilePanel = useContext(OpenFilePanelContext);
  if (!openFilePanel) throw new Error('useOpenFilePanel: no FilePanelProvider above this component');
  return openFilePanel;
}

/** One file sheet per machine layout; the open file and expanded folders survive moving between sessions. */
export function FilePanelProvider({ machineId, children }: { machineId: string; children: ReactNode }) {
  const [target, setTarget] = useState<{
    machineId: string;
    projectId: string;
    path: string | null;
    request: number;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const openFilePanel = useCallback<OpenFilePanel>(
    (projectId, path) => {
      setTarget((prev) =>
        path === undefined && prev?.machineId === machineId && prev.projectId === projectId
          ? prev
          : { machineId, projectId, path: path ?? null, request: (prev?.request ?? 0) + 1 },
      );
      setOpen(true);
    },
    [machineId],
  );

  return (
    <OpenFilePanelContext value={openFilePanel}>
      {children}
      {/* The target outlives `open` so the sheet keeps its content while it animates out; the key starts a fresh panel for another folder or a requested file. */}
      {target?.machineId === machineId ? (
        <FilePanel
          key={target.request}
          machineId={machineId}
          projectId={target.projectId}
          initialPath={target.path}
          open={open}
          onOpenChange={setOpen}
        />
      ) : null}
    </OpenFilePanelContext>
  );
}

export function FilePanelButton({ projectId }: { projectId: string }) {
  const openFilePanel = useOpenFilePanel();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-10 md:size-8"
      aria-label="Open the file browser"
      title="Files"
      onClick={() => openFilePanel(projectId)}
    >
      <FolderTreeIcon />
    </Button>
  );
}

function hasDraggedFiles(event: DragEvent): boolean {
  return event.dataTransfer.types.includes('Files');
}

/** The folder under the pointer: the innermost folder row around it, or the project folder. */
function dropDirOf(event: DragEvent): string {
  const row = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-drop-dir]') : null;
  return row?.dataset.dropDir ?? '';
}

function FilePanel({
  machineId,
  projectId,
  initialPath,
  open,
  onOpenChange,
}: {
  machineId: string;
  projectId: string;
  initialPath: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(initialPath === null ? [] : ancestorsOf(initialPath)),
  );
  const [openPath, setOpenPath] = useState(initialPath);
  // Outlives `openPath` so the tree still shows which file was last viewed.
  const [selected, setSelected] = useState(initialPath);
  const [showSource, setShowSource] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  // Bumped by Refresh so an open image is fetched again: the same URL would be served from memory.
  const [revision, setRevision] = useState(0);
  const treeRef = useRef<HTMLDivElement>(null);
  const treeScroll = useRef(0);
  const revealSelected = useRef(initialPath !== null);
  // display:none drops a scroller's offset in Blink and WebKit, so going back restores the last one seen.
  useLayoutEffect(() => {
    if (openPath !== null || !treeRef.current) return;
    treeRef.current.scrollTop = treeScroll.current;
    if (!revealSelected.current) return;
    revealSelected.current = false;
    treeRef.current.querySelector('[data-selected]')?.scrollIntoView({ block: 'center' });
  }, [openPath]);

  // Shares the sidebar's cached lists; an older arcremote has no file routes.
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const version = machines.data?.find((machine) => machine.id === machineId)?.version;
  // An unknown version (an offline machine) is tried anyway, so the tree shows the real error with a retry.
  const outdated = version != null && !isVersionAtLeast(version, FILES_SINCE);
  const downloadable = version == null || isVersionAtLeast(version, FILES_DOWNLOAD_SINCE);
  const pageable = version == null || isVersionAtLeast(version, FILES_PAGE_SINCE);
  const writable = version == null || isVersionAtLeast(version, FILES_WRITE_SINCE);
  const projects = useQuery({ queryKey: qk.projects(machineId), queryFn: () => listProjects(machineId) });
  const project = projects.data?.find((entry) => entry.id === projectId);

  // Only decorates the tree: a folder outside git, or a failed status, shows it unmarked.
  const git = useQuery({
    queryKey: qk.gitStatus(machineId, projectId),
    queryFn: () => gitStatus(machineId, projectId),
    enabled: open && !outdated,
  });
  const gitMarks = useMemo(() => gitMarksByPath(git.isError ? undefined : git.data), [git.isError, git.data]);

  const changedFiles = useMemo(() => {
    const files = new Map<string, GitFile>();
    for (const file of (git.isError ? undefined : git.data)?.files ?? []) {
      const path = pathInProject(git.data?.prefix, file.path);
      if (path !== null && file.index !== '?') files.set(path, file);
    }
    return files;
  }, [git.isError, git.data]);

  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  // Where a shift click's range starts.
  const lastPicked = useRef<string | null>(null);
  const stopPicking = () => {
    setPicking(false);
    setPicked(new Set());
    lastPicked.current = null;
  };

  const toggle = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
    // Rows that fold away are unpicked, so Move and Delete never act on something out of sight.
    if (expanded.has(path)) setPicked((prev) => new Set([...prev].filter((p) => p === path || !isAtOrUnder(p, path))));
  };
  const openFile = useCallback((path: string) => {
    setOpenPath(path);
    setSelected(path);
    setShowSource(false);
    setShowDiff(false);
  }, []);
  /** A plain click opens the row; with Ctrl, Cmd or Shift, or while picking, it picks it. */
  const clickRow = (event: MouseEvent, path: string, openRow: () => void) => {
    if (!writable || !(picking || event.ctrlKey || event.metaKey || event.shiftKey)) {
      openRow();
      return;
    }
    setPicking(true);
    const rows = [...(treeRef.current?.querySelectorAll<HTMLElement>('[data-entry-path]') ?? [])];
    const order = rows.map((row) => row.dataset.entryPath ?? '');
    const from = event.shiftKey && lastPicked.current !== null ? order.indexOf(lastPicked.current) : -1;
    const to = order.indexOf(path);
    lastPicked.current = path;
    setPicked((prev) => {
      const next = new Set(prev);
      if (from >= 0) for (const between of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(between);
      else if (!next.delete(path)) next.add(path);
      return next;
    });
  };
  const refresh = () => {
    setRevision((value) => value + 1);
    void queryClient.invalidateQueries({ queryKey: qk.git(machineId, projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.files(machineId, projectId) });
  };

  const [menu] = useState(() => createDropdownMenuHandle<FileMenuTarget>());
  // Outlives `dialogOpen` so the dialog keeps its content while it animates out; `request` starts each one fresh.
  const [dialog, setDialog] = useState<{ asked: FileDialog; request: number } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const showDialog = (asked: FileDialog) => {
    setDialog((prev) => ({ asked, request: (prev?.request ?? 0) + 1 }));
    setDialogOpen(true);
  };
  const reveal = (path: string) => setExpanded((prev) => new Set([...prev, ...ancestorsOf(path)]));

  const uploads = useFileUploads({
    machineId,
    projectId,
    onConflict: (dir, batch, taken) => showDialog({ kind: 'replace', dir, batch, taken }),
    onUploaded: (dir) => {
      if (dir !== '') setExpanded((prev) => new Set([...prev, ...ancestorsOf(dir), dir]));
      refresh();
    },
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const pickedDir = useRef('');
  const folderInput = useRef<HTMLInputElement>(null);
  const pickUpload = (dir: string, what: 'files' | 'folder') => {
    pickedDir.current = dir;
    (what === 'files' ? fileInput : folderInput).current?.click();
  };

  const [dropDir, setDropDir] = useState<string | null>(null);
  const handleDragOver = (event: DragEvent) => {
    if (!writable || !hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDropDir(dropDirOf(event));
  };
  const handleDrop = (event: DragEvent) => {
    if (!writable || !hasDraggedFiles(event)) return;
    event.preventDefault();
    setDropDir(null);
    void uploads.start(dropDirOf(event), uploadBatchOfDrop(event.dataTransfer));
  };

  const refreshing = useIsFetching({ queryKey: qk.files(machineId, projectId) }) > 0 || git.isFetching;
  const fileKind = openPath === null ? null : viewKindOf(openPath);
  // An older arcremote has no page route, so its HTML files show as source.
  const kind = fileKind === 'html' && !pageable ? 'text' : fileKind;
  const changedFile = openPath === null ? undefined : changedFiles.get(openPath);
  // A file with nothing left to compare, after a commit for one, goes back to its content.
  const diffFile = showDiff ? changedFile : undefined;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
      >
        <SheetHeader className="relative shrink-0 border-b pr-16">
          <SheetClose
            render={
              <Button variant="ghost" size="icon" className="absolute top-2 right-2 size-10" aria-label="Close" />
            }
          >
            <XIcon />
          </SheetClose>
          <SheetTitle>Files</SheetTitle>
          <SheetDescription className="min-w-0 wrap-anywhere font-mono text-xs">
            {project?.path ?? 'Browse this folder'}
          </SheetDescription>
        </SheetHeader>

        {outdated ? (
          <p className="m-4 rounded-lg border p-3 text-muted-foreground text-sm">
            Update arcremote on this machine to {FILES_SINCE} or later to browse its files here.
          </p>
        ) : (
          <>
            <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1">
              {openPath === null && picking ? (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    className={TOOLBAR_BUTTON_CLASS}
                    title="Cancel"
                    onClick={stopPicking}
                  >
                    <XIcon />
                  </Button>
                  <span className="min-w-0 flex-1 text-xs tabular-nums">
                    {picked.size === 0 ? 'Tap what to select' : `${picked.size} selected`}
                  </span>
                  <Button
                    variant="ghost"
                    className="h-10 md:h-8"
                    disabled={picked.size === 0}
                    onClick={() => showDialog({ kind: 'move', paths: topmostPaths(picked) })}
                  >
                    <FolderInputIcon />
                    Move
                  </Button>
                  <Button
                    variant="ghost"
                    className="h-10 text-destructive hover:text-destructive md:h-8"
                    disabled={picked.size === 0}
                    onClick={() => showDialog({ kind: 'delete', paths: topmostPaths(picked) })}
                  >
                    <Trash2Icon />
                    Delete
                  </Button>
                </>
              ) : openPath === null ? (
                <>
                  <span className="min-w-0 flex-1 px-2 text-muted-foreground text-xs">Tap a file to view it</span>
                  {writable ? (
                    <>
                      <AddMenu onDialog={showDialog} onPickUpload={pickUpload} />
                      <Button
                        variant="ghost"
                        size="icon"
                        className={TOOLBAR_BUTTON_CLASS}
                        title="Select"
                        onClick={() => setPicking(true)}
                      >
                        <ListChecksIcon />
                      </Button>
                    </>
                  ) : null}
                  {downloadable ? (
                    <DownloadButton
                      machineId={machineId}
                      projectId={projectId}
                      path=""
                      title="Download zip"
                      className={TOOLBAR_BUTTON_CLASS}
                    />
                  ) : null}
                </>
              ) : (
                <>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-10 shrink-0 md:size-8"
                    title="Back"
                    onClick={() => setOpenPath(null)}
                  >
                    <ArrowLeftIcon />
                  </Button>
                  <span className="min-w-0 flex-1 wrap-anywhere font-mono text-xs">{openPath}</span>
                  {changedFile ? (
                    <Button
                      variant={diffFile ? 'secondary' : 'ghost'}
                      size="icon"
                      className={TOOLBAR_BUTTON_CLASS}
                      title="Diff"
                      onClick={() => setShowDiff((value) => !value)}
                    >
                      <FileDiffIcon />
                    </Button>
                  ) : null}
                  {hasRenderedView(kind) && !diffFile ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-10 shrink-0 md:size-8"
                      title={showSource ? 'Preview' : 'Source'}
                      onClick={() => setShowSource((value) => !value)}
                    >
                      {showSource ? <EyeIcon /> : <CodeIcon />}
                    </Button>
                  ) : null}
                  {diffFile || kind === 'text' || (hasRenderedView(kind) && showSource) ? <WrapLinesButton /> : null}
                  {downloadable ? (
                    <DownloadButton
                      machineId={machineId}
                      projectId={projectId}
                      path={openPath}
                      title="Download"
                      className={TOOLBAR_BUTTON_CLASS}
                    />
                  ) : null}
                </>
              )}
              <Button
                variant="ghost"
                size="icon"
                className="size-10 shrink-0 md:size-8"
                title="Refresh"
                disabled={refreshing}
                onClick={refresh}
              >
                {refreshing ? <LoaderCircleIcon className="animate-spin" /> : <RefreshCwIcon />}
              </Button>
            </div>

            {/* The tree stays mounted under an open file, so going back keeps its expanded folders. */}
            <div
              ref={treeRef}
              onScroll={(event) => {
                treeScroll.current = event.currentTarget.scrollTop;
              }}
              onDragOver={handleDragOver}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropDir(null);
              }}
              onDrop={handleDrop}
              className={cn(
                'min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-2',
                openPath !== null && 'hidden',
                dropDir === '' && 'bg-muted',
              )}
            >
              <DirRows
                machineId={machineId}
                projectId={projectId}
                path=""
                depth={0}
                enabled={open}
                menu={menu}
                dropDir={dropDir}
                expanded={expanded}
                gitMarks={gitMarks}
                selected={selected}
                picked={picking ? picked : null}
                onToggle={toggle}
                onOpenFile={openFile}
                onClickRow={clickRow}
              />
            </div>
            {diffFile ? (
              <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain pt-3">
                <FileDiffs machineId={machineId} projectId={projectId} file={diffFile} fullPage />
              </div>
            ) : openPath !== null && kind !== null ? (
              <FileView
                key={openPath}
                machineId={machineId}
                projectId={projectId}
                path={openPath}
                kind={kind}
                showSource={showSource}
                revision={revision}
                downloadable={downloadable}
                onOpenFile={openFile}
                onBack={() => setOpenPath(null)}
              />
            ) : null}

            <FileMenu
              machineId={machineId}
              projectId={projectId}
              menu={menu}
              downloadable={downloadable}
              writable={writable}
              changedFiles={changedFiles}
              onDialog={showDialog}
              onPickUpload={pickUpload}
            />
            {[fileInput, folderInput].map((input) => (
              <input
                key={input === folderInput ? 'folder' : 'files'}
                ref={input}
                type="file"
                multiple
                webkitdirectory={input === folderInput ? '' : undefined}
                className="hidden"
                onChange={(event) => {
                  const batch = uploadBatchOfPicked(event.target.files ?? []);
                  // Cleared so picking the same file again still fires a change.
                  event.target.value = '';
                  void uploads.start(pickedDir.current, batch);
                }}
              />
            ))}
            {dialog !== null ? (
              <FileDialogs
                key={dialog.request}
                machineId={machineId}
                projectId={projectId}
                projectName={project ? nameOf(project.path) : 'this folder'}
                dialog={dialog.asked}
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                onCreated={(path) => {
                  reveal(path);
                  setSelected(path);
                  refresh();
                }}
                onMoved={(moves) => {
                  const follow = (path: string) => moves.reduce((at, { from, to }) => movedPath(at, from, to), path);
                  setExpanded(
                    (prev) => new Set([...[...prev].map(follow), ...moves.flatMap(({ to }) => ancestorsOf(to))]),
                  );
                  setSelected((path) => (path === null ? null : follow(path)));
                  stopPicking();
                  refresh();
                }}
                onDeleted={(deleted) => {
                  const gone = (path: string) => deleted.some((root) => isAtOrUnder(path, root));
                  // A folder made again under this name must not come back already open.
                  setExpanded((prev) => new Set([...prev].filter((path) => !gone(path))));
                  setSelected((path) => (path !== null && gone(path) ? null : path));
                  stopPicking();
                  refresh();
                }}
                onUpload={(dir, batch, replace) => void uploads.send(dir, batch, replace)}
              />
            ) : null}
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

function indent(depth: number): { paddingLeft: string } {
  return { paddingLeft: `${0.5 + depth * 1}rem` };
}

function TreeSkeleton({ depth }: { depth: number }) {
  return (
    <div className="flex flex-col gap-1 py-1 pr-2" style={indent(depth)}>
      <Skeleton className="h-6 w-2/3" />
      <Skeleton className="h-6 w-1/2" />
    </div>
  );
}

function DirRows({
  machineId,
  projectId,
  path,
  depth,
  enabled,
  menu,
  dropDir,
  expanded,
  gitMarks,
  selected,
  picked,
  onToggle,
  onOpenFile,
  onClickRow,
}: {
  machineId: string;
  projectId: string;
  path: string;
  depth: number;
  enabled: boolean;
  menu: FileMenuHandle;
  /** The folder dragged files would land in; null while nothing is dragged over the tree. */
  dropDir: string | null;
  expanded: ReadonlySet<string>;
  gitMarks: ReadonlyMap<string, GitMark>;
  selected: string | null;
  /** Null while nothing is being picked. */
  picked: ReadonlySet<string> | null;
  onToggle: (path: string) => void;
  onOpenFile: (path: string) => void;
  onClickRow: (event: MouseEvent, path: string, openRow: () => void) => void;
}) {
  const dir = useQuery({
    queryKey: qk.fileDir(machineId, projectId, path),
    queryFn: () => listProjectDir(machineId, projectId, path),
    enabled,
  });

  if (dir.isPending) return <TreeSkeleton depth={depth} />;
  if (dir.isError) {
    return (
      <div className="flex min-w-0 flex-col items-start gap-2 py-1 pr-2" style={indent(depth)}>
        <p className="break-words text-destructive text-sm">{errorMessage(dir.error)}</p>
        <Button variant="outline" className="h-10 md:h-8" onClick={() => dir.refetch()}>
          <RefreshCwIcon />
          Try again
        </Button>
      </div>
    );
  }
  if (dir.data.entries.length === 0) {
    return (
      <p className="py-1.5 pr-2 text-muted-foreground text-sm" style={indent(depth + (depth > 0 ? 1 : 0))}>
        {depth === 0 ? 'This folder is empty.' : 'Empty'}
      </p>
    );
  }

  return (
    <ul className="flex min-w-0 flex-col">
      {dir.data.entries.map((entry) => {
        const entryPath = joinPath(path, entry.name);
        const mark = gitMarks.get(entryPath);
        const rowPicked = picked === null ? null : picked.has(entryPath);
        if (entry.kind === 'dir') {
          const isOpen = expanded.has(entryPath);
          return (
            <li
              key={entry.name}
              data-drop-dir={entryPath}
              className={cn('min-w-0 rounded-md', dropDir === entryPath && 'bg-muted')}
            >
              <div
                data-entry-path={entryPath}
                data-selected={selected === entryPath || undefined}
                className={cn(
                  'group flex min-w-0 items-center rounded-md',
                  (rowPicked ?? selected === entryPath) ? 'bg-muted' : 'hover:bg-muted',
                )}
                onContextMenu={(event) => {
                  if (picked !== null) return;
                  event.preventDefault();
                  openFileMenu(menu, entryPath);
                }}
              >
                <button
                  type="button"
                  className={ROW_CLASS}
                  style={indent(depth)}
                  onClick={(event) => onClickRow(event, entryPath, () => onToggle(entryPath))}
                >
                  {/* Still opens the folder while a click on the row picks it. */}
                  <span
                    className="-m-2 p-2"
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggle(entryPath);
                    }}
                  >
                    <ChevronRightIcon
                      className={cn(
                        'size-4 shrink-0 text-muted-foreground transition-transform',
                        isOpen && 'rotate-90',
                      )}
                    />
                  </span>
                  {rowPicked !== null ? (
                    <PickBox picked={rowPicked} />
                  ) : isOpen ? (
                    <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />
                  ) : (
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <span className={cn('min-w-0 flex-1 wrap-anywhere', mark && GIT_MARK_STYLE[mark].text)}>
                    {entry.name}
                  </span>
                  {mark ? <GitMarkDot mark={mark} title={GIT_MARK_STYLE[mark].dir} /> : null}
                </button>
                {picked === null ? <FileMenuButton menu={menu} target={{ path: entryPath, kind: 'dir' }} /> : null}
              </div>
              {isOpen ? (
                <DirRows
                  machineId={machineId}
                  projectId={projectId}
                  path={entryPath}
                  depth={depth + 1}
                  enabled={enabled}
                  menu={menu}
                  dropDir={dropDir}
                  expanded={expanded}
                  gitMarks={gitMarks}
                  selected={selected}
                  picked={picked}
                  onToggle={onToggle}
                  onOpenFile={onOpenFile}
                  onClickRow={onClickRow}
                />
              ) : null}
            </li>
          );
        }
        return (
          <li key={entry.name} className="min-w-0">
            <FileRow
              entry={entry}
              path={entryPath}
              mark={mark}
              depth={depth}
              selected={selected === entryPath}
              picked={rowPicked}
              menu={menu}
              onClick={(event) =>
                onClickRow(event, entryPath, () => {
                  if (entry.kind === 'file') onOpenFile(entryPath);
                })
              }
            />
          </li>
        );
      })}
      {dir.data.truncated ? (
        <li className="py-1.5 pr-2 text-muted-foreground text-xs" style={indent(depth + 1)}>
          Only the first {dir.data.entries.length} entries are shown.
        </li>
      ) : null}
    </ul>
  );
}

function GitMarkDot({ mark, title }: { mark: GitMark; title: string }) {
  return <span className={cn('size-2 shrink-0 rounded-full', GIT_MARK_STYLE[mark].dot)} title={title} />;
}

function PickBox({ picked }: { picked: boolean }) {
  return picked ? (
    <SquareCheckIcon className="size-4 shrink-0 text-primary" />
  ) : (
    <SquareIcon className="size-4 shrink-0 text-muted-foreground" />
  );
}

function FileRow({
  entry,
  path,
  mark,
  depth,
  selected,
  picked,
  menu,
  onClick,
}: {
  entry: ProjectFileEntry;
  path: string;
  mark: GitMark | undefined;
  depth: number;
  selected: boolean;
  /** Null while nothing is being picked. */
  picked: boolean | null;
  menu: FileMenuHandle;
  onClick: (event: MouseEvent) => void;
}) {
  const other = entry.kind === 'other';
  return (
    <div
      data-entry-path={path}
      data-selected={selected || undefined}
      className={cn('group flex min-w-0 items-center rounded-md', (picked ?? selected) ? 'bg-muted' : 'hover:bg-muted')}
      onContextMenu={(event) => {
        if (picked !== null) return;
        event.preventDefault();
        openFileMenu(menu, path);
      }}
    >
      <button
        type="button"
        className={cn(ROW_CLASS, other && 'cursor-default text-muted-foreground')}
        style={indent(depth)}
        title={other ? 'A broken link, a link outside this folder, or a special file' : undefined}
        onClick={onClick}
      >
        {/* The chevron's width, so a file's icon lines up with its sibling folders' icons. */}
        <span className="size-4 shrink-0" />
        {picked !== null ? (
          <PickBox picked={picked} />
        ) : other ? (
          <FileQuestionIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <EntryIcon name={entry.name} />
        )}
        <span className={cn('min-w-0 flex-1 wrap-anywhere', mark && GIT_MARK_STYLE[mark].text)}>{entry.name}</span>
        {entry.kind === 'file' ? (
          <span className="shrink-0 text-muted-foreground text-xs tabular-nums">{formatSize(entry.size)}</span>
        ) : null}
        {mark ? <GitMarkDot mark={mark} title={GIT_MARK_STYLE[mark].file} /> : null}
      </button>
      {picked === null ? <FileMenuButton menu={menu} target={{ path, kind: entry.kind }} /> : null}
    </div>
  );
}

function DownloadButton({
  machineId,
  projectId,
  path,
  title,
  className,
  children,
}: {
  machineId: string;
  projectId: string;
  path: string;
  title: string;
  className?: string;
  /** A label turns the icon button into an outlined one. */
  children?: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  const start = async () => {
    setPending(true);
    try {
      await downloadProjectPath(machineId, projectId, path);
    } catch (error) {
      toast.add({ type: 'error', title: 'Download failed', description: errorMessage(error) });
    } finally {
      setPending(false);
    }
  };
  return (
    <Button
      variant={children ? 'outline' : 'ghost'}
      size={children ? 'default' : 'icon'}
      className={className}
      title={title}
      disabled={pending}
      onClick={() => void start()}
    >
      {pending ? <LoaderCircleIcon className="animate-spin" /> : <DownloadIcon />}
      {children}
    </Button>
  );
}

function EntryIcon({ name }: { name: string }) {
  const kind = viewKindOf(name);
  const className = 'size-4 shrink-0 text-muted-foreground';
  if (kind === 'image') return <FileImageIcon className={className} />;
  if (kind === 'markdown') return <FileTextIcon className={className} />;
  return <FileIcon className={className} />;
}

function FileView({
  machineId,
  projectId,
  path,
  kind,
  showSource,
  revision,
  downloadable,
  onOpenFile,
  onBack,
}: {
  machineId: string;
  projectId: string;
  path: string;
  kind: ViewKind;
  showSource: boolean;
  revision: number;
  downloadable: boolean;
  onOpenFile: (path: string) => void;
  onBack: () => void;
}) {
  if (kind === 'image') {
    const url = projectFileRawUrl(machineId, projectId, path);
    return <ImageView src={revision === 0 ? url : `${url}&r=${revision}`} path={path} />;
  }
  if (kind === 'html' && !showSource) {
    return (
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {/* Never allow-same-origin: beside allow-scripts it would let the page act as this app. Refresh remounts it to load the page again. */}
        <iframe
          key={revision}
          src={projectFilePageUrl(machineId, projectId, path)}
          sandbox={FILE_PAGE_SANDBOX}
          allow="clipboard-write; fullscreen"
          className="min-h-0 w-full flex-1 rounded-lg border bg-white"
        />
      </div>
    );
  }
  return (
    <TextView
      machineId={machineId}
      projectId={projectId}
      path={path}
      markdown={kind === 'markdown' && !showSource}
      downloadable={downloadable}
      onOpenFile={onOpenFile}
      onBack={onBack}
    />
  );
}

function ImageView({ src, path }: { src: string; path: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src) return <FileMessage>This image could not be loaded.</FileMessage>;
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center overflow-auto overscroll-contain p-4"
      style={{
        backgroundImage: 'repeating-conic-gradient(var(--color-muted) 0% 25%, transparent 0% 50%)',
        backgroundSize: '1rem 1rem',
      }}
    >
      <img src={src} alt={path} onError={() => setFailed(src)} className="max-h-full max-w-full object-contain" />
    </div>
  );
}

function FileMessage({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">{children}</div>
  );
}

const MAX_KB = Math.round(FILE_TEXT_MAX_BYTES / 1024);

function TextView({
  machineId,
  projectId,
  path,
  markdown,
  downloadable,
  onOpenFile,
  onBack,
}: {
  machineId: string;
  projectId: string;
  path: string;
  markdown: boolean;
  downloadable: boolean;
  onOpenFile: (path: string) => void;
  onBack: () => void;
}) {
  const wrap = useWrapLines();
  const file = useQuery({
    queryKey: qk.fileText(machineId, projectId, path),
    queryFn: () => readProjectTextFile(machineId, projectId, path),
  });

  if (file.isPending) {
    return (
      <div className="flex flex-col gap-2 p-4">
        <Skeleton className="h-5 w-full" />
        <Skeleton className="h-5 w-5/6" />
        <Skeleton className="h-5 w-2/3" />
      </div>
    );
  }
  if (file.isError) {
    const code = file.error instanceof ApiError ? file.error.code : null;
    if (code === 'file_too_large' || code === 'binary_file' || code === 'file_not_found' || code === 'not_a_file') {
      return (
        <FileMessage>
          <p className="max-w-sm text-muted-foreground text-sm">
            {code === 'file_too_large'
              ? `This file is larger than ${MAX_KB} KB, too large to show here.`
              : code === 'binary_file'
                ? 'This is not a text file, so it cannot be shown here.'
                : code === 'not_a_file'
                  ? 'This is a folder. Open it from the file list.'
                  : 'This file does not exist.'}
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {downloadable && (code === 'file_too_large' || code === 'binary_file') ? (
              <DownloadButton
                machineId={machineId}
                projectId={projectId}
                path={path}
                title="Download"
                className="h-10 md:h-8"
              >
                Download
              </DownloadButton>
            ) : null}
            <Button variant="outline" className="h-10 md:h-8" onClick={onBack}>
              Back
            </Button>
          </div>
        </FileMessage>
      );
    }
    return (
      <FileMessage>
        <p className="max-w-sm break-words text-destructive text-sm">{errorMessage(file.error)}</p>
        <Button variant="outline" className="h-10 md:h-8" onClick={() => file.refetch()}>
          <RefreshCwIcon />
          Try again
        </Button>
      </FileMessage>
    );
  }
  if (file.data.content === '') {
    return (
      <FileMessage>
        <p className="text-muted-foreground text-sm">This file is empty.</p>
      </FileMessage>
    );
  }
  if (markdown) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain p-4">
        <MarkdownFile
          machineId={machineId}
          projectId={projectId}
          path={path}
          content={file.data.content}
          onOpenFile={onOpenFile}
        />
      </div>
    );
  }
  const content = file.data.content;
  const language = content.length > HIGHLIGHT_MAX_CHARS ? 'text' : languageOf(path);
  return (
    <div className="flex min-h-0 flex-1 flex-col p-2">
      <CodeBlock size="sm" className="min-h-0 flex-1">
        <CodeBlockContent lineNumbers wrap={wrap} className="min-h-0 flex-1 overscroll-contain">
          <HighlightedLines value={content} language={language} />
        </CodeBlockContent>
      </CodeBlock>
    </div>
  );
}

function languageOf(path: string): string {
  const extension = extensionOf(path);
  return LANGUAGE_ALIASES[extension] ?? extension;
}

function MarkdownFile({
  machineId,
  projectId,
  path,
  content,
  onOpenFile,
}: {
  machineId: string;
  projectId: string;
  path: string;
  content: string;
  onOpenFile: (path: string) => void;
}) {
  const components: Components = {
    ...MARKDOWN_COMPONENTS,
    img: (props) => {
      const target = typeof props.src === 'string' ? projectPathOf(props.src) : null;
      if (target === null || viewKindOf(target) !== 'image') {
        const Fallback = MARKDOWN_COMPONENTS.img;
        return Fallback ? <Fallback src={props.src} alt={props.alt} /> : null;
      }
      return (
        <img
          src={projectFileRawUrl(machineId, projectId, target)}
          alt={props.alt ?? ''}
          className="max-w-full rounded-lg border object-contain"
        />
      );
    },
    a: ({ href, children }) => {
      const target = typeof href === 'string' ? projectPathOf(href) : null;
      // The project folder itself has no view here; left as a link it would open the app's home page.
      if (target === '') return <span className="underline">{children}</span>;
      if (target !== null) {
        return (
          <button type="button" className="text-left text-link underline" onClick={() => onOpenFile(target)}>
            {children}
          </button>
        );
      }
      // An in-page anchor has no page to land on in this viewer.
      if (typeof href !== 'string' || href.startsWith('#')) return <span className="underline">{children}</span>;
      return (
        <a href={href} target="_blank" rel="noreferrer noopener" className="wrap-anywhere text-link underline">
          {children}
        </a>
      );
    },
  };
  return (
    <Streamdown
      mode="static"
      rehypePlugins={markdownPlugins(path)}
      components={components}
      className="min-w-0 max-w-full wrap-break-word"
    >
      {content}
    </Streamdown>
  );
}
