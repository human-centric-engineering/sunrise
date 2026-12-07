/**
 * The reserve check's two halves (§144 t-1216,
 * `.context/billing/prepaid-balances.md#the-reserve-check`): whether a call
 * belongs to work already admitted, and the org's balance as the gate reads it.
 *
 * **Admitted work.** The spend gate runs before every vendor call, including
 * the tenth call of a workflow that started an hour ago, and work already
 * running is never stopped. So the gate asks {@link isAdmittedWork} first:
 * inside work admitted when it started, it reads no balance. Admission is
 * async-local, on `globalThis` for the reason `paidCallHold` is (a capability
 * runs in the dispatcher's module graph and must see the turn's store).
 *
 * - {@link withAdmittedWork} marks everything `fn` does as admitted.
 * - {@link withWorkAdmission} drives a generator inside a marker the work
 *   sets once its own check passes ({@link admitCurrentWork}): a chat turn
 *   is admitted after its check, not before.
 *
 * **The balance read is cached** for `SPEND_TOTAL_TTL_MS`, as the caps'
 * totals are, and moved by each commit this process makes. Another process's
 * debits and grants are seen when the entry expires. The read lapses
 * nothing: it subtracts the remainder of lots past their date from the
 * counter it read.
 *
 * **An unrated model** (t-1224). Under per native token with no fallback
 * markup, a call on a model the org's version has no rate for has no price,
 * so {@link unratedModel} refuses it before it is made, inside admitted work
 * too. Its read of the org's pricing is cached as the balance is.
 *
 * **At rest** (no way to charge chosen, or `postpaid`) nothing here reads a
 * balance: {@link prepaidCharging} answers null and every check passes.
 *
 * Tenancy posture: the cache is row-keyed by org id and filled by queries
 * that run as that org; the admission marker is async-local, one per unit of
 * work.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { AiCharging } from '@/lib/billing/ai-charging';
import { onBalanceMoved } from '@/lib/billing/balance/ledger';
import { aiCharging } from '@/lib/billing/plans';
import { balanceKeyOf, resolveOrgPricing } from '@/lib/billing/price-book';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { runAsOrg } from '@/lib/tenancy/context';

/** How long a balance is served from the cache: the caps' total TTL. */
export const BALANCE_TTL_MS = 10_000;

/** Whether the work this marker belongs to has been admitted. */
export interface WorkAdmission {
  admitted: boolean;
}

const globalForAdmission = globalThis as unknown as {
  sunriseWorkAdmission?: AsyncLocalStorage<WorkAdmission>;
};
const admissionStore = (globalForAdmission.sunriseWorkAdmission ??=
  new AsyncLocalStorage<WorkAdmission>());

/** Whether the calling code runs inside work admitted when it started. */
export function isAdmittedWork(): boolean {
  return admissionStore.getStore()?.admitted === true;
}

/** Run `fn` as admitted work: the gate reads no balance for anything it does. */
export function withAdmittedWork<T>(fn: () => Promise<T>): Promise<T> {
  return admissionStore.run({ admitted: true }, fn);
}

/**
 * A marker for work about to check whether it may start, or `null` when it
 * already runs inside admitted work (an agent called from a workflow step),
 * which it then belongs to.
 */
export function newWorkAdmission(): WorkAdmission | null {
  return isAdmittedWork() ? null : { admitted: false };
}

/** Mark the work the caller runs in as admitted, once its own check passed. */
export function admitCurrentWork(): void {
  const marker = admissionStore.getStore();
  if (marker) marker.admitted = true;
}

/**
 * Drive `inner` with `marker` as the admission store for everything it does,
 * as `withPaidCallHold` drives a chat turn. A `null` marker leaves the
 * caller's store in place.
 */
export async function* withWorkAdmission<T, R>(
  marker: WorkAdmission | null,
  inner: AsyncGenerator<T, R, unknown>
): AsyncGenerator<T, R, unknown> {
  if (marker === null) return yield* inner;
  try {
    while (true) {
      const result = await admissionStore.run(marker, () => inner.next());
      if (result.done) return result.value;
      yield result.value;
    }
  } finally {
    await inner.return(undefined as R);
  }
}

/** The app's choice when it holds a balance (`prepaid_unit`, `prepaid_money`); null otherwise. */
export function prepaidCharging(): AiCharging | null {
  const charging = aiCharging();
  return charging && charging.way !== 'postpaid' ? charging : null;
}

