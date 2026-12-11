/**
 * A pack's payment reaching the balance (§144 t-1217): one lot per payment
 * on replay and reorder, the refund share and its rounding, `claw_back` and
 * `lot_only`, a lost dispute after a half refund, and the payment's status.
 *
 * The ledger's real arithmetic runs on the in-memory fake
 * (`tests/helpers/fake-billing-ledger.ts`), extended here with the payment
 * table and the lot's `paymentId`, unique as the migration makes it.
 *
 * @see lib/billing/balance/payments.ts
 * @see .context/billing/prepaid-balances.md#refunds-and-disputes
 */

import type { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeLedgerDb, type FakeLedgerDb } from '@/tests/helpers/fake-billing-ledger';

const fake = vi.hoisted(() => ({ db: null as FakeLedgerDb | null }));
vi.mock('@/lib/db/client', () => ({
  get prisma() {
    return fake.db?.client;
  },
}));
vi.mock('@/lib/tenancy/context', () => ({
  runAsOrg: (_orgId: string, fn: () => Promise<unknown>) => fn(),
}));

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', () => ({ aiCharging: mockAiCharging }));

const mockVersion = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({ publishedPriceBookVersion: mockVersion }));

const mockLogger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

import {
  lapsedShareMicros,
  nextStatus,
  planReversal,
  reconcilePayment,
  refundFailureMark,
  refundShareMicros,
} from '@/lib/billing/balance/payments';
import type { ProviderPayment } from '@/lib/billing/provider';

const ORG = 'org_pay';
const NOW = new Date('2026-12-07T12:00:00Z');
const M = 1_000_000n;
const LOT = 10n * M;

interface PaymentRowFake {
  id: string;
  orgId: string | null;
  provider: string;
  paymentRef: string | null;
  invoiceRef: string | null;
  packKey: string;
  priceBookVersionId: string;
  status: string;
  currency: string;
  expectedMinor: bigint;
  taxInclusive: boolean;
  amountMinor: bigint | null;
  taxMinor: bigint | null;
  refundedMinor: bigint;
  refundedMicros: bigint;
  dispute: string;
  disputeMicros: bigint | null;
  disputeAppliedAt: Date | null;
  paidAt: Date | null;
  refundFailedMicros: bigint | null;
  refundFailedMinor: bigint | null;
  refundFailedAt: Date | null;
  otherRefundMicros: bigint;
  topUp: boolean;
  savesPaymentMethod: boolean;
  createdAt: Date;
}

let db: FakeLedgerDb;
let rows: PaymentRowFake[];
/** lot id → payment id, as the lot's unique `paymentId` column. */
let lotPayment: Map<string, string>;
let tx: Prisma.TransactionClient;

function lotOf(paymentId: string) {
  for (const [lotId, pid] of lotPayment) {
    if (pid === paymentId) {
      const lot = db.lots.find((l) => l.id === lotId);
      return lot ? { id: lot.id, amountMicros: lot.amountMicros } : null;
    }
  }
  return null;
}

function buildTx(): Prisma.TransactionClient {
  const base = db.tx;
  const view = (row: PaymentRowFake) => ({ ...row, lot: lotOf(row.id) });
  const client = {
    ...base,
    billingLot: {
      ...base.billingLot,
      findUnique: async ({ where }: { where: { id: string } }) => {
        const lot = db.lots.find((l) => l.id === where.id);
        return lot ? { remainingMicros: lot.remainingMicros } : null;
      },
      create: async (args: { data: { paymentId?: string | null } & Record<string, unknown> }) => {
        const { paymentId, ...data } = args.data;
        if (paymentId != null && [...lotPayment.values()].includes(paymentId)) {
          throw new Error('Unique constraint failed on billing_lot.paymentId');
        }
        const made = await base.billingLot.create({ data });
        if (paymentId != null) lotPayment.set(made.id, paymentId);
        return made;
      },
    },
    billingPayment: {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; provider_paymentRef?: { provider: string; paymentRef: string } };
      }) => {
        const row = where.id
          ? rows.find((r) => r.id === where.id)
          : rows.find(
              (r) =>
                r.provider === where.provider_paymentRef?.provider &&
                r.paymentRef === where.provider_paymentRef.paymentRef
            );
        return row ? view(row) : null;
      },
      update: async ({ where, data }: { where: { id: string }; data: Partial<PaymentRowFake> }) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) throw new Error('no payment');
        Object.assign(row, data);
        return row;
      },
    },
  };
  return client as unknown as Prisma.TransactionClient;
}

function addPayment(over: Partial<PaymentRowFake> = {}): PaymentRowFake {
  const row: PaymentRowFake = {
    id: `pay_${rows.length + 1}`,
    orgId: ORG,
    provider: 'fake',
    paymentRef: null,
    invoiceRef: null,
    packKey: 'pack_10',
    priceBookVersionId: 'ver_1',
    status: 'PENDING',
    currency: 'gbp',
    expectedMinor: 1000n,
    taxInclusive: false,
    amountMinor: null,
    taxMinor: null,
    refundedMinor: 0n,
    refundedMicros: 0n,
    dispute: 'NONE',
    disputeMicros: null,
    disputeAppliedAt: null,
    paidAt: null,
    refundFailedMicros: null,
    refundFailedMinor: null,
    refundFailedAt: null,
    otherRefundMicros: 0n,
    topUp: false,
    savesPaymentMethod: false,
    createdAt: new Date('2026-12-07T11:00:00Z'),
    ...over,
  };
  rows.push(row);
  return row;
}

function provider(row: PaymentRowFake, over: Partial<ProviderPayment> = {}): ProviderPayment {
  return {
    ref: 'pi_1',
    customerRef: 'cus_1',
    orgId: ORG,
    purchaseId: row.id,
    status: 'paid',
    currency: 'gbp',
    amountMinor: 1000n,
    taxMinor: 200n,
    refundedMinor: 0n,
    dispute: 'none',
    invoiceRef: 'in_1',
    ...over,
  };
}

function reconcile(payment: ProviderPayment, now = NOW) {
  return reconcilePayment(tx, { orgId: ORG, providerKey: 'fake', payment, now });
}

function balance(): bigint {
  return db.accounts.get(ORG)?.balanceMicros ?? 0n;
}

function entriesOf(kind: string) {
  return db.entries.filter((e) => e.kind === kind);
}

