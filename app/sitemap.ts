import type { MetadataRoute } from 'next';
import { appSitemapEntries } from '@/lib/app/sitemap';
import { logger } from '@/lib/logging';

/**
 * Sitemap Configuration
 *
 * Generates a sitemap for search engine discovery.
 * Lists all public pages with their last modified dates and change frequencies,
 * then the app's own pages from `lib/app/sitemap.ts` (#683).
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/metadata/sitemap
 *
 * Phase 3.5: Landing Page & Marketing
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // Without its trailing slashes: every path below starts with one.
  const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/+$/, '');

  // Sunrise's public pages. An app adds its own in lib/app/sitemap.ts.
  const publicPages = [
    { path: '', priority: 1.0, changeFrequency: 'weekly' as const },
    { path: '/about', priority: 0.8, changeFrequency: 'monthly' as const },
    { path: '/contact', priority: 0.8, changeFrequency: 'monthly' as const },
    { path: '/privacy', priority: 0.3, changeFrequency: 'yearly' as const },
    { path: '/terms', priority: 0.3, changeFrequency: 'yearly' as const },
  ];

  const core: MetadataRoute.Sitemap = publicPages.map((page) => ({
    url: `${baseUrl}${page.path}`,
    lastModified: new Date(),
    changeFrequency: page.changeFrequency,
    priority: page.priority,
  }));

  // Fails soft: a contributor that throws (a database read, usually) loses
  // the app's entries, never Sunrise's pages.
  let appEntries: Awaited<ReturnType<typeof appSitemapEntries>> = [];
  try {
    appEntries = await appSitemapEntries();
  } catch (error) {
    logger.error('sitemap: the app’s entries failed and were left out', error);
  }

  // Compared without a trailing slash, so `/` repeats the homepage (listed
  // as the bare base URL) and `/about/` repeats `/about`.
  const key = (url: string) => url.replace(/\/$/, '');
  const listed = new Set(core.map((entry) => key(entry.url)));
  const app: MetadataRoute.Sitemap = [];
  for (const entry of appEntries) {
    const url = `${baseUrl}${entry.path}`;
    if (!entry.path.startsWith('/') || listed.has(key(url))) continue;
    listed.add(key(url));
    app.push({
      url,
      ...(entry.lastModified !== undefined ? { lastModified: entry.lastModified } : {}),
      ...(entry.changeFrequency !== undefined ? { changeFrequency: entry.changeFrequency } : {}),
      ...(entry.priority !== undefined ? { priority: entry.priority } : {}),
    });
  }

  return [...core, ...app];
}
