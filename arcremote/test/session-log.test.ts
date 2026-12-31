import { expect, test } from 'bun:test';
import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { LogEvent } from '@arcremote/shared/events';
import {
  initialSessionState,
  reduceSession,
  reduceSessionBatch,
  type SessionState,
  type TranscriptItem,
} from '@arcremote/shared/session-reducer';
import { openDb, putTaskEvent, type TaskEventMessage } from '../src/db';
import { type HistoryReaders, loadHistory } from '../src/session/history';
import { imageAt, withImageRefs } from '../src/session/image-refs';
import { LiveSession, type QueryFn } from '../src/session/live-session';
import { SessionLog } from '../src/session/session-log';
import { eventStream, eventStreamCursor } from '../src/session/sse';

const SID = '11111111-1111-4111-8111-111111111111';
const AGENT = 'toolu_agent';

function sdk(message: Record<string, unknown>): SDKMessage {
  return { session_id: SID, ...message } as unknown as SDKMessage;
}

function stream(event: Record<string, unknown>, parent: string | null = null): SDKMessage {
  return sdk({ type: 'stream_event', parent_tool_use_id: parent, uuid: crypto.randomUUID(), event });
}

function assistant(
  uuid: string,
  messageId: string,
  block: Record<string, unknown>,
  parent: string | null = null,
): SDKMessage {
  return sdk({
    type: 'assistant',
    uuid,
    parent_tool_use_id: parent,
    message: { id: messageId, role: 'assistant', content: [block] },
  });
}

function textBlock(index: number, parts: string[], parent: string | null = null): SDKMessage[] {
  return [
    stream({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, parent),
    ...parts.map((text) => stream({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }, parent)),
    stream({ type: 'content_block_stop', index }, parent),
  ];
}

const thinkingStream: SDKMessage[] = [
  stream({ type: 'message_start', message: { id: 'msg_1' } }),
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Need a ' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'listing.' } }),
  stream({ type: 'content_block_stop', index: 0 }),
];

// One API message arrives as one `assistant` message per block; a subagent streams in its own scope during the second tool call.
const turn: SDKMessage[] = [
  sdk({
    type: 'user',
    uuid: 'user-1',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: 'look around' }] },
  }),
  ...thinkingStream,
  assistant('a-1', 'msg_1', { type: 'thinking', thinking: 'Need a listing.' }),
  ...textBlock(1, ['I will ', 'look ', 'around.']),
  assistant('a-2', 'msg_1', { type: 'text', text: 'I will look around.' }),
  stream({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: AGENT, name: 'Agent' } }),
  stream({
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'input_json_delta', partial_json: '{"prompt":"go"}' },
  }),
  stream({ type: 'content_block_stop', index: 2 }),
  assistant('a-3', 'msg_1', { type: 'tool_use', id: AGENT, name: 'Agent', input: { prompt: 'go' } }),
  stream({ type: 'content_block_start', index: 3, content_block: { type: 'tool_use', id: 'toolu_ls', name: 'Bash' } }),
  stream({ type: 'message_start', message: { id: 'msg_sub' } }, AGENT),
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, AGENT),
  stream({ type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '{"command":' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Sub ' } }, AGENT),
  stream({ type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: '"ls"}' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'report.' } }, AGENT),
  stream({ type: 'content_block_stop', index: 0 }, AGENT),
  assistant('s-1', 'msg_sub', { type: 'text', text: 'Sub report.' }, AGENT),
  stream({ type: 'content_block_stop', index: 3 }),
  assistant('a-4', 'msg_1', { type: 'tool_use', id: 'toolu_ls', name: 'Bash', input: { command: 'ls' } }),
  stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
  stream({ type: 'message_stop' }),
  stream({ type: 'message_stop' }, AGENT),
  sdk({
    type: 'user',
    uuid: 'user-2',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ls', content: 'a.txt' }] },
  }),
  stream({ type: 'message_start', message: { id: 'msg_2' } }),
  ...textBlock(0, ['One ', 'file.']),
  assistant('a-5', 'msg_2', { type: 'text', text: 'One file.' }),
  stream({ type: 'message_stop' }),
  sdk({ type: 'result', subtype: 'success', uuid: 'result-1', is_error: false, result: 'One file.' }),
];

