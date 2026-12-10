// @vitest-environment happy-dom

/**
 * PrepaidActivitySection (§144 t-1219, design A1 §4).
 *
 * Pinned: each kind of entry in plain words, with plan and pack names from the
 * labels the page gives; a grant's reason shown when the server sent one and
 * never invented when it did not; additions green with a plus sign; the
 * paging links the page gives. It is given the entries and makes no request.
 *
 * @see components/admin/billing/prepaid/activity-section.tsx
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';

vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiClient: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import { PrepaidActivitySection } from '@/components/admin/billing/prepaid/activity-section';
import { apiClient } from '@/lib/api/client';
import {
  MONEY_MEASURE,
  UNIT_MEASURE,
  credits,
  makeEntry,
  type EntrySource,
} from '@/tests/helpers/prepaid-billing';

function source(overrides: Partial<EntrySource> = {}): EntrySource {
  return {
    lotKind: 'PURCHASE',
    planKey: null,
    periodStart: null,
    packKey: null,
    topUp: false,
    paidMinor: null,
    taxMinor: null,
    currency: null,
    ...overrides,
  };
}

/** The one row a render has, as its four cells' text. */
function onlyRow(): string[] {
  const rows = screen.getAllByRole('row').slice(1);
  expect(rows).toHaveLength(1);
  return within(rows[0])
    .getAllByRole('cell')
    .map((cell) => cell.textContent ?? '');
}

