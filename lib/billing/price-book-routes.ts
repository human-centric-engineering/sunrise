/**
 * What the price book and pricing terms routes share (§144 t-1215): their
 * guard options and the refusal for a write from outside the install org.
 * And what the staff price list page reads beyond the versions themselves
 * (§144 t-1223): how many orgs each version holds, who published it, how the
 * app charges, the models in use a draft has no rate for, and what
 * publishing the draft would refuse.
 */

import type { Prisma } from '@prisma/client';
import { z } from 'zod';

import { APIError, ErrorCodes } from '@/lib/api/errors';
import type { AuthorizationPrincipal } from '@/lib/auth/authorization';
import type { AiCharging } from '@/lib/billing/ai-charging';
import { aiCharging, registeredPlans } from '@/lib/billing/plans';
import {
  checkPriceBookForPublish,
  PriceBookError,
  type PriceBookIssue,
  type PriceBookVersionSummary,
} from '@/lib/billing/price-book';
import { prisma } from '@/lib/db/client';
import { runAsSystem } from '@/lib/tenancy/context';
import {
  mayChangeOrgCommercialSettings,
  SHARED_SETTINGS_REFUSAL_CODE,
} from '@/lib/tenancy/shared-settings';
import { priceBookContentSchema } from '@/lib/validations/price-book';

/** The guard options every one of these routes takes: platform admin only. */
export const PRICE_BOOK_PLATFORM_ONLY = {
  // Ownership: no ownership decision — a vendor surface, platform admin only. See RouteOwnership in lib/auth/guards.ts.
  ownership: {
    decidedBy: 'nothing',
    because:
      'The vendor’s own price list and what one org is charged by it: neither is any user’s, and the guard already limits this to platform admins.',
  },
} as const;

/**
 * Refuse a write unless it comes from the install org (or an unbound admin
 * API key), as assigning a plan is refused: a platform admin switched into a
 * customer's org must not change what that org, or every org, is charged.
 * Asked before the body is read, so the caller is told where to go rather
 * than how to fix a request it cannot make.
 */
export function refuseChargingWriteOutsideInstallOrg(
  credential: AuthorizationPrincipal['credential']
): void {
  if (mayChangeOrgCommercialSettings(credential)) return;
  throw new APIError(
    'Prices and pricing terms can only be changed from the install organisation. Switch to the install organisation to make this change.',
    ErrorCodes.FORBIDDEN,
    403,
    { reason: SHARED_SETTINGS_REFUSAL_CODE }
  );
}

// ─── What the staff price list page reads (§144 t-1223) ──────────────────────

/** A version as the list route answers it to staff. */
export interface StaffPriceBookVersion extends PriceBookVersionSummary {
  /**
   * How many orgs a pin in force now holds on this version: each org's latest
   * `version_pin` term at or before now, when it names this version. A pin
   * dated in the future is not counted until it applies. 0 for the draft.
   */
  pinnedOrgs: number;
  /** Who published it, by name; null on the draft, or once their account was removed. */
  publishedByName: string | null;
  /** The draft only: who started it, read from the admin audit log; null when not known. */
  startedByName: string | null;
}

/** How the app charges, as the staff page needs it to choose what to show. */
export interface StaffChargingView {
  way: AiCharging['way'];
  /** The unit's names under `prepaid_unit`; null otherwise. */
  unit: { singular: string; plural: string } | null;
  currencies: string[];
  rule: string;
  ownKeyFee: boolean;
  /** Every plan the app sells, for the plan allowances. */
  plans: { key: string; label: string }[];
}

/** The app's choice of how to charge, or the `ai_charging_off` refusal. */
export function requireChargingForStaff(): AiCharging {
  const charging = aiCharging();
  if (!charging) {
    throw new PriceBookError(
      'AI_CHARGING_OFF',
      'AI charging is off: the app has not chosen a way to charge (setAiCharging() in lib/app/billing.ts)'
    );
  }
  return charging;
}

/** {@link StaffChargingView} for the app's choice. */
export function staffChargingView(charging: AiCharging): StaffChargingView {
  return {
    way: charging.way,
    unit: charging.unit ? { singular: charging.unit.singular, plural: charging.unit.plural } : null,
    currencies: [...charging.currencies],
    rule: charging.rule,
    ownKeyFee: charging.ownKeyFee,
    plans: registeredPlans().map((plan) => ({ key: plan.key, label: plan.label })),
  };
}

/**
 * How many orgs a pin in force at `at` holds on each version, by version id.
 * Read across every org (`runAsSystem`) in one query: pin terms are few, one
 * row per change staff made.
 */
export async function pinnedOrgCounts(at: Date): Promise<Map<string, number>> {
  const rows = await runAsSystem('billing: how many orgs each price book version holds', () =>
    prisma.orgPricingTerm.findMany({
      where: { kind: 'VERSION_PIN', effectiveFrom: { lte: at } },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { orgId: true, versionId: true },
    })
  );
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (seen.has(row.orgId)) continue;
    seen.add(row.orgId);
    if (row.versionId !== null) counts.set(row.versionId, (counts.get(row.versionId) ?? 0) + 1);
  }
  return counts;
}

/**
 * The versions with what the staff list shows beside each: the orgs pinned
 * to it, who published it, and who started the draft. A fixed number of
 * queries, whatever the number of versions.
 */
