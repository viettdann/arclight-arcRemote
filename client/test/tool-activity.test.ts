import { expect, test } from 'bun:test';
import { activitySummary, mcpToolName, questionAnswers, toolTitle } from '../src/components/chat/tool-activity';

function call(name: string, input: unknown = {}) {
  return { name, input, failed: false };
}

test('edits are named once per file, past three as a count, and an edit still streaming is counted unnamed', () => {
  const edits = ['/repo/a.ts', '/repo/a.ts', '/repo/src/b.tsx', 'C:\\repo\\c.ts', '/repo/d.ts', '/repo/e.ts'].map(
    (file_path) => call('Edit', { file_path }),
  );
  expect(activitySummary([...edits, call('Bash'), call('thinking')])).toBe(
    'Edited a.ts, b.tsx, c.ts +2, ran a command',
  );
  expect(activitySummary([call('Write', '{"file_pa')])).toBe('Edited a file');
});

test('each question gets its own answer, even when an answer holds quotes, commas and sentence ends', () => {
  const input = { questions: [{ question: 'Which file?' }, { question: 'Run "bun test"?' }] };
  const result =
    'Your questions have been answered: "Which file?"="a.ts, b.ts", "Run "bun test"?"="No. Say "skip", then stop". You can now continue with these answers in mind.';
  expect(questionAnswers(input, result)).toEqual([
    { question: 'Which file?', answer: 'a.ts, b.ts' },
    { question: 'Run "bun test"?', answer: 'No. Say "skip", then stop' },
  ]);
});

test('a question the result text does not hold is left without an answer', () => {
  const input = { questions: [{ question: 'Which file?' }] };
  expect(questionAnswers(input, 'The user wants to clarify these questions.')).toEqual([{ question: 'Which file?' }]);
  expect(questionAnswers(input, undefined)).toEqual([{ question: 'Which file?' }]);
});

test('a wakeup that stops the loop says so instead of a delay, and a select query lists the tools it loads', () => {
  expect(toolTitle('ScheduleWakeup', { stop: true, delaySeconds: 60 })).toEqual({ verb: 'Stopped loop', summary: '' });
  expect(toolTitle('ScheduleWakeup', { delaySeconds: 1200, reason: 'watching CI' })).toEqual({
    verb: 'Scheduled wakeup',
    summary: 'in 20m 0s · watching CI',
    body: undefined,
  });
  expect(toolTitle('ToolSearch', { query: 'select:CronCreate,CronList' })).toEqual({
    verb: 'Loaded tools',
    summary: 'CronCreate, CronList',
  });
  expect(toolTitle('ScheduleWakeup', { prompt: '<<autonomous-loop-dynamic>>' })?.body?.text).toBe('Autonomous loop');
});

test('an MCP tool name splits at the first double underscore, keeping single underscores in the server name', () => {
  expect(mcpToolName('mcp__claude_ai_Claude_Docs__batch')).toEqual({ server: 'claude_ai_Claude_Docs', tool: 'batch' });
  expect(mcpToolName('mcp__fast-crawl__crw_scrape')).toEqual({ server: 'fast-crawl', tool: 'crw_scrape' });
  expect(mcpToolName('Read')).toBeUndefined();
});

test('edits to one notebook count as one file, named by its notebook path', () => {
  const edit = call('NotebookEdit', { notebook_path: '/repo/eda.ipynb', new_source: 'x' });
  expect(activitySummary([edit, { ...edit }, call('Bash')])).toBe('Edited eda.ipynb, ran a command');
});

test('a task call names its task by the current or the deprecated id field, and only a blocking TaskOutput waits', () => {
  expect(toolTitle('TaskStop', { shell_id: 'b1' })).toEqual({ verb: 'Stopped task', taskId: 'b1' });
  expect(toolTitle('TaskOutput', { task_id: 't1' })?.verb).toBe('Waited for task');
  expect(toolTitle('TaskOutput', { task_id: 't1', block: false })?.verb).toBe('Checked task');
  expect(toolTitle('BashOutput', { bash_id: 'b2' })).toEqual({ verb: 'Checked task', taskId: 'b2' });
});
