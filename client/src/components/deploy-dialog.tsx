import { DEPLOY_PROMPT_MAX_CHARS, type DeployResponse, type DeployRun, type Project } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleStopIcon,
  CircleXIcon,
  LoaderCircleIcon,
  type LucideIcon,
  RocketIcon,
} from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import {
  ApiError,
  discardDeployGeneration,
  errorMessage,
  generateDeploy,
  getDeploy,
  listProjects,
  qk,
  runDeploy,
  saveDeploy,
  stopDeploy,
} from '@/api';
import { HighlightedLines } from '@/components/chat/blocks';
import { formatDuration } from '@/components/chat/tool-activity';
import { Button } from '@/components/ui/button';
import { CodeBlock, CodeBlockContent } from '@/components/ui/code-block';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

const RUNNING_POLL_MS = 2000;

function defaultPrompt(cwd: string, blankScript: boolean): string {
  return `${blankScript ? 'Write' : 'Update'} the deploy script for this project.

- arcRemote runs it with \`bash\` from ${cwd}, with no terminal, no input and its output discarded.
- Read that folder and this project to see how it is deployed, and keep the script to the steps that takes.
- Exit non-zero when a step fails: start with \`set -euo pipefail\`.`;
}

export function DeployDialog({
  machineId,
  project,
  open,
  onOpenChange,
}: {
  machineId: string;
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader className="min-w-0 pr-8">
          <DialogTitle className="wrap-anywhere">Deploy {project.name}</DialogTitle>
        </DialogHeader>
        <DeployBody machineId={machineId} projectId={project.id} />
      </DialogContent>
    </Dialog>
  );
}

/** The git panel's way into the dialog, showing how the last run went. */
export function DeployButton({ machineId, projectId }: { machineId: string; projectId: string }) {
  const [open, setOpen] = useState(false);
  const projects = useQuery({ queryKey: qk.projects(machineId), queryFn: () => listProjects(machineId) });
  const project = projects.data?.find((entry) => entry.id === projectId);
  // The open dialog polls the same cache entry.
  const deploy = useDeploy(machineId, projectId, !open);

  if (!project || isDeployOutdated(deploy.error)) return null;
  return (
    <>
      <Button
        variant="outline"
        className="h-10 w-full min-w-0 justify-start md:h-8"
        title="Open deploy"
        onClick={() => setOpen(true)}
      >
        <RocketIcon />
        Deploy
        {deploy.data ? <RunSummary deploy={deploy.data} /> : null}
      </Button>
      <DeployDialog machineId={machineId} project={project} open={open} onOpenChange={setOpen} />
    </>
  );
}

function RunSummary({ deploy: { script, lastRun } }: { deploy: DeployResponse }) {
  const mark = lastRun === null ? null : RUN_MARK[lastRun.state];
  return (
    <span className="ml-auto flex min-w-0 items-center gap-1.5 font-normal text-muted-foreground text-xs">
      {mark ? <mark.icon className={cn('size-3.5 shrink-0', mark.iconClass)} /> : null}
      <span className="truncate">
        {lastRun === null && script === null ? 'No script yet' : runLabel(lastRun)}
        {lastRun === null || lastRun.state === 'running' ? '' : ` · ${formatRunStart(lastRun)}`}
      </span>
    </span>
  );
}

function useDeploy(machineId: string, projectId: string, enabled = true) {
  return useQuery({
    queryKey: qk.deploy(machineId, projectId),
    queryFn: () => getDeploy(machineId, projectId),
    enabled,
    refetchInterval: ({ state: { data } }) =>
      data?.lastRun?.state === 'running' || data?.generation?.state === 'running' ? RUNNING_POLL_MS : false,
  });
}

/** An arcremote older than the deploy routes answers with its plain 404. */
function isDeployOutdated(error: Error | null): boolean {
  return error instanceof ApiError && error.code === 'not_found';
}

