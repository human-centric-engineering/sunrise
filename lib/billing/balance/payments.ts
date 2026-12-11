/**
 * A pack's payment reaching the balance (§144 t-1217,
 * `.context/billing/prepaid-balances.md#buying-a-pack` and
 * `#refunds-and-disputes`).
 *
 * The billing webhook fetches the payment from the provider and hands it to
 * {@link reconcilePayment}, inside its own transaction (the billing lock and
 * the event ledger row are already held), which takes the org's account row
 * and brings the platform's record up to the provider's state:
 *
 * 1. **The lot, once.** A payment the provider says is paid and that has no
 *    lot gets one: its amount from the pack in the payment's own price list
 *    version, its money value what the provider says was paid before tax,
 *    its expiry the pack's days from now. `BillingLot.paymentId` is unique,
 *    so a replay or a second event makes none.
 * 2. **Refunds**, as a share of the lot: `lot × refunded ÷ paid`, rounded
 *    half up, less what earlier refunds of the payment accounted for. The
 *    share is taken from the lot; what the lot no longer has is drawn from
 *    the org's other lots under `claw_back`, and given away under `lot_only`.
 * 3. **A lost dispute**, once: the lot's amount less the refunds' share,
 *    always by `claw_back`.
 * 4. **What lapsed is not taken twice** (t-1231): the part of the lot that
 *    expired unused counts as already taken back, so a refund's or a lost
 *    dispute's share takes nothing for it, from the lot or any other, under
 *    either rule. A partial refund's share falls on the spent part first
 *    ({@link lapsedShareMicros}), so partial refunds take exactly what one
 *    full refund takes.
 *
 * 5. **A refund that failed** at the provider after credits were taken for
 *    it (t-1232) is marked on the payment, with no ledger entry and no
 *    balance change: staff decide ({@link refundFailureMark}).
 *
 * Reconciling is idempotent on the provider's state, so replayed and
 * reordered events converge: a refund's event arriving before the payment's
 * finds a paid, refunded payment and applies both.
 *
 * The arithmetic is pure ({@link refundShareMicros}, {@link planReversal}),
 * so it is tested without a database.
 */

import type { BillingPaymentDispute, BillingPaymentStatus, Prisma } from '@prisma/client';

import type { RefundRule } from '@/lib/billing/ai-charging';
import { Movement, withAccountLockIn, type LockedLedger } from '@/lib/billing/balance/ledger';
import { aiCharging } from '@/lib/billing/plans';
import { publishedPriceBookVersion } from '@/lib/billing/price-book';
import type { ProviderPayment } from '@/lib/billing/provider';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { isMultiTenant, runAsSystem } from '@/lib/tenancy/context';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The share of a lot that `refundedMinor` of `amountMinor` is, in micros,
 * rounded half up; the whole lot once the payment is refunded in full, so
 * the shares of a fully refunded payment sum to the lot exactly.
 */
export function refundShareMicros(
  lotMicros: bigint,
  refundedMinor: bigint,
  amountMinor: bigint
): bigint {
  if (amountMinor <= 0n || refundedMinor <= 0n) return 0n;
  if (refundedMinor >= amountMinor) return lotMicros;
  const numerator = lotMicros * refundedMinor;
  return (2n * numerator + amountMinor) / (2n * amountMinor);
}

/** What a payment's refunds and dispute have taken so far. */
export interface ReversalState {
  /** The lot's amount, in micros. */
  lotMicros: bigint;
  /** The lot's share the refunds so far account for. */
  refundedMicros: bigint;
  /** The lot's share a lost dispute accounts for; `null` until one was applied. */
  disputeMicros: bigint | null;
}

/** What to reverse now: the refunds' new share, and a lost dispute's amount. */
export interface ReversalPlan {
  /** The refunds' share not yet accounted for: taken from the lot, then by the rule. */
  refundMicros: bigint;
  /** A lost dispute not yet applied: the lot less every refund's share. Zero otherwise. */
  disputeMicros: bigint;
  /** Whether this plan applies the dispute (even one that takes nothing). */
  appliesDispute: boolean;
}

/**
 * What a payment's refunds and dispute take back now, given what has been
 * taken before. Once a lost dispute is applied, the lot is accounted for in
 * full, so a later refund takes nothing more.
 */
