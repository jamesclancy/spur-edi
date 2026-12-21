import { act, cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTheme, ThemeToggle } from '../src/theme.tsx';
import { themeScript } from '../src/theme-script.ts';

let systemDark = false;
const changeListeners = new Set<() => void>();

beforeEach(() => {
  localStorage.clear();
  document.documentElement.className = '';
  systemDark = false;
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() {
      return systemDark;
    },
    addEventListener: (_: string, fn: () => void) => changeListeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => changeListeners.delete(fn),
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const isDark = () => document.documentElement.classList.contains('dark');

describe('REQ-WEB-007 light and dark themes', () => {
  it('REQ-WEB-007 the theme follows the system preference by default', () => {
    systemDark = true;
    applyTheme();
    expect(isDark()).toBe(true);
    systemDark = false;
    // Runs the exact inline script the layout puts in <head>.
    new Function(themeScript)();
    expect(isDark()).toBe(false);
  });

  it('REQ-WEB-007 the toggle stores the choice and switches the theme', async () => {
    render(<ThemeToggle />);
    const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Theme' });
    expect(select.value).toBe('system');
    await userEvent.selectOptions(select, 'dark');
    expect(isDark()).toBe(true);
    expect(localStorage.getItem('spur-theme')).toBe('dark');
    await userEvent.selectOptions(select, 'system');
    expect(isDark()).toBe(false);
    expect(localStorage.getItem('spur-theme')).toBeNull();
  });

  it('REQ-WEB-007 a system change is followed while the choice is system', () => {
    render(<ThemeToggle />);
    systemDark = true;
    act(() => {
      for (const fn of changeListeners) fn();
    });
    expect(isDark()).toBe(true);
  });
});
