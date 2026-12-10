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

/** The main thread across every compaction: the reader starts at the last boundary, so each earlier stretch is read from the entries written before its boundary. */
async function loadMainThread(sessionId: string, dir: string, read: HistoryReaders): Promise<SessionMessage[]> {
  let thread = await read.getSessionMessages(sessionId, { dir, includeSystemMessages: true });
  if (thread[0]?.type !== 'system') return thread;
  const entries: SessionStoreEntry[] = [];
  const collect: SessionStore = {
    append: async (key, batch) => {
      if (key.subpath === undefined) entries.push(...batch);
    },
    load: async () => null,
  };
  await read.importSessionToStore(sessionId, collect, { dir });
  const positions = new Map<unknown, number>(entries.map((entry, i) => [entry.uuid, i]));
  for (;;) {
    const head = thread[0];
    const boundary = head === undefined ? undefined : entries[positions.get(head.uuid) ?? -1];
    if (head === undefined || !isCompactBoundary(boundary)) return thread;
    thread = [withCompaction(head, boundary), ...thread.slice(1)];
    // The boundary's logical parent is the last entry before the compaction, often a system entry the reader leaves out.
    const end = positions.get(boundary.logicalParentUuid);
    if (end === undefined) return thread;
    const ancestors = new Set<unknown>();
    for (let uuid: unknown = boundary.logicalParentUuid; typeof uuid === 'string' && !ancestors.has(uuid); ) {
      ancestors.add(uuid);
      uuid = entries[positions.get(uuid) ?? -1]?.parentUuid;
    }
    const before = entries.slice(0, end + 1);
    const sessionStore: SessionStore = {
      append: async () => {},
      load: async (key) => (key.subpath === undefined ? before : null),
    };
    const earlier = await read.getSessionMessages(sessionId, { dir, includeSystemMessages: true, sessionStore });
    // The reader picks its own last message; a stretch that ends off the chain leading to the compaction is another branch.
    const last = earlier.at(-1);
    if (last === undefined || !ancestors.has(last.uuid)) return thread;
    const seen = new Set(earlier.map((message) => message.uuid));
    // Messages a compaction kept appear on both sides of it; they stay where they happened.
    thread = [...earlier, ...thread.filter((message) => !seen.has(message.uuid))];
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

/** The session's transcript with saved thinking summaries, then each subagent's transcript and the last `task_*` messages seen. */
export async function loadHistory(
  db: ArcremoteDb,
  sessionId: string,
  dir: string,
  read: HistoryReaders = sdkHistoryReaders,
): Promise<SessionMessage[]> {
  const [messages, agentIds] = await Promise.all([
    loadMainThread(sessionId, dir, read),
    read.listSubagents(sessionId, { dir }),
  ]);
  const main = overlayThinking(messages, listThinkingSummaries(db, sessionId));
  const subagents = (
    await Promise.all(agentIds.map((agentId) => read.getSubagentMessages(sessionId, agentId, { dir })))
  ).flat();
  const calls = toolUseIds([...main, ...subagents]);
  // A message whose call is not in the transcript would land on the main thread, so it is left out.
  const nested = subagents.filter(
    (message) => message.parent_tool_use_id !== null && calls.has(message.parent_tool_use_id),
  );
  const tasks = listTaskEvents(db, sessionId).map(
    (message) => ({ ...message, uuid: crypto.randomUUID(), session_id: sessionId }) as unknown as SessionMessage,
  );
  return [...main, ...nested, ...tasks];
}
