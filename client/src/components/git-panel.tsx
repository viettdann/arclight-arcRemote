import type { GitStatusResponse } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon, GitBranchIcon, LoaderCircleIcon, RefreshCwIcon, XIcon } from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useState } from 'react';
import { ApiError, errorMessage, gitCommit, gitDiff, gitLog, gitStatus, qk } from '@/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { CodeBlock, CodeBlockContent, CodeBlockLine } from '@/components/ui/code-block';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { clearStoredState, useStoredState } from '@/hooks/use-stored-state';
import { cn } from '@/lib/utils';

type GitFile = GitStatusResponse['files'][number];

const OpenGitPanelContext = createContext<((projectId: string) => void) | null>(null);

export function useOpenGitPanel(): (projectId: string) => void {
  const openGitPanel = useContext(OpenGitPanelContext);
  if (!openGitPanel) throw new Error('useOpenGitPanel: no GitPanelProvider above this component');
  return openGitPanel;
}

/** One git sheet per machine layout, opened for any of its folders from the sidebar or a page header. */
export function GitPanelProvider({ machineId, children }: { machineId: string; children: ReactNode }) {
  const [target, setTarget] = useState<{ machineId: string; projectId: string } | null>(null);
  const [open, setOpen] = useState(false);
  const openGitPanel = useCallback(
    (projectId: string) => {
      setTarget({ machineId, projectId });
      setOpen(true);
    },
    [machineId],
  );

  return (
    <OpenGitPanelContext value={openGitPanel}>
      {children}
      {/* The target outlives `open` so the sheet keeps its content while it animates out; the key drops one folder's selection before another's opens. */}
      {target?.machineId === machineId ? (
        <GitPanel
          key={target.projectId}
          machineId={machineId}
          projectId={target.projectId}
          open={open}
          onOpenChange={setOpen}
        />
      ) : null}
    </OpenGitPanelContext>
  );
}

export function GitPanelButton({ projectId }: { projectId: string }) {
  const openGitPanel = useOpenGitPanel();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-10 md:size-8"
      aria-label="Open the git panel"
      title="Git"
      onClick={() => openGitPanel(projectId)}
    >
      <GitBranchIcon />
    </Button>
  );
}

