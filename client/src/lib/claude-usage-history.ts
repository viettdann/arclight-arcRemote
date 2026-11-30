import type { ClaudeUsageHistoryResponse } from '@arcremote/shared/api';

export type ClaudeUsageSample = ClaudeUsageHistoryResponse['samples'][number];

export const HOUR_MS = 60 * 60_000;
export const DAY_MS = 24 * HOUR_MS;
export const FIVE_HOUR_MS = 5 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;
export const SLOT_MS = 30 * 60_000;
// Two reads of one window can carry slightly different reset times; a larger move is a new window.
const RESET_JUMP_MS = HOUR_MS;

export interface ClaudeUsagePoint {
  at: number;
  percent: number;
  /** What this read added since the previous read of the same window; a window's first read counts from 0. */
  gain: number;
}

export interface ClaudeUsageWindow {
  start: number;
  resetsAt: number | null;
  peak: number;
  points: ClaudeUsagePoint[];
}

/** Splits reads of one limit into its windows: a new one starts when the percent drops, the reset time passes, or it moves by more than an hour. */
export function splitClaudeUsageWindows(
  samples: readonly ClaudeUsageSample[],
  kind: 'fiveHour' | 'weekly',
): ClaudeUsageWindow[] {
  const windowMs = kind === 'fiveHour' ? FIVE_HOUR_MS : WEEK_MS;
  const windows: ClaudeUsageWindow[] = [];
  let current: ClaudeUsageWindow | undefined;
  for (const sample of samples) {
    const percent = kind === 'fiveHour' ? sample.fiveHourPercent : sample.weeklyPercent;
    const resetsAt = kind === 'fiveHour' ? sample.fiveHourResetsAt : sample.weeklyResetsAt;
    if (percent === null) continue;
    const last = current?.points.at(-1);
    if (
      current === undefined ||
      last === undefined ||
      percent < last.percent ||
      // A read at 0% right after a reset carries no reset time, so the next window's first read must not join it.
      (current.resetsAt === null && resetsAt !== null && current.peak <= 0) ||
      (current.resetsAt !== null && sample.checkedAt >= current.resetsAt) ||
      (current.resetsAt !== null && resetsAt !== null && Math.abs(resetsAt - current.resetsAt) > RESET_JUMP_MS)
    ) {
      current = { start: sample.checkedAt, resetsAt: null, peak: 0, points: [] };
      windows.push(current);
    }
    const previous = current.points.at(-1);
    // The very first read has no known baseline, so what it shows is not counted as used at that time.
    const gain = previous ? percent - previous.percent : windows.length === 1 ? 0 : percent;
    current.points.push({ at: sample.checkedAt, percent, gain });
    current.peak = Math.max(current.peak, percent);
    if (resetsAt !== null) current.resetsAt = resetsAt;
    if (current.resetsAt !== null) current.start = current.resetsAt - windowMs;
  }
  return windows;
}

export interface ClaudeUsageSlot {
  from: number;
  to: number;
  gain: number;
  percent: number;
  samples: number;
}

export interface ClaudeFiveHourReport {
  window: ClaudeUsageWindow;
  resetsAt: number;
  slots: ClaudeUsageSlot[];
  /** What the window had used before its first read, when that read is the first in the history. */
  baseline: number;
  /** Where the window ends at its average burn so far, capped at 100. */
  projected: number;
  /** When that burn reaches 100%, if before the reset. */
  hitsLimitAt: number | null;
}

