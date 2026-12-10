// @vitest-environment happy-dom

/**
 * The staff forms on an org's page for its AI balance and pricing (§144
 * t-1219, design B3): grant, adjust, record an offline purchase, change a
 * pricing term. Each is a dialog with a plain-state form that validates
 * client-side, sends amounts as decimal strings, refreshes the page on success
 * and shows a refusal beside its button.
 *
 * @see components/admin/orgs/org-balance-forms.tsx
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import {
  AdjustBalanceDialog,
  GrantCreditsDialog,
  OfflinePurchaseDialog,
  PricingTermDialog,
} from '@/components/admin/orgs/org-balance-forms';
import type { BalanceMeasure } from '@/components/admin/billing/prepaid/types';
import { apiClient, APIClientError } from '@/lib/api/client';

vi.mock('@/lib/api/client', () => ({
  apiClient: { post: vi.fn() },
  APIClientError: class APIClientError extends Error {
    constructor(
      message: string,
      public code?: string,
      public status?: number,
      public details?: Record<string, unknown>
    ) {
      super(message);
    }
  },
}));

const mockRefresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

const ORG = 'cmorg000000000000000acme1';
const BASE = `/api/v1/admin/orgs/${ORG}`;

const CREDITS: BalanceMeasure = {
  unit: { singular: 'credit', plural: 'credits' },
  currency: 'gbp',
};

/** The one dialog that is open. */
const dialog = () => screen.getByRole('dialog');

/** Set a date or datetime input: typing into these is unreliable under happy-dom. */
function setInput(element: Element | null, value: string) {
  if (!(element instanceof HTMLInputElement)) throw new Error('input not found');
  fireEvent.change(element, { target: { value } });
}

/** `YYYY-MM-DDTHH:mm` for a time `days` from now, in the local zone, as a datetime-local input holds it. */
function localInput(days: number): string {
  const at = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(apiClient.post).mockResolvedValue({});
});

describe('GrantCreditsDialog', () => {
  async function open(orgSeesReason = true) {
    const user = userEvent.setup();
    render(<GrantCreditsDialog orgId={ORG} measure={CREDITS} orgSeesReason={orgSeesReason} />);
    await user.click(screen.getByRole('button', { name: 'Grant credits' }));
    return user;
  }

  it('posts the amount as micros, the trimmed reason and no expiry, then refreshes the page', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '100');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), '  Goodwill  ');
    await user.click(within(dialog()).getByRole('button', { name: 'Grant 100 credits' }));

    expect(apiClient.post).toHaveBeenCalledTimes(1);
    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/grants`, {
      body: { amountMicros: '100000000', reason: 'Goodwill', expiresAt: null },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    // The dialog closes once it is saved.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('names the amount on the submit button as it is typed, and plainly before that', async () => {
    const user = await open();
    expect(within(dialog()).getByRole('button', { name: 'Grant' })).toBeInTheDocument();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '1');

    // One of the unit reads in the singular.
    expect(within(dialog()).getByRole('button', { name: 'Grant 1 credit' })).toBeInTheDocument();
  });

  it('expires on the end of the chosen day, in UTC', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '5.5');
    await user.click(within(dialog()).getByRole('radio', { name: 'On a date' }));
    setInput(dialog().querySelector('input[type="date"]'), '2027-01-14');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Promo');
    await user.click(within(dialog()).getByRole('button', { name: /^Grant 5\.5 credits$/ }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/grants`, {
      body: { amountMicros: '5500000', reason: 'Promo', expiresAt: '2027-01-14T23:59:59.999Z' },
    });
  });

  it('blocks a missing reason, sending nothing', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '100');
    await user.click(within(dialog()).getByRole('button', { name: 'Grant 100 credits' }));

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(await within(dialog()).findByRole('alert')).toBeInTheDocument();
  });

  it.each(['0', '', 'abc', '-5', '1.1234567'])(
    'blocks the amount %j, sending nothing',
    async (typed) => {
      const user = await open();

      if (typed)
        await user.type(
          within(dialog()).getByRole('textbox', { name: /Amount in credits/ }),
          typed
        );
      await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Because');
      await user.click(within(dialog()).getByRole('button', { name: /^Grant/ }));

      expect(apiClient.post).not.toHaveBeenCalled();
    }
  );

  it('blocks "on a date" with no date chosen', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '10');
    await user.click(within(dialog()).getByRole('radio', { name: 'On a date' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Because');
    await user.click(within(dialog()).getByRole('button', { name: 'Grant 10 credits' }));

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('tells staff the org sees the reason when the app shows it', async () => {
    await open(true);

    expect(within(dialog()).getByText('The org sees this reason in its activity.')).toBeVisible();
    expect(within(dialog()).queryByText(/does not see this reason/)).not.toBeInTheDocument();
  });

  it('tells staff the org does not see the reason when the app hides it', async () => {
    await open(false);

    expect(
      within(dialog()).getByText('The org does not see this reason: the app hides it.')
    ).toBeVisible();
    expect(within(dialog()).queryByText(/The org sees this reason/)).not.toBeInTheDocument();
  });

  it('shows a refusal beside the button, keeps what was typed and does not refresh', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('The app bills AI use after the period', 'CONFLICT', 409)
    );
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '100');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Goodwill');
    await user.click(within(dialog()).getByRole('button', { name: 'Grant 100 credits' }));

    const alert = await within(dialog()).findByRole('alert');
    expect(alert).toHaveTextContent(/The app bills AI use after the period/);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(within(dialog()).getByRole('textbox', { name: /Amount in credits/ })).toHaveValue('100');
  });

  it('forgets what was typed when it is cancelled', async () => {
    const user = await open();
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '100');

    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Grant credits' }));

    expect(within(dialog()).getByRole('textbox', { name: /Amount in credits/ })).toHaveValue('');
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('is worded for a balance held in money when the app has no unit', async () => {
    const user = userEvent.setup();
    render(
      <GrantCreditsDialog
        orgId={ORG}
        measure={{ unit: null, currency: 'gbp' }}
        orgSeesReason={true}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Grant GBP' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in GBP/ }), '20');

    expect(within(dialog()).getByRole('button', { name: 'Grant £20.00' })).toBeInTheDocument();
  });
});