/** Whether the app exempts this org from charging. A throw charges it. */
export function isExemptOrg(charging: AiCharging, orgId: string): boolean {
  try {
    return charging.exempt({ orgId }) === true;
  } catch (error) {
    logger.error('billing: the app’s exempt() threw; the org is charged', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

interface BalanceEntry {
  cachedAt: number;
  value: Promise<bigint>;
  moved: bigint;
  /** Whether the read has answered: a move before then may already be in it. */
  settled: boolean;
}

const balanceEntries = new Map<string, BalanceEntry>();

onBalanceMoved((orgId, moved) => {
  const entry = balanceEntries.get(orgId);
  if (!entry) return;
  // A move committed while the read is in flight may or may not be in what it
  // reads, so neither adding it nor leaving it out is right: drop the entry,
  // and the next check reads again.
  if (entry.settled) entry.moved += moved;
  else balanceEntries.delete(orgId);
});

/**
 * What the org can spend now, in micros: its counter less the remainder of
 * lots past their date that no writer has lapsed yet. Zero for an org with
 * no account. Reads, as the org, without taking the account row.
 */
export async function readSpendableBalance(orgId: string, now: Date = new Date()): Promise<bigint> {
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: { balanceMicros: true },
    });
    if (!account) return 0n;
    const lapsed = await prisma.billingLot.aggregate({
      where: { orgId, remainingMicros: { gt: 0n }, expiresAt: { lte: now } },
      _sum: { remainingMicros: true },
    });
    return account.balanceMicros - (lapsed._sum.remainingMicros ?? 0n);
  });
}

/** {@link readSpendableBalance}, cached for {@link BALANCE_TTL_MS}. */
export async function cachedSpendableBalance(orgId: string): Promise<bigint> {
  const current = balanceEntries.get(orgId);
  if (current && Date.now() - current.cachedAt < BALANCE_TTL_MS) {
    return (await current.value) + current.moved;
  }
  const entry: BalanceEntry = {
    cachedAt: Date.now(),
    value: readSpendableBalance(orgId),
    moved: 0n,
    settled: false,
  };
  balanceEntries.set(orgId, entry);
  entry.value.then(
    () => {
      entry.settled = true;
    },
    () => {
      if (balanceEntries.get(orgId) === entry) balanceEntries.delete(orgId);
    }
  );
  return (await entry.value) + entry.moved;
}

/** Drop the cached balances (tests, and a staff write that must be seen at once). */
export function forgetBalances(orgId?: string): void {
  if (orgId === undefined) balanceEntries.clear();
  else balanceEntries.delete(orgId);
}

/** Why the balance refuses new work. */
export interface BalanceShort {
  /** What the org can spend now, in micros. */
  balanceMicros: bigint;
  /** The app's reserve, in micros. */
  reserveMicros: bigint;
}

/** Whether a balance is too low for new work: at or below zero, or below the reserve. */
export function isBelowReserve(balanceMicros: bigint, reserveMicros: bigint): boolean {
  return balanceMicros <= 0n || balanceMicros < reserveMicros;
}

/**
 * Whether the balance refuses a paid call by `orgId` now, as new work: null
 * when it may go. Passes at rest and under postpaid, for no org, an exempt
 * org, inside admitted work, and on the org's own key unless the app charges
 * an own-key fee. A balance that cannot be read is skipped and logged, as a
 * cap that cannot be read is: a read that fails must not stop every call.
 */
