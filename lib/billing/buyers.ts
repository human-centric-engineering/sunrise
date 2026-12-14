/**
 * Who may commit an org to paying (t-1225): buy a plan, open the billing
 * portal, buy a pack, and turn automatic top-up on, off or change it.
 *
 * **Sunrise's answer is the org's OWNER, and a fork may give its own.** An app
 * calls {@link setWhoMayBuy} from `initAppBilling()` (`lib/app/billing.ts`)
 * with a synchronous function of the viewer; with none set, the OWNER may buy,
 * exactly as before. One answer covers every caller, because they all ask
 * `assertMayChangeBilling()` (`lib/billing/org-access.ts`), and the billing
 * page reads the same answer as `mayChange`.
 *
 * **The answer narrows or widens one rule only.** `assertMayChangeBilling()`
 * checks its four floors first, and no answer lifts them: a browser session
 * (not an API key), not a support session, acting in the org, and not the
 * install org. The answer is asked only for a viewer who passed all four.
 *
 * **And only after the authorization policy let the viewer see the org's
 * billing.** Every caller sits behind `withAuth` with the resource kind
 * `org.billing`, which Sunrise's policy admits for the org's OWNER and ADMIN
 * (and platform admins). So an answer can choose among those, and admitting
 * anyone else (a MEMBER who keeps the books, say) also needs the app's
 * authorization policy (`lib/app/authorization.ts`) to admit them to
 * `org.billing`. Doing so also shows them the billing page.
 *
 * **It fails closed.** An answer that throws, or returns anything but `true`
 * (a promise from an `async` answer included), refuses, and the refusal is
 * logged.
 *
 * **The same answer decides who is told** (t-1234): automatic top-up's
 * emails go to every member it admits, asked per member with no session by
 * {@link buyersToTell}, and always to the org's OWNERs, whatever it says. It
 * decides who is told, never who may act: the floors are not asked there.
 *
 * **Read through `assertMayChangeBilling()`**, which runs the app's billing
 * init lazily before the first read (`platform.seam-realm`). This module only
 * holds the answer: the billing init gate in `lib/billing/plans.ts` snapshots
 * it, so an init that throws after setting one leaves Sunrise's default
 * (`platform.seam-design`), and plans.ts hands this module the gate's
 * `ensure` when it loads. It imports nothing that runs the init.
 *
 * @see .context/billing/billing.md#who-may-do-what
 */

import { logger } from '@/lib/logging';
import { describeThrown } from '@/lib/fork-init';
import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

/** The viewer an answer is asked about: who, in which org, holding which role there. */
export interface BillingBuyer {
  /** The user acting. */
  readonly userId: string;
  /** The org they act in, which is the org whose billing they would change. */
  readonly orgId: string;
  /**
   * Their role in that org (`OWNER`, `ADMIN` or `MEMBER`, `lib/tenancy/roles.ts`),
   * as the guard read it for this request; `null` when it found none.
   */
  readonly orgRole: string | null;
}

/**
 * A fork's answer to "may this viewer commit their org to paying?". Must be
 * synchronous and return `true` to admit; anything else refuses.
 */
export type WhoMayBuy = (buyer: BillingBuyer) => boolean;

/** Sunrise's answer: the org's OWNER. A fork's answer may call it and add to it. */
export const ownerMayBuy: WhoMayBuy = (buyer) => buyer.orgRole === ORG_OWNER_ROLE;

interface BillingBuyerState {
  /** The app's answer, or `null` for Sunrise's ({@link ownerMayBuy}). */
  answer: WhoMayBuy | null;
  /** Runs the app's billing init; set by `lib/billing/plans.ts` when it loads. */
  ensureInit: (() => void) | null;
}

const state: BillingBuyerState = { answer: null, ensureInit: null };

/** A promise, from this realm or any other library: anything with a `then`. */
function isThenable(value: unknown): value is PromiseLike<unknown> {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
  return typeof Reflect.get(value, 'then') === 'function';
}

/**
 * The answer's live state, for the billing init gate's snapshot, restore and
 * wiring in `lib/billing/plans.ts`. Not for anything else: read through
 * {@link mayBuyForOrg}, which runs the app's init first.
 */
export function billingBuyerSlot(): BillingBuyerState {
  return state;
}

/**
 * Say who may commit an org to paying, for the install. Call from
 * `initAppBilling()`; a later call replaces it. Anything but a function
 * throws, which rolls back the whole init.
 *
 * @example An org's ADMIN may buy as well as its OWNER.
 * ```ts
 * import { ownerMayBuy, setWhoMayBuy } from '@/lib/billing/buyers';
 * import { ORG_ADMIN_ROLE } from '@/lib/tenancy/roles';
 *
 * export function initAppBilling(): void {
 *   setWhoMayBuy((buyer) => ownerMayBuy(buyer) || buyer.orgRole === ORG_ADMIN_ROLE);
 * }
 * ```
 */
