/**
 * Unit Tests: lib/billing/balance/period-charges.ts (§144 t-1219)
 *
 * The postpaid org's "AI use this period". Prisma, the charging choice, the
 * subscription read and the period's sum are mocked; `microsToMinorHalfUp`,
 * `entryLabel` and `ConflictError` are real. Pins: which period is used (the
 * subscription's, else this UTC month), the one half-up rounding to minor
 * units, the running "so far" figure beside each charge, the page size, and
 * that no pricing column is read.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { Prisma } from '@prisma/client';

import { ConflictError } from '@/lib/api/errors';
import type { AiCharging } from '@/lib/billing/ai-charging';

const mockPrisma = vi.hoisted(() => ({ $queryRaw: vi.fn() }));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_id: string, fn: () => unknown) => fn(),
}));

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', () => ({ aiCharging: mockAiCharging }));

const mockLoadSubscription = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/subscriptions', () => ({ loadOrgSubscription: mockLoadSubscription }));

const mockChargeWithin = vi.hoisted(() => vi.fn());
const mockPostpaidCurrency = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/postpaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/postpaid')>()),
  aiChargeMicrosWithin: mockChargeWithin,
  postpaidCurrency: mockPostpaidCurrency,
}));

import { MAX_RECENT_CHARGES, orgPeriodChargesView } from '@/lib/billing/balance/period-charges';

const ORG = 'cmorg000000000000000other';
const NOW = new Date('2026-12-09T12:00:00.000Z');

function charging(overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'postpaid',
    unit: null,
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...overrides,
  };
}

/** A row as the raw query returns it: the amount a decimal string, no pricing column. */
function usage(id: string, amountMicros: bigint, extra: Record<string, unknown> = {}) {
  return {
    id,
    amountMicros: amountMicros.toString(),
    activityKey: null,
    operation: 'chat_turn',
    occurredAt: new Date('2026-12-05T10:00:00.000Z'),
    ...extra,
  };
}

/** The rows query as Prisma flattens it: its SQL text (the `chargedWithin` fragment inlined) and bound values. */
function rowsQuery(call = 0): { text: string; values: unknown[] } {
  const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[call] as [
    TemplateStringsArray,
    ...unknown[],
  ];
  const query = Prisma.sql(strings, ...values);
  return { text: query.sql, values: query.values };
}

function subscription(
  periodStart: Date | null,
  periodEnd: Date | null,
  status: 'ACTIVE' | 'PAST_DUE' | 'ENDED' = 'ACTIVE'
) {
  return { planKey: 'pro', periodStart, periodEnd, status };
}

async function refusal(promise: Promise<unknown>): Promise<ConflictError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ConflictError);
  return error as ConflictError;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAiCharging.mockReturnValue(charging());
  mockLoadSubscription.mockResolvedValue(null);
  mockPostpaidCurrency.mockResolvedValue('gbp');
  mockChargeWithin.mockResolvedValue(0n);
  mockPrisma.$queryRaw.mockResolvedValue([]);
});

describe('refusals', () => {
  it('answers ai_charging_off while the app chose no way to charge, reading nothing', async () => {
    mockAiCharging.mockReturnValue(null);

    const error = await refusal(orgPeriodChargesView(ORG, 20, NOW));

    expect(error.details).toEqual({ reason: 'ai_charging_off' });
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    expect(mockChargeWithin).not.toHaveBeenCalled();
  });

  it.each(['prepaid_unit', 'prepaid_money'] as const)(
    'answers not_postpaid under %s, reading nothing',
    async (way) => {
      mockAiCharging.mockReturnValue(charging({ way }));

      const error = await refusal(orgPeriodChargesView(ORG, 20, NOW));

      expect(error.details).toEqual({ reason: 'not_postpaid' });
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
      expect(mockChargeWithin).not.toHaveBeenCalled();
    }
  );
});

