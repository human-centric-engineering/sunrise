/**
 * Monthly spend caps: the org's and the global one (§110 t-788).
 *
 * Two caps are not about any one agent, so they hold for every AI call, not
 * only for chat:
 *
 * - an org's `Org.settings.quotas.monthlyBudgetUsd`, on the org's combined
 *   spend;
 * - `AiOrchestrationSettings.globalMonthlyBudgetUsd`, on every org's combined
 *   spend.
 *
 * {@link assertWithinSpendCaps} is the call-time gate. The provider manager's
 * Proxy runs it before every vendor call, beside the eligibility gate, so a
 * workflow step, the orchestrator, an evaluation, a judge, knowledge ingestion
 * and a scheduled or webhook run are all held to these caps, whichever site
 * picked the provider. `checkBudget()` reads the same state for chat, which
 * refuses a turn before it starts so the user gets a message rather than a
 * failed stream, and adds the agent's own cap, which only it can know.
 *
 * **An org's budget counts over its budget window** (t-1150): the UTC
 * calendar month unless the app registers a window function
 * (`registerOrgBudgetWindow()` in `lib/tenancy/entitlements.ts`), such as a
 * trial's dates or a billing cycle. {@link orgBudgetWindow} answers it, cached
 * per org for {@link CAP_SETTING_TTL_MS}; a window function that throws or
 * answers no window leaves that org on the month and is logged, so a broken
 * window never lifts a cap. The global cap always counts over the month.
 *
 * **A local provider is never refused.** It costs $0 (`cost-tracker.ts`), so a
 * reached cap is no reason to stop it, and a cap of `0` means "no paid calls"
 * rather than "no calls".
 *
 * **Neither cap holds a call on the org's own key** (§137, owner ruling
 * 2026-11-18). The vendor bills the org for it, not the platform, so it is
 * not the platform's spend to cap: the gate lets it through with either cap
 * reached, and both totals leave its cost rows (`AiCostLog.ownKey`) out. The
 * agent's own cap still counts it, and a chat turn's hold for that cap still
 * refuses it; outside a chat turn, where the agent's cap is not enforced,
 * nothing caps it.
 *
 * **The month-to-date totals are cached for {@link SPEND_TOTAL_TTL_MS}.**
 * Without it every vendor call would sum a month of cost rows, and the global
 * total sums every org's, so the cost of a cap check would grow with the
 * number of tenants. `logCost` adds each row it writes to the cached totals
 * ({@link noteSpend}), so this process sees its own spend at once. Another
 * process's spend is seen when the entry expires, which bounds how far a cap
 * can be overrun to what the install spends in that window. A row written
 * while the total is being read may be counted twice until the entry expires.
 * That errs towards refusing early, never towards letting spend through.
 *
 * **The caps themselves are cached**, so a gated call makes no database read
 * at all while its entries are warm. An org's cap is cached here for
 * {@link CAP_SETTING_TTL_MS}, and `PATCH /api/v1/admin/orgs/[id]` clears it
 * with {@link forgetOrgCap}. The global cap is read from
 * `getOrchestrationSettings()`, whose cache the settings PATCH and the backup
 * importer already clear. Another process sees either change within 30s.
 *
 * **A chat turn can hold paid calls for an agent's own cap.** That cap is
 * known only to the chat handler, which still answers on a local model once
 * it is reached. It runs the turn inside {@link withPaidCallHold} and sets the
 * hold when it finds the cap reached, and this gate then refuses every paid
 * call the turn makes, the summarizer, embeddings and tools included, not
 * only the main stream.
 *
 * Tenancy posture: the global total is shared by decision, since the global
 * cap is install-wide by definition; the org totals and org caps are
 * row-keyed, by org id, and filled by queries that filter on that id; the
 * paid-call hold is async-local, one per chat turn.
 *
 * Platform-agnostic: no Next.js imports.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { globalSpendSince } from '@/lib/orchestration/admin/global-config-usage';
import { ProviderError, SPEND_CAP_CODES } from '@/lib/orchestration/llm/provider';
import {
  getOrchestrationSettings,
  invalidateOrchestrationSettingsCache,
} from '@/lib/orchestration/settings';
import { loadOrgQuotas } from '@/lib/tenancy/org-settings';
import { registeredOrgBudgetWindow, type OrgBudgetWindow } from '@/lib/tenancy/entitlements';
import { orgIdForCall, runAsOrg } from '@/lib/tenancy/context';
import { runAcrossOwners } from '@/lib/auth/subject-context';
import {
  balanceShortfall,
  unratedModel,
  type BalanceShort,
  type UnratedModel,
} from '@/lib/billing/balance/gate';

/** How long a month-to-date total is served from the cache. */
export const SPEND_TOTAL_TTL_MS = 10_000;

