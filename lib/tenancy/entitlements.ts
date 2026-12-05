/**
 * Entitlement switches: what an org can have (§135 t-1033).
 *
 * Sunrise could limit and measure an org (§110's caps and usage) but had no
 * way for an app to say what an org has bought. An app that sells parts of
 * itself kept that in its own `Org.settings` key under names it had to guess,
 * and billing later renamed them. This is the one place it lives instead: an
 * app registers its switches from `lib/app/entitlements.ts`, platform staff set
 * them per org (`PATCH /api/v1/admin/orgs/[id]/entitlements`, or
 * `setOrgSwitches()` from the app's own code), and the app reads
 * them here. When billing arrives it becomes a second writer of the same
 * slice; nothing that reads a switch changes.
 *
 * **Set or not set, per switch, never collapsed.** A switch nobody has set on
 * an org answers its `whenNothingSet`, so an app can leave every org that
 * exists today as it is while a new area fails closed. A switch that has been
 * set answers what was set: set off is not the same as not set. Because it is
 * per switch, a switch registered later reaches an org that was saved before
 * it existed with its default, rather than reading as off there.
 *
 * **What it does not do.** Nothing here refuses a request. Requiring a switch
 * on a page, route or menu item is the admin-tier declaration's job (§135
 * t-1034): `requires` beside `tier`, handed to the authorization policy as
 * `scope.requires`, so menus, pages and routes agree. A platform admin is not
 * limited by switches. What a refusal says is here
 * ({@link switchRequiredMessage}, {@link switchUnverifiedMessage}), so every
 * surface says it the same way.
 *
 * **Registration is synchronous and runs lazily** before the first read, in
 * whichever realm reads first (`platform.seam-realm`), through the shared
 * init gate: a throwing init rolls back every switch it registered.
 *
 * @see lib/app/entitlements.ts — the fork's scaffold
 * @see lib/tenancy/org-settings.ts — the stored slice, read and written
 * @see .context/tenancy/entitlements.md
 */

import type { PrismaClient } from '@prisma/client';

import { initAppEntitlements } from '@/lib/app/entitlements';
import { prisma } from '@/lib/db/client';
import { createAppInitGate, restoreMap } from '@/lib/fork-init';
import { englishOnlyTranslator } from '@/lib/i18n/english-only';
import { logger } from '@/lib/logging';
import {
  loadOrgEntitlements,
  writeOrgEntitlements,
  type OrgEntitlementsRead,
} from '@/lib/tenancy/org-settings';
import {
  ENTITLEMENT_KEY_PATTERN,
  MAX_METERS,
  MAX_ORG_ENTITLEMENT_SWITCHES,
} from '@/lib/validations/tenancy';

/** A switch as an app registers it. */
export interface EntitlementSwitch {
  /**
   * What is stored on an org, and what a surface names to require it:
   * lower-case letters, digits and underscores, starting with a letter. Do not
   * rename one that orgs already hold; register a new key instead.
   */
  key: string;
  /** What platform staff see beside it, in plain words. */
  label: string;
  /** One line saying what it opens, shown with the label. */
  description: string;
  /**
   * What an org gets while nobody has set this switch on it. Off by default,
   * so a new area opens only where someone switches it on.
   */
  whenNothingSet?: boolean;
  /**
   * How a page or menu item that requires this switch looks to an org admin
   * or tier holder whose org lacks it (t-1053). `'hide'` (the default): the
   * item is not shown and the page sends them to their landing. `'lock'`: the
   * item is shown with a lock and the page shows why it is closed, each with
   * {@link refusalMessage} and {@link upgradeUrl}. Either way nothing opens:
   * a locked page renders no content, and its routes still refuse.
   */
  whenLacking?: 'hide' | 'lock';
  /**
   * What a refusal for this switch says, in place of the platform's sentence
   * ("Your organisation does not have …"): on the 403 a route answers, and on
   * a locked item and page. Plain words, at most
   * {@link MAX_SWITCH_REFUSAL_MESSAGE} characters. It is not used when the
   * org's switches could not be read, since it may say the org lacks it.
   */
  refusalMessage?: string;
  /**
   * Where an org that lacks this switch can get it, such as your plans page:
   * a path on this site (`/pricing`) or an `https://` address. Carried on the
   * 403 as `details.upgradeUrl`, and linked from a locked item and page.
   */
  upgradeUrl?: string;
  /**
   * Who may set it on an org (t-1054). `'platform'` (the default): platform
   * staff, from the install organisation, as for anything an org buys.
   * `'org'`: also the org's own admins, for their own org, from
   * `/admin/org-options` or `PATCH /api/v1/orgs/[id]/entitlements`: a beta
   * opt-in, a free add-on, a feature an org may turn off for its own users.
   * The authorization policy decides which of an org's people may (resource
   * kind {@link ORG_SWITCHES_RESOURCE_KIND}), so an app can narrow it.
   */
  setBy?: 'platform' | 'org';
}

