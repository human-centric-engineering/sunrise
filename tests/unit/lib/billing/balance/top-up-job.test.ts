/**
 * Unit Tests: the `balanceTopUps` job (§144 t-1218)
 *
 * The real job, `monthTopUpsMinor`, `wouldPassMaximum`, `utcMonthOf` and
 * `moneyIn` over mocked collaborators: the provider adapter, the Prisma
 * delegates, the billing lock, `reconcilePayment`, the price list, the audit
 * log and the email sender. Pins the order of refusals, the one-in-flight
 * rule, the monthly maximum with and without tax, the exact rows written and
 * the provider call made, and what each of the provider's five answers (and a
 * throw) records.
 *
 * @see lib/billing/balance/top-up-job.ts
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const fake = vi.hoisted(
  (): {
    provider: unknown;
    charging: unknown;
    exempt: boolean;
    orgId: string | null;
    taxMode: string;
    taxInstruction: unknown;
  } => ({
    provider: null,
    charging: null,
    exempt: false,
    orgId: 'org_a',
    taxMode: 'none',
    taxInstruction: undefined,
  })
);

const mockReadSpendable = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/gate', () => ({
  prepaidCharging: () => fake.charging,
  isExemptOrg: () => fake.exempt,
  readSpendableBalance: mockReadSpendable,
}));
const mockNotifyMoved = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger', () => ({
  notifyBalanceMoved: mockNotifyMoved,
  lockAccount: vi.fn(),
}));
vi.mock('@/lib/billing/balance/debit', () => ({ MAX_BALANCE_MICROS: 10n ** 18n }));
const mockPackTax = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/packs', () => ({
  packTaxInstruction: mockPackTax,
  orgCurrency: vi.fn(),
}));
const mockReconcile = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/payments', () => ({ reconcilePayment: mockReconcile }));
vi.mock('@/lib/billing/config', () => ({
  billingProvider: async () => fake.provider,
  billingProviderChargesWithoutCustomer: () => true,
}));
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: () => fake.charging,
  billingTaxMode: () => fake.taxMode,
}));
const mockResolvePricing = vi.hoisted(() => vi.fn());
const mockPublishedVersion = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({
  resolveOrgPricing: mockResolvePricing,
  publishedPriceBookVersion: mockPublishedVersion,
  priceBookVersionAt: vi.fn(),
}));
const mockLock = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/subscriptions', () => ({ lockOrgBilling: mockLock }));
vi.mock('@/lib/tenancy/context', () => ({
  orgIdForCall: () => fake.orgId,
  runAsOrg: <T>(_orgId: string, fn: () => Promise<T>) => fn(),
}));
const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/email/send', () => ({ sendEmail: mockSendEmail }));
const mockEmailLocale = vi.hoisted(() => vi.fn());
vi.mock('@/lib/email/locale', () => ({ emailLocaleForUser: mockEmailLocale }));
vi.mock('@/lib/email/translate', () => ({
  emailTranslator: () => (key: string, values: Record<string, unknown>) =>
    `${key}:${JSON.stringify(values)}`,
}));
vi.mock('@/lib/env', () => ({ env: { BETTER_AUTH_URL: 'https://app.test/' } }));
vi.mock('@/emails/top-up-needs-you', () => ({
  default: (props: Record<string, unknown>) => ({ template: 'needs-you', props }),
}));
vi.mock('@/emails/top-up-stopped', () => ({
  default: (props: Record<string, unknown>) => ({ template: 'stopped', props }),
}));
const mockAudit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: mockAudit }));

const mockPrisma = vi.hoisted(() => {
  const client = {
    org: { findUnique: vi.fn() },
    orgMembership: { findMany: vi.fn() },
    orgBillingAccount: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    orgBillingSubscription: { findUnique: vi.fn() },
    topUpConsent: { findFirst: vi.fn() },
    billingPayment: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(),
  };
  return client;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

import { balanceTopUps, moneyIn } from '@/lib/billing/balance/top-up-job';
import { billingBuyerSlot, ownerMayBuy, type WhoMayBuy } from '@/lib/billing/buyers';
import { BillingPriceMissingError } from '@/lib/billing/provider';
import { BillingTaxUnsupportedError } from '@/lib/billing/tax';

const ORG = 'org_a';
const NOW = new Date('2026-12-15T12:00:00.000Z');
const MONTH_START = new Date('2026-12-01T00:00:00.000Z');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const chargeForPack = vi.fn();
const fetchPayment = vi.fn();
const provider = {
  key: 'stripe',
  capabilities: { chargeWithoutCustomer: true, tax: 'calculates' },
  chargeForPack,
  fetchPayment,
};

const GBP_PRICE = { priceMinor: 1000n, taxInclusive: false, taxAt: 'purchase' };
const PACK = {
  key: 'starter',
  label: 'Starter',
  priceLookupKey: 'starter_pack',
  prices: { gbp: GBP_PRICE },
};
const VERSION = { id: 'ver_1', content: { packs: [PACK] } };

interface PaymentRow {
  id: string;
  status: 'PENDING' | 'NEEDS_CUSTOMER';
  paymentRef: string | null;
  packKey: string;
  priceBookVersionId: string;
  currency: string;
  expectedMinor: bigint;
  createdAt: Date;
}

function payment(over: Partial<PaymentRow> = {}): PaymentRow {
  return {
    id: 'pay_1',
    status: 'PENDING',
    paymentRef: null,
    packKey: 'starter',
    priceBookVersionId: 'ver_1',
    currency: 'gbp',
    expectedMinor: 1000n,
    createdAt: new Date(NOW.getTime() - MIN),
    ...over,
  };
}

/** What the mocked database holds; each test changes only what it is about. */
const st = {
  account: {} as Record<string, unknown>,
  txAccount: {} as Record<string, unknown>,
  inFlight: null as PaymentRow | null,
  openInLock: null as { id: string } | null,
  consent: null as {
    id: string;
    currency: string;
    priceMinor: bigint;
    packKey?: string;
    priceBookVersionId?: string;
    maximumIncludesTax?: boolean;
  } | null,
  monthRows: [] as unknown[],
  lastPaid: null as { amountMinor: bigint; taxMinor: bigint | null } | null,
  subscription: null as Record<string, unknown> | null,
};

function reset(): void {
  st.account = {
    topUpEnabled: true,
    topUpPausedAt: null,
    topUpPriceRoseAt: null,
    topUpDueAt: new Date('2026-12-15T11:00:00.000Z'),
    topUpThresholdMicros: 5_000_000n,
    topUpMaximumNotifiedAt: null,
  };
  st.txAccount = {
    currency: 'gbp',
    topUpEnabled: true,
    topUpPausedAt: null,
    topUpPriceRoseAt: null,
    topUpPackKey: 'starter',
    topUpMonthlyMaximumMinor: 5000n,
    topUpThresholdMicros: 5_000_000n,
    topUpMaximumNotifiedAt: null,
  };
  st.inFlight = null;
  st.openInLock = null;
  st.consent = {
    id: 'consent_1',
    currency: 'gbp',
    priceMinor: 1000n,
    packKey: 'starter',
    priceBookVersionId: 'ver_1',
    maximumIncludesTax: false,
  };
  st.monthRows = [];
  st.lastPaid = null;
  st.subscription = { provider: 'stripe', customerRef: 'cus_1', subscriptionRef: 'sub_1' };
}

const created = payment({ id: 'pay_new' });

