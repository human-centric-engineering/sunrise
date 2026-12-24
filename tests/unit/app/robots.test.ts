/**
 * app/robots.ts — Sunrise's disallow list, then the app's (#683).
 *
 * @see app/robots.ts · lib/app/robots.ts
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { MetadataRoute } from 'next';

afterEach(() => {
  vi.resetModules();
  vi.doUnmock('@/lib/app/robots');
  vi.unstubAllEnvs();
});

async function disallowWith(paths: string[] | null): Promise<string[]> {
  vi.resetModules();
  if (paths) vi.doMock('@/lib/app/robots', () => ({ appDisallowedPaths: paths }));
  const { default: robots } = await import('@/app/robots');
  const rules = robots().rules as MetadataRoute.Robots['rules'] & { disallow: string[] }[];
  return rules[0].disallow;
}

describe('robots', () => {
  it('disallows exactly Sunrise’s paths with the scaffold as it ships', async () => {
    expect(await disallowWith(null)).toEqual([
      '/api/',
      '/admin/',
      '/dashboard/',
      '/settings/',
      '/profile/',
      '/login',
      '/signup',
    ]);
  });

  it('adds the app’s paths after Sunrise’s, dropping any that would block the site', async () => {
    const disallow = await disallowWith(['/s/', '/', '']);

    expect(disallow.slice(0, 7)).toContain('/api/');
    expect(disallow.slice(7)).toEqual(['/s/']);
    expect(disallow).not.toContain('/');
  });

  it('points at the sitemap on the app URL, or on localhost without one', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.example');
    const { default: robots } = await import('@/app/robots');
    expect(robots().sitemap).toBe('https://app.example/sitemap.xml');

    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');
    expect(robots().sitemap).toBe('http://localhost:3000/sitemap.xml');
  });

  it.each(['https://app.example/', 'https://app.example///'])(
    'points at the sitemap with one slash when the app URL is %s',
    async (configured) => {
      vi.stubEnv('NEXT_PUBLIC_APP_URL', configured);
      const { default: robots } = await import('@/app/robots');
      expect(robots().sitemap).toBe('https://app.example/sitemap.xml');
    }
  );
});
