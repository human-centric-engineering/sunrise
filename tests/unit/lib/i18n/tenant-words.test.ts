/**
 * No hard-coded English that names the tenant on the admin screens or in the
 * API refusals a page shows as written (#1450).
 *
 * A fork may call the tenant something else (ConQuest says "team"). It
 * rewords Sunrise's strings through `overridePlatformMessages`, which reaches
 * only the catalogue, so every such string has to be there: the staff pages
 * and the orchestration console under the English-only namespace
 * (`englishOnly.…`, never translated, §138), the org-settings pages under
 * their own. A string literal, template or JSX text that says "organisation"
 * (or "this org", "org-wide", …) in these files fails here, naming the file
 * and line. Comments, imports and log messages are not looked at.
 *
 * If this fails on your change: put the whole sentence in `en.json` under
 * `englishOnly` (staff, console, API) or the page's own namespace, and read it
 * with `getTranslations` / `useTranslations` / `englishOnlyTranslator`. If the
 * word is not the tenant (a vendor's organisation, a privacy term type),
 * add it to `NOT_THE_TENANT` with the reason.
 *
 * Whole-tree: declared in `ALWAYS_RUN_TESTS`, since a new admin file is
 * connected to this test by no import chain.
 */
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

import en from '@/lib/i18n/messages/en.json';
import { getUserFacingError } from '@/lib/orchestration/chat/error-messages';

/** Directories whose every source file is held to the rule. */
const SCANNED_DIRS = ['app/admin/', 'components/admin/', 'components/layouts/'];

/** API files whose refusals a page shows as written. */
const SCANNED_FILES = [
  'lib/tenancy/entitlements.ts',
  'lib/tenancy/meters.ts',
  'lib/tenancy/subdomains.ts',
  'lib/orchestration/chat/error-messages.ts',
  'lib/orchestration/chat/streaming-handler.ts',
];

/** The long form, in any file scanned. */
const LONG_FORM = /organi[sz]ation/i;

/**
 * The short form, in the screens only ("this org", "org-wide", "Install
 * org"). Not in the API files, whose internal error and log text says "org"
 * about records, not to a reader.
 */
const SHORT_FORM =
  /\b(?:this|an|each|every|other|install|no|your|any|per|one)\s+orgs?\b|\borg-wide\b|\borg['’]s\b/i;

/** Where the word is not the tenant, or the English is held to the catalogue's by a test. */
const NOT_THE_TENANT: ReadonlyArray<{ file: string; text: string; reason: string }> = [
  {
    file: 'components/admin/orgs/org-privacy-form.tsx',
    text: 'Organisation',
    reason: 'the protected-term type (a person or an organisation named in a call), not the tenant',
  },
  {
    file: 'components/admin/orgs/org-privacy-form.tsx',
    text: 'Choose Person or Organisation',
    reason: 'the protected-term type, not the tenant',
  },
  {
    file: 'components/admin/orchestration/knowledge/document-tags-modal.tsx',
    text: 'filtering and organisation',
    reason: 'organising documents, not the tenant',
  },
  {
    file: 'components/admin/orchestration/code-execution-field.tsx',
    text: 'your organisation&rsquo;s Anthropic file storage',
    reason: "the vendor's account (an Anthropic organisation), not the tenant",
  },
  {
    file: 'components/admin/orchestration/code-execution-field.tsx',
    text: 'month per organisation',
    reason: "the vendor's pricing unit, not the tenant",
  },
  {
    file: 'components/admin/orchestration/web-search-fields.tsx',
    text: 'Anthropic organisation',
    reason: "the vendor's account, not the tenant",
  },
  // `coreNavSections` keeps its English for the roster tests and a fork's
  // registry; the sidebar replaces these from the catalogue when it renders
  // (`CATALOGUE_ITEMS`, `ENGLISH_ONLY_ITEMS`), held by its own tests.
  ...[
    'People in this organisation',
    'Language, and parts of the app this organisation turns on or off',
    'Run this organisation on its own AI provider accounts',
    'Let platform support into this organisation',
    'The web addresses this organisation opens on',
    'Organisations',
    'Organisations and their approved providers',
  ].map((text) => ({
    file: 'components/admin/admin-sidebar.tsx',
    text,
    reason: 'coreNavSections English; rendered from the catalogue',
  })),
  {
    file: 'lib/orchestration/chat/error-messages.ts',
    text: 'Your organisation has reached its AI budget for this period.',
    reason: 'the English for a caller with no translator; held equal to englishOnly.api.chat below',
  },
];

function scannedFiles(): string[] {
  const listed = execSync('git ls-files --cached --others --exclude-standard', {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(
      (p) =>
        /\.(ts|tsx)$/.test(p) &&
        !/\.(test|spec)\.tsx?$/.test(p) &&
        SCANNED_DIRS.some((dir) => p.startsWith(dir))
    );
  return [...listed, ...SCANNED_FILES];
}

/** Whether `node` is an argument to a `logger.*(…)` call: a log line, not text a reader sees. */
function inLogCall(node: ts.Node): boolean {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at)) {
      const callee = at.expression.getText();
      if (/^logger\.\w+$/.test(callee)) return true;
    }
    if (ts.isStatement(at)) return false;
  }
  return false;
}