function reduceAll(events: LogEvent[]): SessionState {
  return events.reduce(reduceSession, initialSessionState);
}

function isStream(event: LogEvent): boolean {
  return event.type === 'sdk' && event.message.type === 'stream_event';
}

// Only a view that saw the block stream has its draft key; a coalesced replay never does.
function withoutDraftKey(item: TranscriptItem): TranscriptItem {
  return item.kind === 'thinking' ? { ...item, draftKey: undefined } : item;
}

test('a replay after coalescing reduces to the same items as the uncoalesced stream', () => {
  const log = new SessionLog();
  const delivered: LogEvent[] = [];
  log.subscribe((event) => delivered.push(event));
  let midBlockChecked = false;

  for (const message of turn) {
    log.append({ type: 'sdk', message });
    if (message.type === 'assistant' || message.type === 'result') log.coalesce(message);

    const full = reduceAll(delivered);
    const replayed = reduceAll(log.since(0));
    expect(replayed.items.map(withoutDraftKey)).toEqual(full.items.map(withoutDraftKey));
    // While blocks are still arriving, a reload must also restore the half-written ones.
    expect(replayed.drafts).toEqual(full.drafts);
    if (log.lastSeq === 24) {
      // The main thread's Bash call and the subagent's text are both mid-block, after three coalesced blocks.
      expect(Object.keys(full.drafts).sort()).toEqual(['main:msg_1:3', `${AGENT}:msg_sub:0`].sort());
      expect(full.drafts[`${AGENT}:msg_sub:0`]?.text).toBe('Sub report.');
      expect(log.since(0).filter(isStream).length).toBeLessThan(delivered.filter(isStream).length);
      midBlockChecked = true;
    }
  }

  expect(midBlockChecked).toBe(true);
  expect(delivered.map((event) => event.seq)).toEqual(turn.map((_, index) => index + 1));
  expect(log.since(0).some(isStream)).toBe(false);
  expect(reduceAll(log.since(0)).items.map((item) => item.id)).toEqual([
    'user-1',
    'a-1:0',
    'a-2:0',
    'a-3:0',
    's-1:0',
    'a-4:0',
    'a-5:0',
  ]);
});

test('coalescing leaves an earlier since() snapshot intact and keeps the remaining events in order', () => {
  const log = new SessionLog();
  const kept = [
    sdk({ type: 'user', uuid: 'user-1', parent_tool_use_id: null, message: { role: 'user', content: 'hi' } }),
    sdk({ type: 'system', subtype: 'status', uuid: 'status-1' }),
  ].map((message) => log.append({ type: 'sdk', message }).seq);
  for (const message of textBlock(0, ['Hello ', 'there.'])) log.append({ type: 'sdk', message });
  const snap = log.since(0);
  const snapLength = snap.length;

  const reply = assistant('a-1', 'msg_1', { type: 'text', text: 'Hello there.' });
  kept.push(log.append({ type: 'sdk', message: reply }).seq);
  log.coalesce(reply);

  // A since() that returned a view of the stored array would lose these to the in-place compaction.
  expect(snap.length).toBe(snapLength);
  expect(snap.filter(isStream).length).toBe(4);
  expect(log.since(0).some(isStream)).toBe(false);
  expect(log.since(0).map((event) => event.seq)).toEqual(kept);

  for (const message of textBlock(0, ['Bye.'])) log.append({ type: 'sdk', message });
  const result = sdk({ type: 'result', subtype: 'success', uuid: 'result-1', is_error: false, result: 'Bye.' });
  kept.push(log.append({ type: 'sdk', message: result }).seq);
  log.coalesce(result);
  expect(log.since(0).map((event) => event.seq)).toEqual(kept);
});

