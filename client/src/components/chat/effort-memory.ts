import { type EffortLevel, EffortLevelSchema } from '@arcremote/shared/api';

/** Per machine, keyed by model value: the effort last picked on that model (null for its default), and the level Claude Code ran it on by default. */
export interface EffortMemory {
  chosen: Record<string, EffortLevel | null>;
  defaults: Record<string, EffortLevel>;
}

const EFFORT_MEMORY_PREFIX = 'arcremote.effort.';

function parseLevels(value: unknown): Record<string, EffortLevel | null> {
  if (typeof value !== 'object' || value === null) return {};
  const out: Record<string, EffortLevel | null> = {};
  for (const [model, level] of Object.entries(value)) {
    const parsed = EffortLevelSchema.nullable().safeParse(level);
    if (parsed.success) out[model] = parsed.data;
  }
  return out;
}

export function readEffortMemory(machineId: string): EffortMemory {
  try {
    const stored = JSON.parse(localStorage.getItem(EFFORT_MEMORY_PREFIX + machineId) ?? '{}');
    const defaults = Object.entries(parseLevels(stored?.defaults)).filter(
      (entry): entry is [string, EffortLevel] => entry[1] !== null,
    );
    return { chosen: parseLevels(stored?.chosen), defaults: Object.fromEntries(defaults) };
  } catch {
    return { chosen: {}, defaults: {} };
  }
}

export function writeEffortMemory(machineId: string, memory: EffortMemory): void {
  try {
    localStorage.setItem(EFFORT_MEMORY_PREFIX + machineId, JSON.stringify(memory));
  } catch {
    // Storage can be blocked entirely (private mode); a model switch then falls back to the model's default.
  }
}

/** The effort a switch to `model` starts on: the level last picked on it if the model still offers it, else its default. */
export function effortForModel(
  memory: EffortMemory,
  model: string,
  supported: readonly EffortLevel[] | undefined,
): EffortLevel | null {
  const chosen = memory.chosen[model] ?? null;
  return chosen !== null && supported?.includes(chosen) ? chosen : null;
}