export function planReversal(
  state: ReversalState,
  provider: { refundedMinor: bigint; amountMinor: bigint; dispute: ProviderPayment['dispute'] }
): ReversalPlan {
  const target = refundShareMicros(state.lotMicros, provider.refundedMinor, provider.amountMinor);
  const disputeApplied = state.disputeMicros !== null;
  const refundMicros =
    !disputeApplied && target > state.refundedMicros ? target - state.refundedMicros : 0n;
  if (disputeApplied || provider.dispute !== 'lost') {
    return { refundMicros, disputeMicros: 0n, appliesDispute: false };
  }
  const left = state.lotMicros - state.refundedMicros - refundMicros;
  return { refundMicros, disputeMicros: left > 0n ? left : 0n, appliesDispute: true };
}

/**
 * Of a reversal's share, the part that falls on credits the lot lost to
 * expiry, and so takes nothing (§144 t-1231). The lapsed part still open
 * once `accounted` of the lot is accounted for is
 * `min(lapsed, lot − accounted)`: shares fall on the spent part first and on
 * the lapsed part last, so the parts of a payment refunded in pieces sum to
 * one full refund's exactly. A lot that has not lapsed (`lapsedMicros` 0)
 * excuses nothing, so a refund before expiry is as it was.
 */
export function lapsedShareMicros(
  lotMicros: bigint,
  lapsedMicros: bigint,
  accountedMicros: bigint,
  shareMicros: bigint
): bigint {
  if (lapsedMicros <= 0n || shareMicros <= 0n) return 0n;
  const open = (accounted: bigint): bigint => {
    const unaccounted = lotMicros - accounted;
    const left = lapsedMicros < unaccounted ? lapsedMicros : unaccounted;
    return left > 0n ? left : 0n;
  };
  return open(accountedMicros) - open(accountedMicros + shareMicros);
}

/** A payment's unresolved mark for refunds that failed at the provider (t-1232). */
export interface RefundFailureMark {
  /** The lot's share taken for refunds that no longer stand, in micros. */
  micros: bigint;
  /** What the provider reports failed, before tax; `null` when it says none. */
  minor: bigint | null;
  /** When it was recorded, or last grew. */
  at: Date;
}

/**
 * Whether a payment carries a mark for refunds that failed or were
 * cancelled at the provider after the platform took credits for them
 * (§144 t-1232), and for how much. The refunds' share never shrinks
 * ({@link planReversal}), so what it holds past the share of the refunds
 * that still stand, less what staff settled another way, was taken for
 * refunds that did not reach the customer. No mark once a lost dispute
 * accounts for the lot, or when the refunds that stand cover the share
 * again (a retry that succeeded). A mark already held keeps its date unless
 * it grows.
 */
export function refundFailureMark(input: {
  lotMicros: bigint;
  refundedMicros: bigint;
  otherRefundMicros: bigint;
  disputeApplied: boolean;
  standingMinor: bigint;
  amountMinor: bigint;
  failedMinor: bigint | null;
  held: RefundFailureMark | null;
  now: Date;
}): RefundFailureMark | null {
  if (input.disputeApplied) return null;
  const standing = refundShareMicros(input.lotMicros, input.standingMinor, input.amountMinor);
  const excess = input.refundedMicros - standing - input.otherRefundMicros;
  if (excess <= 0n) return null;
  const held = input.held;
  const at = held !== null && held.micros >= excess ? held.at : input.now;
  // A provider that names no amount this time keeps the one already held (review round 2).
  return { micros: excess, minor: input.failedMinor ?? held?.minor ?? null, at };
}

/** What of a lot expired unused: the sum of its `EXPIRY` entries, as a positive amount. */
async function lapsedMicrosOf(tx: Prisma.TransactionClient, lotId: string): Promise<bigint> {
  const lapses = await tx.billingLedgerEntry.findMany({
    where: { lotId, kind: 'EXPIRY' },
    select: { amountMicros: true },
  });
  return lapses.reduce((sum, entry) => sum - entry.amountMicros, 0n);
}

/** What one reconcile did, for the webhook's ledger row and audit. */
export interface PaymentReconciled {
  /**
   * `applied`: the record or the balance changed. `unchanged`: it already
   * matched. `not_applied`: refused, with a warning saying why.
   * `no_payment`: the provider's payment is not one the platform started
   * (a subscription's invoice, say).
   */
  outcome: 'applied' | 'unchanged' | 'not_applied' | 'no_payment';
  paymentId: string | null;
  status: BillingPaymentStatus | null;
  /** The lot made by this reconcile, if any. */
  lotId: string | null;
  /**
   * What this reconcile took back for refunds and a dispute, in micros (zero
   * or more): the shares less what fell on credits that had lapsed.
   */
  reversedMicros: bigint;
  /** What the committed transaction moved the balance by, for the gate's cache. */
  movedMicros: bigint;
}