/** Balance is the entries' sum, and no lot is negative, after every step. */
function expectInvariants(): void {
  const state = db.invariants(ORG);
  expect(state.balance).toBe(state.entrySum);
  expect(state.anyLotNegative).toBe(false);
  if (state.balance >= 0n) expect(state.lotRemainder).toBe(state.balance);
  else expect(state.anyLotLeft).toBe(false);
}

beforeEach(() => {
  vi.clearAllMocks();
  db = createFakeLedgerDb({ orgs: [ORG] });
  rows = [];
  lotPayment = new Map();
  tx = buildTx();
  fake.db = db;
  mockAiCharging.mockReturnValue({ refundRule: 'claw_back' });
  mockVersion.mockResolvedValue({
    id: 'ver_1',
    content: {
      packs: [
        {
          key: 'pack_10',
          expiresAfterDays: 30,
          prices: {
            gbp: { micros: LOT, priceMinor: 1000n, taxInclusive: false, taxAt: 'purchase' },
          },
        },
      ],
    },
  });
});

describe('refundShareMicros', () => {
  it('is the lot times refunded over paid', () => {
    expect(refundShareMicros(LOT, 250n, 1000n)).toBe(2_500_000n);
  });

  it('rounds half up to a micro', () => {
    // 7 × 1 / 2 = 3.5 → 4; 7 × 1 / 3 = 2.33 → 2; 5 × 2 / 3 = 3.33 → 3; 5 × 1 / 6 = 0.83 → 1
    expect(refundShareMicros(7n, 1n, 2n)).toBe(4n);
    expect(refundShareMicros(7n, 1n, 3n)).toBe(2n);
    expect(refundShareMicros(5n, 2n, 3n)).toBe(3n);
    expect(refundShareMicros(5n, 1n, 6n)).toBe(1n);
  });

  it('is the whole lot once refunded in full or more', () => {
    expect(refundShareMicros(7n, 3n, 3n)).toBe(7n);
    expect(refundShareMicros(7n, 4n, 3n)).toBe(7n);
  });

  it('is nothing with nothing refunded or nothing paid', () => {
    expect(refundShareMicros(LOT, 0n, 1000n)).toBe(0n);
    expect(refundShareMicros(LOT, 10n, 0n)).toBe(0n);
  });
});

describe('planReversal', () => {
  const fresh = { lotMicros: LOT, refundedMicros: 0n, disputeMicros: null };

  it('takes the new share less what earlier refunds accounted for', () => {
    const plan = planReversal(
      { ...fresh, refundedMicros: 2_500_000n },
      { refundedMinor: 600n, amountMinor: 1000n, dispute: 'none' }
    );
    expect(plan).toEqual({ refundMicros: 3_500_000n, disputeMicros: 0n, appliesDispute: false });
  });

  it('takes nothing for a refund already accounted for', () => {
    expect(
      planReversal(
        { ...fresh, refundedMicros: 2_500_000n },
        { refundedMinor: 250n, amountMinor: 1000n, dispute: 'none' }
      ).refundMicros
    ).toBe(0n);
  });

  it('a lost dispute after half refunded takes the other half', () => {
    expect(
      planReversal(
        { ...fresh, refundedMicros: 5_000_000n },
        { refundedMinor: 500n, amountMinor: 1000n, dispute: 'lost' }
      )
    ).toEqual({ refundMicros: 0n, disputeMicros: 5_000_000n, appliesDispute: true });
  });

  it('a lost dispute on a fully refunded payment takes nothing more', () => {
    expect(
      planReversal(
        { ...fresh, refundedMicros: LOT },
        { refundedMinor: 1000n, amountMinor: 1000n, dispute: 'lost' }
      )
    ).toEqual({ refundMicros: 0n, disputeMicros: 0n, appliesDispute: true });
  });

  it('a refund after a lost dispute was applied takes nothing', () => {
    expect(
      planReversal(
        { lotMicros: LOT, refundedMicros: 0n, disputeMicros: LOT },
        { refundedMinor: 500n, amountMinor: 1000n, dispute: 'lost' }
      )
    ).toEqual({ refundMicros: 0n, disputeMicros: 0n, appliesDispute: false });
  });

  it.each(['open', 'won', 'none'] as const)('a dispute %s changes nothing', (dispute) => {
    expect(planReversal(fresh, { refundedMinor: 0n, amountMinor: 1000n, dispute })).toEqual({
      refundMicros: 0n,
      disputeMicros: 0n,
      appliesDispute: false,
    });
  });
});

describe('nextStatus', () => {
  const paid = { status: 'paid' as const, amountMinor: 1000n };

  it('is PAID with its lot, REFUNDED once refunded in full', () => {
    expect(nextStatus('PENDING', true, paid, 999n)).toBe('PAID');
    expect(nextStatus('PAID', true, paid, 1000n)).toBe('REFUNDED');
  });

  it('follows the provider before the lot: failed fails, pending lifts a failed one back', () => {
    expect(nextStatus('PENDING', false, { status: 'failed', amountMinor: 0n }, 0n)).toBe('FAILED');
    expect(nextStatus('FAILED', false, { status: 'pending', amountMinor: 0n }, 0n)).toBe('PENDING');
  });

  it('keeps a top-up waiting for its cardholder until it is paid', () => {
    expect(nextStatus('NEEDS_CUSTOMER', false, { status: 'failed', amountMinor: 0n }, 0n)).toBe(
      'NEEDS_CUSTOMER'
    );
  });
});