describe('AdjustBalanceDialog', () => {
  async function open() {
    const user = userEvent.setup();
    render(<AdjustBalanceDialog orgId={ORG} measure={CREDITS} balanceMicros="50000000" />);
    await user.click(screen.getByRole('button', { name: 'Adjust' }));
    return user;
  }

  it('shows the current balance', async () => {
    await open();

    expect(within(dialog()).getByText('The balance is 50 credits.')).toBeInTheDocument();
  });

  it('adds with a positive amount, by default', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '20');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Billing error');
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/adjustments`, {
      body: { amountMicros: '20000000', reason: 'Billing error' },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('takes away with a negative amount', async () => {
    const user = await open();

    await user.click(within(dialog()).getByRole('radio', { name: 'Take away' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '20.5');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Duplicate grant');
    await user.click(within(dialog()).getByRole('button', { name: 'Take from the balance' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/adjustments`, {
      body: { amountMicros: '-20500000', reason: 'Duplicate grant' },
    });
  });

  it('refuses to take away more than the balance, without a request', async () => {
    const user = await open();

    await user.click(within(dialog()).getByRole('radio', { name: 'Take away' }));
    await user.type(
      within(dialog()).getByRole('textbox', { name: /Amount in credits/ }),
      '50.000001'
    );
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Too much');
    await user.click(within(dialog()).getByRole('button', { name: 'Take from the balance' }));

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'This is more than the balance of 50 credits.'
    );
  });

  it('lets staff take away exactly the balance', async () => {
    const user = await open();

    await user.click(within(dialog()).getByRole('radio', { name: 'Take away' }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '50');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Close out');
    await user.click(within(dialog()).getByRole('button', { name: 'Take from the balance' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/adjustments`, {
      body: { amountMicros: '-50000000', reason: 'Close out' },
    });
  });

  it('does not limit an addition by the balance', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '500');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Top up by hand');
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/adjustments`, {
      body: { amountMicros: '500000000', reason: 'Top up by hand' },
    });
  });

  it('blocks a missing reason and a zero amount', async () => {
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '0');
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));
    expect(apiClient.post).not.toHaveBeenCalled();

    await user.clear(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }));
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '5');
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('shows a refusal beside the button', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('Balance changed meanwhile', 'CONFLICT', 409)
    );
    const user = await open();

    await user.type(within(dialog()).getByRole('textbox', { name: /Amount in credits/ }), '5');
    await user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), 'Fix');
    await user.click(within(dialog()).getByRole('button', { name: 'Add to the balance' }));

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      /Balance changed meanwhile/
    );
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