const DISPUTE: Record<ProviderPayment['dispute'], BillingPaymentDispute> = {
  none: 'NONE',
  open: 'OPEN',
  won: 'WON',
  lost: 'LOST',
};

const PAYMENT_SELECT = {
  id: true,
  orgId: true,
  provider: true,
  paymentRef: true,
  invoiceRef: true,
  packKey: true,
  priceBookVersionId: true,
  status: true,
  currency: true,
  expectedMinor: true,
  taxInclusive: true,
  amountMinor: true,
  taxMinor: true,
  refundedMinor: true,
  refundedMicros: true,
  dispute: true,
  disputeMicros: true,
  paidAt: true,
  refundFailedMicros: true,
  refundFailedMinor: true,
  refundFailedAt: true,
  otherRefundMicros: true,
  topUp: true,
  savesPaymentMethod: true,
  createdAt: true,
  lot: { select: { id: true, amountMicros: true } },
} as const;

type PaymentRow = Prisma.BillingPaymentGetPayload<{ select: typeof PAYMENT_SELECT }>;

function nothing(outcome: PaymentReconciled['outcome']): PaymentReconciled {
  return {
    outcome,
    paymentId: null,
    status: null,
    lotId: null,
    reversedMicros: 0n,
    movedMicros: 0n,
  };
}

/** The platform's record of the payment: by `purchaseId`, else by its reference. */
async function findPayment(
  tx: Prisma.TransactionClient,
  providerKey: string,
  payment: ProviderPayment
): Promise<PaymentRow | null> {
  if (payment.purchaseId !== null) {
    const row = await tx.billingPayment.findUnique({
      where: { id: payment.purchaseId },
      select: PAYMENT_SELECT,
    });
    if (row && row.provider === providerKey) return row;
  }
  return tx.billingPayment.findUnique({
    where: { provider_paymentRef: { provider: providerKey, paymentRef: payment.ref } },
    select: PAYMENT_SELECT,
  });
}

/** The pack's amount and expiry in the payment's own version. */
async function packOf(row: PaymentRow): Promise<{ micros: bigint; days: number | null }> {
  const version = await publishedPriceBookVersion(row.priceBookVersionId);
  const pack = version?.content.packs.find((p) => p.key === row.packKey);
  const price = pack?.prices[row.currency];
  if (!pack || !price) {
    // A published version never changes, so the checkout's pack is still there.
    throw new Error(
      `Payment ${row.id} names pack "${row.packKey}" in ${row.currency}, which price list version ${row.priceBookVersionId} does not hold`
    );
  }
  return { micros: price.micros, days: pack.expiresAfterDays };
}

/** Take `amount` back for a payment: from its lot first, then by `rule`. */
async function takeBack(
  ledger: LockedLedger,
  lotId: string,
  kind: 'REFUND' | 'DISPUTE',
  amount: bigint,
  rule: RefundRule,
  reason: string
): Promise<void> {
  if (amount <= 0n) return;
  const { takenMicros } = await ledger.takeFromLot(lotId, kind, amount, new Movement(), {
    reason,
  });
  const rest = amount - takenMicros;
  // Past the lot: drawn from the org's other lots in debit order, and past
  // them the balance goes negative; or, under lot_only, given away.
  if (rest > 0n && rule === 'claw_back') await ledger.draw(kind, rest, { reason });
}

/**
 * Bring the platform's record of one payment, and the org's balance, up to
 * the provider's state. Runs inside the webhook's transaction, as the org,
 * after the fetch; it takes the org's account row itself.
 */
