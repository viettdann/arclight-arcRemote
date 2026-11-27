import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { PermissionMode, Project } from '@arcremote/shared/api';
import { randomId, randomMachineId } from '@arcremote/shared/tunnel';

const V1 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  last_opened_at INTEGER NOT NULL
);
CREATE TABLE web_sessions (
  session_id TEXT PRIMARY KEY,
  permission_mode TEXT NOT NULL,
  model TEXT,
  last_write_ms INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE thinking_summaries (
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  block_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (session_id, message_id, block_index)
);
`;

/** Ordered; `PRAGMA user_version` counts how many have run. Append only. */
export const MIGRATIONS: readonly string[] = [V1];

export function openDb(path: string): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA foreign_keys = ON');
  const row = db.query<{ user_version: number }, []>('PRAGMA user_version').get();
  for (let version = row?.user_version ?? 0; version < MIGRATIONS.length; version++) {
    const sql = MIGRATIONS[version];
    if (sql === undefined) break;
    db.transaction(() => {
      db.run(sql);
      db.run(`PRAGMA user_version = ${version + 1}`);
    })();
  }
  return db;
}

/** The id this data directory answers to: fixed on first start, and a different `ARCREMOTE_ID` afterwards is refused. */
export function getOrCreateMachineId(db: Database, configured: string | undefined): string {
  const stored = db.query<{ value: string }, [string]>('SELECT value FROM meta WHERE key = ?').get('machine_id');
  if (stored) {
    if (configured !== undefined && configured !== stored.value) {
      throw new Error(
        `arcremote-identity: this data directory belongs to machine "${stored.value}", but ARCREMOTE_ID is "${configured}"`,
      );
    }
    return stored.value;
  }
  const id = configured ?? randomMachineId();
  db.run('INSERT INTO meta (key, value) VALUES (?, ?)', ['machine_id', id]);
  return id;
}

interface ProjectRow {
  id: string;
  path: string;
  name: string;
  last_opened_at: number;
}

function toProject(row: ProjectRow): Project {
  return { id: row.id, path: row.path, name: row.name, lastOpenedAt: row.last_opened_at };
}

export function listProjects(db: Database): Project[] {
  return db
    .query<ProjectRow, []>('SELECT id, path, name, last_opened_at FROM projects ORDER BY last_opened_at DESC')
    .all()
    .map(toProject);
}

export function getProject(db: Database, id: string): Project | null {
  const row = db
    .query<ProjectRow, [string]>('SELECT id, path, name, last_opened_at FROM projects WHERE id = ?')
    .get(id);
  return row ? toProject(row) : null;
}

/** Inserts the path, or stamps `last_opened_at` when it is already open. */
export function openProject(db: Database, path: string, now = Date.now()): Project {
  const row = db
    .query<ProjectRow, [string, string, string, number]>(
      `INSERT INTO projects (id, path, name, last_opened_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (path) DO UPDATE SET last_opened_at = excluded.last_opened_at
       RETURNING id, path, name, last_opened_at`,
    )
    .get(randomId('prj-', 10), path, basename(path) || path, now);
  if (!row) throw new Error(`arcremote-db: could not open project ${path}`);
  return toProject(row);
}

export function deleteProject(db: Database, id: string): boolean {
  return db.run('DELETE FROM projects WHERE id = ?', [id]).changes > 0;
}

export interface WebSession {
  sessionId: string;
  permissionMode: PermissionMode;
  model: string | null;
  /** The transcript's `lastModified` when this app last wrote it; null until the first `Query` exits. */
  lastWriteMs: number | null;
  createdAt: number;
}

interface WebSessionRow {
  session_id: string;
  permission_mode: string;
  model: string | null;
  last_write_ms: number | null;
  created_at: number;
}

function toWebSession(row: WebSessionRow): WebSession {
  return {
    sessionId: row.session_id,
    permissionMode: row.permission_mode as PermissionMode,
    model: row.model,
    lastWriteMs: row.last_write_ms,
    createdAt: row.created_at,
  };
}

export function getWebSession(db: Database, sessionId: string): WebSession | null {
  const row = db
    .query<WebSessionRow, [string]>(
      'SELECT session_id, permission_mode, model, last_write_ms, created_at FROM web_sessions WHERE session_id = ?',
    )
    .get(sessionId);
  return row ? toWebSession(row) : null;
}

export function listWebSessionIds(db: Database): Set<string> {
  const rows = db.query<{ session_id: string }, []>('SELECT session_id FROM web_sessions').all();
  return new Set(rows.map((row) => row.session_id));
}

export function insertWebSession(
  db: Database,
  session: { sessionId: string; permissionMode: PermissionMode; model?: string | null; lastWriteMs?: number | null },
  now = Date.now(),
): void {
  db.run(
    'INSERT INTO web_sessions (session_id, permission_mode, model, last_write_ms, created_at) VALUES (?, ?, ?, ?, ?)',
    [session.sessionId, session.permissionMode, session.model ?? null, session.lastWriteMs ?? null, now],
  );
}

export function setWebSessionPermissionMode(db: Database, sessionId: string, mode: PermissionMode): void {
  db.run('UPDATE web_sessions SET permission_mode = ? WHERE session_id = ?', [mode, sessionId]);
}

export function setWebSessionModel(db: Database, sessionId: string, model: string | null): void {
  db.run('UPDATE web_sessions SET model = ? WHERE session_id = ?', [model, sessionId]);
}

export function setWebSessionLastWrite(db: Database, sessionId: string, lastWriteMs: number): void {
  db.run('UPDATE web_sessions SET last_write_ms = ? WHERE session_id = ?', [lastWriteMs, sessionId]);
}

export function deleteWebSession(db: Database, sessionId: string): void {
  db.run('DELETE FROM web_sessions WHERE session_id = ?', [sessionId]);
}

export interface ThinkingSummary {
  messageId: string;
  blockIndex: number;
  text: string;
}

export function putThinkingSummary(db: Database, sessionId: string, summary: ThinkingSummary): void {
  db.run(
    `INSERT INTO thinking_summaries (session_id, message_id, block_index, text) VALUES (?, ?, ?, ?)
     ON CONFLICT (session_id, message_id, block_index) DO UPDATE SET text = excluded.text`,
    [sessionId, summary.messageId, summary.blockIndex, summary.text],
  );
}

export function listThinkingSummaries(db: Database, sessionId: string): ThinkingSummary[] {
  return db
    .query<{ message_id: string; block_index: number; text: string }, [string]>(
      'SELECT message_id, block_index, text FROM thinking_summaries WHERE session_id = ?',
    )
    .all(sessionId)
    .map((row) => ({ messageId: row.message_id, blockIndex: row.block_index, text: row.text }));
}

/** Gives a fork the summaries of its source; a fork keeps the API message ids the summaries are keyed by. */
export function copyThinkingSummaries(db: Database, fromSessionId: string, toSessionId: string): void {
  db.run(
    `INSERT OR REPLACE INTO thinking_summaries (session_id, message_id, block_index, text)
     SELECT ?, message_id, block_index, text FROM thinking_summaries WHERE session_id = ?`,
    [toSessionId, fromSessionId],
  );
}

export function deleteThinkingSummaries(db: Database, sessionId: string): void {
  db.run('DELETE FROM thinking_summaries WHERE session_id = ?', [sessionId]);
}
