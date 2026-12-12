/**
 * What a cost row is charged (§144 t-1215,
 * `.context/billing/prepaid-balances.md#pricing-rules`).
 *
 * {@link priceAiCall} answers it for one org at one date: it resolves the
 * org's version and terms (`resolveOrgPricing()`), then prices the row by the
 * rule the app chose (`setAiCharging()`): cost plus markup, per native token,
 * or a rule the app registered. It moves no money and writes nothing:
 * t-1216 debits what it answers.
 *
 * **No float after the first lines.** A cost row's dollar amounts are floats.
 * Each amount the rule needs (the total, and under per native token the
 * part that is not tokens, subtracted in dollars first) is turned into whole
 * micro-dollars once, by
 * {@link toMicroUsd} (`Math.round(usd × 1,000,000)`), at the top of the
 * pricing function. Everything after is `bigint` arithmetic. A charge is
 * computed exactly as a fraction and rounded half up to a whole micro once
 * ({@link divideRoundHalfUp}).
 *
 * **A rule is pure.** The built-in rules ({@link chargeCostPlusMarkup},
 * {@link chargePerNativeToken}) and an app's rule read only the cost row, the
 * org's terms and the version's content, so the same inputs always give the
 * same charge, and a charge can be explained later from its recorded version
 * and terms.
 */

import type { AiCharging, AiCostRow, PricingRuleTerms } from '@/lib/billing/ai-charging';
import { aiCharging, pricingRuleOf } from '@/lib/billing/plans';
import {
  balanceKeyOf,
  resolveOrgPricing,
  type OrgPricing,
  type PublishedPriceBookVersion,
} from '@/lib/billing/price-book';
import { logger } from '@/lib/logging';
import type { PriceBookContent } from '@/lib/validations/price-book';

/** Why a call is charged nothing. */
export type NotChargedReason =
  'local' | 'own_key' | 'exempt' | 'refused_unpriced' | 'unpriced_cost';

/** What one cost row is charged. */
export interface AiCharge {
  /** Micros of the balance's unit; `0n` for a call that is not charged. */
  chargeMicros: bigint;
  notCharged: null | NotChargedReason;
  /** The rule that priced it: `cost_plus_markup`, `per_native_token`, or the app's. */
  ruleKey: string;
  priceBookVersionId: string;
  tierKey: string | null;
  /** The markup applied, when one was (for an own-key fee, its rate). */
  markupBps: number | null;
  /** Per native token only: part of the call had no rate, and was charged at cost plus the fallback markup. */
  usedFallback: boolean;
  /** No version was in force at `at`, so the earliest published one priced it. */
  lateVersion: boolean;
  /** What the balance is held in: `unit`, or a currency code. */
  balanceKey: string;
}

/** Why {@link priceAiCall} could not answer at all. */
export class AiPricingError extends Error {
  constructor(
    readonly code: 'ai_charging_off' | 'no_price_book',
    message: string
  ) {
    super(message);
    this.name = 'AiPricingError';
  }
}

const MICROS = 1_000_000n;
const BPS = 10_000n;

/**
 * The one place a float crosses: US dollars to whole micro-dollars. A value
 * that is not a finite number of zero or more is zero, logged: a cost row
 * never holds one, and a charge must not be negative or NaN.
 */
export function toMicroUsd(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) {
    if (usd !== 0) logger.warn('billing: a cost row amount is not a dollar figure', { usd });
    return 0n;
  }
  return BigInt(Math.round(usd * 1_000_000));
}

/** A token count as a `bigint`: a whole number of zero or more, else zero. */
function tokens(count: number | null): bigint {
  if (count === null || !Number.isFinite(count) || count <= 0) return 0n;
  return BigInt(Math.trunc(count));
}

function atMost(value: bigint, limit: bigint): bigint {
  return value < limit ? value : limit;
}

/** `numerator ÷ denominator`, rounded half up, for numerator ≥ 0 and denominator > 0. */
export function divideRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Whether the cost row is one nobody could price (`metadata.pricing: 'unknown'`). */
function isUnpricedRow(cost: AiCostRow): boolean {
  const { metadata } = cost;
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    'pricing' in metadata &&
    metadata.pricing === 'unknown'
  );
}

/** What a built-in rule answers, before the version and tier are added. */
export interface RuleCharge {
  chargeMicros: bigint;
  notCharged: null | 'refused_unpriced' | 'unpriced_cost';
  markupBps: number | null;
  usedFallback: boolean;
}

function chargedOrUnpriced(cost: AiCostRow, charge: Omit<RuleCharge, 'notCharged'>): RuleCharge {
  // A row nobody could price is charged on whatever cost it carries; when
  // that is nothing the entry still says why, so the sweep settles it.
  const unpriced = charge.chargeMicros === 0n && isUnpricedRow(cost);
  return { ...charge, notCharged: unpriced ? 'unpriced_cost' : null };
}

const REFUSED: RuleCharge = {
  chargeMicros: 0n,
  notCharged: 'refused_unpriced',
  markupBps: null,
  usedFallback: false,
};

