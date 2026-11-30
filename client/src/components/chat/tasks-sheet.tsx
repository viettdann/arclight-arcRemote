import { BotIcon, ListTodoIcon, TerminalIcon, WorkflowIcon, XIcon } from 'lucide-react';
import { createContext, type ReactNode, use, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace';
import { formatTokens, OutputBlock, TextBlock } from './blocks';
import type { TaskEntry, TaskEntryKind, TaskEntryStatus } from './task-entries';
import { StopTaskButton } from './tasks-panel';
import { isObject, str } from './tool-activity';

/** Opens the tasks sheet at one entry, by its key. */
export const OpenTaskContext = createContext<(key: string) => void>(() => {});

/** Renders the rows of a subagent's scope; the transcript provides it so the sheet draws them the same way. */
export const ScopeRowsContext = createContext<(scope: string, scopeLive: boolean) => ReactNode[] | undefined>(
  () => undefined,
);

const STATUS_LABEL: Record<TaskEntryStatus, string> = {
  running: 'Running',
  completed: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  ended: 'Ended',
};

function TaskKindIcon({ kind }: { kind: TaskEntryKind }) {
  if (kind === 'agent') return <BotIcon />;
  if (kind === 'workflow') return <WorkflowIcon />;
  if (kind === 'shell') return <TerminalIcon />;
  return <ListTodoIcon />;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Status, then what the run's usage says: shown beside the row in the chat and in the sheet. */
function taskMeta(entry: TaskEntry): string {
  const parts = [STATUS_LABEL[entry.status]];
  const usage = entry.run?.usage;
  if (usage) {
    parts.push(formatDuration(usage.durationMs));
    if (usage.toolUses > 0) parts.push(`${usage.toolUses} ${usage.toolUses === 1 ? 'tool use' : 'tool uses'}`);
    if (usage.totalTokens > 0) parts.push(`${formatTokens(usage.totalTokens)} tokens`);
  }
  return parts.join(' · ');
}

function lineStatus(status: TaskEntryStatus): 'running' | 'error' | undefined {
  if (status === 'running') return 'running';
  return status === 'failed' ? 'error' : undefined;
}

function TaskHeadline({ entry, children }: { entry: TaskEntry; children?: ReactNode }) {
  return (
    <TraceLine status={lineStatus(entry.status)}>
      <TraceIcon>
        <TaskKindIcon kind={entry.kind} />
      </TraceIcon>
      <TraceTitle>
        <span className="font-medium">{entry.title}</span>
        {entry.description ? ` ${entry.description}` : null}
      </TraceTitle>
      {children}
    </TraceLine>
  );
}

/** A task call where it was made in the chat: one line that opens the sheet at it. */
export function TaskBlock({ entry }: { entry: TaskEntry }) {
  const openTask = use(OpenTaskContext);
  return (
    <Trace>
      <button type="button" className="min-h-6 pointer-coarse:min-h-10" onClick={() => openTask(entry.key)}>
        <TaskHeadline entry={entry}>
          <TraceDescription className="shrink-0">{taskMeta(entry)}</TraceDescription>
        </TaskHeadline>
      </button>
    </Trace>
  );
}

function TaskPrompt({ text }: { text: string }) {
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger className="min-h-6 pointer-coarse:min-h-10">
          <TraceLine>
            <TraceTitle>Prompt</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent>
          <TextBlock text={text} />
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
}

function TaskDetails({ entry }: { entry: TaskEntry }) {
  const scopeRows = use(ScopeRowsContext);
  const fields = isObject(entry.input) ? entry.input : {};
  const prompt = str(fields.prompt) ?? entry.run?.prompt;
  const command = entry.kind === 'shell' ? str(fields.command) : undefined;
  const rows = scopeRows(entry.key, entry.status === 'running');
  // A background call's result is its launch notice, so with a run its summary says what it came to instead.
  const showResult =
    entry.result !== undefined &&
    (entry.result.isError || (rows === undefined && !(entry.background && entry.run !== undefined)));
  const summary = entry.run?.summary;
  return (
    <div className="flex min-w-0 flex-col gap-3 text-foreground">
      {command ? <OutputBlock result={{ content: command, isError: false }} title="Command" /> : null}
      {prompt ? <TaskPrompt text={prompt} /> : null}
      {rows ?? null}
      {summary ? <p className="whitespace-pre-wrap wrap-break-word text-muted-foreground text-sm">{summary}</p> : null}
      {entry.run?.error ? (
        <p className="whitespace-pre-wrap wrap-break-word text-destructive text-sm">{entry.run.error}</p>
      ) : null}
      {entry.result && showResult ? (
        <OutputBlock result={entry.result} title={entry.result.isError ? 'Error' : 'Result'} />
      ) : null}
      {rows === undefined && !summary && !showResult && !command && !prompt ? (
        <p className="text-muted-foreground text-xs">
          {entry.status === 'running' ? 'Starting…' : 'No details were recorded in this view.'}
        </p>
      ) : null}
    </div>
  );
}

interface SessionIds {
  machineId: string;
  projectId: string;
  sessionId: string;
}

function TaskCard({
  entry,
  selected,
  ids,
}: {
  entry: TaskEntry;
  /** Bumped each time the chat asks for this entry, so a second click reopens and scrolls to it again. */
  selected: number | undefined;
  ids: SessionIds;
}) {
  const [open, setOpen] = useState(selected !== undefined);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (selected === undefined) return;
    setOpen(true);
    ref.current?.scrollIntoView({ block: 'start' });
  }, [selected]);
  return (
    <li ref={ref} className="flex min-w-0 flex-col gap-2 border-b py-2 last:border-b-0">
      <div className="flex min-w-0 items-start gap-2">
        <Trace className="min-w-0 flex-1">
          <TraceCollapsible open={open} onOpenChange={setOpen}>
            <TraceCollapsibleTrigger className="min-h-10 md:min-h-8">
              <TaskHeadline entry={entry} />
            </TraceCollapsibleTrigger>
            <p className="pl-6 text-muted-foreground text-xs">{taskMeta(entry)}</p>
            <TraceCollapsibleContent>
              <TaskDetails entry={entry} />
            </TraceCollapsibleContent>
          </TraceCollapsible>
        </Trace>
        {entry.liveTaskId && entry.status === 'running' ? (
          <StopTaskButton {...ids} taskId={entry.liveTaskId} label="Stop" />
        ) : null}
      </div>
    </li>
  );
}

