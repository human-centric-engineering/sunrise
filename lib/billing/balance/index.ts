/**
 * An org's prepaid balance (§144 t-1216): what an app calls.
 *
 * - {@link debitBalance} / {@link refundDebit}: debit the balance for
 *   anything else the app sells, and give a debit back.
 * - {@link mayStartWork}: whether new paid work may start, naming the limit
 *   reached first (the global or org monthly cap, or the balance).
 * - {@link withAdmittedWork}: run work that already passed its check, so its
 *   calls are not held to the balance.
 *
 * AI use is charged by the platform itself, from `logCost`
 * (`lib/billing/balance/charge.ts`).
 *
 * @see .context/billing/prepaid-balances.md
 */

export {
  BalanceError,
  debitBalance,
  refundDebit,
  type DebitBalanceInput,
  type DebitBalanceResult,
  type RefundDebitResult,
} from '@/lib/billing/balance/debit';
export { isAdmittedWork, withAdmittedWork } from '@/lib/billing/balance/gate';
export {
  decideRefund,
  settleFailedRefund,
  type DecideRefundInput,
  type FailedRefundSettled,
  type RefundActor,
  type RefundDecided,
  type SettleFailedRefundInput,
} from '@/lib/billing/balance/refund-decisions';
export {
  defaultRefundDecision,
  REMOVAL_REACHES,
  type RefundDecision,
  type RefundDecisionRule,
  type RefundFacts,
  type RefundKind,
  type RemovalReach,
} from '@/lib/billing/balance/refund-rule';
export { mayStartWork, type StartWorkAnswer } from '@/lib/billing/balance/start';
