import { useSyncExternalStore } from 'react';

export type Theme = 'system' | 'light' | 'dark';

// The inline script in index.html reads this key too, to set the class before first paint.
const THEME_STORAGE_KEY = 'arcremote.theme';

const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function readTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'light' || stored === 'dark' ? stored : 'system';
  } catch {
    return 'system';
  }
}

let currentTheme = readTheme();

function applyTheme(): void {
  const dark = currentTheme === 'dark' || (currentTheme === 'system' && darkQuery.matches);
  document.documentElement.classList.toggle('dark', dark);
}

function changeTheme(theme: Theme): void {
  currentTheme = theme;
  applyTheme();
  for (const listener of listeners) listener();
}

export function setTheme(theme: Theme): void {
  try {
    if (theme === 'system') localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Storage can be blocked entirely (private mode); the theme then lasts until the page reloads.
  }
  changeTheme(theme);
}

/** Keeps the `dark` class on `<html>` in step with the OS (in System mode) and with a choice made in another tab. */
export function watchTheme(): void {
  applyTheme();
  darkQuery.addEventListener('change', applyTheme);
  window.addEventListener('storage', (event) => {
    if (event.key === THEME_STORAGE_KEY || event.key === null) changeTheme(readTheme());
  });
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, () => currentTheme);
}
