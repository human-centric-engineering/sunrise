// @vitest-environment happy-dom

/**
 * PublishedPriceBook (§144 t-1223, design C4) — one published version, read
 * only. It offers no way to edit, delete or unpublish; shows only the
 * sections that apply to how the app charges; says when a version is not in
 * force yet; and marks in amber what differs from the version before.
 *
 * @see components/admin/billing/price-book/published-price-book.tsx
 */

import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';

import {
  PublishedPriceBook,
  type PublishedPriceBookProps,
} from '@/components/admin/billing/price-book/published-price-book';
import { chargingView, fullContent } from '@/tests/helpers/price-book-fixtures';
import type { PriceBookContentWire } from '@/lib/validations/price-book';

const VERSION = {
  number: 5,
  effectiveFrom: '2026-05-01T00:00:00.000Z',
  publishedAt: '2026-04-28T09:00:00.000Z',
  publishedByName: 'Ada Admin',
  note: 'Spring review',
};

function view(overrides: Partial<PublishedPriceBookProps> = {}) {
  return render(
    <PublishedPriceBook
      version={VERSION}
      status={{ kind: 'in_force' }}
      content={fullContent()}
      charging={chargingView()}
      previous={null}
      inForceNow={null}
      {...overrides}
    />
  );
}

describe('PublishedPriceBook: read only', () => {
  it('has no buttons, text boxes, selects or form controls anywhere', () => {
    const { container } = view();

    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryAllByRole('combobox')).toHaveLength(0);
    expect(container.querySelector('input, select, textarea, button, form')).toBeNull();
  });

  it('has none while not in force yet either, though it links to the version in force', () => {
    const { container } = view({
      status: { kind: 'starts', on: '2026-09-01T00:00:00.000Z' },
      inForceNow: { id: 'v-4', number: 4 },
    });

    expect(container.querySelector('input, select, textarea, button, form')).toBeNull();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('offers no edit, delete or unpublish wording, and says so in its footer', () => {
    view();

    expect(screen.queryByText(/^(Edit|Delete|Unpublish|Save)/i)).not.toBeInTheDocument();
    expect(
      screen.getByText(/A published version has no edit, delete or unpublish control/)
    ).toBeInTheDocument();
  });

  it('names the version, tags it Read only, and says who published it and its note', () => {
    view();

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Price list, version 5');
    expect(screen.getByText('Read only')).toBeInTheDocument();
    expect(screen.getByText('In force')).toBeInTheDocument();
    expect(screen.getByText(/Published by Ada Admin/)).toBeInTheDocument();
    expect(screen.getByText(/Note: Spring review/)).toBeInTheDocument();
  });

  it('says "Account removed" when the publisher account is gone, and leaves out an empty note', () => {
    view({ version: { ...VERSION, publishedByName: null, note: null } });

    expect(screen.getByText(/Published by Account removed/)).toBeInTheDocument();
    expect(screen.queryByText(/Note:/)).not.toBeInTheDocument();
  });
});

describe('PublishedPriceBook: not in force yet', () => {
  const starts = { kind: 'starts', on: '2026-09-01T00:00:00.000Z' } as const;

  it('says so, naming the version in force now with a link to it', () => {
    view({ status: starts, inForceNow: { id: 'v-4', number: 4 } });

    const banner = screen.getByTestId('not-in-force');
    expect(banner).toHaveTextContent('Not in force yet');
    expect(banner).toHaveTextContent('Until then organisations are charged by');
    expect(banner).toHaveTextContent('start a draft from it and publish that');
    const link = screen.getByRole('link', { name: 'Version 4' });
    expect(link).toHaveAttribute('href', '/admin/billing/price-book/v-4');
    expect(screen.getByText(/^Starts 1 Sep/)).toBeInTheDocument();
  });

  it('says AI use cannot be charged until then when no version is in force', () => {
    view({ status: starts, inForceNow: null });

    const banner = screen.getByTestId('not-in-force');
    expect(banner).toHaveTextContent(
      'Until then no version is in force, so AI use cannot be charged.'
    );
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('shows no banner for a version in force or replaced', () => {
    const { unmount } = view({ status: { kind: 'in_force' } });
    expect(screen.queryByTestId('not-in-force')).not.toBeInTheDocument();
    unmount();

    view({ status: { kind: 'replaced' } });
    expect(screen.queryByTestId('not-in-force')).not.toBeInTheDocument();
    expect(screen.getByText('Replaced')).toBeInTheDocument();
  });
});

describe('PublishedPriceBook: sections follow how the app charges', () => {
  it('shows every section for a prepaid unit app priced by token rates', () => {
    view();

    expect(screen.getByRole('heading', { name: 'What a credit is worth' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Tiers' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Packs' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Token rates' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Included with a plan' })).toBeInTheDocument();
    expect(screen.getByText(/Fee on an organisation's own AI keys: 5%/)).toBeInTheDocument();
    expect(screen.getByText(/Shown to organisations as/)).toBeInTheDocument();
  });

  it('shows the amounts exactly: the conversion, a token rate and a pack price', () => {
    view();

    expect(screen.getByText(/12\.5 credits per US dollar of AI cost/)).toBeInTheDocument();
    expect(screen.getByText('claude-sonnet-5-5')).toBeInTheDocument();
    expect(screen.getByText('claude-sonnet-5-5').closest('tr')).toHaveTextContent(
      '3 credits15 credits0.3 credits3.75 credits'
    );
    expect(screen.getByText('40.00 GBP')).toBeInTheDocument();
    expect(screen.getByText('50.00 USD')).toBeInTheDocument();
    expect(screen.getByText('Standard')).toBeInTheDocument();
    expect(screen.getByText('Default')).toBeInTheDocument();
  });

  it('hides packs and plan allowances under postpaid, and the unit worth section is the conversion', () => {
    view({
      charging: chargingView({ way: 'postpaid', unit: null, ownKeyFee: false }),
      content: { ...fullContent(), microsPerUsd: { gbp: '800000' }, unitValue: {} },
    });

    expect(screen.queryByRole('heading', { name: 'Packs' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Included with a plan' })).not.toBeInTheDocument();
    expect(screen.queryByText('Starter')).not.toBeInTheDocument();
    expect(screen.queryByText(/What a .* is worth/)).not.toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'What a US dollar of AI cost is charged as' })
    ).toBeInTheDocument();
    expect(screen.queryByText(/Shown to organisations as/)).not.toBeInTheDocument();
    expect(screen.getByText(/0\.8 GBP per US dollar of AI cost/)).toBeInTheDocument();
  });

  it('hides token rates unless the rule prices by published token rates', () => {
    view({ charging: chargingView({ rule: 'per_usd_cost' }) });

    expect(screen.queryByRole('heading', { name: 'Token rates' })).not.toBeInTheDocument();
    expect(screen.queryByText('claude-sonnet-5-5')).not.toBeInTheDocument();
    expect(screen.queryByText(/A model with no rate/)).not.toBeInTheDocument();
    // The rest is still there.
    expect(screen.getByRole('heading', { name: 'Packs' })).toBeInTheDocument();
  });

  it('hides the own-key fee line unless the app charges one', () => {
    view({ charging: chargingView({ ownKeyFee: false }) });

    expect(screen.queryByText(/own AI keys/)).not.toBeInTheDocument();
  });

  it('says what a model with no rate costs: refused, or cost plus a markup', () => {
    const { unmount } = view();
    expect(screen.getByText('A model with no rate: charged at cost plus 40%.')).toBeInTheDocument();
    unmount();

    view({ content: { ...fullContent(), fallbackMarkupBps: null } });
    expect(screen.getByText('A model with no rate: the call is refused.')).toBeInTheDocument();
  });

  it('says so when a pack list or the plan allowances are empty', () => {
    view({ content: { ...fullContent(), packs: [], planAllowances: {} } });

    expect(screen.getByText('No packs.')).toBeInTheDocument();
    expect(screen.getByText('No plan includes any.')).toBeInTheDocument();
  });

  it('says a conversion is not set when the version holds none for a balance', () => {
    view({ content: { ...fullContent(), microsPerUsd: {} } });

    expect(screen.getByText(/not set/)).toBeInTheDocument();
  });
});

describe('PublishedPriceBook: what changed from the version before', () => {
  /** The previous version differs from `fullContent()` in exactly the way a test names. */
  function previousWith(patch: (content: PriceBookContentWire) => void) {
    const content = fullContent();
    patch(content);
    return { number: 4, content };
  }

  it('marks a changed value in amber with what it was, in the version before', () => {
    // Previous standard markup 20%; the version shown has 25%.
    const content = fullContent();
    content.tiers[0].markupBps = 2500;
    view({ content, previous: previousWith(() => {}) });

    const marks = screen.getAllByText(/in version 4\)/);
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent('(20% in version 4)');
    expect(marks[0]).toHaveClass('text-amber-700');
    // The marked value is the new one, in the same row.
    expect(marks[0].closest('tr')).toHaveTextContent('25% markup');
  });

  it('marks nothing when the version prices the same as the one before', () => {
    view({ previous: previousWith(() => {}) });

    expect(screen.queryByText(/in version 4\)/)).not.toBeInTheDocument();
    expect(screen.queryByText(/new since version/)).not.toBeInTheDocument();
  });

  it('marks nothing at all for the first version, which has none before it', () => {
    view({ previous: null });

    expect(screen.queryByText(/in version/)).not.toBeInTheDocument();
    expect(screen.queryByText(/new since version/)).not.toBeInTheDocument();
  });

  it('marks a pack the version before did not have as new, and not its siblings', () => {
    const content = fullContent();
    content.packs.push({
      key: 'big',
      label: 'Big',
      priceLookupKey: 'big_v1',
      expiresAfterDays: null,
      prices: {
        gbp: { micros: '5000000000', priceMinor: '18000', taxInclusive: true, taxAt: 'purchase' },
      },
    });
    view({ content, previous: previousWith(() => {}) });

    const marks = screen.getAllByText('(new since version 4)');
    expect(marks.length).toBeGreaterThanOrEqual(1);
    for (const mark of marks) expect(mark.closest('tr')).toHaveTextContent('Big');
    expect(screen.getByText('Starter').closest('tr')).not.toHaveTextContent('new since');
  });

  it('marks a changed token rate, a changed own-key fee and a changed conversion', () => {
    const content = fullContent();
    content.tokenRates['claude-sonnet-5-5'].unit.input = '4000000';
    content.ownKeyFeeBps = 750;
    content.microsPerUsd.unit = '15000000';
    view({ content, previous: previousWith(() => {}) });

    expect(screen.getByText(/Fee on an organisation's own AI keys/).closest('p')).toHaveTextContent(
      '(5% in version 4)'
    );
    expect(screen.getByText(/^15 credits per US dollar of AI cost/)).toHaveTextContent(
      '(12.5 credits per US dollar of AI cost in version 4)'
    );
    expect(screen.getByText('claude-sonnet-5-5').closest('tr')).toHaveTextContent(
      '(3 credits in version 4)'
    );
  });

  it('marks a changed cache read and cache write in their own cells, as it marks the others (t-1226)', () => {
    const content = fullContent();
    content.tokenRates['claude-sonnet-5-5'].unit.cacheRead = '500000';
    content.tokenRates['claude-sonnet-5-5'].unit.cacheWrite = '4000000';
    view({ content, previous: previousWith(() => {}) });

    const cell = (part: string) =>
      screen.getByText('claude-sonnet-5-5').closest('tr')?.querySelector(`[data-rate="${part}"]`);
    expect(cell('cacheRead')).toHaveTextContent('0.5 credits(0.3 credits in version 4)');
    expect(cell('cacheWrite')).toHaveTextContent('4 credits(3.75 credits in version 4)');
    // The mark is the same amber mark the other prices carry.
    expect(within(cell('cacheRead') as HTMLElement).getByText(/in version 4/)).toHaveClass(
      'text-amber-700'
    );
    // In and out did not change, so carry no mark.
    expect(cell('input')).toHaveTextContent(/^3 credits$/);
    expect(cell('output')).toHaveTextContent(/^15 credits$/);
  });

  it('marks a cache rate set where the version before charged the in rate, and the reverse', () => {
    const content = fullContent();
    delete content.tokenRates['claude-sonnet-5-5'].unit.cacheWrite;
    view({
      content,
      previous: previousWith((before) => {
        delete before.tokenRates['claude-sonnet-5-5'].unit.cacheRead;
      }),
    });

    const row = screen.getByText('claude-sonnet-5-5').closest('tr') as HTMLElement;
    expect(row.querySelector('[data-rate="cacheRead"]')).toHaveTextContent(
      '0.3 credits(the tokens-in rate in version 4)'
    );
    expect(row.querySelector('[data-rate="cacheWrite"]')).toHaveTextContent(
      'Same as tokens in(3.75 credits in version 4)'
    );
  });
});

describe('PublishedPriceBook: all four token rates (t-1226)', () => {
  it('heads the rates table with in, out, cache read and cache write, and shows each', () => {
    view();

    const table = screen.getByText('claude-sonnet-5-5').closest('table') as HTMLElement;
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((header) => header.textContent)
    ).toEqual(['Model', 'Tokens in', 'Tokens out', 'Cache read', 'Cache write']);
    const row = screen.getByText('claude-sonnet-5-5').closest('tr') as HTMLElement;
    expect(
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    ).toEqual(['claude-sonnet-5-5', '3 credits', '15 credits', '0.3 credits', '3.75 credits']);
  });

  it('reads a cache rate left out as the in rate, which is what the call is charged', () => {
    const content = fullContent();
    delete content.tokenRates['claude-sonnet-5-5'].unit.cacheRead;
    delete content.tokenRates['claude-sonnet-5-5'].unit.cacheWrite;
    view({ content });

    const row = screen.getByText('claude-sonnet-5-5').closest('tr') as HTMLElement;
    expect(row.querySelector('[data-rate="cacheRead"]')).toHaveTextContent('Same as tokens in');
    expect(row.querySelector('[data-rate="cacheWrite"]')).toHaveTextContent('Same as tokens in');
    expect(row.querySelector('[data-rate="input"]')).toHaveTextContent('3 credits');
  });

  it('lets the rates table scroll inside its own box rather than widen the page', () => {
    view();

    const table = screen.getByText('claude-sonnet-5-5').closest('table') as HTMLElement;
    expect(table.parentElement).toHaveClass('overflow-x-auto');
  });
});