export async function staffPriceBookVersions(
  versions: readonly PriceBookVersionSummary[],
  at: Date = new Date()
): Promise<StaffPriceBookVersion[]> {
  const publisherIds = [
    ...new Set(versions.flatMap((v) => (v.publishedById ? [v.publishedById] : []))),
  ];
  const draft = versions.find((v) => v.status === 'DRAFT');
  const [counts, publishers, started] = await Promise.all([
    pinnedOrgCounts(at),
    publisherIds.length > 0
      ? prisma.user.findMany({
          where: { id: { in: publisherIds } },
          select: { id: true, name: true },
        })
      : Promise.resolve([]),
    draft
      ? prisma.aiAdminAuditLog.findFirst({
          where: { action: 'billing.price_book.draft_create', entityId: draft.id },
          orderBy: { createdAt: 'desc' },
          select: { user: { select: { name: true } } },
        })
      : Promise.resolve(null),
  ]);
  const names = new Map(publishers.map((user) => [user.id, user.name]));
  return versions.map((version) => ({
    ...version,
    pinnedOrgs: version.status === 'DRAFT' ? 0 : (counts.get(version.id) ?? 0),
    publishedByName: version.publishedById ? (names.get(version.publishedById) ?? null) : null,
    startedByName: version.status === 'DRAFT' ? (started?.user?.name ?? null) : null,
  }));
}

const looseContentSchema = z.object({
  tokenRates: z.record(z.string(), z.unknown()).catch({}),
  packs: z.array(z.object({ priceLookupKey: z.string() })).catch([]),
});

/** How far back a call counts as a model in use. As the config health check reads. */
const MODELS_IN_USE_DAYS = 30;

/**
 * The models charged orgs use, by name: those an active agent in a charged
 * org is set to (a dynamic agent, with no model set, and one on a local
 * provider are left out), and those a charged org's calls on the platform's
 * key used in the last 30 days (local and own-key calls are never priced by
 * a token rate). An org `exempt` answers true for is not charged; one whose
 * `exempt` throws is, as `priceAiCall()` treats it.
 */
export async function modelsInUse(charging: AiCharging, at: Date = new Date()): Promise<string[]> {
  const since = new Date(at.getTime() - MODELS_IN_USE_DAYS * 24 * 60 * 60 * 1000);
  const [calls, agents, localProviders] = await runAsSystem(
    'billing: the models charged orgs use, for the price list',
    () =>
      Promise.all([
        prisma.aiCostLog.groupBy({
          by: ['model', 'orgId'],
          where: {
            createdAt: { gte: since, lte: at },
            isLocal: false,
            ownKey: false,
            orgId: { not: null },
          },
        }),
        prisma.aiAgent.findMany({
          where: { isActive: true, model: { not: '' }, orgId: { not: null } },
          select: { model: true, provider: true, orgId: true },
          distinct: ['model', 'provider', 'orgId'],
        }),
        prisma.aiProviderConfig.findMany({ where: { isLocal: true }, select: { slug: true } }),
      ])
  );
  const local = new Set(localProviders.map((provider) => provider.slug));
  const charged = (orgId: string | null): boolean => {
    if (orgId === null) return false;
    try {
      return charging.exempt({ orgId }) !== true;
    } catch {
      return true;
    }
  };
  const models = new Set<string>();
  for (const row of calls) if (charged(row.orgId)) models.add(row.model);
  for (const agent of agents) {
    if (!local.has(agent.provider) && charged(agent.orgId)) models.add(agent.model);
  }
  return [...models].sort();
}

/**
 * The models in use ({@link modelsInUse}) that `content` has no token rate
 * for. `null` unless the app prices by published token rates, where a model
 * with no rate is charged at the fallback markup or refused.
 */
export async function modelsWithoutRateIn(
  content: Prisma.JsonValue,
  charging: AiCharging,
  at: Date = new Date()
): Promise<string[] | null> {
  if (charging.rule !== 'per_native_token') return null;
  const parsed = looseContentSchema.safeParse(content);
  const rated = new Set(parsed.success ? Object.keys(parsed.data.tokenRates) : []);
  return (await modelsInUse(charging, at)).filter((model) => !rated.has(model));
}

/**
 * What publishing the draft would refuse today, each naming its field: its
 * shape, then the checks against the app's registration that publishing
 * runs (`checkPriceBookForPublish()`). The effective date is not known until
 * it is published, so it is not checked here. A draft saves with these; the
 * page lists them so staff see them before they publish.
 */
export async function draftPublishProblems(
  draftId: string,
  content: Prisma.JsonValue,
  charging: AiCharging
): Promise<PriceBookIssue[]> {
  const parsed = priceBookContentSchema.safeParse(content);
  if (!parsed.success) {
    return parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
  }
  const others = await prisma.priceBookVersion.findMany({
    where: { status: 'PUBLISHED', id: { not: draftId } },
    select: { content: true },
  });
  const plans = registeredPlans();
  const otherLookupKeys = new Set([
    ...others.flatMap((row) => {
      const loose = looseContentSchema.safeParse(row.content);
      return loose.success ? loose.data.packs.map((pack) => pack.priceLookupKey) : [];
    }),
    ...plans.flatMap((plan) => (plan.priceLookupKey ? [plan.priceLookupKey] : [])),
  ]);
  return checkPriceBookForPublish(
    parsed.data,
    charging,
    new Set(plans.map((plan) => plan.key)),
    otherLookupKeys
  );
}
