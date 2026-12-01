/**
 * App sitemap entries.
 *
 * **Fork-owned scaffold.** Sunrise ships this returning `[]` and does NOT
 * change it after release, so your edits here merge cleanly on upgrade (the
 * stable contract is this file's export, not its body).
 *
 * Your own public pages that search engines should find, appended to the
 * sitemap after Sunrise's (`/`, `/about`, `/contact`, `/privacy`, `/terms`).
 * `app/sitemap.ts` awaits it, so it may read the database:
 *
 * ```ts
 * export async function appSitemapEntries(): Promise<AppSitemapEntry[]> {
 *   const rooms = await prisma.labRoom.findMany({ where: { published: true } });
 *   return rooms.map((r) => ({ path: `/possibilities/${r.ref}`, lastModified: r.updatedAt }));
 * }
 * ```
 *
 * It fails soft: if it throws or rejects, the error is logged and the sitemap
 * still serves Sunrise's pages without yours. An entry whose `path` does not
 * start with `/`, or repeats one already listed, is dropped.
 *
 * Full guide: CUSTOMIZATION.md §4 · .context/seo/overview.md
 */
import type { AppSitemapEntry } from '@/lib/seo/sitemap-entry';

export function appSitemapEntries(): Promise<AppSitemapEntry[]> {
  return Promise.resolve([]);
}
