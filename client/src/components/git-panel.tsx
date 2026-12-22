import {
  GIT_ACTIONS_SINCE,
  GIT_COMMIT_STAGED_SINCE,
  type GitPushMode,
  type GitStatusResponse,
} from '@arcremote/shared/api';
import { isVersionAtLeast } from '@arcremote/shared/release';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDownToLineIcon,
  ArrowUpFromLineIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderTreeIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  MinusIcon,
  PlusIcon,
  RefreshCwIcon,
  XIcon,
} from 'lucide-react';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  ApiError,
  errorMessage,
  gitBranches,
  gitCheckout,
  gitCommit,
  gitDiff,
  gitFetch,
  gitHeadMessage,
  gitInit,
  gitLog,
  gitPull,
  gitPush,
  gitStage,
  gitStatus,
  gitUnstage,
  listMachines,
  qk,
} from '@/api';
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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CommitDetailDialog, formatCommitDate } from '@/components/commit-detail-dialog';
import { FilePanelProvider, useOpenFilePanel } from '@/components/file-panel';
import { GitPatch } from '@/components/git-patch';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/toast';
import { clearStoredState, useStoredState } from '@/hooks/use-stored-state';
import { pathInProject } from '@/lib/git-marks';
import { cn } from '@/lib/utils';

type GitFile = GitStatusResponse['files'][number];

/** Runs one writing git command at a time for the whole panel; `done` is the toast shown when it succeeds. */
type Act = (run: () => Promise<unknown>, done?: string) => void;

