/**
 * One org's approved privacy services (§128 t-1247)
 *
 * GET /api/v1/admin/orgs/[id]/privacy-services — every outside privacy
 *     service the app registered (an `external` detector, sensitivity
 *     classifier or media processor), whether the org is approved for it, and whether the
 *     privacy layer would call it for the org now.
 * PUT /api/v1/admin/orgs/[id]/privacy-services — replace the approved list:
 *     `{ approved: string[] }`, naming adapters by id. `[]` revokes every
 *     approval.
 *
 * At `TENANCY_MODE=multi` the privacy runner calls an `external` adapter for
 * an org only when it is on this list and, if the org is held to some
 * countries, its jurisdiction is one of them
 * (`isPrivacyServiceApproved`, `lib/orchestration/llm/org-provider-policy.ts`).
 * Registering a service in the app's code is the approval for the install
 * org and at `single`, as it is for providers, so the install org has no list
 * to replace and a PUT naming it is refused; at `single` the list is stored
 * and not applied, and the response says which.
 *
 * Stored in the org's provider policy slice (`settings.providers.privacyServices`)
 * by `writeOrgPrivacyServices`, which leaves the provider grants and the
 * country restriction as they were. Only ids of registered `external`
 * adapters are accepted: `in_process` and `self_hosted` adapters need no
 * approval, and an id the app does not register is almost always a typo.
 * Adding a service is a code change, never a setting.
 *
 * Platform-only, like the provider grants beside it: which companies an org's
 * text reaches is the vendor's decision. Every replacement is in the admin
 * audit log with its before and after.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { errorResponse, successResponse } from '@/lib/api/responses';
import { validateQueryParams, validateRequestBody } from '@/lib/api/validation';
import { getRouteLogger } from '@/lib/api/context';
import { getClientIP } from '@/lib/security/ip';
import { isRecord } from '@/lib/utils';
import { logAdminAction } from '@/lib/orchestration/audit/admin-audit-logger';
import {
  forgetOrgProviderPolicy,
  permitsPrivacyService,
} from '@/lib/orchestration/llm/org-provider-policy';
import { getPrivacyAdapters } from '@/lib/privacy/adapters/registry';
import { isMultiTenant } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { OrgLifecycleError } from '@/lib/tenancy/lifecycle';
import {
  isSettingsWriteConflict,
  ORG_PROVIDERS_KEY,
  readOrgProviderPolicy,
  writeOrgPrivacyServices,
} from '@/lib/tenancy/org-settings';
import {
  orgIdParamSchema,
  orgPrivacyServicesInputSchema,
  orgProviderPolicySchema,
  type OrgProviderPolicy,
} from '@/lib/validations/tenancy';

const PLATFORM_ONLY = {
  // Ownership: no ownership decision — a vendor surface, platform admin only. See RouteOwnership in lib/auth/guards.ts.
  ownership: {
    decidedBy: 'nothing',
    because:
      'The vendor deciding which outside privacy services one org’s text may reach: the approval is the org’s, not any user’s, and the guard already limits this to platform admins.',
  },
} as const;

/** One registered outside service, as the API reports it. */
interface ExternalService {
  id: string;
  kind: 'detector' | 'classifier' | 'processor';
  jurisdiction: string | null;
}

/** Every `external` adapter the app registered, detectors first, in registry order. */
function externalServices(): ExternalService[] {
  const { detectors, classifiers, mediaProcessors } = getPrivacyAdapters();
  return [
    ...detectors
      .filter((d) => d.egress === 'external')
      .map((d) => ({ id: d.id, kind: 'detector' as const, jurisdiction: d.jurisdiction ?? null })),
    ...classifiers
      .filter((c) => c.egress === 'external')
      .map((c) => ({
        id: c.id,
        kind: 'classifier' as const,
        jurisdiction: c.jurisdiction ?? null,
      })),
    // An app's media processor that sends files to another company (§129).
    ...mediaProcessors
      .filter((p) => p.egress === 'external')
      .map((p) => ({
        id: p.id,
        kind: 'processor' as const,
        jurisdiction: p.jurisdiction ?? null,
      })),
  ];
}

/** Whether the stored provider slice is present and cannot be read (so approves nothing). */
function sliceUnreadable(settings: unknown): boolean {
  if (!isRecord(settings)) return false;
  const slice = settings[ORG_PROVIDERS_KEY];
  return slice !== undefined && slice !== null && !orgProviderPolicySchema.safeParse(slice).success;
}

