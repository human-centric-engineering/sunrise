/**
 * Automatic top-up of an org's prepaid balance (§144 t-1218)
 *
 * GET /api/v1/orgs/[id]/billing/top-up — the settings, where top-up stands
 *     (`state`), this UTC month's top-ups against the maximum, the consent
 *     in force with its exact text, and the packs on sale. With all three of
 *     `thresholdMicros`, `packKey` and `monthlyMaximumMinor` in the query,
 *     also `terms`: the text to agree to for those settings, in the
 *     viewer's language, with its `digest`; with none, the terms for the
 *     settings in force (when on). When top-up cannot be set here,
 *     `available` is false and `unavailable` says why.
 *
 * PUT — `{ thresholdMicros, packKey, monthlyMaximumMinor, termsDigest }`:
 *     turn top-up on, or change its settings, agreeing to the terms whose
 *     digest is given. Writes a consent with the exact text and its locale,
 *     and ends the earlier one. Answers the view, with `cardNeeded: true`
 *     when no card is saved for top-ups yet: top-up then waits, paused,
 *     until a pack is bought through `POST …/billing/packs/checkout`, which
 *     saves the card while top-up is on.
 *
 * DELETE — turn top-up off: the consent ends at once. A charge already sent
 *     is not recalled.
 *
 * Every answer also carries `mayChange` (t-1219): whether this viewer may
 * set top-up (`assertMayChangeBilling()`'s answer), so the page shows its
 * controls without testing a role; and `agreedBy`, the name of whoever
 * agreed to the consent in force (null when none, or their account is gone).
 *
 * Amounts are decimal strings (micros for the threshold, minor units of the
 * org's currency for money). `GET` is anyone the policy admits to the org's
 * billing (its OWNER and ADMIN, and a platform admin), so a viewer who may
 * not change it still sees the settings, read-only (t-1219). `PUT` and
 * `DELETE` are only whoever may buy for the org (its OWNER, unless the app
 * says otherwise with `setWhoMayBuy()`), acting in it, in a browser session, and
 * never in a support session or the install org (`lib/billing/org-access.ts`),
 * as the pack checkout. Refused with 409 and a
 * sentence: billing off (`billing_off`), no way to charge for AI chosen
 * (`ai_charging_off`), AI billed after the period (`not_prepaid`), a provider
 * that cannot charge without the customer (`provider_cannot`), no price list
 * or no price in the org's currency (`not_purchasable`), and terms that
 * changed since they were shown (`terms_changed`). A bad setting is 400 on
 * its field. Turning off is never refused for the provider. Each change is
 * audited (`org.billing.top_up_settings`).
 */

import { getLocale } from 'next-intl/server';
import { z } from 'zod';

