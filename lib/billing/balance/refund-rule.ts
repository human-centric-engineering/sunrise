/**
 * What a refund or a lost dispute does to an org's credits: the facts an
 * app's rule is given, the three answers it may give, and Sunrise's defaults
 * (§144 t-1239, `.context/billing/prepaid-balances.md#refunds-and-disputes`).
 *
 * Sunrise hears a refund's amount and never why. Goodwill, a pack bought by
 * mistake and a price correction look the same, so a refund has no fixed
 * effect on credits: the app's rule (`refundDecision` on `setAiCharging()`)
 * answers **remove this many**, **remove nothing**, or **leave it for a
 * person**. With none set, {@link defaultRefundDecision} leaves a refund for
 * a person and removes a lost dispute's credits.
 *
 * Pure: no database, so a fork's rule and Sunrise's default are tested alone.
 */

/** A refund, or a dispute the org lost. */
export type RefundKind = 'refund' | 'dispute';

/**
 * How far a removal may reach. `pack`: only the pack's own unused credits.
 * `balance`: then the org's other credits, in debit order, never below zero.
 * `below_zero`: then past them, leaving the balance negative (a shortfall
 * the next credits settle first).
 */
export const REMOVAL_REACHES = ['pack', 'balance', 'below_zero'] as const;
export type RemovalReach = (typeof REMOVAL_REACHES)[number];

/** Whether a value names one of the {@link REMOVAL_REACHES}. */
export function isRemovalReach(value: unknown): value is RemovalReach {
  return typeof value === 'string' && (REMOVAL_REACHES as readonly string[]).includes(value);
}

/** What the rule is told about one refund or lost dispute. */
export interface RefundFacts {
  /** The record Sunrise keeps for it. */
  recordId: string;
  orgId: string;
  paymentId: string;
  /** The pack's key in the price list it was bought from. */
  packKey: string;
  kind: RefundKind;
  /** Lower-case ISO 4217. */
  currency: string;
  /** What was paid for the pack, before tax, in minor units. */
  paidMinor: bigint;
  /** What the provider reports refunded of it so far, this refund included, before tax. */
  refundedMinor: bigint;
  /** This refund's amount, or the lost dispute's (what was paid less what was refunded). */
  amountMinor: bigint;
  /** The provider's reason code (Stripe: `requested_by_customer`), when it gave one. */
  reason: string | null;
  /** A free-text note the refund carried (a fork's own refund button can put its reason here). */
  note: string | null;
  /** Of the pack's credits, in micros of the balance's unit. */
  credits: {
    /** What the pack added. */
    packMicros: bigint;
    /** What is left of it to spend. */
    unusedMicros: bigint;
    /** What was spent from it. */
    usedMicros: bigint;
    /** What lapsed unused. Never removed again, whatever the rule answers. */
    expiredMicros: bigint;
    /** What earlier decisions for this payment already removed (less anything given back). */
    removedMicros: bigint;
    /**
     * The most a removal can take now: the pack less what expired and less
     * what was already removed. A larger answer is cut to it.
     */
    removableMicros: bigint;
  };
}

/** What the rule answers. */
export type RefundDecision =
  /** Remove this many credits (cut to `removableMicros`), reaching as far as `reach` says. */
  | { action: 'remove'; micros: bigint; reach: RemovalReach; reason?: string }
  /** Remove nothing: the record is decided, and the balance is left alone. */
  | { action: 'keep'; reason?: string }
  /** Leave it for a person: the record waits, undecided, on the staff org page. */
  | { action: 'ask' };

/** An app's rule: given the facts, its answer. May be async; it must not call the provider. */
export type RefundDecisionRule = (facts: RefundFacts) => RefundDecision | Promise<RefundDecision>;

/**
 * Sunrise's default. A refund is left for a person: Sunrise cannot tell
 * goodwill from a refund of an unused pack. A lost dispute removes the pack's
 * credits less what was already removed for the payment, and may take the
 * balance below zero: the money is gone (owner ruling, 6 Dec 2026, now a
 * default). Credits that expired are never removed again, here or under any
 * rule (t-1231).
 */
export function defaultRefundDecision(facts: RefundFacts): RefundDecision {
  if (facts.kind === 'refund') return { action: 'ask' };
  return {
    action: 'remove',
    micros: facts.credits.packMicros - facts.credits.removedMicros,
    reach: 'below_zero',
    reason: 'lost dispute (Sunrise default)',
  };
}

const MAX_DECISION_REASON = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A rule's answer, checked: what it said, or `null` when it is not one of the
 * three answers (which leaves the record for a person, as a throw does).
 */
export function checkDecision(answer: unknown): RefundDecision | null {
  if (!isRecord(answer)) return null;
  const raw = answer.reason;
  if (raw !== undefined && (typeof raw !== 'string' || raw.length > MAX_DECISION_REASON)) {
    return null;
  }
  // A blank reason is no reason: the record names the rule instead (review round 1).
  const reason = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
  const why = reason === undefined ? {} : { reason };
  if (answer.action === 'ask') return { action: 'ask' };
  if (answer.action === 'keep') return { action: 'keep', ...why };
  if (answer.action === 'remove') {
    const { micros, reach } = answer;
    if (typeof micros !== 'bigint' || micros < 0n) return null;
    if (!isRemovalReach(reach)) return null;
    // Removing nothing is keeping, as staff and decideRefund() name it.
    if (micros === 0n) return { action: 'keep', ...why };
    return { action: 'remove', micros, reach, ...why };
  }
  return null;
}