describe('reconcilePayment', () => {
  it('makes one lot with the money value, expiry, tax and invoice, and fixes the currency', async () => {
    const row = addPayment();
    const result = await reconcile(provider(row));

    expect(result).toMatchObject({ outcome: 'applied', paymentId: row.id, status: 'PAID' });
    expect(db.lots).toHaveLength(1);
    const lot = db.lots[0];
    expect(lot).toMatchObject({
      kind: 'PURCHASE',
      amountMicros: LOT,
      remainingMicros: LOT,
      moneyValueMinor: 1000n,
      currency: 'gbp',
      priceBookVersionId: 'ver_1',
      expiresAt: new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
    });
    expect(lotPayment.get(lot.id)).toBe(row.id);
    expect(result.lotId).toBe(lot.id);
    expect(entriesOf('PURCHASE')).toEqual([
      expect.objectContaining({ amountMicros: LOT, lotId: lot.id, reason: 'payment pi_1' }),
    ]);
    expect(row).toMatchObject({
      status: 'PAID',
      paymentRef: 'pi_1',
      amountMinor: 1000n,
      taxMinor: 200n,
      invoiceRef: 'in_1',
      paidAt: NOW,
    });
    expect(db.accounts.get(ORG)?.currency).toBe('gbp');
    expect(result.movedMicros).toBe(LOT);
    expectInvariants();
  });

  it('makes no second lot on a replay or a second event', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    const again = await reconcile(provider(row));

    expect(again.outcome).toBe('unchanged');
    expect(again.lotId).toBeNull();
    expect(again.movedMicros).toBe(0n);
    expect(db.lots).toHaveLength(1);
    expect(balance()).toBe(LOT);
  });

  it('a refund’s event arriving first applies the payment and the refund together', async () => {
    const row = addPayment();
    const result = await reconcile(provider(row, { refundedMinor: 800n }));

    expect(db.lots).toHaveLength(1);
    expect(db.lots[0].remainingMicros).toBe(2_000_000n);
    expect(balance()).toBe(2_000_000n);
    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-8_000_000n]);
    expect(result.reversedMicros).toBe(8_000_000n);
    expect(row.refundedMicros).toBe(8_000_000n);
    expectInvariants();
  });

  it('finds the payment by its reference when the provider carries no purchase id', async () => {
    const row = addPayment({ paymentRef: 'pi_1' });
    const result = await reconcile(provider(row, { purchaseId: null }));
    expect(result.paymentId).toBe(row.id);
    expect(db.lots).toHaveLength(1);
  });

  it('partial refunds sum to the lot exactly, rounding each share half up', async () => {
    // A 7-micro lot paid 3 minor: 1 of 3 is 2.33 → 2; 2 of 3 is 4.67 → 5 (3 more); all → 7 (2 more).
    mockVersion.mockResolvedValue({
      id: 'ver_1',
      content: {
        packs: [
          {
            key: 'pack_10',
            expiresAfterDays: null,
            prices: {
              gbp: { micros: 7n, priceMinor: 3n, taxInclusive: false, taxAt: 'purchase' },
            },
          },
        ],
      },
    });
    const row = addPayment({ expectedMinor: 3n });
    const paid = provider(row, { amountMinor: 3n, taxMinor: 0n });
    await reconcile(paid);
    await reconcile({ ...paid, refundedMinor: 1n });
    await reconcile({ ...paid, refundedMinor: 2n });
    await reconcile({ ...paid, refundedMinor: 3n });

    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-2n, -3n, -2n]);
    expect(db.lots[0].expiresAt).toBeNull();
    expect(balance()).toBe(0n);
    expect(row.status).toBe('REFUNDED');
    expectInvariants();
  });

  it('claw_back takes past what the lot has left from the other lots, then below zero', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    // Spend 3 of the 10, and hold a grant of 1 that a refund can draw on.
    await db.tx.billingLot.update({
      where: { id: db.lots[0].id },
      data: { remainingMicros: 7n * M },
    });
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = 7n * M;
    db.entries.push({ ...db.entries[0], id: 'spend', kind: 'USAGE', amountMicros: -3n * M });
    await db.tx.billingLot.create({
      data: { kind: 'GRANT', amountMicros: M, remainingMicros: M, orgId: ORG },
    });
    db.entries.push({ ...db.entries[0], id: 'grant', kind: 'GRANT', amountMicros: M, lotId: null });
    account.balanceMicros = 8n * M;

    await reconcile(provider(row, { refundedMinor: 1000n }));

    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-7n * M, -M, -2n * M]);
    expect(balance()).toBe(-2n * M);
    expectInvariants();
  });

  it('lot_only takes only what the lot has left, and a later refund does not take the rest', async () => {
    mockAiCharging.mockReturnValue({ refundRule: 'lot_only' });
    const row = addPayment();
    await reconcile(provider(row));
    await db.tx.billingLot.update({
      where: { id: db.lots[0].id },
      data: { remainingMicros: 2n * M },
    });
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = 2n * M;
    db.entries.push({ ...db.entries[0], id: 'spend', kind: 'USAGE', amountMicros: -8n * M });

    await reconcile(provider(row, { refundedMinor: 500n }));
    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-2n * M]);
    expect(row.refundedMicros).toBe(5n * M);
    await reconcile(provider(row, { refundedMinor: 500n }));
    expect(entriesOf('REFUND')).toHaveLength(1);
    expect(balance()).toBe(0n);
    expectInvariants();
  });

  it('a lost dispute after a half refund takes the other half, once, by claw_back under lot_only', async () => {
    mockAiCharging.mockReturnValue({ refundRule: 'lot_only' });
    const row = addPayment();
    await reconcile(provider(row));
    await reconcile(provider(row, { refundedMinor: 500n }));
    const lost = await reconcile(provider(row, { refundedMinor: 500n, dispute: 'lost' }));
    await reconcile(provider(row, { refundedMinor: 500n, dispute: 'lost' }));

    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-5n * M]);
    expect(entriesOf('DISPUTE').map((e) => e.amountMicros)).toEqual([-5n * M]);
    expect(lost.reversedMicros).toBe(5n * M);
    expect(row).toMatchObject({ dispute: 'LOST', disputeMicros: 5n * M, disputeAppliedAt: NOW });
    expect(balance()).toBe(0n);
    expectInvariants();
  });

  it('a lost dispute is clawed back past the lot even under lot_only', async () => {
    mockAiCharging.mockReturnValue({ refundRule: 'lot_only' });
    const row = addPayment();
    await reconcile(provider(row));
    await db.tx.billingLot.update({ where: { id: db.lots[0].id }, data: { remainingMicros: 0n } });
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = 0n;
    db.entries.push({ ...db.entries[0], id: 'spend', kind: 'USAGE', amountMicros: -LOT });

    await reconcile(provider(row, { dispute: 'lost' }));
    expect(entriesOf('DISPUTE').map((e) => e.amountMicros)).toEqual([-LOT]);
    expect(balance()).toBe(-LOT);
    expectInvariants();
  });

  it('records a dispute opened and won without moving the balance', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    const opened = await reconcile(provider(row, { dispute: 'open' }));
    expect(opened.outcome).toBe('applied');
    expect(row.dispute).toBe('OPEN');
    await reconcile(provider(row, { dispute: 'won' }));
    expect(row.dispute).toBe('WON');
    expect(balance()).toBe(LOT);
    expect(entriesOf('DISPUTE')).toHaveLength(0);
  });

  it('fails a payment the provider failed, and makes no lot', async () => {
    const row = addPayment();
    const result = await reconcile(provider(row, { status: 'failed' }));
    expect(result).toMatchObject({ outcome: 'applied', status: 'FAILED', lotId: null });
    expect(db.lots).toHaveLength(0);
    expect(row.amountMinor).toBeNull();
  });

  it('lifts one failed as abandoned back to PENDING, and credits it once paid', async () => {
    const row = addPayment({ status: 'FAILED' });
    await reconcile(provider(row, { status: 'pending' }));
    expect(row.status).toBe('PENDING');
    await reconcile(provider(row));
    expect(row.status).toBe('PAID');
    expect(db.lots).toHaveLength(1);
  });

  it('keeps a paid pack paid when the provider later reports it failed, and warns', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    await reconcile(provider(row, { status: 'failed' }));
    expect(row.status).toBe('PAID');
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('reports a paid pack’s payment as failed'),
      expect.any(Object)
    );
  });

  it('logs a paid amount that differs from the price and still makes the lot from the pack', async () => {
    const row = addPayment({ taxInclusive: true, expectedMinor: 1200n });
    await reconcile(provider(row, { amountMinor: 900n, taxMinor: 200n }));
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('price other than'),
      expect.objectContaining({ expectedMinor: '1200', paidMinor: '1100' })
    );
    expect(db.lots[0]).toMatchObject({ amountMicros: LOT, moneyValueMinor: 900n });
  });

  it('compares an inclusive price with the amount and its tax', async () => {
    const row = addPayment({ taxInclusive: true, expectedMinor: 1200n });
    await reconcile(provider(row, { amountMinor: 1000n, taxMinor: 200n }));
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('logs a paid currency other than the one sold, and an account in another currency', async () => {
    await reconcile(provider(addPayment()));
    const row = addPayment({ currency: 'eur' });
    mockVersion.mockResolvedValue({
      id: 'ver_1',
      content: {
        packs: [
          {
            key: 'pack_10',
            expiresAfterDays: null,
            prices: {
              eur: { micros: LOT, priceMinor: 1000n, taxInclusive: false, taxAt: 'purchase' },
            },
          },
        ],
      },
    });
    await reconcile(provider(row, { ref: 'pi_2', currency: 'usd' }));
    const messages = mockLogger.error.mock.calls.map((call) => String(call[0]));
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('currency other than the one sold'),
        expect.stringContaining('currency other than the account’s'),
      ])
    );
    expect(db.accounts.get(ORG)?.currency).toBe('gbp');
  });

  it('throws when the payment’s version no longer holds its pack', async () => {
    mockVersion.mockResolvedValue(null);
    await expect(reconcile(provider(addPayment()))).rejects.toThrow(/does not hold/);
  });

  it('answers no_payment for a payment the platform did not start', async () => {
    const result = await reconcile(provider(addPayment(), { purchaseId: 'unknown', ref: 'pi_x' }));
    expect(result.outcome).toBe('no_payment');
    expect(db.lots).toHaveLength(0);
  });

  it('ignores a purchase id of another provider’s payment', async () => {
    const row = addPayment({ provider: 'other' });
    expect((await reconcile(provider(row))).outcome).toBe('no_payment');
  });

  it('refuses a payment whose metadata names another org', async () => {
    const result = await reconcile(provider(addPayment(), { orgId: 'org_other' }));
    expect(result.outcome).toBe('not_applied');
    expect(db.lots).toHaveLength(0);
  });

  it('refuses a payment row that belongs to another org', async () => {
    const row = addPayment({ orgId: 'org_other' });
    const result = await reconcile(provider(row, { orgId: null }));
    expect(result.outcome).toBe('not_applied');
  });

  it('caps a refund reported above what was paid', async () => {
    const row = addPayment();
    await reconcile(provider(row, { refundedMinor: 5000n }));
    expect(row.refundedMinor).toBe(1000n);
    expect(row.status).toBe('REFUNDED');
    expect(balance()).toBe(0n);
  });

  it('treats a charging choice withdrawn after the sale as claw_back', async () => {
    mockAiCharging.mockReturnValue(null);
    const row = addPayment();
    await reconcile(provider(row));
    await db.tx.billingLot.update({ where: { id: db.lots[0].id }, data: { remainingMicros: 0n } });
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = 0n;
    db.entries.push({ ...db.entries[0], id: 'spend', kind: 'USAGE', amountMicros: -LOT });
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(balance()).toBe(-LOT);
  });
});