describe('PrepaidActivitySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders by itself from props with no request, one row per entry', () => {
    render(
      <PrepaidActivitySection
        entries={[makeEntry({ id: 'a' }), makeEntry({ id: 'b', label: 'Other chat' })]}
        measure={UNIT_MEASURE}
      />
    );

    expect(screen.getAllByRole('row')).toHaveLength(3);
    expect(apiClient.get).not.toHaveBeenCalled();
  });

  it('says so when nothing has changed the balance, with no table', () => {
    render(<PrepaidActivitySection entries={[]} measure={UNIT_MEASURE} />);

    expect(screen.getByText('Nothing has changed your balance yet.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows when, what, the change and the balance after, in the unit', () => {
    render(<PrepaidActivitySection entries={[makeEntry()]} measure={UNIT_MEASURE} />);

    expect(onlyRow()).toEqual([
      'Dec 2, 2026, 9:30 AM',
      'AI use: Support bot chat',
      '−1.5 credits',
      '1,238.5 credits',
    ]);
  });

  it('shows amounts as money under a balance held in money', () => {
    render(
      <PrepaidActivitySection
        entries={[makeEntry({ amountMicros: '-340000', balanceAfterMicros: '12160000' })]}
        measure={MONEY_MEASURE}
      />
    );

    const cells = onlyRow();
    expect(cells[2]).toBe('−£0.34');
    expect(cells[3]).toBe('£12.16');
  });

  describe('plain words for each kind', () => {
    it.each<[string, Parameters<typeof makeEntry>[0], string]>([
      [
        'a purchase',
        { kind: 'PURCHASE', amountMicros: credits(100), source: source({ packKey: 'starter' }) },
        'Bought: Starter pack',
      ],
      [
        'an offline purchase',
        { kind: 'OFFLINE_PURCHASE', amountMicros: credits(100), source: source() },
        'Bought from our team',
      ],
      [
        'an allowance with its month',
        {
          kind: 'ALLOWANCE',
          amountMicros: credits(100),
          source: source({
            lotKind: 'ALLOWANCE',
            planKey: 'team',
            periodStart: '2026-11-01T00:00:00.000Z',
          }),
        },
        'Included with your Team plan for November 2026',
      ],
      [
        'an allowance with no period',
        {
          kind: 'ALLOWANCE',
          amountMicros: credits(100),
          source: source({ lotKind: 'ALLOWANCE', planKey: 'team' }),
        },
        'Included with your Team plan',
      ],
      [
        'a grant with its reason',
        { kind: 'GRANT', amountMicros: credits(10), reason: 'Goodwill after the outage' },
        'Added by our team: Goodwill after the outage',
      ],
      [
        'an adjustment',
        { kind: 'ADJUSTMENT', amountMicros: `-${credits(3)}` },
        'Corrected by our team',
      ],
      [
        'the expiry of an allowance, by its month',
        {
          kind: 'EXPIRY',
          amountMicros: `-${credits(3)}`,
          source: source({
            lotKind: 'ALLOWANCE',
            planKey: 'team',
            periodStart: '2026-10-01T00:00:00.000Z',
          }),
        },
        'Expired: from your October 2026 plan allowance',
      ],
      [
        'the expiry of a pack',
        { kind: 'EXPIRY', amountMicros: `-${credits(3)}`, source: source() },
        'Expired: from a pack you bought',
      ],
      [
        'the expiry of what a lot came from, unknown',
        { kind: 'EXPIRY', amountMicros: `-${credits(3)}`, source: null },
        'Expired',
      ],
      [
        'a refund of a pack',
        {
          kind: 'REFUND',
          amountMicros: `-${credits(100)}`,
          source: source({ packKey: 'starter' }),
        },
        'Refunded: Starter',
      ],
      [
        'a refund with no pack to name',
        { kind: 'REFUND', amountMicros: `-${credits(100)}`, source: null },
        'Refunded: a pack',
      ],
      [
        'a dispute',
        { kind: 'DISPUTE', amountMicros: `-${credits(100)}` },
        'Taken back after a payment dispute',
      ],
      [
        'a shortfall settled',
        { kind: 'SHORTFALL_SETTLED', amountMicros: credits(2) },
        'Settled what was owed',
      ],
      [
        'an activity with its reason',
        {
          kind: 'ACTIVITY',
          amountMicros: `-${credits(2)}`,
          reason: 'Report generated',
          label: 'x',
        },
        'Report generated',
      ],
      [
        'an activity with no reason, by its label',
        { kind: 'ACTIVITY', amountMicros: `-${credits(2)}`, reason: null, label: 'Report label' },
        'Report label',
      ],
      [
        'a reversed activity',
        { kind: 'ACTIVITY_REVERSED', amountMicros: credits(2), reason: 'Report generated' },
        'Given back: Report generated',
      ],
    ])('reads %s', (_name, entry, words) => {
      render(
        <PrepaidActivitySection
          entries={[makeEntry(entry)]}
          measure={UNIT_MEASURE}
          planLabels={{ team: 'Team' }}
          packLabels={{ starter: 'Starter' }}
        />
      );

      expect(onlyRow()[1]).toBe(words);
    });

    it('names the pack and what was paid with tax for an automatic top-up', () => {
      render(
        <PrepaidActivitySection
          entries={[
            makeEntry({
              kind: 'PURCHASE',
              amountMicros: credits(100),
              source: source({
                packKey: 'starter',
                topUp: true,
                paidMinor: '1000',
                taxMinor: '200',
                currency: 'gbp',
              }),
            }),
          ]}
          measure={UNIT_MEASURE}
          packLabels={{ starter: 'Starter' }}
        />
      );

      expect(onlyRow()[1]).toBe('Automatic top-up: Starter pack (£12.00 with tax)');
    });

    it('adds no tax when the entry carries none, and falls back to the key without a label', () => {
      render(
        <PrepaidActivitySection
          entries={[
            makeEntry({
              kind: 'PURCHASE',
              amountMicros: credits(100),
              source: source({
                packKey: 'mystery',
                paidMinor: '1000',
                taxMinor: null,
                currency: 'gbp',
              }),
            }),
          ]}
          measure={UNIT_MEASURE}
        />
      );

      expect(onlyRow()[1]).toBe('Bought: mystery pack (£10.00 with tax)');
    });
  });

  describe('a grant’s reason', () => {
    it('is not invented when the server sent none', () => {
      render(
        <PrepaidActivitySection
          entries={[makeEntry({ kind: 'GRANT', amountMicros: credits(10), reason: null })]}
          measure={UNIT_MEASURE}
        />
      );

      expect(onlyRow()[1]).toBe('Added by our team');
    });
  });

  describe('additions and deductions', () => {
    it('shows an addition green with a plus sign, and a deduction plain with a minus', () => {
      render(
        <PrepaidActivitySection
          entries={[
            makeEntry({ id: 'add', kind: 'GRANT', amountMicros: credits(500), reason: null }),
            makeEntry({ id: 'use', amountMicros: `-${credits(3.25)}` }),
          ]}
          measure={UNIT_MEASURE}
        />
      );

      const added = screen.getByText('+500 credits');
      expect(added).toHaveClass('text-green-700');
      const deducted = screen.getByText('−3.25 credits');
      expect(deducted).not.toHaveClass('text-green-700');
    });
  });

  describe('paging', () => {
    it('links to the older and the newest pages the page gives', () => {
      render(
        <PrepaidActivitySection
          entries={[makeEntry()]}
          measure={UNIT_MEASURE}
          olderHref="/admin/billing?activity=abc#activity"
          newestHref="/admin/billing#activity"
        />
      );

      expect(screen.getByRole('link', { name: 'Show older activity' })).toHaveAttribute(
        'href',
        '/admin/billing?activity=abc#activity'
      );
      expect(screen.getByRole('link', { name: 'Back to the newest' })).toHaveAttribute(
        'href',
        '/admin/billing#activity'
      );
    });

    it('shows no paging links when there are none', () => {
      render(<PrepaidActivitySection entries={[makeEntry()]} measure={UNIT_MEASURE} />);

      expect(screen.queryByRole('link')).not.toBeInTheDocument();
    });
  });
});