/** How long an org's configured cap is served from the cache. */
export const CAP_SETTING_TTL_MS = 30_000;

/** A cached org cap. */
interface CapEntry {
  cachedAt: number;
  value: Promise<number | null>;
}

const orgCapEntries = new Map<string, CapEntry>();

/**
 * The org's `quotas.monthlyBudgetUsd`, cached; `null` when it has none. The
 * lookup is cached, so concurrent misses share one read, and a failed read is
 * dropped rather than kept as an answer.
 */
function orgCapSetting(orgId: string): Promise<number | null> {
  const current = orgCapEntries.get(orgId);
  if (current && Date.now() - current.cachedAt < CAP_SETTING_TTL_MS) return current.value;
  const entry: CapEntry = {
    cachedAt: Date.now(),
    value: loadOrgQuotas(orgId).then((quotas) => quotas.monthlyBudgetUsd ?? null),
  };
  orgCapEntries.set(orgId, entry);
  entry.value.catch(() => {
    if (orgCapEntries.get(orgId) === entry) orgCapEntries.delete(orgId);
  });
  return entry.value;
}

/**
 * Drop one org's cached cap, budget window and total after a write, so this
 * process enforces the new cap at once, over the window the app now answers
 * (a plan change can start a new billing cycle).
 */
export function forgetOrgCap(orgId: string): void {
  orgCapEntries.delete(orgId);
  windowEntries.delete(orgId);
  orgEntries.delete(orgId);
}

/** Midnight UTC on the first of `now`'s month: where every monthly budget starts. */
export function utcMonthStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** The UTC calendar month containing `now`: the default budget window. */
export function utcMonthWindow(now: Date = new Date()): OrgBudgetWindow {
  return {
    from: utcMonthStart(now),
    to: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
  };
}

function isBudgetWindow(value: unknown): value is OrgBudgetWindow {
  if (typeof value !== 'object' || value === null) return false;
  const { from, to } = value as Record<string, unknown>;
  return (
    from instanceof Date &&
    to instanceof Date &&
    !Number.isNaN(from.getTime()) &&
    !Number.isNaN(to.getTime()) &&
    from < to
  );
}

/** A cached app-registered window for one org. */
interface WindowEntry {
  cachedAt: number;
  value: Promise<OrgBudgetWindow>;
}

const windowEntries = new Map<string, WindowEntry>();

/**
 * The window the org's budget counts within at `now`: the app's registered
 * window function's answer, or the UTC calendar month when it registered none.
 * Never throws: an app window that throws, answers no window, or answers one
 * that does not contain `now` is logged and the org falls back to the month,
 * so a broken window never lifts a cap. The window must have fixed
 * boundaries (a trial's dates, a billing cycle): one that moves with `now`,
 * such as the last 30 days, misses both caches and costs a window call and a
 * spend read on every paid call. The app's function runs as the org
 * and across its owners, whoever asks, as a meter's window does. Its answer is
 * cached per org for {@link CAP_SETTING_TTL_MS}, and read again once `now`
 * passes its end.
 */
