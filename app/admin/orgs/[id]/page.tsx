import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import {
  OrgProvidersForm,
  type OrgProviderOption,
  type OrgProviderPolicyView,
} from '@/components/admin/orgs/org-providers-form';
import {
  OrgEntitlementsForm,
  type OrgEntitlementsView,
} from '@/components/admin/orgs/org-entitlements-form';
import { OrgMetersForm, type OrgMetersView } from '@/components/admin/orgs/org-meters-form';
import { OrgPlanForm, type OrgPlanView } from '@/components/admin/orgs/org-plan-form';
import { OrgPrivacyForm, type OrgPrivacyView } from '@/components/admin/orgs/org-privacy-form';
import {
  OrgPrivacyServicesForm,
  type OrgPrivacyServicesView,
} from '@/components/admin/orgs/org-privacy-services-form';
import { OrgUsageSummary } from '@/components/admin/orgs/org-usage-summary';
import { OrgAiBalance } from '@/components/admin/orgs/org-ai-balance';
import { OrgAiPricing, type OrgPricingTermsView } from '@/components/admin/orgs/org-ai-pricing';
import type { StaffBalanceJson, TopUpJson } from '@/components/admin/billing/prepaid/types';
import {
  StaffSubdomainsTable,
  type StaffSubdomainRow,
} from '@/components/admin/subdomains/staff-subdomains-table';
import { Badge } from '@/components/ui/badge';
import { API } from '@/lib/api/endpoints';
import { loadServerData, requireServerData } from '@/lib/api/server-load';
import { isEntryGroup, type EntryGroup } from '@/lib/billing/balance/entry-groups';
import { aiCharging } from '@/lib/billing/plans';
import { logger } from '@/lib/logging';
import { isMultiTenant } from '@/lib/tenancy/context';
import type { OrgUsageReport } from '@/lib/orchestration/llm/cost-reports';
import { parsePaginationMeta } from '@/lib/validations/common';
import { z } from 'zod';

// English-only strings (#1450): a staff page stays English (§138), and reads
// from the catalogue so an app can reword the tenant.
export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('englishOnly.staff.org');
  return { title: t('metaTitle'), description: t('metaDescription') };
}

interface OrgDetail {
  id: string;
  slug: string;
  name: string;
  status: string;
  members: { id: string }[];
}

/** The loaded value, or `null` when the load failed (`loadServerData` logs it). */
async function loadOrNull<T>(path: string): Promise<T | null> {
  const result = await loadServerData<T>(path);
  return result.ok ? result.data : null;
}

/**
 * The org. A missing org renders the not-found page; any other failure throws
 * to the admin error boundary: a database blip is not "this organisation does
 * not exist".
 */
async function getOrg(id: string): Promise<OrgDetail> {
  const { data } = await requireServerData<OrgDetail>(API.ADMIN.orgById(id), { notFound: true });
  return data;
}

/**
 * This org's usage this month, from the per-org usage endpoint narrowed to
 * it. `'refused'` when the endpoint refuses the caller: at `multi` only the
 * install org may see what an org has spent, so the 403 is an expected answer
 * and is not logged. `null` when it could not be loaded, which is.
 */
async function getOrgUsage(id: string): Promise<OrgUsageReport | 'refused' | null> {
  const result = await loadServerData<OrgUsageReport>(
    `${API.ADMIN.ORCHESTRATION.COSTS_ORGS}?orgId=${encodeURIComponent(id)}`,
    { expected: [403] }
  );
  if (result.ok) return result.data;
  return result.failure.kind === 'failed' && result.failure.status === 403 ? 'refused' : null;
}

/** The most providers the list endpoint returns per page. */
const PROVIDER_PAGE = 100;

/**
 * Every provider, across pages: a provider the form does not list can be
 * neither granted nor revoked, so one page is not enough. `null` if any page
 * fails, so the form is not offered over a partial list.
 */