beforeEach(() => {
  vi.clearAllMocks();
  reset();
  fake.provider = provider;
  fake.charging = {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    topUpMaximumIncludesTax: true,
  };
  fake.exempt = false;
  fake.orgId = ORG;
  fake.taxMode = 'none';
  mockPackTax.mockReturnValue(undefined);
  mockReadSpendable.mockResolvedValue(1_000_000n);
  mockLock.mockResolvedValue(true);
  mockResolvePricing.mockResolvedValue({ version: VERSION });
  mockPublishedVersion.mockResolvedValue(VERSION);
  mockEmailLocale.mockResolvedValue({ locale: 'en-GB', timeZone: 'UTC' });
  mockSendEmail.mockResolvedValue(undefined);
  mockReconcile.mockResolvedValue({ movedMicros: 0n });
  chargeForPack.mockResolvedValue({ status: 'pending', paymentRef: 'pi_1' });
  fetchPayment.mockResolvedValue({ ref: 'pi_1' });

  mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn(mockPrisma)
  );
  mockPrisma.orgBillingAccount.findUnique.mockImplementation(
    async (args: { select: Record<string, boolean> }) =>
      args.select.topUpDueAt ? st.account : st.txAccount
  );
  mockPrisma.orgBillingAccount.update.mockResolvedValue({});
  mockPrisma.orgBillingAccount.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.orgBillingSubscription.findUnique.mockImplementation(async () => st.subscription);
  mockPrisma.topUpConsent.findFirst.mockImplementation(async () => st.consent);
  mockPrisma.billingPayment.findFirst.mockImplementation(
    async (args: { select: Record<string, boolean>; where: { topUp?: boolean } }) => {
      if (args.where.topUp === true) {
        return args.select.createdAt ? st.inFlight : st.openInLock;
      }
      return st.lastPaid; // lastPaidTaxRate
    }
  );
  mockPrisma.billingPayment.findMany.mockImplementation(async () => st.monthRows);
  mockPrisma.billingPayment.create.mockResolvedValue(created);
  mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.billingPayment.findUnique.mockResolvedValue({ status: 'PENDING' });
  mockPrisma.org.findUnique.mockResolvedValue({ name: 'Acme' });
  mockPrisma.orgMembership.findMany.mockResolvedValue([
    { user: { id: 'u1', email: 'one@acme.test' } },
    { user: { id: 'u2', email: 'two@acme.test' } },
  ]);
});

function sentTo(): string[] {
  return mockSendEmail.mock.calls.map((c) => (c[0] as { to: string }).to);
}