test('since(seq) after a disconnect returns each later event once', () => {
  const log = new SessionLog();
  const seen: number[] = [];
  const unsubscribe = log.subscribe((event) => seen.push(event.seq));
  for (const message of turn.slice(0, 4)) log.append({ type: 'sdk', message });
  unsubscribe();
  const cursor = seen.at(-1) ?? 0;

  // The first thinking block completes while the subscriber is away, which coalesces events on both sides of the cursor.
  for (const message of turn.slice(4, 9)) {
    log.append({ type: 'sdk', message });
    if (message.type === 'assistant') log.coalesce(message);
  }

  expect(cursor).toBe(4);
  expect(log.since(cursor).map((event) => event.seq)).toEqual([7, 8, 9]);
  expect(log.since(log.lastSeq)).toEqual([]);
});

interface Frame {
  id: string;
  event: LogEvent;
}

async function readFrames(response: Response, count: number): Promise<Frame[]> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('the response has no body');
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = '';
  while (frames.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
      const lines = buffer.slice(0, end).split('\n');
      buffer = buffer.slice(end + 2);
      const id = lines.find((line) => line.startsWith('id: '))?.slice(4);
      const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
      if (id !== undefined && data !== undefined) frames.push({ id, event: JSON.parse(data) as LogEvent });
    }
  }
  return frames;
}

test('a foreign epoch gets reset first and then the whole log', async () => {
  const log = new SessionLog();
  for (const message of turn.slice(0, 3)) log.append({ type: 'sdk', message });
  const abort = new AbortController();
  try {
    const foreign = await readFrames(eventStream(log, 'another-epoch:2', abort.signal), 4);
    expect(foreign.map((frame) => frame.id)).toEqual([0, 1, 2, 3].map((seq) => `${log.epoch}:${seq}`));
    expect(foreign[0]?.event).toEqual({ type: 'reset', seq: 0 });
    expect(foreign.slice(1).map((frame) => frame.event)).toEqual(log.since(0));

    // The same cursor under the log's own epoch resumes without a reset.
    const resumed = await readFrames(eventStream(log, `${log.epoch}:2`, abort.signal), 1);
    expect(resumed.map((frame) => frame.id)).toEqual([`${log.epoch}:3`]);
  } finally {
    abort.abort();
  }
  expect(log.subscriberCount).toBe(0);
});

test('a reopened stream resumes from its query, and the browser retry header beats a stale query', async () => {
  const log = new SessionLog();
  for (const message of turn.slice(0, 3)) log.append({ type: 'sdk', message });
  const url = `http://arcremote/events?lastEventId=${encodeURIComponent(`${log.epoch}:1`)}`;
  const abort = new AbortController();
  try {
    const reopened = await readFrames(eventStream(log, eventStreamCursor(new Request(url)), abort.signal), 2);
    expect(reopened.map((frame) => frame.id)).toEqual([`${log.epoch}:2`, `${log.epoch}:3`]);

    const retried = new Request(url, { headers: { 'last-event-id': `${log.epoch}:2` } });
    const resumed = await readFrames(eventStream(log, eventStreamCursor(retried), abort.signal), 1);
    expect(resumed.map((frame) => frame.id)).toEqual([`${log.epoch}:3`]);
  } finally {
    abort.abort();
  }
});

function scriptedQuery(messages: SDKMessage[]): QueryFn {
  return (() => {
    const run = (async function* () {
      for (const message of messages) yield message;
    })();
    return Object.assign(run, {
      initializationResult: async () => ({ commands: [], models: [] }),
      close: () => {},
    });
  }) as unknown as QueryFn;
}