/** The approval as the API reports it, with what it means on this install. */
function describe(orgId: string, policy: OrgProviderPolicy, unreadable: boolean) {
  const unrestricted = orgId === INSTALL_ORG_ID;
  const enforced = isMultiTenant();
  const approved = policy.privacyServices ?? [];
  return {
    orgId,
    // The install org is open by rule; its stored list, if any, is not read.
    unrestricted,
    // Whether the privacy layer applies the list here at all.
    enforced,
    // The stored provider slice cannot be read: nothing is approved until the
    // providers are saved again, and a PUT here is refused until then.
    unreadable,
    approved,
    jurisdictions: policy.jurisdictions ?? null,
    // The app's privacy init threw and was rolled back: its services are not
    // registered (and every privacy-checked call is refused) until it is fixed.
    appInitFailed: getPrivacyAdapters().appInitFailure !== null,
    services: externalServices().map((service) => ({
      ...service,
      approved: approved.includes(service.id),
      // Whether the runner would call it for this org now: always where the
      // list is not applied; else approved and inside the org's countries.
      permitted:
        !enforced ||
        unrestricted ||
        permitsPrivacyService(policy, {
          id: service.id,
          jurisdiction: service.jurisdiction ?? undefined,
        }),
    })),
  };
}

export const GET = withAdminAuth<{ id: string }>(async (_request, _session, { params }) => {
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);

  const org = await prisma.org.findUnique({ where: { id }, select: { settings: true } });
  if (!org) throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');

  return successResponse(
    describe(id, readOrgProviderPolicy(org.settings, { orgId: id }), sliceUnreadable(org.settings))
  );
}, PLATFORM_ONLY);

export const PUT = withAdminAuth<{ id: string }>(async (request, session, { params }) => {
  const log = await getRouteLogger(request);
  const { id } = validateQueryParams(new URLSearchParams(await params), orgIdParamSchema);
  const body = await validateRequestBody(request, orgPrivacyServicesInputSchema);

  if (id === INSTALL_ORG_ID) {
    throw new OrgLifecycleError(
      'INSTALL_ORG_IMMUTABLE',
      'The install org may use every privacy service the app adds; it has no approved list to replace'
    );
  }

  // The org first, so a missing org is a 404 whatever the body names.
  const org = await prisma.org.findUnique({ where: { id }, select: { id: true } });
  if (!org) throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');

  // Revoking every approval stays possible (it needs no registered service,
  // and is what a rollback asks for); approving one waits for a working init.
  if (getPrivacyAdapters().appInitFailure !== null && body.approved.length > 0) {
    return errorResponse(
      "The app's privacy adapters failed to set up, so none of its services can be approved until that is fixed",
      { code: 'PRIVACY_INIT_FAILED', status: 409 }
    );
  }

  const known = new Set(externalServices().map((s) => s.id));
  const unknownServices = body.approved.filter((serviceId) => !known.has(serviceId));
  if (unknownServices.length > 0) {
    const message = `No outside privacy service has the id ${unknownServices.join(', ')}`;
    return errorResponse(message, {
      code: 'VALIDATION_ERROR',
      status: 400,
      details: { errors: [{ path: 'approved', message }], unknownServices },
    });
  }

  let written: Awaited<ReturnType<typeof writeOrgPrivacyServices>>;
  try {
    written = await writeOrgPrivacyServices(id, body.approved);
  } catch (error) {
    if (!isSettingsWriteConflict(error)) throw error;
    return errorResponse(
      "Another change to this org's settings was saved at the same time; retry",
      { code: 'CONFLICT', status: 409 }
    );
  }
  if (!written.ok) {
    if (written.reason === 'org_not_found') {
      throw new OrgLifecycleError('ORG_NOT_FOUND', 'Organisation not found');
    }
    return errorResponse(
      "This org's provider policy cannot be read, so nothing is approved; save its providers first",
      { code: 'POLICY_UNREADABLE', status: 409 }
    );
  }
  // This process at once; other processes within the policy cache's TTL.
  forgetOrgProviderPolicy(id);

  logAdminAction({
    userId: session.user.id,
    action: 'org.privacy_services.replace',
    entityType: 'org',
    entityId: id,
    // The org changed, which a platform admin may do from outside it.
    actingOrgId: id,
    changes: { privacyServices: { from: written.previous, to: written.stored } },
    clientIp: getClientIP(request),
  });

  log.info('Org privacy services replaced by admin', {
    orgId: id,
    approved: written.stored,
    changed: written.changed,
    enforced: isMultiTenant(),
    actorUserId: session.user.id,
  });

  const after = await prisma.org.findUnique({ where: { id }, select: { settings: true } });
  return successResponse(
    describe(
      id,
      readOrgProviderPolicy(after?.settings ?? null, { orgId: id }),
      sliceUnreadable(after?.settings ?? null)
    )
  );
}, PLATFORM_ONLY);
