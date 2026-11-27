import type { Database } from 'bun:sqlite';
import { getSessionMessages, type SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { listThinkingSummaries } from '../db';
import { overlayThinking } from './thinking';

export type GetSessionMessages = typeof getSessionMessages;

/** The session's transcript from Claude Code's store, with the thinking summaries this app saved written back in. */
export async function loadHistory(
  db: Database,
  sessionId: string,
  dir: string,
  read: GetSessionMessages = getSessionMessages,
): Promise<SessionMessage[]> {
  const messages = await read(sessionId, { dir, includeSystemMessages: true });
  return overlayThinking(messages, listThinkingSummaries(db, sessionId));
}
