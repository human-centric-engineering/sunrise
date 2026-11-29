/**
 * Subdomain names: the label format, the names nobody may claim, and the
 * app's name check (§140 t-1136).
 *
 * The rules a claim applies, in the order `.context/tenancy/domains.md`
 * ("Names") fixes, are split by what they need:
 *
 * 1. **Format**, 2. **the platform's reserved list** (and the install host's
 *    own label), 3. **the app's reserved names**: pure, here, in
 *    {@link staticNameRefusal}.
 * 4. **Blocked by staff**, 5. **held after release**, 6. **taken**: the
 *    database, in `lib/tenancy/subdomains.ts`.
 * 7. **The app's name check**: registered here ({@link
 *    registerSubdomainNameCheck}), asked through {@link runSubdomainNameChecks}.
 *
 * A refusal names only its class ({@link SubdomainRefusal}), never the list
 * that matched, so the lists cannot be read out a guess at a time.
 *
 * **The seam** (`lib/app/subdomains.ts`) ships empty and is behaviour-neutral
 * with nothing in it: no app names are reserved, and with no check registered
 * every name that passes the platform's rules is allowed. It registers
 * through the shared fork-init gate, so a throwing `initAppSubdomains()`
 * leaves no check behind. **Realm:** only the claim API reads it, in the
 * server; the proxy reads names already claimed and never this.
 *
 * @see lib/tenancy/subdomains.ts — claims, holds, the primary, staff review
 * @see .context/tenancy/domains.md — the binding spec
 */

import { appReservedSubdomains, initAppSubdomains } from '@/lib/app/subdomains';
import { env } from '@/lib/env';
import { createAppInitGate, describeThrown } from '@/lib/fork-init';
import { logger } from '@/lib/logging';

/** The shortest name an org may claim. One and two letters are left for the platform's own uses. */
export const SUBDOMAIN_MIN_LENGTH = 3;
/** The DNS label limit. */
export const SUBDOMAIN_MAX_LENGTH = 63;

/**
 * Lower-case letters, digits and single hyphens; starts with a letter; does
 * not end with a hyphen. No two hyphens in a row, which also rules out `xn--`
 * and so every punycode name. The length is checked apart.
 */
const LABEL_PATTERN = /^[a-z](?:[a-z0-9]|-(?!-))*(?<!-)$/;

/**
 * Names the platform or a typical install uses for itself. A platform
 * constant, not part of the public surface: changing it is a PATCH.
 */
export const PLATFORM_RESERVED_SUBDOMAINS: ReadonlySet<string> = new Set([
  'www',
  'app',
  'admin',
  'api',
  'auth',
  'login',
  'signup',
  'account',
  'accounts',
  'dashboard',
  'settings',
  'billing',
  'status',
  'help',
  'support',
  'docs',
  'blog',
  'mail',
  'email',
  'smtp',
  'imap',
  'pop',
  'ns1',
  'ns2',
  'dns',
  'ftp',
  'cdn',
  'static',
  'assets',
  'media',
  'files',
  'uploads',
  'img',
  'images',
  'dev',
  'staging',
  'test',
  'preview',
  'demo',
  'sandbox',
  'internal',
  'system',
  'platform',
  'root',
  'security',
  'abuse',
  'postmaster',
  'hostmaster',
  'webmaster',
  'noreply',
  'no-reply',
  'autoconfig',
  'autodiscover',
  'localhost',
  'wildcard',
]);

/**
 * Why a claim was refused, as the org is told it. `not_allowed` covers the
 * format, both reserved lists, blocked names and a check's `refuse`; `taken`
 * a name another org holds; `not_available_yet` a name in its 90-day hold.
 */
export type SubdomainRefusal = 'not_allowed' | 'taken' | 'not_available_yet';

/** The words each refusal class is shown in. */
export const SUBDOMAIN_REFUSAL_MESSAGES: Readonly<Record<SubdomainRefusal, string>> = {
  not_allowed: 'That name is not allowed',
  taken: 'That name is taken',
  not_available_yet: 'That name is not available yet',
};

/** What a claim's input becomes before any rule reads it: trimmed and lower-cased. */
export function normaliseSubdomainName(input: string): string {
  return input.trim().toLowerCase();
}

/** Rule 1: whether a (normalised) name is a label an org may hold. */
export function isValidSubdomainLabel(name: string): boolean {
  return (
    name.length >= SUBDOMAIN_MIN_LENGTH &&
    name.length <= SUBDOMAIN_MAX_LENGTH &&
    LABEL_PATTERN.test(name)
  );
}

/**
 * The install host's own first label (`app` for `app.example.com`), always
 * reserved whatever it is. `null` for a host with no label to take (an IP
 * address) or a URL that does not parse.
 */
