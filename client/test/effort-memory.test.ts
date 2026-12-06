import { expect, test } from 'bun:test';
import { effortForModel } from '../src/components/chat/effort-memory';

const memory = { chosen: { 'claude-opus-5-5': 'xhigh' as const, 'claude-sonnet-5-5': null }, defaults: {} };

test('a model switch starts on the level last picked on that model, else on its default, never on the previous model level', () => {
  expect(effortForModel(memory, 'claude-opus-5-5', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('xhigh');
  expect(effortForModel(memory, 'claude-sonnet-5-5', ['low', 'medium', 'high', 'xhigh', 'max'])).toBeNull();
  expect(effortForModel(memory, 'claude-haiku-5-5', ['low', 'medium', 'high'])).toBeNull();
});

test('a remembered level the model no longer offers falls back to its default', () => {
  const stale = { chosen: { 'claude-opus-4-6': 'xhigh' as const }, defaults: {} };
  expect(effortForModel(stale, 'claude-opus-4-6', ['low', 'medium', 'high', 'max'])).toBeNull();
  expect(effortForModel(stale, 'claude-opus-4-6', undefined)).toBeNull();
});