export function setWhoMayBuy(answer: WhoMayBuy): void {
  // Checked rather than trusted: an init written in JavaScript, or built from
  // config, can pass anything.
  if (typeof answer !== 'function') {
    throw new Error('setWhoMayBuy() needs a function: (buyer) => boolean');
  }
  state.answer = answer;
}

/** Whose rule answers who may buy: Sunrise's (`'owner'`) or the app's (`'app'`). */
export type WhoMayBuyRule = 'owner' | 'app';

/**
 * Whose rule answers who may buy (t-1228): `'owner'` when the app gave none,
 * so the OWNER may; `'app'` when it set its own with {@link setWhoMayBuy}.
 * Runs the app's billing init first, as {@link mayBuyForOrg} does, so a page
 * worded from it and a refusal from `assertMayChangeBilling()` agree.
 */
export function whoMayBuyRule(): WhoMayBuyRule {
  state.ensureInit?.();
  return state.answer === null ? 'owner' : 'app';
}

/**
 * Whether this viewer may commit the org to paying: the app's answer, or the
 * OWNER when it gave none. Runs the app's billing init first. Never throws:
 * an answer that throws, or returns anything but `true`, is a refusal, logged.
 *
 * Only `assertMayChangeBilling()` should call this, after its floors.
 */
export function mayBuyForOrg(buyer: BillingBuyer): boolean {
  state.ensureInit?.();
  const answer = state.answer;
  if (answer === null) return ownerMayBuy(buyer);
  const viewer: BillingBuyer = Object.freeze({
    userId: buyer.userId,
    orgId: buyer.orgId,
    orgRole: buyer.orgRole,
  });
  let given: unknown;
  try {
    given = answer(viewer);
  } catch (err) {
    logger.error('billing: the app’s answer to who may buy threw; refused', {
      orgId: buyer.orgId,
      userId: buyer.userId,
      error: describeThrown(err),
    });
    return false;
  }
  if (typeof given === 'boolean') return given;
  let thenable = false;
  try {
    thenable = isThenable(given);
    // Settle it quietly: the answer is already a refusal.
    if (thenable) Promise.resolve(given).catch(() => undefined);
  } catch {
    // A `then` getter that throws, or a revoked proxy: still a refusal.
  }
  logger.error('billing: the app’s answer to who may buy did not return true or false; refused', {
    orgId: buyer.orgId,
    userId: buyer.userId,
    returned: thenable ? 'a promise (the answer must be synchronous)' : typeof given,
  });
  return false;
}

/** A member of an org as the recipient list asks about them: no session, only who and their role. */
export interface BillingMember {
  readonly userId: string;
  /** Their role in the org (`OWNER`, `ADMIN` or `MEMBER`). */
  readonly orgRole: string | null;
}

/**
 * Which of an org's members are told of what is bought for it (t-1234):
 * automatic top-up's emails. Each member is asked of the app's answer as a
 * {@link BillingBuyer} made of who they are, the org and their role in it,
 * with no session, so the four floors of `assertMayChangeBilling()` are not
 * asked: this decides who is told, never who may act.
 *
 * **The OWNERs are always told**, whatever the answer says. With no answer
 * (Sunrise's, or an app init that failed and was rolled back) the OWNERs
 * alone. **It fails towards the OWNERs**: a member whose answer throws or is
 * not a boolean is left out, and one log line says how many, per call.
 * Runs the app's billing init first; never throws. Answers user ids, in the
 * order given.
 */
export function buyersToTell(orgId: string, members: readonly BillingMember[]): string[] {
  state.ensureInit?.();
  const answer = state.answer;
  const told: string[] = [];
  const failed: string[] = [];
  let firstProblem: string | null = null;
  for (const member of members) {
    if (member.orgRole === ORG_OWNER_ROLE) {
      told.push(member.userId);
      continue;
    }
    if (answer === null) continue;
    const buyer: BillingBuyer = Object.freeze({
      userId: member.userId,
      orgId,
      orgRole: member.orgRole,
    });
    let given: unknown;
    try {
      given = answer(buyer);
    } catch (err) {
      failed.push(member.userId);
      firstProblem ??= `threw: ${describeThrown(err)}`;
      continue;
    }
    if (typeof given === 'boolean') {
      if (given) told.push(member.userId);
      continue;
    }
    failed.push(member.userId);
    try {
      if (isThenable(given)) {
        // Settle it quietly: the member is already left out.
        Promise.resolve(given).catch(() => undefined);
        firstProblem ??= 'returned a promise (the answer must be synchronous)';
      } else {
        firstProblem ??= `returned ${typeof given}`;
      }
    } catch {
      firstProblem ??= 'returned something unreadable';
    }
  }
  if (failed.length > 0) {
    logger.error(
      'billing: the app’s answer to who may buy failed for members; they are not told, the owners are',
      { orgId, members: failed.length, userIds: failed, problem: firstProblem }
    );
  }
  return told;
}
