import {
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  type SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { listTaskEvents, listThinkingSummaries, type ArcremoteDb } from '../db';
import { overlayThinking } from './thinking';

export interface HistoryReaders {
  getSessionMessages: typeof getSessionMessages;
  listSubagents: typeof listSubagents;
  getSubagentMessages: typeof getSubagentMessages;
}

export const sdkHistoryReaders: HistoryReaders = { getSessionMessages, listSubagents, getSubagentMessages };

/** The session's transcript with saved thinking summaries, then each subagent's transcript and the last `task_*` messages seen. */
export async function loadHistory(
  db: ArcremoteDb,
  sessionId: string,
  dir: string,
  read: HistoryReaders = sdkHistoryReaders,
): Promise<SessionMessage[]> {
  const [messages, agentIds] = await Promise.all([
    read.getSessionMessages(sessionId, { dir, includeSystemMessages: true }),
    read.listSubagents(sessionId, { dir }),
  ]);
  const main = overlayThinking(messages, listThinkingSummaries(db, sessionId));
  const subagents = await Promise.all(agentIds.map((agentId) => read.getSubagentMessages(sessionId, agentId, { dir })));
  // A message the store could not tie to its call would land on the main thread, so it is left out.
  const nested = subagents.flat().filter((message) => message.parent_tool_use_id !== null);
  const tasks = listTaskEvents(db, sessionId).map(
    (message) => ({ ...message, uuid: crypto.randomUUID(), session_id: sessionId }) as unknown as SessionMessage,
  );
  return [...main, ...nested, ...tasks];
}
