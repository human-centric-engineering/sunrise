// @vitest-environment happy-dom

/**
 * The billing page's content (§139 t-1095).
 *
 * Pinned: the OWNER (`mayChange`) gets a checkout button for each plan they
 * are not on and the portal button; an ADMIN sees the same plan, status,
 * period, usage and plans with no button at all, and is told only an owner
 * can change it. A live subscription changes plan in the portal, so no
 * checkout is offered over one. Usage that could not be counted says so,
 * never "0". The button itself is faked: its own test covers it.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';

const buttons = vi.fn();
vi.mock('@/components/admin/billing/billing-action-button', () => ({
  BillingActionButton: (props: { label: string }) => {
    buttons(props);
    return <button type="button">{props.label}</button>;
  },
}));

import { BillingSummary, type OrgBillingView } from '@/components/admin/billing/billing-summary';

const ORG = 'cmorg000000000000000other';

function billing(overrides: Partial<OrgBillingView> = {}): OrgBillingView {
  return {
    orgId: ORG,
    plan: { key: 'pro', label: 'Pro', description: 'More of everything' },
    subscription: {
      status: 'ACTIVE',
      providerManaged: true,
      elsewhere: false,
      assignedByHand: false,
      cancelAtPeriodEnd: false,
      periodStart: '2026-11-01T00:00:00.000Z',
      periodEnd: '2026-12-01T00:00:00.000Z',
    },
    usage: [
      {
        key: 'seats',
        label: 'Seats',
        description: '',
        period: 'standing',
        limit: 10,
        used: 3,
        countFailed: false,
      },
      {
        key: 'runs',
        label: 'Workflow runs',
        description: '',
        period: 'month',
        limit: null,
        used: 1200,
        countFailed: false,
      },
    ],
    plans: [
      { key: 'pro', label: 'Pro', description: 'More of everything', current: true },
      { key: 'team', label: 'Team', description: 'For bigger teams', current: false },
    ],
    mayChange: true,
    whoMayBuy: 'owner',
    portalAvailable: true,
    customerElsewhere: false,
    installOrg: false,
    signupPlan: null,
    allowances: [],
    ...overrides,
  };
}

describe('BillingSummary', () => {
  it('shows the plan, its status and period, and usage against each limit', () => {
    render(<BillingSummary billing={billing()} />);

    expect(screen.getAllByText('Pro').length).toBeGreaterThan(0);
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('November 1, 2026 to December 1, 2026')).toBeInTheDocument();
    const seats = screen.getByRole('row', { name: /Seats/ });
    expect(within(seats).getByText('3')).toBeInTheDocument();
    expect(within(seats).getByText('10')).toBeInTheDocument();
    const runs = screen.getByRole('row', { name: /Workflow runs/ });
    expect(within(runs).getByText('1,200')).toBeInTheDocument();
    expect(within(runs).getByText('No limit')).toBeInTheDocument();
    expect(within(runs).getByText('This month')).toBeInTheDocument();
  });

  describe('for the OWNER', () => {
    it('offers the portal, and sends a live subscription there to change plan', () => {
      buttons.mockClear();
      render(<BillingSummary billing={billing()} />);

      expect(screen.getByRole('button', { name: 'Manage billing' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Choose/ })).not.toBeInTheDocument();
      expect(screen.getByText(/To move to another plan, open Manage billing/)).toBeInTheDocument();
      expect(screen.queryByText(/Only an owner/)).not.toBeInTheDocument();
      expect(buttons).toHaveBeenCalledWith({
        orgId: ORG,
        kind: 'portal',
        label: 'Manage billing',
      });
    });

    it('offers a checkout for each plan it is not on, with no live subscription', () => {
      buttons.mockClear();
      render(
        <BillingSummary
          billing={billing({
            plan: null,
            subscription: null,
            portalAvailable: false,
            plans: [
              { key: 'pro', label: 'Pro', description: '', current: false },
              { key: 'team', label: 'Team', description: '', current: false },
            ],
          })}
        />
      );

      expect(screen.getByText('This organisation is not on a plan.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose Pro' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose Team' })).toBeInTheDocument();
      expect(buttons).toHaveBeenCalledWith({
        orgId: ORG,
        kind: 'checkout',
        planKey: 'team',
        label: 'Choose Team',
      });
      // Nothing bought yet, so nothing to manage.
      expect(screen.queryByRole('button', { name: 'Manage billing' })).not.toBeInTheDocument();
      expect(screen.getByText(/nothing to manage until/)).toBeInTheDocument();
    });

    it('offers no checkout for the plan it is on', () => {
      render(
        <BillingSummary
          billing={billing({
            subscription: { ...billing().subscription!, providerManaged: false, status: 'ENDED' },
          })}
        />
      );

      expect(screen.queryByRole('button', { name: 'Choose Pro' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose Team' })).toBeInTheDocument();
    });

    it('offers a checkout again while the first payment is still waiting', () => {
      render(
        <BillingSummary
          billing={billing({ subscription: { ...billing().subscription!, status: 'INCOMPLETE' } })}
        />
      );

      expect(screen.getByText('Waiting for the first payment')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Choose Team' })).toBeInTheDocument();
      expect(screen.queryByText(/To move to another plan/)).not.toBeInTheDocument();
    });

    it('says a subscription at another provider has to end there, with nothing to press', () => {
      render(
        <BillingSummary
          billing={billing({
            subscription: { ...billing().subscription!, elsewhere: true },
            portalAvailable: false,
          })}
        />
      );

      expect(screen.queryAllByRole('button')).toEqual([]);
      expect(
        screen.getByText(/It has to end there before a plan can be bought here/)
      ).toBeInTheDocument();
      expect(screen.getByText(/so it cannot be managed here/)).toBeInTheDocument();
      expect(screen.queryByText(/To move to another plan/)).not.toBeInTheDocument();
      expect(screen.queryByText(/nothing to manage until/)).not.toBeInTheDocument();
    });
  });

  describe('for an ADMIN', () => {
    it('shows the same page read-only, and says only an owner can change it', () => {
      render(
        <BillingSummary
          billing={billing({
            mayChange: false,
            subscription: { ...billing().subscription!, providerManaged: false },
          })}
        />
      );

      expect(screen.getByText(/Only an owner of this organisation/)).toBeInTheDocument();
      expect(screen.queryAllByRole('button')).toEqual([]);
      expect(screen.queryByText('Payments and invoices')).not.toBeInTheDocument();
      expect(screen.getByText('Team')).toBeInTheDocument();
      expect(screen.getByRole('row', { name: /Seats/ })).toBeInTheDocument();
    });

    it('tells them an owner changes the card when a payment failed, not to press a button', () => {
      render(
        <BillingSummary
          billing={billing({
            mayChange: false,
            subscription: { ...billing().subscription!, status: 'PAST_DUE' },
          })}
        />
      );

      expect(
        screen.getByText(/An owner of this organisation can change the card/)
      ).toBeInTheDocument();
      expect(screen.queryByText(/open Manage billing/)).not.toBeInTheDocument();
    });
  });

  describe('for a viewer who may not buy, under an app’s own answer (t-1228)', () => {
    /** Every sentence on the page, for what it must not say. */
    const pageText = () => document.body.textContent ?? '';

    it('names no owner, and tells them they cannot buy rather than who can', () => {
      render(
        <BillingSummary
          billing={billing({
            mayChange: false,
            whoMayBuy: 'app',
            subscription: { ...billing().subscription!, providerManaged: false },
          })}
        />
      );

      expect(
        screen.getByText('You cannot buy a plan or change how this organisation pays.')
      ).toBeInTheDocument();
      expect(pageText()).not.toMatch(/owner/i);
      expect(screen.queryAllByRole('button')).toEqual([]);
    });

    it('says a payment failed without naming the owner or sending them to Manage billing', () => {
      render(
        <BillingSummary
          billing={billing({
            mayChange: false,
            whoMayBuy: 'app',
            subscription: { ...billing().subscription!, status: 'PAST_DUE' },
          })}
        />
      );

      expect(screen.getByText(/The last payment failed/)).toHaveTextContent(
        'The last payment failed. The payment provider is trying again, and you keep your plan in the meantime.'
      );
      expect(pageText()).not.toMatch(/owner|open Manage billing|change the card/i);
    });

    it('says a first payment is awaited without telling them to choose the plan again', () => {
      render(
        <BillingSummary
          billing={billing({
            mayChange: false,
            whoMayBuy: 'app',
            subscription: { ...billing().subscription!, status: 'INCOMPLETE' },
          })}
        />
      );

      expect(
        screen.getByText('Nothing changes until the first payment goes through.')
      ).toBeInTheDocument();
      expect(pageText()).not.toMatch(/owner|choose the plan again/i);
    });

    it('tells a viewer who may buy under the app’s answer to retry, without naming the owner', () => {
      render(
        <BillingSummary
          billing={billing({
            whoMayBuy: 'app',
            subscription: { ...billing().subscription!, status: 'INCOMPLETE' },
          })}
        />
      );

      expect(screen.getByText(/choose the plan again to retry/)).toBeInTheDocument();
      expect(pageText()).not.toMatch(/owner/i);
    });
  });

  it('tells a buyer under Sunrise’s rule to retry, not that an owner can (t-1228 review)', () => {
    render(
      <BillingSummary
        billing={billing({
          whoMayBuy: 'owner',
          subscription: { ...billing().subscription!, status: 'INCOMPLETE' },
        })}
      />
    );

    expect(
      screen.getByText(/If it did not go through, choose the plan again to retry/)
    ).toBeInTheDocument();
    expect(screen.queryByText(/an owner can choose/)).not.toBeInTheDocument();
  });

  it('does not tell a buyer to choose the plan again while the subscription is at another provider', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: { ...billing().subscription!, status: 'INCOMPLETE', elsewhere: true },
        })}
      />
    );

    expect(
      screen.getByText('Nothing changes until the first payment goes through.')
    ).toBeInTheDocument();
    expect(screen.queryByText(/choose the plan again/)).not.toBeInTheDocument();
  });

  describe('for a viewer who may not buy, under Sunrise’s rule (t-1228)', () => {
    it('still says only an owner can, which is the rule', () => {
      render(
        <BillingSummary
          billing={billing({
            mayChange: false,
            whoMayBuy: 'owner',
            subscription: { ...billing().subscription!, status: 'INCOMPLETE' },
          })}
        />
      );

      expect(screen.getByText(/Only an owner of this organisation/)).toBeInTheDocument();
      expect(screen.getByText(/an owner can choose the plan again/)).toBeInTheDocument();
      expect(screen.queryByText(/You cannot buy a plan/)).not.toBeInTheDocument();
      expect(screen.queryAllByRole('button')).toEqual([]);
    });
  });

  it('says a plan staff set is not paid for here', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: {
            status: 'ACTIVE',
            providerManaged: false,
            elsewhere: false,
            assignedByHand: true,
            cancelAtPeriodEnd: false,
            periodStart: null,
            periodEnd: null,
          },
          portalAvailable: false,
        })}
      />
    );

    expect(screen.getByText(/Set by platform staff/)).toBeInTheDocument();
    expect(screen.queryByText(/Current period/)).not.toBeInTheDocument();
  });

  it('explains a failed payment, and a subscription that will not renew', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: { ...billing().subscription!, status: 'PAST_DUE', cancelAtPeriodEnd: true },
        })}
      />
    );

    expect(screen.getByText('Payment overdue')).toBeInTheDocument();
    expect(screen.getByText(/you keep your plan in the meantime/)).toBeInTheDocument();
    expect(screen.getByText('Ends on December 1, 2026. It will not renew.')).toBeInTheDocument();
  });

  it('shows no current period once the subscription has ended', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: { ...billing().subscription!, status: 'ENDED', providerManaged: false },
        })}
      />
    );

    expect(screen.getByText('Ended')).toBeInTheDocument();
    expect(screen.getByText('The paid subscription has ended.')).toBeInTheDocument();
    expect(screen.queryByText(/Current period/)).not.toBeInTheDocument();
  });

  it('says an ended subscription the provider can still collect on has not simply ended', () => {
    render(
      <BillingSummary
        billing={billing({ subscription: { ...billing().subscription!, status: 'ENDED' } })}
      />
    );

    expect(screen.getByText(/can still collect what is owed or resume it/)).toBeInTheDocument();
    expect(screen.queryByText('The paid subscription has ended.')).not.toBeInTheDocument();
  });

  it('sends an owner with no portal to open to platform staff about a failed payment', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: { ...billing().subscription!, status: 'PAST_DUE', elsewhere: true },
          portalAvailable: false,
          customerElsewhere: true,
        })}
      />
    );

    expect(screen.getByText(/ask platform staff for help/)).toBeInTheDocument();
    expect(screen.queryByText(/open Manage billing/)).not.toBeInTheDocument();
  });

  it('says billing at a provider no longer used cannot be managed here, not that nothing was bought', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: { ...billing().subscription!, status: 'ENDED', providerManaged: false },
          portalAvailable: false,
          customerElsewhere: true,
        })}
      />
    );

    expect(screen.getByText(/so it cannot be managed here/)).toBeInTheDocument();
    expect(screen.queryByText(/nothing to manage until/)).not.toBeInTheDocument();
  });

  it('says nothing about ending on a date once a cancelled subscription has ended', () => {
    render(
      <BillingSummary
        billing={billing({
          subscription: { ...billing().subscription!, status: 'ENDED', cancelAtPeriodEnd: true },
        })}
      />
    );

    expect(screen.getByText('Ended')).toBeInTheDocument();
    expect(screen.queryByText(/Ends on/)).not.toBeInTheDocument();
  });

  it('names a plan the app no longer offers by its key', () => {
    render(
      <BillingSummary
        billing={billing({ plan: { key: 'legacy', label: null, description: '' } })}
      />
    );

    expect(screen.getByText('A plan this app no longer offers (legacy)')).toBeInTheDocument();
  });

  it('says usage could not be counted, never zero', () => {
    render(
      <BillingSummary
        billing={billing({
          usage: [
            {
              key: 'seats',
              label: 'Seats',
              description: '',
              period: 'standing',
              limit: 10,
              used: null,
              countFailed: true,
            },
          ],
        })}
      />
    );

    expect(
      within(screen.getByRole('row', { name: /Seats/ })).getByText('Could not be counted')
    ).toBeInTheDocument();
  });

  it('says so when usage could not be read at all, and when nothing is counted', () => {
    const { rerender } = render(<BillingSummary billing={billing({ usage: null })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Usage could not be counted');

    rerender(<BillingSummary billing={billing({ usage: [] })} />);
    expect(screen.getByText('Nothing is counted on this install.')).toBeInTheDocument();
  });

  it('says there is nothing to buy when no plan has a price', () => {
    render(<BillingSummary billing={billing({ plans: [] })} />);

    expect(screen.getByText(/There are no plans to buy here/)).toBeInTheDocument();
  });
});

