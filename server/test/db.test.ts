import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey, findApiKeyByToken, hashApiKey, listApiKeys, MIGRATIONS, openDb } from '../src/db';

test('a created key is listed with its value', () => {
  const db = openDb(':memory:');
  const created = createApiKey(db, 'laptop');
  expect(listApiKeys(db)).toMatchObject([{ id: created.id, name: 'laptop', key: created.key }]);
});

test('a key from before keys were stored still authenticates and lists without a value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'arcremote-db-'));
  try {
    const path = join(dir, 'server.db');
    const old = new Database(path, { create: true });
    old.run(MIGRATIONS[0] ?? '');
    old.run('PRAGMA user_version = 1');
    old.run('INSERT INTO api_keys (id, name, key_hash, created_at) VALUES (?, ?, ?, ?)', [
      'key-old',
      'old',
      hashApiKey('arc-rmt-old'),
      1,
    ]);
    old.close();

    const db = openDb(path);
    expect(listApiKeys(db)).toMatchObject([{ id: 'key-old', key: null }]);
    expect(findApiKeyByToken(db, 'arc-rmt-old')).toEqual({ id: 'key-old' });
    db.$client.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