function DeployBody({ machineId, projectId }: { machineId: string; projectId: string }) {
  const [editing, setEditing] = useState(false);
  const deploy = useDeploy(machineId, projectId);

  // A script Claude wrote while this dialog was closed waits in the form, which then stays open when it is stopped.
  if (deploy.data?.generation && !editing) setEditing(true);

  if (deploy.data === undefined) {
    if (deploy.isPending) {
      return (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-8 w-full" />
        </div>
      );
    }
    return (
      <div className="flex min-w-0 flex-col items-start gap-3">
        <p className="break-words text-destructive text-sm">
          {isDeployOutdated(deploy.error)
            ? 'Update arcremote on this machine to deploy from here.'
            : errorMessage(deploy.error)}
        </p>
        <Button variant="outline" className="h-10 md:h-8" onClick={() => deploy.refetch()}>
          Try again
        </Button>
      </div>
    );
  }

  return deploy.data.script === null || editing ? (
    <DeployForm
      machineId={machineId}
      projectId={projectId}
      deploy={deploy.data}
      onSaved={() => setEditing(false)}
      onCancel={editing && deploy.data.script !== null ? () => setEditing(false) : undefined}
    />
  ) : (
    <DeployReady
      machineId={machineId}
      projectId={projectId}
      deploy={deploy.data}
      script={deploy.data.script}
      onEdit={() => setEditing(true)}
    />
  );
}

/** Stores a deploy answer as the cached one, over any older read still on its way. */
function useStoreDeploy(machineId: string, projectId: string) {
  const queryClient = useQueryClient();
  return async (deploy: DeployResponse) => {
    const queryKey = qk.deploy(machineId, projectId);
    await queryClient.cancelQueries({ queryKey });
    queryClient.setQueryData(queryKey, deploy);
  };
}