export function installHostLabel(authUrl: string = env.BETTER_AUTH_URL): string | null {
  let host: string;
  try {
    host = new URL(authUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (/^[\d.]+$/.test(host) || host.includes(':')) return null;
  return host.split('.')[0] || null;
}

/** Entries of the app's list already logged as invalid, so each is logged once. */
const warnedAppEntries = new Set<string>();

/**
 * Rule 3's list: the app's reserved names that are valid labels. An entry
 * that is not (after trimming and lower-casing) is dropped, and logged once.
 */
export function appReservedNames(
  entries: readonly unknown[] = appReservedSubdomains
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of entries) {
    const name = typeof entry === 'string' ? normaliseSubdomainName(entry) : '';
    if (isValidSubdomainLabel(name)) {
      names.add(name);
      continue;
    }
    const key = String(entry);
    if (!warnedAppEntries.has(key)) {
      warnedAppEntries.add(key);
      logger.warn('subdomains: dropped an app-reserved name that is not a valid label', {
        entry: key,
      });
    }
  }
  return names;
}

/**
 * Rules 1 to 3, which need no database: the refusal for a normalised name,
 * or `null` when it passes them. Every one of them is `not_allowed`.
 */
export function staticNameRefusal(name: string): SubdomainRefusal | null {
  if (!isValidSubdomainLabel(name)) return 'not_allowed';
  if (PLATFORM_RESERVED_SUBDOMAINS.has(name) || name === installHostLabel()) return 'not_allowed';
  if (appReservedNames().has(name)) return 'not_allowed';
  return null;
}

// ── Rule 7: the app's name check ─────────────────────────────────────────

/** What a name check answers. */
export type SubdomainNameVerdict = 'allow' | 'hold' | 'refuse';

/** An app's check on a name an org is claiming. */
export type SubdomainNameCheck = (
  name: string,
  context: { orgId: string }
) => SubdomainNameVerdict | Promise<SubdomainNameVerdict>;

const checks: SubdomainNameCheck[] = [];

const appInit = createAppInitGate({
  label: 'subdomains: initAppSubdomains',
  // Half an app's checks registered would filter some words and not others,
  // which is harder to notice than none.
  subject: 'app subdomain name checks',
  init: initAppSubdomains,
  snapshot: () => [...checks],
  restore: (before) => {
    checks.splice(0, checks.length, ...before);
  },
});

/**
 * Register a check every claim asks once the platform's rules pass. Call it
 * from `initAppSubdomains()` in `lib/app/subdomains.ts`.
 */
export function registerSubdomainNameCheck(check: SubdomainNameCheck): void {
  if (typeof check !== 'function') {
    throw new TypeError('registerSubdomainNameCheck() takes a function');
  }
  checks.push(check);
}

/** How many checks are registered. Zero on vanilla Sunrise. */
export function registeredSubdomainNameCheckCount(): number {
  appInit.ensure();
  return checks.length;
}

const VERDICT_RANK: Readonly<Record<SubdomainNameVerdict, number>> = {
  allow: 0,
  hold: 1,
  refuse: 2,
};

function isVerdict(value: unknown): value is SubdomainNameVerdict {
  return value === 'allow' || value === 'hold' || value === 'refuse';
}

/**
 * Ask every registered check about a name, strictest answer winning.
 * `allow` with none registered. A check that throws or answers anything else
 * counts as `hold`, logged with the reason (never the name: it may be the
 * word the check exists to catch, and the org's claim is logged elsewhere).
 * Never throws.
 */
export async function runSubdomainNameChecks(
  name: string,
  context: { orgId: string }
): Promise<SubdomainNameVerdict> {
  appInit.ensure();
  let verdict: SubdomainNameVerdict = 'allow';
  for (const [index, check] of [...checks].entries()) {
    let answer: unknown;
    try {
      answer = await check(name, { orgId: context.orgId });
    } catch (error) {
      logger.error('subdomains: an app name check threw; the name is held for review', {
        orgId: context.orgId,
        check: index,
        error: describeThrown(error),
      });
      answer = 'hold';
    }
    let read: SubdomainNameVerdict;
    if (isVerdict(answer)) {
      read = answer;
    } else {
      logger.error('subdomains: an app name check answered something else; held for review', {
        orgId: context.orgId,
        check: index,
        answer: typeof answer,
      });
      read = 'hold';
    }
    if (VERDICT_RANK[read] > VERDICT_RANK[verdict]) verdict = read;
    if (verdict === 'refuse') break;
  }
  return verdict;
}

/** Test-only: empty the registry and re-arm the gate and the once-only warnings. */
export function __resetSubdomainNamesForTests(): void {
  checks.length = 0;
  warnedAppEntries.clear();
  appInit.reset();
}
