/**
 * Tests: the admin page parts, and the admin pages built from them, draw every
 * colour from a theme variable (#1444)
 *
 * A fork restyles the parts by setting variables in app/brand-theme.css. A
 * colour written straight into a class (`bg-red-50`, `text-amber-600`, a hex
 * value) cannot be reached that way, so the fork would have to edit Sunrise's
 * files to match its own pages. This reads each part's source and fails on one.
 *
 * @see components/admin/page-parts/
 * @see .context/ui/admin-page-parts.md
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const PARTS_DIR = join(process.cwd(), 'components/admin/page-parts');

const PALETTE =
  'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone';

/** A Tailwind palette colour (`text-red-600`, `bg-amber-500/10`), white, black, or a hex value. */
const LITERAL_COLOUR = new RegExp(
  `\\b(?:[a-z]+:)*(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|decoration|shadow|accent|caret)-(?:(?:${PALETTE})-\\d{2,3}|white|black)\\b|(?<!&)#[0-9a-fA-F]{3,8}(?![\\w-])|rgba?\\(\\s*\\d`,
  'g'
);

/**
 * The orchestration and price list pages (t-1260), with the shared class maps
 * they draw from in lib/. Status colours use the tone variables, colours that
 * tell things apart (step types, capabilities, chart series) the category ones.
 */
const PAGE_ROOTS = [
  'app/admin/orchestration',
  'components/admin/orchestration',
  'app/admin/billing/price-book',
  'components/admin/billing/price-book',
  'lib/orchestration/engine/step-registry.ts',
  'lib/orchestration/evaluations/annotation-serializer.ts',
];

/**
 * Files whose colours are not the admin's theme, with the reason.
 */
const NOT_THEME: Readonly<Record<string, string>> = {
  // Previews the embeddable chat widget in the colours the admin picks for it:
  // the values are the widget's settings, not the admin's look.
  'components/admin/orchestration/agents/widget-appearance-section.tsx': 'widget settings',
};

function sourceFiles(root: string): string[] {
  const full = join(process.cwd(), root);
  if (statSync(full).isFile()) return [root];
  return readdirSync(full, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(root, f));
}

/** Strip comments, which may name an issue (#1444) or quote a class to avoid. */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('admin page parts colours', () => {
  const parts = readdirSync(PARTS_DIR).filter((f) => f.endsWith('.tsx'));

  it('finds the parts to check', () => {
    expect(parts).toEqual(
      expect.arrayContaining([
        'note.tsx',
        'page-header.tsx',
        'section-card.tsx',
        'settings-row.tsx',
        'table-card.tsx',
      ])
    );
  });

  it.each(parts)('%s writes no colour into a class', (file) => {
    const source = code(readFileSync(join(PARTS_DIR, file), 'utf8'));
    expect(source.match(LITERAL_COLOUR) ?? []).toEqual([]);
  });

  it('catches a literal colour when one is there', () => {
    const sample = code(
      `<p className="bg-red-50 dark:text-amber-400 text-[#ff0000]" style={{ color: 'rgba(0, 0, 0, 0.3)' }} /> // #1444`
    );
    expect(sample.match(LITERAL_COLOUR)).toEqual([
      'bg-red-50',
      'dark:text-amber-400',
      '#ff0000',
      'rgba(0',
    ]);
  });

  it('does not mistake an HTML entity or an order number for a colour', () => {
    expect(code('<code>&#123;text&#125;</code> Order #ABC-12345').match(LITERAL_COLOUR)).toBeNull();
  });
});

describe('orchestration and price list page colours (t-1260)', () => {
  const files = PAGE_ROOTS.flatMap(sourceFiles).filter((f) => !Object.hasOwn(NOT_THEME, f));

  it('finds the pages to check', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        'app/admin/orchestration/page.tsx',
        'components/admin/orchestration/provider-models-matrix.tsx',
        'components/admin/billing/price-book/price-book-editor.tsx',
      ])
    );
  });

  it('exempts only files that exist', () => {
    for (const file of Object.keys(NOT_THEME)) {
      expect(statSync(join(process.cwd(), file)).isFile()).toBe(true);
    }
  });

  it.each(files)('%s writes no colour into a class', (file) => {
    const source = code(readFileSync(join(process.cwd(), file), 'utf8'));
    expect(source.match(LITERAL_COLOUR) ?? []).toEqual([]);
  });
});
