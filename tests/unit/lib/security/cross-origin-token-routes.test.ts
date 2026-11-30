// @vitest-environment node
/**
 * Tests: every route exempt from the proxy's Origin check reads no session
 * (§140 t-1139).
 *
 * The Origin check stops a page on one site from posting to another with the
 * visitor's cookies. `CROSS_ORIGIN_TOKEN_ROUTES` are exempt because they
 * authenticate with a token the caller holds, never a cookie. With org
 * subdomains on, every org host is the same site under one session cookie,
 * so a route on that list that read the session would let one org's host act
 * as the visitor on another's. This holds every route the list matches to
 * the property, by reading the route's source: no session reader imported,
 * no cookie read. The modules those routes authenticate through are held to
 * the same.
 *
 * @see lib/security/cross-origin-token-routes.ts
 * @see .context/tenancy/domains.md — "Sign in once"
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { CROSS_ORIGIN_TOKEN_ROUTES } from '@/lib/security/cross-origin-token-routes';

const ROOT = process.cwd();

/** Every `route.ts` under `app/api`, with the URL path it serves. */
function apiRoutes(): { file: string; url: string }[] {
  const found: { file: string; url: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === 'route.ts') found.push({ file: full, url: urlOf(full) });
    }
  };
  walk(path.join(ROOT, 'app', 'api'));
  return found;
}

/** `app/api/v1/x/[id]/route.ts` → `/api/v1/x/sample`; route groups drop out. */
function urlOf(file: string): string {
  const segments = path
    .relative(path.join(ROOT, 'app'), path.dirname(file))
    .split(path.sep)
    .filter((segment) => !/^\(.*\)$/.test(segment))
    .map((segment) => (/^\[.*\]$/.test(segment) ? 'sample' : segment));
  return `/${segments.join('/')}`;
}

/**
 * Names that read the session or the request's cookies, wherever they are
 * imported from: the guards, better-auth's `auth`, the session helpers, the
 * logging helpers that read the session, the server fetch that forwards
 * cookies, and `cookies()` itself.
 */
const SESSION_READERS = new Set([
  'auth',
  'withAuth',
  'withAdminAuth',
  'getServerSession',
  'getServerUser',
  'requireAuth',
  'requireRole',
  'hasRole',
  'getUserContext',
  'getFullContext',
  'getCookieHeader',
  'serverFetch',
  'cookies',
]);

/** Reads of a cookie or session written directly in the source. */
const DIRECT_READS = [
  /\.getSession\s*\(/,
  /\.cookies\b/,
  /\.get\(\s*['"]cookie['"]\s*\)/i,
  /better-auth\.session/,
];

/** The names a source file imports, with the module each comes from. */
function importsOf(source: string): { name: string; from: string }[] {
  const out: { name: string; from: string }[] = [];
  const statement = /import\s+(?!type\b)([\s\S]*?)\s+from\s+'([^']+)'/g;
  for (const [, clause, from] of source.matchAll(statement)) {
    const names = clause
      .replace(/[{}]/g, ',')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part && !part.startsWith('type '))
      .map((part) => part.split(/\s+as\s+/)[0].trim());
    for (const name of names) out.push({ name, from });
  }
  return out;
}

/** The source file an `@/` import names, if it is one. */
function resolveAlias(from: string): string | null {
  if (!from.startsWith('@/')) return null;
  const base = path.join(ROOT, from.slice(2));
  for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // not this one
    }
  }
  return null;
}

const exempt = apiRoutes().filter(({ url }) =>
  CROSS_ORIGIN_TOKEN_ROUTES.some((route) => route.test(url))
);

describe('CROSS_ORIGIN_TOKEN_ROUTES', () => {
  it('matches the routes it is for, so the checks below are not vacuous', () => {
    const urls = exempt.map(({ url }) => url);
    expect(urls).toContain('/api/v1/embed/chat/stream');
    expect(urls).toContain('/api/v1/orchestration/approvals/sample/approve/embed');
    expect(urls).toContain('/api/v1/orchestration/approvals/sample/reject/embed');
    // Each pattern earns its place.
    for (const route of CROSS_ORIGIN_TOKEN_ROUTES) {
      expect(urls.some((url) => route.test(url))).toBe(true);
    }
  });

  it.each(exempt.map(({ file, url }) => [url, file]))(
    '%s imports no session reader and reads no cookie',
    (_url, file) => {
      const source = readFileSync(file, 'utf8');
      const readers = importsOf(source).filter(({ name }) => SESSION_READERS.has(name));
      expect(readers).toEqual([]);
      for (const read of DIRECT_READS) expect(source).not.toMatch(read);
    }
  );

  it('the modules those routes authenticate through read no session or cookie', () => {
    const helpers = new Set<string>();
    for (const { file } of exempt) {
      for (const { from } of importsOf(readFileSync(file, 'utf8'))) {
        if (from === '@/lib/embed/auth' || from === '@/lib/orchestration/approval-route-helpers') {
          const resolved = resolveAlias(from);
          if (resolved) helpers.add(resolved);
        }
      }
    }
    expect(helpers.size).toBe(2);
    for (const helper of helpers) {
      const source = readFileSync(helper, 'utf8');
      const readers = importsOf(source).filter(({ name }) => SESSION_READERS.has(name));
      expect(readers).toEqual([]);
      for (const read of DIRECT_READS) expect(source).not.toMatch(read);
    }
  });
});