describe('what the plan includes (§139 t-1097)', () => {
  const allowance = (overrides: Partial<NonNullable<OrgBillingView['allowances']>[number]>) => ({
    key: 'convos',
    label: 'Conversations',
    overage: 'warn' as const,
    allowance: 1000,
    money: false,
    billed: true,
    used: 100,
    state: 'within' as const,
    window: { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
    ...overrides,
  });

  it('shows each item with its use, its allowance, what happens past it, and where it stands', () => {
    render(
      <BillingSummary
        billing={billing({
          allowances: [
            allowance({ used: 850, state: 'near' }),
            allowance({
              key: 'ai_spend_cents',
              label: 'AI spend',
              overage: 'soft_cap',
              money: true,
              allowance: 5000,
              used: 6250,
              state: 'reached',
            }),
            allowance({
              key: 'docs',
              label: 'Documents',
              overage: 'hard_cap',
              allowance: 5,
              used: 2,
            }),
          ],
        })}
      />
    );

    expect(screen.getByText('Included in your plan')).toBeInTheDocument();
    const convos = screen.getByRole('row', { name: /Conversations/ });
    expect(within(convos).getByText('850')).toBeInTheDocument();
    expect(within(convos).getByText('1,000')).toBeInTheDocument();
    expect(within(convos).getByText('Nearly used up')).toBeInTheDocument();
    expect(
      within(convos).getByText(/owners are told when it is nearly used up/)
    ).toBeInTheDocument();

    const ai = screen.getByRole('row', { name: /AI spend/ });
    expect(within(ai).getByText('$62.50')).toBeInTheDocument();
    expect(within(ai).getByText('$50.00')).toBeInTheDocument();
    expect(within(ai).getByText('Past the allowance: billed')).toBeInTheDocument();

    const docs = screen.getByRole('row', { name: /Documents/ });
    expect(within(docs).getByText('Within the allowance')).toBeInTheDocument();
    expect(within(docs).getByText(/Nothing more can be added/)).toBeInTheDocument();
  });

  it('shows an allowance with a currency as money in it, from minor units', () => {
    render(
      <BillingSummary
        billing={billing({
          allowances: [
            allowance({
              key: 'ai_charge_minor',
              label: 'AI use',
              overage: 'soft_cap',
              currency: 'gbp',
              allowance: 2000,
              used: 1873,
            }),
          ],
        })}
      />
    );

    const row = screen.getByRole('row', { name: /AI use/ });
    expect(within(row).getByText('£18.73')).toBeInTheDocument();
    expect(within(row).getByText('£20.00')).toBeInTheDocument();
  });

  it('reads minor units by the currency’s own exponent: 500 yen is ¥500, not ¥5', () => {
    render(
      <BillingSummary
        billing={billing({
          allowances: [
            allowance({
              key: 'ai_charge_minor',
              label: 'AI use',
              overage: 'soft_cap',
              currency: 'jpy',
              allowance: 2000,
              used: 500,
            }),
          ],
        })}
      />
    );

    const row = screen.getByRole('row', { name: /AI use/ });
    expect(within(row).getByText('¥500')).toBeInTheDocument();
    expect(within(row).getByText('¥2,000')).toBeInTheDocument();
  });

  it('prefers the item’s currency to US dollars, and keeps dollars from cents when it has none', () => {
    render(
      <BillingSummary
        billing={billing({
          allowances: [
            allowance({
              key: 'both',
              label: 'Both',
              money: true,
              currency: 'gbp',
              allowance: 5000,
              used: 1250,
            }),
            allowance({
              key: 'ai_spend_cents',
              label: 'AI spend',
              money: true,
              allowance: 5000,
              used: 1250,
            }),
          ],
        })}
      />
    );

    const both = screen.getByRole('row', { name: /Both/ });
    expect(within(both).getByText('£12.50')).toBeInTheDocument();
    expect(within(both).queryByText('$12.50')).not.toBeInTheDocument();
    const dollars = screen.getByRole('row', { name: /AI spend/ });
    expect(within(dollars).getByText('$12.50')).toBeInTheDocument();
    expect(within(dollars).getByText('$50.00')).toBeInTheDocument();
  });

  it('says use past a soft cap is not billed when no subscription bills it', () => {
    render(
      <BillingSummary
        billing={billing({
          allowances: [
            allowance({ overage: 'soft_cap', used: 1200, state: 'reached', billed: false }),
          ],
        })}
      />
    );

    const convos = screen.getByRole('row', { name: /Conversations/ });
    expect(within(convos).getByText(/Past the allowance: not billed/)).toBeInTheDocument();
    expect(within(convos).queryByText('Past the allowance: billed')).not.toBeInTheDocument();
  });

  it('says an item could not be counted, never 0', () => {
    render(
      <BillingSummary billing={billing({ allowances: [allowance({ used: null, state: null })] })} />
    );

    const convos = screen.getByRole('row', { name: /Conversations/ });
    expect(within(convos).getByText('Could not be counted')).toBeInTheDocument();
    expect(within(convos).queryByText('0')).not.toBeInTheDocument();
  });

  it('is left out for a plan with no metered items, and says so when they could not be read', () => {
    const { unmount } = render(<BillingSummary billing={billing({ allowances: [] })} />);
    expect(screen.queryByText('Included in your plan')).not.toBeInTheDocument();
    unmount();

    render(<BillingSummary billing={billing({ allowances: null })} />);
    expect(screen.getByText(/What your plan includes could not be counted/)).toHaveAttribute(
      'role',
      'alert'
    );
  });
});
