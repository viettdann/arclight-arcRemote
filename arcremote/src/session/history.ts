import {
  getSessionMessages,
  getSubagentMessages,
  importSessionToStore,
  listSubagents,
  type SessionMessage,
  type SessionStore,
  type SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk';
import { listTaskEvents, listThinkingSummaries, type ArcremoteDb } from '../db';
import { overlayThinking } from './thinking';

export interface HistoryReaders {
  getSessionMessages: typeof getSessionMessages;
  listSubagents: typeof listSubagents;
  getSubagentMessages: typeof getSubagentMessages;
  importSessionToStore: typeof importSessionToStore;
}

export const sdkHistoryReaders: HistoryReaders = {
  getSessionMessages,
  listSubagents,
  getSubagentMessages,
  importSessionToStore,
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCompactBoundary(entry: SessionStoreEntry | undefined): entry is SessionStoreEntry {
  return entry?.type === 'system' && entry.subtype === 'compact_boundary';
}

// The reader drops a boundary's subtype and metadata, which the reducer needs to show the compaction.
function withCompaction(message: SessionMessage, boundary: SessionStoreEntry): SessionMessage {
  const meta = isObject(boundary.compactMetadata) ? boundary.compactMetadata : {};
  return {
    ...message,
    subtype: 'compact_boundary',
    compact_metadata: { trigger: meta.trigger, pre_tokens: meta.preTokens },
  } as SessionMessage;
}

/** The stored entry with this uuid, or the attachment a message with it was made from, in the session's own transcript or one of its subagents'. */
export async function readStoredEntry(
  sessionId: string,
  dir: string,
  uuid: string,
  read: HistoryReaders,
): Promise<SessionStoreEntry | undefined> {
  let found: SessionStoreEntry | undefined;
  let fromAttachment: SessionStoreEntry | undefined;
  const find: SessionStore = {
    append: async (_key, batch) => {
      for (const entry of batch) {
        const { attachment } = entry;
        if (entry.uuid === uuid) found ??= entry;
        // The reader turns a queued attachment into a user message with the attachment's `source_uuid`, which no stored entry has as its uuid.
        else if (
          entry.type === 'attachment' &&
          isObject(attachment) &&
          attachment.source_uuid === uuid &&
          Array.isArray(attachment.prompt)
        ) {
          fromAttachment ??= { ...entry, message: { role: 'user', content: attachment.prompt } };
        }
      }
    },
    load: async () => null,
  };
  await read.importSessionToStore(sessionId, find, { dir });
  return found ?? fromAttachment;
}

async function readEntries(sessionId: string, dir: string, read: HistoryReaders): Promise<SessionStoreEntry[]> {
  const entries: SessionStoreEntry[] = [];
  const collect: SessionStore = {
    append: async (key, batch) => {
      if (key.subpath === undefined) entries.push(...batch);
    },
    load: async () => null,
  };
  await read.importSessionToStore(sessionId, collect, { dir });
  return entries;
}

class MainThread {
  private readonly positions: Map<unknown, number>;

  constructor(
    private readonly sessionId: string,
    private readonly dir: string,
    private readonly read: HistoryReaders,
    private readonly entries: SessionStoreEntry[],
  ) {
    this.positions = new Map(entries.map((entry, i) => [entry.uuid, i]));
  }

  boundaryOf(message: SessionMessage | undefined): SessionStoreEntry | undefined {
    const entry = message === undefined ? undefined : this.entries[this.positions.get(message.uuid) ?? -1];
    return isCompactBoundary(entry) ? entry : undefined;
  }

  withHead(stretch: SessionMessage[]): SessionMessage[] {
    const [head, ...rest] = stretch;
    const boundary = this.boundaryOf(head);
    return head === undefined || boundary === undefined ? stretch : [withCompaction(head, boundary), ...rest];
  }

  /** The stretch that ends at `boundary`, or undefined when the entries before it lead elsewhere. */
  async before(boundary: SessionStoreEntry): Promise<SessionMessage[] | undefined> {
    // The boundary's logical parent is the last entry before the compaction, often a system entry the reader leaves out.
    const end = this.positions.get(boundary.logicalParentUuid);
    if (end === undefined) return undefined;
    const ancestors = new Set<unknown>();
    for (let uuid: unknown = boundary.logicalParentUuid; typeof uuid === 'string' && !ancestors.has(uuid); ) {
      ancestors.add(uuid);
      uuid = this.entries[this.positions.get(uuid) ?? -1]?.parentUuid;
    }
    const before = this.entries.slice(0, end + 1);
    const sessionStore: SessionStore = {
      append: async () => {},
      load: async (key) => (key.subpath === undefined ? before : null),
    };
    const { sessionId, dir } = this;
    const earlier = await this.read.getSessionMessages(sessionId, { dir, includeSystemMessages: true, sessionStore });
    // The reader picks its own last message; a stretch that ends off the chain leading to the compaction is another branch.
    const last = earlier.at(-1);
    return last !== undefined && ancestors.has(last.uuid) ? this.withHead(earlier) : undefined;
  }
}

/** The main thread from its last compaction on: the reader starts at the last boundary by itself. */
async function loadLastStretch(sessionId: string, dir: string, read: HistoryReaders): Promise<SessionMessage[]> {
  const thread = await read.getSessionMessages(sessionId, { dir, includeSystemMessages: true });
  if (thread[0]?.type !== 'system') return thread;
  return new MainThread(sessionId, dir, read, await readEntries(sessionId, dir, read)).withHead(thread);
}

/** The stretch of the main thread that ends at the compaction `boundaryUuid`, or null when no such compaction starts a stretch. */
async function loadStretchBefore(
  sessionId: string,
  dir: string,
  boundaryUuid: string,
  read: HistoryReaders,
): Promise<SessionMessage[] | null> {
  let stretch = await read.getSessionMessages(sessionId, { dir, includeSystemMessages: true });
  if (stretch[0]?.type !== 'system') return null;
  const thread = new MainThread(sessionId, dir, read, await readEntries(sessionId, dir, read));
  // Messages a compaction kept appear on both sides of it; they stay in the later stretch, which the viewer already has.
  const later = new Set<unknown>();
  for (;;) {
    const head = stretch[0];
    const boundary = thread.boundaryOf(head);
    if (head === undefined || boundary === undefined) return null;
    for (const message of stretch) later.add(message.uuid);
    const earlier = await thread.before(boundary);
    if (earlier === undefined) return head.uuid === boundaryUuid ? [] : null;
    stretch = earlier.filter((message) => !later.has(message.uuid));
    if (head.uuid === boundaryUuid) return stretch;
  }
}

function toolUseIds(messages: SessionMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const { message } of messages) {
    const content = isObject(message) && Array.isArray(message.content) ? message.content : [];
    for (const block of content) {
      if (isObject(block) && block.type === 'tool_use' && typeof block.id === 'string') ids.add(block.id);
    }
  }
  return ids;
}

/** The stretch with saved thinking summaries, the messages of each subagent reached from its calls, and every call made in either. */
async function withSubagents(
  db: ArcremoteDb,
  sessionId: string,
  dir: string,
  stretch: SessionMessage[],
  read: HistoryReaders,
): Promise<{ main: SessionMessage[]; nested: SessionMessage[]; calls: Set<string> }> {
  const main = overlayThinking(stretch, listThinkingSummaries(db, sessionId));
  const agentIds = await read.listSubagents(sessionId, { dir });
  let pending = (
    await Promise.all(agentIds.map((agentId) => read.getSubagentMessages(sessionId, agentId, { dir })))
  ).flat();
  // Reached from the stretch's own calls only: a message whose call is in another stretch would land on the main thread.
  const nested: SessionMessage[] = [];
  let calls = toolUseIds(main);
  const allCalls = new Set(calls);
  while (calls.size > 0) {
    const reached = pending.filter(
      (message) => message.parent_tool_use_id !== null && calls.has(message.parent_tool_use_id),
    );
    if (reached.length === 0) break;
    nested.push(...reached);
    const taken = new Set(reached);
    pending = pending.filter((message) => !taken.has(message));
    calls = toolUseIds(reached);
    for (const call of calls) allCalls.add(call);
  }
  return { main, nested, calls: allCalls };
}

/** The last `task_*` messages seen of each task started by one of `calls`, plus, with `unjoined`, those of tasks no call started. */
function taskMessages(db: ArcremoteDb, sessionId: string, calls: Set<string>, unjoined: boolean): SessionMessage[] {
  const events = listTaskEvents(db, sessionId);
  const callOf = new Map<unknown, string>();
  for (const event of events) if (typeof event.tool_use_id === 'string') callOf.set(event.task_id, event.tool_use_id);
  return events
    .filter((event) => {
      const call = callOf.get(event.task_id);
      return call === undefined ? unjoined : calls.has(call);
    })
    .map((message) => ({ ...message, uuid: crypto.randomUUID(), session_id: sessionId }) as unknown as SessionMessage);
}

/** The session's transcript from its last compaction, its subagents, and the `task_*` messages of the tasks it started. */
export async function loadHistory(
  db: ArcremoteDb,
  sessionId: string,
  dir: string,
  read: HistoryReaders = sdkHistoryReaders,
): Promise<SessionMessage[]> {
  const stretch = await loadLastStretch(sessionId, dir, read);
  const { main, nested, calls } = await withSubagents(db, sessionId, dir, stretch, read);
  // The main thread goes last, so the end of the log is the end of the conversation for a viewer that loads that part first.
  return [...nested, ...taskMessages(db, sessionId, calls, true), ...main];
}

/** The transcript between the compaction `boundaryUuid` and the one before it, with its subagents and tasks; null when that compaction is not found. */
export async function loadHistoryBefore(
  db: ArcremoteDb,
  sessionId: string,
  dir: string,
  boundaryUuid: string,
  read: HistoryReaders = sdkHistoryReaders,
): Promise<SessionMessage[] | null> {
  const stretch = await loadStretchBefore(sessionId, dir, boundaryUuid, read);
  if (stretch === null) return null;
  const { main, nested, calls } = await withSubagents(db, sessionId, dir, stretch, read);
  return [...main, ...nested, ...taskMessages(db, sessionId, calls, false)];
}
