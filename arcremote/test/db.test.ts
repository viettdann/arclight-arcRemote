import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import { checkArcremoteDbUpgrade, getKnownModels, MIGRATIONS, openDb, putKnownModels } from '../src/db';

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

test('a model list stored by another Claude Code version reads back empty, so the picker asks the new one', () => {
  withDbFile((path) => {
    const db = openDb(path);
    const models = [{ value: 'opus', displayName: 'Opus', description: '' }] as ModelInfo[];
    putKnownModels(db, models);
    expect(getKnownModels(db)).toEqual(models);

    db.$client.run("UPDATE meta SET value = ? WHERE key = 'known_models'", [JSON.stringify(models)]);
    expect(getKnownModels(db)).toEqual([]);

    const older = JSON.stringify({ claudeCodeVersion: '0.0.1', models });
    db.$client.run("UPDATE meta SET value = ? WHERE key = 'known_models'", [older]);
    expect(getKnownModels(db)).toEqual([]);
    db.$client.close();
  });
});
