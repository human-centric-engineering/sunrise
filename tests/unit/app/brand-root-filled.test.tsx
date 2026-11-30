// @vitest-environment happy-dom

/**
 * The root layout with a fork's app/brand-root.ts filled (sunrise#1200).
 *
 * The scaffold is mocked HOISTED, so the layout is built with a fork's font
 * classes and root metadata: the classes land on `<html>` beside the surface,
 * and the metadata is merged over Sunrise's brand title and description. The
 * shipped, empty scaffold is pinned in brand-root.test.tsx.
 *
 * @see app/brand-root.ts · app/layout.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import type { ReactElement } from 'react';

// The suite-wide analytics mock has no provider; the layout only names it here.
vi.mock('@/lib/analytics', () => ({ AnalyticsProvider: () => null }));

vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ 'x-surface': 'admin' })),
}));

vi.mock('@/app/brand-root', () => ({
  brandFontClassName: '__variable_display __variable_body',
  brandRootMetadata: { manifest: '/site.webmanifest' },
}));

import RootLayout, { metadata } from '@/app/layout';
import { BRAND } from '@/lib/brand';

describe('the root layout with a fork filling app/brand-root.ts', () => {
  it('puts the font classes on <html>, beside the surface', async () => {
    const html = (await RootLayout({ children: null })) as ReactElement<{
      className?: string;
      'data-surface'?: string;
    }>;

    expect(html.type).toBe('html');
    expect(html.props.className).toBe('__variable_display __variable_body');
    expect(html.props['data-surface']).toBe('admin');
  });

  it('merges the fork metadata over the brand title and description', () => {
    expect(metadata).toEqual({
      title: { default: BRAND.name, template: `%s - ${BRAND.name}` },
      description: BRAND.description,
      manifest: '/site.webmanifest',
    });
  });
});