/** The 5-hour window still open at `now`, cut into the reads of each clock-aligned 30 minutes, with a straight-line projection. */
export function claudeFiveHourReport(windows: readonly ClaudeUsageWindow[], now: number): ClaudeFiveHourReport | null {
  const window = windows.at(-1);
  if (!window || window.resetsAt === null || window.resetsAt <= now || window.peak <= 0) return null;
  const slots: ClaudeUsageSlot[] = [];
  let currentSlotStart = Number.NaN;
  for (const point of window.points) {
    const slotStart = Math.floor(point.at / SLOT_MS) * SLOT_MS;
    const slot = slots.at(-1);
    if (slot && currentSlotStart === slotStart) {
      slot.to = point.at;
      slot.gain += point.gain;
      slot.percent = point.percent;
      slot.samples += 1;
    } else {
      currentSlotStart = slotStart;
      slots.push({ from: point.at, to: point.at, gain: point.gain, percent: point.percent, samples: 1 });
    }
  }
  const first = window.points[0];
  const elapsed = Math.max(60_000, now - window.start);
  const perMs = window.peak / elapsed;
  const projected = Math.min(100, Math.round(perMs * FIVE_HOUR_MS));
  const limitAt = window.peak >= 100 ? null : window.start + 100 / perMs;
  return {
    window,
    resetsAt: window.resetsAt,
    slots,
    baseline: first ? first.percent - first.gain : 0,
    projected,
    hitsLimitAt: limitAt !== null && limitAt < window.resetsAt ? limitAt : null,
  };
}

/** Local midnight `daysAgo` days before the day of `now`. */
function startOfDay(now: number, daysAgo: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - daysAgo);
  return date.getTime();
}

export interface ClaudeUsageHeatmapDay {
  dayStart: number;
  /** Highest 5-hour percent read in each local hour that used some; null for an hour with no use. */
  hours: (number | null)[];
}

/** The last seven local days, oldest first, by hour. */
export function claudeUsageHeatmap(fiveHour: readonly ClaudeUsageWindow[], now: number): ClaudeUsageHeatmapDay[] {
  const days: ClaudeUsageHeatmapDay[] = [];
  for (let ago = 6; ago >= 0; ago--) days.push({ dayStart: startOfDay(now, ago), hours: Array(24).fill(null) });
  const first = days[0]?.dayStart ?? now;
  for (const window of fiveHour) {
    for (const point of window.points) {
      if (point.gain <= 0 || point.at < first) continue;
      const day = days.findLast((entry) => entry.dayStart <= point.at);
      if (!day) continue;
      const hour = new Date(point.at).getHours();
      day.hours[hour] = Math.max(day.hours[hour] ?? 0, point.percent);
    }
  }
  return days;
}

export interface ClaudeUsageDay {
  dayStart: number;
  /** Highest 5-hour percent read that day, or null when nothing was used. */
  peak: number | null;
  /** 5-hour windows that used something that day. */
  windows: number;
  /** Weekly percent used that day. */
  weeklyGain: number;
}

/** The last seven local days, newest first. */
export function claudeUsageDaily(fiveHour: readonly ClaudeUsageWindow[], weekly: readonly ClaudeUsageWindow[], now: number): ClaudeUsageDay[] {
  const days: ClaudeUsageDay[] = [];
  for (let ago = 0; ago < 7; ago++) days.push({ dayStart: startOfDay(now, ago), peak: null, windows: 0, weeklyGain: 0 });
  const dayOf = (at: number) => days.find((day) => day.dayStart <= at && at < day.dayStart + DAY_MS);
  for (const window of fiveHour) {
    const counted = new Set<ClaudeUsageDay>();
    for (const point of window.points) {
      const day = point.gain > 0 ? dayOf(point.at) : undefined;
      if (!day) continue;
      day.peak = Math.max(day.peak ?? 0, point.percent);
      if (!counted.has(day)) {
        counted.add(day);
        day.windows += 1;
      }
    }
  }
  for (const window of weekly) {
    for (const point of window.points) {
      const day = dayOf(point.at);
      if (day) day.weeklyGain += point.gain;
    }
  }
  return days;
}

/** The last five weekly windows that used something, newest first. */
export function claudeUsageWeekly(weekly: readonly ClaudeUsageWindow[]): ClaudeUsageWindow[] {
  return weekly
    .filter((window) => window.peak > 0)
    .slice(-5)
    .reverse();
}