describe('balanceTopUps: at rest and not opted in', () => {
  it('reads nothing with no prepaid way', async () => {
    fake.charging = null;
    const result = await balanceTopUps(NOW);
    expect(result).toEqual({ charged: 0, askedAgain: 0, fetched: 0, failed: 0, atMaximum: 0 });
    expect(mockPrisma.orgBillingAccount.findUnique).not.toHaveBeenCalled();
  });

  it('reads nothing for an exempt org', async () => {
    fake.exempt = true;
    await balanceTopUps(NOW);
    expect(mockPrisma.orgBillingAccount.findUnique).not.toHaveBeenCalled();
  });

  it('reads nothing outside an org', async () => {
    fake.orgId = null;
    await balanceTopUps(NOW);
    expect(mockPrisma.orgBillingAccount.findUnique).not.toHaveBeenCalled();
  });

  it('charges nothing for an org with no account', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.findFirst).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('does nothing when billing has no provider that can charge without the customer', async () => {
    fake.provider = { key: 'stripe', capabilities: { chargeWithoutCustomer: false } };
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.findFirst).not.toHaveBeenCalled();
    fake.provider = null;
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.findFirst).not.toHaveBeenCalled();
  });

  it('never charges an account with top-up off, even far below the threshold', async () => {
    st.account.topUpEnabled = false;
    mockReadSpendable.mockResolvedValue(0n);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('never charges a paused account', async () => {
    st.account.topUpPausedAt = new Date('2026-12-10T00:00:00.000Z');
    mockReadSpendable.mockResolvedValue(0n);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('never charges an account with no threshold', async () => {
    st.account.topUpThresholdMicros = null;
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('never charges an enabled account with no open consent', async () => {
    st.consent = null;
    const result = await balanceTopUps(NOW);
    expect(mockPrisma.topUpConsent.findFirst).toHaveBeenCalledWith({
      where: { orgId: ORG, endedAt: null },
      select: {
        id: true,
        currency: true,
        priceMinor: true,
        packKey: true,
        priceBookVersionId: true,
        maximumIncludesTax: true,
      },
    });
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(result.charged).toBe(0);
  });

  it('never charges, and logs, when no price list is published at all', async () => {
    mockResolvePricing.mockResolvedValue(null);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('never charges when the billing lock cannot be taken', async () => {
    mockLock.mockResolvedValue(false);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });
});

describe('balanceTopUps: the trigger read', () => {
  it('does nothing when not marked and the spendable balance is at the threshold', async () => {
    st.account.topUpDueAt = null;
    mockReadSpendable.mockResolvedValue(5_000_000n);
    await balanceTopUps(NOW);
    expect(mockReadSpendable).toHaveBeenCalledWith(ORG, NOW);
    expect(mockLock).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('charges an unmarked account whose counter is above the threshold but whose lot has expired unlapsed (t-1243)', async () => {
    // 500 credits on the counter, all in a lot past its date that no writer
    // has lapsed: no debit marked the account, yet nothing is spendable.
    st.account.topUpDueAt = null;
    mockReadSpendable.mockResolvedValue(0n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
  });

  it('clears the mark and charges nothing when the spendable balance is back at the threshold', async () => {
    mockReadSpendable.mockResolvedValue(5_000_000n);
    await balanceTopUps(NOW);
    expect(mockReadSpendable).toHaveBeenCalledWith(ORG, NOW);
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpDueAt: { not: null } },
      data: { topUpDueAt: null },
    });
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('charges an unmarked account whose balance is below the threshold', async () => {
    st.account.topUpDueAt = null;
    mockReadSpendable.mockResolvedValue(4_999_999n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
  });
});

describe('balanceTopUps: never two in flight', () => {
  it.each(['PENDING', 'NEEDS_CUSTOMER'] as const)(
    'creates no second payment while one is %s',
    async (status) => {
      st.inFlight = payment({ status, paymentRef: 'pi_x' });
      const result = await balanceTopUps(NOW);
      expect(mockPrisma.billingPayment.findFirst).toHaveBeenCalledWith({
        where: { orgId: ORG, topUp: true, status: { in: ['PENDING', 'NEEDS_CUSTOMER'] } },
        select: expect.objectContaining({ id: true, createdAt: true }),
      });
      expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
      expect(result.charged).toBe(0);
    }
  );

  it('creates none when the re-check under the lock finds one', async () => {
    st.openInLock = { id: 'pay_other' };
    const result = await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(result.charged).toBe(0);
  });

  it('treats a unique-index conflict from the create as another tick winning: no charge, no throw', async () => {
    mockPrisma.billingPayment.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.0.0',
      })
    );
    const result = await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(result.charged).toBe(0);
  });

  it('rethrows any other database error from the create', async () => {
    mockPrisma.billingPayment.create.mockRejectedValue(new Error('connection lost'));
    await expect(balanceTopUps(NOW)).rejects.toThrow('connection lost');
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('asks the provider exactly once when two ticks race and the second loses the insert', async () => {
    mockPrisma.billingPayment.create.mockResolvedValueOnce(created).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.0.0',
      })
    );
    const [a, b] = await Promise.all([balanceTopUps(NOW), balanceTopUps(NOW)]);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(a.charged + b.charged).toBe(1);
  });
});

describe('balanceTopUps: the monthly maximum', () => {
  const PAID_WITH_TAX = {
    expectedMinor: 1000n,
    taxInclusive: false,
    amountMinor: 1000n,
    taxMinor: 200n,
  };

  beforeEach(() => {
    st.txAccount.topUpMonthlyMaximumMinor = 2000n;
    st.monthRows = [PAID_WITH_TAX];
    st.lastPaid = { amountMinor: 1000n, taxMinor: 200n };
  });

  it('stops a top-up that would pass the maximum once tax counts, and tells the owners once', async () => {
    const result = await balanceTopUps(NOW);
    expect(result.atMaximum).toBe(1);
    expect(result.charged).toBe(0);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { topUpDueAt: null, topUpMaximumNotifiedAt: MONTH_START },
    });
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
    const first = mockSendEmail.mock.calls[0][0] as {
      react: { template: string; props: Record<string, unknown> };
      idempotencyKey: string;
    };
    expect(first.react.template).toBe('stopped');
    expect(first.react.props).toMatchObject({
      reason: 'monthly_maximum',
      packLabel: 'Starter',
      maximum: '£20.00',
      billingUrl: 'https://app.test/admin/billing',
    });
    expect(first.idempotencyKey).toBe(
      `top-up-stopped:${ORG}:monthly_maximum:month:${MONTH_START.toISOString()}:u1`
    );
  });

  it('charges the same top-up when the maximum leaves tax out', async () => {
    fake.charging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      topUpMaximumIncludesTax: false,
    };
    const result = await balanceTopUps(NOW);
    expect(result.atMaximum).toBe(0);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledTimes(1);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('still counts tax when the owner agreed to a maximum including it and the app later left tax out (t-1243)', async () => {
    fake.charging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      topUpMaximumIncludesTax: false,
    };
    st.consent = { ...st.consent!, maximumIncludesTax: true };
    const result = await balanceTopUps(NOW);
    // £10 + £2 tax paid, a £10 pack with ~£2 tax next: past the £20 agreed.
    expect(result.atMaximum).toBe(1);
    expect(result.charged).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('stops at the maximum without tax when the sum alone passes it', async () => {
    fake.charging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      topUpMaximumIncludesTax: false,
    };
    st.txAccount.topUpMonthlyMaximumMinor = 1999n;
    const result = await balanceTopUps(NOW);
    expect(result.atMaximum).toBe(1);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('does not email again when the owners were told this month', async () => {
    st.txAccount.topUpMaximumNotifiedAt = new Date('2026-12-03T00:00:00.000Z');
    const result = await balanceTopUps(NOW);
    expect(result.atMaximum).toBe(1);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { topUpDueAt: null },
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('emails again when the last notice was in an earlier month', async () => {
    st.txAccount.topUpMaximumNotifiedAt = new Date('2026-11-30T23:59:59.000Z');
    await balanceTopUps(NOW);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { topUpDueAt: null, topUpMaximumNotifiedAt: MONTH_START },
    });
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it('counts only this UTC month’s counted top-ups, in the consent’s currency (t-1246)', async () => {
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.findMany).toHaveBeenCalledWith({
      where: {
        orgId: ORG,
        topUp: true,
        currency: 'gbp',
        status: { in: ['PENDING', 'NEEDS_CUSTOMER', 'PAID', 'REFUNDED'] },
        createdAt: { gte: MONTH_START, lt: new Date('2027-01-01T00:00:00.000Z') },
      },
      select: { expectedMinor: true, taxInclusive: true, amountMinor: true, taxMinor: true },
    });
  });

  it('logs and carries on when sending the maximum notice fails', async () => {
    mockSendEmail.mockRejectedValue(new Error('smtp down'));
    await expect(balanceTopUps(NOW)).resolves.toMatchObject({ atMaximum: 1 });
    expect(mockLogger.error).toHaveBeenCalledWith('billing: a top-up email could not be sent', {
      error: 'smtp down',
    });
  });
});

// ─── t-1246: a currency change starts the month's count again ──────────────

describe('balanceTopUps: the month counts only the consent’s currency (t-1246)', () => {
  const USD_PRICE = {
    priceMinor: 1300n,
    taxInclusive: false,
    taxAt: 'purchase',
    micros: 10_000_000n,
  };
  /** This month's top-ups; the mock answers the query's `where` as the database would. */
  const GBP_PAID = {
    currency: 'gbp',
    expectedMinor: 12_000n,
    taxInclusive: true,
    amountMinor: 12_000n,
    taxMinor: 0n,
  };

  beforeEach(() => {
    fake.charging = {
      way: 'prepaid_unit',
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp', 'usd'],
      topUpMaximumIncludesTax: false,
    };
    const both = { ...PACK, prices: { gbp: PACK.prices.gbp, usd: USD_PRICE } };
    mockResolvePricing.mockResolvedValue({ version: { ...VERSION, content: { packs: [both] } } });
    mockPublishedVersion.mockResolvedValue({ ...VERSION, content: { packs: [both] } });
    mockPrisma.billingPayment.findMany.mockImplementation(
      async (args: { where: { currency?: string } }) =>
        (st.monthRows as { currency: string }[]).filter(
          (r) => args.where.currency === undefined || r.currency === args.where.currency
        )
    );
  });

  it('£120 of GBP top-ups earlier this month count nothing against a $50 maximum agreed in USD since: a USD top-up is charged', async () => {
    st.txAccount.currency = 'usd';
    // Summed as if one currency, 12,000 + 1,300 would pass 5,000.
    st.txAccount.topUpMonthlyMaximumMinor = 5_000n;
    st.consent = { ...st.consent!, id: 'consent_usd', currency: 'usd', priceMinor: 1300n };
    st.monthRows = [GBP_PAID];

    const result = await balanceTopUps(NOW);

    expect(result.atMaximum).toBe(0);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ currency: 'usd', expectedMinor: 1300n }),
      })
    );
    expect(chargeForPack).toHaveBeenCalledTimes(1);
  });

  it('the same top-ups, had they been in USD, would pass that maximum: the filter is what lets it through', async () => {
    st.txAccount.currency = 'usd';
    st.txAccount.topUpMonthlyMaximumMinor = 13_000n;
    st.consent = { ...st.consent!, id: 'consent_usd', currency: 'usd', priceMinor: 1300n };
    st.monthRows = [GBP_PAID, { ...GBP_PAID, currency: 'usd' }];

    const result = await balanceTopUps(NOW);

    // $120 counted, a $13 pack next: past $130. The GBP £120 is not added.
    expect(result.atMaximum).toBe(1);
    expect(result.charged).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('a same-currency month is counted as before', async () => {
    st.txAccount.topUpMonthlyMaximumMinor = 12_500n;
    st.monthRows = [GBP_PAID];
    // £120 counted, a £10 pack next: past £125.
    const result = await balanceTopUps(NOW);
    expect(result.atMaximum).toBe(1);
    expect(chargeForPack).not.toHaveBeenCalled();
  });
});

describe('balanceTopUps: inserting and asking the provider', () => {
  it('inserts the payment, clears the mark, then calls chargeForPack with the exact input', async () => {
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { topUpDueAt: null },
    });
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith({
      data: {
        orgId: ORG,
        provider: 'stripe',
        topUp: true,
        packKey: 'starter',
        priceBookVersionId: 'ver_1',
        currency: 'gbp',
        expectedMinor: 1000n,
        taxInclusive: false,
      },
      select: expect.objectContaining({ id: true, status: true, paymentRef: true }),
    });
    expect(chargeForPack).toHaveBeenCalledWith({
      orgId: ORG,
      customerRef: 'cus_1',
      subscriptionRef: 'sub_1',
      purchaseId: 'pay_new',
      priceLookupKey: 'starter_pack',
      currency: 'gbp',
    });
    expect(chargeForPack.mock.calls[0][0]).not.toHaveProperty('tax');
  });

  it('commits the payment before it calls the provider', async () => {
    const order: string[] = [];
    mockPrisma.billingPayment.create.mockImplementation(async () => {
      order.push('create');
      return created;
    });
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
      const out = await fn(mockPrisma);
      order.push('commit');
      return out;
    });
    chargeForPack.mockImplementation(async () => {
      order.push('charge');
      return { status: 'pending', paymentRef: 'pi_1' };
    });
    await balanceTopUps(NOW);
    expect(order.slice(0, 3)).toEqual(['create', 'commit', 'charge']);
  });

  it('adds the tax instruction only when the tax mode gives one', async () => {
    const tax = { calculate: true, collectTaxId: true, collectBillingAddress: true };
    fake.taxMode = 'provider';
    mockPackTax.mockReturnValue(tax);
    await balanceTopUps(NOW);
    expect(mockPackTax).toHaveBeenCalledWith({
      mode: 'provider',
      providerKey: 'stripe',
      capability: 'calculates',
      taxAt: 'purchase',
    });
    expect(chargeForPack).toHaveBeenCalledWith(expect.objectContaining({ tax }));
  });

  it('asks the provider for no customer when the subscription belongs to another provider', async () => {
    st.subscription = { provider: 'paddle', customerRef: 'cus_9', subscriptionRef: null };
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('treats no customer as no_payment_method without calling the provider', async () => {
    st.subscription = null;
    const result = await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_new', status: 'PENDING', lot: null },
      data: { status: 'FAILED' },
    });
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true },
      data: { topUpPausedAt: NOW, topUpDueAt: null },
    });
  });

  it('writes no payment and charges nothing when the tax the app chose is unsupported (review round 1)', async () => {
    mockPackTax.mockImplementation(() => {
      throw new BillingTaxUnsupportedError('stripe');
    });
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
  });

  it('fails a top-up asked again whose tax has since become unsupported, without charging', async () => {
    st.inFlight = payment({
      id: 'pay_again',
      paymentRef: null,
      createdAt: new Date(NOW.getTime() - HOUR),
    });
    mockPackTax.mockImplementation(() => {
      throw new BillingTaxUnsupportedError('stripe');
    });
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_again', status: 'PENDING' },
      data: { status: 'FAILED' },
    });
  });

  it('does not call the provider for a reserved top-up failed meanwhile (org erasure; review round 1)', async () => {
    mockPrisma.billingPayment.findUnique.mockResolvedValue({ status: 'FAILED' });
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledTimes(1);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('does not reserve again every tick for an unmarked account the maximum stopped this month', async () => {
    st.account.topUpDueAt = null;
    st.account.topUpMaximumNotifiedAt = new Date('2026-12-01T00:00:00.000Z');
    const result = await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(mockLock).not.toHaveBeenCalled();
    expect(result.atMaximum).toBe(0);
  });

  it('reserves an unmarked account below its threshold whose last maximum notice was last month', async () => {
    st.account.topUpDueAt = null;
    st.account.topUpMaximumNotifiedAt = new Date('2026-11-01T00:00:00.000Z');
    await balanceTopUps(NOW);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
  });
});