export async function orgBudgetWindow(
  orgId: string,
  now: Date = new Date()
): Promise<OrgBudgetWindow> {
  const windowFn = registeredOrgBudgetWindow();
  if (!windowFn) return utcMonthWindow(now);

  const current = windowEntries.get(orgId);
  if (current && Date.now() - current.cachedAt < CAP_SETTING_TTL_MS) {
    const cached = await current.value;
    if (now >= cached.from && now < cached.to) return cached;
    // The cached window has ended. Another caller that found the same may
    // already have asked again while this one awaited: share its answer
    // rather than asking once per caller.
    const newer = windowEntries.get(orgId);
    if (newer && newer !== current) {
      const answer = await newer.value;
      if (now >= answer.from && now < answer.to) return answer;
    }
  }
  const entry: WindowEntry = {
    cachedAt: Date.now(),
    value: (async () => {
      try {
        // As the org and across its owners, as a meter's window is: the
        // caller may be in another org (the agents list reads every org's
        // cap from the install org), where the app's read of this org's
        // record would be hidden.
        const answer: unknown = await runAcrossOwners(
          "spend caps: an org's budget window is the org's, whoever asks",
          () => runAsOrg(orgId, async () => windowFn({ orgId, now }))
        );
        if (!isBudgetWindow(answer)) {
          throw new Error('it did not return { from, to } as dates, from before to');
        }
        if (now < answer.from || now >= answer.to) {
          throw new Error(
            `its window ${answer.from.toISOString()}–${answer.to.toISOString()} does not contain now`
          );
        }
        return answer;
      } catch (err) {
        logger.warn(
          "Spend caps: the app's budget window failed, so the org's budget counts over the calendar month",
          {
            orgId,
            error: err instanceof Error ? err.message : String(err),
          }
        );
        return utcMonthWindow(now);
      }
    })(),
  };
  windowEntries.set(orgId, entry);
  return entry.value;
}

/**
 * One cached total, over one window. The LOOKUP is cached, not its answer, so
 * concurrent misses share one query (the shape `org-provider-policy.ts` uses).
 * `added` is what this process has spent in the window since the lookup
 * started.
 */
interface SpendEntry {
  from: number;
  to: number;
  cachedAt: number;
  value: Promise<number>;
  added: number;
}

let globalEntry: SpendEntry | null = null;
const orgEntries = new Map<string, SpendEntry>();

function freshFor(
  entry: SpendEntry | null | undefined,
  window: OrgBudgetWindow
): entry is SpendEntry {
  return (
    entry !== null &&
    entry !== undefined &&
    entry.from === window.from.getTime() &&
    entry.to === window.to.getTime() &&
    Date.now() - entry.cachedAt < SPEND_TOTAL_TTL_MS
  );
}

/** A fresh entry whose window contains `at`: where a cost row written at `at` belongs. */
function freshAt(entry: SpendEntry | null | undefined, at: Date): entry is SpendEntry {
  return (
    entry !== null &&
    entry !== undefined &&
    at.getTime() >= entry.from &&
    at.getTime() < entry.to &&
    Date.now() - entry.cachedAt < SPEND_TOTAL_TTL_MS
  );
}

/** Start a lookup, and drop the entry again if it rejects: a failed read is not an answer. */
function startEntry(
  window: OrgBudgetWindow,
  read: () => Promise<number>,
  store: (entry: SpendEntry | null) => void,
  current: () => SpendEntry | null | undefined
): SpendEntry {
  const entry: SpendEntry = {
    from: window.from.getTime(),
    to: window.to.getTime(),
    cachedAt: Date.now(),
    value: read(),
    added: 0,
  };
  store(entry);
  entry.value.catch(() => {
    if (current() === entry) store(null);
  });
  return entry;
}

async function totalOf(entry: SpendEntry): Promise<number> {
  return (await entry.value) + entry.added;
}

/**
 * Every org's spend since the start of the current UTC month on the
 * platform's keys, detached `NULL`-org rows included and own-key rows left
 * out. Cached; see the module docblock.
 *
 * Read across orgs at `multi` (`globalSpendSince`), because the caller is
 * usually inside one org's scope, where the `org_isolation` policy would hide
 * every other org's rows.
 */
export function getMonthToDateGlobalSpend(): Promise<number> {
  const month = utcMonthWindow();
  const entry = freshFor(globalEntry, month)
    ? globalEntry
    : startEntry(
        month,
        () => globalSpendSince(month.from),
        (next) => {
          globalEntry = next;
        },
        () => globalEntry
      );
  return totalOf(entry);
}