function DeployForm({
  machineId,
  projectId,
  deploy,
  onSaved,
  onCancel,
}: {
  machineId: string;
  projectId: string;
  deploy: DeployResponse;
  onSaved: () => void;
  onCancel?: () => void;
}) {
  const store = useStoreDeploy(machineId, projectId);
  const generation = deploy.generation ?? null;
  const generating = generation?.state === 'running';
  const generated = generation?.state === 'done' ? generation.script : null;
  const [cwd, setCwd] = useState(generation?.cwd ?? deploy.cwd);
  const [script, setScript] = useState(generated ?? deploy.script ?? '');
  const [asking, setAsking] = useState(false);
  // Null until the user edits it, so the default follows the folder and the script above it.
  const [editedPrompt, setEditedPrompt] = useState<string | null>(null);
  const blankScript = script.trim() === '';
  const prompt = editedPrompt ?? defaultPrompt(cwd.trim(), blankScript);

  useEffect(() => {
    if (generated === null) return;
    setScript(generated);
    setEditedPrompt(null);
  }, [generated]);

  const save = useMutation({
    mutationFn: () => saveDeploy(machineId, projectId, { cwd, script }),
    onSuccess: async (saved) => {
      await store(saved);
      onSaved();
    },
  });
  const generate = useMutation({
    mutationFn: () =>
      generateDeploy(machineId, projectId, {
        cwd,
        script: blankScript ? undefined : script,
        prompt,
      }),
    onSuccess: async (started) => {
      await store(started);
      setAsking(false);
    },
  });
  const discard = useMutation({
    mutationFn: () => discardDeployGeneration(machineId, projectId),
    onSuccess: store,
  });

  const busy = save.isPending || generate.isPending || discard.isPending || generating;
  const error = save.error ?? generate.error ?? discard.error;
  const badFolder = error instanceof ApiError && error.code === 'not_a_directory';
  // An arcremote older than the generate route answers with its plain 404.
  const outdated = generate.error instanceof ApiError && generate.error.code === 'not_found';
  const clearErrors = () => {
    save.reset();
    generate.reset();
    discard.reset();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || cwd.trim() === '' || (asking ? prompt.trim() === '' : blankScript)) return;
    clearErrors();
    if (asking) generate.mutate();
    else save.mutate();
  };

  return (
    <form className="flex min-w-0 flex-col gap-4" onSubmit={handleSubmit}>
      <label className="flex min-w-0 flex-col gap-1.5">
        <span className="font-medium text-sm">Run in</span>
        <Input
          value={cwd}
          onChange={(event) => {
            clearErrors();
            setCwd(event.target.value);
          }}
          placeholder="/path/to/folder"
          className={cn('h-10 font-mono md:h-8', badFolder && 'border-destructive')}
          disabled={busy}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        {badFolder ? <span className="break-words text-destructive text-sm">{errorMessage(error)}</span> : null}
      </label>
      <label className="flex min-w-0 flex-col gap-1.5">
        <span className="font-medium text-sm">Script</span>
        <Textarea
          value={script}
          onChange={(event) => {
            clearErrors();
            setScript(event.target.value);
          }}
          placeholder="docker compose pull && docker compose up -d"
          className="max-h-[40dvh] min-h-32 font-mono"
          disabled={busy}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <span className="wrap-anywhere text-muted-foreground text-xs">
          Saved on the machine as <code className="font-mono">{deploy.scriptPath}</code>
        </span>
      </label>
      {asking ? (
        <label className="flex min-w-0 flex-col gap-1.5">
          <span className="font-medium text-sm">Prompt</span>
          <Textarea
            value={prompt}
            onChange={(event) => {
              clearErrors();
              setEditedPrompt(event.target.value);
            }}
            className="max-h-[30dvh]"
            maxLength={DEPLOY_PROMPT_MAX_CHARS}
            disabled={busy}
          />
        </label>
      ) : null}
      {generating ? (
        <p className="text-muted-foreground text-sm">Claude is reading the project and writing the script…</p>
      ) : generated !== null ? (
        <p className="text-sm">Claude wrote this script. It is not saved yet: review it, then save.</p>
      ) : generation?.state === 'failed' && !error ? (
        <p className="break-words text-destructive text-sm">{generation.message}</p>
      ) : null}
      {error && !badFolder ? (
        <p className="break-words text-destructive text-sm">
          {outdated ? 'Update arcremote on this machine to generate a script here.' : errorMessage(error)}
        </p>
      ) : null}
      {asking ? (
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="h-10 md:h-8"
            disabled={busy}
            onClick={() => {
              clearErrors();
              setAsking(false);
            }}
          >
            Back
          </Button>
          <Button type="submit" className="h-10 md:h-8" disabled={busy || cwd.trim() === '' || prompt.trim() === ''}>
            {generate.isPending ? 'Starting…' : 'Generate'}
          </Button>
        </DialogFooter>
      ) : (
        <DialogFooter>
          {generating ? (
            <Button
              type="button"
              variant="outline"
              className="h-10 sm:mr-auto md:h-8"
              disabled={discard.isPending}
              onClick={() => discard.mutate()}
            >
              Stop
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              className="h-10 sm:mr-auto md:h-8"
              disabled={busy}
              onClick={() => {
                clearErrors();
                setAsking(true);
              }}
            >
              {blankScript ? 'Generate' : 'Regenerate'}
            </Button>
          )}
          {onCancel ? (
            <Button
              type="button"
              variant="outline"
              className="h-10 md:h-8"
              disabled={busy}
              onClick={() => (generation === null ? onCancel() : discard.mutate(undefined, { onSuccess: onCancel }))}
            >
              Cancel
            </Button>
          ) : null}
          <Button type="submit" className="h-10 md:h-8" disabled={busy || blankScript || cwd.trim() === ''}>
            {save.isPending ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      )}
    </form>
  );
}

