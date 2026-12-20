import { useSyncExternalStore } from 'react';

export type Theme = 'system' | 'light' | 'dark';
export type Palette = 'github' | 'neutral';

// The inline script in index.html reads these keys too, to set the class and palette before first paint.
const THEME_STORAGE_KEY = 'arcremote.theme';
const PALETTE_STORAGE_KEY = 'arcremote.palette';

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

function readPalette(): Palette {
  try {
    return localStorage.getItem(PALETTE_STORAGE_KEY) === 'neutral' ? 'neutral' : 'github';
  } catch {
    return 'github';
  }
}

let currentTheme = readTheme();
let currentPalette = readPalette();

function applyTheme(): void {
  const root = document.documentElement;
  const dark = currentTheme === 'dark' || (currentTheme === 'system' && darkQuery.matches);
  root.classList.toggle('dark', dark);
  root.dataset.palette = currentPalette;
}

function notify(): void {
  applyTheme();
  for (const listener of listeners) listener();
}

function store(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage can be blocked entirely (private mode); the choice then lasts until the page reloads.
  }
}

export function setTheme(theme: Theme): void {
  store(THEME_STORAGE_KEY, theme === 'system' ? null : theme);
  currentTheme = theme;
  notify();
}

export function setPalette(palette: Palette): void {
  store(PALETTE_STORAGE_KEY, palette === 'github' ? null : palette);
  currentPalette = palette;
  notify();
}

/** Keeps the `dark` class and `data-palette` on `<html>` in step with the OS (in System mode) and with a choice made in another tab. */
export function watchTheme(): void {
  applyTheme();
  darkQuery.addEventListener('change', applyTheme);
  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_STORAGE_KEY && event.key !== PALETTE_STORAGE_KEY && event.key !== null) return;
    currentTheme = readTheme();
    currentPalette = readPalette();
    notify();
  });
}

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, () => currentTheme);
}

export function usePalette(): Palette {
  return useSyncExternalStore(subscribeTheme, () => currentPalette);
}
