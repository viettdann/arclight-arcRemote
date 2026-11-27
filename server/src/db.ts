import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ApiKeyInfo, CreateKeyResponse } from '@arcremote/shared/api';
import { randomId } from '@arcremote/shared/tunnel';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { type BunSQLiteDatabase, drizzle } from 'drizzle-orm/bun-sqlite';
import V1 from '../migrations/0000_init.sql' with { type: 'text' };
import V2 from '../migrations/0001_add_api_keys_key.sql' with { type: 'text' };
import * as schema from './schema';
import { apiKeys, machines } from './schema';

/** Ordered output of `drizzle-kit generate`; `PRAGMA user_version` counts how many have run. Append only. */
export const MIGRATIONS: readonly string[] = [V1, V2];

export type ServerDb = BunSQLiteDatabase<typeof schema> & { $client: Database };

export function openDb(path: string): ServerDb {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const client = new Database(path, { create: true, strict: true });
  client.run('PRAGMA journal_mode = WAL');
  // The key-to-machines cascade depends on it, and SQLite leaves it off per connection.
  client.run('PRAGMA foreign_keys = ON');
  const row = client.query<{ user_version: number }, []>('PRAGMA user_version').get();
  for (let version = row?.user_version ?? 0; version < MIGRATIONS.length; version++) {
    const migration = MIGRATIONS[version];
    if (migration === undefined) break;
    client.transaction(() => {
      client.run(migration);
      client.run(`PRAGMA user_version = ${version + 1}`);
    })();
  }
  return drizzle({ client, schema });
}

/** What a connecting machine's token is looked up by. */
export function hashApiKey(key: string): string {
  return new Bun.CryptoHasher('sha256').update(key).digest('hex');
}

export function createApiKey(db: ServerDb, name: string, now = Date.now()): CreateKeyResponse {
  const id = randomId('key-', 10);
  const key = randomId('arc-rmt-', 24);
  db.insert(apiKeys)
    .values({ id, name, keyHash: hashApiKey(key), key, createdAt: now, lastUsedAt: null })
    .run();
  return { id, name, key };
}

/** Also stamps the key's `last_used_at`, so call it only to authenticate a connection. */
export function findApiKeyByToken(db: ServerDb, token: string, now = Date.now()): { id: string } | null {
  return (
    db
      .update(apiKeys)
      .set({ lastUsedAt: now })
      .where(eq(apiKeys.keyHash, hashApiKey(token)))
      .returning({ id: apiKeys.id })
      .get() ?? null
  );
}

export function listApiKeys(db: ServerDb): ApiKeyInfo[] {
  return db
    .select({
      id: apiKeys.id,
      name: apiKeys.name,
      key: apiKeys.key,
      createdAt: apiKeys.createdAt,
      lastUsedAt: apiKeys.lastUsedAt,
    })
    .from(apiKeys)
    .orderBy(desc(apiKeys.createdAt), apiKeys.id)
    .all();
}

/** Returns the ids of the machines deleted with the key; empty for an unknown key. */
export function deleteApiKey(db: ServerDb, id: string): string[] {
  return db.transaction((tx): string[] => {
    // Deleted explicitly too, so the result does not depend on the cascade.
    const deleted = tx.delete(machines).where(eq(machines.apiKeyId, id)).returning({ id: machines.id }).all();
    tx.delete(apiKeys).where(eq(apiKeys.id, id)).run();
    return deleted.map((row) => row.id);
  });
}

export interface MachineRow {
  id: string;
  apiKeyId: string;
  name: string | null;
  claimedAt: number;
}

export function listMachines(db: ServerDb): MachineRow[] {
  return db.select().from(machines).orderBy(machines.claimedAt, machines.id).all();
}

export function getMachine(db: ServerDb, id: string): MachineRow | null {
  return db.select().from(machines).where(eq(machines.id, id)).get() ?? null;
}

/** The first key to connect an id owns it; `name` is stored only while the stored name is null. False when another key owns the id. */
export function claimMachine(
  db: ServerDb,
  id: string,
  apiKeyId: string,
  name: string | null,
  now = Date.now(),
): boolean {
  return db.transaction((tx): boolean => {
    tx.insert(machines).values({ id, apiKeyId, name, claimedAt: now }).onConflictDoNothing().run();
    const owner = tx.select({ apiKeyId: machines.apiKeyId }).from(machines).where(eq(machines.id, id)).get();
    if (owner?.apiKeyId !== apiKeyId) return false;
    if (name !== null) {
      tx.update(machines)
        .set({ name })
        .where(and(eq(machines.id, id), isNull(machines.name)))
        .run();
    }
    return true;
  });
}

export function renameMachine(db: ServerDb, id: string, name: string): boolean {
  return db.update(machines).set({ name }).where(eq(machines.id, id)).returning({ id: machines.id }).all().length > 0;
}

export function deleteMachine(db: ServerDb, id: string): boolean {
  return db.delete(machines).where(eq(machines.id, id)).returning({ id: machines.id }).all().length > 0;
}
