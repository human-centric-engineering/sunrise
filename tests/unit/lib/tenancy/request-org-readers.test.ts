/**
 * Tests: every server read of "which org does this request name" goes
 * through `requestOrg()` (§140 t-1138).
 *
 * The proxy's matcher skips some paths, so a client can send its own
 * `x-sunrise-org` where the proxy never strips it. `requestOrg()` derives an
 * org host's org from `Host` and ignores the header there; a file that reads
 * the header itself would serve the client's choice, or the session's org,
 * under another org's address. So any code that names `TENANT_HEADER_NAME`
 * or the literal `'x-sunrise-org'` fails here, unless it is the proxy (the
 * header's sole writer), the resolver (its definition) or `requestOrg()`.
 *
 * Reading a session's `activeOrgId` to pick an org is the same mistake on an
 * org host. The files that do are pinned below, each with why it is safe; a
 * new one fails until it is listed, and a listed one that no longer reads it
 * fails until it is taken off.
 *
 * Any mention IN CODE counts, found with the TypeScript parser, so a comment
 * or prose that names it does not. Whole-tree: declared in
 * `ALWAYS_RUN_TESTS`, because a new reader is a file no import chain connects
 * to this test.
 */
import { describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const HEADER_NAME = 'TENANT_HEADER_NAME';
const HEADER_LITERAL = 'x-sunrise-org';

const HEADER_ALLOWED = new Set([
  'proxy.ts', // the sole writer: sets it from the host or the fork's resolver, else strips it
  'lib/tenancy/resolver.ts', // the definition
  'lib/tenancy/request-org.ts', // the one server reader
]);

/**
 * The files that read a session's `activeOrgId`, and why each is safe on an
 * org host. Every server one passes it beside `requestOrg()` (or the org the
 * proxy resolved), which wins over it.
 */
const ACTIVE_ORG_READERS: Record<string, string> = {
  'app/api/v1/orgs/route.ts': 'sessionActingOrgId(await requestOrg(), …): the named org wins',
  'lib/auth/admin-page-viewer.ts':
    'sessionActingOrgId(await requestOrg(), …) for the support banner',
  'lib/auth/client.ts': 'browser-side: parses the session payload, decides no server org',
  'lib/auth/guards.ts':
    'enterSessionOrg(user, activeOrgId, await requestOrg()): the named org wins',
  'lib/auth/session-principal.ts':
    'enterSessionOrg with the named org its callers pass (requestOrg())',
  'lib/security/rate-limit-middleware.ts':
    'sessionActingOrgId(the org the proxy resolved, …) for the org counter',
  'lib/tenancy/onboarding.ts': 'sessionActingOrgId(the org the proxy resolved, …)',
  'lib/tenancy/shared-settings-access.ts': 'sessionActingOrgId(await requestOrg(), …)',
  'scripts/smoke/tenancy.ts': 'a smoke script checking what a session row holds; serves no request',
};

/** Every source file in the checkout — root files like `proxy.ts` included — but tests. */
function sourceFiles(): string[] {
  return execSync('git ls-files --cached --others --exclude-standard', { encoding: 'utf8' })
    .split('\n')
    .filter(
      (p) =>
        /\.(ts|tsx|mts|cts|mjs|cjs|js|jsx)$/.test(p) &&
        !p.startsWith('tests/') &&
        !/\.(test|spec)\.[cm]?[jt]sx?$/.test(p)
    );
}

/** Every node of a source, parsed: comments are not nodes, and template literals parse whole. */
function* nodes(path: string, source: string): Generator<ts.Node> {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    /* setParentNodes */ false,
    /\.[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const stack: ts.Node[] = [file];
  while (stack.length > 0) {
    const node = stack.pop() as ts.Node;
    yield node;
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }
}

/** Does this source name the header, by its constant or its literal? */
export function readsHeader(path: string, source: string): boolean {
  if (!source.includes(HEADER_NAME) && !source.toLowerCase().includes(HEADER_LITERAL)) return false;
  for (const node of nodes(path, source)) {
    if (ts.isIdentifier(node) && node.text === HEADER_NAME) return true;
    if (ts.isStringLiteralLike(node) && node.text.toLowerCase() === HEADER_LITERAL) return true;
  }
  return false;
}

/** Does this source read a property named `activeOrgId` (`x.activeOrgId`, `x?.activeOrgId`)? */
export function readsActiveOrgId(path: string, source: string): boolean {
  if (!source.includes('activeOrgId')) return false;
  for (const node of nodes(path, source)) {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'activeOrgId') return true;
  }
  return false;
}

describe('the x-sunrise-org header', () => {
  it('is read only by the proxy, the resolver and requestOrg()', () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(500);
    expect(files).toEqual(expect.arrayContaining([...HEADER_ALLOWED]));
    const readers = files.filter(
      (p) => !HEADER_ALLOWED.has(p) && readsHeader(p, readFileSync(p, 'utf8'))
    );
    expect(readers).toEqual([]);
    // The allowed files are found by the same check, so it can see a use.
    for (const p of HEADER_ALLOWED) expect(readsHeader(p, readFileSync(p, 'utf8'))).toBe(true);
  });

  it.each([
    ['an import', "import { TENANT_HEADER_NAME } from '@/lib/tenancy/resolver';"],
    ['a use', 'headers.get(TENANT_HEADER_NAME);'],
    ['the literal', "headers.get('x-sunrise-org');"],
    ['the literal in another case', 'headers.get("X-Sunrise-Org");'],
    ['the literal as a template', 'headers.get(`x-sunrise-org`);'],
  ])('names %s', (_label, source) => {
    expect(readsHeader('lib/x.ts', source)).toBe(true);
  });

  it.each([
    ['a comment', '// the proxy writes `x-sunrise-org` and TENANT_HEADER_NAME'],
    ['prose in a string', "const why = 'never read x-sunrise-org here';"],
    ['a longer identifier', 'const TENANT_HEADER_NAME_X = 1;'],
  ])('ignores %s', (_label, source) => {
    expect(readsHeader('lib/x.ts', source)).toBe(false);
  });
});

describe('reading a session’s activeOrgId', () => {
  it('happens only in the files pinned here, and every pinned file still does', () => {
    const readers = sourceFiles()
      .filter((p) => readsActiveOrgId(p, readFileSync(p, 'utf8')))
      .sort();
    expect(readers).toEqual(Object.keys(ACTIVE_ORG_READERS).sort());
  });

  it.each([
    ['a property read', 'const id = session.session.activeOrgId;'],
    ['an optional read', 'const id = session?.session?.activeOrgId ?? null;'],
  ])('counts %s', (_label, source) => {
    expect(readsActiveOrgId('lib/x.ts', source)).toBe(true);
  });

  it.each([
    ['a write in an object literal', 'return { activeOrgId: orgId };'],
    ['a comment', '// session.activeOrgId is the cookie’s last choice'],
    ['a destructure', 'const { activeOrgId } = input;'],
  ])('ignores %s', (_label, source) => {
    expect(readsActiveOrgId('lib/x.ts', source)).toBe(false);
  });
});