describe('the period', () => {
  it('is the subscription’s current period when it has one that has not ended', async () => {
    const from = new Date('2026-11-20T00:00:00.000Z');
    const to = new Date('2026-12-20T00:00:00.000Z');
    mockLoadSubscription.mockResolvedValue(subscription(from, to));

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.period).toEqual({ from, to, fromSubscription: true });
    expect(mockChargeWithin).toHaveBeenCalledWith(ORG, { from, to });
    // The rows are read under the same window as the total.
    expect(rowsQuery().values).toEqual(expect.arrayContaining([ORG, from, to]));
  });

  it('is this UTC calendar month, said not to be the subscription’s, when there is no subscription', async () => {
    const view = await orgPeriodChargesView(ORG, 20, NOW);

    const from = new Date('2026-12-01T00:00:00.000Z');
    const to = new Date('2027-01-01T00:00:00.000Z');
    expect(view.period).toEqual({ from, to, fromSubscription: false });
    expect(mockChargeWithin).toHaveBeenCalledWith(ORG, { from, to });
  });

  it('is the UTC month in the middle of a year too, and by UTC, not the local date', async () => {
    const view = await orgPeriodChargesView(ORG, 20, new Date('2026-06-30T23:59:59.000Z'));

    expect(view.period.from).toEqual(new Date('2026-06-01T00:00:00.000Z'));
    expect(view.period.to).toEqual(new Date('2026-07-01T00:00:00.000Z'));
  });

  it.each([
    [
      'its period has ended',
      new Date('2026-10-01T00:00:00.000Z'),
      new Date('2026-11-01T00:00:00.000Z'),
    ],
    ['its period ends exactly now', new Date('2026-11-09T12:00:00.000Z'), NOW],
  ])(
    'keeps the subscription’s period when %s: the renewal has not moved it on, and that period is the one invoiced',
    async (_name, start, end) => {
      mockLoadSubscription.mockResolvedValue(subscription(start, end));

      const view = await orgPeriodChargesView(ORG, 20, NOW);

      expect(view.period.fromSubscription).toBe(true);
      expect(view.period.from).toEqual(start);
      expect(view.period.to).toEqual(end);
    }
  );

  it('falls back to the UTC month once the subscription has ended: no invoice follows its last period', async () => {
    mockLoadSubscription.mockResolvedValue(
      subscription(
        new Date('2026-03-01T00:00:00.000Z'),
        new Date('2026-04-01T00:00:00.000Z'),
        'ENDED'
      )
    );

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.period.fromSubscription).toBe(false);
    expect(view.period.from).toEqual(new Date('2026-12-01T00:00:00.000Z'));
  });

  it.each([
    ['it has no period start', null, new Date('2027-01-01T00:00:00.000Z')],
    ['it has no period end', new Date('2026-12-01T00:00:00.000Z'), null],
  ])('falls back to the UTC month when %s', async (_name, start, end) => {
    mockLoadSubscription.mockResolvedValue(subscription(start, end));

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.period.fromSubscription).toBe(false);
    expect(view.period.from).toEqual(new Date('2026-12-01T00:00:00.000Z'));
  });
});

describe('the figure', () => {
  it('reports the period’s total in micros and rounds it once, half up, to minor units', async () => {
    // 18,734,480 micros of GBP is 1,873.448 pence: 1,873 invoiced.
    mockChargeWithin.mockResolvedValue(18_734_480n);

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.way).toBe('postpaid');
    expect(view.currency).toBe('gbp');
    expect(view.chargedMicros).toBe(18_734_480n);
    expect(view.chargedMinor).toBe(1_873n);
  });

  it.each([
    [4_999n, 0n],
    [5_000n, 1n],
    [14_999n, 1n],
    [15_000n, 2n],
  ])('rounds %s micros to %s pence, half up', async (micros, pence) => {
    mockChargeWithin.mockResolvedValue(micros);

    expect((await orgPeriodChargesView(ORG, 20, NOW)).chargedMinor).toBe(pence);
  });

  it('counts in the currency’s own minor unit', async () => {
    mockPostpaidCurrency.mockResolvedValue('jpy');
    mockChargeWithin.mockResolvedValue(2_500_000n);

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.currency).toBe('jpy');
    expect(view.chargedMinor).toBe(3n);
  });

  it('never reports a negative period total as money: reversals past the charges read as nothing owed', async () => {
    mockChargeWithin.mockResolvedValue(-40n);

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.chargedMinor).toBe(0n);
    expect(view.chargedMicros).toBe(-40n);
  });
});