/** A registered switch, with every optional field filled in. */
export interface RegisteredEntitlementSwitch {
  readonly key: string;
  readonly label: string;
  readonly description: string;
  readonly whenNothingSet: boolean;
  readonly whenLacking: 'hide' | 'lock';
  /** `null` when the app gave none, so a refusal says the platform's sentence. */
  readonly refusalMessage: string | null;
  /** `null` when the app gave none. */
  readonly upgradeUrl: string | null;
  readonly setBy: 'platform' | 'org';
}

/** The longest {@link EntitlementSwitch.refusalMessage} an app may register. */
export const MAX_SWITCH_REFUSAL_MESSAGE = 300;

/** The longest {@link EntitlementSwitch.upgradeUrl} an app may register. */
const MAX_SWITCH_UPGRADE_URL = 2048;

/**
 * The resource kind the authorization policy is asked about when an org's own
 * admin reads or sets the switches it may set (t-1054): `{ kind, id: orgId,
 * orgId }`. The default policy admits the org's OWNER and ADMIN while acting
 * in it, as for its other org resources; a fork's policy can narrow it.
 */
export const ORG_SWITCHES_RESOURCE_KIND = 'org.switches';

/**
 * Whether an upgrade link is one a refusal may carry: a path on this site, or
 * an `https://` address. Anything else (`javascript:`, `//elsewhere`, a bare
 * word) would be a link the app did not mean or a script, so it is refused at
 * registration rather than sanitised at every render.
 */
