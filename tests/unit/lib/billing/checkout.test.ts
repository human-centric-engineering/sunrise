/**
 * Unit Tests: checkout and the portal (§139 t-1094)
 *
 * The real `startCheckout()` and `openBillingPortal()` over an in-memory
 * subscription record and a fake provider. Pins the "one subscription per
 * org" rule (any live one of the customer is refused, stored or not; an
 * incomplete, paused or unpaid one does not stop it and is left for the
 * webhook to cancel; another provider's live one is refused), that the customer is created once and stored,
 * the refusals, and where the provider sends the owner back to. And tax
 * (t-1210): no instruction under `none`, the subscription's under `provider`
 * to an adapter that calculates, none to one whose tax is its own, and a 409
 * `tax_unsupported` before anything is created for one that cannot.
 *
 * @see lib/billing/checkout.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi', BETTER_AUTH_URL: 'https://app.test/' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const plans = vi.hoisted(() => ({
  free: { key: 'free', label: 'Free', priceLookupKey: null },
  pro: { key: 'pro', label: 'Pro', priceLookupKey: 'pro_monthly' },
}));
const tax = vi.hoisted((): { mode: string } => ({ mode: 'none' }));
vi.mock('@/lib/billing/plans', () => ({
  planOf: (key: string) => (plans as Record<string, unknown>)[key],
  billingTaxMode: () => tax.mode,
}));

interface Row {
  provider: string | null;
  customerRef: string | null;
  subscriptionRef: string | null;
  status?: string;
  providerLive?: boolean;
}
const db = vi.hoisted(() => ({ orgs: new Set<string>(), records: new Map<string, Row>() }));
const mockPrisma = vi.hoisted(() => {
  const client = {
    org: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        db.orgs.has(where.id) ? { name: 'Acme' } : null
      ),
    },
    orgBillingSubscription: {
      findUnique: vi.fn(async ({ where }: { where: { orgId: string } }) => {
        const row = db.records.get(where.orgId);
        return row ? { ...row } : null;
      }),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { orgId: string };
          create: Partial<Row>;
          update: Partial<Row>;
        }) => {
          const existing = db.records.get(where.orgId);
          const row = existing
            ? { ...existing, ...update }
            : { provider: null, customerRef: null, subscriptionRef: null, ...create };
          db.records.set(where.orgId, row);
          return row;
        }
      ),
    },
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (_s: TemplateStringsArray, orgId: string) =>
      db.orgs.has(orgId) ? [{ id: orgId }] : []
    ),
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client)),
  };
  return client;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

import {
  BillingCustomerMissingError,
  BillingPriceMissingError,
  type ProviderSubscription,
} from '@/lib/billing/provider';

const fake = vi.hoisted((): { provider: unknown } => ({ provider: null }));
vi.mock('@/lib/billing/config', () => ({ billingProvider: async () => fake.provider }));

import { BillingCheckoutError, openBillingPortal, startCheckout } from '@/lib/billing/checkout';

const ORG = 'org_a';

function sub(overrides: Partial<ProviderSubscription>): ProviderSubscription {
  return {
    ref: 'sub_1',
    customerRef: 'cus_a',
    status: 'active',
    providerStatus: 'active',
    priceLookupKeys: ['pro_monthly'],
    periodStart: new Date(),
    periodEnd: new Date(),
    cancelAtPeriodEnd: false,
    endedAt: null,
    live: true,
    orgId: ORG,
    ...overrides,
  };
}

const provider = {
  key: 'stripe',
  capabilities: undefined as { tax?: 'calculates' | 'own' } | undefined,
  createCheckout: vi.fn(),
  openPortal: vi.fn(),
  listLiveSubscriptions: vi.fn(),
  expireOpenCheckouts: vi.fn(),
  cancelSubscription: vi.fn(),
};

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BillingCheckoutError);
  return (error as BillingCheckoutError).code;
}

beforeEach(() => {
  vi.clearAllMocks();
  db.orgs = new Set([ORG]);
  db.records = new Map();
  fake.provider = provider;
  tax.mode = 'none';
  provider.capabilities = { tax: 'calculates' };
  provider.createCheckout.mockImplementation(async (input: { customerRef: string | null }) => ({
    url: 'https://checkout.test/s',
    customerRef: input.customerRef ?? 'cus_created',
  }));
  provider.openPortal.mockResolvedValue({ url: 'https://portal.test/p' });
  provider.listLiveSubscriptions.mockResolvedValue([]);
  provider.expireOpenCheckouts.mockResolvedValue(undefined);
});

describe('startCheckout', () => {
  it('creates the customer on first use, stores it, and sends the owner back to the billing page', async () => {
    const result = await startCheckout(ORG, 'pro');

    expect(result).toEqual({ url: 'https://checkout.test/s' });
    expect(provider.createCheckout).toHaveBeenCalledWith({
      orgId: ORG,
      orgName: 'Acme',
      customerRef: null,
      priceLookupKey: 'pro_monthly',
      successUrl: 'https://app.test/admin/billing?checkout=success',
      cancelUrl: 'https://app.test/admin/billing?checkout=cancelled',
    });
    expect(db.records.get(ORG)).toMatchObject({ provider: 'stripe', customerRef: 'cus_created' });
    // Under the org's billing lock.
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
  });

  it('reuses the stored customer and writes nothing new', async () => {
    db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_a', subscriptionRef: null });

    await startCheckout(ORG, 'pro');

    expect(provider.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ customerRef: 'cus_a' })
    );
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();
  });

  it.each(['active', 'past_due'] as const)(
    'refuses while the customer has a %s subscription, creating nothing',
    async (status) => {
      db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_a', subscriptionRef: 'sub_1' });
      provider.listLiveSubscriptions.mockResolvedValue([sub({ status })]);

      expect(await refusal(startCheckout(ORG, 'pro'))).toBe('ALREADY_SUBSCRIBED');
      expect(provider.listLiveSubscriptions).toHaveBeenCalledWith('cus_a');
      expect(provider.createCheckout).not.toHaveBeenCalled();
      expect(provider.cancelSubscription).not.toHaveBeenCalled();
    }
  );

  it('refuses over a live subscription whose webhook has not been stored yet', async () => {
    // The first checkout was paid; its webhook has not landed, so the record
    // holds the customer and no subscription.
    db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_a', subscriptionRef: null });
    provider.listLiveSubscriptions.mockResolvedValue([sub({ ref: 'sub_unstored' })]);

    expect(await refusal(startCheckout(ORG, 'pro'))).toBe('ALREADY_SUBSCRIBED');
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it.each([
    ['an incomplete first payment', sub({ status: 'incomplete', providerStatus: 'incomplete' })],
    ['a paused trial', sub({ status: 'ended', providerStatus: 'paused', live: true })],
    ['an unpaid subscription', sub({ status: 'ended', providerStatus: 'unpaid', live: true })],
  ])('goes ahead over %s and leaves it for the webhook to cancel', async (_name, current) => {
    // Cancelled here, an owner who then abandoned the checkout page would
    // have lost it for nothing (review round 2).
    db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_a', subscriptionRef: 'sub_1' });
    provider.listLiveSubscriptions.mockResolvedValue([current]);

    expect(await startCheckout(ORG, 'pro')).toEqual({ url: 'https://checkout.test/s' });
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
  });

  it('refuses while a subscription at another provider has not ended', async () => {
    db.records.set(ORG, {
      provider: 'paddle',
      customerRef: 'ctm_1',
      subscriptionRef: 'sub_p',
      status: 'ACTIVE',
      providerLive: true,
    });
    expect(await refusal(startCheckout(ORG, 'pro'))).toBe('ALREADY_SUBSCRIBED');
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('over an ended subscription at another provider, clears its reference with the new customer', async () => {
    db.records.set(ORG, {
      provider: 'paddle',
      customerRef: 'ctm_1',
      subscriptionRef: 'sub_p',
      status: 'ENDED',
      providerLive: false,
    });

    await startCheckout(ORG, 'pro');

    expect(provider.createCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ customerRef: null })
    );
    expect(db.records.get(ORG)).toMatchObject({
      provider: 'stripe',
      customerRef: 'cus_created',
      subscriptionRef: null,
      providerLive: false,
    });
  });

  it('stores the new customer the adapter made when Stripe no longer had the old one, clearing the old subscription', async () => {
    // Left in place, the old reference would make the webhook refuse the
    // org's own new subscription (review round 3).
    db.records.set(ORG, {
      provider: 'stripe',
      customerRef: 'cus_deleted',
      subscriptionRef: 'sub_old',
      status: 'ENDED',
      providerLive: true,
    });
    provider.createCheckout.mockResolvedValue({
      url: 'https://checkout.test/s',
      customerRef: 'cus_fresh',
    });

    await startCheckout(ORG, 'pro');

    expect(db.records.get(ORG)).toMatchObject({
      customerRef: 'cus_fresh',
      subscriptionRef: null,
      providerLive: false,
    });
  });

  it('closes the open checkout pages before it lists the live subscriptions', async () => {
    // The other way round, a page paid in between is neither listed nor closed.
    db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_a', subscriptionRef: null });

    await startCheckout(ORG, 'pro');

    // Subscription pages only: a pack checkout in another tab stays (t-1217).
    expect(provider.expireOpenCheckouts).toHaveBeenCalledWith('cus_a', { only: 'subscription' });
    expect(provider.expireOpenCheckouts.mock.invocationCallOrder[0]).toBeLessThan(
      provider.listLiveSubscriptions.mock.invocationCallOrder[0] ?? 0
    );
  });

  it('asks the provider nothing about subscriptions before the org has a customer', async () => {
    await startCheckout(ORG, 'pro');
    expect(provider.listLiveSubscriptions).not.toHaveBeenCalled();
    expect(provider.expireOpenCheckouts).not.toHaveBeenCalled();
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
  });

  it('refuses when billing is off, an unknown plan, and a plan with no price', async () => {
    fake.provider = null;
    expect(await refusal(startCheckout(ORG, 'pro'))).toBe('BILLING_OFF');
    fake.provider = provider;
    expect(await refusal(startCheckout(ORG, 'gold'))).toBe('UNKNOWN_PLAN');
    expect(await refusal(startCheckout(ORG, 'free'))).toBe('NOT_PURCHASABLE');
    expect(provider.createCheckout).not.toHaveBeenCalled();
  });

  it('says the price is not set up when the provider has none with the lookup key', async () => {
    provider.createCheckout.mockRejectedValue(new BillingPriceMissingError('pro_monthly'));
    expect(await refusal(startCheckout(ORG, 'pro'))).toBe('PRICE_MISSING');
  });

  it('refuses an org that does not exist', async () => {
    expect(await refusal(startCheckout('org_none', 'pro'))).toBe('ORG_NOT_FOUND');
  });
});

describe('startCheckout and tax (t-1210)', () => {
  it('passes no instruction under none, even to an adapter that calculates', async () => {
    await startCheckout(ORG, 'pro');
    expect(provider.createCheckout.mock.calls[0]?.[0]).not.toHaveProperty('tax');
  });

  it('passes the subscription’s instruction under provider to an adapter that calculates', async () => {
    tax.mode = 'provider';
    await startCheckout(ORG, 'pro');
    expect(provider.createCheckout).toHaveBeenCalledWith({
      orgId: ORG,
      orgName: 'Acme',
      customerRef: null,
      priceLookupKey: 'pro_monthly',
      successUrl: 'https://app.test/admin/billing?checkout=success',
      cancelUrl: 'https://app.test/admin/billing?checkout=cancelled',
      tax: { calculate: true, collectTaxId: true, collectBillingAddress: true },
    });
  });

  it('passes nothing under provider to a merchant of record, and the checkout starts', async () => {
    tax.mode = 'provider';
    provider.capabilities = { tax: 'own' };
    expect(await startCheckout(ORG, 'pro')).toEqual({ url: 'https://checkout.test/s' });
    expect(provider.createCheckout.mock.calls[0]?.[0]).not.toHaveProperty('tax');
  });

  it('under provider, an adapter that cannot calculate tax starts no checkout and touches nothing', async () => {
    tax.mode = 'provider';
    for (const capabilities of [undefined, {}]) {
      provider.capabilities = capabilities;
      const error = await startCheckout(ORG, 'pro').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BillingCheckoutError);
      expect(error).toMatchObject({ code: 'TAX_UNSUPPORTED' });
      expect((error as Error).message).toMatch(/cannot calculate tax/);
      expect((error as Error).message).toContain('"stripe"');
    }
    expect(provider.createCheckout).not.toHaveBeenCalled();
    expect(provider.expireOpenCheckouts).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(db.records.size).toBe(0);
  });

  it('under none, an adapter that cannot calculate tax checks out as before', async () => {
    provider.capabilities = undefined;
    expect(await startCheckout(ORG, 'pro')).toEqual({ url: 'https://checkout.test/s' });
  });
});

describe('openBillingPortal', () => {
  it('opens the stored customer’s portal and returns to the billing page', async () => {
    db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_a', subscriptionRef: 'sub_1' });

    expect(await openBillingPortal(ORG)).toEqual({ url: 'https://portal.test/p' });
    expect(provider.openPortal).toHaveBeenCalledWith({
      customerRef: 'cus_a',
      returnUrl: 'https://app.test/admin/billing',
    });
  });

  it('refuses an org that has never been through checkout, or one at another provider', async () => {
    expect(await refusal(openBillingPortal(ORG))).toBe('NO_CUSTOMER');
    db.records.set(ORG, { provider: 'paddle', customerRef: 'ctm_1', subscriptionRef: null });
    expect(await refusal(openBillingPortal(ORG))).toBe('NO_CUSTOMER');
  });

  it('refuses when billing is off', async () => {
    fake.provider = null;
    expect(await refusal(openBillingPortal(ORG))).toBe('BILLING_OFF');
  });

  it('says the org has no billing account when the provider no longer has its customer', async () => {
    db.records.set(ORG, { provider: 'stripe', customerRef: 'cus_deleted', subscriptionRef: null });
    provider.openPortal.mockRejectedValue(new BillingCustomerMissingError('cus_deleted'));
    expect(await refusal(openBillingPortal(ORG))).toBe('NO_CUSTOMER');

    provider.openPortal.mockRejectedValue(new Error('network'));
    await expect(openBillingPortal(ORG)).rejects.toThrow('network');
  });
});