async function getAllProviders(): Promise<OrgProviderOption[] | null> {
  const all: OrgProviderOption[] = [];
  for (let page = 1; ; page++) {
    const result = await loadServerData<OrgProviderOption[]>(
      `${API.ADMIN.ORCHESTRATION.PROVIDERS}?page=${page}&limit=${PROVIDER_PAGE}`
    );
    if (!result.ok) return null;
    for (const provider of result.data) {
      // Offset pages over a live table: a provider created between two
      // requests shifts a row onto the next page as well.
      if (!all.some((seen) => seen.id === provider.id)) all.push(provider);
    }
    // Without the page count there is no telling whether this is all of it.
    const meta = parsePaginationMeta(result.meta);
    if (!meta) {
      logger.error('org page: provider list has no pagination meta', undefined, { page });
      return null;
    }
    if (page >= meta.totalPages || result.data.length === 0) return all;
  }
}

/**
 * Every one of the org's names in one status, across pages. `null` if any
 * page fails, or says nothing of how many there are.
 */
async function getOrgSubdomainsIn(
  id: string,
  status: 'HELD_FOR_REVIEW' | 'LIVE'
): Promise<StaffSubdomainRow[] | null> {
  const all: StaffSubdomainRow[] = [];
  for (let page = 1; ; page++) {
    const result = await loadServerData<StaffSubdomainRow[]>(
      `${API.ADMIN.SUBDOMAINS}?orgId=${encodeURIComponent(id)}&status=${status}&page=${page}&limit=100`
    );
    if (!result.ok || !Array.isArray(result.data)) return null;
    all.push(...result.data.filter((row) => !all.some((seen) => seen.id === row.id)));
    const meta = parsePaginationMeta(result.meta);
    if (!meta) return null;
    if (page >= meta.totalPages || result.data.length === 0) return all;
  }
}

/**
 * The org's subdomains: live, primary first, as the org's own page lists
 * them, then those awaiting review. `null` if either list fails, so the
 * section never shows part of the org's names as if it were all of them.
 */
async function getOrgSubdomains(id: string): Promise<StaffSubdomainRow[] | null> {
  const [live, held] = await Promise.all([
    getOrgSubdomainsIn(id, 'LIVE'),
    getOrgSubdomainsIn(id, 'HELD_FOR_REVIEW'),
  ]);
  if (!live || !held) return null;
  return [...live.sort((a, b) => Number(b.primary) - Number(a.primary)), ...held];
}

/** A published version, as the price list's list route answers it. */
const versionListSchema = z.object({
  versions: z.array(
    z.object({ id: z.string(), number: z.number().int(), status: z.string() }).passthrough()
  ),
});

/** A version's tiers, read from its content: nothing else of it is used here. */
const versionTiersSchema = z.object({
  content: z.object({
    tiers: z.array(z.object({ key: z.string(), label: z.string(), markupBps: z.number() })),
  }),
});

/** Where the staff CSV link's range starts: before any ledger entry can be dated. */
const LEDGER_EXPORT_FROM = '2000-01-01';

/** The ledger's paging cursor in the URL: an entry id. */
const CURSOR_PATTERN = /^[a-z0-9]{1,64}$/;

interface OrgAiData {
  pricing: OrgPricingTermsView | null;
  versions: { id: string; number: number }[] | null;
  tiers: { key: string; label: string; markupBps: number }[] | null;
  balance: StaffBalanceJson | null;
  topUp: TopUpJson | null;
}

/**
 * The org's AI pricing and balance (§144 t-1219), from their routes. `null`
 * when the app does not charge for AI use: the page is as it was.
 */
