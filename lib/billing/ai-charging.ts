/**
 * How an app charges for AI use, and the pricing rules it registers (§144
 * t-1215, `.context/billing/prepaid-balances.md#charging-in-credits`).
 *
 * An app charges in prepaid credits in its own unit, or not at all. It turns
 * charging on for the install with {@link setAiCharging}, and may
 * add a rule of its own with {@link registerPricingRule}, both from
 * `initAppBilling()` (`lib/app/billing.ts`). Both are held here and are in
 * the billing init gate's snapshot (`lib/billing/plans.ts`), so an init that
 * throws after calling them leaves nothing chosen and no rule registered.
 *
 * **Read through `lib/billing/plans.ts`** (`aiCharging()`,
 * `pricingRuleOf()`), which runs the app's init lazily before the first read
 * (`platform.seam-realm`). This module only holds and checks what the init
 * registers, so it imports nothing that runs the init, and the gate can
 * snapshot it without an import cycle.
 *
 * **At rest** (`setAiCharging()` never called, the shipped state) the reader
 * answers `null` and nothing in billing prices, debits or refuses anything.
 *
 * What is code and what is a row: the unit's name, which rule
 * prices a call and the rule functions are code, here. Every number an org is
 * charged by is a row in a published price book version
 * (`lib/billing/price-book.ts`).
 */

import { isCurrencyCode } from '@/lib/billing/currency';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { ENTITLEMENT_KEY_PATTERN } from '@/lib/validations/tenancy';
import {
  defaultRefundDecision,
  type RefundDecisionRule,
} from '@/lib/billing/balance/refund-rule';
import type { PriceBookContent } from '@/lib/validations/price-book';

/**
 * The ways an org can pay for AI use: prepaid credits in the app's own unit
 * (owner ruling, 12 Dec 2026). A list so a later way is a new value, not a
 * breaking change.
 */
export const AI_CHARGING_WAYS = ['prepaid_unit'] as const;
export type AiChargingWay = (typeof AI_CHARGING_WAYS)[number];

/**
 * Ways an earlier design offered and Sunrise does not: a balance in money,
 * and AI use billed with the subscription after the period. Refused by name,
 * so an app that names one is told why (`.context/billing/prepaid-balances.md#not-built`).
 */
const WAYS_NOT_OFFERED = ['prepaid_money', 'postpaid'] as const;

/** The rules the platform ships; an app's own rule takes any other key. */
export const BUILT_IN_PRICING_RULES = ['cost_plus_markup', 'per_native_token'] as const;
export type BuiltInPricingRule = (typeof BUILT_IN_PRICING_RULES)[number];

/**
 * What automatic top-up does when the pack costs more than the open consent
 * agreed (t-1229, `.context/billing/prepaid-balances.md#consent`): `pause`
 * charges nothing and pauses top-up until the terms are agreed to again;
 * `charge` charges the price in force, never past the monthly maximum.
 */
export const TOP_UP_PRICE_RISE_RULES = ['pause', 'charge'] as const;
export type TopUpPriceRiseRule = (typeof TOP_UP_PRICE_RISE_RULES)[number];

/**
 * How long a failed AI charge may wait before config health warns staff
 * (t-1233, `ai_charging_sweep_failing`), in minutes: Sunrise's default.
 */
export const DEFAULT_WAITING_CHARGE_ALERT_MINUTES = 60;

/**
 * The longest an app may set it: a day. A sweep whose runs fail as a whole
 * never tries the rows behind them, and the sweep looks back a day, so a
 * warning set later would come only after those rows can no longer be charged.
 */
export const MAX_WAITING_CHARGE_ALERT_MINUTES = 24 * 60;

/** The most currencies an app may bill in. A sanity limit, not a design one. */
export const MAX_AI_CHARGING_CURRENCIES = 20;

/** The most pricing rules an app may register. A sanity limit, not a design one. */
export const MAX_PRICING_RULES = 50;