describe('OfflinePurchaseDialog', () => {
  async function open() {
    const user = userEvent.setup();
    render(<OfflinePurchaseDialog orgId={ORG} measure={CREDITS} currency="gbp" />);
    await user.click(screen.getByRole('button', { name: 'Record an offline purchase' }));
    return user;
  }

  type Field = 'amount' | 'paid' | 'reference' | 'reason';
  async function fill(user: Awaited<ReturnType<typeof open>>, skip?: Field) {
    const d = within(dialog());
    if (skip !== 'amount')
      await user.type(d.getByRole('textbox', { name: /credits bought/ }), '250');
    if (skip !== 'paid')
      await user.type(d.getByRole('textbox', { name: /Amount paid, in GBP/ }), '40.00');
    if (skip !== 'reference')
      await user.type(d.getByRole('textbox', { name: /Your reference/ }), ' INV-77 ');
    if (skip !== 'reason')
      await user.type(d.getByRole('textbox', { name: /Reason/ }), 'Bank transfer');
  }

  it('posts micros, the money value in minor units, the currency, reference and reason', async () => {
    const user = await open();

    await fill(user);
    await user.click(within(dialog()).getByRole('button', { name: 'Record the purchase' }));

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/balance/offline-purchases`, {
      body: {
        amountMicros: '250000000',
        moneyValueMinor: '4000',
        currency: 'gbp',
        reference: 'INV-77',
        reason: 'Bank transfer',
        expiresAt: null,
      },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('sends an expiry as the end of the chosen day', async () => {
    const user = await open();

    await fill(user);
    await user.click(within(dialog()).getByRole('radio', { name: 'On a date' }));
    setInput(dialog().querySelector('input[type="date"]'), '2027-03-01');
    await user.click(within(dialog()).getByRole('button', { name: 'Record the purchase' }));

    expect(apiClient.post).toHaveBeenCalledWith(
      `${BASE}/balance/offline-purchases`,
      expect.objectContaining({
        body: expect.objectContaining({ expiresAt: '2027-03-01T23:59:59.999Z' }),
      })
    );
  });

  it.each<Field>(['amount', 'paid', 'reference', 'reason'])(
    'blocks a missing %s, sending nothing',
    async (skip) => {
      const user = await open();

      await fill(user, skip);
      await user.click(within(dialog()).getByRole('button', { name: 'Record the purchase' }));

      expect(apiClient.post).not.toHaveBeenCalled();
      expect(mockRefresh).not.toHaveBeenCalled();
    }
  );

  it('blocks a date choice with no date', async () => {
    const user = await open();

    await fill(user);
    await user.click(within(dialog()).getByRole('radio', { name: 'On a date' }));
    await user.click(within(dialog()).getByRole('button', { name: 'Record the purchase' }));

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('allows a purchase that was paid nothing for', async () => {
    const user = await open();

    await fill(user, 'paid');
    await user.type(within(dialog()).getByRole('textbox', { name: /Amount paid, in GBP/ }), '0');
    await user.click(within(dialog()).getByRole('button', { name: 'Record the purchase' }));

    expect(apiClient.post).toHaveBeenCalledWith(
      `${BASE}/balance/offline-purchases`,
      expect.objectContaining({ body: expect.objectContaining({ moneyValueMinor: '0' }) })
    );
  });

  it('shows a refusal beside the button', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('This organisation is billed in "eur"', 'VALIDATION_ERROR', 400)
    );
    const user = await open();

    await fill(user);
    await user.click(within(dialog()).getByRole('button', { name: 'Record the purchase' }));

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(/billed in "eur"/);
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});

describe('PricingTermDialog', () => {
  const VERSIONS = [
    { id: 'ver-2', number: 2 },
    { id: 'ver-1', number: 1 },
  ];
  const TIERS = [
    { key: 'standard', label: 'Standard' },
    { key: 'gold', label: 'Gold' },
  ];

  async function open(kind: Parameters<typeof PricingTermDialog>[0]['kind'], trigger = 'Change') {
    const user = userEvent.setup();
    render(
      <PricingTermDialog
        orgId={ORG}
        kind={kind}
        versions={VERSIONS}
        tiers={TIERS}
        trigger={trigger}
      />
    );
    await user.click(screen.getByRole('button', { name: trigger }));
    return user;
  }

  const reason = (text: string, user: ReturnType<typeof userEvent.setup>) =>
    user.type(within(dialog()).getByRole('textbox', { name: /Reason/ }), text);
  const save = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(within(dialog()).getByRole('button', { name: 'Save the term' }));

  it('lists the versions and "Follow the current version" for a pin', async () => {
    await open('version_pin', 'Pin to a version');

    const select = within(dialog()).getByRole('combobox', { name: /Price list version/ });
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent)
    ).toEqual(['Follow the current version', 'Version 2', 'Version 1']);
    expect(select).toHaveValue('');
  });

  it('pins to the chosen version', async () => {
    const user = await open('version_pin');

    await user.selectOptions(within(dialog()).getByRole('combobox'), 'ver-1');
    await reason('Contract says v1', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: { kind: 'version_pin', versionId: 'ver-1', reason: 'Contract says v1' },
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('sends null versionId to go back to following the current version', async () => {
    const user = await open('version_pin');

    await reason('Back to current', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: { kind: 'version_pin', versionId: null, reason: 'Back to current' },
    });
  });

  it('sets a tier by key', async () => {
    const user = await open('tier');

    await user.selectOptions(within(dialog()).getByRole('combobox'), 'gold');
    await reason('Negotiated', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: { kind: 'tier', tierKey: 'gold', reason: 'Negotiated' },
    });
  });

  it('sends null tierKey for the default tier', async () => {
    const user = await open('tier');

    await reason('Reset', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: { kind: 'tier', tierKey: null, reason: 'Reset' },
    });
  });

  it.each([
    ['markup_override', '20', 2000],
    ['markup_override', '12.5', 1250],
    ['markup_override', '0', 0],
    ['own_key_fee', '5.25', 525],
  ] as const)('%s: "%s" percent is %i basis points', async (kind, typed, bps) => {
    const user = await open(kind);

    await user.type(within(dialog()).getByRole('textbox', { name: /^(Markup|Fee)/ }), typed);
    await reason('Agreed', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: { kind, bps, reason: 'Agreed' },
    });
  });

  it('sends null bps when the percentage is left empty, going back to the default', async () => {
    const user = await open('markup_override');

    await reason('Remove override', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: { kind: 'markup_override', bps: null, reason: 'Remove override' },
    });
  });

  it.each(['abc', '-5', '12.345', '1,5'])('blocks the percentage %j', async (typed) => {
    const user = await open('markup_override');

    await user.type(within(dialog()).getByRole('textbox', { name: /^Markup/ }), typed);
    await reason('Agreed', user);
    await save(user);

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('blocks a missing reason', async () => {
    const user = await open('tier');

    await user.selectOptions(within(dialog()).getByRole('combobox'), 'gold');
    await save(user);

    expect(apiClient.post).not.toHaveBeenCalled();
    expect(await within(dialog()).findByRole('alert')).toBeInTheDocument();
  });

  it('takes effect later at a future date and time, sent as an instant', async () => {
    const user = await open('tier');
    const typed = localInput(2);

    await user.selectOptions(within(dialog()).getByRole('combobox'), 'gold');
    await user.click(within(dialog()).getByRole('radio', { name: 'Later' }));
    setInput(dialog().querySelector('input[type="datetime-local"]'), typed);
    await reason('From next week', user);
    await save(user);

    expect(apiClient.post).toHaveBeenCalledWith(`${BASE}/pricing-terms`, {
      body: {
        kind: 'tier',
        tierKey: 'gold',
        reason: 'From next week',
        effectiveFrom: new Date(typed).toISOString(),
      },
    });
  });

  it('sends no effectiveFrom for "Now"', async () => {
    const user = await open('tier');

    await reason('Now', user);
    await save(user);

    const [, init] = vi.mocked(apiClient.post).mock.calls[0];
    expect(init?.body).not.toHaveProperty('effectiveFrom');
  });

  it('blocks "Later" with a time in the past', async () => {
    const user = await open('tier');

    await user.click(within(dialog()).getByRole('radio', { name: 'Later' }));
    setInput(dialog().querySelector('input[type="datetime-local"]'), localInput(-2));
    await reason('Backdated', user);
    await save(user);

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('blocks "Later" with no time chosen', async () => {
    const user = await open('tier');

    await user.click(within(dialog()).getByRole('radio', { name: 'Later' }));
    await reason('No time', user);
    await save(user);

    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('titles each kind of term and says a term is never edited', async () => {
    await open('own_key_fee', 'Set a rate');

    expect(
      within(dialog()).getByRole('heading', { name: "Set the fee on the org's own AI keys" })
    ).toBeInTheDocument();
    expect(
      within(dialog()).getByText('A term is never edited: this adds a new dated row.')
    ).toBeInTheDocument();
  });

  it('shows a refusal beside the button and keeps the dialog open', async () => {
    vi.mocked(apiClient.post).mockRejectedValue(
      new APIClientError('That version is not published', 'VALIDATION_ERROR', 400)
    );
    const user = await open('version_pin');

    await user.selectOptions(within(dialog()).getByRole('combobox'), 'ver-2');
    await reason('Pin', user);
    await save(user);

    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(/not published/);
    expect(dialog()).toBeInTheDocument();
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});
