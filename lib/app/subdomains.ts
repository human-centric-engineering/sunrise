/**
 * App subdomain rules: names your app keeps for itself, and a check of your
 * own on every name an org claims (§140 t-1136).
 *
 * **Fork-owned scaffold** — Sunrise ships this empty and does NOT change it
 * after release, so your edits here merge cleanly on upgrade (the stable
 * contract is this file's exports, not their bodies).
 *
 * An org claims names on the install's parent domain (`acme` for
 * `acme.example.com`) over `/api/v1/orgs/[id]/subdomains`. Before your rules
 * are asked, the platform has already refused a malformed name and one on its
 * own reserved list (`lib/tenancy/subdomain-names.ts`). Yours come after:
 *
 * - **`appReservedSubdomains`**: names no org may claim because your app uses
 *   them (`reports`, `links`). Lower-case labels; one that is not a valid label
 *   is dropped and logged once (a name under three letters never needs
 *   reserving: no org can claim one). An org is told only "not allowed", never
 *   which list matched.
 * - **A name check**, registered in `initAppSubdomains()` with
 *   `registerSubdomainNameCheck()`. It runs last, after blocked names, holds
 *   and uniqueness, and answers `'allow'`, `'hold'` (create the name but keep
 *   it waiting for platform staff to approve) or `'refuse'`. A check that
 *   throws, or answers anything else, is read as `'hold'`: a broken filter
 *   sends names to review, and neither lets them through nor stops every org
 *   claiming. With several registered, the strictest answer wins. This is
 *   where a word filter goes.
 *
 * Auto-wired: `lib/tenancy/subdomain-names.ts` calls `initAppSubdomains()`
 * once, lazily, before its first read. Register inside the function, not at
 * the module's top level, so a throw rolls back. If it throws, no check is
 * registered: the registry rolls back, logs why, and every name that passes
 * the platform's rules is allowed.
 *
 * @example
 * ```ts
 * import { registerSubdomainNameCheck } from '@/lib/tenancy/subdomain-names';
 *
 * export const appReservedSubdomains: string[] = ['reports', 'links'];
 *
 * export function initAppSubdomains(): void {
 *   registerSubdomainNameCheck(async (name) =>
 *     (await looksOffensive(name)) ? 'hold' : 'allow'
 *   );
 * }
 * ```
 *
 * Full guide: .context/tenancy/domains.md ("Names")
 */

/** Names your app keeps for itself. None by default. */
export const appReservedSubdomains: string[] = [];

export function initAppSubdomains(): void {
  // No app name check by default.
}