/**
 * The four sections of an org's billing page, in the
 * order Sunrise's page shows them (t-1219). Each is its own component, so a
 * fork can also place one on a page of its own.
 */
export const BILLING_PAGE_SECTIONS = ['balance', 'packs', 'topUp', 'activity'] as const;
export type BillingPageSection = (typeof BILLING_PAGE_SECTIONS)[number];

/**
 * What an org is shown of its balance, as an app declares it beside its way
 * to charge (t-1219, `.context/billing/prepaid-balances.md#display-settings`).
 * Every field is optional; Sunrise's default is in its comment.
 */
export interface AiChargingDisplayDefinition {
  /** Whether the org sees what its balance is worth in money. Default `true`. */
  showWorth?: boolean;
  /** Whether the org sees the reason staff gave for a grant. Default `true`. */
  showGrantReason?: boolean;
  /**
   * The balance, in micros, below which the org is told its balance is low.
   * Left out: twice `reserveMicros`. `null`: never.
   */
  lowBalanceMicros?: bigint | null;
  /** Which sections the org's billing page shows. Default: all four. */
  sections?: readonly BillingPageSection[];
}

/** The display settings, checked and frozen, with Sunrise's defaults filled in. */
export interface AiChargingDisplay {
  readonly showWorth: boolean;
  readonly showGrantReason: boolean;
  /** `null`: the org is never told its balance is low. */
  readonly lowBalanceMicros: bigint | null;
  readonly sections: readonly BillingPageSection[];
}

/** The app's own unit: what an org's balance is counted in. */
export interface AiChargingUnit {
  /** Lower-case letters, digits and underscores: `credits`. */
  key: string;
  singular: string;
  plural: string;
}

/** What an app passes to {@link setAiCharging}. */
export interface AiChargingDefinition {
  /** How orgs pay. Optional: `prepaid_unit`, prepaid credits in the app's unit, is the one way. */
  way?: AiChargingWay;
  /** The unit an org's balance is counted in. Required. */
  unit: AiChargingUnit;
  /** What an org may be billed in, lower-case ISO 4217; the first is the default. */
  currencies: readonly string[];
  /** `cost_plus_markup`, `per_native_token`, or the key of a rule registered first. */
  rule: string;
  /** New work is refused below this balance, in micros (t-1216). Default `0n`. */
  reserveMicros?: bigint;
  /** Whether calls on an org's own key (§137) are charged a fee. Default `false`. */
  ownKeyFee?: boolean;
  /**
   * What a refund or a lost dispute does to the org's credits (t-1239): given
   * the facts, remove this many, remove nothing, or leave it for a person.
   * Default {@link defaultRefundDecision}: a refund waits for a person, a lost
   * dispute removes the pack's credits. A rule that throws leaves it for a
   * person.
   */
  refundDecision?: RefundDecisionRule;
  /** Whether automatic top-up's monthly maximum counts tax (t-1218). Default `true`. */
  topUpMaximumIncludesTax?: boolean;
  /**
   * What automatic top-up does when the pack's price rises above the price
   * the open consent agreed (t-1229). Default `pause`: no charge until the
   * terms are agreed to again. `charge`: charge the price in force.
   */
  topUpPriceRise?: TopUpPriceRiseRule;
  /**
   * How long, in whole minutes, a failed charge may wait to be charged or
   * written off before config health warns staff (t-1233). Default `60`;
   * from 1 to {@link MAX_WAITING_CHARGE_ALERT_MINUTES}.
   */
  waitingChargeAlertMinutes?: number;
  /** Orgs never charged. Default: the install org, whose AI use is the operator's own. */
  exempt?: (org: { orgId: string }) => boolean;
  /** What an org is shown of its balance (t-1219). Default: everything, as Sunrise draws it. */
  display?: AiChargingDisplayDefinition;
}

