/**
 * Unit Tests: billing AI use after the period (§144 t-1221)
 *
 * The period's figure for the `ai_charge_minor` meter: charges summed in
 * micros and rounded half up to minor units once, in the org's currency; the
 * period waiting for its charges; and the subscription's currency reaching
 * the org's account. Real pricing rules and currency arithmetic; Prisma, the
 * tenancy scope and the app's choice are mocked. `smoke:postpaid` runs the
 * same count against Postgres, where the SQL itself is proven.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';

const mockPrisma = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  orgBillingAccount: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLogger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const mockCharging = vi.hoisted(() => ({ value: null as AiCharging | null }));
vi.mock('@/lib/billing/plans', () => ({ aiCharging: () => mockCharging.value }));

vi.mock('@/lib/tenancy/context', () => ({
  isMultiTenant: () => true,
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
  runAsSystem: (_reason: string, fn: () => Promise<unknown>) => fn(),
}));

const mockLockAccount = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/ledger')>()),
  lockAccount: mockLockAccount,
}));

import type { AiCharging, AiCostRow } from '@/lib/billing/ai-charging';
import {
  aiChargeMicrosWithin,
  aiChargesSettledThrough,
  countAiCharges,
  MAX_REPORTED_MINOR,
  microsToMinorHalfUp,
  postpaidCurrency,
  syncSubscriptionCurrency,
} from '@/lib/billing/balance/postpaid';
import { chargeCostPlusMarkup, chargePerNativeToken } from '@/lib/billing/pricing-rules';
import { emptyPriceBookContent, type PriceBookContent } from '@/lib/validations/price-book';

const ORG = 'cmorg00000000000000000acme';
const WINDOW = { from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-12-01T00:00:00Z') };

function charging(overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'postpaid',
    unit: null,
    currencies: ['gbp', 'usd'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: ({ orgId }) => orgId === 'install',
    ...overrides,
  };
}

function cost(overrides: Partial<AiCostRow>): AiCostRow {
  return {
    model: 'claude-sonnet-5-5',
    provider: 'anthropic',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    inputCostUsd: 0,
    outputCostUsd: 0,
    totalCostUsd: 0,
    isLocal: false,
    ownKey: false,
    operation: 'chat',
    metadata: null,
    ...overrides,
  };
}

/** The spec's money-per-token worked example's version: £2.80 / £14.00 per million, 2,000 bps fallback, $1 = 79p. */
const GBP_VERSION: PriceBookContent = {
  ...emptyPriceBookContent(),
  microsPerUsd: { gbp: 790_000n },
  tiers: [{ key: 'standard', label: 'Standard', markupBps: 2_000 }],
  defaultTier: 'standard',
  fallbackMarkupBps: 2_000,
  tokenRates: {
    'claude-sonnet-5-5': {
      gbp: { input: 2_800_000n, output: 14_000_000n, cacheRead: 280_000n },
    },
  },
};

/** The period's entries as the database would sum them. */
function ledgerHolds(totalMicros: bigint | null): void {
  mockPrisma.$queryRaw.mockResolvedValue([
    { total: totalMicros === null ? null : totalMicros.toString() },
  ]);
}

beforeEach(() => {
  vi.clearAllMocks();
  mockCharging.value = charging();
  mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ currency: 'gbp' });
});

describe('microsToMinorHalfUp: the period’s one rounding', () => {
  it.each([
    [0n, 'gbp', 0n],
    [4_999n, 'gbp', 0n], // 0.4999p
    [5_000n, 'gbp', 1n], // 0.5p: half up
    [14_999n, 'gbp', 1n],
    [15_000n, 'gbp', 2n],
    [18_734_480n, 'gbp', 1_873n], // the spec's worked example
    [499_999n, 'jpy', 0n], // yen has no minor unit
    [500_000n, 'jpy', 1n],
    [1_000_500n, 'kwd', 1_001n], // three decimal places: 1.0005 KWD
    [1_000_499n, 'kwd', 1_000n],
  ])('%s micros of %s is %s minor units', (micros, currency, minor) => {
    expect(microsToMinorHalfUp(micros, currency)).toBe(minor);
  });

  it('refuses a negative total rather than round it', () => {
    expect(() => microsToMinorHalfUp(-1n, 'gbp')).toThrow(/negative/);
  });
});