describe('balanceTopUps: recording the five answers', () => {
  it.each(['paid', 'pending'] as const)(
    'records only the reference for %s and credits nothing',
    async (status) => {
      chargeForPack.mockResolvedValue({ status, paymentRef: 'pi_77' });
      await balanceTopUps(NOW);
      expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
        where: { id: 'pay_new', status: 'PENDING', paymentRef: null },
        data: { paymentRef: 'pi_77' },
      });
      expect(mockReconcile).not.toHaveBeenCalled();
      expect(mockNotifyMoved).not.toHaveBeenCalled();
      expect(mockSendEmail).not.toHaveBeenCalled();
      expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
      expect(mockAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'org.billing.top_up',
          entityId: ORG,
          actingOrgId: ORG,
          userId: null,
          metadata: { paymentId: 'pay_new', packKey: 'starter', status, paymentRef: 'pi_77' },
        })
      );
    }
  );

  it('waits for the cardholder on needs_customer and emails each owner the link', async () => {
    chargeForPack.mockResolvedValue({
      status: 'needs_customer',
      paymentRef: 'pi_88',
      actionUrl: 'https://bank.test/confirm',
    });
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_new', status: 'PENDING' },
      data: { status: 'NEEDS_CUSTOMER', paymentRef: 'pi_88' },
    });
    expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    const calls = mockSendEmail.mock.calls.map(
      (c) =>
        c[0] as {
          to: string;
          idempotencyKey: string;
          react: { template: string; props: Record<string, unknown> };
        }
    );
    expect(calls.map((c) => c.to)).toEqual(['one@acme.test', 'two@acme.test']);
    expect(calls.map((c) => c.idempotencyKey)).toEqual([
      'top-up-needs-you:pay_new:u1',
      'top-up-needs-you:pay_new:u2',
    ]);
    expect(calls[0].react).toEqual({
      template: 'needs-you',
      props: {
        orgName: 'Acme',
        packLabel: 'Starter',
        price: '£10.00',
        actionUrl: 'https://bank.test/confirm',
        locale: 'en-GB',
        timeZone: 'UTC',
      },
    });
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledWith({
      where: { orgId: ORG, role: 'OWNER', user: { erasureRequestedAt: null } },
      select: { user: { select: { id: true, email: true } } },
    });
  });

  it('emails nobody about needs_customer when the row was no longer pending', async () => {
    chargeForPack.mockResolvedValue({
      status: 'needs_customer',
      paymentRef: 'pi_88',
      actionUrl: 'https://bank.test/confirm',
    });
    mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 0 });
    await balanceTopUps(NOW);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('fails, pauses and emails the owners on declined', async () => {
    chargeForPack.mockResolvedValue({
      status: 'declined',
      paymentRef: 'pi_99',
      reason: 'card_declined',
    });
    const result = await balanceTopUps(NOW);
    expect(result.failed).toBe(1);
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_new', status: 'PENDING', lot: null },
      data: { status: 'FAILED', paymentRef: 'pi_99' },
    });
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true },
      data: { topUpPausedAt: NOW, topUpDueAt: null },
    });
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
    const first = mockSendEmail.mock.calls[0][0] as {
      react: { props: Record<string, unknown> };
      idempotencyKey: string;
    };
    expect(first.react.props).toMatchObject({
      reason: 'declined',
      packLabel: 'Starter',
      billingUrl: 'https://app.test/admin/billing?topUp=paused',
    });
    expect(first.idempotencyKey).toBe(`top-up-stopped:${ORG}:declined:payment:pay_new:u1`);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          paymentId: 'pay_new',
          packKey: 'starter',
          status: 'declined',
          reason: 'card_declined',
        },
      })
    );
  });

  it('fails and pauses on no_payment_method, with no reference and the matching reason', async () => {
    chargeForPack.mockResolvedValue({ status: 'no_payment_method' });
    const result = await balanceTopUps(NOW);
    expect(result.failed).toBe(1);
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_new', status: 'PENDING', lot: null },
      data: { status: 'FAILED' },
    });
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true },
      data: { topUpPausedAt: NOW, topUpDueAt: null },
    });
    const first = mockSendEmail.mock.calls[0][0] as { react: { props: Record<string, unknown> } };
    expect(first.react.props).toMatchObject({ reason: 'no_payment_method' });
    expect(sentTo()).toHaveLength(2);
  });

  it('does not pause or email when the decline finds the payment no longer pending', async () => {
    chargeForPack.mockResolvedValue({
      status: 'declined',
      paymentRef: 'pi_99',
      reason: 'card_declined',
    });
    mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 0 });
    const result = await balanceTopUps(NOW);
    expect(result.failed).toBe(0);
    expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('records nothing when chargeForPack throws, so the next tick asks again', async () => {
    chargeForPack.mockRejectedValue(new Error('network'));
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.updateMany).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.updateMany).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      'billing: a top-up charge had no answer; the next tick asks again',
      { orgId: ORG, paymentId: 'pay_new', error: 'network' }
    );
  });

  it('fails and pauses with no email when the pack’s price is missing at the provider', async () => {
    chargeForPack.mockRejectedValue(new BillingPriceMissingError('starter_pack'));
    const result = await balanceTopUps(NOW);
    expect(result.failed).toBe(1);
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_new', status: 'PENDING', lot: null },
      data: { status: 'FAILED' },
    });
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true },
      data: { topUpPausedAt: NOW, topUpDueAt: null },
    });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('does not retry after a decline: the next run with the account paused never asks', async () => {
    chargeForPack.mockResolvedValue({
      status: 'declined',
      paymentRef: 'pi_99',
      reason: 'card_declined',
    });
    await balanceTopUps(NOW);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    // The database now holds what the decline wrote.
    st.account.topUpPausedAt = NOW;
    st.account.topUpDueAt = null;
    mockReadSpendable.mockResolvedValue(0n);
    await balanceTopUps(new Date(NOW.getTime() + HOUR));
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledTimes(1);
  });
});

