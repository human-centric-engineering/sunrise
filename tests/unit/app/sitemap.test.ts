/**
 * app/sitemap.ts — Sunrise's public pages, then the app's, failing soft (#683).
 *
 * @see app/sitemap.ts · lib/app/sitemap.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const fork = vi.hoisted(() => ({
  entries: null as null | (() => Promise<unknown[]>),
}));
vi.mock('@/lib/app/sitemap', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/app/sitemap')>();
  return {
    appSitemapEntries: () => (fork.entries ? fork.entries() : actual.appSitemapEntries()),
  };
});

import sitemap from '@/app/sitemap';
import { logger } from '@/lib/logging';

const BASE = process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000';
const CORE_URLS = ['', '/about', '/contact', '/privacy', '/terms'].map((p) => `${BASE}${p}`);

describe('sitemap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fork.entries = null;
  });

  afterEach(() => {
    fork.entries = null;
    vi.unstubAllEnvs();
  });

  it('lists exactly Sunrise’s public pages with the scaffold as it ships', async () => {
    const entries = await sitemap();

    expect(entries.map((e) => e.url)).toEqual(CORE_URLS);
    expect(logger.error).not.toHaveBeenCalled(); // test-review:accept no_arg_called — the empty scaffold must not log a failure
  });

  it('appends the app’s pages after Sunrise’s, on this site’s URL', async () => {
    const updated = new Date('2026-11-30T00:00:00Z');
    fork.entries = () =>
      Promise.resolve([
        { path: '/possibilities/abc', lastModified: updated, priority: 0.6 },
        { path: '/possibilities/def', changeFrequency: 'daily' },
      ]);

    const entries = await sitemap();

    expect(entries.map((e) => e.url)).toEqual([
      ...CORE_URLS,
      `${BASE}/possibilities/abc`,
      `${BASE}/possibilities/def`,
    ]);
    expect(entries[5]).toEqual({
      url: `${BASE}/possibilities/abc`,
      lastModified: updated,
      priority: 0.6,
    });
    expect(entries[6]).toEqual({ url: `${BASE}/possibilities/def`, changeFrequency: 'daily' });
  });

  it('drops an app entry that is not a /-path, or repeats a page listed, trailing slash or not', async () => {
    fork.entries = () =>
      Promise.resolve([
        { path: 'possibilities/abc' },
        { path: '/about' },
        { path: '/' },
        { path: '/about/' },
        { path: '/x' },
        { path: '/x/' },
      ]);

    const entries = await sitemap();

    expect(entries.map((e) => e.url)).toEqual([...CORE_URLS, `${BASE}/x`]);
  });

  it('still serves Sunrise’s pages, and logs, when the app’s entries fail', async () => {
    const boom = new Error('database unreachable');
    fork.entries = () => Promise.reject(boom);

    const entries = await sitemap();

    expect(entries.map((e) => e.url)).toEqual(CORE_URLS);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), boom);
  });

  it('fails soft on a contributor that throws before returning a promise', async () => {
    fork.entries = () => {
      throw new Error('bad config');
    };

    const entries = await sitemap();

    expect(entries.map((e) => e.url)).toEqual(CORE_URLS);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it.each(['https://app.example', 'https://app.example/', 'https://app.example///'])(
    'joins every page to the app URL with one slash when it is %s',
    async (configured) => {
      vi.stubEnv('NEXT_PUBLIC_APP_URL', configured);
      fork.entries = () =>
        Promise.resolve([{ path: '/possibilities/abc' }, { path: '/about' }, { path: '/' }]);

      const entries = await sitemap();

      expect(entries.map((e) => e.url)).toEqual([
        'https://app.example',
        'https://app.example/about',
        'https://app.example/contact',
        'https://app.example/privacy',
        'https://app.example/terms',
        'https://app.example/possibilities/abc',
      ]);
    }
  );

  it('uses localhost when the app URL is empty', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', '');

    const entries = await sitemap();

    expect(entries.map((e) => e.url)).toEqual([
      'http://localhost:3000',
      'http://localhost:3000/about',
      'http://localhost:3000/contact',
      'http://localhost:3000/privacy',
      'http://localhost:3000/terms',
    ]);
  });
});