describe('reconcilePayment and automatic top-up (§144 t-1218)', () => {
  const PAUSED_AT = new Date('2026-12-07T10:00:00Z');

  /** The org's account, on and paused since `pausedAt`. */
  function pausedAccount(pausedAt: Date | null = PAUSED_AT) {
    db.accounts.set(ORG, {
      id: 'acc_1',
      orgId: ORG,
      currency: 'gbp',
      balanceMicros: 0n,
      chargedThrough: NOW,
      topUpEnabled: true,
      topUpPausedAt: pausedAt,
    } as never);
    return db.accounts.get(ORG) as unknown as { topUpPausedAt: Date | null };
  }

  it('resumes top-up when a pack whose checkout saved the card is paid after the pause began', async () => {
    const account = pausedAccount();
    const row = addPayment({ savesPaymentMethod: true });

    await reconcile(provider(row));

    expect(account.topUpPausedAt).toBeNull();
    expect(mockLogger.info).toHaveBeenCalledWith(
      'billing: a pack bought with the card saved resumes automatic top-up',
      { orgId: ORG }
    );
  });

  it('does not resume for a pack whose checkout did not save the card', async () => {
    const account = pausedAccount();
    const row = addPayment({ savesPaymentMethod: false });

    await reconcile(provider(row));

    expect(account.topUpPausedAt).toEqual(PAUSED_AT);
  });

  it('does not resume for a saving checkout made before the pause (a card since declined)', async () => {
    const account = pausedAccount(new Date('2026-12-07T11:30:00Z'));
    const row = addPayment({ savesPaymentMethod: true });

    await reconcile(provider(row));

    expect(account.topUpPausedAt).toEqual(new Date('2026-12-07T11:30:00Z'));
  });

  it('does not resume on a paid top-up, only on a pack bought through checkout', async () => {
    const account = pausedAccount();
    const row = addPayment({ topUp: true, savesPaymentMethod: true });

    await reconcile(provider(row));

    expect(account.topUpPausedAt).toEqual(PAUSED_AT);
  });

  it('keeps a top-up waiting for its cardholder, and its reference, when the first attempt is reported failed', async () => {
    const row = addPayment({ topUp: true, status: 'NEEDS_CUSTOMER', paymentRef: 'pi_first' });

    await reconcile(provider(row, { ref: 'pi_other', status: 'failed' }));

    expect(row.status).toBe('NEEDS_CUSTOMER');
    expect(row.paymentRef).toBe('pi_first');
    expect(db.lots).toHaveLength(0);
  });

  it('credits a top-up waiting for its cardholder once its payment succeeds, under the reference paid', async () => {
    const row = addPayment({ topUp: true, status: 'NEEDS_CUSTOMER', paymentRef: 'pi_first' });

    await reconcile(provider(row, { ref: 'pi_paid' }));

    expect(row.status).toBe('PAID');
    expect(row.paymentRef).toBe('pi_paid');
    expect(balance()).toBe(LOT);
    expectInvariants();
  });

  it('leaves a top-up whose answer the job has not recorded to the job: a failure event changes nothing (review round 1)', async () => {
    const account = pausedAccount(null);
    const row = addPayment({ topUp: true, status: 'PENDING', paymentRef: null });

    const result = await reconcile(provider(row, { status: 'failed' }));

    expect(result).toMatchObject({ outcome: 'unchanged', paymentId: row.id, status: 'PENDING' });
    expect(row.status).toBe('PENDING');
    expect(row.paymentRef).toBeNull();
    expect(account.topUpPausedAt).toBeNull();
  });

  it('still credits a top-up paid before the job recorded its answer', async () => {
    const row = addPayment({ topUp: true, status: 'PENDING', paymentRef: null });

    await reconcile(provider(row));

    expect(row.status).toBe('PAID');
    expect(balance()).toBe(LOT);
  });

  it('pauses top-up when the provider fails a top-up the job recorded as pending (review round 1)', async () => {
    const account = pausedAccount(null);
    const row = addPayment({ topUp: true, status: 'PENDING', paymentRef: 'pi_1' });

    await reconcile(provider(row, { status: 'failed' }));

    expect(row.status).toBe('FAILED');
    expect(account.topUpPausedAt).toEqual(NOW);
  });

  it('does not pause when a pack (not a top-up) fails', async () => {
    const account = pausedAccount(null);
    const row = addPayment({ status: 'PENDING', paymentRef: 'pi_1' });

    await reconcile(provider(row, { status: 'failed' }));

    expect(row.status).toBe('FAILED');
    expect(account.topUpPausedAt).toBeNull();
  });

  it('never lifts a failed top-up back to PENDING, so two cannot be in flight (review round 2)', async () => {
    const row = addPayment({ topUp: true, status: 'FAILED', paymentRef: 'pi_1' });

    await reconcile(provider(row, { status: 'pending' }));

    expect(row.status).toBe('FAILED');
  });
});

