import { constants, Database } from 'bun:sqlite';
import type { ModelInfo, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { EffortLevel, PermissionMode, Project } from '@arcremote/shared/api';
import { randomId, randomMachineId } from '@arcremote/shared/tunnel';
import { and, asc, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite';
import V1 from '../migrations/0000_init.sql' with { type: 'text' };
import V2 from '../migrations/0001_create_claude_usage_samples.sql' with { type: 'text' };
import V3 from '../migrations/0002_create_task_events.sql' with { type: 'text' };
import V4 from '../migrations/0003_add_web_sessions_turn_open.sql' with { type: 'text' };
import V5 from '../migrations/0004_add_web_sessions_effort.sql' with { type: 'text' };
import V6 from '../migrations/0005_add_web_sessions_last_turn_at.sql' with { type: 'text' };
import V7 from '../migrations/0006_create_deploys.sql' with { type: 'text' };
import { sdkClaudeCodeVersion } from './claude-bin';
import * as schema from './schema';
import { claudeUsageSamples, deploys, meta, projects, taskEvents, thinkingSummaries, webSessions } from './schema';

/** Ordered output of `drizzle-kit generate`; `PRAGMA user_version` counts how many have run. Append only. */
export const MIGRATIONS: readonly string[] = [V1, V2, V3, V4, V5, V6, V7];

export type ArcremoteDb = BunSQLiteDatabase<typeof schema> & { $client: Database };

/** The migrations already applied; throws when the DB is newer than this binary, so an older build never runs on a schema it doesn't know. */
function arcremoteDbVersion(client: Database): number {
  const current = client.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version ?? 0;
  if (current > MIGRATIONS.length) {
    throw new Error(
      `arcremote-db-newer: arcremote.db has ${current} migrations applied, but this arcremote knows only ${MIGRATIONS.length}`,
    );
  }
  return current;
}

/** Throws when this binary can't open the DB at `path`, without writing to it; a missing DB passes. */
export function checkArcremoteDbUpgrade(path: string): void {
  if (!existsSync(path)) return;
  // A read-only open of a WAL DB needs its `-wal` file, which SQLite deletes on the last clean close; without one nothing is writing, so open it immutable.
  const client = existsSync(`${path}-wal`)
    ? new Database(path, { readonly: true })
    : new Database(
        `${pathToFileURL(path).href}?mode=ro&immutable=1`,
        constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
      );
  try {
    arcremoteDbVersion(client);
  } finally {
    client.close();
  }
}

export function openDb(path: string): ArcremoteDb {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const client = new Database(path, { create: true, strict: true });
  client.run('PRAGMA journal_mode = WAL');
  client.run('PRAGMA busy_timeout = 5000');
  client.run('PRAGMA synchronous = NORMAL');
  client.run('PRAGMA foreign_keys = ON');
  for (let version = arcremoteDbVersion(client); version < MIGRATIONS.length; version++) {
    const migration = MIGRATIONS[version];
    if (migration === undefined) break;
    client.transaction(() => {
      client.run(migration);
      client.run(`PRAGMA user_version = ${version + 1}`);
    })();
  }
  return drizzle({ client, schema });
}

/** The id this data directory answers to: fixed on first start, and a different `ARCREMOTE_ID` afterwards is refused. */
export function getOrCreateMachineId(db: ArcremoteDb, configured: string | undefined): string {
  const stored = db.select({ value: meta.value }).from(meta).where(eq(meta.key, 'machine_id')).get();
  if (stored) {
    if (configured !== undefined && configured !== stored.value) {
      throw new Error(
        `arcremote-identity: this data directory belongs to machine "${stored.value}", but ARCREMOTE_ID is "${configured}"`,
      );
    }
    return stored.value;
  }
  const id = configured ?? randomMachineId();
  db.insert(meta).values({ key: 'machine_id', value: id }).run();
  return id;
}

const KNOWN_MODELS_KEY = 'known_models';

/** The model list the last Claude Code process reported; empty until one has started, and after Claude Code changes version, since aliases such as `opus` then name newer models. */
export function getKnownModels(db: ArcremoteDb): ModelInfo[] {
  const row = db.select({ value: meta.value }).from(meta).where(eq(meta.key, KNOWN_MODELS_KEY)).get();
  if (!row) return [];
  // arcremote 1.8.1 and earlier stored a bare array, with no version to check.
  const stored = JSON.parse(row.value) as ModelInfo[] | { claudeCodeVersion: string; models: ModelInfo[] };
  if (Array.isArray(stored) || stored.claudeCodeVersion !== sdkClaudeCodeVersion) return [];
  return stored.models;
}

export function putKnownModels(db: ArcremoteDb, models: ModelInfo[]): void {
  putMetaJson(db, KNOWN_MODELS_KEY, { claudeCodeVersion: sdkClaudeCodeVersion, models });
}

const KNOWN_TERMINAL_COMMANDS_KEY = 'known_terminal_commands';

/** The terminal-only command names the last session's `init` reported; empty until a session has sent a message. */
export function getKnownTerminalCommands(db: ArcremoteDb): string[] {
  const row = db.select({ value: meta.value }).from(meta).where(eq(meta.key, KNOWN_TERMINAL_COMMANDS_KEY)).get();
  return row ? (JSON.parse(row.value) as string[]) : [];
}

export function putKnownTerminalCommands(db: ArcremoteDb, names: string[]): void {
  putMetaJson(db, KNOWN_TERMINAL_COMMANDS_KEY, names);
}

function putMetaJson(db: ArcremoteDb, key: string, data: unknown): void {
  const value = JSON.stringify(data);
  db.insert(meta).values({ key, value }).onConflictDoUpdate({ target: meta.key, set: { value } }).run();
}

// The usage page looks back five weekly windows.
const USAGE_SAMPLE_KEEP_MS = 36 * 24 * 60 * 60_000;

export type ClaudeUsageSample = typeof claudeUsageSamples.$inferSelect;

/** Keeps a read only when a percent moved since the last kept one, and drops reads past the page's reach. */
export function recordClaudeUsageSample(db: ArcremoteDb, sample: ClaudeUsageSample): void {
  const last = db.select().from(claudeUsageSamples).orderBy(desc(claudeUsageSamples.checkedAt)).limit(1).get();
  if (last?.fiveHourPercent === sample.fiveHourPercent && last.weeklyPercent === sample.weeklyPercent) return;
  db.insert(claudeUsageSamples).values(sample).onConflictDoNothing().run();
  db.delete(claudeUsageSamples)
    .where(lt(claudeUsageSamples.checkedAt, sample.checkedAt - USAGE_SAMPLE_KEEP_MS))
    .run();
}

export function listClaudeUsageSamples(db: ArcremoteDb): ClaudeUsageSample[] {
  return db.select().from(claudeUsageSamples).orderBy(asc(claudeUsageSamples.checkedAt)).all();
}

export function listProjects(db: ArcremoteDb): Project[] {
  return db.select().from(projects).orderBy(desc(projects.lastOpenedAt)).all();
}

export function getProject(db: ArcremoteDb, id: string): Project | null {
  return db.select().from(projects).where(eq(projects.id, id)).get() ?? null;
}

/** Inserts the path, or stamps `last_opened_at` when it is already open. */
export function openProject(db: ArcremoteDb, path: string, now = Date.now()): Project {
  const row = db
    .insert(projects)
    .values({ id: randomId('prj-', 10), path, name: basename(path) || path, lastOpenedAt: now })
    .onConflictDoUpdate({ target: projects.path, set: { lastOpenedAt: now } })
    .returning()
    .get();
  if (!row) throw new Error(`arcremote-db: could not open project ${path}`);
  return row;
}

export function deleteProject(db: ArcremoteDb, id: string): boolean {
  return db.delete(projects).where(eq(projects.id, id)).returning({ id: projects.id }).all().length > 0;
}

export type DeployRow = typeof deploys.$inferSelect;

export function getDeploy(db: ArcremoteDb, projectPath: string): DeployRow | null {
  return db.select().from(deploys).where(eq(deploys.projectPath, projectPath)).get() ?? null;
}

export function putDeployCwd(db: ArcremoteDb, projectPath: string, cwd: string): void {
  db.insert(deploys)
    .values({ projectPath, cwd })
    .onConflictDoUpdate({ target: deploys.projectPath, set: { cwd } })
    .run();
}

export function deleteDeploy(db: ArcremoteDb, projectPath: string): void {
  db.delete(deploys).where(eq(deploys.projectPath, projectPath)).run();
}

/** Replaces the last run; one with no `finishedAt` is still running, or was cut off with arcremote. */
export function putDeployRun(
  db: ArcremoteDb,
  projectPath: string,
  run: Pick<DeployRow, 'startedAt' | 'finishedAt' | 'exitCode'>,
): void {
  db.update(deploys).set(run).where(eq(deploys.projectPath, projectPath)).run();
}

export interface WebSession {
  sessionId: string;
  permissionMode: PermissionMode;
  model: string | null;
  effort: EffortLevel | null;
  /** The transcript's `lastModified` when this app last wrote it; null until the first `Query` exits. */
  lastWriteMs: number | null;
  createdAt: number;
  /** True from a send until its result; still true after a restart means the turn was cut off. */
  turnOpen: boolean;
  /** When a turn was last sent or finished through this app; null until one was. */
  lastTurnAt: number | null;
}

export function getWebSession(db: ArcremoteDb, sessionId: string): WebSession | null {
  return db.select().from(webSessions).where(eq(webSessions.sessionId, sessionId)).get() ?? null;
}

export function listWebSessionIds(db: ArcremoteDb): Set<string> {
  const rows = db.select({ sessionId: webSessions.sessionId }).from(webSessions).all();
  return new Set(rows.map((row) => row.sessionId));
}

export function insertWebSession(
  db: ArcremoteDb,
  session: {
    sessionId: string;
    permissionMode: PermissionMode;
    model?: string | null;
    effort?: EffortLevel | null;
    lastWriteMs?: number | null;
  },
  now = Date.now(),
): void {
  db.insert(webSessions)
    .values({
      sessionId: session.sessionId,
      permissionMode: session.permissionMode,
      model: session.model ?? null,
      effort: session.effort ?? null,
      lastWriteMs: session.lastWriteMs ?? null,
      createdAt: now,
    })
    .run();
}

export function setWebSessionPermissionMode(db: ArcremoteDb, sessionId: string, mode: PermissionMode): void {
  db.update(webSessions).set({ permissionMode: mode }).where(eq(webSessions.sessionId, sessionId)).run();
}

export function setWebSessionModel(db: ArcremoteDb, sessionId: string, model: string | null): void {
  db.update(webSessions).set({ model }).where(eq(webSessions.sessionId, sessionId)).run();
}

export function setWebSessionEffort(db: ArcremoteDb, sessionId: string, effort: EffortLevel | null): void {
  db.update(webSessions).set({ effort }).where(eq(webSessions.sessionId, sessionId)).run();
}

export function setWebSessionLastWrite(db: ArcremoteDb, sessionId: string, lastWriteMs: number): void {
  db.update(webSessions)
    // A row with no turn recorded keeps its previous write time as one, so a rename does not count as activity.
    .set({ lastWriteMs, lastTurnAt: sql`coalesce(${webSessions.lastTurnAt}, ${webSessions.lastWriteMs})` })
    .where(eq(webSessions.sessionId, sessionId))
    .run();
}

export function setWebSessionLastTurn(db: ArcremoteDb, sessionId: string, lastTurnAt: number): void {
  db.update(webSessions).set({ lastTurnAt }).where(eq(webSessions.sessionId, sessionId)).run();
}

export function setWebSessionTurnOpen(db: ArcremoteDb, sessionId: string, turnOpen: boolean): void {
  db.update(webSessions).set({ turnOpen }).where(eq(webSessions.sessionId, sessionId)).run();
}

/** Drops everything stored for a session; its transcript is Claude Code's and stays. */
export function deleteSessionRows(db: ArcremoteDb, sessionId: string): void {
  db.transaction((tx) => {
    tx.delete(webSessions).where(eq(webSessions.sessionId, sessionId)).run();
    tx.delete(thinkingSummaries).where(eq(thinkingSummaries.sessionId, sessionId)).run();
    tx.delete(taskEvents).where(eq(taskEvents.sessionId, sessionId)).run();
  });
}

/** Sessions neither created nor written by this app since `before`. */
export function listWebSessionIdsUnusedSince(db: ArcremoteDb, before: number): string[] {
  return db
    .select({ sessionId: webSessions.sessionId })
    .from(webSessions)
    .where(
      and(lt(webSessions.createdAt, before), or(isNull(webSessions.lastWriteMs), lt(webSessions.lastWriteMs, before))),
    )
    .all()
    .map((row) => row.sessionId);
}

export interface ThinkingSummary {
  messageId: string;
  blockIndex: number;
  text: string;
}

export function putThinkingSummary(db: ArcremoteDb, sessionId: string, summary: ThinkingSummary): void {
  db.insert(thinkingSummaries)
    .values({ sessionId, ...summary })
    .onConflictDoUpdate({
      target: [thinkingSummaries.sessionId, thinkingSummaries.messageId, thinkingSummaries.blockIndex],
      set: { text: summary.text },
    })
    .run();
}

export function listThinkingSummaries(db: ArcremoteDb, sessionId: string): ThinkingSummary[] {
  return db
    .select({
      messageId: thinkingSummaries.messageId,
      blockIndex: thinkingSummaries.blockIndex,
      text: thinkingSummaries.text,
    })
    .from(thinkingSummaries)
    .where(eq(thinkingSummaries.sessionId, sessionId))
    .all();
}

/** Gives a fork the summaries of its source; a fork keeps the API message ids the summaries are keyed by. */
export function copyThinkingSummaries(db: ArcremoteDb, fromSessionId: string, toSessionId: string): void {
  db.run(
    sql`INSERT OR REPLACE INTO ${thinkingSummaries} (session_id, message_id, block_index, text)
        SELECT ${toSessionId}, message_id, block_index, text FROM ${thinkingSummaries} WHERE session_id = ${fromSessionId}`,
  );
}

export type TaskEventMessage = Extract<
  SDKMessage,
  { type: 'system'; subtype: 'task_started' | 'task_progress' | 'task_updated' | 'task_notification' }
>;

/** Every `task_*` message but progress, which keeps only its latest, so a session read back from disk replays its tasks. */
export function putTaskEvent(db: ArcremoteDb, sessionId: string, message: TaskEventMessage): void {
  db.transaction((tx) => {
    if (message.subtype === 'task_progress') {
      tx.delete(taskEvents)
        .where(
          and(
            eq(taskEvents.sessionId, sessionId),
            eq(taskEvents.taskId, message.task_id),
            eq(taskEvents.subtype, 'task_progress'),
          ),
        )
        .run();
    }
    tx.insert(taskEvents)
      .values({ sessionId, taskId: message.task_id, subtype: message.subtype, message: { ...message } })
      .run();
  });
}

export function listTaskEvents(db: ArcremoteDb, sessionId: string): Record<string, unknown>[] {
  return db
    .select({ message: taskEvents.message })
    .from(taskEvents)
    .where(eq(taskEvents.sessionId, sessionId))
    .orderBy(asc(taskEvents.id))
    .all()
    .map((row) => row.message);
}

/** A fork keeps the tool-use ids its source's tasks are joined by. */
export function copyTaskEvents(db: ArcremoteDb, fromSessionId: string, toSessionId: string): void {
  db.run(
    sql`INSERT INTO ${taskEvents} (session_id, task_id, subtype, message)
        SELECT ${toSessionId}, task_id, subtype, message FROM ${taskEvents} WHERE session_id = ${fromSessionId} ORDER BY id`,
  );
}
