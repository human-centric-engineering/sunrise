/**
 * An org's billing as its own admins see it (§139 t-1095): the plan it is on,
 * the subscription's state and period, usage against each limit, the plans
 * it could buy, and what this viewer may do about it. One read, so the
 * console's billing page makes one call (`GET /api/v1/orgs/[id]/billing`).
 *
 * It decides nothing new. Whether the viewer may buy or open the portal is
 * {@link assertMayChangeBilling}'s answer, asked here rather than restated,
 * and the checkout and portal routes ask it again when they are called.
 *
 * @see .context/billing/billing.md#the-billing-page
 */

import type { BillingSubscriptionStatus } from '@prisma/client';

import { ConflictError, ForbiddenError } from '@/lib/api/errors';
import type { AuthenticatedSession } from '@/lib/auth/guards';
import { billingProviderState } from '@/lib/billing/config';
import { whoMayBuyRule, type WhoMayBuyRule } from '@/lib/billing/buyers';
import { assertMayChangeBilling } from '@/lib/billing/org-access';
import { planOf, registeredPlans } from '@/lib/billing/plans';
import { pendingSignupPlan, type PendingSignupPlan } from '@/lib/billing/signup-plan';
import { loadPlanAllowances, type PlanAllowance } from '@/lib/billing/usage-notices';
import { loadOrgSubscription, type OrgSubscriptionView } from '@/lib/billing/subscriptions';
import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { loadOrgMeterUsage, type MeterUsage } from '@/lib/tenancy/meters';

/** A plan as the billing page shows it. */
export interface OrgBillingPlan {
  key: string;
  label: string;
  description: string;
  /** The plan the org is on. */
  current: boolean;
}

/** One meter's usage against its limit, as the billing page shows it. */
export type OrgBillingUsage = Pick<
  MeterUsage,
  'key' | 'label' | 'description' | 'period' | 'limit' | 'used' | 'countFailed'
>;

/** What `GET /api/v1/orgs/[id]/billing` answers. */
export interface OrgBilling {
  orgId: string;
  /**
   * The plan the org is on, or `null` for none. Its label is the app's, or
   * `null` for a key the app no longer registers (the key is kept).
   */
  plan: { key: string; label: string | null; description: string } | null;
  /**
   * The subscription's state; `null` when there is none to show: no record,
   * or one naming no plan that the provider has never written to (a checkout
   * that was abandoned, or a plan staff removed).
   */
  subscription: {
    status: BillingSubscriptionStatus;
    /** Paid through the provider and not yet ended: change it in the portal. */
    providerManaged: boolean;
    /**
     * That subscription is at a provider other than this install's, so this
     * install's portal cannot open it and its checkout refuses until it ends.
     */
    elsewhere: boolean;
    /**
     * Platform staff put the org on a priced plan by hand: no provider
     * subscription is behind it. Never said of a plan with no price, which
     * staff or the founder's signup may have set.
     */
    assignedByHand: boolean;
    /** Ends when the current period does (cancelled in the portal). */
    cancelAtPeriodEnd: boolean;
    periodStart: Date | null;
    periodEnd: Date | null;
  } | null;
  /** Every meter's usage and limit; `null` when the counts could not be read. */
  usage: OrgBillingUsage[] | null;
  /**
   * Each metered item of the org's plan: its allowance this period, what has
   * been used of it, and what happens past it (§139 t-1097). Empty when the
   * plan has none; `null` when they could not be read.
   */
  allowances: PlanAllowance[] | null;
  /** The plans with a price, which whoever may buy can buy. */
  plans: OrgBillingPlan[];
  /**
   * The paid plan the org's signup chose, still waiting for its checkout
   * (§139 t-1096), or `null`. Never shown while the org has a provider
   * subscription: a subscription settles the choice.
   */
  signupPlan: PendingSignupPlan | null;
  /**
   * This viewer may start a checkout and open the portal:
   * `assertMayChangeBilling()`'s answer (whoever may buy, acting in the org).
   */
  mayChange: boolean;
  /**
   * Whose rule says who may buy (t-1228): `'owner'`, Sunrise's, when the app
   * set none, or `'app'` when it set its own with `setWhoMayBuy()`. The page
   * names the owner to a viewer who may not buy only under `'owner'`, as the
   * routes' refusal does.
   */
  whoMayBuy: WhoMayBuyRule;
  /**
   * The org has a customer at this install's provider and a subscription to
   * show, so the portal has something to open.
   */
  portalAvailable: boolean;
  /**
   * The org's customer is at a provider this install no longer uses, so its
   * payments and invoices cannot be managed here, live subscription or not.
   */
  customerElsewhere: boolean;
  /** The install org, which is the vendor's own and is never billed. */
  installOrg: boolean;
}