/**
 * One org's spend in its budget window ({@link orgBudgetWindow}: the current
 * UTC month unless the app registers a window) on the platform's keys: its
 * calls on its own key are left out. Cached; see the module docblock.
 *
 * Filtered on `orgId` explicitly rather than left to the `org_isolation`
 * policy, so it is the org's total whatever scope the caller is in, and at
 * `single` too, where there is no policy and a total with no filter would be
 * the whole install's.
 */
export async function getMonthToDateOrgSpend(orgId: string): Promise<number> {
  return orgSpendIn(orgId, await orgBudgetWindow(orgId));
}

/**
 * The org's spend in `budgetWindow`, which must be the org's CURRENT budget
 * window: the cache holds one total per org, for that window, and
 * {@link noteSpend} adds to it. Not exported, so no caller can ask for another
 * window and evict the one the caps read.
 */
function orgSpendIn(orgId: string, budgetWindow: OrgBudgetWindow): Promise<number> {
  // The current month needs no upper bound: no row is written in a month to
  // come, and leaving it off keeps the default query as it always was. An
  // app's window can end before the month does, so it gets one.
  const appWindow = registeredOrgBudgetWindow() !== null;
  const cached = orgEntries.get(orgId);
  const entry = freshFor(cached, budgetWindow)
    ? cached
    : startEntry(
        budgetWindow,
        async () => {
          const aggregate = await prisma.aiCostLog.aggregate({
            // Own-key rows are the org's vendor bill, not the platform's spend.
            where: {
              orgId,
              createdAt: appWindow
                ? { gte: budgetWindow.from, lt: budgetWindow.to }
                : { gte: budgetWindow.from },
              ownKey: false,
            },
            _sum: { totalCostUsd: true },
          });
          return aggregate._sum.totalCostUsd ?? 0;
        },
        (next) => {
          if (next === null) orgEntries.delete(orgId);
          else orgEntries.set(orgId, next);
        },
        () => orgEntries.get(orgId)
      );
  return totalOf(entry);
}

/**
 * Add a cost row this process just wrote to the cached totals, so the caps
 * see it before the entries expire. Called by `logCost` for every row but an
 * own-key one, which neither total counts. A `NULL`-org row counts towards the
 * global total only.
 */
export function noteSpend(orgId: string | null, costUsd: number, at: Date = new Date()): void {
  if (!(costUsd > 0)) return;
  if (freshAt(globalEntry, at)) globalEntry.added += costUsd;
  if (orgId !== null) {
    const entry = orgEntries.get(orgId);
    if (freshAt(entry, at)) entry.added += costUsd;
  }
}

/** Drop every cached total and cap, so the next read of each goes to the database. */
export function forgetSpendCaps(): void {
  globalEntry = null;
  orgEntries.clear();
  orgCapEntries.clear();
  windowEntries.clear();
  invalidateOrchestrationSettingsCache();
}

/** The global cap and what it is checked against. */
export interface GlobalCapState {
  /** `AiOrchestrationSettings.globalMonthlyBudgetUsd`; `null` when no cap is set. */
  cap: number | null;
  /** Month-to-date spend in every org on the platform's keys; `0` when no cap is set, since nothing reads it. */
  spent: number;
  exceeded: boolean;
}

/**
 * The global cap and whether this month's spend has reached it. Throws when
 * the settings row or the total cannot be read; each caller decides what a
 * failure means for it.
 */
export async function getGlobalCapState(): Promise<GlobalCapState> {
  const cap = (await getOrchestrationSettings()).globalMonthlyBudgetUsd;
  if (cap === null) return { cap: null, spent: 0, exceeded: false };
  const spent = await getMonthToDateGlobalSpend();
  return { cap, spent, exceeded: spent >= cap };
}

/** An org's cap and what it is checked against. */
export interface OrgCapState {
  /** `Org.settings.quotas.monthlyBudgetUsd`, the budget for one window. */
  limit: number;
  /** The org's spend in `window` on the platform's keys: its own-key calls are left out. */
  spent: number;
  exceeded: boolean;
  /** The budget window `spent` counts over: the UTC month unless the app registers one. */
  window: OrgBudgetWindow;
}

/**
 * The org's cap, if it has one, and whether its spend in its budget window
 * has reached it. `null` when there is no org or the org has set no cap.
 * Throws when the org or its total cannot be read.
 */