const AUTO_FETCH_INTERVAL_MS = 3 * 60_000;
const ITEM_CLASS = 'min-h-10 md:min-h-8';
const DETACHED = '(detached)';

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

  // Shares the sidebar's cached list; an older arcremote has only status, diff, log and a plain commit.
  const machines = useQuery({ queryKey: qk.machines, queryFn: listMachines });
  const version = machines.data?.find((machine) => machine.id === machineId)?.version;
  const canAct = version != null && isVersionAtLeast(version, GIT_ACTIONS_SINCE);
  const canCommit = version != null && isVersionAtLeast(version, GIT_COMMIT_STAGED_SINCE);

  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: qk.git(machineId, projectId) }),
    [queryClient, machineId, projectId],
  );
  // A background fetch that failed (no network, no credentials) stays off until a remote command works again.
  const autoFetchOff = useRef(false);
  const action = useMutation({
    mutationFn: ({ run }: { run: () => Promise<unknown>; done?: string }) => run(),
    onSuccess: (result, { done }) => {
      autoFetchOff.current = false;
      const output = (result as { output?: unknown } | undefined)?.output;
      if (done) {
        toast.add({ type: 'success', title: done, description: typeof output === 'string' ? output : undefined });
      }
    },
    onError: (error) => toast.add({ type: 'error', title: 'Git failed', description: errorMessage(error) }),
    // A failed command can still have changed the repository: a pull that stopped on a conflict, for one.
    onSettled: refresh,
  });
  const busy = action.isPending;
  const act: Act = (run, done) => {
    if (!busy) action.mutate({ run, done });
  };

  const files = status.data?.files ?? [];
  const worktreePaths = files.filter(hasWorktreeChange).map((file) => file.path);
  const stagedPaths = files.filter(isStaged).map((file) => file.path);

  const hasRemote = canAct && status.data?.remoteUrl != null;
  const idle = useRef(true);
  idle.current = !busy;
  useEffect(() => {
    if (!open || !hasRemote) return;
    const tick = () => {
      if (document.visibilityState !== 'visible' || autoFetchOff.current || !idle.current) return;
      gitFetch(machineId, projectId).then(refresh, () => {
        autoFetchOff.current = true;
      });
    };
    tick();
    const timer = setInterval(tick, AUTO_FETCH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [open, hasRemote, machineId, projectId, refresh]);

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
            canAct ? (
              <RepositorySetup machineId={machineId} projectId={projectId} isRepository={false} busy={busy} act={act} />
            ) : (
              <p className="rounded-lg border p-3 text-muted-foreground text-sm">
                This folder is not a git repository. Run <code className="font-mono">git init</code> in it to track
                changes here.
              </p>
            )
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
              {canAct ? (
                <div className="flex min-w-0 flex-col gap-3">
                  <BranchSwitcher
                    machineId={machineId}
                    projectId={projectId}
                    branch={status.data.branch}
                    enabled={open}
                    busy={busy}
                    act={act}
                  />
                  {status.data.remoteUrl != null ? (
                    <RemoteActions
                      machineId={machineId}
                      projectId={projectId}
                      status={status.data}
                      busy={busy}
                      act={act}
                    />
                  ) : (
                    <RepositorySetup machineId={machineId} projectId={projectId} isRepository busy={busy} act={act} />
                  )}
                </div>
              ) : (
                <p className="rounded-lg border p-3 text-muted-foreground text-sm">
                  Update arcremote on this machine to {GIT_ACTIONS_SINCE} or later to switch branches, pull, push and
                  stage files here.
                </p>
              )}
              <div className="flex items-center justify-between gap-2">
                <h3 className="font-medium text-sm">
                  Changes{status.data.files.length > 0 ? ` (${status.data.files.length})` : ''}
                </h3>
                <div className="flex min-w-0 items-center">
                  {canAct && worktreePaths.length > 0 ? (
                    <Button
                      variant="ghost"
                      className="h-10 md:h-8"
                      disabled={busy}
                      onClick={() => act(() => gitStage(machineId, projectId, worktreePaths))}
                    >
                      Stage all
                    </Button>
                  ) : null}
                  {canAct && stagedPaths.length > 0 ? (
                    <Button
                      variant="ghost"
                      className="h-10 md:h-8"
                      disabled={busy}
                      onClick={() => act(() => gitUnstage(machineId, projectId, stagedPaths))}
                    >
                      Unstage all
                    </Button>
                  ) : null}
                  <Button variant="ghost" className="h-10 md:h-8" disabled={status.isFetching} onClick={refresh}>
                    {refreshing ? <LoaderCircleIcon className="animate-spin" /> : <RefreshCwIcon />}
                    Refresh
                  </Button>
                </div>
              </div>
              {/* Its own file sheet, nested in this one: a sibling sheet's clicks would count as outside this one and close it. */}
              <FilePanelProvider machineId={machineId}>
                <Changes
                  machineId={machineId}
                  projectId={projectId}
                  files={status.data.files}
                  prefix={status.data.prefix}
                  canAct={canAct}
                  canCommit={canCommit}
                  busy={busy}
                  act={act}
                />
              </FilePanelProvider>
              <Log machineId={machineId} projectId={projectId} enabled={open} canAct={canAct} />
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

function BranchSwitcher({
  machineId,
  projectId,
  branch,
  enabled,
  busy,
  act,
}: {
  machineId: string;
  projectId: string;
  branch: string;
  enabled: boolean;
  busy: boolean;
  act: Act;
}) {
  const branches = useQuery({
    queryKey: qk.gitBranches(machineId, projectId),
    queryFn: () => gitBranches(machineId, projectId),
    enabled,
  });
  const others = (branches.data ?? []).filter((entry) => !entry.current);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button variant="outline" className="h-10 w-full min-w-0 justify-start md:h-8" disabled={busy} />}
      >
        <GitBranchIcon />
        <span className="min-w-0 flex-1 truncate text-left font-mono text-xs">{branch}</span>
        <ChevronDownIcon />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="max-h-72">
        {others.length === 0 ? (
          <DropdownMenuItem className={ITEM_CLASS} disabled>
            {branches.isPending ? 'Loading branches…' : 'No other branches'}
          </DropdownMenuItem>
        ) : (
          others.map((entry) => (
            <DropdownMenuItem
              key={entry.name}
              className={ITEM_CLASS}
              onClick={() => act(() => gitCheckout(machineId, projectId, entry.name), `Switched to ${entry.name}`)}
            >
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{entry.name}</span>
              {entry.remote ? <span className="shrink-0 text-muted-foreground text-xs">remote</span> : null}
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

type ForcePushMode = Exclude<GitPushMode, 'normal' | 'set-upstream'>;

const FORCE_PUSH: Record<ForcePushMode, { label: string; flags: string; risk: string }> = {
  'force-with-lease': {
    label: 'Force push (with lease)',
    flags: '--force-with-lease --force-if-includes',
    risk: 'It is refused when the remote has commits you have not integrated; otherwise the remote history is rewritten.',
  },
  'force-with-lease-no-includes': {
    label: 'Force push (lease only)',
    flags: '--force-with-lease',
    risk: 'It only checks the remote against your last fetch. This panel fetches in the background, so remote commits you have not seen can be overwritten.',
  },
  force: {
    label: 'Force push',
    flags: '--force',
    risk: 'There is no safety check: every remote commit that is not in your branch is discarded.',
  },
};

function RemoteActions({
  machineId,
  projectId,
  status,
  busy,
  act,
}: {
  machineId: string;
  projectId: string;
  status: GitStatusResponse;
  busy: boolean;
  act: Act;
}) {
  // The mode outlives `confirming` so the dialog keeps its text while it closes.
  const [forceMode, setForceMode] = useState<ForcePushMode>('force-with-lease');
  const [confirming, setConfirming] = useState(false);
  const force = FORCE_PUSH[forceMode];
  const detached = status.branch === DETACHED;
  const pull = (rebase: boolean) => act(() => gitPull(machineId, projectId, rebase), 'Pull complete');
  const push = (mode: GitPushMode) => act(() => gitPush(machineId, projectId, mode), 'Push complete');

  return (
    <div className="grid min-w-0 grid-cols-[1fr_1fr_auto] gap-2">
      <div className="flex min-w-0">
        <Button
          variant={status.behind > 0 ? 'default' : 'outline'}
          className="h-10 min-w-0 flex-1 rounded-r-none md:h-8"
          disabled={busy || status.upstream === null}
          onClick={() => pull(false)}
        >
          <ArrowDownToLineIcon />
          <span className="truncate">Pull</span>
          {status.behind > 0 ? <span className="shrink-0 tabular-nums">{status.behind}</span> : null}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant={status.behind > 0 ? 'default' : 'outline'}
                className="h-10 rounded-l-none border-l-background px-1.5 md:h-8"
                title="More pull options"
                disabled={busy || status.upstream === null}
              />
            }
          >
            <ChevronDownIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-48">
            <DropdownMenuItem className={ITEM_CLASS} onClick={() => pull(true)}>
              Pull (rebase)
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {status.upstream === null ? (
        <Button
          className="h-10 min-w-0 md:h-8"
          disabled={busy || detached}
          title={detached ? 'Check out a branch to publish it' : undefined}
          onClick={() => push('set-upstream')}
        >
          <ArrowUpFromLineIcon />
          <span className="truncate">Publish</span>
        </Button>
      ) : (
        <div className="flex min-w-0">
          <Button
            variant={status.ahead > 0 ? 'default' : 'outline'}
            className="h-10 min-w-0 flex-1 rounded-r-none md:h-8"
            disabled={busy}
            onClick={() => push('normal')}
          >
            <ArrowUpFromLineIcon />
            <span className="truncate">Push</span>
            {status.ahead > 0 ? <span className="shrink-0 tabular-nums">{status.ahead}</span> : null}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant={status.ahead > 0 ? 'default' : 'outline'}
                  className="h-10 rounded-l-none border-l-background px-1.5 md:h-8"
                  title="More push options"
                  disabled={busy}
                />
              }
            >
              <ChevronDownIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              {(Object.keys(FORCE_PUSH) as ForcePushMode[]).map((mode) => (
                <DropdownMenuItem
                  key={mode}
                  className={ITEM_CLASS}
                  variant="destructive"
                  onClick={() => {
                    setForceMode(mode);
                    setConfirming(true);
                  }}
                >
                  {FORCE_PUSH[mode].label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      <Button
        variant="outline"
        className="h-10 min-w-0 md:h-8"
        disabled={busy}
        onClick={() => act(() => gitFetch(machineId, projectId), 'Fetch complete')}
      >
        <RefreshCwIcon />
        <span className="truncate">Fetch</span>
      </Button>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{force.label}?</AlertDialogTitle>
            <AlertDialogDescription className="min-w-0 break-words">
              <span className="font-mono">{status.upstream}</span> is overwritten with your local{' '}
              <span className="font-mono">{status.branch}</span> using <span className="font-mono">{force.flags}</span>.{' '}
              {force.risk} Your local branch and files stay as they are.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="h-10 md:h-8">Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              className="h-10 md:h-8"
              disabled={busy}
              onClick={() => {
                setConfirming(false);
                push(forceMode);
              }}
            >
              {force.label}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** `git init` for a folder that is no repository yet, or just the `origin` remote for one that has none. */
function RepositorySetup({
  machineId,
  projectId,
  isRepository,
  busy,
  act,
}: {
  machineId: string;
  projectId: string;
  isRepository: boolean;
  busy: boolean;
  act: Act;
}) {
  const [branch, setBranch] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const url = remoteUrl.trim();

  return (
    <form
      className="flex min-w-0 flex-col gap-2 rounded-lg border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (isRepository && url === '') return;
        act(
          () =>
            gitInit(machineId, projectId, { branch: branch.trim() || undefined, remoteUrl: url || undefined }).then(
              () => setRemoteUrl(''),
            ),
          isRepository ? 'Remote added' : 'Repository initialized',
        );
      }}
    >
      <p className="text-muted-foreground text-sm">
        {isRepository
          ? 'This repository has no origin remote. Add one to pull and push.'
          : 'This folder is not a git repository.'}
      </p>
      {isRepository ? null : (
        <Input
          value={branch}
          onChange={(event) => setBranch(event.target.value)}
          placeholder="First branch (optional, e.g. main)"
          className="h-10 font-mono text-xs md:h-8"
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
      )}
      <Input
        value={remoteUrl}
        onChange={(event) => setRemoteUrl(event.target.value)}
        placeholder={isRepository ? 'Remote URL' : 'Remote URL (optional)'}
        className="h-10 font-mono text-xs md:h-8"
        autoComplete="off"
        spellCheck={false}
        disabled={busy}
      />
      <Button type="submit" className="h-10 md:h-8" disabled={busy || (isRepository && url === '')}>
        {isRepository ? 'Add remote' : 'Initialize repository'}
      </Button>
    </form>
  );
}

function Changes({
  machineId,
  projectId,
  files,
  prefix,
  canAct,
  canCommit,
  busy,
  act,
}: {
  machineId: string;
  projectId: string;
  files: GitFile[];
  prefix: string | undefined;
  canAct: boolean;
  canCommit: boolean;
  busy: boolean;
  act: Act;
}) {
  const queryClient = useQueryClient();
  const openFilePanel = useOpenFilePanel();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [amend, setAmend] = useState(false);
  const messageKey = `arcremote.commit.${machineId}.${projectId}`;
  const [message, setMessage] = useStoredState(messageKey, '');
  // The box's text from before amending was switched on, put back when it is switched off; null while off.
  const draftBeforeAmend = useRef<string | null>(null);

  const stagedCount = files.filter(isStaged).length;

  const commit = useMutation({
    mutationFn: () => gitCommit(machineId, projectId, message.trim(), amend),
    onSuccess: (result) => {
      // The sheet may have closed meanwhile, and an unmounted component no longer clears its stored copy.
      clearStoredState(messageKey);
      setMessage('');
      setExpanded(null);
      setAmend(false);
      draftBeforeAmend.current = null;
      toast.add({ type: 'success', title: amend ? 'Amended' : 'Committed', description: result.hash.slice(0, 10) });
      return queryClient.invalidateQueries({ queryKey: qk.git(machineId, projectId) });
    },
  });
  // The last commit's whole message, put in the box when amending is switched on.
  const headMessage = useMutation({
    mutationFn: () => gitHeadMessage(machineId, projectId),
    onSuccess: (result) => {
      // Amending may have been switched off before the reply landed.
      if (draftBeforeAmend.current === null || result.message === null) return;
      setMessage(result.message);
    },
  });
  // Shares the cache of the Recent commits list below.
  const log = useQuery({
    queryKey: qk.gitLog(machineId, projectId),
    queryFn: () => gitLog(machineId, projectId),
    enabled: canAct,
  });
  const hasHeadCommit = (log.data?.length ?? 0) > 0;

  const switchAmend = (on: boolean) => {
    if (on === amend) return;
    setAmend(on);
    if (on) {
      draftBeforeAmend.current = message;
      headMessage.mutate();
    } else {
      setMessage(draftBeforeAmend.current ?? '');
      draftBeforeAmend.current = null;
    }
  };

  // Amending needs no staged file: it then rewrites the message alone.
  const ready = message.trim() !== '' && (amend || stagedCount > 0);
  const locked = busy || commit.isPending;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {files.length === 0 ? (
        <p className="text-muted-foreground text-sm">No changes</p>
      ) : (
        <ul className="flex min-w-0 flex-col divide-y rounded-lg border">
          {files.map((file) => {
            const isOpen = expanded === file.path;
            const viewPath = isViewable(file) ? pathInProject(prefix, file.path) : null;
            return (
              <li key={file.path} className="min-w-0">
                <div className="flex min-h-10 min-w-0 items-center gap-1 pl-1">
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
                  {viewPath !== null ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-10 shrink-0 md:size-8"
                      title="Open in Files"
                      onClick={() => openFilePanel(projectId, viewPath)}
                    >
                      <FolderTreeIcon />
                    </Button>
                  ) : null}
                  {canAct && hasWorktreeChange(file) ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-10 shrink-0 md:size-8"
                      title="Stage"
                      disabled={locked}
                      onClick={() => act(() => gitStage(machineId, projectId, [file.path]))}
                    >
                      <PlusIcon />
                    </Button>
                  ) : null}
                  {canAct && isStaged(file) ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="size-10 shrink-0 md:size-8"
                      title="Unstage"
                      disabled={locked}
                      onClick={() => act(() => gitUnstage(machineId, projectId, [file.path]))}
                    >
                      <MinusIcon />
                    </Button>
                  ) : null}
                </div>
                {isOpen ? <FileDiffs machineId={machineId} projectId={projectId} file={file} /> : null}
              </li>
            );
          })}
        </ul>
      )}

      {canCommit ? (
        <form
          className="flex min-w-0 flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready && !locked) commit.mutate();
          }}
        >
          <div className="flex flex-wrap items-center gap-x-4 pl-3">
            <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name={`commit-mode-${projectId}`}
                checked={!amend}
                disabled={locked}
                onChange={() => switchAmend(false)}
                className="accent-primary"
              />
              New commit
            </label>
            <label
              className={cn(
                'flex min-h-10 cursor-pointer items-center gap-2 text-sm',
                !hasHeadCommit && 'pointer-events-none opacity-50',
              )}
              title={hasHeadCommit ? undefined : 'No commit to amend'}
            >
              <input
                type="radio"
                name={`commit-mode-${projectId}`}
                checked={amend}
                disabled={locked || !hasHeadCommit}
                onChange={() => switchAmend(true)}
                className="accent-primary"
              />
              Amend last commit
            </label>
          </div>
          <Textarea
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder="Commit message"
            aria-label="Commit message"
            disabled={commit.isPending}
          />
          {amend ? (
            <p className="text-muted-foreground text-xs">Message pre-filled from last commit. Edit as needed.</p>
          ) : null}
          {commit.isError ? (
            <p role="alert" className="break-words text-destructive text-sm">
              {errorMessage(commit.error)}
            </p>
          ) : null}
          <Button type="submit" className="h-10 md:h-8" disabled={!ready || locked}>
            {commit.isPending ? <LoaderCircleIcon className="animate-spin" /> : null}
            {commit.isPending
              ? 'Committing…'
              : stagedCount === 0
                ? amend
                  ? 'Amend the message'
                  : 'Stage files to commit'
                : `${amend ? 'Amend with' : 'Commit'} ${stagedCount} staged ${stagedCount === 1 ? 'file' : 'files'}`}
          </Button>
        </form>
      ) : (
        <p className="rounded-lg border p-3 text-muted-foreground text-sm">
          Update arcremote on this machine to {GIT_COMMIT_STAGED_SINCE} or later to commit here.
        </p>
      )}
    </div>
  );
}

function hasWorktreeChange(file: GitFile): boolean {
  return file.worktree !== '.';
}

function isStaged(file: GitFile): boolean {
  return file.index !== '.' && file.index !== '?';
}

/** False for a deleted file, and for an untracked nested repository, listed as a folder with a trailing slash. */
function isViewable(file: GitFile): boolean {
  const deleted = file.worktree === '.' ? file.index === 'D' : file.worktree === 'D' && file.index !== 'U';
  return !deleted && !file.path.endsWith('/');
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
      ) : (
        <GitPatch diff={diff.data} />
      )}
    </div>
  );
}

function Log({
  machineId,
  projectId,
  enabled,
  canAct,
}: {
  machineId: string;
  projectId: string;
  enabled: boolean;
  canAct: boolean;
}) {
  const [openHash, setOpenHash] = useState<string | null>(null);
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
          {log.data.map((entry) => {
            const summary = (
              <>
                <span className="break-words text-sm">{entry.subject}</span>
                <span className="truncate text-muted-foreground text-xs">
                  <span className="font-mono">{entry.hash.slice(0, 7)}</span> · {entry.author} ·{' '}
                  {formatCommitDate(entry.date)}
                </span>
              </>
            );
            return (
              <li key={entry.hash} className="min-w-0">
                {canAct ? (
                  <button
                    type="button"
                    className="flex w-full min-w-0 flex-col gap-0.5 rounded-md px-3 py-2 text-left outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setOpenHash(entry.hash)}
                  >
                    {summary}
                  </button>
                ) : (
                  <div className="flex min-w-0 flex-col gap-0.5 px-3 py-2">{summary}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {openHash === null ? null : (
        <CommitDetailDialog
          machineId={machineId}
          projectId={projectId}
          openHash={openHash}
          entries={log.data ?? []}
          onClose={() => setOpenHash(null)}
        />
      )}
    </section>
  );
}