describe('balanceTopUps: following a top-up already sent', () => {
  it('asks again, with the same purchase id, for a pending top-up that was never answered', async () => {
    st.inFlight = payment({ id: 'pay_old', createdAt: new Date(NOW.getTime() - 2 * HOUR) });
    const result = await balanceTopUps(NOW);
    expect(result.askedAgain).toBe(1);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(chargeForPack).toHaveBeenCalledWith(
      expect.objectContaining({ purchaseId: 'pay_old', customerRef: 'cus_1' })
    );
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
  });

  it('fails, never asks again, an unanswered top-up once top-up is turned off (review round 3)', async () => {
    st.account.topUpEnabled = false;
    st.txAccount.topUpEnabled = false;
    st.inFlight = payment({ id: 'pay_old', createdAt: new Date(NOW.getTime() - HOUR) });
    const result = await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_old', status: 'PENDING', paymentRef: null, lot: null },
      data: { status: 'FAILED' },
    });
    expect(result.failed).toBe(1);
  });

  it('fails, never asks again, an unanswered top-up once its consent has ended', async () => {
    st.consent = null;
    st.inFlight = payment({ id: 'pay_old', createdAt: new Date(NOW.getTime() - HOUR) });
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('still follows a top-up already sent (with a reference) when top-up has since been turned off', async () => {
    st.account.topUpEnabled = false;
    st.txAccount.topUpEnabled = false;
    st.inFlight = payment({
      id: 'pay_sent',
      paymentRef: 'pi_9',
      createdAt: new Date(NOW.getTime() - HOUR),
    });
    await balanceTopUps(NOW);
    expect(fetchPayment).toHaveBeenCalledWith('pi_9');
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('does not ask again once the unanswered top-up is 24 hours old: it is failed', async () => {
    st.inFlight = payment({ createdAt: new Date(NOW.getTime() - 24 * HOUR) });
    const result = await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
  });

  it('fetches and reconciles a pending top-up with a reference older than five minutes', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 6 * MIN) });
    const fetched = { ref: 'pi_5', status: 'paid' };
    fetchPayment.mockResolvedValue(fetched);
    mockReconcile.mockResolvedValue({ movedMicros: 7_000_000n });
    const result = await balanceTopUps(NOW);
    expect(fetchPayment).toHaveBeenCalledWith('pi_5');
    expect(mockLock).toHaveBeenCalledWith(mockPrisma, ORG);
    expect(mockReconcile).toHaveBeenCalledWith(mockPrisma, {
      orgId: ORG,
      providerKey: 'stripe',
      payment: fetched,
      now: NOW,
    });
    expect(mockNotifyMoved).toHaveBeenCalledWith(ORG, 7_000_000n);
    expect(result.fetched).toBe(1);
    expect(result.failed).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('does not fetch a pending top-up younger than five minutes', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 4 * MIN) });
    const result = await balanceTopUps(NOW);
    expect(fetchPayment).not.toHaveBeenCalled();
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(result.fetched).toBe(0);
  });

  it('counts nothing fetched when the provider has no such payment', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 6 * MIN) });
    fetchPayment.mockResolvedValue(null);
    const result = await balanceTopUps(NOW);
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(result.fetched).toBe(0);
  });

  it('counts nothing fetched when the billing lock cannot be taken', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 6 * MIN) });
    mockLock.mockResolvedValue(false);
    const result = await balanceTopUps(NOW);
    expect(mockReconcile).not.toHaveBeenCalled();
    expect(result.fetched).toBe(0);
  });

  it('logs and carries on when the fetch fails', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 6 * MIN) });
    fetchPayment.mockRejectedValue(new Error('stripe 500'));
    const result = await balanceTopUps(NOW);
    expect(result.fetched).toBe(0);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'billing: fetching a pending top-up failed; the next tick tries again',
      { orgId: ORG, paymentRef: 'pi_5', error: 'stripe 500' }
    );
  });

  it('fails a pending top-up still in flight after 24 hours, guarded on in-flight status and no lot', async () => {
    st.inFlight = payment({
      id: 'pay_old',
      paymentRef: 'pi_5',
      createdAt: new Date(NOW.getTime() - 25 * HOUR),
    });
    const result = await balanceTopUps(NOW);
    expect(fetchPayment).toHaveBeenCalledWith('pi_5');
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_old', status: { in: ['PENDING', 'NEEDS_CUSTOMER'] }, lot: null },
      data: { status: 'FAILED' },
    });
    expect(result.failed).toBe(1);
  });

  it('does not count a failure when the guard finds the row already settled', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 25 * HOUR) });
    mockPrisma.billingPayment.updateMany.mockResolvedValue({ count: 0 });
    const result = await balanceTopUps(NOW);
    expect(result.failed).toBe(0);
  });

  it('leaves a needs-customer top-up under 24 hours alone: not fetched, not failed', async () => {
    st.inFlight = payment({
      status: 'NEEDS_CUSTOMER',
      paymentRef: 'pi_5',
      createdAt: new Date(NOW.getTime() - 23 * HOUR),
    });
    const result = await balanceTopUps(NOW);
    expect(fetchPayment).not.toHaveBeenCalled();
    expect(mockPrisma.billingPayment.updateMany).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(result).toEqual({ charged: 0, askedAgain: 0, fetched: 0, failed: 0, atMaximum: 0 });
  });

  it('fetches a needs-customer top-up once after 24 hours, then fails it', async () => {
    st.inFlight = payment({
      id: 'pay_nc',
      status: 'NEEDS_CUSTOMER',
      paymentRef: 'pi_5',
      createdAt: new Date(NOW.getTime() - 24 * HOUR - MIN),
    });
    const result = await balanceTopUps(NOW);
    expect(fetchPayment).toHaveBeenCalledTimes(1);
    expect(fetchPayment).toHaveBeenCalledWith('pi_5');
    expect(mockPrisma.billingPayment.updateMany).toHaveBeenCalledWith({
      where: { id: 'pay_nc', status: { in: ['PENDING', 'NEEDS_CUSTOMER'] }, lot: null },
      data: { status: 'FAILED' },
    });
    expect(result.failed).toBe(1);
    // Not confirmed in 24 hours: top-up pauses, so the card is not charged
    // again the next tick (review round 1).
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true, topUpPausedAt: null },
      data: { topUpPausedAt: NOW, topUpDueAt: null },
    });
  });

  it('pauses when a pending top-up lapses too, so a second is not charged beside it (review round 2)', async () => {
    st.inFlight = payment({ paymentRef: 'pi_5', createdAt: new Date(NOW.getTime() - 25 * HOUR) });
    await balanceTopUps(NOW);
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true, topUpPausedAt: null },
      data: { topUpPausedAt: NOW, topUpDueAt: null },
    });
  });

  it('charges nothing when the balance read under the lock is back at the threshold (review round 2)', async () => {
    st.txAccount.topUpThresholdMicros = 5_000_000n;
    mockReadSpendable.mockResolvedValueOnce(1_000_000n).mockResolvedValueOnce(5_000_000n);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { topUpDueAt: null },
    });
  });

  it('fails and pauses, emailing nobody, when the payment’s pack is gone from its version (review round 2)', async () => {
    mockPublishedVersion.mockResolvedValue(null);
    const result = await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(result.failed).toBe(1);
  });
});

describe('moneyIn', () => {
  it('formats a two-decimal currency by its exponent', () => {
    expect(moneyIn('en-GB', 1234n, 'gbp')).toBe('£12.34');
  });

  it('formats a zero-decimal currency without dividing', () => {
    expect(moneyIn('en', 1234n, 'jpy')).toBe('¥1,234');
  });
});

// ─── t-1229: the pack's price rose above the price agreed ──────────────────