export async function getOrgCapState(orgId: string | null): Promise<OrgCapState | null> {
  if (!orgId) return null;
  const monthlyBudgetUsd = await orgCapSetting(orgId);
  if (monthlyBudgetUsd === null) return null;
  const window = await orgBudgetWindow(orgId);
  const spent = await orgSpendIn(orgId, window);
  return { limit: monthlyBudgetUsd, spent, exceeded: spent >= monthlyBudgetUsd, window };
}

/** What a cap-read failure is logged with, beside the error. */
type CapReadContext = Record<string, unknown>;

function warnCapSkipped(cap: 'global' | 'org', context: CapReadContext, err: unknown): null {
  logger.warn(`Spend caps: the ${cap} cap could not be read, so it is skipped`, {
    ...context,
    error: err instanceof Error ? err.message : String(err),
  });
  return null;
}

/**
 * {@link getGlobalCapState}, or `null` when it cannot be read. A cap that
 * cannot be read is skipped rather than refusing everything: a settings read
 * that fails must not stop every AI call on the install. Every enforcing
 * caller reads the caps through this and {@link orgCapStateOrSkip}, so they
 * all treat a failure the same way.
 */
export function globalCapStateOrSkip(context: CapReadContext): Promise<GlobalCapState | null> {
  return getGlobalCapState().catch((err: unknown) => warnCapSkipped('global', context, err));
}

/** {@link getOrgCapState}, or `null` when it cannot be read; see {@link globalCapStateOrSkip}. */
export function orgCapStateOrSkip(
  orgId: string | null,
  context: CapReadContext
): Promise<OrgCapState | null> {
  return getOrgCapState(orgId).catch((err: unknown) =>
    warnCapSkipped('org', { orgId, ...context }, err)
  );
}

/** Which cap refused a paid call. */
export type SpendCap = keyof typeof SPEND_CAP_CODES;

/**
 * A chat turn's hold on paid calls. `cap` is set as soon as the turn finds a
 * cap reached, whether it then goes on (on a local model, or on the org's own
 * key) or is refused, and between tool calls when it goes on locally. From
 * then on the gate refuses every paid call the turn makes on the platform's
 * keys; one on the org's own key only when `agentCapReached` is set or `cap`
 * is `'agent'`. So `cap !== null` does not mean the turn runs locally. Mutable,
 * so the handler can set it part way through a turn that is already running
 * inside {@link withPaidCallHold}.
 */
export interface PaidCallHold {
  cap: SpendCap | null;
  /**
   * The agent's own cap is reached, whichever cap `cap` names. Calls on the
   * org's own key are held by this alone: the org's and the global caps do not
   * hold them, so a turn held for the global cap with the agent's also reached
   * must still refuse them.
   */
  agentCapReached?: boolean;
}

/**
 * On `globalThis` for the reason `lib/tenancy/context.ts` gives above its
 * store (#1138): a capability the turn dispatches runs in the dispatcher's
 * module graph, and its paid calls must meet the hold the turn set in the
 * route's. The hold itself is still per turn.
 */
const globalForPaidCallHold = globalThis as unknown as {
  sunrisePaidCallHold?: AsyncLocalStorage<PaidCallHold>;
};
const paidCallHold = (globalForPaidCallHold.sunrisePaidCallHold ??=
  new AsyncLocalStorage<PaidCallHold>());

/**
 * Calls the operator pays for on an org's behalf (§132 t-1252): the embedding
 * switch re-embeds an org's chunks as the org, so the org's approved providers
 * apply, but the spend is the operator's. Inside {@link runAsOperatorPaidCall}
 * the gate holds the call to the global cap only: not to the org's cap, its
 * prepaid balance or its price list, none of which the call is charged to.
 * On `globalThis` for the reason the paid-call hold is.
 */
const globalForOperatorPaid = globalThis as unknown as {
  sunriseOperatorPaidCall?: AsyncLocalStorage<true>;
};
const operatorPaidCall = (globalForOperatorPaid.sunriseOperatorPaidCall ??=
  new AsyncLocalStorage<true>());

