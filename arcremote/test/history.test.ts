import { afterEach, expect, jest, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { LogEvent } from '@arcremote/shared/events';
import { initialSessionState, reduceSession, type SessionState } from '@arcremote/shared/session-reducer';
import { openDb, putTaskEvent, type TaskEventMessage } from '../src/db';
import { loadHistory, loadHistoryBefore, readStoredEntry, sdkHistoryReaders } from '../src/session/history';
import { imageAt } from '../src/session/image-refs';
import { SessionError, SessionManager } from '../src/session/session-manager';

const SID = '22222222-2222-4222-8222-222222222222';
const DIR = '/project';
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
const dirs: string[] = [];

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

let clock = 0;
function entry(type: string, uuid: string, parentUuid: string | null, fields: Record<string, unknown>) {
  clock += 1;
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, 0, clock)).toISOString();
  return { type, uuid, parentUuid, isSidechain: false, sessionId: SID, cwd: DIR, timestamp, ...fields };
}

function user(uuid: string, parent: string | null, content: unknown, fields: Record<string, unknown> = {}) {
  return entry('user', uuid, parent, { message: { role: 'user', content }, ...fields });
}

function assistant(uuid: string, parent: string, content: unknown[]) {
  return entry('assistant', uuid, parent, { message: { id: `msg_${uuid}`, role: 'assistant', content } });
}

function boundary(uuid: string, logicalParentUuid: string, preTokens: number, preservedSegment?: object) {
  return entry('system', uuid, null, {
    subtype: 'compact_boundary',
    content: 'Conversation compacted',
    logicalParentUuid,
    compactMetadata: { trigger: 'auto', preTokens, ...(preservedSegment ? { preservedSegment } : {}) },
  });
}

function writeSession(): void {
  const config = mkdtempSync(join(tmpdir(), 'arcremote-history-'));
  dirs.push(config);
  process.env.CLAUDE_CONFIG_DIR = config;
  const project = join(config, 'projects', '-project');
  const text = (value: string) => [{ type: 'text', text: value }];
  const image = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
  const main = [
    user('u1', null, 'first question'),
    assistant('a1', 'u1', [{ type: 'tool_use', id: 'toolu_early', name: 'Agent', input: {} }]),
    user('r1', 'a1', [
      { type: 'tool_result', tool_use_id: 'toolu_early', content: [text('agent done')[0], image('MAIN')] },
    ]),
    assistant('a2', 'r1', text('first answer')),
    // The first compaction names a system entry as its logical parent.
    entry('system', 's1', 'a2', { subtype: 'stop_hook_summary', hookCount: 0, hookInfos: [] }),
    boundary('b1', 's1', 100),
    user('c1', 'b1', 'summary one', { isCompactSummary: true }),
    user('u3', 'c1', 'second question'),
    assistant('a3', 'u3', text('second answer')),
    boundary('b2', 'a3', 200, { headUuid: 'u3', anchorUuid: 'c2', tailUuid: 'a3' }),
    user('c2', 'b2', 'summary two', { isCompactSummary: true }),
    user('u4', 'a3', 'third question'),
    assistant('a4', 'u4', text('third answer')),
  ];
  mkdirSync(join(project, SID, 'subagents'), { recursive: true });
  writeFileSync(join(project, `${SID}.jsonl`), `${main.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const agent = (id: string, toolUseId: string, said: string) => {
    const lines = [
      { ...user(`${id}-u`, null, [...text('go'), image(id)]), isSidechain: true, agentId: id },
      { ...assistant(`${id}-a`, `${id}-u`, text(said)), isSidechain: true, agentId: id },
    ];
    writeFileSync(join(project, SID, 'subagents', `agent-${id}.jsonl`), lines.map((e) => JSON.stringify(e)).join('\n'));
    writeFileSync(
      join(project, SID, 'subagents', `agent-${id}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', toolUseId }),
    );
  };
  agent('early', 'toolu_early', 'early agent');
  agent('gone', 'toolu_gone', 'gone agent');
}

