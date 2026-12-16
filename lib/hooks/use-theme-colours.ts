'use client';

/**
 * The current values of theme colour variables, for code that draws where a
 * CSS variable cannot reach: a canvas chart (ECharts) is handed colours as
 * plain strings. An SVG chart or a class takes `var(--color-…)` directly and
 * needs none of this (#1444).
 *
 * Read from `<html>`, which carries `.dark` and `data-surface`, so a fork's
 * per-surface override in `app/brand-theme.css` applies. Re-read when either
 * changes. Until mounted (and on the server) each value is `fallback`.
 */

import { useEffect, useState } from 'react';

function read<K extends string>(
  names: Readonly<Record<K, string>>,
  fallback: string
): Record<K, string> {
  const style = typeof document === 'undefined' ? null : getComputedStyle(document.documentElement);
  const out: Partial<Record<K, string>> = {};
  for (const [key, name] of Object.entries<string>(names)) {
    out[key as K] = style?.getPropertyValue(name).trim() || fallback;
  }
  return out as Record<K, string>;
}

/**
 * @param names each key's variable, e.g. `{ ready: '--color-tone-success-foreground' }`.
 *   Keep the object stable (a module constant): it is read again when it changes.
 * @param fallback the value used before the variables can be read.
 */
export function useThemeColours<K extends string>(
  names: Readonly<Record<K, string>>,
  fallback = 'currentColor'
): Record<K, string> {
  const [values, setValues] = useState(() => read(names, fallback));

  useEffect(() => {
    setValues(read(names, fallback));
    const observer = new MutationObserver(() => setValues(read(names, fallback)));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-surface', 'style'],
    });
    return () => observer.disconnect();
  }, [names, fallback]);

  return values;
}
