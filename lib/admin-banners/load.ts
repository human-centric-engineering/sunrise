/**
 * Runs the app's admin banners for the admin layout (Sunrise Issue #1360).
 *
 * Every banner's `render()` runs at once, so a slow banner costs the page its
 * own time, not the sum. A banner that throws or rejects is logged and left
 * out, and the others still show (the owner's ruling: the layout catches, so
 * one app strip cannot take down every admin page). A banner with nothing to
 * say (`null`, `undefined` or `false`) is left out too.
 *
 * @see lib/admin-banners/types.ts
 */

import type { ReactNode } from 'react';
import { appAdminBanners } from '@/lib/app/admin-banners';
import type { AdminBanner } from '@/lib/admin-banners/types';
import { logger } from '@/lib/logging';

/** A banner that rendered something, ready for the layout to draw. */
export interface LoadedAdminBanner {
  id: string;
  node: ReactNode;
}

export async function loadAdminBanners(
  banners: readonly AdminBanner[] = appAdminBanners
): Promise<LoadedAdminBanner[]> {
  if (banners.length === 0) return [];

  const results = await Promise.all(
    banners.map(async ({ id, render }): Promise<LoadedAdminBanner | null> => {
      try {
        const node = await render();
        if (node === null || node === undefined || node === false) return null;
        return { id, node };
      } catch (error) {
        logger.error('admin banners: a banner failed and was left out', error, { bannerId: id });
        return null;
      }
    })
  );

  return results.filter((banner): banner is LoadedAdminBanner => banner !== null);
}
