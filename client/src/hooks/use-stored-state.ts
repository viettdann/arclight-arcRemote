import { type Dispatch, type SetStateAction, useEffect, useState } from 'react';

// sessionStorage: what is typed outlives navigation and reloads in this tab, and is dropped with the tab.
function readStoredState<T>(key: string): T | undefined {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

export function clearStoredState(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Blocked storage held nothing to clear.
  }
}

/** `useState` kept under `key`; a value equal to `initial` is not stored. */
export function useStoredState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readStoredState<T>(key) ?? initial);
  const serialized = JSON.stringify(value);
  const empty = JSON.stringify(initial);
  useEffect(() => {
    try {
      if (serialized === empty) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, serialized);
    } catch {
      // Storage can be blocked entirely (private mode); the value then lives as long as the component.
    }
  }, [key, serialized, empty]);
  return [value, setValue];
}
