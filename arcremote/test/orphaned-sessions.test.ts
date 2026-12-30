import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ArcremoteDb,
  insertWebSession,
  listTaskEvents,
  listThinkingSummaries,
  listWebSessionIds,
  openDb,
  putTaskEvent,
  putThinkingSummary,
  type TaskEventMessage,
} from '../src/db';
import { deleteOrphanedSessionRows } from '../src/session/orphaned-sessions';

const DAY_MS = 24 * 60 * 60_000;
const NOW = Date.UTC(2026, 5, 1);
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
let configDir: string;
let db: ArcremoteDb;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'arcremote-orphans-'));
  process.env.CLAUDE_CONFIG_DIR = configDir;
  db = openDb(':memory:');
});

afterEach(() => {
  db.$client.close();
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(configDir, { recursive: true, force: true });
});

function storeSession(sessionId: string, ageDays: number, lastWriteAgeDays?: number): void {
  const lastWriteMs = lastWriteAgeDays === undefined ? null : NOW - lastWriteAgeDays * DAY_MS;
  insertWebSession(db, { sessionId, permissionMode: 'default', lastWriteMs }, NOW - ageDays * DAY_MS);
  putThinkingSummary(db, sessionId, { messageId: 'msg_1', blockIndex: 0, text: 'thought' });
  putTaskEvent(db, sessionId, { type: 'system', subtype: 'task_started', task_id: 't1' } as TaskEventMessage);
}

function writeTranscript(sessionId: string): void {
  const project = join(configDir, 'projects', '-project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${sessionId}.jsonl`), '');
}

test('only sessions past the cleanup period with no transcript lose their rows', async () => {
  writeTranscript('old-with-transcript');
  storeSession('old-with-transcript', 40);
  storeSession('old-orphan', 40, 35);
  storeSession('old-but-used-lately', 40, 2);
  storeSession('new-without-transcript', 1);

  expect(await deleteOrphanedSessionRows(db, NOW)).toBe(1);

  expect([...listWebSessionIds(db)].sort()).toEqual([
    'new-without-transcript',
    'old-but-used-lately',
    'old-with-transcript',
  ]);
  expect(listThinkingSummaries(db, 'old-orphan')).toEqual([]);
  expect(listTaskEvents(db, 'old-orphan')).toEqual([]);
  expect(listTaskEvents(db, 'old-with-transcript')).toHaveLength(1);
});

test('a longer cleanupPeriodDays in the user settings keeps older sessions', async () => {
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ cleanupPeriodDays: 365 }));
  writeTranscript('other');
  storeSession('old-orphan', 40);

  expect(await deleteOrphanedSessionRows(db, NOW)).toBe(0);
  expect(listWebSessionIds(db).has('old-orphan')).toBe(true);
});

test('nothing is deleted when the transcripts folder cannot be read', async () => {
  storeSession('old-orphan', 40);

  await expect(deleteOrphanedSessionRows(db, NOW)).rejects.toThrow();
  expect(listWebSessionIds(db).has('old-orphan')).toBe(true);
});
