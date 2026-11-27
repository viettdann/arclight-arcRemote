import type { Draft, SessionState, ToolResult, TranscriptItem } from '@arcremote/shared/session-reducer';
import { Link } from '@tanstack/react-router';
import { memo, type ReactNode, useMemo } from 'react';
import { buttonVariants } from '@/components/ui/button';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from '@/components/ui/message-scroller';
import { Skeleton } from '@/components/ui/skeleton';
import type { StreamConnection } from '@/session/use-session-stream';
import {
  CompactionBlock,
  ErrorBlock,
  isSubagentTool,
  parseDraftInput,
  SubagentBlock,
  TextBlock,
  ThinkingBlock,
  ToolBlock,
  UserBlock,
} from './blocks';

const MAIN = 'main';

interface Index {
  /** Items by scope: `main`, or the tool-use id of the subagent call they belong to. */
  items: Map<string, TranscriptItem[]>;
}

function indexItems(items: TranscriptItem[]): Index {
  const toolIds = new Set<string>();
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

interface ItemBlockProps {
  item: TranscriptItem;
  result?: ToolResult;
  running: boolean;
  /** The rendered blocks of the subagent this tool call started. */
  nested?: ReactNode;
}

// The reducer keeps an item's object identity across updates, so an unchanged block skips rendering entirely.
const ItemBlock = memo(function ItemBlock({ item, result, running, nested }: ItemBlockProps) {
  switch (item.kind) {
    case 'user':
      return <UserBlock text={item.text} images={item.images} nested={item.parentToolUseId !== null} />;
    case 'text':
      return <TextBlock text={item.text} />;
    case 'thinking':
      return <ThinkingBlock text={item.text} />;
    case 'tool':
      if (nested !== undefined || isSubagentTool(item.name)) {
        return (
          <SubagentBlock name={item.name} input={item.input} result={result} running={running}>
            {nested}
          </SubagentBlock>
        );
      }
      return <ToolBlock name={item.name} input={item.input} result={result} running={running} />;
    case 'error':
      return <ErrorBlock text={item.text} />;
    case 'compaction':
      return <CompactionBlock trigger={item.trigger} preTokens={item.preTokens} />;
  }
});

const DraftBlock = memo(function DraftBlock({ draft }: { draft: Draft }) {
  if (draft.type === 'text') return <TextBlock text={draft.text} streaming />;
  if (draft.type === 'thinking') return <ThinkingBlock text={draft.text} streaming />;
  const name = draft.name ?? 'tool';
  const input = parseDraftInput(draft.inputJson);
  if (isSubagentTool(name)) return <SubagentBlock name={name} input={input} running />;
  return <ToolBlock name={name} input={input} running />;
});

const ItemRow = memo(function ItemRow(props: ItemBlockProps) {
  return (
    // No scroll anchors: a replay adds many user messages at once, and anchoring to one of them would strand the view mid-history.
    <MessageScrollerItem messageId={props.item.id}>
      <ItemBlock {...props} />
    </MessageScrollerItem>
  );
});

const DraftRow = memo(function DraftRow({ id, draft }: { id: string; draft: Draft }) {
  return (
    <MessageScrollerItem messageId={id}>
      <DraftBlock draft={draft} />
    </MessageScrollerItem>
  );
});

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
}

export function Transcript({ state, connection, loaded, commands = false }: TranscriptProps) {
  const { items, drafts, toolResults } = state;
  const index = useMemo(() => indexItems(items), [items]);
  const draftIndex = useMemo(() => indexDrafts(drafts), [drafts]);
  const live = state.state === 'running' || state.state === 'requires_action';
  const hasDrafts = draftIndex.size > 0;

  const renderNested = (scope: string): ReactNode => {
    const scopeItems = index.items.get(scope);
    const scopeDrafts = draftIndex.get(scope);
    if (!scopeItems && !scopeDrafts) return undefined;
    return (
      <>
        {scopeItems?.filter(visible).map((item) => (
          <ItemBlock key={item.id} {...blockProps(item)} />
        ))}
        {scopeDrafts?.map(({ key, draft }) => (
          <DraftBlock key={key} draft={draft} />
        ))}
      </>
    );
  };

  const blockProps = (item: TranscriptItem): ItemBlockProps => {
    if (item.kind !== 'tool') return { item, running: false };
    const result = toolResults[item.toolUseId];
    // Only an unanswered call of a turn in flight is running; one left unanswered by an interrupted turn is not.
    return { item, result, running: result === undefined && live, nested: renderNested(item.toolUseId) };
  };

  const main = index.items.get(MAIN) ?? [];
  const mainDrafts = draftIndex.get(MAIN) ?? [];
  const empty = main.length === 0 && !hasDrafts;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!loaded && connection === 'reconnecting' ? (
        <div role="status" className="flex flex-1 items-center justify-center px-6 py-10 text-center">
          <p className="max-w-sm text-muted-foreground text-sm">Could not load the conversation. Retrying…</p>
        </div>
      ) : !loaded ? (
        <TranscriptSkeleton />
      ) : empty ? (
        <PromptHint commands={commands} />
      ) : (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className="min-h-0 flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-3 px-3 py-4">
                {main.filter(visible).map((item) => (
                  <ItemRow key={item.id} {...blockProps(item)} />
                ))}
                {mainDrafts.map(({ key, draft }) => (
                  <DraftRow key={key} id={key} draft={draft} />
                ))}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton className="size-10" />
          </MessageScroller>
        </MessageScrollerProvider>
      )}
      {loaded && connection === 'reconnecting' ? (
        <div role="status" className="shrink-0 px-3 py-1.5 text-center text-muted-foreground text-xs">
          Connection lost. Reconnecting…
        </div>
      ) : null}
    </div>
  );
}
