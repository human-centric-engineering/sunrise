/**
 * An app's own page in the sitemap (Sunrise Issue #683).
 *
 * @see lib/app/sitemap.ts — the fork-owned contributor, shipped returning `[]`
 * @see app/sitemap.ts — appends these after Sunrise's public pages
 */
export interface AppSitemapEntry {
  /** The page's path on this site, starting with `/`; the site's URL is added. */
  path: string;
  lastModified?: Date | string;
  changeFrequency?: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';
  /** 0.0 to 1.0. */
  priority?: number;
}