export interface TaskSelection {
  key: string;
  nonce: number;
}

export function TasksSheet({
  entries,
  open,
  onOpenChange,
  selection,
  ...ids
}: SessionIds & {
  entries: TaskEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selection: TaskSelection | null;
}) {
  const running = entries.filter((entry) => entry.status === 'running').length;
  // Newest first, the way the chat ends.
  const shown = [...entries].reverse();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
      >
        <SheetHeader className="relative shrink-0 border-b pr-16">
          <SheetClose render={<Button variant="ghost" size="icon" className="absolute top-2 right-2 size-10" />}>
            <XIcon />
          </SheetClose>
          <SheetTitle>Tasks</SheetTitle>
          <SheetDescription>
            {entries.length === 0
              ? 'Subagents, workflows and background commands show here.'
              : running > 0
                ? `${running} running, ${entries.length} in this session`
                : `${entries.length} in this session`}
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-4 py-2">
          <ul className="flex min-w-0 flex-col">
            {shown.map((entry) => (
              <TaskCard
                key={entry.key}
                entry={entry}
                selected={selection?.key === entry.key ? selection.nonce : undefined}
                ids={ids}
              />
            ))}
          </ul>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function TasksSheetButton({ entries, onClick }: { entries: TaskEntry[]; onClick: () => void }) {
  const running = entries.filter((entry) => entry.status === 'running').length;
  return (
    <Button variant="ghost" size="icon" className="relative size-10 md:size-8" title="Tasks" onClick={onClick}>
      <ListTodoIcon />
      {running > 0 ? (
        <Badge className="absolute -top-0.5 -right-0.5 h-4 min-w-4 px-1 text-[10px]">{running}</Badge>
      ) : null}
    </Button>
  );
}