export async function reconcilePayment(
  tx: Prisma.TransactionClient,
  input: { orgId: string; providerKey: string; payment: ProviderPayment; now?: Date }
): Promise<PaymentReconciled> {
  const { orgId, providerKey, payment } = input;
  const now = input.now ?? new Date();
  const fields = { provider: providerKey, orgId, paymentRef: payment.ref };

  if (payment.orgId !== null && payment.orgId !== orgId) {
    logger.warn('billing: payment not applied: its metadata names another organisation', {
      ...fields,
      namedOrgId: payment.orgId,
    });
    return nothing('not_applied');
  }
  const found = await findPayment(tx, providerKey, payment);
  if (!found) {
    // A subscription's invoice, or a payment made in the provider's dashboard.
    logger.info('billing: payment event for a payment the platform did not start', fields);
    return nothing('no_payment');
  }
  if (found.orgId !== orgId) {
    logger.warn('billing: payment not applied: it belongs to another organisation', {
      ...fields,
      paymentId: found.id,
    });
    return nothing('not_applied');
  }

  if (
    found.topUp &&
    found.lot === null &&
    found.status === 'PENDING' &&
    found.paymentRef === null &&
    payment.status !== 'paid'
  ) {
    // A top-up whose charge the job has not yet recorded an answer for: the
    // job records it (the pause, the emails), so an event that beats it
    // changes nothing here (t-1218 review round 1). A paid one is credited.
    return { ...nothing('unchanged'), paymentId: found.id, status: found.status };
  }

  const rule: RefundRule = aiCharging()?.refundRule ?? 'claw_back';
  const reason = `payment ${payment.ref}`;
  const amountMinor = payment.amountMinor;
  const refundedMinor = payment.refundedMinor < amountMinor ? payment.refundedMinor : amountMinor;

  const { result, movedMicros } = await withAccountLockIn(
    tx,
    orgId,
    async (ledger) => {
      // Read again under the account row: staff resolve a failed refund under
      // the same lock, so what was read before it may be stale (review round 1).
      const row =
        (await tx.billingPayment.findUnique({ where: { id: found.id }, select: PAYMENT_SELECT })) ??
        found;
      let lot = row.lot;
      let madeLotId: string | null = null;
      if (lot === null && payment.status === 'paid') {
        const pack = await packOf(row);
        const paid = row.taxInclusive ? amountMinor + payment.taxMinor : amountMinor;
        if (paid !== row.expectedMinor) {
          // The provider's state wins: the mismatch is an operator's setup
          // error to fix (a price that differs from the price list).
          logger.error('billing: a pack was paid at a price other than the price list’s', {
            ...fields,
            paymentId: row.id,
            expectedMinor: row.expectedMinor.toString(),
            paidMinor: paid.toString(),
            taxInclusive: row.taxInclusive,
          });
        }
        if (payment.currency !== row.currency) {
          logger.error('billing: a pack was paid in a currency other than the one sold', {
            ...fields,
            paymentId: row.id,
            sold: row.currency,
            paid: payment.currency,
          });
        }
        const held = ledger.account.currency;
        if (held === null) {
          // The first thing to fix the currency (prepaid-balances.md#currency).
          await tx.orgBillingAccount.update({ where: { orgId }, data: { currency: row.currency } });
        } else if (held !== row.currency) {
          logger.error('billing: a pack was sold in a currency other than the account’s', {
            ...fields,
            paymentId: row.id,
            account: held,
            sold: row.currency,
          });
        }
        const credited = await ledger.credit(
          'PURCHASE',
          'PURCHASE',
          pack.micros,
          {
            moneyValueMinor: amountMinor,
            currency: payment.currency,
            expiresAt: pack.days === null ? null : new Date(now.getTime() + pack.days * DAY_MS),
            priceBookVersionId: row.priceBookVersionId,
            paymentId: row.id,
          },
          { reason }
        );
        madeLotId = credited.lotId;
        lot = { id: credited.lotId, amountMicros: pack.micros };
      }

      let refundedMicros = row.refundedMicros;
      let disputeMicros = row.disputeMicros;
      let reversed = 0n;
      if (lot !== null) {
        // A share staff settled another way (t-1232) stands as refunded: a
        // later refund at the provider is taken on top of it (review round 1).
        const other = row.otherRefundMicros;
        const planned = planReversal(
          { lotMicros: lot.amountMicros, refundedMicros: refundedMicros - other, disputeMicros },
          { refundedMinor, amountMinor, dispute: payment.dispute }
        );
        // Never past the lot: a refund that stands again on top of a settled
        // one takes only what the lot has not accounted for.
        const room = lot.amountMicros - refundedMicros;
        const refundShare =
          planned.refundMicros < room ? planned.refundMicros : room > 0n ? room : 0n;
        const disputeLeft = room - refundShare;
        const plan = {
          refundMicros: refundShare,
          disputeMicros: planned.appliesDispute && disputeLeft > 0n ? disputeLeft : 0n,
          appliesDispute: planned.appliesDispute,
        };
        // What expired unused counts as already taken back (t-1231): each
        // share takes nothing for the lapsed part it falls on.
        const lapsed =
          plan.refundMicros > 0n || plan.disputeMicros > 0n ? await lapsedMicrosOf(tx, lot.id) : 0n;
        const refundTake =
          plan.refundMicros -
          lapsedShareMicros(lot.amountMicros, lapsed, refundedMicros, plan.refundMicros);
        await takeBack(ledger, lot.id, 'REFUND', refundTake, rule, reason);
        refundedMicros += plan.refundMicros;
        let disputeTake = 0n;
        if (plan.appliesDispute) {
          // A lost dispute is always clawed back, whatever the app's rule
          // (owner ruling): the money is gone. Its share, like a refund's,
          // takes nothing for what lapsed.
          disputeTake =
            plan.disputeMicros -
            lapsedShareMicros(lot.amountMicros, lapsed, refundedMicros, plan.disputeMicros);
          await takeBack(ledger, lot.id, 'DISPUTE', disputeTake, 'claw_back', reason);
          disputeMicros = plan.disputeMicros;
        }
        reversed = refundTake + disputeTake;
      }

      // A refund that failed after its credits were taken (t-1232): marked
      // for staff, with no ledger entry and no balance change.
      const held =
        row.refundFailedMicros !== null && row.refundFailedAt !== null
          ? { micros: row.refundFailedMicros, minor: row.refundFailedMinor, at: row.refundFailedAt }
          : null;
      const mark =
        lot === null
          ? held
          : refundFailureMark({
              lotMicros: lot.amountMicros,
              refundedMicros,
              otherRefundMicros: row.otherRefundMicros,
              disputeApplied: disputeMicros !== null,
              standingMinor: refundedMinor,
              amountMinor,
              // Zero reported failed is no amount named (review round 1).
              failedMinor:
                payment.refundFailedMinor !== undefined && payment.refundFailedMinor > 0n
                  ? payment.refundFailedMinor
                  : null,
              held,
              now,
            });
      if (mark !== null && (held === null || mark.micros > held.micros)) {
        logger.warn(
          'billing: a pack’s refund failed at the provider after its credits were taken',
          {
            ...fields,
            paymentId: row.id,
            refundFailedMicros: mark.micros.toString(),
          }
        );
      }

      // A top-up once failed stays failed until it is paid: lifting it back
      // to PENDING could put two in flight (review round 2).
      const next = nextStatus(row.status, lot !== null, payment, refundedMinor);
      const status = row.topUp && row.status === 'FAILED' && next === 'PENDING' ? 'FAILED' : next;
      if (row.topUp && lot === null && status === 'FAILED' && row.status !== 'FAILED') {
        // A top-up the provider failed after the job recorded its answer:
        // top-up pauses, as after a decline, and is not retried (t-1218).
        await tx.orgBillingAccount.updateMany({
          where: { orgId, topUpEnabled: true, topUpPausedAt: null },
          data: { topUpPausedAt: now, topUpDueAt: null },
        });
      }
      if (lot !== null && payment.status === 'failed') {
        logger.warn('billing: the provider reports a paid pack’s payment as failed; kept', {
          ...fields,
          paymentId: row.id,
        });
      }
      // A top-up waiting for its cardholder keeps the reference it was
      // charged under until a payment succeeds: a failure reported for the
      // first attempt does not move it (t-1218).
      const keepRef = row.status === 'NEEDS_CUSTOMER' && lot === null && row.paymentRef !== null;
      const data = {
        paymentRef: keepRef ? row.paymentRef : payment.ref,
        status,
        dispute: DISPUTE[payment.dispute],
        refundedMicros,
        disputeMicros,
        refundFailedMicros: mark?.micros ?? null,
        refundFailedMinor: mark?.minor ?? null,
        refundFailedAt: mark?.at ?? null,
        ...(lot !== null
          ? {
              amountMinor,
              taxMinor: payment.taxMinor,
              refundedMinor,
              invoiceRef: payment.invoiceRef,
            }
          : {}),
      };
      const changed =
        madeLotId !== null ||
        reversed > 0n ||
        row.paymentRef !== data.paymentRef ||
        row.status !== data.status ||
        row.dispute !== data.dispute ||
        row.refundedMicros !== data.refundedMicros ||
        row.disputeMicros !== data.disputeMicros ||
        row.refundFailedMicros !== data.refundFailedMicros ||
        row.refundFailedMinor !== data.refundFailedMinor ||
        row.refundFailedAt?.getTime() !== data.refundFailedAt?.getTime() ||
        (lot !== null &&
          (row.amountMinor !== amountMinor ||
            row.taxMinor !== payment.taxMinor ||
            row.refundedMinor !== refundedMinor ||
            row.invoiceRef !== payment.invoiceRef));
      if (madeLotId !== null && !row.topUp && row.savesPaymentMethod) {
        await resumeTopUp(tx, orgId, row.createdAt);
      }
      if (changed) {
        await tx.billingPayment.update({
          where: { id: row.id },
          data: {
            ...data,
            ...(disputeMicros !== null && row.disputeMicros === null
              ? { disputeAppliedAt: now }
              : {}),
            ...(madeLotId !== null && row.paidAt === null ? { paidAt: now } : {}),
          },
        });
      }
      return {
        outcome: changed ? ('applied' as const) : ('unchanged' as const),
        paymentId: row.id,
        status,
        lotId: madeLotId,
        reversedMicros: reversed,
      };
    },
    now
  );
  return { ...result, movedMicros };
}