async function getOrgAi(
  id: string,
  group: EntryGroup | null,
  cursor: string | null
): Promise<OrgAiData | null> {
  if (!aiCharging()) return null;
  const query = new URLSearchParams();
  if (group) query.set('group', group);
  if (cursor) query.set('cursor', cursor);
  const balanceQuery = query.size > 0 ? `?${query.toString()}` : '';
  const [pricing, versionList, balance, topUp] = await Promise.all([
    loadOrNull<OrgPricingTermsView>(API.ADMIN.orgPricingTerms(id)),
    loadOrNull<unknown>(API.ADMIN.PRICE_BOOK),
    loadOrNull<StaffBalanceJson>(`${API.ADMIN.orgBalance(id)}${balanceQuery}`),
    loadOrNull<TopUpJson>(API.ORGS.billingTopUp(id)),
  ]);
  const listed = versionListSchema.safeParse(versionList);
  const versions = listed.success
    ? listed.data.versions
        .filter((v) => v.status === 'PUBLISHED')
        .map((v) => ({ id: v.id, number: v.number }))
    : null;
  let tiers: OrgAiData['tiers'] = null;
  if (pricing?.current) {
    const detail = versionTiersSchema.safeParse(
      await loadOrNull<unknown>(API.ADMIN.priceBookVersion(pricing.current.versionId))
    );
    tiers = detail.success ? detail.data.content.tiers : null;
  }
  return { pricing, versions, tiers, balance, topUp };
}

/** The page's own URL with the ledger's filter and cursor. */
function ledgerHref(id: string, group: EntryGroup | null, cursor: string | null): string {
  const query = new URLSearchParams();
  if (group) query.set('ledger', group);
  if (cursor) query.set('ledgerBefore', cursor);
  const text = query.toString();
  return `/admin/orgs/${encodeURIComponent(id)}${text ? `?${text}` : ''}#ai-balance`;
}

/**
 * Admin — one organisation (§120 t-745).
 *
 * Server shell: the org (`GET /api/v1/admin/orgs/[id]`), its provider policy
 * (`GET …/providers`), the outside privacy services it allows
 * (`GET …/privacy-services`, §128 t-1248), its LLM privacy settings
 * (`GET …/privacy`, §127 t-1010), the provider list and its usage this month against its cap
 * (`GET /api/v1/admin/orchestration/costs/orgs?orgId=`) and its entitlement
 * switches (`GET …/entitlements`, §135 t-1033) and its meters against their
 * limits (`GET …/meters`, §135 t-1035) and its billing plan (`GET …/plan`,
 * §139 t-1093), in parallel. Seats is always a meter,
 * so the limits section always shows. The switches
 * section shows only when the API reports at least one registered switch, or
 * that the app's registration failed, so vanilla Sunrise shows nothing new; a
 * failed load says so, since the page cannot tell whether there were any. The
 * plan section follows the same rule: it shows when the app registers a plan
 * (saying so when they do not apply at `single`), when the app's plans failed
 * to register, or when the load failed, so vanilla Sunrise shows nothing new.
 * At `multi`, its subdomains (§140 t-1137), from the staff list narrowed to
 * it, with approve and refuse on a name awaiting review and revoke on a live
 * one. The approved providers, the privacy services, the privacy
 * settings, the switches and the limits are editable here; rename, suspend and members
 * stay API-only. A
 * missing org is a 404, and any other failure to load it goes to the error
 * boundary. A policy or provider fetch that fails says so in place of the
 * form, rather than offering a partial set to save over the real one.
 *
 * Once the app charges for AI (§144 t-1219), two more sections below Plan:
 * **AI pricing** (`GET …/pricing-terms`, the price list's versions and the
 * tiers of the version the org is on) and **AI balance** (`GET …/balance`,
 * with the org's automatic top-up). `?ledger=` filters the movements by kind
 * and `?ledgerBefore=` pages them. While the app does not charge, nothing is
 * loaded and the page is as it was.
 */