export async function balanceShortfall(
  orgId: string | null,
  options: { ownKey?: boolean } = {}
): Promise<BalanceShort | null> {
  const charging = prepaidCharging();
  if (!charging || orgId === null) return null;
  if (options.ownKey && !charging.ownKeyFee) return null;
  if (isAdmittedWork()) return null;
  if (isExemptOrg(charging, orgId)) return null;
  let balanceMicros: bigint;
  try {
    balanceMicros = await cachedSpendableBalance(orgId);
  } catch (error) {
    logger.warn('Spend caps: the balance could not be read, so it is skipped', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (isBelowReserve(balanceMicros, charging.reserveMicros) && (await madeAllowance(orgId))) {
    // A new period's allowance the hourly job has not made yet: made now, so
    // an org on a plan is not refused for the hour after its period turns.
    forgetBalances(orgId);
    balanceMicros = await cachedSpendableBalance(orgId);
  }
  return isBelowReserve(balanceMicros, charging.reserveMicros)
    ? { balanceMicros, reserveMicros: charging.reserveMicros }
    : null;
}

/**
 * Make the org's allowance for the period it is in, if its plan has one not
 * made yet; whether one was made. Only asked when the balance is short, so a
 * gate that passes writes nothing. A failure is logged and answers no.
 */
async function madeAllowance(orgId: string): Promise<boolean> {
  try {
    // Imported when needed: expiry reads the price book and the ledger, which
    // import this module.
    const { ensurePlanAllowance } = await import('@/lib/billing/balance/expiry');
    return await runAsOrg(orgId, () => ensurePlanAllowance(orgId, new Date()));
  } catch (error) {
    logger.warn('billing: making a plan allowance at the reserve check failed', {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** What the unrated-model check needs of an org's pricing: whether a model has a rate. */
interface RatedModels {
  /** The version's `fallbackMarkupBps` is null: a model with no rate has no price. */
  refusesUnrated: boolean;
  /** The models the version rates in the org's balance key. */
  rated: ReadonlySet<string>;
  priceBookVersionId: string;
}

interface RatedEntry {
  cachedAt: number;
  value: Promise<RatedModels | null>;
}

const ratedEntries = new Map<string, RatedEntry>();

/**
 * The org's version as the unrated-model check reads it, now, in its balance
 * key; null when no version is published (the price book check says why).
 */
async function readRatedModels(
  charging: AiCharging,
  orgId: string,
  now: Date
): Promise<RatedModels | null> {
  const pricing = await resolveOrgPricing(orgId, now);
  if (!pricing) return null;
  const account = await runAsOrg(orgId, () =>
    prisma.orgBillingAccount.findUnique({ where: { orgId }, select: { currency: true } })
  );
  const balanceKey = balanceKeyOf(charging, account?.currency ?? null);
  const { content } = pricing.version;
  const rated = new Set<string>();
  for (const [model, rates] of Object.entries(content.tokenRates)) {
    if (rates[balanceKey] !== undefined) rated.add(model);
  }
  return {
    refusesUnrated: content.fallbackMarkupBps === null,
    rated,
    priceBookVersionId: pricing.version.id,
  };
}

/** {@link readRatedModels}, cached per org for {@link BALANCE_TTL_MS}. A failed read is not kept. */
function cachedRatedModels(charging: AiCharging, orgId: string): Promise<RatedModels | null> {
  const current = ratedEntries.get(orgId);
  if (current && Date.now() - current.cachedAt < BALANCE_TTL_MS) return current.value;
  const entry: RatedEntry = {
    cachedAt: Date.now(),
    value: readRatedModels(charging, orgId, new Date()),
  };
  ratedEntries.set(orgId, entry);
  entry.value.catch(() => {
    if (ratedEntries.get(orgId) === entry) ratedEntries.delete(orgId);
  });
  return entry.value;
}

/**
 * Drop the cached pricing the unrated-model check reads (tests). Nothing else
 * calls it: a new version or term is seen within {@link BALANCE_TTL_MS}, in
 * every process alike.
 */
export function forgetRatedModels(orgId?: string): void {
  if (orgId === undefined) ratedEntries.clear();
  else ratedEntries.delete(orgId);
}

/** Why a call on a model is refused: the org's version has no rate for it and no fallback. */
export interface UnratedModel {
  model: string;
  priceBookVersionId: string;
}

/**
 * Whether a paid call by `orgId` on `model` has no price, so is refused
 * before it is made (t-1224): under a prepaid way and per native token, on
 * the platform's key, when the org's version has no rate for the model in
 * its balance key and no fallback markup. Null when it may go. Inside
 * admitted work too: there is no price to charge the call at.
 *
 * Passes at rest, under postpaid, under any other rule, with a fallback
 * markup, for no org, an exempt org, a call on the org's own key (priced by
 * the own-key fee, never a token rate) and a call whose model is not known
 * (the gate cannot tell; the cost row is then recorded `refused_unpriced`).
 * With no version published it passes: the price book check says so, and
 * nothing is charged. A pricing read that fails is skipped and logged, as a
 * balance that cannot be read is.
 */
export async function unratedModel(
  orgId: string | null,
  model: string | undefined,
  options: { ownKey?: boolean } = {}
): Promise<UnratedModel | null> {
  const charging = prepaidCharging();
  if (!charging || charging.rule !== 'per_native_token') return null;
  if (orgId === null || model === undefined || options.ownKey) return null;
  if (isExemptOrg(charging, orgId)) return null;
  let pricing: RatedModels | null;
  try {
    pricing = await cachedRatedModels(charging, orgId);
  } catch (error) {
    logger.warn("Spend caps: the org's price list could not be read, so the model is not checked", {
      orgId,
      model,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  if (!pricing || !pricing.refusesUnrated || pricing.rated.has(model)) return null;
  return { model, priceBookVersionId: pricing.priceBookVersionId };
}
