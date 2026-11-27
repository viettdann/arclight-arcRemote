import { expect, test } from 'bun:test';
import { activitySummary, questionAnswers } from '../src/components/chat/tool-activity';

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