export default async function OrgPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = (await searchParams) ?? {};
  const rawGroup = query.ledger;
  const group = isEntryGroup(rawGroup) ? rawGroup : null;
  const rawCursor = query.ledgerBefore;
  const cursor = typeof rawCursor === 'string' && CURSOR_PATTERN.test(rawCursor) ? rawCursor : null;
  const multiTenant = isMultiTenant();
  const [
    org,
    policy,
    privacy,
    privacyServices,
    providers,
    usage,
    entitlements,
    meters,
    plan,
    subdomains,
    ai,
  ] = await Promise.all([
    getOrg(id),
    loadOrNull<OrgProviderPolicyView>(API.ADMIN.orgProviders(id)),
    loadOrNull<OrgPrivacyView>(API.ADMIN.orgPrivacy(id)),
    loadOrNull<OrgPrivacyServicesView>(API.ADMIN.orgPrivacyServices(id)),
    getAllProviders(),
    getOrgUsage(id),
    loadOrNull<OrgEntitlementsView>(API.ADMIN.orgEntitlements(id)),
    loadOrNull<OrgMetersView>(API.ADMIN.orgMeters(id)),
    loadOrNull<OrgPlanView>(API.ADMIN.orgPlan(id)),
    multiTenant ? getOrgSubdomains(id) : Promise.resolve(null),
    getOrgAi(id, group, cursor),
  ]);
  const rendered = new Date();
  const renderedAt = rendered.toISOString();
  // The export's range ends exclusive: tomorrow takes in everything to now.
  const tomorrow = new Date(rendered.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  // No app switch registered: nothing to show, as on vanilla Sunrise. A
  // registration that failed is shown, since every org has lost its switches.
  const showSwitches =
    entitlements === null || entitlements.switches.length > 0 || entitlements.registrationFailed;
  // No plan registered: nothing to show, as on vanilla Sunrise. Plans
  // registered at `single` are shown with why they do not apply, and a
  // registration that failed is shown, since no plan can be assigned.
  const showPlan =
    plan === null || plan.enabled || plan.registrationFailed || plan.plans.length > 0;
  // The switches and limits forms hold what they loaded in client state, so
  // after a plan is assigned (which writes both, then refreshes this page)
  // they are remounted on the new values rather than left showing the old.
  // The record's `updatedAt` moves on every assignment that changed anything.
  const planVersion = plan?.subscription?.updatedAt ?? 'no-plan';
  const t = await getTranslations('englishOnly.staff.org');
  const tAi = await getTranslations('englishOnly.staff.orgAi');
  const tServices = await getTranslations('englishOnly.staff.privacyServices');

  return (
    <div className="space-y-6">
      <nav className="text-muted-foreground text-xs">
        <Link href="/admin/orgs" className="hover:underline">
          {t('backToList')}
        </Link>
        {' / '}
        <span>{org.name}</span>
      </nav>

      <header>
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          {org.name}
          <Badge
            variant={org.status === 'ACTIVE' ? 'outline' : 'destructive'}
            className="px-1.5 py-0 text-[10px]"
          >
            {org.status.toLowerCase()}
          </Badge>
        </h1>
        <p className="text-muted-foreground text-sm">
          <span className="font-mono">{org.slug}</span> · {org.members.length} member
          {org.members.length === 1 ? '' : 's'}
        </p>
      </header>

      <section className="space-y-3 rounded-md border p-4">
        <h2 className="text-lg font-medium">AI usage this month</h2>
        {usage === 'refused' ? (
          <p className="text-muted-foreground text-sm">{t('usageRefused')}</p>
        ) : usage && usage.orgs[0] ? (
          <OrgUsageSummary period={usage.period} row={usage.orgs[0]} />
        ) : (
          <p className="text-destructive text-sm">
            This month&apos;s usage could not be loaded. Reload the page to try again.
          </p>
        )}
      </section>

      {showPlan && (
        <section className="space-y-3 rounded-md border p-4">
          <h2 className="text-lg font-medium">Plan</h2>
          {plan ? (
            <OrgPlanForm orgId={org.id} plan={plan} />
          ) : (
            <p className="text-destructive text-sm">
              The plan could not be loaded. Reload the page to try again.
            </p>
          )}
        </section>
      )}

      {ai && (
        <section className="space-y-3 rounded-md border p-4" id="ai-pricing">
          <h2 className="text-lg font-medium">{tAi('pricingHeading')}</h2>
          {ai.pricing ? (
            <OrgAiPricing
              orgId={org.id}
              pricing={ai.pricing}
              versions={ai.versions}
              tiers={ai.tiers}
              now={renderedAt}
            />
          ) : (
            <p className="text-destructive text-sm">{tAi('pricingLoadFailed')}</p>
          )}
        </section>
      )}

      {ai && (
        <section className="space-y-3 rounded-md border p-4" id="ai-balance">
          <h2 className="text-lg font-medium">{tAi('balanceHeading')}</h2>
          {ai.balance ? (
            <OrgAiBalance
              orgId={org.id}
              balance={ai.balance}
              topUp={ai.topUp}
              group={group}
              links={{
                groups: {
                  all: ledgerHref(org.id, null, null),
                  ai_use: ledgerHref(org.id, 'ai_use', null),
                  purchases: ledgerHref(org.id, 'purchases', null),
                  grants_adjustments: ledgerHref(org.id, 'grants_adjustments', null),
                  expiry: ledgerHref(org.id, 'expiry', null),
                  refunds_disputes: ledgerHref(org.id, 'refunds_disputes', null),
                },
                older: ai.balance.nextCursor
                  ? ledgerHref(org.id, group, ai.balance.nextCursor)
                  : null,
                newest: cursor ? ledgerHref(org.id, group, null) : null,
                csv: `${API.ADMIN.BILLING_LEDGER_EXPORT}?${new URLSearchParams({
                  orgId: org.id,
                  // From the start: an entry's date can precede its account's
                  // (the sweep opens it after the call), so the account's
                  // creation would cut the first charges off (review round 1).
                  from: LEDGER_EXPORT_FROM,
                  to: tomorrow,
                }).toString()}`,
              }}
            />
          ) : (
            <p className="text-destructive text-sm">{tAi('balanceLoadFailed')}</p>
          )}
        </section>
      )}

      {showSwitches && (
        <section className="space-y-3 rounded-md border p-4">
          <h2 className="text-lg font-medium">Entitlements</h2>
          {entitlements ? (
            <OrgEntitlementsForm key={planVersion} orgId={org.id} entitlements={entitlements} />
          ) : (
            <p className="text-destructive text-sm">
              The switches could not be loaded. Reload the page to try again.
            </p>
          )}
        </section>
      )}

      <section className="space-y-3 rounded-md border p-4">
        <h2 className="text-lg font-medium">Limits</h2>
        {meters ? (
          <OrgMetersForm key={planVersion} orgId={org.id} meters={meters} />
        ) : (
          <p className="text-destructive text-sm">
            The limits could not be loaded. Reload the page to try again.
          </p>
        )}
      </section>

      {multiTenant && (
        <section className="space-y-3 rounded-md border p-4">
          <h2 className="text-lg font-medium">Subdomains</h2>
          {subdomains ? (
            <StaffSubdomainsTable rows={subdomains} showOrg={false} empty={t('noSubdomains')} />
          ) : (
            <p className="text-destructive text-sm">
              The subdomains could not be loaded. Reload the page to try again.
            </p>
          )}
        </section>
      )}

      <section className="space-y-3 rounded-md border p-4">
        <h2 className="text-lg font-medium">Approved providers</h2>
        {policy && providers ? (
          <OrgProvidersForm orgId={org.id} policy={policy} providers={providers} />
        ) : (
          <p className="text-destructive text-sm">
            The approved providers could not be loaded. Reload the page to try again.
          </p>
        )}
      </section>

      <section className="min-w-0 space-y-3 rounded-md border p-4">
        <h2 className="text-lg font-medium">{tServices('heading')}</h2>
        {privacyServices ? (
          // Remounted on a changed answer: a providers save refreshes the page,
          // and the countries and readability it shows come from that policy.
          <OrgPrivacyServicesForm
            key={JSON.stringify(privacyServices)}
            orgId={org.id}
            view={privacyServices}
          />
        ) : (
          <p className="text-destructive text-sm">{tServices('loadFailed')}</p>
        )}
      </section>

      <section className="space-y-3 rounded-md border p-4">
        <h2 className="text-lg font-medium">LLM privacy</h2>
        {privacy ? (
          <OrgPrivacyForm orgId={org.id} orgName={org.name} privacy={privacy} />
        ) : (
          <p className="text-destructive text-sm">
            The privacy settings could not be loaded. Reload the page to try again.
          </p>
        )}
      </section>
    </div>
  );
}
