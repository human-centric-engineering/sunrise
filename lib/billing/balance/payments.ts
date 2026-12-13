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
 * 2. **Refunds and a lost dispute** are kept as records, each with its
 *    credits decision (t-1239, `refund-decisions.ts`): Sunrise hears a
 *    refund's amount and never why, so the app's rule decides, or leaves it
 *    for a person. A refund the provider later reports failed marks its
 *    record.
 *
 * Reconciling is idempotent on the provider's state, so replayed and
 * reordered events converge: a refund's event arriving before the payment's
 * finds a paid, refunded payment and applies both.
 *
 * Which records a provider's state calls for is pure (`planReversals`), so
 * it is tested without a database.
 */

import type { BillingPaymentDispute, BillingPaymentStatus, Prisma } from '@prisma/client';

import { withAccountLockIn } from '@/lib/billing/balance/ledger';
import { syncReversals } from '@/lib/billing/balance/refund-decisions';
import { publishedPriceBookVersion } from '@/lib/billing/price-book';
import type { ProviderPayment } from '@/lib/billing/provider';
import { logger } from '@/lib/logging';

const DAY_MS = 24 * 60 * 60 * 1000;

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
   * What the app's rule removed for refunds and a lost dispute this
   * reconcile, in micros (zero or more). A record left for a person removes
   * nothing until it is decided.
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
  dispute: true,
  paidAt: true,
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

  const reason = `payment ${payment.ref}`;
  const amountMinor = payment.amountMinor;
  const refundedMinor = payment.refundedMinor < amountMinor ? payment.refundedMinor : amountMinor;

  const { result, movedMicros } = await withAccountLockIn(
    tx,
    orgId,
    async (ledger) => {
      // Read again under the account row: staff decide a refund under the
      // same lock, so what was read before it may be stale (review round 1).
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

      // Refunds and a lost dispute: a record each, and the app's rule (t-1239).
      const synced =
        lot === null
          ? null
          : await syncReversals(ledger, {
              payment: { id: row.id, orgId, packKey: row.packKey, currency: row.currency },
              provider: payment,
            });
      const reversed = synced?.removedMicros ?? 0n;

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
        (synced !== null && (synced.created > 0 || synced.failed > 0)) ||
        row.paymentRef !== data.paymentRef ||
        row.status !== data.status ||
        row.dispute !== data.dispute ||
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