describe('balanceTopUps: a price above the one agreed (t-1229)', () => {
  /** The list's price now; the consent agreed 1000 (£10.00). */
  function listPrice(priceMinor: bigint, extra: Record<string, unknown> = {}): void {
    const version = {
      id: 'ver_2',
      content: {
        packs: [{ ...PACK, prices: { gbp: { ...GBP_PRICE, priceMinor }, ...extra } }],
      },
    };
    mockResolvePricing.mockResolvedValue({ version });
    mockPublishedVersion.mockResolvedValue(version);
  }

  /** The account as the database holds it: the pause written once, as the conditional update does. */
  function pauseOnce(): void {
    mockPrisma.orgBillingAccount.updateMany.mockImplementation(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!('topUpPriceRoseAt' in args.data)) return { count: 1 };
        if (st.txAccount.topUpPriceRoseAt !== null) return { count: 0 };
        st.txAccount.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        st.account.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        return { count: 1 };
      }
    );
  }

  beforeEach(() => {
    pauseOnce();
  });

  it('with nothing declared, charges nothing, writes no payment and pauses with its own reason', async () => {
    listPrice(1001n);
    const result = await balanceTopUps(NOW);

    expect(result.charged).toBe(0);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.orgBillingAccount.updateMany).toHaveBeenCalledWith({
      where: { orgId: ORG, topUpEnabled: true, topUpPriceRoseAt: null },
      data: { topUpPriceRoseAt: NOW, topUpDueAt: null },
    });
    // Its own column: the declined-card pause is not touched.
    expect(st.txAccount.topUpPausedAt).toBeNull();
  });

  it('tells the owners once, with the reason, both prices and the billing page', async () => {
    listPrice(1250n);
    await balanceTopUps(NOW);

    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
    const first = mockSendEmail.mock.calls[0][0] as {
      subject: string;
      react: { template: string; props: Record<string, unknown> };
      idempotencyKey: string;
    };
    expect(first.react.template).toBe('stopped');
    expect(first.react.props).toMatchObject({
      reason: 'price_rise',
      packLabel: 'Starter',
      agreedPrice: '£10.00',
      newPrice: '£12.50',
      billingUrl: 'https://app.test/admin/billing',
    });
    expect(first.idempotencyKey).toBe(`top-up-stopped:${ORG}:price_rise:price:consent_1:ver_2:u1`);
  });

  it('pauses once and tells once when two ticks race', async () => {
    listPrice(1001n);
    const [a, b] = await Promise.all([balanceTopUps(NOW), balanceTopUps(NOW)]);
    await balanceTopUps(NOW);

    expect(a.charged + b.charged).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
  });

  it('logs and carries on when the price-rise email cannot be sent', async () => {
    listPrice(1001n);
    mockSendEmail.mockRejectedValue(new Error('smtp down'));
    await expect(balanceTopUps(NOW)).resolves.toMatchObject({ charged: 0 });
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    expect(mockLogger.error).toHaveBeenCalledWith('billing: a top-up email could not be sent', {
      error: 'smtp down',
    });
  });

  it('charges an equal price as before, at the price in force', async () => {
    listPrice(1000n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ expectedMinor: 1000n, priceBookVersionId: 'ver_2' }),
      })
    );
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });

  it('charges a lower price at the lower price', async () => {
    listPrice(800n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expectedMinor: 800n }) })
    );
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });

  it('under charge, charges the higher price and does not pause', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    listPrice(1250n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expectedMinor: 1250n }) })
    );
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('never charges an account paused for a price rise, and reads nothing more', async () => {
    st.account.topUpPriceRoseAt = new Date('2026-12-14T00:00:00.000Z');
    listPrice(1000n);
    await balanceTopUps(NOW);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('never charges one paused for a price rise since the first read, under the lock', async () => {
    st.txAccount.topUpPriceRoseAt = new Date('2026-12-15T11:59:00.000Z');
    listPrice(1000n);
    await balanceTopUps(NOW);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('charges on the next tick once the new price is agreed to', async () => {
    listPrice(1250n);
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();

    // Agreeing again (setTopUp): a new consent at the new price, the pause cleared.
    st.consent = { id: 'consent_2', currency: 'gbp', priceMinor: 1250n };
    st.txAccount.topUpPriceRoseAt = null;
    st.account.topUpPriceRoseAt = null;
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ expectedMinor: 1250n }) })
    );
  });

  it('compares in the consent’s currency: a higher price in another currency does not pause', async () => {
    listPrice(1000n, { usd: { ...GBP_PRICE, priceMinor: 99_999n } });
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });

  it('pauses, and now emails (t-1241), when the pack has no price in the consent’s currency', async () => {
    // The account in the consent's currency: one that differs is t-1245's pause.
    st.txAccount.currency = 'usd';
    listPrice(1000n, { eur: { ...GBP_PRICE, priceMinor: 900n } });
    st.consent = { id: 'consent_1', currency: 'usd', priceMinor: 1000n, packKey: 'starter' };
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(0);
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
    expect(
      (mockSendEmail.mock.calls[0][0] as { react: { props: { reason: string } } }).react.props
        .reason
    ).toBe('pack_no_price');
  });

  it('pauses for the currency, and says so (t-1245), when the account’s currency is not the consent’s, even if the consent’s price held', async () => {
    // Agreed in GBP while the account had no currency; it was fixed in EUR since.
    st.txAccount.currency = 'eur';
    listPrice(1000n, { eur: { ...GBP_PRICE, priceMinor: 5000n } });
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(0);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    expect(mockLogger.info).toHaveBeenCalledWith(
      'billing: the org’s currency is not the one its top-up was agreed in; paused',
      { orgId: ORG, consentId: 'consent_1', consentCurrency: 'gbp', currency: 'eur' }
    );
    expect(
      (mockSendEmail.mock.calls[0][0] as { react: { props: { reason: string } } }).react.props
        .reason
    ).toBe('currency_changed');
  });

  it('under charge, charges an org a former pause rule left paused, and lifts that pause (review round 2)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    st.account.topUpPriceRoseAt = new Date('2026-12-10T00:00:00.000Z');
    st.txAccount.topUpPriceRoseAt = new Date('2026-12-10T00:00:00.000Z');
    listPrice(1250n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(mockPrisma.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { topUpDueAt: null, topUpPriceRoseAt: null },
    });
  });

  it('ignores tax: a price that is equal before tax charges, whatever tax the maximum counts', async () => {
    // The maximum counts tax and the last payment carried 20%: the comparison does not.
    st.lastPaid = { amountMinor: 1000n, taxMinor: 200n };
    listPrice(1000n);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });

  it('compares against the org’s own version: a pinned org whose version has not changed is not paused', async () => {
    // A newer list would charge more; the org is pinned to ver_1 at the price agreed.
    mockResolvePricing.mockResolvedValue({ version: VERSION });
    const result = await balanceTopUps(NOW);
    expect(mockResolvePricing).toHaveBeenCalledWith(ORG, NOW);
    expect(result.charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });
});

// ─── t-1234: every top-up email goes to everyone who may buy ───────────────

describe('balanceTopUps: who is told (t-1234)', () => {
  const MEMBERS = [
    { role: 'OWNER', user: { id: 'u1', email: 'one@acme.test' } },
    { role: 'ADMIN', user: { id: 'u3', email: 'admin@acme.test' } },
    { role: 'MEMBER', user: { id: 'u4', email: 'member@acme.test' } },
    { role: 'OWNER', user: { id: 'u2', email: 'two@acme.test' } },
  ];
  const admitsAdmins: WhoMayBuy = (buyer) => ownerMayBuy(buyer) || buyer.orgRole === 'ADMIN';

  /** The members query an app's answer makes: every member, with their role. */
  function everyMember(rows: unknown[] = MEMBERS): void {
    mockPrisma.orgMembership.findMany.mockImplementation(
      async (args: { where: { role?: string } }) => (args.where.role ? [] : rows)
    );
  }

  beforeEach(() => {
    billingBuyerSlot().answer = null;
  });

  afterEach(() => {
    billingBuyerSlot().answer = null;
  });

  function declined(): void {
    chargeForPack.mockResolvedValue({ status: 'declined', paymentRef: 'pi_9', reason: 'x' });
  }

  it('with nothing registered, asks for the OWNERs alone, as before', async () => {
    declined();
    await balanceTopUps(NOW);
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledWith({
      where: { orgId: ORG, role: 'OWNER', user: { erasureRequestedAt: null } },
      select: { user: { select: { id: true, email: true } } },
    });
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
  });

  it('under an answer that admits ADMINs, tells them too, with one query for every member and role', async () => {
    billingBuyerSlot().answer = admitsAdmins;
    everyMember();
    declined();
    await balanceTopUps(NOW);

    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledWith({
      where: { orgId: ORG, user: { erasureRequestedAt: null } },
      select: { role: true, user: { select: { id: true, email: true } } },
    });
    expect(sentTo()).toEqual(['one@acme.test', 'admin@acme.test', 'two@acme.test']);
    const keys = mockSendEmail.mock.calls.map(
      (c) => (c[0] as { idempotencyKey: string }).idempotencyKey
    );
    expect(keys).toEqual([
      `top-up-stopped:${ORG}:declined:payment:pay_new:u1`,
      `top-up-stopped:${ORG}:declined:payment:pay_new:u3`,
      `top-up-stopped:${ORG}:declined:payment:pay_new:u2`,
    ]);
    expect(mockEmailLocale).toHaveBeenCalledWith('u3', { orgId: ORG });
  });

  it('tells the OWNERs under an answer narrower than OWNER', async () => {
    billingBuyerSlot().answer = () => false;
    everyMember();
    declined();
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
  });

  it('tells the OWNERs alone when the answer throws, and logs it once for the run', async () => {
    billingBuyerSlot().answer = () => {
      throw new Error('rule broke');
    };
    everyMember();
    declined();
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual(['one@acme.test', 'two@acme.test']);
    const logged = mockLogger.error.mock.calls.filter((c) =>
      String(c[0]).includes('answer to who may buy failed')
    );
    expect(logged).toHaveLength(1);
    expect(logged[0][1]).toMatchObject({ orgId: ORG, members: 2, userIds: ['u3', 'u4'] });
  });

  it('sends each address once, however many members share it', async () => {
    billingBuyerSlot().answer = () => true;
    everyMember([...MEMBERS, { role: 'ADMIN', user: { id: 'u5', email: 'ONE@acme.test ' } }]);
    declined();
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual([
      'one@acme.test',
      'admin@acme.test',
      'member@acme.test',
      'two@acme.test',
    ]);
  });

  it('sends the cardholder’s link to the same list', async () => {
    billingBuyerSlot().answer = admitsAdmins;
    everyMember();
    chargeForPack.mockResolvedValue({
      status: 'needs_customer',
      paymentRef: 'pi_88',
      actionUrl: 'https://bank.test/confirm',
    });
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual(['one@acme.test', 'admin@acme.test', 'two@acme.test']);
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledTimes(1);
  });

  it('sends the monthly maximum notice to the same list', async () => {
    billingBuyerSlot().answer = admitsAdmins;
    everyMember();
    st.txAccount.topUpMonthlyMaximumMinor = 1500n;
    st.monthRows = [
      { expectedMinor: 1000n, taxInclusive: false, amountMinor: 1000n, taxMinor: 0n },
    ];
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual(['one@acme.test', 'admin@acme.test', 'two@acme.test']);
  });

  it('sends the price-rise notice to the same list', async () => {
    billingBuyerSlot().answer = admitsAdmins;
    everyMember();
    const version = {
      id: 'ver_2',
      content: { packs: [{ ...PACK, prices: { gbp: { ...GBP_PRICE, priceMinor: 1200n } } }] },
    };
    mockResolvePricing.mockResolvedValue({ version });
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(sentTo()).toEqual(['one@acme.test', 'admin@acme.test', 'two@acme.test']);
    expect(mockPrisma.orgMembership.findMany).toHaveBeenCalledTimes(1);
  });
});

