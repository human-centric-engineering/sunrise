// @vitest-environment happy-dom

/**
 * OrgAiPricing (§144 t-1219, design B1) — an org's four pricing terms for
 * platform staff: what is in force now, since when and why, one action each
 * (only when the server says staff may change them), and the history.
 *
 * @see components/admin/orgs/org-ai-pricing.tsx
 */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { OrgAiPricing, type OrgPricingTermsView } from '@/components/admin/orgs/org-ai-pricing';
import { testFormatter } from '@/tests/helpers/i18n';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
  APIClientError: class APIClientError extends Error {},
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const ORG = 'cmorg000000000000000acme1';
const NOW = '2026-12-09T12:00:00.000Z';

type Term = OrgPricingTermsView['terms'][number];
type Current = NonNullable<OrgPricingTermsView['current']>;

function term(overrides: Partial<Term> & Pick<Term, 'id' | 'kind' | 'effectiveFrom'>): Term {
  return {
    versionId: null,
    tierKey: null,
    bps: null,
    reason: 'A reason',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function current(overrides: Partial<Current> = {}): Current {
  return {
    versionId: 'ver-3',
    versionNumber: 3,
    pinned: false,
    lateVersion: false,
    tierKey: 'standard',
    missingTierKey: null,
    markupBps: 2000,
    markupOverridden: false,
    ownKeyFeeBps: null,
    ...overrides,
  };
}

function view(overrides: Partial<OrgPricingTermsView> = {}): OrgPricingTermsView {
  return { orgId: ORG, terms: [], current: current(), mayChange: true, ...overrides };
}

const VERSIONS = [
  { id: 'ver-3', number: 3 },
  { id: 'ver-2', number: 2 },
];
const TIERS = [
  { key: 'standard', label: 'Standard', markupBps: 2000 },
  { key: 'gold', label: 'Gold', markupBps: 1000 },
];

function renderPricing(pricing: OrgPricingTermsView, versions = VERSIONS, tiers = TIERS) {
  return render(
    <OrgAiPricing orgId={ORG} pricing={pricing} versions={versions} tiers={tiers} now={NOW} />
  );
}

/** A date as the page words it, from the same formats the page reads. */
const short = (iso: string) => testFormatter().dateTime(new Date(iso), 'short');
const dateTime = (iso: string) => testFormatter().dateTime(new Date(iso), 'dateTime');

const row = (kind: string) => within(screen.getByTestId(`pricing-row-${kind}`));

describe('OrgAiPricing', () => {
  it('shows what is in force for each of the four terms, with the defaults when nothing is set', () => {
    renderPricing(view());

    expect(row('version_pin').getByText('Follows the current version (3)')).toBeInTheDocument();
    expect(row('tier').getByText('Standard, 20% markup')).toBeInTheDocument();
    expect(row('markup_override').getByText("None: the tier's markup")).toBeInTheDocument();
    expect(row('own_key_fee').getByText('None')).toBeInTheDocument();
    // With no term of any kind: since "always", and no reason.
    expect(screen.getAllByText('Always (the default)')).toHaveLength(4);
    expect(row('tier').getByText('—')).toBeInTheDocument();
  });

  it('shows a pin, an override and a fee as they are set', () => {
    renderPricing(
      view({
        current: current({
          pinned: true,
          tierKey: 'gold',
          markupBps: 1250,
          markupOverridden: true,
          ownKeyFeeBps: 500,
        }),
      })
    );

    expect(row('version_pin').getByText('Pinned to version 3')).toBeInTheDocument();
    expect(row('tier').getByText('Gold, 12.50% markup')).toBeInTheDocument();
    expect(row('markup_override').getByText('12.50%')).toBeInTheDocument();
    expect(row('own_key_fee').getByText('5%')).toBeInTheDocument();
  });

  it('falls back to the tier key when the tier is not among those loaded', () => {
    renderPricing(view({ current: current({ tierKey: 'legacy' }) }), VERSIONS, []);

    expect(row('tier').getByText('legacy, 20% markup')).toBeInTheDocument();
  });

  it('says no price list is published when the org has no current version', () => {
    renderPricing(view({ current: null }));

    for (const kind of ['version_pin', 'tier', 'markup_override', 'own_key_fee']) {
      expect(row(kind).getByText('No price list is published yet')).toBeInTheDocument();
    }
  });

  it('warns when the org is on a tier its version does not have', () => {
    renderPricing(view({ current: current({ missingTierKey: 'platinum' }) }));

    expect(screen.getByRole('alert')).toHaveTextContent(
      'The org\'s tier "platinum" is not in the version it is on, so it is charged at the default tier.'
    );
  });

  it('shows no alert when the tier is present', () => {
    renderPricing(view());

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows since and reason from the newest term of that kind in force now', () => {
    renderPricing(
      view({
        // Newest first, as the route answers.
        terms: [
          term({
            id: 't3',
            kind: 'tier',
            tierKey: 'gold',
            effectiveFrom: '2027-01-01T00:00:00.000Z',
            reason: 'Starts next year',
          }),
          term({
            id: 't2',
            kind: 'tier',
            tierKey: 'gold',
            effectiveFrom: '2026-11-15T12:00:00.000Z',
            reason: 'Negotiated in November',
          }),
          term({
            id: 't1',
            kind: 'tier',
            tierKey: 'standard',
            effectiveFrom: '2026-10-01T12:00:00.000Z',
            reason: 'Original deal',
          }),
          term({
            id: 't0',
            kind: 'own_key_fee',
            bps: 300,
            effectiveFrom: '2026-12-01T12:00:00.000Z',
            reason: 'Fee agreed',
          }),
        ],
      })
    );

    const tier = row('tier');
    expect(tier.getByText('Negotiated in November')).toBeInTheDocument();
    expect(tier.getByText(short('2026-11-15T12:00:00.000Z'))).toBeInTheDocument();
    // The future term is not in force yet, and the older one is superseded.
    expect(tier.queryByText('Starts next year')).not.toBeInTheDocument();
    expect(tier.queryByText('Original deal')).not.toBeInTheDocument();
    // Another kind has its own term.
    expect(row('own_key_fee').getByText('Fee agreed')).toBeInTheDocument();
    expect(row('own_key_fee').getByText(short('2026-12-01T12:00:00.000Z'))).toBeInTheDocument();
    // A kind with no term keeps "always".
    expect(row('version_pin').getByText('Always (the default)')).toBeInTheDocument();
  });

  it('treats a term taking effect exactly now as in force', () => {
    renderPricing(
      view({ terms: [term({ id: 't1', kind: 'tier', effectiveFrom: NOW, reason: 'Right now' })] })
    );

    expect(row('tier').getByText('Right now')).toBeInTheDocument();
  });

  describe('actions', () => {
    it('offers one action per term when the server says staff may change them', () => {
      renderPricing(view({ mayChange: true }));

      expect(row('version_pin').getByRole('button', { name: 'Pin to a version' })).toBeVisible();
      expect(row('tier').getByRole('button', { name: 'Change tier' })).toBeVisible();
      expect(row('markup_override').getByRole('button', { name: 'Set an override' })).toBeVisible();
      expect(row('own_key_fee').getByRole('button', { name: 'Set a rate' })).toBeVisible();
      expect(
        screen.queryByText('These can only be changed from the install organisation.')
      ).not.toBeInTheDocument();
    });

    it('shows no action, and says where to change it, when the server says staff may not', () => {
      renderPricing(view({ mayChange: false }));

      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(screen.queryByRole('columnheader', { name: 'Change' })).not.toBeInTheDocument();
      expect(
        screen.getByText('These can only be changed from the install organisation.')
      ).toBeInTheDocument();
    });

    it('hands the form the published versions and the org’s tiers', async () => {
      const user = userEvent.setup();
      renderPricing(view());

      await user.click(row('version_pin').getByRole('button', { name: 'Pin to a version' }));
      const pin = within(screen.getByRole('dialog')).getByRole('combobox');
      expect(
        within(pin)
          .getAllByRole('option')
          .map((o) => o.textContent)
      ).toEqual(['Follow the current version', 'Version 3', 'Version 2']);
    });

    it('hands the form the tiers by label', async () => {
      const user = userEvent.setup();
      renderPricing(view());

      await user.click(row('tier').getByRole('button', { name: 'Change tier' }));
      const select = within(screen.getByRole('dialog')).getByRole('combobox');
      expect(
        within(select)
          .getAllByRole('option')
          .map((o) => o.textContent)
      ).toEqual(['The default tier', 'Standard', 'Gold']);
    });

    it('gives the form empty choices when versions and tiers could not be loaded', async () => {
      const user = userEvent.setup();
      render(<OrgAiPricing orgId={ORG} pricing={view()} versions={null} tiers={null} now={NOW} />);

      await user.click(row('tier').getByRole('button', { name: 'Change tier' }));

      const select = within(screen.getByRole('dialog')).getByRole('combobox');
      expect(within(select).getAllByRole('option')).toHaveLength(1);
    });
  });

  describe('history', () => {
    it('counts every term, even with no terms', () => {
      renderPricing(view());

      expect(screen.getByText("History of this org's terms (0)")).toBeInTheDocument();
      expect(
        screen.getByText('A term is never edited. A change is a new dated row.')
      ).toBeInTheDocument();
      // No history table when there is nothing to list.
      expect(screen.getAllByRole('table')).toHaveLength(1);
    });

    it('lists each term, in force or not, with what it set the term to', () => {
      renderPricing(
        view({
          terms: [
            term({
              id: 'h1',
              kind: 'version_pin',
              versionId: 'ver-2',
              effectiveFrom: '2027-02-01T09:30:00.000Z',
              reason: 'Pin it',
            }),
            term({
              id: 'h2',
              kind: 'version_pin',
              versionId: null,
              effectiveFrom: '2026-12-01T09:30:00.000Z',
              reason: 'Unpin it',
            }),
            term({
              id: 'h3',
              kind: 'version_pin',
              versionId: 'ver-unknown',
              effectiveFrom: '2026-11-01T09:30:00.000Z',
              reason: 'Pin an old one',
            }),
            term({
              id: 'h4',
              kind: 'tier',
              tierKey: 'gold',
              effectiveFrom: '2026-10-01T09:30:00.000Z',
              reason: 'Gold deal',
            }),
            term({
              id: 'h5',
              kind: 'tier',
              tierKey: null,
              effectiveFrom: '2026-09-01T09:30:00.000Z',
              reason: 'Back to default tier',
            }),
            term({
              id: 'h6',
              kind: 'markup_override',
              bps: 1250,
              effectiveFrom: '2026-08-01T09:30:00.000Z',
              reason: 'Override',
            }),
            term({
              id: 'h7',
              kind: 'own_key_fee',
              bps: null,
              effectiveFrom: '2026-07-01T09:30:00.000Z',
              reason: 'Drop the fee rate',
            }),
          ],
        })
      );

      expect(screen.getByText("History of this org's terms (7)")).toBeInTheDocument();
      const [, history] = screen.getAllByRole('table');
      const rows = within(history).getAllByRole('row').slice(1);
      const cells = rows.map((r) =>
        within(r)
          .getAllByRole('cell')
          .map((c) => c.textContent)
      );
      expect(cells).toEqual([
        [dateTime('2027-02-01T09:30:00.000Z'), 'Price list', 'Pinned to version 2', 'Pin it'],
        [
          dateTime('2026-12-01T09:30:00.000Z'),
          'Price list',
          'Follow the current version',
          'Unpin it',
        ],
        // A version not among those loaded shows its id rather than a wrong number.
        [dateTime('2026-11-01T09:30:00.000Z'), 'Price list', 'ver-unknown', 'Pin an old one'],
        [dateTime('2026-10-01T09:30:00.000Z'), 'Tier', 'Gold', 'Gold deal'],
        [dateTime('2026-09-01T09:30:00.000Z'), 'Tier', 'The default tier', 'Back to default tier'],
        [dateTime('2026-08-01T09:30:00.000Z'), 'Markup override', '12.50%', 'Override'],
        [
          dateTime('2026-07-01T09:30:00.000Z'),
          "Fee on the org's own AI keys",
          'Back to the default',
          'Drop the fee rate',
        ],
      ]);
    });
  });
});
