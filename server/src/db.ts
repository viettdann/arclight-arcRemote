import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ApiKeyInfo, CreateKeyResponse } from '@arcremote/shared/api';
import { randomId } from '@arcremote/shared/tunnel';

const V1 = `
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  api_key_id TEXT NOT NULL REFERENCES api_keys (id) ON DELETE CASCADE,
  name TEXT,
  claimed_at INTEGER NOT NULL
);
CREATE INDEX machines_api_key_id ON machines (api_key_id);
`;

/** Ordered; `PRAGMA user_version` counts how many have run. Append only. */
export const MIGRATIONS: readonly string[] = [V1];

export function openDb(path: string): Database {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true, strict: true });
  db.run('PRAGMA journal_mode = WAL');
  // The key-to-machines cascade depends on it, and SQLite leaves it off per connection.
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

/** The only form of a key the database holds. */
export function hashApiKey(key: string): string {
  return new Bun.CryptoHasher('sha256').update(key).digest('hex');
}

/** The returned `key` exists nowhere else: only its hash is stored. */
export function createApiKey(db: Database, name: string, now = Date.now()): CreateKeyResponse {
  const id = randomId('key-', 10);
  const key = randomId('arc-rmt-', 24);
  db.run('INSERT INTO api_keys (id, name, key_hash, created_at, last_used_at) VALUES (?, ?, ?, ?, NULL)', [
    id,
    name,
    hashApiKey(key),
    now,
  ]);
  return { id, name, key };
}

/** Also stamps the key's `last_used_at`, so call it only to authenticate a connection. */
export function findApiKeyByToken(db: Database, token: string, now = Date.now()): { id: string } | null {
  return db
    .query<{ id: string }, [number, string]>('UPDATE api_keys SET last_used_at = ? WHERE key_hash = ? RETURNING id')
    .get(now, hashApiKey(token));
}

interface ApiKeyRow {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

export function listApiKeys(db: Database): ApiKeyInfo[] {
  return db
    .query<ApiKeyRow, []>('SELECT id, name, created_at, last_used_at FROM api_keys ORDER BY created_at DESC, id')
    .all()
    .map((row) => ({ id: row.id, name: row.name, createdAt: row.created_at, lastUsedAt: row.last_used_at }));
}

/** Returns the ids of the machines deleted with the key; empty for an unknown key. */
export function deleteApiKey(db: Database, id: string): string[] {
  return db.transaction((): string[] => {
    const machineIds = db
      .query<{ id: string }, [string]>('SELECT id FROM machines WHERE api_key_id = ?')
      .all(id)
      .map((row) => row.id);
    // Deleted explicitly too, so the result does not depend on the cascade.
    db.run('DELETE FROM machines WHERE api_key_id = ?', [id]);
    db.run('DELETE FROM api_keys WHERE id = ?', [id]);
    return machineIds;
  })();
}

export interface MachineRow {
  id: string;
  apiKeyId: string;
  name: string | null;
  claimedAt: number;
}

interface MachineDbRow {
  id: string;
  api_key_id: string;
  name: string | null;
  claimed_at: number;
}

function toMachine(row: MachineDbRow): MachineRow {
  return { id: row.id, apiKeyId: row.api_key_id, name: row.name, claimedAt: row.claimed_at };
}

export function listMachines(db: Database): MachineRow[] {
  return db
    .query<MachineDbRow, []>('SELECT id, api_key_id, name, claimed_at FROM machines ORDER BY claimed_at, id')
    .all()
    .map(toMachine);
}

export function getMachine(db: Database, id: string): MachineRow | null {
  const row = db
    .query<MachineDbRow, [string]>('SELECT id, api_key_id, name, claimed_at FROM machines WHERE id = ?')
    .get(id);
  return row ? toMachine(row) : null;
}

/** The first key to connect an id owns it; `name` is stored only while the stored name is null. False when another key owns the id. */
export function claimMachine(
  db: Database,
  id: string,
  apiKeyId: string,
  name: string | null,
  now = Date.now(),
): boolean {
  return db.transaction((): boolean => {
    db.run('INSERT INTO machines (id, api_key_id, name, claimed_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING', [
      id,
      apiKeyId,
      name,
      now,
    ]);
    const owner = db.query<{ api_key_id: string }, [string]>('SELECT api_key_id FROM machines WHERE id = ?').get(id);
    if (owner?.api_key_id !== apiKeyId) return false;
    if (name !== null) db.run('UPDATE machines SET name = ? WHERE id = ? AND name IS NULL', [name, id]);
    return true;
  })();
}

export function renameMachine(db: Database, id: string, name: string): boolean {
  return db.run('UPDATE machines SET name = ? WHERE id = ?', [name, id]).changes > 0;
}

export function deleteMachine(db: Database, id: string): boolean {
  return db.run('DELETE FROM machines WHERE id = ?', [id]).changes > 0;
}
