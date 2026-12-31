import { expect, test } from 'bun:test';
import type { LogEvent, LogEventBody } from '../src/events';
import {
  draftKey,
  initialSessionState,
  reduceSession,
  reduceSessionBatch,
  type SessionState,
} from '../src/session-reducer';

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

test('a finished thinking block keeps the key it streamed under', () => {
  const thinkingDraft = events.findIndex((event) => event.type === 'sdk' && event.message.type === 'assistant');
  const [streamed] = Object.keys(reduceAll(initialSessionState, events.slice(0, thinkingDraft)).drafts);
  expect(streamed).toBeDefined();
  expect(reduceAll(initialSessionState, events).items[1]).toMatchObject({ kind: 'thinking', draftKey: streamed });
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

test('a batch yields the single-pass state, with the echoed user message once', () => {
  const state = reduceSessionBatch(initialSessionState, events);
  expect(state).toEqual(reduceAll(initialSessionState, events));
  expect(state.items.filter((item) => item.kind === 'user').map((item) => item.id)).toEqual(['user-1']);
});

test('a batch replay resumed with an overlapping tail yields the single-pass state at any cut', () => {
  const expected = reduceAll(initialSessionState, events);
  for (let cut = 0; cut <= events.length; cut++) {
    const beforeDisconnect = reduceSessionBatch(initialSessionState, events.slice(0, cut));
    expect(reduceSessionBatch(beforeDisconnect, events.slice(Math.max(0, cut - 3)))).toEqual(expected);
  }
});

test('a batch with a reset inside it yields the single-pass state', () => {
  const expected = reduceAll(initialSessionState, events);
  const midStream = reduceAll(initialSessionState, events.slice(0, 12));
  expect(reduceSessionBatch(midStream, [{ seq: 0, type: 'reset' }, ...events])).toEqual(expected);
});

test('a batch leaves its input state and the initial state untouched', () => {
  const midStream = reduceAll(initialSessionState, events);
  const itemCount = midStream.items.length;
  const toolResultKeys = Object.keys(midStream.toolResults);
  const nextTurn: LogEvent[] = [
    { seq: 100, ...sdk({ type: 'user', uuid: 'user-3', message: { role: 'user', content: 'and the dirs' } }) },
    { seq: 101, ...assistant('asst-3', 'msg_c', { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: {} }) },
    {
      seq: 102,
      ...sdk({
        type: 'user',
        uuid: 'user-4',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'src' }] },
      }),
    },
  ];
  expect(reduceSessionBatch(midStream, nextTurn).items.length).toBe(itemCount + 2);
  reduceSessionBatch(midStream, [{ seq: 0, type: 'reset' }, ...events, ...nextTurn]);
  expect(midStream.items.length).toBe(itemCount);
  expect(Object.keys(midStream.toolResults)).toEqual(toolResultKeys);
  expect(initialSessionState.items).toEqual([]);
  expect(Object.keys(initialSessionState.toolResults)).toEqual([]);
});