/**
 * A pack bought through a checkout that saved the card resumes automatic
 * top-up (t-1218, `prepaid-balances.md#when-a-charge-does-not-go-through`):
 * the pause is lifted when it began before that checkout did, so a card
 * saved before a later decline does not undo the pause.
 */
async function resumeTopUp(
  tx: Prisma.TransactionClient,
  orgId: string,
  checkoutAt: Date
): Promise<void> {
  const resumed = await tx.orgBillingAccount.updateMany({
    where: { orgId, topUpEnabled: true, topUpPausedAt: { lte: checkoutAt } },
    data: { topUpPausedAt: null },
  });
  if (resumed.count > 0) {
    logger.info('billing: a pack bought with the card saved resumes automatic top-up', { orgId });
  }
}

/**
 * Where the payment stands after this reconcile. Once it has its lot it is
 * `PAID`, or `REFUNDED` when refunded in full. Before then it follows the
 * provider: `failed` fails it, and `pending` lifts one the platform failed
 * as abandoned back to `PENDING`. A top-up waiting for its cardholder
 * (`NEEDS_CUSTOMER`) moves only once it is paid (t-1218).
 */
export function nextStatus(
  current: BillingPaymentStatus,
  hasLot: boolean,
  payment: Pick<ProviderPayment, 'status' | 'amountMinor'>,
  refundedMinor: bigint
): BillingPaymentStatus {
  if (hasLot) {
    return payment.amountMinor > 0n && refundedMinor >= payment.amountMinor ? 'REFUNDED' : 'PAID';
  }
  if (current === 'NEEDS_CUSTOMER') return current;
  return payment.status === 'failed' ? 'FAILED' : 'PENDING';
}