function isUpgradeUrl(value: string): boolean {
  if (value.length > MAX_SWITCH_UPGRADE_URL || /[\s\\]/.test(value)) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * One org's switches as an app reads them.
 *
 * `on` lists the registered switches the org has, in registration order.
 * `atDefault` lists the registered switches nobody has set on the org, which
 * follow their `whenNothingSet`; `nothingSet` says that is all of them.
 * `unregistered` lists keys stored on that no app registers (an app stopped
 * registering one, or a process running older code); they read as off, and a
 * save from the admin keeps them, as it keeps any such key stored off.
 * `unreadable` says the stored slice could not be read, so the org has none.
 */
export interface OrgSwitches {
  nothingSet: boolean;
  unreadable: boolean;
  on: readonly string[];
  atDefault: readonly string[];
  unregistered: readonly string[];
}

const switches = new Map<string, RegisteredEntitlementSwitch>();

/**
 * Register a switch. Call from `initAppEntitlements()` in
 * `lib/app/entitlements.ts`. Re-registering a key replaces it, as the other
 * registries do. A key that is not a key, a missing or empty label, a
 * `whenNothingSet` that is not `true` or `false`, or a switch past the
 * {@link MAX_ORG_ENTITLEMENT_SWITCHES}th throws, which rolls back every switch
 * the init registered and logs why. A missing description reads as none; it
 * only explains the label.
 */
export function registerEntitlementSwitch(definition: EntitlementSwitch): void {
  if (typeof definition.key !== 'string' || !ENTITLEMENT_KEY_PATTERN.test(definition.key)) {
    throw new Error(
      `Entitlement switch key "${String(definition.key)}" must be lower-case letters, digits and underscores, starting with a letter, at most 48 characters`
    );
  }
  // Checked rather than trusted: an init written in JavaScript, or built from
  // config, can pass anything.
  const label = typeof definition.label === 'string' ? definition.label.trim() : '';
  if (label.length === 0) {
    throw new Error(`Entitlement switch "${definition.key}" needs a label`);
  }
  const whenNothingSet: unknown = definition.whenNothingSet ?? false;
  if (typeof whenNothingSet !== 'boolean') {
    // The string "false" is truthy: read loosely, it would open the switch
    // for every org.
    throw new Error(
      `Entitlement switch "${definition.key}" has whenNothingSet ${JSON.stringify(whenNothingSet)}; it must be true or false`
    );
  }
  if (!switches.has(definition.key) && switches.size >= MAX_ORG_ENTITLEMENT_SWITCHES) {
    throw new Error(
      `At most ${MAX_ORG_ENTITLEMENT_SWITCHES} entitlement switches can be registered; "${definition.key}" is one too many`
    );
  }
  const whenLacking: unknown = definition.whenLacking ?? 'hide';
  if (whenLacking !== 'hide' && whenLacking !== 'lock') {
    throw new Error(
      `Entitlement switch "${definition.key}" has whenLacking ${JSON.stringify(whenLacking)}; it must be 'hide' or 'lock'`
    );
  }
  const setBy: unknown = definition.setBy ?? 'platform';
  if (setBy !== 'platform' && setBy !== 'org') {
    // Read loosely, a typo could let an org's admins grant themselves
    // something it bought.
    throw new Error(
      `Entitlement switch "${definition.key}" has setBy ${JSON.stringify(setBy)}; it must be 'platform' or 'org'`
    );
  }
  const rawMessage: unknown = definition.refusalMessage;
  let refusalMessage: string | null = null;
  if (rawMessage !== undefined) {
    const trimmed = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (trimmed.length === 0 || trimmed.length > MAX_SWITCH_REFUSAL_MESSAGE) {
      throw new Error(
        `Entitlement switch "${definition.key}" has a refusalMessage that is empty or longer than ${MAX_SWITCH_REFUSAL_MESSAGE} characters`
      );
    }
    refusalMessage = trimmed;
  }
  const rawUrl: unknown = definition.upgradeUrl;
  if (rawUrl !== undefined && (typeof rawUrl !== 'string' || !isUpgradeUrl(rawUrl))) {
    throw new Error(
      `Entitlement switch "${definition.key}" has upgradeUrl ${JSON.stringify(rawUrl)}; it must be a path on this site starting "/" or an https:// address`
    );
  }
  const description =
    typeof definition.description === 'string' ? definition.description.trim() : '';
  switches.set(
    definition.key,
    Object.freeze({
      key: definition.key,
      label,
      description,
      whenNothingSet,
      whenLacking,
      refusalMessage,
      upgradeUrl: typeof rawUrl === 'string' ? rawUrl : null,
      setBy,
    })
  );
}

/**
 * The window a meter counts within (§135 t-1035): `from` inclusive, `to`
 * exclusive. Both `null` for a standing count, which is how many there are
 * now.
 */
export interface MeterWindow {
  from: Date | null;
  to: Date | null;
}

/**
 * Which window a meter counts within:
 *
 * - `'month'`: the current UTC calendar month, as §110's AI budget is.
 * - `'standing'`: no window; how many there are now (questionnaires, seats).
 * - a function: the app's own window for this org at `now`, such as a billing
 *   cycle anchored on the org's subscription date or a rolling 30 days. It
 *   returns `from` and `to` as dates, `from` before `to`. It may be async, so
 *   it can read the org's own record.
 */
export type MeterPeriod =
  | 'month'
  | 'standing'
  | ((input: { orgId: string; now: Date }) => MeterWindow | Promise<MeterWindow>);

/** A meter as an app registers it. */
export interface MeterDefinition {
  /**
   * What an org's limit is stored under: the same spelling as a switch key.
   * Do not rename one orgs hold a limit for; register a new key instead.
   * Registering `seats` replaces the platform's own seats count with yours,
   * which must count an open invitation as the member it becomes and leave
   * platform staff out, as the platform's refusals assume
   * (`lib/tenancy/meters.ts`).
   */
  key: string;
  /** What platform staff, and a refusal, call it, in plain words. */
  label: string;
  /** One line saying what is counted, shown with the label. */
  description?: string;
  /** The window it counts within. */
  period: MeterPeriod;
  /**
   * How many the org has within the window. The app decides what counts:
   * Sunrise only compares the answer with the org's limit. A throw, or an
   * answer that is not a whole number of zero or more, reads as allowed and is
   * logged, so a broken count never stops an org working.
   */
  count: (input: { orgId: string; from: Date | null; to: Date | null }) => number | Promise<number>;
}

/** A registered meter. */
export type RegisteredMeter = Readonly<
  Required<Pick<MeterDefinition, 'key' | 'label' | 'description' | 'period' | 'count'>>
>;

const meters = new Map<string, RegisteredMeter>();

/**
 * Register a meter. Call from `initAppEntitlements()` in
 * `lib/app/entitlements.ts`, beside the switches. Re-registering a key
 * replaces it. A key that is not a key, a missing label, a period that is not
 * `'month'`, `'standing'` or a function, a `count` that is not a function, or
 * a meter past the {@link MAX_METERS}th throws, which rolls back every switch
 * and meter the init registered and logs why.
 */
export function registerMeter(definition: MeterDefinition): void {
  if (typeof definition.key !== 'string' || !ENTITLEMENT_KEY_PATTERN.test(definition.key)) {
    throw new Error(
      `Meter key "${String(definition.key)}" must be lower-case letters, digits and underscores, starting with a letter, at most 48 characters`
    );
  }
  // Checked rather than trusted: an init written in JavaScript can pass anything.
  const label = typeof definition.label === 'string' ? definition.label.trim() : '';
  if (label.length === 0) throw new Error(`Meter "${definition.key}" needs a label`);
  const period: unknown = definition.period;
  if (period !== 'month' && period !== 'standing' && typeof period !== 'function') {
    throw new Error(
      `Meter "${definition.key}" has period ${JSON.stringify(period)}; it must be 'month', 'standing' or a function returning the window`
    );
  }
  if (typeof definition.count !== 'function') {
    throw new Error(`Meter "${definition.key}" needs a count function`);
  }
  if (!meters.has(definition.key) && meters.size >= MAX_METERS) {
    throw new Error(
      `At most ${MAX_METERS} meters can be registered; "${definition.key}" is one too many`
    );
  }
  const description =
    typeof definition.description === 'string' ? definition.description.trim() : '';
  meters.set(
    definition.key,
    Object.freeze({
      key: definition.key,
      label,
      description,
      period: definition.period,
      count: definition.count,
    })
  );
}

/** The window an org's AI budget counts within: `from` before `to`, both dates. */
export interface OrgBudgetWindow {
  from: Date;
  to: Date;
}

/**
 * Works out the window an org's AI budget (`quotas.monthlyBudgetUsd`) counts
 * within at `now`: a trial's dates, a billing cycle. Return the window that
 * contains `now`. May be async, so it can read the org's own record.
 */
export type OrgBudgetWindowFn = (input: {
  orgId: string;
  now: Date;
}) => OrgBudgetWindow | Promise<OrgBudgetWindow>;

let budgetWindow: OrgBudgetWindowFn | null = null;

/**
 * Register the window every org's AI budget counts within (t-1150), in place
 * of the UTC calendar month. Give it fixed boundaries, such as a trial's dates
 * or a billing cycle: a window that moves with `now` (the last 30 days) defeats
 * the caches and costs a call and a spend read on every paid AI call. Call from `initAppEntitlements()` in
 * `lib/app/entitlements.ts`, beside the meters. One function answers for every
 * org: return the calendar month for an org whose budget should stay monthly.
 * Registering again replaces it. Not a function throws, which rolls back
 * everything the init registered and logs why.
 *
 * The spend caps (`lib/orchestration/llm/spend-caps.ts`) sum the org's spend
 * on the platform's keys from `from` up to `to`. If the function throws, or
 * answers something that is not a window, that org's budget counts over the
 * calendar month and the failure is logged, so a broken window never lifts a
 * cap. The global cap stays monthly.
 */
export function registerOrgBudgetWindow(window: OrgBudgetWindowFn): void {
  if (typeof window !== 'function') {
    throw new Error('The org budget window must be a function returning { from, to }');
  }
  budgetWindow = window;
}

const appInit = createAppInitGate({
  label: 'entitlements: initAppEntitlements',
  // Half an app's switches registered would give some orgs some of what they
  // bought, which is harder to notice than none. Its meters and its budget
  // window go with them.
  subject: 'app entitlement switches, meters and budget window',
  init: initAppEntitlements,
  snapshot: () => ({ switches: new Map(switches), meters: new Map(meters), budgetWindow }),
  restore: (before) => {
    restoreMap(switches, before.switches);
    restoreMap(meters, before.meters);
    budgetWindow = before.budgetWindow;
  },
});

/**
 * The window function the app registered for org AI budgets, or `null` when
 * it registered none (vanilla Sunrise) and budgets count over the UTC month.
 */
export function registeredOrgBudgetWindow(): OrgBudgetWindowFn | null {
  appInit.ensure();
  return budgetWindow;
}

/**
 * Every meter the app registers, in registration order. Empty on vanilla
 * Sunrise; the platform's own seats meter is not in it (see
 * `lib/tenancy/meters.ts`, which answers for every meter).
 */
export function registeredMeters(): readonly RegisteredMeter[] {
  appInit.ensure();
  return [...meters.values()];
}

/** Every registered switch, in registration order. Empty on vanilla Sunrise. */
export function registeredEntitlementSwitches(): readonly RegisteredEntitlementSwitch[] {
  appInit.ensure();
  return [...switches.values()];
}

/**
 * Whether the app's `initAppEntitlements()` threw, so its switches were rolled
 * back and every org reads as having none of them, defaults included. A
 * surface asks so it can say so, rather than look like an install that
 * registers no switch.
 */
export function entitlementSwitchesFailed(): boolean {
  return appInit.ensure() === 'failed';
}

/**
 * What an org's stored switches mean, against the switches registered now.
 *
 * No query, so a caller that already holds the org's `settings` (a list page
 * reading many orgs at once) resolves each without another: pass it
 * `readOrgEntitlements(org.settings)`. It reads the registry, so its first
 * call in a process runs the app's `initAppEntitlements()`, as any read does.
 */
export function resolveOrgSwitches(read: OrgEntitlementsRead): OrgSwitches {
  const registered = registeredEntitlementSwitches();
  const known = new Set(registered.map((s) => s.key));
  const unregistered = read.on.filter((key) => !known.has(key));
  if (read.unreadable) {
    // Not even the defaults: the slice that could not be read may have set them off.
    return { nothingSet: false, unreadable: true, on: [], atDefault: [], unregistered };
  }
  const on = new Set(read.on);
  const off = new Set(read.off);
  const atDefault = registered.filter((s) => !on.has(s.key) && !off.has(s.key));
  const defaultOn = new Set(atDefault.filter((s) => s.whenNothingSet).map((s) => s.key));
  return {
    nothingSet: atDefault.length === registered.length,
    unreadable: false,
    on: registered.filter((s) => on.has(s.key) || defaultOn.has(s.key)).map((s) => s.key),
    atDefault: atDefault.map((s) => s.key),
    unregistered,
  };
}

/** One org's switches, or `null` when there is no such org. */
export async function loadOrgSwitches(
  orgId: string,
  db: Pick<PrismaClient, 'org'> = prisma
): Promise<OrgSwitches | null> {
  const read = await loadOrgEntitlements(orgId, db);
  return read ? resolveOrgSwitches(read) : null;
}

/**
 * Whether an org has one switch. `false` for an org that does not exist and
 * for a key no app registers, so a typo fails closed.
 */
export async function orgHasSwitch(
  orgId: string,
  key: string,
  db: Pick<PrismaClient, 'org'> = prisma
): Promise<boolean> {
  return switchStateIn(await loadOrgSwitches(orgId, db), key) === 'on';
}

/**
 * One switch in one org's resolved switches: the single rule both
 * {@link orgHasSwitch} and {@link orgSwitchState} answer by, so access and
 * what a refusal says cannot disagree. A slice that could not be read is
 * `'unknown'`, and has nothing on; no org has nothing on.
 */
function switchStateIn(org: OrgSwitches | null, key: string): 'on' | 'off' | 'unknown' {
  if (org === null) return 'off';
  if (org.unreadable) return 'unknown';
  return org.on.includes(key) ? 'on' : 'off';
}

/** Options for {@link setOrgSwitches}. */
export interface SetOrgSwitchesOptions {
  /**
   * Refuse, writing nothing, when the stored slice could not be read, rather
   * than store every switch the change does not name as off (t-1054). An
   * org's own admin passes it: their change names only the switches they may
   * set, and closing every platform-set switch would be a decision about
   * what the org bought, made by the org.
   */
  refuseUnreadable?: boolean;
}

/**
 * What {@link setOrgSwitches} throws, with `refuseUnreadable`, over a stored
 * slice it could not read. Nothing was written.
 */
export class OrgSwitchesUnreadableError extends Error {
  constructor(readonly orgId: string) {
    super(`The stored switches of org ${orgId} could not be read, so none was changed`);
    this.name = 'OrgSwitchesUnreadableError';
  }
}

/**
 * The registered switches an org's own admins may set (`setBy: 'org'`,
 * t-1054), in registration order. Empty on vanilla Sunrise, and while the
 * app's registration has failed.
 */
export function orgSettableSwitches(): readonly RegisteredEntitlementSwitch[] {
  return registeredEntitlementSwitches().filter((s) => s.setBy === 'org');
}

/**
 * Set the named switches on an org, on or off, leaving every other stored
 * value as it is; or, given `null`, put every registered switch back to its
 * default, keeping values stored for keys nothing registers.
 *
 * The one writer for the admin route and an app's own code (billing, later)
 * alike. Naming only what it decides is what stops a writer turning off a
 * switch it did not know about: one registered after its form loaded, or by a
 * newer build during a deploy. A plan that decides every switch names every
 * switch.
 *
 * **Over a slice that could not be read**, which gave the org nothing, nothing
 * comes back on that this change does not set on: every key the slice held is
 * kept, but off, and so is every registered switch the change does not name,
 * rather than falling to its default. The slice may have set it off, and nobody
 * chose to grant it. (`null` still puts the registered switches back to their
 * defaults, since that is what it asks for.)
 *
 * A change naming nothing writes nothing, over any slice. Keys are not checked
 * against the registry here: a caller taking them from a request refuses
 * unregistered ones first, as the route does. A key in both lists, or one that
 * is not a key, throws a `ZodError` and nothing is written. While the app's
 * registration has failed it throws and writes nothing, since there is then no
 * telling which switches exist. **It decides nothing about who may**: ask
 * `mayChangeOrgCommercialSettings()` (`lib/tenancy/shared-settings.ts`) after
 * a platform-admin check, or for a switch registered `setBy: 'org'`, the
 * org's own admin through the authorization policy (t-1054; the org route
 * refuses any other key, and passes `{ refuseUnreadable: true }`). A clash
 * with a concurrent settings write throws
 * `P2034` (`isSettingsWriteConflict`).
 *
 * @returns what was stored before (read, and `previousStored` exactly as
 *   stored), what is stored now and whether this changed it, or `null` when
 *   the org does not exist.
 */
export async function setOrgSwitches(
  orgId: string,
  change: { on: readonly string[]; off: readonly string[] } | null,
  db: Pick<PrismaClient, '$transaction'> = prisma,
  options: SetOrgSwitchesOptions = {}
): Promise<{
  previous: OrgEntitlementsRead;
  previousStored: unknown;
  stored: OrgEntitlementsRead;
  changed: boolean;
} | null> {
  const registered = new Set(registeredEntitlementSwitches().map((s) => s.key));
  if (entitlementSwitchesFailed()) {
    throw new Error(
      "The app's entitlement switches failed to register, so no switch can be set until they do. The server log says why."
    );
  }
  const named = change === null ? registered : new Set([...change.on, ...change.off]);
  const setOn = change?.on ?? [];
  const setOff = change?.off ?? [];
  return writeOrgEntitlements(
    orgId,
    (previous) => {
      if (named.size === 0) return undefined;
      if (previous.unreadable && options.refuseUnreadable) {
        // Thrown inside the transaction, so nothing is written.
        throw new OrgSwitchesUnreadableError(orgId);
      }
      if (previous.unreadable) {
        const held = [...previous.on, ...previous.off].filter((key) => !named.has(key));
        const closed = change === null ? [] : [...registered].filter((key) => !named.has(key));
        return { on: [...setOn], off: [...held, ...setOff, ...closed] };
      }
      const kept = (keys: readonly string[]) => keys.filter((key) => !named.has(key));
      return { on: [...kept(previous.on), ...setOn], off: [...kept(previous.off), ...setOff] };
    },
    db
  );
}

/**
 * `details.reason` on the 403 a route answers when the caller's org lacks the
 * switch it requires (t-1034), so a client can tell it from any other refusal.
 */
export const SWITCH_REQUIRED_REASON = 'entitlement_required';

/**
 * What a refusal for a missing switch says: the app's `refusalMessage` for it
 * when it registered one (t-1053), otherwise the switch by its label, and who
 * can change it (`HB10`). A key no app registers is named as itself, since it
 * has no label; no org has it, so the refusal is still true.
 */
export function switchRequiredMessage(key: string): string {
  const registered = switchOf(key);
  if (registered?.refusalMessage) return registered.refusalMessage;
  // English-only (#1450): API text stays English, catalogued so an app can reword the tenant.
  return englishOnlyTranslator('englishOnly.api.entitlements')('switchRequired', {
    feature: registered?.label ?? key,
  });
}

/**
 * Where an org lacking this switch can get it, as the app registered it
 * (t-1053), or `null`. A route's 403 carries it as `details.upgradeUrl`.
 */
export function switchUpgradeUrl(key: string): string | null {
  return switchOf(key)?.upgradeUrl ?? null;
}

/**
 * `details.reason` on the 403 a route answers when it could not tell whether
 * the caller's org has the switch it requires (t-1034): the org's switches
 * could not be read, so access was refused without saying the switch is off.
 */
export const SWITCH_UNVERIFIED_REASON = 'entitlement_unverified';

/** What a refusal says when the org's switches could not be read (t-1034). */
export function switchUnverifiedMessage(key: string): string {
  // No label when the app's switch init failed, which is one way to get here:
  // say what it is for rather than show a reader an internal key.
  const t = englishOnlyTranslator('englishOnly.api.entitlements');
  return t('switchUnverified', { feature: labelOf(key) ?? t('unnamedFeature') });
}

/** A registered switch's label, or `undefined` for a key nothing registers. */
function labelOf(key: string): string | undefined {
  return switchOf(key)?.label;
}

/** A registered switch, or `undefined` for a key nothing registers. */
function switchOf(key: string): RegisteredEntitlementSwitch | undefined {
  appInit.ensure();
  return switches.get(key);
}

/**
 * Whether an org has one switch, with "could not tell" kept apart from "off"
 * (t-1034), for a refusal that has to say which. `'unknown'` when the read
 * throws, when the stored slice could not be read, or when the app's
 * `initAppEntitlements()` failed: each reads as off for access, but saying
 * the org lacks the switch would not be true. An org that does not exist, or
 * a key no app registers, is `'off'`, as {@link orgHasSwitch} answers false.
 * Never throws; a failed read is logged.
 */
export async function orgSwitchState(
  orgId: string,
  key: string,
  db: Pick<PrismaClient, 'org'> = prisma
): Promise<'on' | 'off' | 'unknown'> {
  try {
    if (entitlementSwitchesFailed()) return 'unknown';
    return switchStateIn(await loadOrgSwitches(orgId, db), key);
  } catch (error) {
    logger.error("entitlements: could not read an org's switches", {
      orgId,
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return 'unknown';
  }
}

/** Test-only: clear the registry and re-arm the one-shot app init. */
export function __resetEntitlementRegistryForTests(): void {
  switches.clear();
  meters.clear();
  budgetWindow = null;
  appInit.reset();
}