/** Run `fn`'s provider calls as the operator's spend: see {@link operatorPaidCall}. */
export function runAsOperatorPaidCall<T>(fn: () => Promise<T>): Promise<T> {
  return operatorPaidCall.run(true, fn);
}

/**
 * Drive `inner` with `hold` as the paid-call hold for everything it does: each
 * `next()` runs inside the store, and the awaits it makes carry the store
 * with them, so a capability, a summarizer call or a fire-and-forget
 * embedding started by the turn sees the hold as the main stream does. The
 * shape of `withSpanGenerator`, which carries the OTEL context the same way.
 * A nested turn (an agent calling another agent) runs under its own hold.
 */
export async function* withPaidCallHold<T, R>(
  hold: PaidCallHold,
  inner: AsyncGenerator<T, R, unknown>
): AsyncGenerator<T, R, unknown> {
  try {
    while (true) {
      const result = await paidCallHold.run(hold, () => inner.next());
      if (result.done) return result.value;
      yield result.value;
    }
  } finally {
    // As `yield*` would: let the inner's own finally run when the consumer
    // stops early. A no-op on a generator that has already finished.
    await inner.return(undefined as R);
  }
}

/**
 * A paid vendor call refused because a monthly spend cap has been reached.
 * A request fault (`isRequestFault`): it is not retried and never reaches a
 * circuit breaker. Failing over is left to provider selection, which skips a
 * paid candidate the caps refuse and so can still reach a local one
 * (`getProviderWithFallbacks`, and chat's mid-stream failover).
 *
 * The message is for the operator reading a failed execution or a log; chat
 * shows its reader the registry's words for the code instead
 * (`getUserFacingError`).
 */
export class SpendCapExceededError extends ProviderError {
  readonly cap: SpendCap;
  readonly providerSlug: string;
  constructor(cap: SpendCap, providerSlug: string) {
    super(OPERATOR_MESSAGES[cap], { code: SPEND_CAP_CODES[cap], retriable: false });
    this.name = 'SpendCapExceededError';
    this.cap = cap;
    this.providerSlug = providerSlug;
  }
}

const OPERATOR_MESSAGES: Record<SpendCap, string> = {
  agent:
    "This agent has reached its monthly budget, so the call to a paid provider was refused. An admin can raise the agent's budget, or the agent can use a local model.",
  org: "This organisation has reached its AI budget for this period, so the call to a paid provider was refused. A platform admin can raise the organisation's cap (PATCH /api/v1/admin/orgs/[id], settings.quotas), or the work can use a local model.",
  global:
    'This platform has reached its global monthly AI budget, so the call to a paid provider was refused. A platform admin can raise the global cap in the orchestration settings, or the work can use a local model.',
  balance:
    "This organisation's prepaid balance is below the reserve new work needs, so the call to a paid provider was refused. Work already running finishes. The balance grows with a grant or purchase (POST /api/v1/admin/orgs/[id]/balance/grants), or the work can use a local model.",
  unrated:
    "The organisation's price list has no token rate for this model and no fallback markup, so the call has no price and was refused before it was made. A platform admin can publish a price list version that rates the model or sets a fallback markup (POST /api/v1/admin/billing/price-book), or the work can use a rated or local model.",
};

/**
 * The refusal a paid call to `providerSlug` would meet now, or `null` when it
 * may go ahead. Never throws: provider selection asks this of each candidate
 * so it can pass over a refused paid one and reach a local one.
 *
 * The global cap is checked first, as in the chat handler's refusal: it is the
 * one nobody in the org can lift. Then the org's, then the org's prepaid
 * balance (§144 t-1216: new work only, read only when the app chose a prepaid
 * way and the call is outside admitted work), then a hold the chat turn has
 * set for its agent's cap. Both monthly caps and the balance apply, and the
 * first reached is the one named. A cap that cannot be read is skipped
 * ({@link globalCapStateOrSkip}).
 *
 * `ownKey`: the call goes out on the org's own key (`usesOrgOwnKey`). Only the
 * turn's hold for its agent's cap refuses it, and the balance when the app
 * charges an own-key fee; no monthly cap is read.
 *
 * `model`: the model the call is for, when the caller knows it (the provider
 * manager's gate does). Under per native token with no fallback markup, a
 * call on the platform's key on a model the org's price list has no rate for
 * is refused (`unrated`, §144 t-1224), after the monthly caps and before the
 * balance, inside admitted work too. Without it nothing else changes: no
 * other cap reads it.
 *
 * `quiet`: the caller is asking ahead of any call, as chat does before a turn
 * (§137 t-1057), so a refusal is not logged as a refused call.
 */