describe('countAiCharges: the period’s figure under each built-in rule', () => {
  it('cost plus markup: sub-cent calls summed in micros, rounded once', async () => {
    // Three calls of $0.0042 at 20% in pence: each 3,981.6 micros, so 3,982
    // per call (half up); summed 11,946 micros = 1.1946p → 1p. Rounding each
    // call to pence first would give 0 + 0 + 0.
    const terms = { markupBps: 2_000, balanceKey: 'gbp' };
    const calls = [0.0042, 0.0042, 0.0042].map(
      (usd) => chargeCostPlusMarkup(cost({ totalCostUsd: usd }), terms, GBP_VERSION).chargeMicros
    );
    expect(calls).toEqual([3_982n, 3_982n, 3_982n]);
    const sum = calls.reduce((a, b) => a + b, 0n);
    ledgerHolds(sum);

    expect(await countAiCharges(ORG, WINDOW)).toBe(1);
  });

  it('per native token: the spec’s two calls (63,000 and 9,480 micros) are 7 pence', async () => {
    const terms = { balanceKey: 'gbp' };
    const rated = chargePerNativeToken(
      cost({ inputTokens: 42_000, cacheReadTokens: 30_000, outputTokens: 1_500 }),
      terms,
      GBP_VERSION
    ).chargeMicros;
    const fallback = chargePerNativeToken(
      cost({ model: 'new-model', totalCostUsd: 0.01 }),
      terms,
      GBP_VERSION
    ).chargeMicros;
    expect([rated, fallback]).toEqual([63_000n, 9_480n]);
    ledgerHolds(rated + fallback); // 72,480 micros = 7.248p

    expect(await countAiCharges(ORG, WINDOW)).toBe(7);
  });

  it('rounds the period up at exactly half a minor unit, and down below it', async () => {
    ledgerHolds(1_235_000n); // 123.5p
    expect(await countAiCharges(ORG, WINDOW)).toBe(124);
    ledgerHolds(1_234_999n);
    expect(await countAiCharges(ORG, WINDOW)).toBe(123);
  });

  it('counts in the account’s currency, else the app’s first', async () => {
    ledgerHolds(1_500_000n);
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ currency: 'jpy' });
    expect(await countAiCharges(ORG, WINDOW)).toBe(2); // ¥1.5 → 2
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    mockCharging.value = charging({ currencies: ['usd'] });
    expect(await countAiCharges(ORG, WINDOW)).toBe(150);
  });

  it('is zero for a period with no charges', async () => {
    ledgerHolds(null);
    expect(await countAiCharges(ORG, WINDOW)).toBe(0);
  });

  it('is zero, with no query, when the app does not bill after the period', async () => {
    mockCharging.value = charging({ way: 'prepaid_money' });
    expect(await countAiCharges(ORG, WINDOW)).toBe(0);
    mockCharging.value = null;
    expect(await countAiCharges(ORG, WINDOW)).toBe(0);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('throws rather than report a figure a usage report cannot hold', async () => {
    ledgerHolds((MAX_REPORTED_MINOR + 1n) * 10_000n); // one penny over, in micros
    await expect(countAiCharges(ORG, WINDOW)).rejects.toThrow(/exceed/);
    ledgerHolds(MAX_REPORTED_MINOR * 10_000n);
    expect(await countAiCharges(ORG, WINDOW)).toBe(Number(MAX_REPORTED_MINOR));
  });
});

describe('aiChargeMicrosWithin: which entries a window takes', () => {
  /** The SQL text of the last query, with its values in place of the placeholders. */
  function lastQuery(): { sql: string; values: unknown[] } {
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls.at(-1) as [
      TemplateStringsArray,
      ...unknown[],
    ];
    // Nested fragments (the window's condition, the "late" test) flattened as Postgres gets them.
    const query = Prisma.sql(strings, ...values);
    return { sql: query.sql, values: query.values };
  }

  it('sums the org’s USAGE entries, negated, so a charge is a positive figure', async () => {
    ledgerHolds(72_480n);
    expect(await aiChargeMicrosWithin(ORG, WINDOW)).toBe(72_480n);
    const { sql } = lastQuery();
    expect(sql).toContain('-SUM(e."amountMicros")');
    expect(sql).toContain(`e."kind" = 'USAGE'`);
  });

  it('takes an entry by when it occurred, unless it was written after its own period was counted', async () => {
    ledgerHolds(0n);
    await aiChargeMicrosWithin(ORG, WINDOW);
    const { sql, values } = lastQuery();
    // The "late" test: a counted ai_charge_minor report whose period holds the
    // entry's occurredAt, counted before the entry was written.
    expect(sql).toContain('"billing_usage_report"');
    expect(sql).toContain('r."countedAt" IS NOT NULL');
    expect(sql).toContain('e."createdAt" > r."countedAt"');
    expect(values).toContain('ai_charge_minor');
    expect(values).toContain(ORG);
    expect(values.filter((v) => v === WINDOW.from).length).toBeGreaterThanOrEqual(4);
    expect(values.filter((v) => v === WINDOW.to).length).toBeGreaterThanOrEqual(4);
  });
});

