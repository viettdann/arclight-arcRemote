import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LogEvent } from '@arcremote/shared/events';
import { initialSessionState, reduceSession, type SessionState } from '@arcremote/shared/session-reducer';
import { openDb } from '../src/db';
import { loadHistory } from '../src/session/history';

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
  const main = [
    user('u1', null, 'first question'),
    assistant('a1', 'u1', [{ type: 'tool_use', id: 'toolu_early', name: 'Agent', input: {} }]),
    user('r1', 'a1', [{ type: 'tool_result', tool_use_id: 'toolu_early', content: 'agent done' }]),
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
      { ...user(`${id}-u`, null, 'go'), isSidechain: true, agentId: id },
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

test('a session compacted twice reads back whole from disk, without subagents whose call is gone', async () => {
  writeSession();
  const history = await loadHistory(openDb(':memory:'), SID, DIR);
  const state = history.reduce<SessionState>(
    (acc, message, i) => reduceSession(acc, { type: 'history', seq: i + 1, message } as LogEvent),
    initialSessionState,
  );
  expect(shown(state)).toEqual([
    [null, 'first question'],
    [null, 'tool'],
    [null, 'first answer'],
    ['compaction', 100],
    [null, 'second question'],
    [null, 'second answer'],
    ['compaction', 200],
    [null, 'third question'],
    [null, 'third answer'],
    ['toolu_early', 'go'],
    ['toolu_early', 'early agent'],
  ]);
});
