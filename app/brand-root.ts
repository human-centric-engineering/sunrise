/**
 * app/brand-root.ts: what a fork adds to the root layout (sunrise#1200).
 *
 * **Fork-owned scaffold.** Sunrise ships both exports empty and does not
 * change this file after release, so your edits here merge cleanly on upgrade.
 * The stable contract is the two exports, not their bodies. `app/layout.tsx`
 * reads them, so you never edit the root layout to load fonts or add root
 * metadata.
 *
 * - `brandFontClassName`: class names for `<html>`, space-separated. Load
 *   your web fonts with `next/font` here and put each face's `variable` class
 *   in it. On `<html>`, so body-portaled overlays (dialogs, dropdowns, toasts)
 *   inherit them too. Map the variables onto the font tokens per surface in
 *   `app/brand-theme.css`, so `/admin` can keep the platform's fonts.
 * - `brandRootMetadata`: extra root metadata, merged over Sunrise's (the
 *   brand title template and description), such as `manifest`. A key you set
 *   here replaces Sunrise's for that key, so leave `title` and `description`
 *   to the brand seam (`lib/app/brand.ts`). Not `icons`: Sunrise's
 *   `app/favicon.ico` and `app/icon.svg` take priority over the `metadata`
 *   object, so replace those files to change the tab icon.
 *
 * For example:
 *
 * ```ts
 * import type { Metadata } from 'next';
 * import { Figtree, Fraunces } from 'next/font/google';
 *
 * const display = Fraunces({ subsets: ['latin'], variable: '--font-display-brand' });
 * const body = Figtree({ subsets: ['latin'], variable: '--font-sans-brand' });
 *
 * export const brandFontClassName = [display.variable, body.variable].join(' ');
 *
 * export const brandRootMetadata: Metadata = { manifest: '/site.webmanifest' };
 * ```
 *
 * `next/font` preloads each face on every page unless you pass
 * `preload: false`, so a face used only on consumer pages is still fetched on
 * `/admin`. Choose that per face here.
 *
 * Lives in `app/` (not `lib/app/`) because a font loader is framework glue:
 * the Next compiler rewrites the `next/font` call, and the `lib/app/**` ESLint
 * boundary bans runtime `next/*` imports. It sits beside `app/brand-theme.css`,
 * which maps what it loads.
 *
 * Full guide: CUSTOMIZATION.md §2 and `.context/ui/surface-theming.md`.
 */
import type { Metadata } from 'next';

/** Class names for `<html>`: your `next/font` variable classes. Empty by default. */
export const brandFontClassName: string = '';

/** Root metadata merged over Sunrise's. Empty by default. */
export const brandRootMetadata: Metadata = {};