function DeployReady({
  machineId,
  projectId,
  deploy,
  script,
  onEdit,
}: {
  machineId: string;
  projectId: string;
  deploy: DeployResponse;
  script: string;
  onEdit: () => void;
}) {
  const store = useStoreDeploy(machineId, projectId);
  const [previewing, setPreviewing] = useState(false);
  const run = useMutation({ mutationFn: () => runDeploy(machineId, projectId), onSuccess: store });
  const stop = useMutation({ mutationFn: () => stopDeploy(machineId, projectId), onSuccess: store });
  const running = deploy.lastRun?.state === 'running';
  const error = run.error ?? stop.error;

  return (
    <>
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-muted-foreground text-xs">Runs in</span>
          <code className="wrap-anywhere font-mono text-xs">{deploy.cwd}</code>
        </div>
        <Collapsible open={previewing} onOpenChange={setPreviewing} className="flex min-w-0 flex-col gap-2">
          <CollapsibleTrigger className="flex min-h-10 w-full min-w-0 items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left hover:bg-muted md:min-h-8">
            <ChevronRightIcon
              className={cn(
                'size-4 shrink-0 text-muted-foreground transition-transform duration-150',
                previewing && 'rotate-90',
              )}
            />
            <code className="wrap-anywhere min-w-0 font-mono text-xs">bash {deploy.scriptPath}</code>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <CodeBlock size="sm">
              <CodeBlockContent lineNumbers wrap className="max-h-[40dvh] overscroll-contain">
                <HighlightedLines value={script.replace(/\n$/, '')} language="bash" />
              </CodeBlockContent>
            </CodeBlock>
          </CollapsibleContent>
        </Collapsible>
        {error ? <p className="break-words text-destructive text-sm">{errorMessage(error)}</p> : null}
      </div>
      <DialogFooter className="sm:items-center">
        <LastRun run={deploy.lastRun} />
        <Button variant="outline" className="h-10 md:h-8" disabled={running || run.isPending} onClick={onEdit}>
          Edit
        </Button>
        {running ? (
          <Button
            variant="outline"
            className="h-10 md:h-8"
            disabled={stop.isPending || stop.isSuccess}
            onClick={() => stop.mutate()}
          >
            {stop.isPending || stop.isSuccess ? 'Stopping…' : 'Stop'}
          </Button>
        ) : (
          <Button
            className="h-10 md:h-8"
            disabled={run.isPending}
            onClick={() => {
              stop.reset();
              run.mutate();
            }}
          >
            <RocketIcon />
            Deploy
          </Button>
        )}
      </DialogFooter>
    </>
  );
}

const RUN_MARK: Record<DeployRun['state'], { icon: LucideIcon; iconClass: string; text?: string }> = {
  running: { icon: LoaderCircleIcon, iconClass: 'animate-spin text-muted-foreground' },
  succeeded: { icon: CircleCheckIcon, iconClass: 'text-success', text: 'text-success' },
  failed: { icon: CircleXIcon, iconClass: 'text-destructive', text: 'text-destructive' },
  stopped: { icon: CircleStopIcon, iconClass: 'text-muted-foreground' },
  interrupted: { icon: CircleAlertIcon, iconClass: 'text-muted-foreground' },
};

function LastRun({ run }: { run: DeployRun | null }) {
  if (run === null) return <span className="min-w-0 flex-1 text-muted-foreground text-sm">{runLabel(run)}</span>;
  const { icon: Icon, iconClass, text } = RUN_MARK[run.state];
  return (
    <div className="flex min-w-0 flex-1 gap-2 text-sm">
      <Icon className={cn('mt-0.5 size-4 shrink-0', iconClass)} />
      <div className="flex min-w-0 flex-col">
        <span className={cn('font-medium', text)}>{runLabel(run)}</span>
        <span className="text-muted-foreground text-xs">
          {formatRunStart(run)}
          {run.finishedAt === null ? '' : ` · ${formatDuration(run.finishedAt - run.startedAt)}`}
        </span>
      </div>
    </div>
  );
}

function formatRunStart(run: DeployRun): string {
  return new Date(run.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function runLabel(run: DeployRun | null): string {
  switch (run?.state) {
    case undefined:
      return 'Not deployed yet';
    case 'running':
      return 'Running…';
    case 'succeeded':
      return 'Succeeded';
    case 'failed':
      return `Failed, exit ${run?.exitCode}`;
    case 'stopped':
      return 'Stopped';
    case 'interrupted':
      return 'Cut off when arcremote restarted';
  }
}
