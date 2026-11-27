import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const apiKeys = sqliteTable('api_keys', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  // Null on keys created before keys were stored; those can be used and deleted but not shown.
  key: text('key'),
  createdAt: integer('created_at').notNull(),
  lastUsedAt: integer('last_used_at'),
});

export const machines = sqliteTable(
  'machines',
  {
    id: text('id').primaryKey(),
    apiKeyId: text('api_key_id')
      .notNull()
      .references(() => apiKeys.id, { onDelete: 'cascade' }),
    name: text('name'),
    claimedAt: integer('claimed_at').notNull(),
  },
  (table) => [index('machines_api_key_id').on(table.apiKeyId)],
);
