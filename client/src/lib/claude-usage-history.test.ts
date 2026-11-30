import { expect, test } from 'bun:test';
import {
  claudeFiveHourReport,
  FIVE_HOUR_MS,
  HOUR_MS,
  splitClaudeUsageWindows,
  type ClaudeUsageSample,
} from './claude-usage-history';

const sample = (checkedAt: number, fiveHourPercent: number, fiveHourResetsAt: number | null): ClaudeUsageSample => ({
  checkedAt,
  fiveHourPercent,
  fiveHourResetsAt,
  weeklyPercent: null,
  weeklyResetsAt: null,
});

test('splitClaudeUsageWindows starts a window on a percent drop, a passed reset, or a reset time that moved over an hour', () => {
  const reset = 5 * HOUR_MS;
  const windows = splitClaudeUsageWindows(
    [
      sample(0, 10, reset),
      sample(HOUR_MS, 30, reset + 60_000),
      sample(HOUR_MS + 1, 31, reset + 3 * HOUR_MS),
      sample(2 * HOUR_MS, 5, reset),
      sample(reset, 8, reset),
      sample(reset + HOUR_MS, 9, reset + 3 * HOUR_MS),
    ],
    'fiveHour',
  );
  expect(windows.map((w) => w.points.map((p) => p.percent))).toEqual([[10, 30], [31], [5], [8], [9]]);
  // The first read ever has no baseline; a read opening a later window counts from 0.
  expect(windows.map((w) => w.points[0]?.gain)).toEqual([0, 31, 5, 8, 9]);
  expect(windows[0]?.points[1]?.gain).toBe(20);
});

test('splitClaudeUsageWindows keeps a 0% read without a reset time out of the next window', () => {
  const reset = 5 * HOUR_MS;
  const windows = splitClaudeUsageWindows(
    [sample(0, 30, reset), sample(reset + 60_000, 0, null), sample(reset + 3 * HOUR_MS, 5, reset + 8 * HOUR_MS)],
    'fiveHour',
  );
  expect(windows.map((w) => w.points.map((p) => p.percent))).toEqual([[30], [0], [5]]);
});

test('claudeFiveHourReport projects the average burn so far and drops a window that has reset', () => {
  const resetsAt = 10 * HOUR_MS;
  const start = resetsAt - FIVE_HOUR_MS;
  const windows = splitClaudeUsageWindows(
    [sample(start - HOUR_MS, 50, start), sample(start + 10 * 60_000, 10, resetsAt), sample(start + HOUR_MS, 30, resetsAt)],
    'fiveHour',
  );
  const report = claudeFiveHourReport(windows, start + 2 * HOUR_MS);
  expect(report?.projected).toBe(75);
  expect(report?.hitsLimitAt).toBeNull();
  expect(claudeFiveHourReport(windows, start + HOUR_MS)?.hitsLimitAt).toBeCloseTo(start + (100 / 30) * HOUR_MS);
  expect(claudeFiveHourReport(windows, resetsAt)).toBeNull();
});
