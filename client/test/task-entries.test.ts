import { expect, test } from 'bun:test';
import type { SessionState, TaskRun, TranscriptItem } from '@arcremote/shared/session-reducer';
import { taskEntries } from '../src/components/chat/task-entries';

type Input = Pick<SessionState, 'items' | 'toolResults' | 'taskRuns' | 'tasks' | 'state'>;

function call(toolUseId: string, name: string, input: Record<string, unknown>): TranscriptItem {
  return { kind: 'tool', id: `item-${toolUseId}`, parentToolUseId: null, toolUseId, name, input };
}

function run(fields: Partial<TaskRun> & { taskId: string }): TaskRun {
  return { description: '', status: 'running', ...fields };
}

const agentCall = call('toolu_a', 'Agent', { description: 'Find callers', prompt: 'Find', subagent_type: 'Explore' });
const launched = { toolu_a: { content: 'Async agent launched', isError: false } };
const agentRun = run({ taskId: 'a1', toolUseId: 'toolu_a', taskType: 'local_agent', backgrounded: true });

function state(fields: Partial<Input>): Input {
  return { items: [], toolResults: {}, taskRuns: {}, tasks: [], state: 'idle', ...fields };
}

test('a background agent answered by its launch notice stays running while it is in the live set', () => {
  const [entry] = taskEntries(
    state({
      items: [agentCall],
      toolResults: launched,
      taskRuns: { a1: agentRun },
      tasks: [{ taskId: 'a1', taskType: 'local_agent', description: 'Find callers' }],
    }),
  );
  expect(entry).toMatchObject({ key: 'toolu_a', status: 'running', liveTaskId: 'a1' });
});

test('a background agent that left the live set without a notification has no outcome to claim', () => {
  const [entry] = taskEntries(state({ items: [agentCall], toolResults: launched, taskRuns: { a1: agentRun } }));
  expect(entry?.status).toBe('ended');
});

test('a foreground agent with its answer is done', () => {
  const [entry] = taskEntries(
    state({
      items: [agentCall],
      toolResults: { toolu_a: { content: 'Three callers', isError: false } },
      taskRuns: { a1: { ...agentRun, backgrounded: false } },
    }),
  );
  expect(entry?.status).toBe('completed');
});

test('a foreground command with a task run is not listed as a background task', () => {
  const entries = taskEntries(
    state({
      items: [call('toolu_b', 'Bash', { command: 'ls' })],
      toolResults: { toolu_b: { content: 'a\nb', isError: false } },
      taskRuns: { b1: run({ taskId: 'b1', toolUseId: 'toolu_b', taskType: 'local_bash', backgrounded: false }) },
    }),
  );
  expect(entries).toEqual([]);
});
