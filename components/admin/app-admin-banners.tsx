/**
 * App Admin Banners
 *
 * Draws the banners an app listed in `lib/app/admin-banners.ts`, in order,
 * under the admin header. The admin layout has already run each banner's
 * `render()` and dropped the ones that failed or had nothing to say
 * (`loadAdminBanners()`), so this only draws. Sunrise lists none, so it
 * renders `null` and the admin pages are unchanged (Sunrise Issue #1360).
 *
 * @see lib/admin-banners/load.ts
 */

import { Fragment } from 'react';
import type { LoadedAdminBanner } from '@/lib/admin-banners/load';

export function AppAdminBanners({ banners }: { banners: readonly LoadedAdminBanner[] }) {
  if (banners.length === 0) return null;

  return (
    <>
      {banners.map(({ id, node }) => (
        <Fragment key={id}>{node}</Fragment>
      ))}
    </>
  );
}