test('a batch of stream deltas keeps the items array', () => {
  const midStream = reduceAll(initialSessionState, events.slice(0, 19));
  const deltas = events.slice(19);
  expect(deltas.length).toBeGreaterThan(0);
  expect(reduceSessionBatch(midStream, deltas).items).toBe(midStream.items);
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

function userText(uuid: string, text: string, extra: Record<string, unknown> = {}): LogEventBody {
  return {
    type: 'history',
    message: {
      type: 'user',
      uuid,
      session_id: SID,
      parent_tool_use_id: null,
      message: { role: 'user', content: text },
      ...extra,
    },
  } as unknown as LogEventBody;
}

test('entries Claude Code writes itself are not user bubbles, and a slash command shows as typed', () => {
  const notification = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
  const list: LogEvent[] = [
    userText('n-1', notification, { origin: { kind: 'task-notification', producer: 'session-task' } }),
    userText('m-1', 'This session is being continued from a previous conversation.', { isCompactSummary: true }),
    userText('o-1', '<local-command-stdout>Bye!</local-command-stdout>'),
    userText('s-1', 'Base directory for this skill: /skills/hello\n\nReply with HELLO', { isSynthetic: true }),
    userText(
      'c-1',
      '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>',
    ),
    userText(
      'c-2',
      '<command-message>arc-kit:arc</command-message>\n<command-name>/arc-kit:arc</command-name>\n<command-args>do it</command-args>',
      {
        origin: { kind: 'human' },
      },
    ),
    // A person quoting a notification or command output in their own message keeps every character of it.
    userText('h-1', `look at this:\n${notification}`, { origin: { kind: 'human' } }),
    userText('h-2', '<local-command-stdout>pasted</local-command-stdout> why?', { origin: { kind: 'human' } }),
  ].map((body, i) => ({ seq: i + 1, ...body }));
  const state = reduceAll(initialSessionState, list);
  expect(state.items.map((item) => (item.kind === 'user' ? [item.id, item.text] : item.kind))).toEqual([
    ['c-1', '/clear'],
    ['c-2', '/arc-kit:arc do it'],
    ['h-1', `look at this:\n${notification}`],
    ['h-2', '<local-command-stdout>pasted</local-command-stdout> why?'],
  ]);
});

test('a mode, model or effort change logged as a status is what a reconnecting viewer reads', () => {
  const state = reduceAll(initialSessionState, [
    ...events,
    {
      seq: events.length + 1,
      ...sdk({ type: 'system', subtype: 'status', uuid: 's-1', status: null, permissionMode: 'bypassPermissions' }),
    },
    {
      seq: events.length + 2,
      ...sdk({ type: 'system', subtype: 'status', uuid: 's-2', status: null, effort: 'xhigh' }),
    },
    { seq: events.length + 3, ...sdk({ type: 'system', subtype: 'status', uuid: 's-3', status: null, model: 'opus' }) },
    {
      seq: events.length + 4,
      ...sdk({ type: 'system', subtype: 'status', uuid: 's-4', status: null, effort: 'turbo' }),
    },
  ]);
  expect(state.permissionMode).toBe('bypassPermissions');
  expect(state.model).toBe('opus');
  // A later status without a valid effort keeps the chosen one.
  expect(state.effort).toBe('xhigh');
});

test('an effort reset to the default clears the chosen level, and the level Claude Code ran on is read with its model', () => {
  const state = reduceAll(initialSessionState, [
    ...events,
    { seq: events.length + 1, ...sdk({ type: 'system', subtype: 'status', uuid: 'e-1', status: null, effort: 'max' }) },
    { seq: events.length + 2, ...sdk({ type: 'system', subtype: 'status', uuid: 'e-2', status: null, effort: null }) },
    {
      seq: events.length + 3,
      ...sdk({
        type: 'system',
        subtype: 'status',
        uuid: 'e-3',
        status: null,
        defaultEffort: { model: 'opus', level: 'medium' },
      }),
    },
  ]);
  expect(state.effort).toBeNull();
  expect(state.defaultEffort).toEqual({ model: 'opus', level: 'medium' });
});

test('an advisor call is answered by the result block of its own assistant message, and names its model', () => {
  const usage = { iterations: [{ type: 'message' }, { type: 'advisor_message', model: 'claude-advisor-test' }] };
  const state = reduceAll(initialSessionState, [
    { seq: 1, ...assistant('a-1', 'msg_a', { type: 'server_tool_use', id: 'srv_1', name: 'advisor', input: {} }) },
    {
      seq: 2,
      ...sdk({
        type: 'assistant',
        uuid: 'a-2',
        parent_tool_use_id: null,
        message: {
          id: 'msg_a',
          role: 'assistant',
          usage,
          content: [
            {
              type: 'advisor_tool_result',
              tool_use_id: 'srv_1',
              content: { type: 'advisor_redacted_result', encrypted_content: 'opaque' },
            },
          ],
        },
      }),
    },
    { seq: 3, ...assistant('a-3', 'msg_b', { type: 'server_tool_use', id: 'srv_2', name: 'advisor', input: {} }) },
    {
      seq: 4,
      ...assistant('a-4', 'msg_b', {
        type: 'advisor_tool_result',
        tool_use_id: 'srv_2',
        content: { type: 'advisor_tool_result_error', error_code: 'overloaded' },
      }),
    },
  ]);
  expect(state.toolResults.srv_1).toEqual({ content: '', isError: false });
  expect(state.toolResults.srv_2?.isError).toBe(true);
  expect(state.advisorModel).toBe('claude-advisor-test');
  expect(state.items.map((item) => item.kind)).toEqual(['tool', 'tool']);
});

function editResult(toolUseResult: unknown, ids: string[] = ['toolu_e']): SessionState {
  const event: LogEvent = {
    seq: 1,
    ...sdk({
      type: 'user',
      uuid: 'user-e',
      parent_tool_use_id: null,
      message: { role: 'user', content: ids.map((id) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })) },
      tool_use_result: toolUseResult,
    }),
  } as LogEvent;
  return reduceSession(initialSessionState, event);
}