describe('aiChargesSettledThrough: a period waits for its charges', () => {
  const END = WINDOW.to;
  const SOON = new Date(END.getTime() + 30_000); // inside the inline charge's minute
  const LATER = new Date(END.getTime() + 2 * 60_000);
  /** The cost rows still waiting for their charge, as the database answers. */
  const waitingRows = (n: number) =>
    mockPrisma.$queryRaw.mockResolvedValue(Array.from({ length: n }, (_, i) => ({ id: `c${i}` })));

  it('is settled once the watermark reaches the period’s end, with no row query', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ chargedThrough: END });
    expect(await aiChargesSettledThrough(ORG, WINDOW, SOON)).toBe(true);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('waits within a minute of the end while the watermark is behind: calls may still be charging inline', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      chargedThrough: new Date(END.getTime() - 60 * 60_000),
    });
    waitingRows(0);
    expect(await aiChargesSettledThrough(ORG, WINDOW, SOON)).toBe(false);
  });

  it('is settled after that minute when no chargeable row in the period lacks its charge, without the watermark’s hour of trail', async () => {
    const watermark = new Date(END.getTime() - 60 * 60_000);
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ chargedThrough: watermark });
    waitingRows(0);
    expect(await aiChargesSettledThrough(ORG, WINDOW, LATER)).toBe(true);
    // Only rows the watermark has not passed, up to the period's end, are read.
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const query = Prisma.sql(strings, ...values);
    expect(query.sql).toContain('"ai_cost_log"');
    expect(query.sql).toContain('NOT EXISTS');
    expect(query.values).toEqual([ORG, watermark, END]);
    // An own-key row cannot hold the period: with no fee rate the sweep settles it with no entry.
    expect(query.sql).toContain('c."ownKey" = false');
    // A row not chargeable when made is never charged, so it never holds the period (t-1235).
    expect(query.sql).toContain('c."chargeable" = true');
  });

  it('waits while a chargeable row in the period has no charge', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({
      chargedThrough: new Date(END.getTime() - 60 * 60_000),
    });
    waitingRows(1);
    expect(await aiChargesSettledThrough(ORG, WINDOW, LATER)).toBe(false);
  });

  it('reads from the period’s start, or a day before now, for an org with no account yet', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    waitingRows(0);
    const late = new Date(END.getTime() + 30 * 60_000);
    expect(await aiChargesSettledThrough(ORG, WINDOW, late)).toBe(true);
    const values = (mockPrisma.$queryRaw.mock.calls[0] as unknown[]).slice(1);
    // A month-long period: the sweep never charges a row over a day old, as of now.
    expect(values[1]).toEqual(new Date(late.getTime() - 24 * 60 * 60_000));
  });

  it('never waits for an exempt org, or when the app does not bill after the period', async () => {
    expect(await aiChargesSettledThrough('install', WINDOW, SOON)).toBe(true);
    mockCharging.value = charging({ way: 'prepaid_unit' });
    expect(await aiChargesSettledThrough(ORG, WINDOW, SOON)).toBe(true);
    mockCharging.value = null;
    expect(await aiChargesSettledThrough(ORG, WINDOW, SOON)).toBe(true);
    expect(mockPrisma.orgBillingAccount.findUnique).not.toHaveBeenCalled();
  });
});

describe('the count’s cutoff', () => {
  it('takes only entries written up to the cutoff, when one is given', async () => {
    const cutoff = new Date('2026-12-01T00:05:00Z');
    ledgerHolds(1_000n);
    await countAiCharges(ORG, WINDOW, cutoff);
    const [strings, ...values] = mockPrisma.$queryRaw.mock.calls.at(-1) as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const query = Prisma.sql(strings, ...values);
    expect(query.sql).toContain('e."createdAt" <=');
    expect(query.values).toContain(cutoff);
    await countAiCharges(ORG, WINDOW);
    const [plain, ...plainValues] = mockPrisma.$queryRaw.mock.calls.at(-1) as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(Prisma.sql(plain, ...plainValues).sql).not.toContain('e."createdAt" <=');
  });
});

describe('postpaidCurrency', () => {
  it('is the account’s, else the app’s first', async () => {
    expect(await postpaidCurrency(ORG, charging())).toBe('gbp');
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue({ currency: null });
    expect(await postpaidCurrency(ORG, charging({ currencies: ['eur'] }))).toBe('eur');
  });

  it('throws for an app that bills in no currency', async () => {
    mockPrisma.orgBillingAccount.findUnique.mockResolvedValue(null);
    await expect(postpaidCurrency(ORG, charging({ currencies: [] }))).rejects.toThrow(
      /no currency/
    );
  });
});