describe('reconcilePayment: credits that expired unused (§144 t-1231)', () => {
  const DAY = 24 * 60 * 60 * 1000;
  /** Thirty-one days after the first pack is paid: its thirty-day lot has lapsed. */
  const LAPSED = new Date(NOW.getTime() + 31 * DAY);

  /** A second pack, bought twenty days on, so its lot is still live at {@link LAPSED}. */
  async function buySecondPack() {
    const second = addPayment();
    await reconcile(
      provider(second, { ref: 'pi_2', invoiceRef: 'in_2' }),
      new Date(NOW.getTime() + 20 * DAY)
    );
    return second;
  }

  function lotRemaining(index: number): bigint {
    return db.lots[index].remainingMicros;
  }

  it('a pack refunded in full after its lot lapsed unused leaves the other lot untouched', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    await buySecondPack();

    await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

    expect(entriesOf('EXPIRY').map((e) => e.amountMicros)).toEqual([-LOT]);
    expect(entriesOf('REFUND')).toHaveLength(0);
    expect(lotRemaining(1)).toBe(LOT);
    expect(balance()).toBe(LOT);
    expect(row).toMatchObject({ status: 'REFUNDED', refundedMicros: LOT });
    expectInvariants();
  });

  /** Spend `micros` of the first pack's lot, as a debit would before it lapses. */
  function spendFromFirstLot(micros: bigint, at = NOW) {
    const lot = db.lots[0];
    lot.remainingMicros -= micros;
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros -= micros;
    db.entries.push({
      ...db.entries[0],
      id: `spend_${db.entries.length}`,
      kind: 'USAGE',
      amountMicros: -micros,
      lotId: lot.id,
      occurredAt: at,
    });
  }

  function taken(kind: 'REFUND' | 'DISPUTE'): bigint {
    return entriesOf(kind).reduce((sum, e) => sum - e.amountMicros, 0n);
  }

  describe.each(['claw_back', 'lot_only'] as const)('under %s', (refundRule) => {
    beforeEach(() => {
      mockAiCharging.mockReturnValue({ refundRule });
    });

    it('a pack lapsed unused and refunded in full takes nothing', async () => {
      const row = addPayment();
      await reconcile(provider(row));
      await buySecondPack();

      const done = await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

      expect(entriesOf('REFUND')).toHaveLength(0);
      expect(done).toMatchObject({ outcome: 'applied', reversedMicros: 0n });
      expect(lotRemaining(1)).toBe(LOT);
      expect(balance()).toBe(LOT);
      expect(row).toMatchObject({ status: 'REFUNDED', refundedMicros: LOT });
      expectInvariants();
    });

    it('a pack lapsed unused and refunded in parts takes nothing, and its shares sum to the lot', async () => {
      const row = addPayment();
      await reconcile(provider(row));
      await buySecondPack();

      await reconcile(provider(row, { refundedMinor: 300n }), LAPSED);
      expect(row.refundedMicros).toBe(3n * M);
      await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

      expect(entriesOf('REFUND')).toHaveLength(0);
      expect(lotRemaining(1)).toBe(LOT);
      expect(balance()).toBe(LOT);
      expect(row).toMatchObject({ status: 'REFUNDED', refundedMicros: LOT });
      expectInvariants();
    });

    it('a pack lapsed unused and lost in dispute takes nothing, and accounts for the lot', async () => {
      const row = addPayment();
      await reconcile(provider(row));
      await buySecondPack();

      const lost = await reconcile(provider(row, { dispute: 'lost' }), LAPSED);

      expect(entriesOf('DISPUTE')).toHaveLength(0);
      expect(lost.reversedMicros).toBe(0n);
      expect(row).toMatchObject({ dispute: 'LOST', disputeMicros: LOT, refundedMicros: 0n });
      expect(lotRemaining(1)).toBe(LOT);
      expect(balance()).toBe(LOT);
      expectInvariants();
    });
  });

  it('a pack spent in part and lapsed in part, refunded in full, claws back the spent part alone', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(4n * M);
    await buySecondPack();

    const done = await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

    expect(entriesOf('EXPIRY').map((e) => e.amountMicros)).toEqual([-6n * M]);
    expect(entriesOf('REFUND').map((e) => [e.amountMicros, e.lotId])).toEqual([
      [-4n * M, db.lots[1].id],
    ]);
    expect(done.reversedMicros).toBe(4n * M);
    expect(lotRemaining(1)).toBe(6n * M);
    expect(row.refundedMicros).toBe(LOT);
    expectInvariants();
  });

  it('a pack spent in part and lapsed in part takes nothing more under lot_only', async () => {
    mockAiCharging.mockReturnValue({ refundRule: 'lot_only' });
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(4n * M);
    await buySecondPack();

    await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

    expect(entriesOf('REFUND')).toHaveLength(0);
    expect(lotRemaining(1)).toBe(LOT);
    expect(row.refundedMicros).toBe(LOT);
    expectInvariants();
  });

  it('partial refunds of a part-spent, part-lapsed lot take the spent part first and sum to a full refund, rounding half up', async () => {
    // A 7-micro lot paid 3 minor; 3 spent, 4 lapsed. Shares 2, 3, 2 (as
    // t-1217's rounding test). Spent first: 2 taken; then 1 (the spent part's
    // last) and 2 lapsed; then 2 lapsed. 3 in all, as one full refund takes.
    mockVersion.mockResolvedValue({
      id: 'ver_1',
      content: {
        packs: [
          {
            key: 'pack_10',
            expiresAfterDays: 30,
            prices: { gbp: { micros: 7n, priceMinor: 3n, taxInclusive: false, taxAt: 'purchase' } },
          },
        ],
      },
    });
    const row = addPayment({ expectedMinor: 3n });
    const paid = provider(row, { amountMinor: 3n, taxMinor: 0n });
    await reconcile(paid);
    spendFromFirstLot(3n);
    const second = addPayment({ expectedMinor: 3n });
    await reconcile(
      provider(second, { ref: 'pi_2', amountMinor: 3n, taxMinor: 0n }),
      new Date(NOW.getTime() + 20 * DAY)
    );

    await reconcile({ ...paid, refundedMinor: 1n }, LAPSED);
    await reconcile({ ...paid, refundedMinor: 2n }, LAPSED);
    await reconcile({ ...paid, refundedMinor: 3n }, LAPSED);

    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-2n, -1n]);
    expect(taken('REFUND')).toBe(3n);
    expect(lotRemaining(1)).toBe(4n);
    expect(row).toMatchObject({ status: 'REFUNDED', refundedMicros: 7n });
    expectInvariants();
  });

  it('a lost dispute on a part-spent, part-lapsed lot claws back the spent part alone, even under lot_only', async () => {
    mockAiCharging.mockReturnValue({ refundRule: 'lot_only' });
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(4n * M);
    await buySecondPack();

    await reconcile(provider(row, { dispute: 'lost' }), LAPSED);
    await reconcile(provider(row, { dispute: 'lost' }), LAPSED);

    expect(entriesOf('DISPUTE').map((e) => e.amountMicros)).toEqual([-4n * M]);
    expect(row.disputeMicros).toBe(LOT);
    expect(lotRemaining(1)).toBe(6n * M);
    expectInvariants();
  });

  it('a lost dispute after a half refund of a part-spent, part-lapsed lot takes the spent part once in all', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(4n * M);
    await buySecondPack();

    await reconcile(provider(row, { refundedMinor: 500n }), LAPSED);
    await reconcile(provider(row, { refundedMinor: 500n, dispute: 'lost' }), LAPSED);

    expect(taken('REFUND')).toBe(4n * M);
    expect(taken('DISPUTE')).toBe(0n);
    expect(row).toMatchObject({ refundedMicros: 5n * M, disputeMicros: 5n * M });
    expect(lotRemaining(1)).toBe(6n * M);
    expectInvariants();
  });

  it('a lost dispute on a fully spent lot that then lapsed is clawed back whole', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(LOT);
    await buySecondPack();

    await reconcile(provider(row, { dispute: 'lost' }), LAPSED);

    expect(entriesOf('EXPIRY')).toHaveLength(0);
    expect(entriesOf('DISPUTE').map((e) => e.amountMicros)).toEqual([-LOT]);
    expect(lotRemaining(1)).toBe(0n);
    expectInvariants();
  });

  it('a refund before expiry takes from the lot as today, and the rest after the lapse takes nothing', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    await buySecondPack();

    await reconcile(provider(row, { refundedMinor: 500n }), new Date(NOW.getTime() + DAY));
    expect(entriesOf('REFUND').map((e) => [e.amountMicros, e.lotId])).toEqual([
      [-5n * M, db.lots[0].id],
    ]);
    await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

    expect(entriesOf('EXPIRY').map((e) => e.amountMicros)).toEqual([-5n * M]);
    expect(entriesOf('REFUND')).toHaveLength(1);
    expect(lotRemaining(1)).toBe(LOT);
    expect(row.refundedMicros).toBe(LOT);
    expectInvariants();
  });

  it('a refund in full before expiry is as today, and the lapse that never comes changes nothing', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(4n * M);
    await buySecondPack();

    await reconcile(provider(row, { refundedMinor: 1000n }), new Date(NOW.getTime() + DAY));
    await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

    expect(entriesOf('REFUND').map((e) => [e.amountMicros, e.lotId])).toEqual([
      [-6n * M, db.lots[0].id],
      [-4n * M, db.lots[1].id],
    ]);
    expect(entriesOf('EXPIRY')).toHaveLength(0);
    expectInvariants();
  });

  it('replayed and reordered events after a lapse write nothing twice', async () => {
    const row = addPayment();
    await reconcile(provider(row));
    spendFromFirstLot(4n * M);
    await buySecondPack();

    // The full refund's event, then a stale partial one, then each replayed.
    await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);
    const stale = await reconcile(provider(row, { refundedMinor: 300n }), LAPSED);
    const replay = await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);
    const again = await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);
    await reconcile(provider(row, { refundedMinor: 1000n, dispute: 'lost' }), LAPSED);
    await reconcile(provider(row, { refundedMinor: 1000n, dispute: 'lost' }), LAPSED);

    expect(stale.reversedMicros).toBe(0n);
    expect(replay.reversedMicros).toBe(0n);
    expect(again).toMatchObject({ outcome: 'unchanged', reversedMicros: 0n });
    expect(entriesOf('EXPIRY')).toHaveLength(1);
    expect(taken('REFUND')).toBe(4n * M);
    expect(entriesOf('DISPUTE')).toHaveLength(0);
    expect(row).toMatchObject({ refundedMicros: LOT, disputeMicros: 0n });
    expectInvariants();
  });

  it('a refund event arriving after the lapse but before the payment’s own makes the lot and refunds it as before', async () => {
    // The lot is made by this reconcile, so nothing of it has lapsed.
    const row = addPayment();
    await reconcile(provider(row, { refundedMinor: 1000n }), LAPSED);

    expect(entriesOf('EXPIRY')).toHaveLength(0);
    expect(taken('REFUND')).toBe(LOT);
    expect(balance()).toBe(0n);
    expectInvariants();
  });
});