function shown(state: SessionState): unknown[] {
  return state.items.map((item) => {
    if (item.kind === 'text' || item.kind === 'user') return [item.parentToolUseId, item.text];
    if (item.kind === 'compaction') return ['compaction', item.preTokens];
    return [item.parentToolUseId, item.kind];
  });
}

function reduced(history: SessionMessage[]): SessionState {
  return history.reduce<SessionState>(
    (acc, message, i) => reduceSession(acc, { type: 'history', seq: i + 1, message } as LogEvent),
    initialSessionState,
  );
}

test('a compacted session reads back from its last compaction, without subagents whose call came before it', async () => {
  writeSession();
  const history = await loadHistory(openDb(':memory:'), SID, DIR);
  expect(shown(reduced(history))).toEqual([
    ['compaction', 200],
    [null, 'second question'],
    [null, 'second answer'],
    [null, 'third question'],
    [null, 'third answer'],
  ]);
});

test('each earlier stretch reads back from its compaction, keeping kept messages in the later stretch', async () => {
  writeSession();
  const db = openDb(':memory:');
  const middle = await loadHistoryBefore(db, SID, DIR, 'b2');
  // u3 and a3 were kept by the second compaction, so the viewer already has them.
  expect(shown(reduced(middle ?? []))).toEqual([['compaction', 100]]);
  const first = await loadHistoryBefore(db, SID, DIR, 'b1');
  expect(shown(reduced(first ?? []))).toEqual([
    [null, 'first question'],
    [null, 'tool'],
    [null, 'first answer'],
    ['toolu_early', 'go'],
    ['toolu_early', 'early agent'],
  ]);
});

test('a task goes with the stretch whose call started it; a task no call started goes with the last one', async () => {
  writeSession();
  const db = openDb(':memory:');
  const task = (taskId: string, subtype: string, fields: Record<string, unknown>) =>
    putTaskEvent(db, SID, { type: 'system', subtype, task_id: taskId, ...fields } as unknown as TaskEventMessage);
  task('t-early', 'task_started', { tool_use_id: 'toolu_early', description: 'early' });
  task('t-early', 'task_notification', { status: 'completed' });
  task('t-loose', 'task_started', { description: 'loose' });
  const runs = (history: SessionMessage[] | null) => Object.keys(reduced(history ?? []).taskRuns);
  expect(runs(await loadHistory(db, SID, DIR))).toEqual(['t-loose']);
  expect(runs(await loadHistoryBefore(db, SID, DIR, 'b1'))).toEqual(['t-early']);
});

test('a stretch is not read before an id that names no compaction', async () => {
  writeSession();
  const db = openDb(':memory:');
  expect(await loadHistoryBefore(db, SID, DIR, 'u4')).toBeNull();
  expect(await loadHistoryBefore(db, SID, DIR, 'missing')).toBeNull();
});

test('an image from before a compaction, or inside a subagent, is found in the stored transcript', async () => {
  writeSession();
  const stored = async (uuid: string) => imageAt(await readStoredEntry(SID, DIR, uuid, sdkHistoryReaders), 0);
  expect(await stored('r1')).toEqual({ mediaType: 'image/png', data: 'MAIN' });
  expect(await stored('early-u')).toEqual({ mediaType: 'image/png', data: 'early' });
  expect(await stored('missing')).toBeNull();
});

