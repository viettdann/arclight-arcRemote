import { useSyncExternalStore } from 'react';

const WRAP_LINES_STORAGE_KEY = 'arcremote.wrapLines';

const listeners = new Set<() => void>();

function readWrapLines(): boolean {
  try {
    return localStorage.getItem(WRAP_LINES_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

let currentWrapLines = readWrapLines();

export function setWrapLines(wrap: boolean): void {
  try {
    if (wrap) localStorage.removeItem(WRAP_LINES_STORAGE_KEY);
    else localStorage.setItem(WRAP_LINES_STORAGE_KEY, 'off');
  } catch {
    // Storage can be blocked entirely (private mode); the choice then lasts until the page reloads.
  }
  currentWrapLines = wrap;
  for (const listener of listeners) listener();
}

function subscribeWrapLines(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether files and diffs wrap long lines: one choice for every view, kept in this browser. */
export function useWrapLines(): boolean {
  return useSyncExternalStore(subscribeWrapLines, () => currentWrapLines);
}