// ─── t-1241: a withdrawn pack, a price that starts adding tax, erasure ─────

describe('balanceTopUps: a pack withdrawn, or with no price in the consent’s currency (t-1241)', () => {
  /** The account as the database holds it: the pause written once, as the conditional update does. */
  function pauseOnce(): void {
    mockPrisma.orgBillingAccount.updateMany.mockImplementation(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!('topUpPriceRoseAt' in args.data)) return { count: 1 };
        if (st.txAccount.topUpPriceRoseAt !== null) return { count: 0 };
        st.txAccount.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        st.account.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        return { count: 1 };
      }
    );
  }

  /** The price list in force now: `packs` replaces the consent's version's. */
  function listNow(packs: unknown[]): void {
    const version = { id: 'ver_2', content: { packs } };
    mockResolvePricing.mockResolvedValue({ version });
    mockPublishedVersion.mockImplementation(async (id: string) =>
      id === 'ver_1' ? VERSION : version
    );
  }

  function stoppedEmails() {
    return mockSendEmail.mock.calls.map(
      (c) =>
        c[0] as {
          to: string;
          idempotencyKey: string;
          react: { props: Record<string, unknown> };
        }
    );
  }

  beforeEach(() => {
    pauseOnce();
  });

  it('pauses once and emails everyone told once, with no charge and no error on later ticks', async () => {
    listNow([{ ...PACK, key: 'bigger', label: 'Bigger' }]);
    const results = [await balanceTopUps(NOW), await balanceTopUps(NOW), await balanceTopUps(NOW)];

    expect(results.map((r) => r.charged)).toEqual([0, 0, 0]);
    expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    // Its own reason's column: a declined card's pause is not touched.
    expect(st.txAccount.topUpPausedAt).toBeNull();
    expect(mockLogger.error).not.toHaveBeenCalled();
    const emails = stoppedEmails();
    expect(emails.map((e) => e.to)).toEqual(['one@acme.test', 'two@acme.test']);
    expect(emails[0].react.props).toMatchObject({
      reason: 'pack_withdrawn',
      // Named as the consent's version named it: the list in force does not (review round 1).
      packLabel: 'Starter',
      billingUrl: 'https://app.test/admin/billing',
    });
    expect(emails[0].idempotencyKey).toBe(
      `top-up-stopped:${ORG}:pack_withdrawn:pack:consent_1:ver_2:u1`
    );
  });

  it('pauses and emails under an app whose rule for a rise is charge: there is nothing to charge', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    listNow([]);
    await balanceTopUps(NOW);
    await balanceTopUps(NOW);

    expect(chargeForPack).not.toHaveBeenCalled();
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    expect(stoppedEmails().map((e) => e.react.props.reason)).toEqual([
      'pack_withdrawn',
      'pack_withdrawn',
    ]);
    // Two recipients, once each: the second tick found it paused and told nobody.
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('says there is no price, not a new one, for a pack still listed without the consent’s currency', async () => {
    listNow([{ ...PACK, prices: { usd: { ...GBP_PRICE, priceMinor: 1300n } } }]);
    st.txAccount.currency = null;
    const result = await balanceTopUps(NOW);

    expect(result.charged).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    const props = stoppedEmails()[0].react.props;
    expect(props).toMatchObject({
      reason: 'pack_no_price',
      packLabel: 'Starter',
      currencyCode: 'GBP',
    });
    expect(props).not.toHaveProperty('newPrice');
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('under charge, an account moved to a currency the pack is on sale in is not charged: the currency pauses it (t-1245)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    // Agreed in USD; the account's currency was fixed to GBP since; the pack lists GBP only.
    st.consent = { ...(st.consent ?? { id: 'c', priceMinor: 1000n }), currency: 'usd' };
    st.txAccount.currency = 'gbp';
    listNow([PACK]);
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    expect(stoppedEmails()[0].react.props).toMatchObject({ reason: 'currency_changed' });
  });

  it('under charge, the currency is told before the pack: one with no price in the new currency is a currency pause (t-1245)', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    st.txAccount.currency = 'eur';
    listNow([PACK]);
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(
      (mockSendEmail.mock.calls[0][0] as { react: { props: Record<string, unknown> } }).react.props
    ).toMatchObject({ reason: 'currency_changed', currencyCode: 'EUR' });
  });

  it('emails nobody when another tick paused it first, under the lock', async () => {
    listNow([]);
    st.txAccount.topUpPriceRoseAt = new Date('2026-12-14T00:00:00.000Z');
    await balanceTopUps(NOW);
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });
});

// ─── t-1245: the org's billing currency changed after the consent ──────────

describe('balanceTopUps: the org’s currency is not the one its maximum was agreed in (t-1245)', () => {
  /** The pause written once, as the conditional update does. */
  function pauseOnce(): void {
    mockPrisma.orgBillingAccount.updateMany.mockImplementation(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!('topUpPriceRoseAt' in args.data)) return { count: 1 };
        if (st.txAccount.topUpPriceRoseAt !== null) return { count: 0 };
        st.txAccount.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        st.account.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        return { count: 1 };
      }
    );
  }

  const USD_PACK = {
    ...PACK,
    prices: { gbp: GBP_PRICE, usd: { ...GBP_PRICE, priceMinor: 1300n } },
  };

  function stopped() {
    return mockSendEmail.mock.calls.map(
      (c) =>
        c[0] as { to: string; idempotencyKey: string; react: { props: Record<string, unknown> } }
    );
  }

  beforeEach(() => {
    pauseOnce();
    // Consent in GBP (st.consent); staff moved the account to USD since.
    st.txAccount.currency = 'usd';
    const version = { id: 'ver_1', content: { packs: [USD_PACK] } };
    mockResolvePricing.mockResolvedValue({ version });
    mockPublishedVersion.mockResolvedValue(version);
  });

  it.each(['pause', 'charge'] as const)(
    'under %s: pauses once, emails everyone who may buy once, and charges nothing over three ticks',
    async (rule) => {
      fake.charging = { ...(fake.charging as object), topUpPriceRise: rule };
      const results = [
        await balanceTopUps(NOW),
        await balanceTopUps(NOW),
        await balanceTopUps(NOW),
      ];

      expect(results.map((r) => r.charged)).toEqual([0, 0, 0]);
      expect(mockPrisma.billingPayment.create).not.toHaveBeenCalled();
      expect(chargeForPack).not.toHaveBeenCalled();
      expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
      // Its own reason's column: a declined card's pause is not touched.
      expect(st.txAccount.topUpPausedAt).toBeNull();
      expect(mockLogger.error).not.toHaveBeenCalled();
      expect(mockLogger.warn).not.toHaveBeenCalled();
      const emails = stopped();
      expect(emails.map((e) => e.to)).toEqual(['one@acme.test', 'two@acme.test']);
      expect(emails[0].react.props).toMatchObject({
        reason: 'currency_changed',
        packLabel: 'Starter',
        currencyCode: 'USD',
        // The maximum written in the currency it was agreed in, not the new one.
        maximum: '£50.00',
        // New terms are agreed to on the billing page; a pack bought does not resume it.
        billingUrl: 'https://app.test/admin/billing',
      });
      expect(emails[0].idempotencyKey).toBe(
        `top-up-stopped:${ORG}:currency_changed:currency:consent_1:usd:u1`
      );
      expect((mockSendEmail.mock.calls[0][0] as { subject: string }).subject).toBe(
        // The translator is a stand-in here: the subject's reason, not its words.
        'subject:{"org":"Acme","reason":"currency_changed"}'
      );
    }
  );

  it('agreeing to new terms in the new currency resumes it, charged in that currency', async () => {
    await balanceTopUps(NOW);
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    // What agreeing does (setTopUp): a new consent in USD, the pause lifted.
    st.consent = {
      ...(st.consent ?? { id: 'c', priceMinor: 0n }),
      id: 'consent_2',
      currency: 'usd',
      priceMinor: 1300n,
    };
    st.txAccount.topUpPriceRoseAt = null;
    st.account.topUpPriceRoseAt = null;
    mockSendEmail.mockClear();

    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ currency: 'usd', expectedMinor: 1300n }),
      })
    );
    expect(chargeForPack).toHaveBeenCalledTimes(1);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it.each(['pause', 'charge'] as const)(
    'under %s: a consent and account in the same currency are charged as before',
    async (rule) => {
      fake.charging = { ...(fake.charging as object), topUpPriceRise: rule };
      st.txAccount.currency = 'gbp';
      const result = await balanceTopUps(NOW);
      expect(result.charged).toBe(1);
      expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ currency: 'gbp', expectedMinor: 1000n }),
        })
      );
      expect(st.txAccount.topUpPriceRoseAt).toBeNull();
      expect(mockSendEmail).not.toHaveBeenCalled();
    }
  );

  it('an account with no currency of its own is charged in the consent’s', async () => {
    st.txAccount.currency = null;
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });

  it('emails nobody when another tick paused it first, under the lock', async () => {
    st.txAccount.topUpPriceRoseAt = new Date('2026-12-14T00:00:00.000Z');
    await balanceTopUps(NOW);
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(chargeForPack).not.toHaveBeenCalled();
  });

  it('names the pack as the consent’s version did when the list in force no longer holds it', async () => {
    const version = { id: 'ver_2', content: { packs: [] } };
    mockResolvePricing.mockResolvedValue({ version });
    mockPublishedVersion.mockImplementation(async (id: string) =>
      id === 'ver_1' ? VERSION : version
    );
    await balanceTopUps(NOW);
    expect(stopped()[0].react.props).toMatchObject({
      reason: 'currency_changed',
      packLabel: 'Starter',
    });
  });
});

