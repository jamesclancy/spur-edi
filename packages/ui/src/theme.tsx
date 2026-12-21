'use client';
import { useCallback, useSyncExternalStore } from 'react';

export type ThemeChoice = 'system' | 'light' | 'dark';

import { DARK_QUERY, STORAGE_KEY } from './theme-script.ts';

const listeners = new Set<() => void>();

function readChoice(): ThemeChoice {
  const stored = globalThis.localStorage?.getItem(STORAGE_KEY);
  return stored === 'light' || stored === 'dark' ? stored : 'system';
}

/** Adds or removes the `dark` class on <html> for the stored choice and the system preference. */
export function applyTheme(choice: ThemeChoice = readChoice()): void {
  const dark = choice === 'dark' || (choice === 'system' && matchMedia(DARK_QUERY).matches);
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  const media = matchMedia(DARK_QUERY);
  const onSystem = () => {
    applyTheme();
    listener();
  };
  media.addEventListener('change', onSystem);
  return () => {
    listeners.delete(listener);
    media.removeEventListener('change', onSystem);
  };
}

/** The stored theme choice and a setter; `system` (the default) follows the OS (REQ-WEB-007). */
export function useTheme(): [ThemeChoice, (choice: ThemeChoice) => void] {
  const choice = useSyncExternalStore(subscribe, readChoice, () => 'system' as const);
  const setChoice = useCallback((next: ThemeChoice) => {
    if (next === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, next);
    applyTheme(next);
    for (const listener of listeners) listener();
  }, []);
  return [choice, setChoice];
}

const LABELS: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };

/** A labelled select that switches between system, light and dark themes. */
export function ThemeToggle() {
  const [choice, setChoice] = useTheme();
  return (
    <label className="flex items-center gap-2 text-sm">
      <span>Theme</span>
      <select
        className="rounded-md border border-border bg-surface px-2 py-1 text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        value={choice}
        onChange={(event) => setChoice(event.target.value as ThemeChoice)}
      >
        {(Object.keys(LABELS) as ThemeChoice[]).map((key) => (
          <option key={key} value={key}>
            {LABELS[key]}
          </option>
        ))}
      </select>
    </label>
  );
}
