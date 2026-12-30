import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveSettings } from '@anthropic-ai/claude-agent-sdk';
import { type ArcremoteDb, deleteSessionRows, listWebSessionIdsUnusedSince } from '../db';

const DAY_MS = 24 * 60 * 60_000;
// Claude Code's own default for `cleanupPeriodDays`.
const DEFAULT_CLEANUP_PERIOD_DAYS = 30;
const TRANSCRIPT_EXT = '.jsonl';

/** Throws when any folder cannot be read, so an unreadable transcript is never taken for a missing one. */
async function listTranscriptIds(): Promise<Set<string>> {
  const root = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  const ids = new Set<string>();
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (project.isFile()) continue;
    for (const name of await readdir(join(root, project.name))) {
      if (name.endsWith(TRANSCRIPT_EXT)) ids.add(name.slice(0, -TRANSCRIPT_EXT.length));
    }
  }
  return ids;
}

/** Deletes what is stored for sessions unused for `cleanupPeriodDays` whose transcript is gone; returns how many. */
export async function deleteOrphanedSessionRows(db: ArcremoteDb, now = Date.now()): Promise<number> {
  const { effective } = await resolveSettings({ settingSources: ['user'] });
  const keepMs = (effective.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS) * DAY_MS;
  const unused = listWebSessionIdsUnusedSince(db, now - keepMs);
  if (unused.length === 0) return 0;
  const transcripts = await listTranscriptIds();
  const orphaned = unused.filter((id) => !transcripts.has(id));
  for (const id of orphaned) deleteSessionRows(db, id);
  return orphaned.length;
}
