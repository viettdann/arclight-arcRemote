import { expect, test } from 'bun:test';
import type { ContextUsageResponse } from '@arcremote/shared/api';
import { contextGauge } from '../src/components/chat/context-meter';

function usage(fields: Partial<ContextUsageResponse>): ContextUsageResponse {
  return { totalTokens: 0, maxTokens: 200_000, categories: [], ...fields };
}

test('a window capped by the auto-compact setting is the limit', () => {
  const gauge = contextGauge(
    usage({
      totalTokens: 100_000,
      maxTokens: 400_000,
      isAutoCompactEnabled: true,
      autoCompactThreshold: 380_000,
    }),
  );
  expect(gauge.limit).toBe(400_000);
  expect(gauge.percent).toBe(25);
  expect(gauge.compactAt).toBe(380_000);
  expect(gauge.tone).toBe('ok');
});

test('the tone follows the compaction point, and the full window once auto-compact is off', () => {
  const near = { totalTokens: 300_000, maxTokens: 400_000, autoCompactThreshold: 320_000 };
  expect(contextGauge(usage({ ...near, isAutoCompactEnabled: true })).tone).toBe('full');
  const off = contextGauge(usage({ ...near, isAutoCompactEnabled: false }));
  expect(off.compactAt).toBeNull();
  expect(off.tone).toBe('near');
});

test('categories outside the prompt are dropped and the rest are shares of what is in it', () => {
  const gauge = contextGauge(
    usage({
      categories: [
        { name: 'System prompt', tokens: 1_000, kind: 'used' },
        { name: 'Messages', tokens: 3_000, kind: 'used' },
        { name: 'Free space', tokens: 150_000, kind: 'free' },
        { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
        { name: 'MCP tools (deferred)', tokens: 9_000, kind: 'deferred' },
      ],
    }),
  );
  expect(gauge.categories.map((c) => [c.name, c.share])).toEqual([
    ['Messages', 75],
    ['System prompt', 25],
  ]);
});