describe('the recent charges', () => {
  it('asks for the newest entries, one more than the page, ordered newest first, with no pricing column', async () => {
    await orgPeriodChargesView(ORG, 5, NOW);

    const { text, values } = rowsQuery();
    expect(values[values.length - 1]).toBe(6);
    expect(text).toContain('ORDER BY e."occurredAt" DESC, e."id" DESC');
    expect(text).toContain('LIMIT');
    for (const column of ['markupBps', 'tierKey', 'ruleKey', 'costLogId', 'priceBookVersionId']) {
      expect(text).not.toContain(column);
    }
  });

  it('reads the rows under the same condition as the total, late charges included', async () => {
    await orgPeriodChargesView(ORG, 5, NOW);

    const { text } = rowsQuery();
    // `chargedWithin()` moves a late charge to the period it was written in
    // through a correlated EXISTS on the usage report; a bare occurredAt range
    // would list rows the total does not sum.
    expect(text).toContain('billing_usage_report');
    expect(text).toContain('EXISTS');
    expect(text).toContain(`e."kind" = 'USAGE'`);
  });

  it('turns each debit into a positive charge with the period’s total so far after it', async () => {
    mockChargeWithin.mockResolvedValue(100n);
    mockPrisma.$queryRaw.mockResolvedValue([
      usage('u3', -30n, { activityKey: 'summary' }),
      usage('u2', -20n),
      usage('u1', -10n, { operation: null }),
    ]);

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.charges.map((c) => [c.id, c.label, c.chargeMicros, c.periodSoFarMicros])).toEqual([
      ['u3', 'summary', 30n, 100n],
      ['u2', 'chat_turn', 20n, 70n],
      ['u1', 'usage', 10n, 50n],
    ]);
    expect(view.charges[0].occurredAt).toEqual(new Date('2026-12-05T10:00:00.000Z'));
    expect(view.more).toBe(false);
  });

  it('shows a reversed charge as a negative charge and raises the running total after it', async () => {
    mockChargeWithin.mockResolvedValue(60n);
    mockPrisma.$queryRaw.mockResolvedValue([usage('r1', 25n), usage('u1', -35n)]);

    const view = await orgPeriodChargesView(ORG, 20, NOW);

    expect(view.charges.map((c) => [c.chargeMicros, c.periodSoFarMicros])).toEqual([
      [-25n, 60n],
      [35n, 85n],
    ]);
  });

  it('keeps the page to its limit and says there are more, dropping the extra row', async () => {
    mockChargeWithin.mockResolvedValue(60n);
    mockPrisma.$queryRaw.mockResolvedValue([
      usage('u3', -30n),
      usage('u2', -20n),
      usage('u1', -10n),
    ]);

    const view = await orgPeriodChargesView(ORG, 2, NOW);

    expect(view.charges.map((c) => c.id)).toEqual(['u3', 'u2']);
    expect(view.more).toBe(true);
  });

  it('says there are no more when exactly the limit come back', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([usage('u2', -20n), usage('u1', -10n)]);

    const view = await orgPeriodChargesView(ORG, 2, NOW);

    expect(view.charges).toHaveLength(2);
    expect(view.more).toBe(false);
  });

  it('keeps the limit between one and the most a page may ask for', async () => {
    await orgPeriodChargesView(ORG, 0, NOW);
    await orgPeriodChargesView(ORG, 100_000, NOW);

    const takes = [0, 1].map((call) => rowsQuery(call).values.at(-1));
    expect(takes).toEqual([2, MAX_RECENT_CHARGES + 1]);
  });
});