test('an empty final thinking block is filled from its deltas and comes back through loadHistory', async () => {
  const db = openDb(':memory:');
  const log = new SessionLog();
  const live = new LiveSession({
    db,
    sessionId: SID,
    machineId: 'test-machine',
    dir: '/project',
    log,
    start: 'create',
    permissionMode: 'default',
    clientApp: 'arcremote/test',
    query: scriptedQuery([
      ...thinkingStream,
      assistant('a-1', 'msg_1', { type: 'thinking', thinking: '', signature: 'sig' }),
      ...textBlock(1, ['Done.']),
      assistant('a-2', 'msg_1', { type: 'text', text: 'Done.' }),
      sdk({ type: 'result', subtype: 'success', uuid: 'result-1', is_error: false, result: 'Done.' }),
    ]),
  });
  await live.closed;

  const items = reduceAll(log.since(0)).items;
  expect(items).toContainEqual({ kind: 'thinking', id: 'a-1:0', parentToolUseId: null, text: 'Need a listing.' });

  // Claude Code's transcript keeps the block as it was delivered: empty.
  const stored = (uuid: string, block: Record<string, unknown>): SessionMessage => ({
    type: 'assistant',
    uuid,
    session_id: SID,
    message: { id: 'msg_1', role: 'assistant', content: [block] },
    parent_tool_use_id: null,
    parent_agent_id: null,
  });
  const transcript = [
    stored('a-1', { type: 'thinking', thinking: '', signature: 'sig' }),
    stored('a-2', { type: 'text', text: 'Done.' }),
  ];
  const read: HistoryReaders = {
    getSessionMessages: async () => transcript,
    listSubagents: async () => [],
    getSubagentMessages: async () => [],
    importSessionToStore: async () => {},
  };

  const history = await loadHistory(db, SID, '/project', read);
  expect(history.map((entry) => entry.message)).toEqual([
    { id: 'msg_1', role: 'assistant', content: [{ type: 'thinking', thinking: 'Need a listing.', signature: 'sig' }] },
    { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
  ]);
  expect(await loadHistory(openDb(':memory:'), SID, '/project', read)).toEqual(transcript);
});

test('a session read back from disk keeps its subagents and how its tasks ended', async () => {
  const db = openDb(':memory:');
  const call = {
    type: 'assistant',
    uuid: 'a-1',
    session_id: SID,
    parent_tool_use_id: null,
    parent_agent_id: null,
    message: { id: 'msg_1', role: 'assistant', content: [{ type: 'tool_use', id: AGENT, name: 'Agent', input: {} }] },
  } as SessionMessage;
  const inner = (uuid: string, parent: string | null) =>
    ({
      type: 'assistant',
      uuid,
      session_id: SID,
      parent_tool_use_id: parent,
      parent_agent_id: null,
      message: { id: `msg_${uuid}`, role: 'assistant', content: [{ type: 'text', text: uuid }] },
    }) as SessionMessage;
  const task = (fields: Record<string, unknown>) =>
    putTaskEvent(db, SID, { type: 'system', task_id: 'a1', ...fields } as unknown as TaskEventMessage);
  // Each patch of an update carries only what changed, and a resumed run's start carries no prompt.
  task({ subtype: 'task_started', run_id: 'r1', tool_use_id: AGENT, prompt: 'Look', is_backgrounded: false });
  task({ subtype: 'task_updated', run_id: 'r1', patch: { is_backgrounded: true } });
  task({ subtype: 'task_updated', run_id: 'r1', patch: { status: 'completed' } });
  task({ subtype: 'task_started', run_id: 'r2', tool_use_id: AGENT });
  task({ subtype: 'task_notification', run_id: 'r2', status: 'failed', summary: 'Gave up' });
  const read: HistoryReaders = {
    getSessionMessages: async () => [call],
    listSubagents: async () => ['a1'],
    getSubagentMessages: async () => [inner('found', AGENT), inner('orphan', null)],
    importSessionToStore: async () => {},
  };

  const history = await loadHistory(db, SID, '/project', read);
  const state = history.reduce<SessionState>(
    (acc, message, i) => reduceSession(acc, { type: 'history', seq: i + 1, message } as LogEvent),
    initialSessionState,
  );
  expect(state.items.map((item) => [item.parentToolUseId, item.kind === 'text' ? item.text : item.kind])).toEqual([
    [AGENT, 'found'],
    [null, 'tool'],
  ]);
  expect(state.taskRuns.a1).toMatchObject({
    toolUseId: AGENT,
    prompt: 'Look',
    backgrounded: true,
    status: 'failed',
    summary: 'Gave up',
  });
});

async function readTail(log: SessionLog): Promise<LogEvent[]> {
  const abort = new AbortController();
  const reader = eventStream(log, null, abort.signal, { tail: true }).body?.getReader();
  const decoder = new TextDecoder();
  let text = '';
  // The stream never ends by itself: it is read until it has sent the newest event.
  while (!text.includes(`id: ${log.epoch}:${log.lastSeq}\n`)) text += decoder.decode((await reader?.read())?.value);
  abort.abort();
  return text.split('\n').flatMap((line) => (line.startsWith('data: ') ? [JSON.parse(line.slice(6)) as LogEvent] : []));
}

test('a tail replay plus the events before it is the whole conversation, with a half-written reply intact', async () => {
  const log = new SessionLog();
  const add = (message: SDKMessage) => {
    log.append({ type: 'sdk', message });
    if (message.type === 'assistant') log.coalesce(message);
  };
  add(sdk({ type: 'system', subtype: 'init', uuid: 'init', model: 'claude-test', permissionMode: 'plan' }));
  add(
    sdk({ type: 'system', subtype: 'task_started', uuid: 't', task_id: 't-1', tool_use_id: AGENT, description: 'dig' }),
  );
  const filler = 'x'.repeat(10_000);
  for (let i = 0; i < 60; i++) add(assistant(`a-${i}`, `msg-${i}`, { type: 'text', text: `${i} ${filler}` }));
  // A subagent called long ago is still talking, and the newest reply has one block done and one arriving.
  add(assistant('sub-1', 'msg_sub', { type: 'text', text: 'found it' }, AGENT));
  add(stream({ type: 'message_start', message: { id: 'msg_live' } }));
  add(assistant('live-0', 'msg_live', { type: 'text', text: 'done block' }));
  add(stream({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }));
  add(stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'arriving' } }));

  const [reset, ...replayed] = await readTail(log);
  if (reset?.type !== 'reset' || reset.earlierBefore === undefined) throw new Error('the replay is not a tail');
  const tail = reduceSessionBatch(initialSessionState, [reset, ...replayed]);
  const earlier = reduceSessionBatch(
    initialSessionState,
    log.before(Number(reset.earlierBefore.split(':').at(-1))) ?? [],
  );
  const full = reduceSessionBatch(initialSessionState, log.since(0));
  expect(tail.items.length).toBeLessThan(20);
  expect([...earlier.items, ...tail.items]).toEqual(full.items);
  expect(tail.drafts).toEqual(full.drafts);
  expect(Object.keys(tail.drafts)).toEqual(['main:msg_live:1']);
  expect([tail.model, tail.permissionMode]).toEqual(['claude-test', 'plan']);
  // The run names the subagent's call, which keeps its rows off the main thread until the call itself is read.
  expect(tail.taskRuns['t-1']?.toolUseId).toBe(AGENT);
});

test('an image reference finds its image again, and a type the image route must not serve stays inline', () => {
  const image = (media_type: string, data: string) => ({ type: 'image', source: { type: 'base64', media_type, data } });
  const message = {
    type: 'user',
    uuid: 'u-1',
    message: {
      role: 'user',
      content: [
        image('image/png', 'AAAA'),
        { type: 'tool_result', tool_use_id: 't', content: [image('text/html', 'EVIL'), image('image/jpeg', 'BBBB')] },
      ],
    },
  };
  const sent = JSON.stringify(withImageRefs(message));
  expect(sent).not.toContain('AAAA');
  expect(sent).not.toContain('BBBB');
  expect(sent).toContain('EVIL');
  expect(sent).toContain('{"type":"ref","message":"u-1","index":1}');
  expect(imageAt(message, 0)).toEqual({ mediaType: 'image/png', data: 'AAAA' });
  expect(imageAt(message, 1)).toEqual({ mediaType: 'image/jpeg', data: 'BBBB' });
  expect(imageAt(message, 2)).toBeNull();
});