describe('lapsedShareMicros', () => {
  it('excuses nothing for a lot that has not lapsed, or a share of nothing', () => {
    expect(lapsedShareMicros(10n, 0n, 0n, 10n)).toBe(0n);
    expect(lapsedShareMicros(10n, 6n, 0n, 0n)).toBe(0n);
  });

  it('falls on the spent part first and the lapsed part last', () => {
    // 10 bought, 4 spent, 6 lapsed.
    expect(lapsedShareMicros(10n, 6n, 0n, 3n)).toBe(0n);
    expect(lapsedShareMicros(10n, 6n, 3n, 3n)).toBe(2n);
    expect(lapsedShareMicros(10n, 6n, 6n, 4n)).toBe(4n);
    expect(lapsedShareMicros(10n, 6n, 0n, 10n)).toBe(6n);
  });

  it('never excuses more than the share, nor past the lot', () => {
    expect(lapsedShareMicros(10n, 10n, 0n, 4n)).toBe(4n);
    expect(lapsedShareMicros(10n, 12n, 8n, 2n)).toBe(2n);
    expect(lapsedShareMicros(10n, 6n, 10n, 0n)).toBe(0n);
  });
});

describe('reconcilePayment: a refund that fails at the provider (§144 t-1232)', () => {
  const LATER = new Date('2026-12-08T09:00:00Z');
  const LATEST = new Date('2026-12-09T09:00:00Z');

  /** A paid pack refunded `refundedMinor` of 1,000: the share is taken. */
  async function refunded(refundedMinor: bigint) {
    const row = addPayment();
    await reconcile(provider(row));
    await reconcile(provider(row, { refundedMinor }));
    return row;
  }

  function ledgerSnapshot() {
    return { entries: db.entries.length, balance: balance(), lot: db.lots[0].remainingMicros };
  }

  it('a refund that succeeds marks nothing', async () => {
    const row = await refunded(400n);
    await reconcile(provider(row, { refundedMinor: 400n, refundFailedMinor: 0n }));

    expect(row).toMatchObject({
      refundFailedMicros: null,
      refundFailedMinor: null,
      refundFailedAt: null,
    });
  });

  it('a full refund that fails marks its share, amount and date, with no ledger entry and no balance change', async () => {
    const row = await refunded(1000n);
    const before = ledgerSnapshot();

    const failed = await reconcile(
      provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }),
      LATER
    );

    expect(failed).toMatchObject({ outcome: 'applied', reversedMicros: 0n, movedMicros: 0n });
    expect(ledgerSnapshot()).toEqual(before);
    expect(row).toMatchObject({
      refundFailedMicros: LOT,
      refundFailedMinor: 1000n,
      refundFailedAt: LATER,
      refundedMicros: LOT,
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'billing: a pack’s refund failed at the provider after its credits were taken',
      expect.objectContaining({ paymentId: row.id, refundFailedMicros: LOT.toString() })
    );
    expectInvariants();
  });

  it('marks once on replay: the same state later changes nothing, its date included', async () => {
    const row = await refunded(1000n);
    const failure = provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n });
    await reconcile(failure, LATER);
    const before = ledgerSnapshot();

    const replay = await reconcile(failure, LATEST);

    expect(replay.outcome).toBe('unchanged');
    expect(ledgerSnapshot()).toEqual(before);
    expect(row.refundFailedAt).toEqual(LATER);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('a refund already failed when first seen took nothing, so nothing is marked and nothing moves', async () => {
    // The failure's event arriving first, or both arriving after the failure:
    // either way the fetch finds the refund failed, and no share was taken.
    const row = addPayment();
    await reconcile(provider(row));
    const before = ledgerSnapshot();

    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATER);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATEST);

    expect(ledgerSnapshot()).toEqual(before);
    expect(entriesOf('REFUND')).toHaveLength(0);
    expect(row).toMatchObject({ refundFailedMicros: null, refundedMicros: 0n });
  });

  it('a partial refund that fails marks its own amount, beside one that stands', async () => {
    // 300 and 200 refunded; the 200 fails.
    const row = await refunded(500n);
    const before = ledgerSnapshot();

    await reconcile(provider(row, { refundedMinor: 300n, refundFailedMinor: 200n }), LATER);

    expect(ledgerSnapshot()).toEqual(before);
    expect(row).toMatchObject({
      refundFailedMicros: 2n * M,
      refundFailedMinor: 200n,
      refundFailedAt: LATER,
      refundedMicros: 5n * M,
      status: 'PAID',
    });
  });

  it('a second failure grows the mark and moves its date; a retry that succeeds clears it and takes nothing more', async () => {
    const row = await refunded(500n);
    await reconcile(provider(row, { refundedMinor: 300n, refundFailedMinor: 200n }), LATER);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 500n }), LATEST);
    expect(row).toMatchObject({ refundFailedMicros: 5n * M, refundFailedAt: LATEST });
    const before = ledgerSnapshot();

    await reconcile(provider(row, { refundedMinor: 500n, refundFailedMinor: 500n }), LATEST);

    expect(ledgerSnapshot()).toEqual(before);
    expect(row).toMatchObject({ refundFailedMicros: null, refundFailedAt: null });
  });

  it('after staff give the credits back, a retry that succeeds takes its share again', async () => {
    const row = await refunded(1000n);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATER);
    // What giving back does to the payment (staff.ts): the share leaves what the refunds account for.
    Object.assign(row, {
      refundFailedMicros: null,
      refundFailedMinor: null,
      refundFailedAt: null,
      refundedMicros: row.refundedMicros - LOT,
    });
    const replay = await reconcile(
      provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }),
      LATEST
    );
    expect(replay.outcome).toBe('unchanged');

    await reconcile(provider(row, { refundedMinor: 1000n, refundFailedMinor: 1000n }), LATEST);

    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-LOT, -LOT]);
    expect(row).toMatchObject({ refundedMicros: LOT, refundFailedMicros: null });
  });

  it('after staff settle it another way, a replay does not mark it again and a retry takes nothing past the lot', async () => {
    const row = await refunded(1000n);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATER);
    Object.assign(row, {
      refundFailedMicros: null,
      refundFailedMinor: null,
      refundFailedAt: null,
      otherRefundMicros: LOT,
    });

    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATEST);
    expect(row.refundFailedMicros).toBeNull();
    await reconcile(provider(row, { refundedMinor: 1000n, refundFailedMinor: 1000n }), LATEST);

    expect(entriesOf('REFUND')).toHaveLength(1);
    expect(row.refundFailedMicros).toBeNull();
  });

  it('a lost dispute after the failure accounts for the lot and clears the mark', async () => {
    const row = await refunded(1000n);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATER);

    await reconcile(
      provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n, dispute: 'lost' }),
      LATEST
    );

    expect(entriesOf('DISPUTE')).toHaveLength(0);
    expect(row).toMatchObject({ refundFailedMicros: null, disputeMicros: 0n });
  });

  it('names no amount when the provider reports zero failed (review round 1)', async () => {
    const row = await refunded(1000n);

    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 0n }), LATER);

    expect(row).toMatchObject({ refundFailedMicros: LOT, refundFailedMinor: null });
  });

  it('after a failed refund is settled another way, a later refund of the rest is taken on top (review round 1)', async () => {
    const row = await refunded(500n);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 500n }), LATER);
    // What settling does to the payment (staff.ts).
    Object.assign(row, {
      refundFailedMicros: null,
      refundFailedMinor: null,
      refundFailedAt: null,
      otherRefundMicros: 5n * M,
    });

    await reconcile(provider(row, { refundedMinor: 500n, refundFailedMinor: 500n }), LATEST);

    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-5n * M, -5n * M]);
    expect(row).toMatchObject({ refundedMicros: LOT, refundFailedMicros: null });
    expectInvariants();
  });

  it('a lost dispute after a settled failure takes only what the lot has not accounted for (review round 1)', async () => {
    const row = await refunded(500n);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 500n }), LATER);
    Object.assign(row, {
      refundFailedMicros: null,
      refundFailedMinor: null,
      refundFailedAt: null,
      otherRefundMicros: 5n * M,
    });

    await reconcile(
      provider(row, { refundedMinor: 0n, refundFailedMinor: 500n, dispute: 'lost' }),
      LATEST
    );

    expect(entriesOf('DISPUTE').map((e) => e.amountMicros)).toEqual([-5n * M]);
    expect(row.refundedMicros + (row.disputeMicros ?? 0n)).toBe(LOT);
    expectInvariants();
  });

  it('reads the payment again under the account row, so a mark staff cleared meanwhile is not written back (review round 1)', async () => {
    const row = await refunded(1000n);
    await reconcile(provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n }), LATER);
    // The webhook reads the row, then staff give the credits back before it takes the lock.
    const stale = { ...row, lot: lotOf(row.id) };
    const base = tx;
    let first = true;
    tx = {
      ...base,
      billingPayment: {
        ...base.billingPayment,
        findUnique: async (args: { where: { id?: string } }) => {
          if (first) {
            first = false;
            Object.assign(row, {
              refundFailedMicros: null,
              refundFailedMinor: null,
              refundFailedAt: null,
              refundedMicros: 0n,
            });
            return stale;
          }
          return base.billingPayment.findUnique(args as never);
        },
      },
    } as unknown as Prisma.TransactionClient;

    await reconcile(
      provider(row, { refundedMinor: 0n, refundFailedMinor: 1000n, dispute: 'open' }),
      LATEST
    );

    expect(row).toMatchObject({ refundFailedMicros: null, refundedMicros: 0n, dispute: 'OPEN' });
  });

  it('names no amount when the adapter does not report the failed figure, and still marks', async () => {
    const row = await refunded(1000n);

    await reconcile(provider(row, { refundedMinor: 0n }), LATER);

    expect(row).toMatchObject({ refundFailedMicros: LOT, refundFailedMinor: null });
  });
});

