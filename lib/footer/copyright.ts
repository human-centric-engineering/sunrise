/**
 * Resolve the footer attribution line from the fork seam.
 *
 * Platform-owned. Both footers call this so they cannot disagree about what the
 * line says — before #561 they already did: `PublicFooter` rendered
 * "© {year} {legalName}. All rights reserved." on a dedicated centred row while
 * `ProtectedFooter` rendered "© {year} {legalName}" inline, so the marketing
 * footer was taller than the authenticated one while saying strictly less.
 *
 * @see lib/app/footer.ts — the fork-owned override
 */

import { footerCopyright } from '@/lib/app/footer';

/** A link in the footer line (#1389): its text, and where it goes. */
export interface FooterLinkPart {
  label: string;
  href: string;
}

/** One part of a footer line given as a list: plain text, or a link. */
export type FooterCopyrightPart = string | FooterLinkPart;

/**
 * What `footerCopyright` in `lib/app/footer.ts` may hold. The scaffold ships
 * typed `string | false | null`; to link the line, change its annotation to
 * this type and give a list, for example
 * `['© 2026 ', { label: 'Acme Ltd', href: 'https://acme.example' }]`.
 */
export type FooterCopyright = string | readonly FooterCopyrightPart[] | false | null;

/** The line both footers draw: plain text, or text and links in order. */
export type FooterAttributionLine = string | readonly FooterCopyrightPart[];

/**
 * Widened here, not in the scaffold: a fork that links the line changes its
 * own annotation, and one that does not keeps the file Sunrise shipped. A
 * parameter, because it compiles and lints for every annotation a fork may
 * choose: `as` fails lint when the annotation is already `FooterCopyright`,
 * and a typed `const` is narrowed back to the annotation (#1461).
 */
function widen(value: FooterCopyright): FooterCopyright {
  return value;
}

/**
 * @param year   Render-time year. Passed in rather than read here so the caller
 *               controls it — a page cached over New Year should not claim a
 *               copyright that has expired.
 * @param legalName `BRAND.legalName` — the entity, not the product.
 * @returns The line to render, or `null` to render nothing. A list is
 *          returned as given; an empty one renders nothing.
 */
export function resolveFooterCopyright(
  year: number,
  legalName: string
): FooterAttributionLine | null {
  const value = widen(footerCopyright);
  if (value === false) return null;
  if (typeof value === 'string') return value;
  if (value !== null) return value.length > 0 ? value : null;
  return `© ${year} ${legalName}`;
}
