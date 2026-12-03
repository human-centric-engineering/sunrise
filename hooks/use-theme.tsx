'use client';

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';

import {
  PREFERS_DARK_QUERY,
  THEME_STORAGE_KEY,
  readStoredTheme,
  resolveTheme,
  type Theme,
} from '@/lib/theme';

interface ThemeContextValue {
  /** The theme in effect: the visitor's pick, else the device's setting. */
  theme: Theme;
  /** The visitor's explicit pick, or `null` while following the device. */
  choice: Theme | null;
  setTheme: (theme: Theme) => void;
  /** Drop the pick and return to following the device. */
  clearTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function devicePrefersDark(): boolean {
  return window.matchMedia(PREFERS_DARK_QUERY).matches;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // The visitor's explicit pick, and the device's setting, kept apart: only the
  // pick is ever stored, so a visitor who never picks keeps following the
  // device (#756). See `lib/theme.ts`.
  const [stored, setStored] = useState<Theme | null>(() =>
    typeof window === 'undefined' ? null : readStoredTheme()
  );
  const [prefersDark, setPrefersDark] = useState<boolean>(() =>
    typeof window === 'undefined' ? false : devicePrefersDark()
  );
  const theme = resolveTheme(stored, prefersDark);
  // What this tab has done itself. Once it has chosen or cleared, storage no
  // longer speaks for it: a write that failed (storage blocked) would otherwise
  // be read back as "no pick" at the next device switch and lose the choice.
  const sessionIntent = useRef<'chose' | 'cleared' | null>(null);

  useEffect(() => {
    const query = window.matchMedia(PREFERS_DARK_QUERY);
    const onChange = (event: MediaQueryListEvent) => {
      // Re-read storage too: a pick made in another tab outranks the device,
      // unless this tab has chosen or cleared for itself.
      if (sessionIntent.current === null) setStored(readStoredTheme());
      setPrefersDark(event.matches);
    };
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    const root = window.document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(theme);
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    sessionIntent.current = 'chose';
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Storage blocked: the pick still applies for this page view.
    }
    setStored(next);
  }, []);

  const clearTheme = useCallback(() => {
    sessionIntent.current = 'cleared';
    try {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    } catch {
      // Storage blocked: nothing stored to remove; this page view follows the device.
    }
    setStored(null);
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, choice: stored, setTheme, clearTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
}