describe('refundFailureMark', () => {
  const NOW_MARK = new Date('2026-12-10T00:00:00Z');
  const HELD_AT = new Date('2026-12-09T00:00:00Z');
  const base = {
    lotMicros: 10n,
    refundedMicros: 10n,
    otherRefundMicros: 0n,
    disputeApplied: false,
    standingMinor: 400n,
    amountMinor: 1000n,
    failedMinor: 600n,
    held: null,
    now: NOW_MARK,
  };

  it('is what the share holds past the refunds that stand', () => {
    expect(refundFailureMark(base)).toEqual({ micros: 6n, minor: 600n, at: NOW_MARK });
  });

  it('less what staff settled another way', () => {
    expect(refundFailureMark({ ...base, otherRefundMicros: 6n })).toBeNull();
    expect(refundFailureMark({ ...base, otherRefundMicros: 2n })?.micros).toBe(4n);
  });

  it('is none once a dispute is applied, or while the refunds that stand cover the share', () => {
    expect(refundFailureMark({ ...base, disputeApplied: true })).toBeNull();
    expect(refundFailureMark({ ...base, standingMinor: 1000n })).toBeNull();
  });

  it('keeps a held mark’s date unless it grows', () => {
    const held = { micros: 6n, minor: 600n, at: HELD_AT };
    expect(refundFailureMark({ ...base, held })?.at).toEqual(HELD_AT);
    expect(refundFailureMark({ ...base, held: { ...held, micros: 8n } })?.at).toEqual(HELD_AT);
    expect(refundFailureMark({ ...base, held: { ...held, micros: 5n } })?.at).toEqual(NOW_MARK);
  });

  it('keeps the held amount when the provider names none this time (review round 2)', () => {
    const held = { micros: 6n, minor: 600n, at: HELD_AT };
    expect(refundFailureMark({ ...base, failedMinor: null, held })?.minor).toBe(600n);
    expect(refundFailureMark({ ...base, failedMinor: null })?.minor).toBeNull();
  });
});