/**
 * Cost plus markup:
 * `costMicroUsd × (10,000 + markupBps) × microsPerUsd ÷ (10,000 × 1,000,000)`.
 * With no conversion for the balance's key in the version, nothing can be
 * charged: `refused_unpriced`.
 */
export function chargeCostPlusMarkup(
  cost: AiCostRow,
  terms: Pick<PricingRuleTerms, 'markupBps' | 'balanceKey'>,
  content: PriceBookContent
): RuleCharge {
  const rate = content.microsPerUsd[terms.balanceKey];
  if (rate === undefined) return REFUSED;
  const costMicroUsd = toMicroUsd(cost.totalCostUsd);
  const chargeMicros = divideRoundHalfUp(
    costMicroUsd * (BPS + BigInt(terms.markupBps)) * rate,
    BPS * MICROS
  );
  return chargedOrUnpriced(cost, { chargeMicros, markupBps: terms.markupBps, usedFallback: false });
}

/**
 * Per native token: the model's rates in the version, per million tokens,
 * for uncached input, cache reads, cache writes and output. What has no rate
 * (a model the version does not rate, and the parts of a call that are not
 * tokens) is charged at cost plus the version's fallback markup; with no
 * fallback, a model with no rate is `refused_unpriced`, and a rated model's
 * other parts are charged nothing.
 */
export function chargePerNativeToken(
  cost: AiCostRow,
  terms: Pick<PricingRuleTerms, 'balanceKey'>,
  content: PriceBookContent
): RuleCharge {
  const fallback = content.fallbackMarkupBps;
  const conversion = content.microsPerUsd[terms.balanceKey];
  const rates = content.tokenRates[cost.model]?.[terms.balanceKey];

  if (rates === undefined) {
    if (fallback === null || conversion === undefined) return REFUSED;
    const chargeMicros = divideRoundHalfUp(
      toMicroUsd(cost.totalCostUsd) * (BPS + BigInt(fallback)) * conversion,
      BPS * MICROS
    );
    return chargedOrUnpriced(cost, { chargeMicros, markupBps: fallback, usedFallback: true });
  }

  // `inputTokens` includes the cached ones: charging it whole at the input
  // rate would charge them twice. The cache counts are clamped as the cost
  // tracker clamps them (reads to the input, writes to what reads leave), so a
  // provider over-reporting one never charges more input than there was.
  const input = tokens(cost.inputTokens);
  const cacheRead = atMost(tokens(cost.cacheReadTokens), input);
  const cacheWrite = atMost(tokens(cost.cacheWriteTokens), input - cacheRead);
  const uncached = input - cacheRead - cacheWrite;
  // Micros × tokens; ÷ 1,000,000 once, below.
  const tokenPart =
    uncached * rates.input +
    cacheRead * (rates.cacheRead ?? rates.input) +
    cacheWrite * (rates.cacheWrite ?? rates.input) +
    tokens(cost.outputTokens) * rates.output;

  // The parts that are not tokens: what the row cost beyond its token costs.
  // Subtracted in dollars and converted once: converting the three amounts
  // separately and subtracting would turn their rounding into a phantom
  // micro-dollar of "other" cost on ordinary calls.
  // A cost with no tokens behind it is not a token cost: an attachment or a
  // transcription row carries its whole fee as `inputCostUsd` with no input
  // tokens, and the rate would charge it nothing.
  const otherUsd =
    cost.totalCostUsd -
    (input > 0n ? cost.inputCostUsd : 0) -
    (tokens(cost.outputTokens) > 0n ? cost.outputCostUsd : 0);
  const otherMicroUsd = Number.isFinite(otherUsd) && otherUsd > 0 ? toMicroUsd(otherUsd) : 0n;
  const chargeOther = otherMicroUsd > 0n && fallback !== null && conversion !== undefined;

  // tokenPart ÷ 10⁶ + other × (10⁴ + fallback) × conversion ÷ 10¹⁰, as one
  // fraction over 10¹⁰, so it is rounded once.
  const numerator =
    tokenPart * BPS + (chargeOther ? otherMicroUsd * (BPS + BigInt(fallback)) * conversion : 0n);
  const chargeMicros = divideRoundHalfUp(numerator, BPS * MICROS);
  return chargedOrUnpriced(cost, {
    chargeMicros,
    markupBps: chargeOther ? fallback : null,
    usedFallback: chargeOther,
  });
}

/** The own-key fee: vendor cost times the fee rate, converted as cost plus markup converts. */
function chargeOwnKeyFee(
  cost: AiCostRow,
  feeBps: number,
  balanceKey: string,
  content: PriceBookContent
): RuleCharge {
  const rate = content.microsPerUsd[balanceKey];
  if (rate === undefined) return REFUSED;
  const chargeMicros = divideRoundHalfUp(
    toMicroUsd(cost.totalCostUsd) * BigInt(feeBps) * rate,
    BPS * MICROS
  );
  return chargedOrUnpriced(cost, { chargeMicros, markupBps: feeBps, usedFallback: false });
}

