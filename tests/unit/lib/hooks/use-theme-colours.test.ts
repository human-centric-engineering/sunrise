// @vitest-environment happy-dom

/**
 * useThemeColours (#1444): theme variables read as values, for a canvas chart.
 *
 * @see lib/hooks/use-theme-colours.ts
 */

import { afterEach, describe, it, expect } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

import { useThemeColours } from '@/lib/hooks/use-theme-colours';

const NAMES = { ok: '--color-tone-success-foreground', bad: '--color-tone-danger-foreground' };

const root = () => document.documentElement;

describe('useThemeColours', () => {
  afterEach(() => {
    root().removeAttribute('style');
    root().className = '';
  });

  it('reads each variable from <html>', () => {
    root().style.setProperty('--color-tone-success-foreground', '#15803d');
    root().style.setProperty('--color-tone-danger-foreground', '#b91c1c');

    const { result } = renderHook(() => useThemeColours(NAMES));

    expect(result.current).toEqual({ ok: '#15803d', bad: '#b91c1c' });
  });

  it('gives the fallback for a variable that is not set', () => {
    const { result } = renderHook(() => useThemeColours(NAMES, 'grey'));

    expect(result.current).toEqual({ ok: 'grey', bad: 'grey' });
  });

  it('reads again when the theme changes, as a dark-mode switch does', async () => {
    root().style.setProperty('--color-tone-success-foreground', '#15803d');
    const { result } = renderHook(() => useThemeColours(NAMES));
    expect(result.current.ok).toBe('#15803d');

    act(() => {
      root().style.setProperty('--color-tone-success-foreground', '#86efac');
      root().classList.add('dark');
    });

    await waitFor(() => expect(result.current.ok).toBe('#86efac'));
  });

  it('stops watching once unmounted', () => {
    root().style.setProperty('--color-tone-success-foreground', '#15803d');
    const { result, unmount } = renderHook(() => useThemeColours(NAMES));
    unmount();

    root().style.setProperty('--color-tone-success-foreground', '#000001');
    root().classList.add('dark');

    expect(result.current.ok).toBe('#15803d');
  });
});
