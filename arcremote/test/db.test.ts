import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkArcremoteDbUpgrade, MIGRATIONS, openDb } from '../src/db';

function withDbFile(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'arcremote-db-'));
  try {
    run(join(dir, 'arcremote.db'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a DB migrated by a newer arcremote is refused, so a rollback never runs on a schema it does not know', () => {
  withDbFile((path) => {
    openDb(path).$client.close();
    const raw = new Database(path);
    raw.run(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    raw.close();

    expect(() => checkArcremoteDbUpgrade(path)).toThrow(/arcremote-db-newer/);
    expect(() => openDb(path)).toThrow(/arcremote-db-newer/);
  });
});

test('check-upgrade passes a current DB and a missing one', () => {
  withDbFile((path) => {
    expect(() => checkArcremoteDbUpgrade(path)).not.toThrow();
    openDb(path).$client.close();
    expect(() => checkArcremoteDbUpgrade(path)).not.toThrow();
  });
});
