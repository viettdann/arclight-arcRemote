import { expect, test } from 'bun:test';
import { defaultModel, latestModels } from '../src/api';

const entry = (value: string, resolvedModel?: string) => ({ value, resolvedModel });

test('latestModels keeps the newest entry of each family and drops the default that duplicates one', () => {
  const picked = latestModels([
    entry('default', 'claude-opus-5-5'),
    entry('opus', 'claude-opus-5-5'),
    entry('fable', 'claude-fable-5-2'),
    entry('haiku', 'claude-haiku-5-5'),
    entry('claude-fable-5-1', 'claude-fable-5-1'),
    entry('claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001'),
    entry('claude-opus-5', 'claude-opus-5'),
    entry('claude-opus-4-8', 'claude-opus-4-8'),
  ]);
  expect(picked.map((model) => model.value)).toEqual(['opus', 'fable', 'haiku']);
});

test('latestModels orders by version when the older entry comes last, ignoring the release date', () => {
  const picked = latestModels([
    entry('claude-sonnet-4-6'),
    entry('claude-sonnet-5'),
    entry('claude-sonnet-4-5-20250929'),
  ]);
  expect(picked.map((model) => model.value)).toEqual(['claude-sonnet-5']);
});

test('latestModels groups 1M variants as their own family and reads no version from the tag', () => {
  const picked = latestModels([
    entry('opus', 'claude-opus-5-5'),
    entry('claude-opus-4-6[1m]', 'claude-opus-4-6[1m]'),
    entry('opus[1m]', 'claude-opus-5-5[1m]'),
    entry('claude-opus-4-8[1m]', 'claude-opus-4-8[1m]'),
  ]);
  expect(picked.map((model) => model.value)).toEqual(['opus', 'opus[1m]']);
});

test('a default on an older version of a listed family gives way to the newest entry of that family', () => {
  const models = [
    entry('default', 'claude-opus-5-5'),
    entry('fable', 'claude-fable-5-2'),
    entry('claude-opus-5-5', 'claude-opus-5-5'),
    entry('opus', 'claude-opus-5-6'),
  ];
  expect(latestModels(models).map((model) => model.value)).toEqual(['fable', 'opus']);
  expect(defaultModel(models)?.value).toBe('opus');
});

test('defaultModel is the default itself when no other entry covers its family', () => {
  expect(defaultModel([entry('default', 'claude-opus-5-5'), entry('glm-4.6')])?.value).toBe('default');
  expect(defaultModel([entry('default'), entry('glm-4.6')])?.value).toBe('default');
});

test('latestModels keeps a default no other entry covers and every non-Claude id', () => {
  const models = [entry('default', 'claude-opus-5-5'), entry('glm-4.6'), entry('glm-4.5')];
  expect(latestModels(models)).toEqual(models);
});