import { isApiKeySession } from '@/lib/auth/api-keys';
import { withAuth } from '@/lib/auth/guards';
import { isSupportEntry } from '@/lib/auth/support-principal';
import { getRouteLogger } from '@/lib/api/context';
import { successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import {
  setTopUp,
  topUpTerms,
  topUpView,
  turnOffTopUp,
  TopUpError,
  type TopUpSettingsInput,
} from '@/lib/billing/balance/top-up';
import { consentAgreedBy, viewerMayChangeBilling } from '@/lib/billing/balance/viewer';
import { toWire } from '@/lib/billing/balance/wire';
import { assertMayChangeBilling, billingGuard } from '@/lib/billing/org-access';
import { topUpErrorResponse } from '@/lib/billing/route-errors';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import { getClientIP } from '@/lib/security/ip';
import { getTenantContext } from '@/lib/tenancy/context';
import { ENTITLEMENT_KEY_PATTERN, orgIdParamSchema } from '@/lib/validations/tenancy';

const RESOURCE = billingGuard<{ id: string }>(
  'The policy admitted the caller to the billing of the org the URL names; GET reads that org’s automatic top-up for anyone admitted, read-only, and PUT and DELETE narrow to whoever may buy for it acting in it before setting it.'
);

/** A non-negative whole number as a decimal string: a `bigint` on the wire. */
const decimalString = (what: string) =>
  z
    .string()
    .regex(/^\d{1,19}$/, `${what} is a whole number written as a decimal string`)
    .transform((value) => BigInt(value));

const packKey = z
  .string()
  .regex(
    ENTITLEMENT_KEY_PATTERN,
    'A pack key is lower-case letters, digits and underscores, starting with a letter'
  );

const settingsShape = {
  thresholdMicros: decimalString('The threshold'),
  packKey,
  monthlyMaximumMinor: decimalString('The monthly maximum'),
};

/** The query: all three settings, or none. */
const termsQuerySchema = z
  .object({
    thresholdMicros: settingsShape.thresholdMicros.optional(),
    packKey: packKey.optional(),
    monthlyMaximumMinor: settingsShape.monthlyMaximumMinor.optional(),
  })
  .refine(
    (q) =>
      [q.thresholdMicros, q.packKey, q.monthlyMaximumMinor].every((v) => v === undefined) ||
      [q.thresholdMicros, q.packKey, q.monthlyMaximumMinor].every((v) => v !== undefined),
    { message: 'Give all three settings, or none' }
  );

/** The body: the three settings, and the digest of the terms agreed to. */
const setTopUpSchema = z
  .object({
    ...settingsShape,
    termsDigest: z.string().regex(/^[0-9a-f]{64}$/, 'The terms digest is 64 hex characters'),
  })
  .strict();

function querySettings(query: z.infer<typeof termsQuerySchema>): TopUpSettingsInput | null {
  if (
    query.thresholdMicros === undefined ||
    query.packKey === undefined ||
    query.monthlyMaximumMinor === undefined
  ) {
    return null;
  }
  return {
    thresholdMicros: query.thresholdMicros,
    packKey: query.packKey,
    monthlyMaximumMinor: query.monthlyMaximumMinor,
  };
}

/** The view, and the terms for `settings` (or the settings in force), on the wire. */
async function viewWithTerms(orgId: string, settings: TopUpSettingsInput | null) {
  const base = await topUpView(orgId);
  const view = { ...base, agreedBy: await consentAgreedBy(base.consent?.userId ?? null) };
  const shown =
    settings ??
    (view.settings.enabled &&
    view.settings.thresholdMicros !== null &&
    view.settings.packKey !== null &&
    view.settings.monthlyMaximumMinor !== null
      ? {
          thresholdMicros: view.settings.thresholdMicros,
          packKey: view.settings.packKey,
          monthlyMaximumMinor: view.settings.monthlyMaximumMinor,
        }
      : null);
  if (!shown) return { ...view, terms: null, termsUnavailable: null };
  // Asked-for settings where top-up cannot be set say why, beside the terms
  // they cannot have (review round 3).
  if (!view.available) return { ...view, terms: null, termsUnavailable: view.unavailable };
  try {
    // The price list version stays on the server: the org is shown the terms,
    // never which internal version priced them (t-1219).
    const { priceBookVersionId: _version, ...terms } = await topUpTerms(
      orgId,
      shown,
      await getLocale()
    );
    return { ...view, terms, termsUnavailable: null };
  } catch (error) {
    // Settings in force that the current price list no longer fits (a pack
    // withdrawn, a price above the maximum) still show the view, so the
    // viewer can see them, and whoever may buy change them (review round 1). Asked-for settings
    // are refused as usual.
    if (settings !== null || !(error instanceof TopUpError)) throw error;
    return {
      ...view,
      terms: null,
      termsUnavailable: { reason: error.code.toLowerCase(), message: error.message },
    };
  }
}

export const GET = withAuth<{ id: string }>(async (request, session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  // Read-only for whoever may not change it (t-1219): the page asks, not a role.
  const mayChange = viewerMayChangeBilling(session, id);
  const query = validateQueryParams(new URL(request.url).searchParams, termsQuerySchema);
  try {
    const view = toWire(await viewWithTerms(id, querySettings(query)));
    // Who agreed is a person's name and account: an API key or a support
    // session reads the settings and the terms, not them (review round 2).
    const hidePerson = isApiKeySession(session) || isSupportEntry(getTenantContext());
    return successResponse({
      ...view,
      ...(hidePerson
        ? {
            agreedBy: null,
            consent: view.consent ? { ...view.consent, userId: null } : null,
          }
        : {}),
      mayChange,
    });
  } catch (error) {
    if (error instanceof TopUpError) return topUpErrorResponse(error);
    throw error;
  }
}, RESOURCE);

export const PUT = withAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  assertMayChangeBilling(session, id);
  const body = await validateRequestBody(request, setTopUpSchema);
  const settings: TopUpSettingsInput = {
    thresholdMicros: body.thresholdMicros,
    packKey: body.packKey,
    monthlyMaximumMinor: body.monthlyMaximumMinor,
  };
  try {
    const set = await setTopUp({
      orgId: id,
      userId: session.user.id,
      settings,
      locale: await getLocale(),
      agreedDigest: body.termsDigest,
    });
    logAdminAction({
      userId: session.user.id,
      action: 'org.billing.top_up_settings',
      entityType: 'org',
      entityId: id,
      actingOrgId: id,
      metadata: {
        enabled: true,
        consentId: set.consentId,
        endedConsentId: set.endedConsentId,
        thresholdMicros: settings.thresholdMicros.toString(),
        packKey: settings.packKey,
        monthlyMaximumMinor: settings.monthlyMaximumMinor.toString(),
        cardNeeded: set.cardNeeded,
      },
      clientIp: getClientIP(request),
    });
    log.info('Automatic top-up set', {
      orgId: id,
      consentId: set.consentId,
      cardNeeded: set.cardNeeded,
      userId: session.user.id,
    });
    return successResponse({
      ...toWire({ ...(await viewWithTerms(id, null)), cardNeeded: set.cardNeeded }),
      mayChange: true,
    });
  } catch (error) {
    if (error instanceof TopUpError) return topUpErrorResponse(error);
    throw error;
  }
}, RESOURCE);

export const DELETE = withAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  assertMayChangeBilling(session, id);
  try {
    const off = await turnOffTopUp(id);
    logAdminAction({
      userId: session.user.id,
      action: 'org.billing.top_up_settings',
      entityType: 'org',
      entityId: id,
      actingOrgId: id,
      metadata: { enabled: false, endedConsentId: off.endedConsentId, wasOn: off.wasOn },
      clientIp: getClientIP(request),
    });
    log.info('Automatic top-up turned off', { orgId: id, userId: session.user.id });
    return successResponse({ ...toWire(await viewWithTerms(id, null)), mayChange: true });
  } catch (error) {
    if (error instanceof TopUpError) return topUpErrorResponse(error);
    throw error;
  }
}, RESOURCE);
