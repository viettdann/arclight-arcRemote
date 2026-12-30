import type { EffortLevel, PermissionMode } from '@arcremote/shared/api';
import { index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  path: text('path').notNull().unique(),
  name: text('name').notNull(),
  lastOpenedAt: integer('last_opened_at').notNull(),
});

export const webSessions = sqliteTable('web_sessions', {
  sessionId: text('session_id').primaryKey(),
  permissionMode: text('permission_mode').$type<PermissionMode>().notNull(),
  model: text('model'),
  effort: text('effort').$type<EffortLevel>(),
  lastWriteMs: integer('last_write_ms'),
  createdAt: integer('created_at').notNull(),
  turnOpen: integer('turn_open', { mode: 'boolean' }).notNull().default(false),
  lastTurnAt: integer('last_turn_at'),
});

export const claudeUsageSamples = sqliteTable('claude_usage_samples', {
  checkedAt: integer('checked_at').primaryKey(),
  fiveHourPercent: real('five_hour_percent'),
  fiveHourResetsAt: integer('five_hour_resets_at'),
  weeklyPercent: real('weekly_percent'),
  weeklyResetsAt: integer('weekly_resets_at'),
});

export const thinkingSummaries = sqliteTable(
  'thinking_summaries',
  {
    sessionId: text('session_id').notNull(),
    messageId: text('message_id').notNull(),
    blockIndex: integer('block_index').notNull(),
    text: text('text').notNull(),
  },
  (table) => [primaryKey({ columns: [table.sessionId, table.messageId, table.blockIndex] })],
);

export const taskEvents = sqliteTable(
  'task_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    sessionId: text('session_id').notNull(),
    taskId: text('task_id').notNull(),
    subtype: text('subtype').notNull(),
    message: text('message', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  },
  (table) => [index('task_events_session_id_idx').on(table.sessionId)],
);

export const deploys = sqliteTable('deploys', {
  projectPath: text('project_path').primaryKey(),
  cwd: text('cwd').notNull(),
  startedAt: integer('started_at'),
  finishedAt: integer('finished_at'),
  exitCode: integer('exit_code'),
});
