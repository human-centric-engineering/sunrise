/**
 * Tests: the admin page parts draw every colour from a theme variable (#1444)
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
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PARTS_DIR = join(process.cwd(), 'components/admin/page-parts');

const PALETTE =
  'red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone';

/** A Tailwind palette colour (`text-red-600`, `bg-amber-500/10`), white, black, or a hex value. */
const LITERAL_COLOUR = new RegExp(
  `\\b(?:[a-z]+:)*(?:bg|text|border|ring|fill|stroke|from|via|to|divide|outline|decoration|shadow|accent|caret)-(?:(?:${PALETTE})-\\d{2,3}|white|black)\\b|#[0-9a-fA-F]{3,8}\\b`,
  'g'
);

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
    const sample = code(`<p className="bg-red-50 dark:text-amber-400 text-[#ff0000]" /> // #1444`);
    expect(sample.match(LITERAL_COLOUR)).toEqual(['bg-red-50', 'dark:text-amber-400', '#ff0000']);
  });
});