// A queued prompt with a picture is stored as an attachment; the reader gives its message the attachment's `source_uuid`.
function writeQueuedSession(): void {
  const config = mkdtempSync(join(tmpdir(), 'arcremote-history-'));
  dirs.push(config);
  process.env.CLAUDE_CONFIG_DIR = config;
  const project = join(config, 'projects', '-project');
  const image = (data: string) => ({ type: 'image', source: { type: 'base64', media_type: 'image/webp', data } });
  const main = [
    user('q1', null, 'first question'),
    assistant('qa1', 'q1', [{ type: 'text', text: 'working' }]),
    entry('attachment', 'att', 'qa1', {
      attachment: {
        type: 'queued_command',
        prompt: [image('QUEUED'), { type: 'text', text: 'look at this' }],
        source_uuid: 'queued',
        commandMode: 'prompt',
      },
    }),
    assistant('qa2', 'att', [{ type: 'text', text: 'seen it' }]),
    boundary('qb1', 'qa2', 100),
    user('qc1', 'qb1', 'summary', { isCompactSummary: true }),
    user('q2', 'qc1', [image('LATE')]),
    assistant('qa3', 'q2', [{ type: 'text', text: 'late answer' }]),
  ];
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, `${SID}.jsonl`), `${main.map((e) => JSON.stringify(e)).join('\n')}\n`);
}

function countingManager(): { manager: SessionManager; imports: () => number } {
  let calls = 0;
  const manager = new SessionManager({
    db: openDb(':memory:'),
    machineId: 'test-machine',
    clientApp: 'arcremote/test',
    sdk: {
      importSessionToStore: (...args) => {
        calls += 1;
        return sdkHistoryReaders.importSessionToStore(...args);
      },
    },
  });
  return {
    manager,
    imports: () => {
      const seen = calls;
      calls = 0;
      return seen;
    },
  };
}

test('an image sent as a queued attachment is found in the stored transcript by its message uuid', async () => {
  writeQueuedSession();
  const found = await readStoredEntry(SID, DIR, 'queued', sdkHistoryReaders);
  expect(imageAt(found, 0)).toEqual({ mediaType: 'image/webp', data: 'QUEUED' });
});

test('after an earlier stretch is read, its images come from memory without reading the transcript again', async () => {
  writeSession();
  const { manager, imports } = countingManager();
  await manager.historyBefore(DIR, SID, 'b1');
  imports();
  expect(await manager.image(DIR, SID, 'r1', 0)).toEqual({ mediaType: 'image/png', data: 'MAIN' });
  expect(await manager.image(DIR, SID, 'early-u', 0)).toEqual({ mediaType: 'image/png', data: 'early' });
  expect(imports()).toBe(0);
});

test('a queued attachment image in an earlier stretch is served after the stretch is read', async () => {
  writeQueuedSession();
  const { manager, imports } = countingManager();
  await manager.historyBefore(DIR, SID, 'qb1');
  imports();
  expect(await manager.image(DIR, SID, 'queued', 0)).toEqual({ mediaType: 'image/webp', data: 'QUEUED' });
  expect(imports()).toBe(0);
});

test('an image in the log a viewer reads comes from the log', async () => {
  writeQueuedSession();
  const { manager, imports } = countingManager();
  await manager.open(DIR, SID);
  imports();
  expect(await manager.image(DIR, SID, 'q2', 0)).toEqual({ mediaType: 'image/webp', data: 'LATE' });
  expect(imports()).toBe(0);
});

test('an earlier stretch image dropped from memory after its retention is read from the transcript again', async () => {
  writeSession();
  const { manager, imports } = countingManager();
  jest.useFakeTimers();
  try {
    await manager.historyBefore(DIR, SID, 'b1');
    imports();
    jest.advanceTimersByTime(10 * 60_000);
  } finally {
    jest.useRealTimers();
  }
  expect(await manager.image(DIR, SID, 'r1', 0)).toEqual({ mediaType: 'image/png', data: 'MAIN' });
  expect(imports()).toBe(1);
});

test('an image no message holds is not found', async () => {
  writeSession();
  const { manager } = countingManager();
  await manager.historyBefore(DIR, SID, 'b1');
  const error = await manager.image(DIR, SID, 'missing', 0).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SessionError);
  expect(error).toMatchObject({ code: 'image_not_found', status: 404 });
});