function GitPanel({
  machineId,
  projectId,
  open,
  onOpenChange,
}: {
  machineId: string;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: qk.gitStatus(machineId, projectId),
    queryFn: () => gitStatus(machineId, projectId),
    enabled: open,
  });
  const notRepository = status.error instanceof ApiError && status.error.code === 'not_a_repository';
  const refreshing = status.isFetching && !status.isPending;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
      >
        <SheetHeader className="relative shrink-0 border-b pr-16">
          <SheetClose
            render={
              <Button variant="ghost" size="icon" className="absolute top-2 right-2 size-10" aria-label="Close" />
            }
          >
            <XIcon />
          </SheetClose>
          <SheetTitle>Git</SheetTitle>
          <SheetDescription className="flex min-w-0 items-center gap-1.5">
            {status.data ? <BranchLine status={status.data} /> : <span>Changes, history and commit</span>}
          </SheetDescription>
        </SheetHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto overflow-x-hidden p-4">
          {status.isPending ? (
            <div className="flex flex-col gap-2" role="status" aria-label="Loading git status">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-2/3" />
            </div>
          ) : notRepository ? (
            <p className="rounded-lg border p-3 text-muted-foreground text-sm">
              This folder is not a git repository. Run <code className="font-mono">git init</code> in it to track
              changes here.
            </p>
          ) : status.isError ? (
            <div className="flex flex-col items-start gap-2">
              <p className="break-words text-destructive text-sm">{errorMessage(status.error)}</p>
              <Button variant="outline" className="h-10 md:h-8" onClick={() => status.refetch()}>
                <RefreshCwIcon />
                Try again
              </Button>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium text-sm">
                  Changes{status.data.files.length > 0 ? ` (${status.data.files.length})` : ''}
                </h3>
                <Button
                  variant="ghost"
                  className="h-10 md:h-8"
                  disabled={status.isFetching}
                  onClick={() => queryClient.invalidateQueries({ queryKey: qk.git(machineId, projectId) })}
                >
                  {refreshing ? <LoaderCircleIcon className="animate-spin" /> : <RefreshCwIcon />}
                  Refresh
                </Button>
              </div>
              <Changes machineId={machineId} projectId={projectId} files={status.data.files} />
              <Log machineId={machineId} projectId={projectId} enabled={open} />
            </>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function BranchLine({ status }: { status: GitStatusResponse }) {
  return (
    <>
      <GitBranchIcon className="size-3.5 shrink-0" />
      <span className="truncate font-mono text-foreground text-xs">{status.branch}</span>
      {status.upstream === null ? (
        <span className="shrink-0 text-xs">no upstream</span>
      ) : (
        <span className="shrink-0 text-xs tabular-nums">
          ↑{status.ahead} ↓{status.behind}
        </span>
      )}
    </>
  );
}

function Changes({ machineId, projectId, files }: { machineId: string; projectId: string; files: GitFile[] }) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const messageKey = `arcremote.commit.${machineId}.${projectId}`;
  const [message, setMessage] = useStoredState(messageKey, '');

  // A path that left the status (committed or reverted elsewhere) must not ride along in the next commit.
  const selected = checked.filter((path) => files.some((file) => file.path === path));
  const allSelected = files.length > 0 && selected.length === files.length;

  const commit = useMutation({
    mutationFn: () => gitCommit(machineId, projectId, message.trim(), selected),
    onSuccess: (result) => {
      // The sheet may have closed meanwhile, and an unmounted component no longer clears its stored copy.
      clearStoredState(messageKey);
      setMessage('');
      setChecked([]);
      setExpanded(null);
      toast.add({ type: 'success', title: 'Committed', description: result.hash.slice(0, 10) });
      return queryClient.invalidateQueries({ queryKey: qk.git(machineId, projectId) });
    },
  });

  if (files.length === 0) return <p className="text-muted-foreground text-sm">No changes</p>;

  const toggle = (path: string, on: boolean) =>
    setChecked((current) => (on ? [...current.filter((p) => p !== path), path] : current.filter((p) => p !== path)));

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ul className="flex min-w-0 flex-col divide-y rounded-lg border">
        {files.map((file) => {
          const isOpen = expanded === file.path;
          return (
            <li key={file.path} className="min-w-0">
              <div className="flex min-h-10 min-w-0 items-center gap-1 pl-3">
                <Checkbox
                  checked={selected.includes(file.path)}
                  onCheckedChange={(on) => toggle(file.path, on)}
                  aria-label={`Include ${file.path} in the commit`}
                />
                <button
                  type="button"
                  className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  aria-expanded={isOpen}
                  onClick={() => setExpanded(isOpen ? null : file.path)}
                >
                  <ChevronRightIcon className={cn('size-4 shrink-0 transition-transform', isOpen && 'rotate-90')} />
                  <span className="min-w-0 flex-1 wrap-anywhere font-mono text-xs">{file.path}</span>
                  <Badge variant="outline" className="font-mono">
                    {changeLabel(file)}
                  </Badge>
                </button>
              </div>
              {isOpen ? <FileDiffs machineId={machineId} projectId={projectId} file={file} /> : null}
            </li>
          );
        })}
      </ul>

      <form
        className="flex min-w-0 flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (message.trim() !== '' && selected.length > 0 && !commit.isPending) commit.mutate();
        }}
      >
        <label className="flex min-h-10 items-center gap-3 pl-3 text-sm">
          <Checkbox
            checked={allSelected}
            onCheckedChange={(on) => setChecked(on ? files.map((file) => file.path) : [])}
          />
          Select all files
        </label>
        <Textarea
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          placeholder="Commit message"
          aria-label="Commit message"
          disabled={commit.isPending}
        />
        {commit.isError ? (
          <p role="alert" className="break-words text-destructive text-sm">
            {errorMessage(commit.error)}
          </p>
        ) : null}
        <Button
          type="submit"
          className="h-10 md:h-8"
          disabled={message.trim() === '' || selected.length === 0 || commit.isPending}
        >
          {commit.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
          {commit.isPending
            ? 'Committing…'
            : selected.length === 0
              ? 'Select files to commit'
              : `Commit ${selected.length} ${selected.length === 1 ? 'file' : 'files'}`}
        </Button>
      </form>
    </div>
  );
}

function changeLabel(file: GitFile): string {
  if (file.index === '?' || file.worktree === '?') return 'new';
  return `${file.index === '.' ? '' : file.index}${file.worktree === '.' ? '' : file.worktree}` || '·';
}

