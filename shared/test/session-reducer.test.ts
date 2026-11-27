import { expect, test } from 'bun:test';
import type { LogEvent, LogEventBody } from '../src/events';
import { draftKey, initialSessionState, reduceSession, type SessionState } from '../src/session-reducer';

const SID = 'session-1';

function sdk(message: Record<string, unknown>): LogEventBody {
  return { type: 'sdk', message: { session_id: SID, ...message } } as unknown as LogEventBody;
}

function stream(event: Record<string, unknown>, parent: string | null = null): LogEventBody {
  return sdk({ type: 'stream_event', parent_tool_use_id: parent, uuid: crypto.randomUUID(), event });
}

function assistant(uuid: string, messageId: string, block: Record<string, unknown>): LogEventBody {
  return sdk({
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { id: messageId, role: 'assistant', content: [block] },
  });
}

const userTurn = sdk({
  type: 'user',
  uuid: 'user-1',
  parent_tool_use_id: null,
  message: { role: 'user', content: [{ type: 'text', text: 'list the files' }] },
});

// A turn cut off mid-stream: two finished API messages, then a third whose text block is still arriving.
const bodies: LogEventBody[] = [
  userTurn,
  sdk({ type: 'system', subtype: 'init', uuid: 'sys-1', model: 'claude-test', permissionMode: 'acceptEdits' }),
  sdk({ type: 'system', subtype: 'session_state_changed', uuid: 'sys-2', state: 'running' }),
  // The CLI echoing the message arcremote already appended.
  userTurn,
  stream({ type: 'message_start', message: { id: 'msg_a' } }),
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Need a ' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'listing.' } }),
  stream({ type: 'content_block_stop', index: 0 }),
  assistant('asst-1', 'msg_a', { type: 'thinking', thinking: 'Need a listing.' }),
  stream({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash' } }),
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":' } }),
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"ls"}' } }),
  stream({ type: 'content_block_stop', index: 1 }),
  assistant('asst-2', 'msg_a', { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }),
  {
    type: 'request',
    request: {
      requestId: 'req-1',
      kind: 'approval',
      toolUseID: 'toolu_1',
      toolName: 'Bash',
      input: { command: 'ls' },
      canAlwaysAllow: true,
    },
  },
  { type: 'request_resolved', requestId: 'req-1', outcome: 'allow' },
  sdk({
    type: 'user',
    uuid: 'user-2',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\nb.txt' }] },
  }),
  stream({ type: 'message_start', message: { id: 'msg_b' } }),
  stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'There are ' } }),
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'two' } }),
];

const events: LogEvent[] = bodies.map((body, i) => ({ seq: i + 1, ...body }));

function reduceAll(from: SessionState, list: LogEvent[]): SessionState {
  return list.reduce(reduceSession, from);
}

test('a single pass builds the transcript, the open draft and the tool result', () => {
  const state = reduceAll(initialSessionState, events);

  expect(state.items.map((item) => item.kind)).toEqual(['user', 'thinking', 'tool']);
  expect(state.items[1]).toMatchObject({ kind: 'thinking', text: 'Need a listing.' });
  expect(state.items[2]).toMatchObject({ kind: 'tool', toolUseId: 'toolu_1', input: { command: 'ls' } });
  // Finished blocks left no draft behind; the block still streaming is the only one.
  expect(Object.keys(state.drafts)).toEqual([draftKey(null, 'msg_b', 0)]);
  expect(state.drafts[draftKey(null, 'msg_b', 0)]).toMatchObject({ type: 'text', text: 'There are two' });
  expect(state.toolResults.toolu_1).toEqual({ content: 'a.txt\nb.txt', isError: false });
  expect(state.requests).toEqual([]);
  expect(state.state).toBe('running');
  expect(state.permissionMode).toBe('acceptEdits');
  expect(state.model).toBe('claude-test');
  expect(state.lastSeq).toBe(events.length);
});

test('a user message appended by arcremote and echoed by the CLI appears once', () => {
  const state = reduceAll(initialSessionState, events);
  expect(state.items.filter((item) => item.kind === 'user')).toEqual([
    { kind: 'user', id: 'user-1', parentToolUseId: null, text: 'list the files', images: [] },
  ]);
});

test('a cut at any index resumed with an overlapping tail yields the single-pass state', () => {
  const expected = reduceAll(initialSessionState, events);
  for (let cut = 0; cut <= events.length; cut++) {
    const beforeDisconnect = reduceAll(initialSessionState, events.slice(0, cut));
    // The server resends from an older cursor than the client reached: the three repeated events must not apply twice.
    const resumed = reduceAll(beforeDisconnect, events.slice(Math.max(0, cut - 3)));
    expect(resumed).toEqual(expected);
  }
});

test('a reset discards the state before it, so a full replay yields the single-pass state', () => {
  const expected = reduceAll(initialSessionState, events);
  const midStream = reduceAll(initialSessionState, events.slice(0, 12));
  expect(reduceAll(midStream, [{ seq: 0, type: 'reset' }, ...events])).toEqual(expected);
});

test('a result clears the drafts of an interrupted turn and reports a failed one', () => {
  const state = reduceAll(initialSessionState, [
    ...events,
    {
      seq: events.length + 1,
      ...sdk({ type: 'result', uuid: 'res-1', subtype: 'error_during_execution', is_error: true, errors: ['boom'] }),
    },
  ]);
  expect(state.drafts).toEqual({});
  expect(state.items.at(-1)).toEqual({ kind: 'error', id: 'res-1', parentToolUseId: null, text: 'boom' });
});

test('a turn the user stopped keeps its interruption marker and reports no error', () => {
  const state = reduceAll(initialSessionState, [
    ...events,
    {
      seq: events.length + 1,
      ...sdk({
        type: 'user',
        uuid: 'user-3',
        parent_tool_use_id: null,
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      }),
    },
    {
      seq: events.length + 2,
      ...sdk({
        type: 'result',
        uuid: 'res-2',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'],
      }),
    },
  ]);
  expect(state.items.at(-1)).toMatchObject({ kind: 'user', text: '[Request interrupted by user]' });
  expect(state.items.some((item) => item.kind === 'error')).toBe(false);
});
