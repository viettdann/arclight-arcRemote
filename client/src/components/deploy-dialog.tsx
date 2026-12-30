import type { DeployResponse, DeployRun, Project } from '@arcremote/shared/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  CheckIcon,
  ChevronRightIcon,
  LoaderCircleIcon,
  PencilIcon,
  RocketIcon,
  SparklesIcon,
  SquareIcon,
  XIcon,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { ApiError, errorMessage, getDeploy, qk, runDeploy, saveDeploy, stopDeploy } from '@/api';
import { HighlightedLines } from '@/components/chat/blocks';
import { prefillNewSession } from '@/components/chat/composer';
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

function scriptPrompt(deploy: DeployResponse): string {
  return `${deploy.script === null ? 'Write' : 'Update'} the deploy script for this project: ${deploy.scriptPath}

- arcRemote runs it with \`bash\` from ${deploy.cwd}, with no terminal, no input and its output discarded.
- Read that folder and this project to see how it is deployed, and keep the script to the steps that takes.
- Exit non-zero when a step fails: start with \`set -euo pipefail\`.
- Change only that file, and do not run it.`;
}

export function DeployDialog({
  machineId,
  project,
  open,
  onOpenChange,
  onNavigate,
}: {
  machineId: string;
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNavigate: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader className="min-w-0 pr-8">
          <DialogTitle className="wrap-anywhere">Deploy {project.name}</DialogTitle>
        </DialogHeader>
        <DeployBody
          machineId={machineId}
          projectId={project.id}
          onLeave={() => {
            onOpenChange(false);
            onNavigate();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

function DeployBody({ machineId, projectId, onLeave }: { machineId: string; projectId: string; onLeave: () => void }) {
  const [editing, setEditing] = useState(false);
  const deploy = useQuery({
    queryKey: qk.deploy(machineId, projectId),
    queryFn: () => getDeploy(machineId, projectId),
    refetchInterval: (query) => (query.state.data?.lastRun?.state === 'running' ? RUNNING_POLL_MS : false),
  });

  if (deploy.data === undefined) {
    if (deploy.isPending) {
      return (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-8 w-2/3" />
          <Skeleton className="h-8 w-full" />
        </div>
      );
    }
    // An arcremote older than the deploy routes answers with its plain 404.
    const outdated = deploy.error instanceof ApiError && deploy.error.code === 'not_found';
    return (
      <div className="flex min-w-0 flex-col items-start gap-3">
        <p className="break-words text-destructive text-sm">
          {outdated ? 'Update arcremote on this machine to deploy from here.' : errorMessage(deploy.error)}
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
      onCancel={editing ? () => setEditing(false) : undefined}
      onLeave={onLeave}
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
  onLeave,
}: {
  machineId: string;
  projectId: string;
  deploy: DeployResponse;
  onSaved: () => void;
  onCancel?: () => void;
  onLeave: () => void;
}) {
  const navigate = useNavigate();
  const store = useStoreDeploy(machineId, projectId);
  const [initialScript] = useState(deploy.script ?? '');
  const [cwd, setCwd] = useState(deploy.cwd);
  const [script, setScript] = useState(initialScript);
  const blankScript = script.trim() === '';

  const save = useMutation({
    mutationFn: () => saveDeploy(machineId, projectId, { cwd, script }),
    onSuccess: async (saved) => {
      await store(saved);
      onSaved();
    },
  });
  const askClaude = useMutation({
    // Only an edited script is sent, so opening this form never puts an old copy back over the file.
    mutationFn: () =>
      saveDeploy(machineId, projectId, { cwd, script: blankScript || script === initialScript ? undefined : script }),
    onSuccess: async (saved) => {
      await store(saved);
      prefillNewSession(projectId, scriptPrompt(saved));
      onLeave();
      navigate({ to: '/m/$machineId/p/$projectId/new', params: { machineId, projectId } });
    },
  });

  const busy = save.isPending || askClaude.isPending;
  const error = save.error ?? askClaude.error;
  const badFolder = error instanceof ApiError && error.code === 'not_a_directory';
  const clearErrors = () => {
    save.reset();
    askClaude.reset();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || blankScript || cwd.trim() === '') return;
    clearErrors();
    save.mutate();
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
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <span className="wrap-anywhere text-muted-foreground text-xs">
          Saved on the machine as <code className="font-mono">{deploy.scriptPath}</code>
        </span>
      </label>
      {error && !badFolder ? <p className="break-words text-destructive text-sm">{errorMessage(error)}</p> : null}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          className="h-10 sm:mr-auto md:h-8"
          disabled={busy || cwd.trim() === ''}
          onClick={() => {
            clearErrors();
            askClaude.mutate();
          }}
        >
          {askClaude.isPending ? <LoaderCircleIcon className="animate-spin" /> : <SparklesIcon />}
          {deploy.script === null ? 'Write with Claude' : 'Edit with Claude'}
        </Button>
        {onCancel ? (
          <Button type="button" variant="outline" className="h-10 md:h-8" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button type="submit" className="h-10 md:h-8" disabled={busy || blankScript || cwd.trim() === ''}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </DialogFooter>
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
          <PencilIcon />
          Edit
        </Button>
        {running ? (
          <Button
            variant="outline"
            className="h-10 md:h-8"
            disabled={stop.isPending || stop.isSuccess}
            onClick={() => stop.mutate()}
          >
            <SquareIcon />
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

function LastRun({ run }: { run: DeployRun | null }) {
  const failed = run?.state === 'failed';
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 text-sm">
      {run?.state === 'running' ? (
        <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
      ) : run?.state === 'succeeded' ? (
        <CheckIcon className="size-4 shrink-0" />
      ) : failed ? (
        <XIcon className="size-4 shrink-0 text-destructive" />
      ) : null}
      <div className="flex min-w-0 flex-col">
        <span className={cn(failed && 'text-destructive', run === null && 'text-muted-foreground')}>
          {runLabel(run)}
        </span>
        {run ? (
          <span className="text-muted-foreground text-xs">
            {new Date(run.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
            {run.finishedAt === null ? '' : ` · ${formatDuration(run.finishedAt - run.startedAt)}`}
          </span>
        ) : null}
      </div>
    </div>
  );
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
