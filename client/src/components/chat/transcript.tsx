import type { Draft, SessionState, ToolResult, TranscriptItem } from '@arcremote/shared/session-reducer';
import { Link } from '@tanstack/react-router';
import { memo, type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { formatResetsAt } from '@/components/claude-usage';
import { buttonVariants } from '@/components/ui/button';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller';
import { Skeleton } from '@/components/ui/skeleton';
import type { EarlierEvents, EarlierHistory } from '@/session/use-earlier-history';
import type { StreamConnection } from '@/session/use-session-stream';
import {
  ActivityGroup,
  AdvisorBlock,
  CompactionBlock,
  ErrorBlock,
  parseDraftInput,
  QuestionBlock,
  ProjectPathContext,
  TaskNamesContext,
  TextBlock,
  ThinkingBlock,
  ToolBlock,
  traceTriggerOf,
  UserBlock,
} from './blocks';
import { draftTaskEntry, type TaskEntry } from './task-entries';
import { ScopeRowsContext, TaskBlock } from './tasks-sheet';
import {
  type ActivityEntry,
  ADVISOR_TOOL,
  isStandaloneTool,
  isSubagentTool,
  QUESTION_TOOL,
  WORKFLOW_TOOL,
} from './tool-activity';

const MAIN = 'main';

interface Index {
  /** Items by scope: `main`, or the tool-use id of the subagent call they belong to. */
  items: Map<string, TranscriptItem[]>;
}

function indexItems(items: TranscriptItem[], taskRuns: SessionState['taskRuns']): Index {
  const toolIds = new Set<string>();
  // A background task can outlive a compaction that put its call in the part not loaded; its run still names the call.
  for (const run of Object.values(taskRuns)) if (run.toolUseId) toolIds.add(run.toolUseId);
  for (const item of items) if (item.kind === 'tool') toolIds.add(item.toolUseId);
  const byScope = new Map<string, TranscriptItem[]>([[MAIN, []]]);
  for (const item of items) {
    // An item whose parent call is not in the transcript stays visible on the main thread instead of vanishing.
    const scope = item.parentToolUseId !== null && toolIds.has(item.parentToolUseId) ? item.parentToolUseId : MAIN;
    const list = byScope.get(scope);
    if (list) list.push(item);
    else byScope.set(scope, [item]);
  }
  return { items: byScope };
}

type KeyedDraft = { key: string; draft: Draft };

function indexDrafts(drafts: Record<string, Draft>): Map<string, KeyedDraft[]> {
  const byScope = new Map<string, KeyedDraft[]>();
  // Messages keep their arrival order; blocks inside one message sort by number, since `:10` sorts before `:2` as text.
  const messageOrder = new Map<string, number>();
  for (const [key, draft] of Object.entries(drafts)) {
    if (!messageOrder.has(draft.messageId)) messageOrder.set(draft.messageId, messageOrder.size);
    const scope = draft.parentToolUseId ?? MAIN;
    const list = byScope.get(scope);
    if (list) list.push({ key, draft });
    else byScope.set(scope, [{ key, draft }]);
  }
  for (const list of byScope.values()) {
    list.sort(
      (a, b) =>
        (messageOrder.get(a.draft.messageId) ?? 0) - (messageOrder.get(b.draft.messageId) ?? 0) ||
        a.draft.index - b.draft.index,
    );
  }
  return byScope;
}

interface EntryBlockProps {
  /** Exactly one of `item` and `draft` is set. */
  item?: TranscriptItem;
  draft?: Draft;
  result?: ToolResult;
  running: boolean;
  /** Set on a call shown as a task row: a subagent, a workflow, or any call with blocks of its own. */
  task?: TaskEntry;
  /** The display name of the model the `advisor` tool consults, once known. */
  advisor?: string;
  /** Set on the compaction that loads the transcript before it. */
  earlier?: EarlierHistory;
}

// One component for a streaming block and the item that replaces it, so a row the user opened stays open across the swap.
// The reducer keeps an item's object identity across updates, so an unchanged block skips rendering entirely.
const EntryBlock = memo(function EntryBlock({ item, draft, result, running, task, advisor, earlier }: EntryBlockProps) {
  if (draft) {
    if (draft.type === 'text') return <TextBlock text={draft.text} streaming />;
    if (draft.type === 'thinking') return <ThinkingBlock text={draft.text} streaming />;
    const name = draft.name ?? 'tool';
    const input = parseDraftInput(draft.inputJson);
    if (isSubagentTool(name) || name === WORKFLOW_TOOL) {
      const key = draft.toolUseId ?? `${draft.messageId}:${draft.index}`;
      return <TaskBlock entry={draftTaskEntry(key, name, input)} />;
    }
    if (name === ADVISOR_TOOL) return <AdvisorBlock model={advisor} running />;
    if (name === QUESTION_TOOL) return <QuestionBlock input={input} running />;
    return <ToolBlock name={name} input={input} running />;
  }
  switch (item?.kind) {
    case 'user':
      return <UserBlock text={item.text} images={item.images} nested={item.parentToolUseId !== null} />;
    case 'text':
      return <TextBlock text={item.text} />;
    case 'thinking':
      return <ThinkingBlock text={item.text} />;
    case 'tool':
      if (task) return <TaskBlock entry={task} />;
      if (item.name === ADVISOR_TOOL) return <AdvisorBlock model={advisor} result={result} running={running} />;
      if (item.name === QUESTION_TOOL) return <QuestionBlock input={item.input} result={result} running={running} />;
      return <ToolBlock name={item.name} input={item.input} result={result} running={running} />;
    case 'error':
      return <ErrorBlock text={item.text} />;
    case 'rate_limit':
      return <ErrorBlock text={rateLimitText(item.window, item.resetsAt)} />;
    case 'compaction':
      return <CompactionBlock trigger={item.trigger} preTokens={item.preTokens} earlier={earlier} />;
    default:
      return null;
  }
});

type Entry = { key: string; item: TranscriptItem } | { key: string; draft: Draft };

// Tool calls and thinking keep one key from the streaming draft to the item; a new key would remount the row and shut it.
function itemEntry(item: TranscriptItem): Entry {
  if (item.kind === 'tool') return { key: `tool:${item.toolUseId}`, item };
  return { key: (item.kind === 'thinking' ? item.draftKey : undefined) ?? item.id, item };
}

function draftEntry(key: string, draft: Draft): Entry {
  return { key: draft.type === 'tool' && draft.toolUseId !== undefined ? `tool:${draft.toolUseId}` : key, draft };
}

// Thinking and tool calls are the work between two things worth reading, so a run of them folds into one line.
function isActivity(entry: Entry): boolean {
  if ('item' in entry) {
    if (entry.item.kind === 'tool') return !isStandaloneTool(entry.item.name);
    return entry.item.kind === 'thinking';
  }
  if (entry.draft.type === 'tool') return !isStandaloneTool(entry.draft.name ?? '');
  return entry.draft.type !== 'text';
}

/** Splits a scope into rows: each run of consecutive activity entries is one row, everything else its own. */
function groupEntries(entries: Entry[]): Entry[][] {
  const rows: Entry[][] = [];
  let run: Entry[] = [];
  const flush = () => {
    if (run.length > 0) rows.push(run);
    run = [];
  };
  for (const entry of entries) {
    if (isActivity(entry)) run.push(entry);
    else {
      flush();
      rows.push([entry]);
    }
  }
  flush();
  return rows;
}

const EntryRow = memo(function EntryRow({ id, ...props }: EntryBlockProps & { id: string }) {
  return (
    // No scroll anchors: a replay adds many user messages at once, and anchoring to one of them would strand the view mid-history.
    <MessageScrollerItem messageId={id}>
      <EntryBlock {...props} />
    </MessageScrollerItem>
  );
});

// The scroller's default `scrollEdgeThreshold`.
const FOLLOW_EDGE_PX = 8;

function atEnd(viewport: HTMLElement): boolean {
  return viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= FOLLOW_EDGE_PX;
}

function inView(row: Element, viewport: HTMLElement): boolean {
  const rowRect = row.getBoundingClientRect();
  const viewRect = viewport.getBoundingClientRect();
  return rowRect.bottom > viewRect.top && rowRect.top < viewRect.bottom;
}

interface FollowingProps {
  /** The newest user message: a new one jumps to the end and resumes following, wherever the view was. */
  lastUserId: string | undefined;
  /** Whether anything on the main thread follows that message. */
  answered: boolean;
  children: ReactNode;
}

/** Follows the end of the transcript, except while a row the user opened is being read. */
function FollowingScroller({ lastUserId, answered, children }: FollowingProps) {
  const [opened, setOpened] = useState<{ row: Element; lastUserId: string | undefined } | null>(null);
  const reading = opened !== null && opened.lastUserId === lastUserId ? opened.row : null;
  return (
    <MessageScrollerProvider autoScroll={reading === null} defaultScrollPosition="end">
      <MessageScroller className="min-h-0 flex-1">
        <FollowingViewport
          lastUserId={lastUserId}
          answered={answered}
          reading={reading}
          onReadingChange={(row) => setOpened(row && { row, lastUserId })}
        >
          {children}
        </FollowingViewport>
        {/* Flushed so the scroller already follows again when its own click handler, which runs next, scrolls. */}
        <MessageScrollerButton className="size-10" onClick={() => flushSync(() => setOpened(null))} />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

function FollowingViewport({
  lastUserId,
  answered,
  reading,
  onReadingChange,
  children,
}: FollowingProps & {
  /** The row the user opened last, while it holds the view in place. */
  reading: Element | null;
  onReadingChange: (row: Element | null) => void;
}) {
  const { scrollToEnd } = useMessageScroller();
  const seenUserId = useRef(lastUserId);
  useEffect(() => {
    if (seenUserId.current === lastUserId) return;
    // The first one known, with replies below it, came with the earlier messages, loaded above whatever is being read.
    const sent = seenUserId.current !== undefined || !answered;
    seenUserId.current = lastUserId;
    if (sent) scrollToEnd();
  }, [lastUserId, answered, scrollToEnd]);
  // Any wheel or touch stops the scroller following; one that leaves the view at the end may scroll nothing, so no scroll event would resume it.
  const resumeAtEnd = (event: { currentTarget: HTMLDivElement }) => {
    if (reading !== null) return;
    const viewport = event.currentTarget;
    requestAnimationFrame(() => {
      if (atEnd(viewport)) scrollToEnd();
    });
  };
  const onRowClick = (event: MouseEvent<HTMLDivElement>) => {
    const click = traceTriggerOf(event);
    const row = click?.trigger.parentElement;
    if (!click || !row) return;
    if (click.opening) {
      // The scroller leaves its following mode only on user scroll input, and offers no call for it.
      event.currentTarget.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
      onReadingChange(row);
    } else if (reading !== null && row.contains(reading)) onReadingChange(null);
  };
  return (
    <MessageScrollerViewport
      // While following, browser scroll anchoring lowers scrollTop when a group above collapses, and the scroller reads that as the user scrolling up.
      className="[&:not([data-scrollable~=end])]:[overflow-anchor:none]"
      onWheel={(event) => {
        // An upward trackpad scroll starts with deltas under the edge; snapping back on those would block it.
        if (event.deltaY > 0) resumeAtEnd(event);
      }}
      onTouchEnd={resumeAtEnd}
      onClickCapture={onRowClick}
      onTransitionEnd={(event) => {
        // A row opened at the bottom unfolds below the edge; brought into view once, then left alone.
        if (
          reading !== null &&
          event.propertyName === 'height' &&
          (event.target as Element).parentElement === reading
        ) {
          reading.scrollIntoView({ block: 'nearest' });
        }
      }}
      onScroll={(event) => {
        if (reading !== null && atEnd(event.currentTarget) && !inView(reading, event.currentTarget)) {
          onReadingChange(null);
        }
      }}
    >
      {children}
    </MessageScrollerViewport>
  );
}

// A thinking block that arrived without its summary has nothing to show.
function visible(item: TranscriptItem): boolean {
  return item.kind !== 'thinking' || item.text !== '';
}

function TranscriptSkeleton() {
  return (
    <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col gap-4 px-3 py-4" aria-busy="true">
      <Skeleton className="h-10 w-2/3 self-end rounded-xl" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-4 w-3/5" />
      <Skeleton className="h-24 w-full rounded-lg" />
      <Skeleton className="h-4 w-4/5" />
      <span className="sr-only">Loading the conversation</span>
    </div>
  );
}

function PromptHint({ commands }: { commands: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 py-10 text-center">
      <p className="font-medium text-base">What should Claude work on?</p>
      <p className="max-w-sm text-muted-foreground text-sm">
        Describe the task below. Type{' '}
        {commands ? (
          <>
            <kbd className="font-mono">/</kbd> for commands and{' '}
          </>
        ) : null}
        <kbd className="font-mono">@</kbd> to mention a file.
      </p>
    </div>
  );
}

/** Shown in place of the chat when the session or its folder does not exist on the machine. */
export function ChatNotFound({ machineId, title, message }: { machineId: string; title: string; message: string }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 py-10 text-center">
      <p className="font-medium text-base">{title}</p>
      <p className="max-w-sm text-muted-foreground text-sm">{message}</p>
      <Link
        to="/m/$machineId"
        params={{ machineId }}
        className={buttonVariants({ variant: 'outline', className: 'h-10 px-4' })}
      >
        Back to folders
      </Link>
    </div>
  );
}

export interface TranscriptProps {
  state: SessionState;
  connection: StreamConnection;
  /** False until the stream delivered the first frame of the conversation; an empty transcript means nothing before that. */
  loaded: boolean;
  /** Whether the composer has `/` commands to offer, which is what the empty-state hint may promise. */
  commands?: boolean;
  /** The project folder; file paths under it show relative to it. */
  projectPath?: string | null;
  /** From `taskEntries`; a call listed here and shown as a task row opens the tasks sheet. */
  tasks: TaskEntry[];
  /** Loads the transcript before the compaction at its top. */
  earlier?: EarlierHistory;
  /** The state of reading what comes before the part of the conversation shown first. */
  rest?: EarlierEvents;
  /** Rendered where a subagent's own rows can be drawn: the tasks sheet. */
  children?: ReactNode;
}

export function Transcript({
  state,
  connection,
  loaded,
  commands = false,
  projectPath = null,
  tasks,
  earlier,
  rest,
  children,
}: TranscriptProps) {
  const { items, drafts, toolResults, taskRuns } = state;
  const tasksByCall = useMemo(() => new Map(tasks.map((task) => [task.key, task])), [tasks]);
  const taskNames = useMemo(
    () =>
      new Map(tasks.flatMap((task) => (task.run ? [[task.run.taskId, task.description || task.title] as const] : []))),
    [tasks],
  );
  const index = useMemo(() => indexItems(items, taskRuns), [items, taskRuns]);
  const draftIndex = useMemo(() => indexDrafts(drafts), [drafts]);
  const live = state.state === 'running' || state.state === 'requires_action';
  const hasDrafts = draftIndex.size > 0;
  const advisor =
    state.advisorModel === null
      ? undefined
      : (state.models.find((model) => model.value === state.advisorModel || model.resolvedModel === state.advisorModel)
          ?.displayName ?? state.advisorModel);

  const blockProps = (item: TranscriptItem): EntryBlockProps => {
    if (item.kind === 'compaction' && earlier !== undefined && item.id === earlier.compactionId) {
      return { item, running: false, earlier };
    }
    if (item.kind !== 'tool') return { item, running: false };
    const result = toolResults[item.toolUseId];
    // Only an unanswered call of a turn in flight is running; one left unanswered by an interrupted turn is not.
    const running = result === undefined && live;
    const task = tasksByCall.get(item.toolUseId);
    return { item, result, running, task: task?.inline ? task : undefined };
  };

  const activityEntry = (entry: Entry): ActivityEntry => {
    if ('draft' in entry) {
      if (entry.draft.type !== 'tool') return { name: 'thinking', input: undefined, failed: false };
      return { name: entry.draft.name ?? 'tool', input: parseDraftInput(entry.draft.inputJson), failed: false };
    }
    if (entry.item.kind !== 'tool') return { name: 'thinking', input: undefined, failed: false };
    const failed = toolResults[entry.item.toolUseId]?.isError === true;
    return { name: entry.item.name, input: entry.item.input, failed };
  };

  /** The rows of one scope, or undefined when the scope holds nothing; `scopeLive` says whether more can still arrive in it. */
  const renderScope = (scope: string, scopeLive: boolean, scrollerRows: boolean): ReactNode[] | undefined => {
    const scopeItems = index.items.get(scope);
    const scopeDrafts = draftIndex.get(scope);
    if (!scopeItems && !scopeDrafts) return undefined;
    const rows = groupEntries([
      ...(scopeItems ?? []).filter(visible).map(itemEntry),
      ...(scopeDrafts ?? []).map(({ key, draft }) => draftEntry(key, draft)),
    ]);
    const entryProps = (entry: Entry): EntryBlockProps =>
      'item' in entry ? { ...blockProps(entry.item), advisor } : { draft: entry.draft, running: true, advisor };
    return rows.map((row, position) => {
      const [first] = row;
      if (first === undefined) return null;
      if (!isActivity(first)) {
        return scrollerRows ? (
          <EntryRow key={first.key} id={first.key} {...entryProps(first)} />
        ) : (
          <EntryBlock key={first.key} {...entryProps(first)} />
        );
      }
      // A run of one goes through the group too, and the group is keyed by its first entry: rows the user opened stay open as later calls join.
      const group = (
        <ActivityGroup
          key={first.key}
          entries={row.map(activityEntry)}
          active={scopeLive && position === rows.length - 1}
        >
          {row.map((entry) => (
            <EntryBlock key={entry.key} {...entryProps(entry)} />
          ))}
        </ActivityGroup>
      );
      if (!scrollerRows) return group;
      return (
        <MessageScrollerItem key={first.key} messageId={first.key}>
          {group}
        </MessageScrollerItem>
      );
    });
  };

  const mainItems = index.items.get(MAIN) ?? [];
  const empty = mainItems.length === 0 && !hasDrafts;
  const lastUserId = mainItems.findLast((item) => item.kind === 'user')?.id;

  const scopeRows = (scope: string, scopeLive: boolean) => renderScope(scope, scopeLive, false);

  return (
    <ProjectPathContext value={projectPath}>
      <TaskNamesContext value={taskNames}>
        <ScopeRowsContext value={scopeRows}>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Outside the scroller, whose first row must stay in place for it to hold the view when rows are added above. */}
            {rest?.loading ? (
              <div className="shrink-0 px-3 py-1.5 text-center text-muted-foreground text-xs">
                Loading earlier messages…
              </div>
            ) : rest !== undefined && rest.error !== null ? (
              <button
                type="button"
                className="shrink-0 px-3 py-1.5 text-center text-destructive text-xs pointer-coarse:min-h-10"
                onClick={rest.retry}
              >
                Could not load earlier messages: {rest.error} Tap to retry.
              </button>
            ) : null}
            {!loaded && connection === 'reconnecting' ? (
              <div role="status" className="flex flex-1 items-center justify-center px-6 py-10 text-center">
                <p className="max-w-sm text-muted-foreground text-sm">Could not load the conversation. Retrying…</p>
              </div>
            ) : !loaded ? (
              <TranscriptSkeleton />
            ) : empty ? (
              <PromptHint commands={commands} />
            ) : (
              <FollowingScroller lastUserId={lastUserId} answered={mainItems.at(-1)?.id !== lastUserId}>
                <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-3 px-3 py-4">
                  {renderScope(MAIN, live, true)}
                </MessageScrollerContent>
              </FollowingScroller>
            )}
            {loaded && connection === 'reconnecting' ? (
              <div role="status" className="shrink-0 px-3 py-1.5 text-center text-muted-foreground text-xs">
                Connection lost. Reconnecting…
              </div>
            ) : null}
          </div>
          {children}
        </ScopeRowsContext>
      </TaskNamesContext>
    </ProjectPathContext>
  );
}

function rateLimitText(window: string | null, resetsAt: number | null): string {
  const which = window === null ? 'the plan limit' : `the ${window} plan limit`;
  return `Claude Code hit ${which}.${resetsAt === null ? '' : ` It resets ${formatResetsAt(resetsAt, Date.now())}.`}`;
}