function FileDiffs({ machineId, projectId, file }: { machineId: string; projectId: string; file: GitFile }) {
  const untracked = file.index === '?' || file.worktree === '?';
  const staged = !untracked && file.index !== '.';
  const unstaged = !untracked && file.worktree !== '.';
  if (untracked) {
    return <p className="px-3 pb-3 text-muted-foreground text-xs">New file, not tracked yet. There is no diff.</p>;
  }
  return (
    <div className="flex min-w-0 flex-col gap-2 px-3 pb-3">
      {staged ? <FileDiff machineId={machineId} projectId={projectId} path={file.path} staged label="Staged" /> : null}
      {unstaged ? (
        <FileDiff machineId={machineId} projectId={projectId} path={file.path} staged={false} label="Not staged" />
      ) : null}
    </div>
  );
}

function FileDiff({
  machineId,
  projectId,
  path,
  staged,
  label,
}: {
  machineId: string;
  projectId: string;
  path: string;
  staged: boolean;
  label: string;
}) {
  const diff = useQuery({
    queryKey: qk.gitDiff(machineId, projectId, path, staged),
    queryFn: () => gitDiff(machineId, projectId, path, staged),
  });

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="text-muted-foreground text-xs">{label}</div>
      {diff.isPending ? (
        <Skeleton className="h-24 w-full" />
      ) : diff.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="break-words text-destructive text-xs">{errorMessage(diff.error)}</p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => diff.refetch()}>
            Try again
          </Button>
        </div>
      ) : diff.data.patch === '' ? (
        <p className="text-muted-foreground text-xs">No textual diff.</p>
      ) : (
        <>
          <CodeBlock size="sm">
            <CodeBlockContent className="max-h-80">
              {diffLines(diff.data.patch).map(({ line, header }, index) => (
                <DiffLine key={index} line={line} header={header} />
              ))}
            </CodeBlockContent>
          </CodeBlock>
          {diff.data.truncated ? (
            <p className="text-muted-foreground text-xs">The diff is too large and was cut off.</p>
          ) : null}
        </>
      )}
    </div>
  );
}

// `---` and `+++` name the files only before a section's first hunk; inside a hunk they are removed or added lines.
function diffLines(patch: string): { line: string; header: boolean }[] {
  let inHunk = false;
  return patch
    .replace(/\n$/, '')
    .split('\n')
    .map((line) => {
      if (line.startsWith('diff --git')) inHunk = false;
      else if (line.startsWith('@@')) inHunk = true;
      else if (inHunk) return { line, header: false };
      return { line, header: true };
    });
}

function DiffLine({ line, header }: { line: string; header: boolean }) {
  if (header) return <CodeBlockLine className="text-muted-foreground">{line}</CodeBlockLine>;
  // The line component draws its own + and − markers, so the patch's first column is dropped to keep code aligned.
  if (line.startsWith('+')) return <CodeBlockLine variant="added">{line.slice(1)}</CodeBlockLine>;
  if (line.startsWith('-')) return <CodeBlockLine variant="removed">{line.slice(1)}</CodeBlockLine>;
  if (line.startsWith(' ')) return <CodeBlockLine>{line.slice(1)}</CodeBlockLine>;
  return <CodeBlockLine className="text-muted-foreground">{line}</CodeBlockLine>;
}

function Log({ machineId, projectId, enabled }: { machineId: string; projectId: string; enabled: boolean }) {
  const log = useQuery({
    queryKey: qk.gitLog(machineId, projectId),
    queryFn: () => gitLog(machineId, projectId),
    enabled,
  });

  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="font-medium text-sm">Recent commits</h3>
      {log.isPending ? (
        <div className="flex flex-col gap-2" role="status" aria-label="Loading commits">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-5/6" />
          <Skeleton className="h-8 w-2/3" />
        </div>
      ) : log.isError ? (
        <div className="flex flex-col items-start gap-2">
          <p className="break-words text-destructive text-sm">{errorMessage(log.error)}</p>
          <Button variant="outline" className="h-10 md:h-8" onClick={() => log.refetch()}>
            Try again
          </Button>
        </div>
      ) : log.data.length === 0 ? (
        <p className="text-muted-foreground text-sm">No commits yet</p>
      ) : (
        <ul className="flex min-w-0 flex-col divide-y rounded-lg border">
          {log.data.map((entry) => (
            <li key={entry.hash} className="flex min-w-0 flex-col gap-0.5 px-3 py-2">
              <span className="break-words text-sm">{entry.subject}</span>
              <span className="truncate text-muted-foreground text-xs">
                <span className="font-mono">{entry.hash.slice(0, 7)}</span> · {entry.author} · {formatDate(entry.date)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { dateStyle: 'medium' });
}