/** An org with a pack's refund that failed at the provider, unresolved (t-1232). */
export interface OrgWithFailedRefund {
  orgId: string;
  orgName: string;
}

/**
 * Orgs holding a payment whose refund failed at the provider after its
 * credits were taken, and that staff have not yet resolved (§144 t-1232),
 * by id and name only, oldest mark first, at most 100: config health's
 * presence check. Amounts are on the org's staff page, not here.
 */
export async function orgsWithFailedRefunds(): Promise<OrgWithFailedRefund[]> {
  const read = () =>
    prisma.billingPayment.findMany({
      where: { refundFailedAt: { not: null }, orgId: { not: null } },
      orderBy: [{ refundFailedAt: 'asc' }, { id: 'asc' }],
      distinct: ['orgId'],
      take: 100,
      select: { orgId: true, org: { select: { name: true } } },
    });
  const rows = isMultiTenant()
    ? await runAsSystem('billing: orgs with a pack refund that failed', read)
    : await read();
  const seen = new Map<string, string>();
  for (const row of rows) {
    if (row.orgId !== null && row.org !== null && !seen.has(row.orgId)) {
      seen.set(row.orgId, row.org.name);
    }
  }
  return [...seen].slice(0, 100).map(([orgId, orgName]) => ({ orgId, orgName }));
}