interface Finding {
  line: number;
  text: string;
}

/** Every string, template piece and JSX text in `source` that names the tenant. */
function findTenantWords(path: string, source: string, shortForm: boolean): Finding[] {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: Finding[] = [];
  const check = (node: ts.Node, text: string) => {
    if (!(LONG_FORM.test(text) || (shortForm && SHORT_FORM.test(text)))) return;
    if (inLogCall(node)) return;
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    found.push({ line, text: text.replace(/\s+/g, ' ').trim() });
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node)
    ) {
      check(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/**
 * Whether every tenant word in `text` is one an exception explains. An exception of one word
 * ("Organisation") matches only the whole string, so a new sentence containing that word is still
 * caught. A longer exception is a phrase inside a paragraph: it is cut out, and what is left must
 * name the tenant nowhere else.
 */
function allowed(path: string, text: string, shortForm: boolean): boolean {
  const own = NOT_THE_TENANT.filter((e) => e.file === path);
  if (own.some((e) => e.text === text)) return true;
  let rest = text;
  for (const e of own) {
    if (/\s/.test(e.text)) rest = rest.split(e.text).join(' ');
  }
  return !(LONG_FORM.test(rest) || (shortForm && SHORT_FORM.test(rest)));
}

describe('tenant words on the admin screens and in API refusals', () => {
  const files = scannedFiles();

  it('scans the admin tree and the API files', () => {
    expect(files.some((f) => f.startsWith('components/admin/orgs/'))).toBe(true);
    expect(files.some((f) => f.startsWith('app/admin/orgs/'))).toBe(true);
    for (const f of SCANNED_FILES) expect(files).toContain(f);
  });

  it('finds a hard-coded tenant word (the guard is live)', () => {
    const sentinel = [
      "const a = 'Every organisation on this install';",
      'export const B = () => <p>Switch to this org now</p>;',
      "logger.info('an organisation was read');",
      '// a comment about the organisation',
    ].join('\n');
    const found = findTenantWords('sentinel.tsx', sentinel, true);
    expect(found.map((f) => f.line)).toEqual([1, 2]);
  });

  it('lets an exception through only where it applies, not a new sentence holding its words', () => {
    const privacy = 'components/admin/orgs/org-privacy-form.tsx';
    expect(allowed(privacy, 'Organisation', true)).toBe(true);
    expect(allowed(privacy, 'Organisation settings could not be saved', true)).toBe(false);
    const code = 'components/admin/orchestration/code-execution-field.tsx';
    expect(
      allowed(
        code,
        'Sunrise deletes them from your organisation&rsquo;s Anthropic file storage.',
        true
      )
    ).toBe(true);
    expect(
      allowed(
        code,
        'Your organisation&rsquo;s Anthropic file storage is billed to the organisation.',
        true
      )
    ).toBe(false);
  });

  it('has no hard-coded English that names the tenant', () => {
    const problems: string[] = [];
    for (const path of files) {
      const shortForm = !SCANNED_FILES.includes(path);
      for (const f of findTenantWords(path, readFileSync(path, 'utf8'), shortForm)) {
        if (!allowed(path, f.text, shortForm)) problems.push(`${path}:${f.line}  ${f.text}`);
      }
    }
    expect(problems, `move these into the catalogue:\n${problems.join('\n')}`).toEqual([]);
  });

  it('lists no exception that no longer matches anything', () => {
    const stale = NOT_THE_TENANT.filter(
      ({ file, text }) => !readFileSync(file, 'utf8').includes(text)
    );
    expect(stale).toEqual([]);
  });

  it('keeps the chat registry’s fallback English equal to the catalogue’s', () => {
    expect(getUserFacingError('org_budget_exceeded').message).toBe(
      en.englishOnly.api.chat.orgBudgetExceeded
    );
    // With words, the catalogue's (or an app's) are used.
    expect(
      getUserFacingError('org_budget_exceeded', () => 'Your team is out of budget.').message
    ).toBe('Your team is out of budget.');
    // A code with no catalogued message ignores them.
    expect(getUserFacingError('budget_exceeded', () => 'x').message).toBe(
      'This agent has reached its monthly budget.'
    );
  });
});
