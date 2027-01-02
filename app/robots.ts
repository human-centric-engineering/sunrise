import type { MetadataRoute } from 'next';
import { appDisallowedPaths } from '@/lib/app/robots';
import { CORE_DISALLOWED_PATHS, appDisallowedPathsToUse } from '@/lib/seo/robots';

/**
 * Robots.txt Configuration
 *
 * Controls how search engine crawlers access the site.
 * - Allows all crawlers to access public pages
 * - Blocks access to API routes and auth pages, then any paths the app adds
 *   in `lib/app/robots.ts` (#683)
 * - References the sitemap for discovery
 *
 * @see https://nextjs.org/docs/app/api-reference/file-conventions/metadata/robots
 *
 * Phase 3.5: Landing Page & Marketing
 */
export default function robots(): MetadataRoute.Robots {
  // Without its trailing slashes: the sitemap's path starts with one.
  const baseUrl = (process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000').replace(/\/+$/, '');

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: [...CORE_DISALLOWED_PATHS, ...appDisallowedPathsToUse(appDisallowedPaths)],
      },
    ],
    sitemap: `${baseUrl}/sitemap.xml`,
  };
}