/**
 * Whether {@link assertMayChangeBilling} lets this session change the org's
 * billing. Only its refusals mean no; anything else it throws is a fault, and
 * is thrown on rather than shown as a read-only page.
 */
function mayChangeBilling(session: AuthenticatedSession, orgId: string): boolean {
  try {
    assertMayChangeBilling(session, orgId);
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError || error instanceof ConflictError) return false;
    throw error;
  }
}

/**
 * The org's usage, or `null` when it could not be read. A failed count is the
 * usage card's to report: the plan, its status and the portal still show.
 */
async function loadUsage(orgId: string): Promise<Awaited<ReturnType<typeof loadOrgMeterUsage>>> {
  try {
    return await loadOrgMeterUsage(orgId);
  } catch (error) {
    logger.error("billing: could not read the org's usage for its billing page", {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** The plan's allowances, or `null` when they could not be read; as {@link loadUsage}. */
async function loadAllowances(orgId: string): Promise<PlanAllowance[] | null> {
  try {
    return await loadPlanAllowances(orgId);
  } catch (error) {
    logger.error("billing: could not read the org's allowances for its billing page", {
      orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Whether the record has a subscription state worth showing. A record that
 * names no plan and that the provider has never written to holds only a
 * customer: a first checkout abandoned (`startCheckout()` links the customer
 * before payment) or a plan staff removed (`assignPlan(null)`). Its status is
 * the schema's default, not anything that happened.
 */
function hasSubscriptionToShow(record: OrgSubscriptionView | null): record is OrgSubscriptionView {
  return record !== null && (record.planKey !== null || record.providerStatus !== null);
}

/**
 * Whether platform staff put the org on its plan. Every provider write
 * records the provider's word for the state, and `assignPlan()` clears it and
 * writes `ACTIVE`. A checkout's customer link clears it too but leaves the
 * status, so a plan the webhook set when a subscription lapsed (status
 * `ENDED`) is not mistaken for one staff assigned.
 */
function isAssignedByHand(record: OrgSubscriptionView): boolean {
  return (
    record.planKey !== null &&
    record.providerStatus === null &&
    record.status === 'ACTIVE' &&
    !record.providerManaged
  );
}

/**
 * The org's billing for this viewer, or `null` when there is no such org.
 * Call only while billing is on: the route answers `billing_off` before this.
 */
export async function loadOrgBilling(
  orgId: string,
  session: AuthenticatedSession
): Promise<OrgBilling | null> {
  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({
    where: { id: orgId },
    select: { id: true, settings: true },
  });
  if (!org) return null;

  const [record, usage, allowances] = await Promise.all([
    loadOrgSubscription(orgId),
    loadUsage(orgId),
    loadAllowances(orgId),
  ]);
  const state = billingProviderState();
  const planKey = record?.planKey ?? null;
  const current = planKey === null ? undefined : planOf(planKey);

  return {
    orgId,
    plan:
      planKey === null
        ? null
        : {
            key: planKey,
            label: current?.label ?? null,
            description: current?.description ?? '',
          },
    subscription: hasSubscriptionToShow(record)
      ? {
          status: record.status,
          providerManaged: record.providerManaged,
          elsewhere: record.providerManaged && record.provider !== state.providerKey,
          // A free plan has nothing to pay, and may be one the founder chose
          // at signup (t-1096): "set by staff, not paid for here" is said of
          // a priced plan only.
          assignedByHand: isAssignedByHand(record) && current?.priceLookupKey !== null,
          cancelAtPeriodEnd: record.cancelAtPeriodEnd,
          periodStart: record.periodStart,
          periodEnd: record.periodEnd,
        }
      : null,
    usage:
      usage?.meters.map((meter) => ({
        key: meter.key,
        label: meter.label,
        description: meter.description,
        period: meter.period,
        limit: meter.limit,
        used: meter.used,
        countFailed: meter.countFailed,
      })) ?? null,
    allowances,
    plans: registeredPlans()
      .filter((plan) => plan.priceLookupKey !== null)
      .map((plan) => ({
        key: plan.key,
        label: plan.label,
        description: plan.description,
        current: plan.key === planKey,
      })),
    signupPlan: record?.providerManaged ? null : pendingSignupPlan(org.settings),
    mayChange: mayChangeBilling(session, orgId),
    whoMayBuy: whoMayBuyRule(),
    // A customer alone is not enough: a first checkout links one before any
    // payment, and its portal would hold nothing.
    portalAvailable:
      state.on &&
      hasSubscriptionToShow(record) &&
      record.hasCustomer &&
      record.provider === state.providerKey,
    customerElsewhere:
      record !== null && record.hasCustomer && record.provider !== state.providerKey,
    installOrg: orgId === INSTALL_ORG_ID,
  };
}