/** The app's choice, checked and frozen, with its defaults filled in. */
export interface AiCharging {
  readonly way: AiChargingWay;
  readonly unit: Readonly<AiChargingUnit>;
  readonly currencies: readonly string[];
  readonly rule: string;
  readonly reserveMicros: bigint;
  readonly ownKeyFee: boolean;
  /**
   * What a refund or a lost dispute does to credits (t-1239). Always set by
   * {@link setAiCharging}; read it through {@link refundDecisionOf}, which
   * also answers for a value built without it.
   */
  readonly refundDecision?: RefundDecisionRule;
  readonly topUpMaximumIncludesTax: boolean;
  /**
   * What a price rise does to automatic top-up (t-1229). Always set by
   * {@link setAiCharging}; read it through {@link topUpPriceRiseOf}, which
   * also answers for a value built without it.
   */
  readonly topUpPriceRise?: TopUpPriceRiseRule;
  /**
   * How long a failed charge waits before config health warns (t-1233), in
   * minutes. Always set by {@link setAiCharging}; read it through
   * {@link waitingChargeAlertMsOf}, which also answers for a value built
   * without it.
   */
  readonly waitingChargeAlertMinutes?: number;
  readonly exempt: (org: { orgId: string }) => boolean;
  /**
   * What an org is shown of its balance (t-1219). Always set by
   * {@link setAiCharging}; read it through {@link displayOf}, which also
   * answers for a value built without it.
   */
  readonly display?: AiChargingDisplay;
}

/** Sunrise's display settings for a reserve: everything shown, low at twice the reserve. */
export function defaultDisplay(reserveMicros: bigint): AiChargingDisplay {
  return Object.freeze({
    showWorth: true,
    showGrantReason: true,
    lowBalanceMicros: reserveMicros * 2n,
    sections: BILLING_PAGE_SECTIONS,
  });
}

/** The display settings of a choice, with Sunrise's defaults where it has none. */
export function displayOf(charging: AiCharging): AiChargingDisplay {
  return charging.display ?? defaultDisplay(charging.reserveMicros);
}

/** The refund rule of a choice: Sunrise's {@link defaultRefundDecision} where it has none. */
export function refundDecisionOf(charging: AiCharging | null): RefundDecisionRule {
  return charging?.refundDecision ?? defaultRefundDecision;
}

/** What a price rise does to automatic top-up under a choice: Sunrise's `pause` where it has none. */
export function topUpPriceRiseOf(charging: AiCharging): TopUpPriceRiseRule {
  return charging.topUpPriceRise ?? 'pause';
}

/**
 * How long a failed charge waits before config health warns under a choice,
 * in milliseconds: Sunrise's hour where it has none (t-1233).
 */
export function waitingChargeAlertMsOf(charging: AiCharging): number {
  return (charging.waitingChargeAlertMinutes ?? DEFAULT_WAITING_CHARGE_ALERT_MINUTES) * 60_000;
}

/**
 * A cost row's own fields, as pricing reads them (`AiCostLog`). Amounts are
 * the row's US-dollar floats: the pricing function turns each into whole
 * micro-dollars once, at its top, and does integer arithmetic after.
 */