export async function spendCapRefusal(
  providerSlug: string,
  isLocal: boolean,
  options: { ownKey?: boolean; quiet?: boolean; model?: string } = {}
): Promise<SpendCapExceededError | null> {
  if (isLocal) return null;
  // The operator's spend is no org's: only the global cap holds it.
  const orgId = operatorPaidCall.getStore() ? null : orgIdForCall();
  if (options.ownKey) {
    const ownKeyShort = await balanceShortfall(orgId, { ownKey: true });
    if (ownKeyShort) return refuseForBalance(providerSlug, orgId, ownKeyShort, options.quiet);
    const hold = paidCallHold.getStore();
    if (!hold?.agentCapReached && hold?.cap !== 'agent') return null;
    if (!options.quiet) {
      logger.warn("Refusing a call on the org's own key: the agent's monthly budget is reached", {
        providerSlug,
        orgId,
      });
    }
    return new SpendCapExceededError('agent', providerSlug);
  }
  const [global, org] = await Promise.all([
    globalCapStateOrSkip({ providerSlug }),
    orgCapStateOrSkip(orgId, { providerSlug }),
  ]);
  if (!global?.exceeded && !org?.exceeded) {
    const unrated = await unratedModel(orgId, options.model);
    if (unrated) return refuseUnrated(providerSlug, orgId, unrated, options.quiet);
    const short = await balanceShortfall(orgId);
    if (short) return refuseForBalance(providerSlug, orgId, short, options.quiet);
  }

  const cap: SpendCap | null = global?.exceeded
    ? 'global'
    : org?.exceeded
      ? 'org'
      : (paidCallHold.getStore()?.cap ?? null);
  if (cap === null) return null;
  if (!options.quiet) {
    logger.warn('Refusing a paid provider call: monthly spend cap reached', {
      providerSlug,
      cap,
      orgId,
      ...(cap === 'global'
        ? { limitUsd: global?.cap, spentUsd: global?.spent }
        : cap === 'org'
          ? { limitUsd: org?.limit, spentUsd: org?.spent }
          : {}),
    });
  }
  return new SpendCapExceededError(cap, providerSlug);
}

/** The balance's refusal, logged unless the caller is asking ahead of any call. */
function refuseForBalance(
  providerSlug: string,
  orgId: string | null,
  short: BalanceShort,
  quiet: boolean | undefined
): SpendCapExceededError {
  if (!quiet) {
    logger.warn('Refusing a paid provider call: the prepaid balance is below the reserve', {
      providerSlug,
      cap: 'balance',
      orgId,
      balanceMicros: short.balanceMicros.toString(),
      reserveMicros: short.reserveMicros.toString(),
    });
  }
  return new SpendCapExceededError('balance', providerSlug);
}

/** The unrated model's refusal, logged unless the caller is asking ahead of any call. */
function refuseUnrated(
  providerSlug: string,
  orgId: string | null,
  unrated: UnratedModel,
  quiet: boolean | undefined
): SpendCapExceededError {
  if (!quiet) {
    logger.warn('Refusing a paid provider call: the price list has no rate for the model', {
      providerSlug,
      cap: 'unrated',
      orgId,
      model: unrated.model,
      priceBookVersionId: unrated.priceBookVersionId,
    });
  }
  return new SpendCapExceededError('unrated', providerSlug);
}

/**
 * The call-time spend gate: throws the {@link spendCapRefusal} for a paid
 * call, if there is one. Run by the provider manager before every vendor call,
 * with the call's model when the method names one.
 */
export async function assertWithinSpendCaps(
  providerSlug: string,
  isLocal: boolean,
  options: { ownKey?: boolean; model?: string } = {}
): Promise<void> {
  const refusal = await spendCapRefusal(providerSlug, isLocal, options);
  if (refusal) throw refusal;
}