describe('syncSubscriptionCurrency: the subscription’s currency reaches the account', () => {
  const tx = {
    billingLedgerEntry: { findFirst: vi.fn() },
    orgBillingAccount: { update: vi.fn(), findUnique: vi.fn() },
  };
  const sync = (currency: string | null | undefined) =>
    syncSubscriptionCurrency(tx as never, ORG, currency, new Date('2026-12-07T00:00:00Z'));

  beforeEach(() => {
    tx.orgBillingAccount.findUnique.mockResolvedValue(null);
    tx.billingLedgerEntry.findFirst.mockResolvedValue(null);
    tx.orgBillingAccount.update.mockResolvedValue({});
  });

  it('sets an account with no currency to the subscription’s, lower-cased, under the account lock', async () => {
    mockLockAccount.mockResolvedValue({ currency: null });
    expect(await sync('GBP')).toBe('set');
    expect(mockLockAccount).toHaveBeenCalledWith(tx, ORG, expect.any(Date));
    expect(tx.orgBillingAccount.update).toHaveBeenCalledWith({
      where: { orgId: ORG },
      data: { currency: 'gbp' },
    });
  });

  it('changes nothing when they agree, without taking the account row every charge waits on', async () => {
    tx.orgBillingAccount.findUnique.mockResolvedValue({ currency: 'gbp' });
    expect(await sync('gbp')).toBe('unchanged');
    expect(mockLockAccount).not.toHaveBeenCalled();
    expect(tx.orgBillingAccount.update).not.toHaveBeenCalled();
  });

  it('still answers unchanged when the currency was set between the read and the lock', async () => {
    tx.orgBillingAccount.findUnique.mockResolvedValue({ currency: null });
    mockLockAccount.mockResolvedValue({ currency: 'gbp' });
    expect(await sync('gbp')).toBe('unchanged');
    expect(tx.orgBillingAccount.update).not.toHaveBeenCalled();
  });

  it('moves an account with no charge yet to the subscription’s currency', async () => {
    mockLockAccount.mockResolvedValue({ currency: 'usd' });
    expect(await sync('gbp')).toBe('set');
    expect(tx.billingLedgerEntry.findFirst).toHaveBeenCalledWith({
      where: { orgId: ORG, kind: 'USAGE', amountMicros: { lt: 0n } },
      select: { id: true },
    });
    expect(tx.orgBillingAccount.update).toHaveBeenCalled();
  });

  it('once a charge exists, logs a different currency and never converts', async () => {
    mockLockAccount.mockResolvedValue({ currency: 'usd' });
    tx.billingLedgerEntry.findFirst.mockResolvedValue({ id: 'e1' });
    expect(await sync('gbp')).toBe('mismatch');
    expect(tx.orgBillingAccount.update).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('not converted'),
      expect.objectContaining({ orgId: ORG, accountCurrency: 'usd', subscriptionCurrency: 'gbp' })
    );
  });

  it('never takes a currency the app does not bill in: nothing could price it', async () => {
    mockLockAccount.mockResolvedValue({ currency: null });
    expect(await sync('eur')).toBe('unsupported');
    expect(tx.orgBillingAccount.update).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('not one the app bills in'),
      expect.objectContaining({ subscriptionCurrency: 'eur' })
    );
  });

  it('with no account currency, its charges were priced in the app’s first: another is a mismatch once charged', async () => {
    mockCharging.value = charging({ currencies: ['gbp', 'jpy'] });
    mockLockAccount.mockResolvedValue({ currency: null });
    tx.billingLedgerEntry.findFirst.mockResolvedValue({ id: 'e1' });
    expect(await sync('jpy')).toBe('mismatch');
    expect(tx.orgBillingAccount.update).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('not converted'),
      expect.objectContaining({ accountCurrency: 'gbp', subscriptionCurrency: 'jpy' })
    );
  });

  it('with no account currency, takes the app’s first with no charge check', async () => {
    mockLockAccount.mockResolvedValue({ currency: null });
    tx.billingLedgerEntry.findFirst.mockResolvedValue({ id: 'e1' });
    expect(await sync('gbp')).toBe('set');
    expect(tx.billingLedgerEntry.findFirst).not.toHaveBeenCalled();
  });

  it('does nothing when the adapter reports no currency, or the app is not postpaid', async () => {
    expect(await sync(undefined)).toBe('none');
    expect(await sync(null)).toBe('none');
    mockCharging.value = charging({ way: 'prepaid_money' });
    expect(await sync('gbp')).toBe('off');
    expect(mockLockAccount).not.toHaveBeenCalled();
  });
});