export interface AiCostRow {
  model: string;
  provider: string;
  /** Every input token, cached or not. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  inputCostUsd: number;
  outputCostUsd: number;
  totalCostUsd: number;
  isLocal: boolean;
  ownKey: boolean;
  operation: string;
  metadata: unknown;
}

/** An org's terms at a date, as a rule reads them (`resolveOrgPricing()`). */
export interface PricingRuleTerms {
  /** The tier the org is charged at; its markup is {@link markupBps}. */
  tierKey: string;
  /** The org's markup: its override, else its tier's. */
  markupBps: number;
  /** The own-key fee rate: the org's override, else the version's; null for none. */
  ownKeyFeeBps: number | null;
  /** What the balance is held in: `unit`, or a currency code. */
  balanceKey: string;
  /** Whether staff pinned the org to its version. */
  pinned: boolean;
}

/** What an app's rule is handed. */
export interface PricingRuleInput {
  cost: Readonly<AiCostRow>;
  terms: Readonly<PricingRuleTerms>;
  version: { readonly id: string; readonly number: number; readonly content: PriceBookContent };
}

/** A rule as an app registers it. */
export interface PricingRuleDefinition {
  /** Lower-case letters, digits and underscores; not a built-in rule's key. */
  key: string;
  /**
   * The charge for one cost row, in micros of the balance's unit. Pure: it
   * reads only what it is handed. A throw, a negative, or anything that is
   * not a `bigint` is logged and the call is priced by cost plus markup
   * instead.
   */
  price: (input: PricingRuleInput) => { chargeMicros: bigint };
}

export interface RegisteredPricingRule {
  readonly key: string;
  readonly price: PricingRuleDefinition['price'];
}

interface AiChargingState {
  charging: AiCharging | null;
  rules: Map<string, RegisteredPricingRule>;
}

const state: AiChargingState = { charging: null, rules: new Map() };

/**
 * The registration's live state, for the billing init gate's snapshot and
 * restore and for its readers (`lib/billing/plans.ts`). Not for anything
 * else: read through `aiCharging()` and `pricingRuleOf()`, which run the
 * app's init first.
 */
export function aiChargingSlot(): AiChargingState {
  return state;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBuiltInRule(key: string): key is BuiltInPricingRule {
  return (BUILT_IN_PRICING_RULES as readonly string[]).includes(key);
}

function nonEmptyText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function defaultExempt({ orgId }: { orgId: string }): boolean {
  return orgId === INSTALL_ORG_ID;
}

/**
 * Turn charging for AI use on, in prepaid credits, for the install. Call
 * once, from `initAppBilling()`; a later call replaces it. A way other than
 * `prepaid_unit` (`prepaid_money` and `postpaid` are refused as not offered),
 * a missing unit, no currency or one that is not a lower-case ISO 4217 code, a rule
 * that is neither built in nor registered first, or a reserve that is not a
 * `bigint` of zero or more throws, which rolls back the whole init.
 */
export function setAiCharging(definition: AiChargingDefinition): void {
  // Checked rather than trusted: an init written in JavaScript, or built from
  // config, can pass anything.
  if (!isRecord(definition)) throw new Error('setAiCharging() needs an object');
  const way: unknown = definition.way ?? 'prepaid_unit';
  if (typeof way === 'string' && (WAYS_NOT_OFFERED as readonly string[]).includes(way)) {
    throw new Error(
      `AI charging way "${way}" is not offered: Sunrise charges for AI use in prepaid credits only (way "prepaid_unit"). A fork that needs a money balance or billing after the period builds it; see .context/billing/prepaid-balances.md#not-built`
    );
  }
  if (typeof way !== 'string' || !(AI_CHARGING_WAYS as readonly string[]).includes(way)) {
    throw new Error(
      `AI charging way ${JSON.stringify(way)} must be one of ${AI_CHARGING_WAYS.join(', ')}`
    );
  }
  const chosenWay = way as AiChargingWay;

  const rawUnit: unknown = definition.unit;
  if (!isRecord(rawUnit)) {
    throw new Error('AI charging needs a unit: { key, singular, plural }');
  }
  const unitKey = rawUnit.key;
  const singular = nonEmptyText(rawUnit.singular, 50);
  const plural = nonEmptyText(rawUnit.plural, 50);
  if (typeof unitKey !== 'string' || !ENTITLEMENT_KEY_PATTERN.test(unitKey)) {
    throw new Error(
      `AI charging unit key ${JSON.stringify(unitKey)} must be lower-case letters, digits and underscores, starting with a letter`
    );
  }
  if (singular === null || plural === null) {
    throw new Error('AI charging unit needs a singular and a plural name, each 1 to 50 characters');
  }
  const unit: Readonly<AiChargingUnit> = Object.freeze({ key: unitKey, singular, plural });

  const rawCurrencies: unknown = definition.currencies;
  if (!Array.isArray(rawCurrencies) || rawCurrencies.length === 0) {
    throw new Error('AI charging needs at least one currency, such as ["gbp"]');
  }
  if (rawCurrencies.length > MAX_AI_CHARGING_CURRENCIES) {
    throw new Error(`AI charging takes at most ${MAX_AI_CHARGING_CURRENCIES} currencies`);
  }
  const currencies: string[] = [];
  for (const code of rawCurrencies) {
    if (!isCurrencyCode(code)) {
      throw new Error(
        `AI charging currency ${JSON.stringify(code)} must be a lower-case ISO 4217 code, such as "gbp"`
      );
    }
    if (currencies.includes(code)) throw new Error(`AI charging lists currency "${code}" twice`);
    currencies.push(code);
  }

  const rule: unknown = definition.rule;
  if (typeof rule !== 'string' || (!isBuiltInRule(rule) && !state.rules.has(rule))) {
    throw new Error(
      `AI charging rule ${JSON.stringify(rule)} must be cost_plus_markup, per_native_token, or the key of a rule registered with registerPricingRule() before it`
    );
  }

  const reserve: unknown = definition.reserveMicros ?? 0n;
  if (typeof reserve !== 'bigint' || reserve < 0n) {
    throw new Error(
      'AI charging reserveMicros must be a bigint of zero or more, such as 5_000_000n'
    );
  }

  const ownKeyFee: unknown = definition.ownKeyFee ?? false;
  if (typeof ownKeyFee !== 'boolean')
    throw new Error('AI charging ownKeyFee must be true or false');

  const refundDecision: unknown = definition.refundDecision ?? defaultRefundDecision;
  if (typeof refundDecision !== 'function') {
    throw new Error('AI charging refundDecision must be a function of the refund’s facts');
  }

  const includesTax: unknown = definition.topUpMaximumIncludesTax ?? true;
  if (typeof includesTax !== 'boolean') {
    throw new Error('AI charging topUpMaximumIncludesTax must be true or false');
  }

  const priceRise: unknown = definition.topUpPriceRise ?? 'pause';
  if (
    typeof priceRise !== 'string' ||
    !(TOP_UP_PRICE_RISE_RULES as readonly string[]).includes(priceRise)
  ) {
    throw new Error(
      `AI charging topUpPriceRise must be one of ${TOP_UP_PRICE_RISE_RULES.join(', ')}`
    );
  }

  const alertMinutes: unknown =
    definition.waitingChargeAlertMinutes ?? DEFAULT_WAITING_CHARGE_ALERT_MINUTES;
  if (
    typeof alertMinutes !== 'number' ||
    !Number.isInteger(alertMinutes) ||
    alertMinutes < 1 ||
    alertMinutes > MAX_WAITING_CHARGE_ALERT_MINUTES
  ) {
    throw new Error(
      `AI charging waitingChargeAlertMinutes must be a whole number of minutes from 1 to ${MAX_WAITING_CHARGE_ALERT_MINUTES}`
    );
  }

  const exempt: unknown = definition.exempt ?? defaultExempt;
  if (typeof exempt !== 'function') {
    throw new Error('AI charging exempt must be a function of { orgId }');
  }

  const display = checkDisplay(definition.display, reserve);

  state.charging = Object.freeze({
    way: chosenWay,
    unit,
    currencies: Object.freeze(currencies),
    rule,
    reserveMicros: reserve,
    ownKeyFee,
    refundDecision: refundDecision as RefundDecisionRule,
    topUpMaximumIncludesTax: includesTax,
    topUpPriceRise: priceRise as TopUpPriceRiseRule,
    waitingChargeAlertMinutes: alertMinutes,
    exempt: exempt as (org: { orgId: string }) => boolean,
    display,
  });
}

/** Check the display settings an init passed, filling in Sunrise's defaults. */
function checkDisplay(raw: unknown, reserveMicros: bigint): AiChargingDisplay {
  const defaults = defaultDisplay(reserveMicros);
  if (raw === undefined) return defaults;
  if (!isRecord(raw)) throw new Error('AI charging display must be an object');
  const known = new Set(['showWorth', 'showGrantReason', 'lowBalanceMicros', 'sections']);
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) {
      throw new Error(
        `AI charging display has no setting ${JSON.stringify(key)}; it takes ${[...known].join(', ')}`
      );
    }
  }
  // Left out takes the default; a null is refused, not read as the default (review round 3).
  const showWorth: unknown = raw.showWorth === undefined ? defaults.showWorth : raw.showWorth;
  if (typeof showWorth !== 'boolean') {
    throw new Error('AI charging display.showWorth must be true or false');
  }
  const showGrantReason: unknown =
    raw.showGrantReason === undefined ? defaults.showGrantReason : raw.showGrantReason;
  if (typeof showGrantReason !== 'boolean') {
    throw new Error('AI charging display.showGrantReason must be true or false');
  }
  const low: unknown =
    raw.lowBalanceMicros === undefined ? defaults.lowBalanceMicros : raw.lowBalanceMicros;
  if (low !== null && (typeof low !== 'bigint' || low < 0n)) {
    throw new Error(
      'AI charging display.lowBalanceMicros must be a bigint of zero or more, or null for never'
    );
  }
  const rawSections: unknown = raw.sections === undefined ? defaults.sections : raw.sections;
  if (!Array.isArray(rawSections)) {
    throw new Error(
      `AI charging display.sections must be a list of ${BILLING_PAGE_SECTIONS.join(', ')}`
    );
  }
  const chosen = new Set<BillingPageSection>();
  for (const section of rawSections) {
    if (
      typeof section !== 'string' ||
      !(BILLING_PAGE_SECTIONS as readonly string[]).includes(section)
    ) {
      throw new Error(
        `AI charging display section ${JSON.stringify(section)} must be one of ${BILLING_PAGE_SECTIONS.join(', ')}`
      );
    }
    if (chosen.has(section as BillingPageSection)) {
      throw new Error(`AI charging display lists section "${section}" twice`);
    }
    chosen.add(section as BillingPageSection);
  }
  return Object.freeze({
    showWorth,
    showGrantReason,
    lowBalanceMicros: low,
    // Sunrise's order, whatever order the fork listed them in.
    sections: Object.freeze(BILLING_PAGE_SECTIONS.filter((s) => chosen.has(s))),
  });
}