describe('balanceTopUps: a price that starts adding tax (t-1241)', () => {
  function pauseOnce(): void {
    mockPrisma.orgBillingAccount.updateMany.mockImplementation(
      async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        if (!('topUpPriceRoseAt' in args.data)) return { count: 1 };
        if (st.txAccount.topUpPriceRoseAt !== null) return { count: 0 };
        st.txAccount.topUpPriceRoseAt = args.data.topUpPriceRoseAt;
        return { count: 1 };
      }
    );
  }

  /** The consent agreed 1000 (£10.00) from ver_1 with `agreedInclusive`; the list now is `now`. */
  function prices(
    agreedInclusive: boolean | null,
    now: { priceMinor: bigint; taxInclusive: boolean }
  ) {
    const agreedVersion = {
      id: 'ver_1',
      content: {
        packs:
          agreedInclusive === null
            ? []
            : [{ ...PACK, prices: { gbp: { ...GBP_PRICE, taxInclusive: agreedInclusive } } }],
      },
    };
    const current = {
      id: 'ver_2',
      content: { packs: [{ ...PACK, prices: { gbp: { ...GBP_PRICE, ...now } } }] },
    };
    mockResolvePricing.mockResolvedValue({ version: current });
    mockPublishedVersion.mockImplementation(async (id: string) =>
      id === 'ver_1' ? agreedVersion : current
    );
  }

  beforeEach(() => {
    pauseOnce();
  });

  it.each([
    ['the same amount', 1000n],
    ['a higher amount', 1200n],
  ])('pauses and tells them when £10 including tax becomes %s plus tax', async (_l, priceMinor) => {
    prices(true, { priceMinor, taxInclusive: false });
    const result = await balanceTopUps(NOW);

    expect(result.charged).toBe(0);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(st.txAccount.topUpPriceRoseAt).toEqual(NOW);
    const props = (mockSendEmail.mock.calls[0][0] as { react: { props: Record<string, unknown> } })
      .react.props;
    expect(props).toMatchObject({ reason: 'price_tax', agreedPrice: '£10.00' });
    expect(props.newPrice).toBe(priceMinor === 1000n ? '£10.00' : '£12.00');
  });

  it('charges a lower amount plus tax: listed prices are compared, no tax is estimated', async () => {
    prices(true, { priceMinor: 900n, taxInclusive: false });
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
    expect(mockPrisma.billingPayment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ expectedMinor: 900n, taxInclusive: false }),
      })
    );
  });

  it.each([
    ['the same amount', 1000n],
    ['a lower amount', 900n],
  ])('charges £10 plus tax becoming %s including tax: it costs no more', async (_l, priceMinor) => {
    prices(false, { priceMinor, taxInclusive: true });
    const result = await balanceTopUps(NOW);
    expect(result.charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('pauses £10 plus tax becoming a higher amount including tax as a price rise, not a tax switch', async () => {
    prices(false, { priceMinor: 1100n, taxInclusive: true });
    await balanceTopUps(NOW);
    expect(chargeForPack).not.toHaveBeenCalled();
    expect(
      (mockSendEmail.mock.calls[0][0] as { react: { props: { reason: string } } }).react.props
        .reason
    ).toBe('price_rise');
  });

  it('charges a price that stays including tax at the same amount', async () => {
    prices(true, { priceMinor: 1000n, taxInclusive: true });
    expect((await balanceTopUps(NOW)).charged).toBe(1);
  });

  it('compares amounts alone when the consent’s version does not hold its price (never guesses tax)', async () => {
    prices(null, { priceMinor: 1000n, taxInclusive: false });
    expect((await balanceTopUps(NOW)).charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });

  it('under charge, charges the switch at the price in force', async () => {
    fake.charging = { ...(fake.charging as object), topUpPriceRise: 'charge' };
    prices(true, { priceMinor: 1000n, taxInclusive: false });
    expect((await balanceTopUps(NOW)).charged).toBe(1);
    expect(st.txAccount.topUpPriceRoseAt).toBeNull();
  });
});

describe('balanceTopUps: a member awaiting erasure is told nothing (t-1241)', () => {
  const ROWS = [
    { role: 'OWNER', user: { id: 'u1', email: 'one@acme.test', erasureRequestedAt: null } },
    {
      role: 'OWNER',
      user: { id: 'u2', email: 'two@acme.test', erasureRequestedAt: new Date('2026-12-14') },
    },
    { role: 'ADMIN', user: { id: 'u3', email: 'admin@acme.test', erasureRequestedAt: null } },
    {
      role: 'ADMIN',
      user: { id: 'u5', email: 'gone@acme.test', erasureRequestedAt: new Date('2026-12-14') },
    },
  ];

  /** The members as the database answers the job's query: its filter applied. */
  function members(): void {
    mockPrisma.orgMembership.findMany.mockImplementation(
      async (args: { where: { role?: string; user?: { erasureRequestedAt?: null } } }) =>
        ROWS.filter(
          (row) =>
            (!args.where.role || row.role === args.where.role) &&
            (args.where.user?.erasureRequestedAt !== null || row.user.erasureRequestedAt === null)
        ).map((row) => ({ role: row.role, user: { id: row.user.id, email: row.user.email } }))
    );
  }

  afterEach(() => {
    billingBuyerSlot().answer = null;
  });

  it('leaves an OWNER whose erasure is requested out of the OWNERs-only list', async () => {
    members();
    chargeForPack.mockResolvedValue({ status: 'declined', paymentRef: 'pi_9', reason: 'x' });
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual(['one@acme.test']);
  });

  it('leaves them out of an app’s wider list too, while the other buyers are told', async () => {
    billingBuyerSlot().answer = (buyer) => ownerMayBuy(buyer) || buyer.orgRole === 'ADMIN';
    members();
    chargeForPack.mockResolvedValue({
      status: 'needs_customer',
      paymentRef: 'pi_9',
      actionUrl: 'https://bank.test/confirm',
    });
    await balanceTopUps(NOW);
    expect(sentTo()).toEqual(['one@acme.test', 'admin@acme.test']);
  });
});
