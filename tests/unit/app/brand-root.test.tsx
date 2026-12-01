// @vitest-environment happy-dom

/**
 * The root layout with app/brand-root.ts as Sunrise ships it (sunrise#1200).
 *
 * `app/brand-root.ts` is a fork-owned scaffold: no font classes and no extra
 * root metadata. This file reads it for real and pins that the root layout is
 * then exactly as it was before the seam existed: no class attribute on
 * `<html>`, and root metadata of the app URL (#1205), brand title and
 * description only. A
 * filled scaffold is covered in brand-root-filled.test.tsx.
 *
 * FORK NOTE: a fork that fills the scaffold is expected to fail the matching
 * case here. Pin your values rather than deleting the case, so whatever you
 * have NOT filled keeps its guard.
 *
 * @see app/brand-root.ts · app/layout.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';

// The suite-wide analytics mock has no provider; the layout only names it here.
vi.mock('@/lib/analytics', () => ({ AnalyticsProvider: () => null }));

vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ 'x-surface': 'consumer' })),
}));

import RootLayout, { metadata } from '@/app/layout';
import { brandFontClassName, brandRootMetadata } from '@/app/brand-root';
import { BRAND } from '@/lib/brand';

describe('app/brand-root.ts, as shipped', () => {
  it('has no font classes and no extra root metadata', () => {
    expect(brandFontClassName).toBe('');
    expect(brandRootMetadata).toEqual({});
  });

  it('leaves the root metadata as the app URL, brand title and description alone', () => {
    // tests/setup.ts sets NEXT_PUBLIC_APP_URL to http://localhost:3000.
    expect(metadata).toEqual({
      metadataBase: new URL('http://localhost:3000'),
      title: { default: BRAND.name, template: `%s - ${BRAND.name}` },
      description: BRAND.description,
    });
  });

  it('renders <html> with no class attribute', async () => {
    const html = (await RootLayout({ children: null })) as ReactElement<{
      className?: string;
      'data-surface'?: string;
    }>;

    expect(html.type).toBe('html');
    expect(html.props.className).toBeUndefined();
    expect(html.props['data-surface']).toBe('consumer');
  });
});