/**
 * Register a pricing rule of the app's own. Call from `initAppBilling()`,
 * before `setAiCharging()` names it. Re-registering a key replaces it. A key
 * that is not a key, a built-in rule's key, a `price` that is not a
 * function, or a rule past the {@link MAX_PRICING_RULES}th throws, which
 * rolls back the whole init.
 */
export function registerPricingRule(definition: PricingRuleDefinition): void {
  if (!isRecord(definition)) throw new Error('registerPricingRule() needs an object');
  const key: unknown = definition.key;
  if (typeof key !== 'string' || !ENTITLEMENT_KEY_PATTERN.test(key)) {
    throw new Error(
      `Pricing rule key ${JSON.stringify(key)} must be lower-case letters, digits and underscores, starting with a letter, at most 48 characters`
    );
  }
  if (isBuiltInRule(key)) {
    throw new Error(`Pricing rule "${key}" is built in; register yours under another key`);
  }
  const price: unknown = definition.price;
  if (typeof price !== 'function') {
    throw new Error(`Pricing rule "${key}" needs a price function`);
  }
  if (!state.rules.has(key) && state.rules.size >= MAX_PRICING_RULES) {
    throw new Error(
      `At most ${MAX_PRICING_RULES} pricing rules can be registered; "${key}" is one too many`
    );
  }
  state.rules.set(key, Object.freeze({ key, price: price as PricingRuleDefinition['price'] }));
}
