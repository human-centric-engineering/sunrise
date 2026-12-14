/**
 * A pack's payment reaching the balance (§144 t-1217): one lot per payment
 * on replay and reorder, and the payment's status; and (t-1239) its refunds
 * and a lost dispute kept as records, decided by the app's rule or left for
 * a person, replayed and reordered without a second record or removal.
 *
 * The ledger's real arithmetic runs on the in-memory fake
 * (`tests/helpers/fake-billing-ledger.ts`), extended here with the payment
 * table.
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
vi.mock('@/lib/billing/balance/gate', () => ({ prepaidCharging: () => ({ unit: 'credits' }) }));
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  adminAuditLogData: (entry: Record<string, unknown>) => entry,
}));

const mockVersion = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({ publishedPriceBookVersion: mockVersion }));

const mockLogger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

import { BalanceError, MAX_BALANCE_MICROS } from '@/lib/billing/balance/debit';
import { nextStatus, reconcilePayment } from '@/lib/billing/balance/payments';
import { decideRefund, settleFailedRefund } from '@/lib/billing/balance/refund-decisions';
import type { RefundFacts } from '@/lib/billing/balance/refund-rule';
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
  dispute: string;
  disputeAppliedAt: Date | null;
  paidAt: Date | null;
  topUp: boolean;
  savesPaymentMethod: boolean;
  createdAt: Date;
}

let db: FakeLedgerDb;
let rows: PaymentRowFake[];
let tx: Prisma.TransactionClient;

function lotOf(paymentId: string) {
  const lot = db.lots.find((l) => l.paymentId === paymentId);
  return lot ? { id: lot.id, amountMicros: lot.amountMicros } : null;
}

function buildTx(): Prisma.TransactionClient {
  const base = db.tx;
  const view = (row: PaymentRowFake) => ({ ...row, lot: lotOf(row.id) });
  const client = {
    ...base,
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
    dispute: 'NONE',
    disputeAppliedAt: null,
    paidAt: null,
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
  tx = buildTx();
  fake.db = db;
  mockAiCharging.mockReturnValue({});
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
    expect(lot.paymentId).toBe(row.id);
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

  it('finds the payment by its reference when the provider carries no purchase id', async () => {
    const row = addPayment({ paymentRef: 'pi_1' });
    const result = await reconcile(provider(row, { purchaseId: null }));
    expect(result.paymentId).toBe(row.id);
    expect(db.lots).toHaveLength(1);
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

describe('reconcilePayment: refunds and lost disputes kept as records (§144 t-1239)', () => {
  const STAFF = { kind: 'staff' as const, userId: 'user_staff' };

  /** A paid pack, its lot made. */
  async function paid(over: Partial<ProviderPayment> = {}) {
    const row = addPayment();
    await reconcile(provider(row, over));
    return row;
  }

  /** Spend from the org's lots, as a debit would, keeping the invariants. */
  function spend(micros: bigint) {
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
    });
  }

  function recordsOf(row: { id: string }) {
    return db.reversals.filter((r) => r.paymentId === row.id);
  }

  function rule(answer: unknown) {
    const fn = vi.fn((_facts: RefundFacts) =>
      typeof answer === 'function' ? (answer as () => never)() : answer
    );
    mockAiCharging.mockReturnValue({ refundDecision: fn });
    return fn;
  }

  it('keeps a rise in a running total as one undecided record, and changes no credits by default', async () => {
    const row = await paid();
    const result = await reconcile(provider(row, { refundedMinor: 250n }));
    expect(recordsOf(row)).toEqual([
      expect.objectContaining({
        kind: 'REFUND',
        key: 'total:1',
        providerRef: null,
        amountMinor: 250n,
        currency: 'gbp',
        orgId: ORG,
        learnedAt: NOW,
        decidedAt: null,
      }),
    ]);
    expect(result).toMatchObject({ outcome: 'applied', reversedMicros: 0n });
    expect(entriesOf('REFUND')).toHaveLength(0);
    expect(balance()).toBe(LOT);
    expect(row.refundedMinor).toBe(250n);

    await reconcile(provider(row, { refundedMinor: 250n }));
    expect(recordsOf(row)).toHaveLength(1);
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(recordsOf(row).map((r) => [r.key, r.amountMinor])).toEqual([
      ['total:1', 250n],
      ['total:2', 750n],
    ]);
    expect(row.status).toBe('REFUNDED');
    expectInvariants();
  });

  it('keeps each refund the provider lists as its own record, with its reference, reason and note', async () => {
    const row = await paid();
    const refunds = [
      {
        ref: 're_1',
        amountMinor: 300n,
        status: 'standing' as const,
        reason: 'requested_by_customer',
        note: 'goodwill',
      },
      { ref: 're_2', amountMinor: 200n, status: 'failed' as const, reason: null, note: null },
    ];
    await reconcile(provider(row, { refundedMinor: 300n, refunds }));
    await reconcile(provider(row, { refundedMinor: 300n, refunds }));
    // One already failed when first seen reached nobody, so it makes no record.
    expect(recordsOf(row)).toEqual([
      expect.objectContaining({
        key: 'refund:re_1',
        providerRef: 're_1',
        amountMinor: 300n,
        reason: 'requested_by_customer',
        note: 'goodwill',
      }),
    ]);
  });

  it('a refund’s event arriving before the payment’s makes the lot and the record together, once', async () => {
    const row = addPayment();
    await reconcile(provider(row, { refundedMinor: 800n }));
    await reconcile(provider(row, { refundedMinor: 800n }));
    expect(db.lots).toHaveLength(1);
    expect(recordsOf(row)).toHaveLength(1);
    expect(recordsOf(row)[0]).toMatchObject({ amountMinor: 800n, decidedAt: null });
    expect(balance()).toBe(LOT);
  });

  it('makes no record before the payment is paid', async () => {
    const row = addPayment();
    await reconcile(provider(row, { status: 'pending', refundedMinor: 500n }));
    expect(db.reversals).toHaveLength(0);
  });

  it('gives the rule the facts: the payment, this refund, and the pack’s credits', async () => {
    const row = await paid();
    spend(3n * M);
    const fn = rule({ action: 'ask' });
    await reconcile(
      provider(row, {
        refundedMinor: 400n,
        refunds: [
          { ref: 're_9', amountMinor: 400n, status: 'standing', reason: 'duplicate', note: 'n' },
        ],
      })
    );
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0]).toEqual({
      recordId: recordsOf(row)[0].id,
      orgId: ORG,
      paymentId: row.id,
      packKey: 'pack_10',
      kind: 'refund',
      currency: 'gbp',
      paidMinor: 1000n,
      refundedMinor: 400n,
      amountMinor: 400n,
      reason: 'duplicate',
      note: 'n',
      credits: {
        packMicros: LOT,
        unusedMicros: 7n * M,
        usedMicros: 3n * M,
        expiredMicros: 0n,
        removedMicros: 0n,
        removableMicros: LOT,
      },
    });
  });

  it('applies a rule that answers remove: from the pack, decided by the rule, audited', async () => {
    const row = await paid();
    rule({ action: 'remove', micros: 3n * M, reach: 'pack', reason: 'unused pack' });
    const result = await reconcile(provider(row, { refundedMinor: 300n }));
    expect(entriesOf('REFUND').map((e) => e.amountMicros)).toEqual([-3n * M]);
    expect(result.reversedMicros).toBe(3n * M);
    expect(balance()).toBe(7n * M);
    expect(recordsOf(row)[0]).toMatchObject({
      decidedAt: NOW,
      decidedBy: 'RULE',
      decisionReason: 'unused pack',
      requestedMicros: 3n * M,
      removedMicros: 3n * M,
      reach: 'PACK',
    });
    expect(recordsOf(row)[0].movementId).toBe(entriesOf('REFUND')[0].movementId);
    expect(db.audits).toEqual([
      expect.objectContaining({
        userId: null,
        action: 'org.balance.refund_decided',
        actingOrgId: ORG,
        metadata: expect.objectContaining({ decidedBy: 'rule', removedMicros: '3000000' }),
      }),
    ]);
    // Replayed: no second record, no second removal.
    await reconcile(provider(row, { refundedMinor: 300n }));
    expect(entriesOf('REFUND')).toHaveLength(1);
    expect(recordsOf(row)).toHaveLength(1);
    expectInvariants();
  });

  it('applies a rule that answers keep: decided, nothing removed', async () => {
    const row = await paid();
    rule({ action: 'keep', reason: 'goodwill' });
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(recordsOf(row)[0]).toMatchObject({
      decidedBy: 'RULE',
      removedMicros: 0n,
      reach: null,
      movementId: null,
    });
    expect(entriesOf('REFUND')).toHaveLength(0);
    expect(balance()).toBe(LOT);
  });

  it('leaves it for a person when the rule answers ask', async () => {
    const row = await paid();
    rule({ action: 'ask' });
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(recordsOf(row)[0].decidedAt).toBeNull();
    expect(mockLogger.error).not.toHaveBeenCalled();
  });

  it('leaves it for a person, and logs an error, when the rule throws', async () => {
    const row = await paid();
    rule(() => {
      throw new Error('the app’s rule broke');
    });
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(recordsOf(row)[0].decidedAt).toBeNull();
    expect(balance()).toBe(LOT);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('refund rule threw'),
      expect.objectContaining({ error: 'the app’s rule broke' })
    );
  });

  it('leaves it for a person when the rule answers something that is not an answer', async () => {
    const row = await paid();
    rule({ action: 'remove', micros: 5, reach: 'pack' });
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(recordsOf(row)[0].decidedAt).toBeNull();
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringContaining('something other than'),
      expect.anything()
    );
  });

  it('by default a lost dispute removes the pack’s credits, past the lot and below zero', async () => {
    const row = await paid();
    spend(LOT);
    await reconcile(provider(row, { dispute: 'lost' }));
    await reconcile(provider(row, { dispute: 'lost' }));
    expect(recordsOf(row)).toEqual([
      expect.objectContaining({
        kind: 'DISPUTE',
        key: 'dispute',
        amountMinor: 1000n,
        decidedBy: 'RULE',
        reach: 'BELOW_ZERO',
        removedMicros: LOT,
      }),
    ]);
    expect(entriesOf('DISPUTE').reduce((sum, e) => sum + e.amountMicros, 0n)).toBe(-LOT);
    expect(balance()).toBe(-LOT);
    expect(row.disputeAppliedAt).toEqual(NOW);
    expectInvariants();
  });

  it('a lost dispute after a decided refund removes only what that refund did not', async () => {
    const row = await paid();
    await reconcile(provider(row, { refundedMinor: 500n }));
    const refund = recordsOf(row)[0];
    await decideRefund(ORG, refund.id, {
      decision: { action: 'remove', micros: 5n * M, reach: 'pack' },
      reason: 'half the pack',
      actor: STAFF,
    });
    await reconcile(provider(row, { refundedMinor: 500n, dispute: 'lost' }));
    const dispute = recordsOf(row).find((r) => r.kind === 'DISPUTE');
    expect(dispute).toMatchObject({ amountMinor: 500n, removedMicros: 5n * M });
    expect(balance()).toBe(0n);
    expectInvariants();
  });

  it('never removes credits that expired, under any answer', async () => {
    const row = await paid();
    spend(4n * M);
    // The rest lapses, as the next writer would lapse it.
    await db.tx.billingLot.update({ where: { id: db.lots[0].id }, data: { remainingMicros: 0n } });
    db.entries.push({
      ...db.entries[0],
      id: 'lapse',
      kind: 'EXPIRY',
      amountMicros: -6n * M,
      lotId: db.lots[0].id,
    });
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = 0n;
    rule({ action: 'remove', micros: LOT, reach: 'below_zero' });
    await reconcile(provider(row, { refundedMinor: 1000n }));
    expect(recordsOf(row)[0]).toMatchObject({ requestedMicros: LOT, removedMicros: 4n * M });
    expect(balance()).toBe(-4n * M);
    expectInvariants();
  });

  it('marks a listed refund failed after credits were removed for it, once, with no entry', async () => {
    const row = await paid();
    const listed = { ref: 're_f', amountMinor: 400n, reason: null, note: null };
    await reconcile(
      provider(row, { refundedMinor: 400n, refunds: [{ ...listed, status: 'standing' }] })
    );
    await decideRefund(ORG, recordsOf(row)[0].id, {
      decision: { action: 'remove', micros: 4n * M, reach: 'pack' },
      reason: 'the refund’s share',
      actor: STAFF,
    });
    const later = new Date(NOW.getTime() + 60_000);
    await reconcile(
      provider(row, { refundedMinor: 0n, refunds: [{ ...listed, status: 'failed' }] }),
      later
    );
    await reconcile(
      provider(row, { refundedMinor: 0n, refunds: [{ ...listed, status: 'failed' }] }),
      new Date(later.getTime() + 60_000)
    );
    expect(recordsOf(row)).toEqual([
      expect.objectContaining({ failedAt: later, removedMicros: 4n * M, failureSettledAt: null }),
    ]);
    expect(entriesOf('REFUND')).toHaveLength(1);
    expect(balance()).toBe(6n * M);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('failed at the provider after credits were removed'),
      expect.objectContaining({ removedMicros: '4000000' })
    );
  });

  it('a fall in a running total marks the newest records failed, and a later rise is a new record', async () => {
    const row = await paid();
    await reconcile(provider(row, { refundedMinor: 300n }));
    await reconcile(provider(row, { refundedMinor: 500n }));
    await reconcile(provider(row, { refundedMinor: 300n }));
    const [first, second] = recordsOf(row);
    expect(first.failedAt).toBeNull();
    expect(second.failedAt).toEqual(NOW);
    await reconcile(provider(row, { refundedMinor: 600n }));
    expect(recordsOf(row).map((r) => [r.key, r.amountMinor, r.failedAt === null])).toEqual([
      ['total:1', 300n, true],
      ['total:2', 200n, false],
      ['total:3', 300n, true],
    ]);
  });

  it('a failed refund waiting for staff still counts what it removed: nothing is removed twice (review round 2)', async () => {
    const row = await paid();
    const first = { ref: 're_a', amountMinor: 1000n, reason: null, note: null };
    rule({ action: 'remove', micros: LOT, reach: 'pack' });
    await reconcile(
      provider(row, { refundedMinor: 1000n, refunds: [{ ...first, status: 'standing' }] })
    );
    expect(balance()).toBe(0n);
    // It fails; the customer disputes and loses. With the failed refund's
    // credits not settled, the dispute is left for a person rather than
    // decided against credits that may be given back (t-1243).
    mockAiCharging.mockReturnValue({});
    await reconcile(
      provider(row, {
        refundedMinor: 0n,
        refunds: [{ ...first, status: 'failed' }],
        dispute: 'lost',
      })
    );
    const dispute = recordsOf(row).find((r) => r.kind === 'DISPUTE');
    expect(dispute).toMatchObject({ decidedAt: null, removedMicros: null });
    expect(balance()).toBe(0n);
    // Staff give the failed refund's credits back first, then decide the
    // dispute: the credits are removed again, once, and none are left free.
    await settleFailedRefund(ORG, recordsOf(row)[0].id, {
      giveBackMicros: LOT,
      reason: 'failed refund',
      actor: STAFF,
    });
    expect(balance()).toBe(LOT);
    if (!dispute) throw new Error('no dispute record');
    await decideRefund(ORG, dispute.id, {
      decision: { action: 'remove', micros: LOT, reach: 'below_zero' },
      reason: 'lost dispute',
      actor: STAFF,
    });
    expect(balance()).toBe(0n);
    expectInvariants();
  });

  it('refuses a person deciding a new record before the failed refund is settled (t-1243)', async () => {
    const row = await paid();
    const first = { ref: 're_a', amountMinor: 1000n, reason: null, note: null };
    rule({ action: 'remove', micros: LOT, reach: 'pack' });
    await reconcile(
      provider(row, { refundedMinor: 1000n, refunds: [{ ...first, status: 'standing' }] })
    );
    mockAiCharging.mockReturnValue({});
    await reconcile(
      provider(row, {
        refundedMinor: 0n,
        refunds: [{ ...first, status: 'failed' }],
        dispute: 'lost',
      })
    );
    const dispute = recordsOf(row).find((r) => r.kind === 'DISPUTE');
    if (!dispute) throw new Error('no dispute record');
    const refused = await decideRefund(ORG, dispute.id, {
      decision: { action: 'remove', micros: LOT, reach: 'below_zero' },
      reason: 'lost dispute',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(BalanceError);
    expect(refused).toMatchObject({
      code: 'INVALID',
      message: expect.stringContaining('settle it first'),
    });
    expect(recordsOf(row).find((r) => r.kind === 'DISPUTE')).toMatchObject({ decidedAt: null });
  });

  it('asks the rule again once no failed refund waits to be settled (t-1243)', async () => {
    const row = await paid();
    const first = { ref: 're_a', amountMinor: 400n, reason: null, note: null };
    rule({ action: 'remove', micros: 4n * M, reach: 'pack' });
    await reconcile(
      provider(row, { refundedMinor: 400n, refunds: [{ ...first, status: 'standing' }] })
    );
    await reconcile(
      provider(row, { refundedMinor: 0n, refunds: [{ ...first, status: 'failed' }] })
    );
    await settleFailedRefund(ORG, recordsOf(row)[0].id, {
      giveBackMicros: 0n,
      reason: 'leave it',
      actor: STAFF,
    });
    const second = { ref: 're_b', amountMinor: 300n, reason: null, note: null };
    await reconcile(
      provider(row, {
        refundedMinor: 300n,
        refunds: [
          { ...first, status: 'failed' },
          { ...second, status: 'standing' },
        ],
      })
    );
    const made = recordsOf(row).find((r) => r.key === 'refund:re_b');
    expect(made).toMatchObject({ decidedBy: 'RULE' });
  });

  it('gives a slow rule one time limit across every record of a reconcile (review round 2)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const row = await paid();
      const fn = rule(new Promise(() => undefined));
      const done = reconcile(provider(row, { refundedMinor: 500n, dispute: 'lost' }));
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      // The refund used the whole limit; the dispute was not asked at all.
      expect(fn).toHaveBeenCalledTimes(1);
      expect(recordsOf(row).every((r) => r.decidedAt === null)).toBe(true);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('no time was left'),
        expect.anything()
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves it for a person when the rule takes too long (review round 1)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const row = await paid();
      rule(new Promise(() => undefined));
      const done = reconcile(provider(row, { refundedMinor: 1000n }));
      await vi.advanceTimersByTimeAsync(5_000);
      await done;
      expect(recordsOf(row)[0].decidedAt).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('refund rule threw'),
        expect.objectContaining({ error: expect.stringContaining('did not answer') })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refund that failed before it was decided cannot be decided', async () => {
    const row = await paid();
    await reconcile(provider(row, { refundedMinor: 300n }));
    await reconcile(provider(row, { refundedMinor: 0n }));
    const refused = await decideRefund(ORG, recordsOf(row)[0].id, {
      decision: { action: 'keep' },
      reason: 'too late',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(BalanceError);
    expect(refused).toMatchObject({ code: 'INVALID' });
  });
});

describe('decideRefund and settleFailedRefund (§144 t-1239)', () => {
  const STAFF = { kind: 'staff' as const, userId: 'user_staff', clientIp: '10.0.0.1' };

  async function undecided(refundedMinor = 500n) {
    const row = addPayment();
    await reconcile(provider(row, { refundedMinor }));
    return db.reversals[0];
  }

  it('applies a decision once: a second is refused, whatever it says', async () => {
    const record = await undecided();
    const first = await decideRefund(ORG, record.id, {
      decision: { action: 'keep' },
      reason: ' goodwill ',
      actor: STAFF,
    });
    expect(first).toMatchObject({ recordId: record.id, removedMicros: 0n, entryIds: [] });
    expect(record).toMatchObject({ decidedBy: 'STAFF', decisionReason: 'goodwill' });
    expect(db.audits).toEqual([
      expect.objectContaining({
        userId: 'user_staff',
        clientIp: '10.0.0.1',
        action: 'org.balance.refund_decided',
      }),
    ]);
    const second = await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: M, reach: 'pack' },
      reason: 'again',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(second).toMatchObject({ code: 'ALREADY_DECIDED' });
    expect(balance()).toBe(LOT);
    expect(db.audits).toHaveLength(1);
  });

  it('cuts a removal to what is removable, and reaches only as far as it is told', async () => {
    const record = await undecided();
    // A grant elsewhere, so a removal past the pack has somewhere to go.
    await db.tx.billingLot.create({
      data: { kind: 'GRANT', amountMicros: 5n * M, remainingMicros: 5n * M, orgId: ORG },
    });
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros += 5n * M;
    db.entries.push({
      ...db.entries[0],
      id: 'grant',
      kind: 'GRANT',
      amountMicros: 5n * M,
      lotId: db.lots[1].id,
    });
    db.lots[0].remainingMicros = 2n * M;
    account.balanceMicros -= 8n * M;
    db.entries.push({
      ...db.entries[0],
      id: 'spent',
      kind: 'USAGE',
      amountMicros: -8n * M,
      lotId: db.lots[0].id,
    });

    const result = await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: 50n * M, reach: 'balance' },
      reason: 'all of it',
      actor: { kind: 'app', name: 'refund-button', userId: null },
    });
    // Removable is the whole pack (nothing expired, nothing removed); the
    // balance holds only 7, so `balance` stops at zero.
    expect(result.removedMicros).toBe(7n * M);
    expect(balance()).toBe(0n);
    expect(record).toMatchObject({ decidedBy: 'APP', requestedMicros: 50n * M, reach: 'BALANCE' });
    expect(db.audits[0]).toMatchObject({
      metadata: expect.objectContaining({ appActor: 'refund-button' }),
    });
    expectInvariants();
  });

  it('`pack` takes only from the pack', async () => {
    const record = await undecided();
    spend8();
    const result = await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: 5n * M, reach: 'pack' },
      reason: 'unused only',
      actor: STAFF,
    });
    expect(result.removedMicros).toBe(2n * M);
    expect(balance()).toBe(0n);
  });

  it('`below_zero` takes past the pack into a shortfall', async () => {
    const record = await undecided();
    spend8();
    const result = await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: 5n * M, reach: 'below_zero' },
      reason: 'all the refund',
      actor: STAFF,
    });
    expect(result.removedMicros).toBe(5n * M);
    expect(balance()).toBe(-3n * M);
    expectInvariants();
  });

  function spend8() {
    db.lots[0].remainingMicros = 2n * M;
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = 2n * M;
    db.entries.push({
      ...db.entries[0],
      id: 'spent8',
      kind: 'USAGE',
      amountMicros: -8n * M,
      lotId: db.lots[0].id,
    });
  }

  it.each([
    ['an empty reason', { decision: { action: 'keep' as const }, reason: '  ' }, 'INVALID'],
    [
      'a removal of nothing',
      { decision: { action: 'remove' as const, micros: 0n, reach: 'pack' as const }, reason: 'r' },
      'INVALID',
    ],
  ])('refuses %s', async (_label, input, code) => {
    const record = await undecided();
    const refused = await decideRefund(ORG, record.id, { ...input, actor: STAFF }).catch(
      (error: unknown) => error
    );
    expect(refused).toMatchObject({ code });
  });

  it('refuses a record that is not the org’s', async () => {
    await undecided();
    const refused = await decideRefund(ORG, 'rev_missing', {
      decision: { action: 'keep' },
      reason: 'r',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'NOT_FOUND' });
  });

  it('gives back credits removed for a failed refund, once, never more than was removed', async () => {
    const record = await undecided();
    await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: 5n * M, reach: 'pack' },
      reason: 'share',
      actor: STAFF,
    });
    await reconcile(provider(rows[0], { refundedMinor: 0n }));
    expect(record.failedAt).not.toBeNull();
    const tooMuch = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 6n * M,
      reason: 'back',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(tooMuch).toMatchObject({ code: 'INVALID' });
    const given = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 5n * M,
      reason: 'back',
      actor: STAFF,
    });
    expect(given).toMatchObject({ givenBackMicros: 5n * M });
    expect(given.lotId).not.toBeNull();
    expect(balance()).toBe(LOT);
    expect(record).toMatchObject({ givenBackMicros: 5n * M });
    expect(db.audits.at(-1)).toMatchObject({ action: 'org.balance.refund_failure_settled' });
    const twice = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 0n,
      reason: 'again',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(twice).toMatchObject({ code: 'NOT_FOUND' });
    expectInvariants();
  });

  it('refuses a give-back past the most a balance may hold (review round 3)', async () => {
    const record = await undecided();
    await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: 5n * M, reach: 'pack' },
      reason: 'share',
      actor: STAFF,
    });
    await reconcile(provider(rows[0], { refundedMinor: 0n }));
    const account = db.accounts.get(ORG);
    if (!account) throw new Error('no account');
    account.balanceMicros = MAX_BALANCE_MICROS;
    const refused = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 5n * M,
      reason: 'back',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'INVALID' });
    expect(record.failureSettledAt).toBeNull();
  });

  it('leaves the balance alone for a failed refund when given back nothing', async () => {
    const record = await undecided();
    await decideRefund(ORG, record.id, {
      decision: { action: 'remove', micros: 5n * M, reach: 'pack' },
      reason: 'share',
      actor: STAFF,
    });
    await reconcile(provider(rows[0], { refundedMinor: 0n }));
    const kept = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 0n,
      reason: 'paid another way',
      actor: STAFF,
    });
    expect(kept).toMatchObject({ givenBackMicros: 0n, lotId: null, entryIds: [] });
    expect(balance()).toBe(5n * M);
    expect(record.failureSettledAt).not.toBeNull();
  });

  it('refuses to settle a refund that removed nothing, and a reason that is empty', async () => {
    const record = await undecided();
    await reconcile(provider(rows[0], { refundedMinor: 0n }));
    const none = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 0n,
      reason: 'r',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(none).toMatchObject({ code: 'NOT_FOUND' });
    const empty = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: 0n,
      reason: '',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(empty).toMatchObject({ code: 'INVALID' });
    const negative = await settleFailedRefund(ORG, record.id, {
      giveBackMicros: -1n,
      reason: 'r',
      actor: STAFF,
    }).catch((error: unknown) => error);
    expect(negative).toMatchObject({ code: 'INVALID' });
  });
});