test('an edit result keeps the CLI patch hunks for line numbers', () => {
  const state = editResult({
    structuredPatch: [{ oldStart: 90, oldLines: 2, newStart: 90, newLines: 2, lines: [' a', '-b', '+c'] }],
  });
  expect(state.toolResults.toolu_e?.patch).toEqual([{ oldStart: 90, newStart: 90, lines: [' a', '-b', '+c'] }]);
});

test('a malformed patch is dropped rather than numbered wrong', () => {
  const state = editResult({ structuredPatch: [{ oldStart: 0, newStart: 1, lines: ['+x'] }] });
  expect(state.toolResults.toolu_e?.patch).toBeUndefined();
});

test('a message answering two calls attaches its patch to neither', () => {
  const state = editResult({ structuredPatch: [{ oldStart: 1, newStart: 1, lines: ['+x'] }] }, ['toolu_e', 'toolu_f']);
  expect(state.toolResults.toolu_e?.patch).toBeUndefined();
  expect(state.toolResults.toolu_f?.patch).toBeUndefined();
});

function system(seq: number, fields: Record<string, unknown>): LogEvent {
  return { seq, ...sdk({ type: 'system', uuid: `sys-task-${seq}`, ...fields }) } as LogEvent;
}

test('a task run outlives the live task set and keeps its outcome', () => {
  const events = [
    system(1, {
      subtype: 'task_started',
      task_id: 'a1',
      tool_use_id: 'toolu_agent',
      task_type: 'local_agent',
      subagent_type: 'Explore',
      description: 'Find callers',
      prompt: 'Find every caller',
    }),
    system(2, {
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'a1', task_type: 'local_agent', description: 'Find callers' }],
    }),
    system(3, {
      subtype: 'task_progress',
      task_id: 'a1',
      description: 'Find callers',
      usage: { total_tokens: 900, tool_uses: 3, duration_ms: 4000 },
    }),
    system(4, {
      subtype: 'task_notification',
      task_id: 'a1',
      tool_use_id: 'toolu_agent',
      status: 'failed',
      output_file: '',
      summary: 'Ran out of turns',
    }),
    system(5, { subtype: 'background_tasks_changed', tasks: [] }),
  ];
  const state = events.reduce(reduceSession, initialSessionState);
  expect(state.tasks).toEqual([]);
  expect(state.taskRuns.a1).toMatchObject({
    toolUseId: 'toolu_agent',
    subagentType: 'Explore',
    prompt: 'Find every caller',
    status: 'failed',
    summary: 'Ran out of turns',
    usage: { totalTokens: 900, toolUses: 3, durationMs: 4000 },
  });
});

test('a resumed task runs again without its last outcome but keeps its prompt', () => {
  const events = [
    system(1, { subtype: 'task_started', task_id: 'a1', description: 'Review', prompt: 'Review the diff' }),
    system(2, { subtype: 'task_updated', task_id: 'a1', patch: { status: 'killed', error: 'Stopped' } }),
    system(3, { subtype: 'task_started', task_id: 'a1', description: 'Review' }),
  ];
  const state = events.reduce(reduceSession, initialSessionState);
  expect(state.taskRuns.a1).toMatchObject({ status: 'running', prompt: 'Review the diff' });
  expect(state.taskRuns.a1?.error).toBeUndefined();
});

test('a late frame from an earlier run does not end the run shown', () => {
  const events = [
    system(1, { subtype: 'task_started', task_id: 'a1', run_id: 'r1', description: 'Review' }),
    system(2, { subtype: 'task_started', task_id: 'a1', run_id: 'r2', description: 'Review' }),
    system(3, { subtype: 'task_notification', task_id: 'a1', run_id: 'r1', status: 'completed', summary: 'Old' }),
  ];
  const state = events.reduce(reduceSession, initialSessionState);
  expect(state.taskRuns.a1).toMatchObject({ runId: 'r2', status: 'running' });
  expect(state.taskRuns.a1?.summary).toBeUndefined();
});