/** An app's rule, checked; `null` when it threw or answered something that is not a charge. */
function runAppRule(
  ruleKey: string,
  cost: AiCostRow,
  terms: PricingRuleTerms,
  version: PublishedPriceBookVersion,
  orgId: string
): bigint | null {
  const rule = pricingRuleOf(ruleKey);
  if (!rule) {
    logger.error('billing: the app’s pricing rule is not registered; priced by cost plus markup', {
      ruleKey,
      orgId,
    });
    return null;
  }
  let answer: unknown;
  try {
    answer = rule.price({
      cost: Object.freeze({ ...cost }),
      terms: Object.freeze({ ...terms }),
      version: { id: version.id, number: version.number, content: version.content },
    });
  } catch (error) {
    logger.error('billing: the app’s pricing rule threw; priced by cost plus markup', {
      ruleKey,
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  const charge =
    typeof answer === 'object' && answer !== null && 'chargeMicros' in answer
      ? answer.chargeMicros
      : undefined;
  if (typeof charge !== 'bigint' || charge < 0n) {
    logger.error(
      'billing: the app’s pricing rule answered something that is not a charge; priced by cost plus markup',
      { ruleKey, orgId, answered: typeof charge === 'bigint' ? charge.toString() : typeof charge }
    );
    return null;
  }
  return charge;
}

/**
 * Price one cost row under the org's resolved pricing. Pure given its inputs.
 * `askExempt: false` prices it as chargeable without asking the app's
 * `exempt()`: the charge path decided that when the call was made (t-1235).
 */
export function priceUnder(
  charging: AiCharging,
  pricing: OrgPricing,
  input: { orgId: string; cost: AiCostRow; currency?: string | null; askExempt?: boolean }
): AiCharge {
  const { cost, orgId } = input;
  const balanceKey = balanceKeyOf(charging, input.currency);
  const { content } = pricing.version;
  const base = {
    priceBookVersionId: pricing.version.id,
    tierKey: pricing.tierKey,
    lateVersion: pricing.lateVersion,
    balanceKey,
  };
  const notCharged = (reason: NotChargedReason): AiCharge => ({
    ...base,
    chargeMicros: 0n,
    notCharged: reason,
    ruleKey: charging.rule,
    markupBps: null,
    usedFallback: false,
  });

  if (cost.isLocal) return notCharged('local');
  let exempt = false;
  try {
    exempt = input.askExempt !== false && charging.exempt({ orgId }) === true;
  } catch (error) {
    // Charged rather than given away: the operator can refund a charge, and
    // cannot recover one never made.
    logger.error('billing: the app’s exempt() threw; the org is charged', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  if (exempt) return notCharged('exempt');

  if (cost.ownKey) {
    if (!charging.ownKeyFee || pricing.ownKeyFeeBps === null) return notCharged('own_key');
    const fee = chargeOwnKeyFee(cost, pricing.ownKeyFeeBps, balanceKey, content);
    return { ...base, ...fee, ruleKey: charging.rule };
  }

  const terms: PricingRuleTerms = {
    tierKey: pricing.tierKey,
    markupBps: pricing.markupBps,
    ownKeyFeeBps: pricing.ownKeyFeeBps,
    balanceKey,
    pinned: pricing.pinned,
  };

  if (charging.rule === 'per_native_token') {
    return { ...base, ...chargePerNativeToken(cost, terms, content), ruleKey: charging.rule };
  }
  if (charging.rule !== 'cost_plus_markup') {
    const charge = runAppRule(charging.rule, cost, terms, pricing.version, orgId);
    if (charge !== null) {
      return {
        ...base,
        chargeMicros: charge,
        notCharged: null,
        ruleKey: charging.rule,
        markupBps: null,
        usedFallback: false,
      };
    }
  }
  // The entry records the rule that actually priced it.
  return {
    ...base,
    ...chargeCostPlusMarkup(cost, terms, content),
    ruleKey: 'cost_plus_markup',
  };
}

/**
 * What a cost row is charged, for an org, as of `at` (the cost row's
 * `createdAt`, so a charge made late is priced as of the call). `currency` is
 * the org's billing currency under a money way; left out, the app's first.
 * Throws {@link AiPricingError} when charging is off or no version has been
 * published: there is then nothing to price by.
 */
export async function priceAiCall(input: {
  orgId: string;
  at: Date;
  cost: AiCostRow;
  currency?: string | null;
  /** False when the caller decided chargeability when the call was made (t-1235). */
  askExempt?: boolean;
}): Promise<AiCharge> {
  const charging = aiCharging();
  if (!charging) {
    throw new AiPricingError(
      'ai_charging_off',
      'AI charging is off: the app chose no way to charge'
    );
  }
  const pricing = await resolveOrgPricing(input.orgId, input.at);
  if (!pricing) {
    throw new AiPricingError('no_price_book', 'No price book version has been published');
  }
  return priceUnder(charging, pricing, input);
}
