/**
 * The privacy adapters this install runs (§128 t-1248)
 *
 * GET /api/v1/admin/orchestration/privacy/adapters — every registered
 *     detector, sensitivity classifier and media processor (§129), Sunrise's
 *     and the app's: where
 *     each sends the text it reads, its country, whether it is required and
 *     its timeout, what it replaces, and its health; each core adapter the
 *     app replaced; the app-init or core failure, if there is one; and, for
 *     an outside service at `TENANCY_MODE=multi`, how many organisations the
 *     privacy layer would call it for.
 *
 * Read-only on purpose. Adding a service is a code change in the app's
 * `lib/app/privacy-adapters.ts`, never a setting, and an org's approvals are
 * written through `PUT /api/v1/admin/orgs/[id]/privacy-services`.
 *
 * **Health** is asked of every adapter that has a `health()`, side by side,
 * each under {@link HEALTH_TIMEOUT_MS}. One that throws, hangs past it or
 * answers something that is not `{ ok: boolean }` reads as not responding,
 * and never fails the request. A detail is passed on as plain text (trimmed
 * and cut to {@link HEALTH_DETAIL_MAX}); the page renders it as text, never
 * as markup. A health check's thrown error is logged, not returned: an app's
 * error may name an address or a key's variable that the page has no need to
 * show. The app-init and core-install failures are the exception, returned
 * as the registry recorded them: they say which registration threw, which is
 * what staff need to fix it, and every LLM call is refused until they do.
 *
 * **The approval count** reads every org's settings in one query and counts
 * in code, with the same rule the privacy runner applies
 * (`permitsPrivacyService`): approved, and inside the org's countries if it
 * is held to some. A suspended org counts: its approval stands, and applies
 * again when it is reactivated. The install org is open by rule, so it is counted in
 * neither number. At `single` no org's list is applied, so there is no count.
 *
 * Platform staff only: which companies an install's text reaches, and how
 * many orgs allow each, is the vendor's view.
 */

import { withAdminAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { getRouteLogger } from '@/lib/api/context';
import { describeThrown } from '@/lib/fork-init';
import { permitsPrivacyService } from '@/lib/orchestration/llm/org-provider-policy';
import { refusalRemedy } from '@/lib/orchestration/llm/privacy-stage';
import { HTTP_DETECTOR_HEALTH_TIMEOUT_MS } from '@/lib/privacy/adapters/http-detector';
import { getPrivacyAdapters } from '@/lib/privacy/adapters/registry';
import type { AdapterEgress, AdapterHealth } from '@/lib/privacy/adapters/types';
import { isMultiTenant } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { readOrgProviderPolicy } from '@/lib/tenancy/org-settings';
import { isRecord } from '@/lib/utils';

/**
 * How long one adapter's health check may take before it reads as not
 * responding: a second longer than the HTTP detector's own check
 * (`HTTP_DETECTOR_HEALTH_TIMEOUT_MS`), so that detector gives up first and
 * reports its own reason; an app's check that ignores time is cut off here.
 */
const HEALTH_TIMEOUT_MS = HTTP_DETECTOR_HEALTH_TIMEOUT_MS + 1_000;

/** The longest health detail passed on; anything longer is cut. */
const HEALTH_DETAIL_MAX = 300;

type Health =
  | { status: 'no_check' }
  | { status: 'responding' }
  | {
      status: 'not_responding';
      /** `reported`: the adapter said so. The rest are this route's reading of it. */
      reason: 'reported' | 'threw' | 'timeout' | 'unreadable';
      detail: string | null;
    };

interface AdapterRow {
  id: string;
  kind: 'detector' | 'classifier' | 'processor';
  source: 'sunrise' | 'app';
  egress: AdapterEgress;
  jurisdiction: string | null;
  /**
   * A classifier has no flag: what its failure does is the confidential
   * policy's. Nor has a media processor: a file it fails on goes to the next,
   * and one nothing reads is decided by the mode.
   */
  required: boolean | null;
  /** The media types a processor reads; `null` for the other kinds. */
  mediaTypes: string[] | null;
  timeoutMs: number;
  /** The core adapter this one runs in place of. */
  replaces: string | null;
  health: Health;
  /** For an outside service at `multi`; `null` otherwise. */
  approvals: { approved: number; of: number } | null;
}

/** A core adapter the app replaced: it does not run. */
interface ReplacedRow {
  id: string;
  kind: 'detector' | 'classifier';
  replacedBy: string;
}

/** Plain text, one line, bounded. `null` for anything that is not a non-empty string. */
function cleanDetail(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // Control characters (newlines included) become spaces: a detail is one line.
  // eslint-disable-next-line no-control-regex -- stripping them is the point
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (text === '') return null;
  return text.length > HEALTH_DETAIL_MAX ? `${text.slice(0, HEALTH_DETAIL_MAX - 1)}…` : text;
}

/** The adapter's answer, or why there is none. Never throws, never waits past the timeout. */
async function checkHealth(
  id: string,
  health: (() => Promise<AdapterHealth>) | undefined,
  warn: (message: string, meta: Record<string, unknown>) => void
): Promise<Health> {
  if (!health) return { status: 'no_check' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), HEALTH_TIMEOUT_MS);
  });
  try {
    // Called inside the try: a check that throws before returning a promise
    // is the same as one that rejects.
    const answer: unknown = await Promise.race([Promise.resolve().then(() => health()), timedOut]);
    if (answer === 'timeout') {
      return { status: 'not_responding', reason: 'timeout', detail: null };
    }
    if (!isRecord(answer) || typeof answer.ok !== 'boolean') {
      return { status: 'not_responding', reason: 'unreadable', detail: null };
    }
    if (answer.ok) return { status: 'responding' };
    return { status: 'not_responding', reason: 'reported', detail: cleanDetail(answer.detail) };
  } catch (err) {
    warn('privacy-adapters: a health check threw', { adapterId: id, error: describeThrown(err) });
    return { status: 'not_responding', reason: 'threw', detail: null };
  } finally {
    clearTimeout(timer);
  }
}

const PLATFORM_ONLY = {
  // Ownership: no ownership decision — a vendor surface, platform admin only. See RouteOwnership in lib/auth/guards.ts.
  ownership: {
    decidedBy: 'nothing',
    because:
      'The vendor’s view of which privacy adapters the install runs and how many orgs approved each: it returns counts, never one org’s or user’s rows, and the guard already limits it to platform admins.',
  },
} as const;

export const GET = withAdminAuth(async (request) => {
  const log = await getRouteLogger(request);
  const adapters = getPrivacyAdapters();
  const multi = isMultiTenant();

  const registered = [
    ...adapters.detectors.map((d) => ({
      id: d.id,
      kind: 'detector' as const,
      core: d.core,
      egress: d.egress,
      jurisdiction: d.jurisdiction ?? null,
      required: d.required,
      timeoutMs: d.timeoutMs,
      replaces: d.replacesCore ?? null,
      mediaTypes: null,
      // Bound to its adapter, so a check that reads `this` still works.
      health: d.detector.health?.bind(d.detector),
    })),
    ...adapters.classifiers.map((c) => ({
      id: c.id,
      kind: 'classifier' as const,
      core: c.core,
      egress: c.egress,
      jurisdiction: c.jurisdiction ?? null,
      required: null,
      timeoutMs: c.timeoutMs,
      replaces: c.replacesCore ?? null,
      mediaTypes: null,
      health: c.classifier.health?.bind(c.classifier),
    })),
    ...adapters.mediaProcessors.map((p) => ({
      id: p.id,
      kind: 'processor' as const,
      core: p.core,
      egress: p.egress,
      jurisdiction: p.jurisdiction ?? null,
      required: null,
      timeoutMs: p.timeoutMs,
      replaces: null,
      mediaTypes: [...p.mediaTypes],
      health: p.processor.health?.bind(p.processor),
    })),
  ];
  const outside = registered.filter((a) => a.egress === 'external');

  // Asked first, so the checks run while the orgs are read.
  const checking = Promise.all(
    registered.map((a) => checkHealth(a.id, a.health, (m, meta) => log.warn(m, meta)))
  );

  // One query for every org, only when there is something to count.
  let approvals: Map<string, number> | null = null;
  let orgCount = 0;
  if (multi && outside.length > 0) {
    const orgs = await prisma.org.findMany({
      where: { id: { not: INSTALL_ORG_ID } },
      select: { id: true, settings: true },
    });
    orgCount = orgs.length;
    approvals = new Map(outside.map((a) => [a.id, 0]));
    for (const org of orgs) {
      const policy = readOrgProviderPolicy(org.settings, { orgId: org.id });
      for (const a of outside) {
        if (
          permitsPrivacyService(policy, { id: a.id, jurisdiction: a.jurisdiction ?? undefined })
        ) {
          approvals.set(a.id, (approvals.get(a.id) ?? 0) + 1);
        }
      }
    }
  }

  const healths = await checking;

  const rows: AdapterRow[] = registered.map((a, i) => ({
    id: a.id,
    kind: a.kind,
    source: a.core ? 'sunrise' : 'app',
    egress: a.egress,
    jurisdiction: a.jurisdiction,
    required: a.required,
    timeoutMs: a.timeoutMs,
    replaces: a.replaces,
    mediaTypes: a.mediaTypes,
    health: healths[i],
    approvals:
      approvals && a.egress === 'external'
        ? { approved: approvals.get(a.id) ?? 0, of: orgCount }
        : null,
  }));

  const replacedBy = (replaced: string, kind: AdapterRow['kind']) =>
    registered.find((a) => a.kind === kind && a.replaces === replaced)?.id ?? null;
  const replaced: ReplacedRow[] = [
    ...adapters.replacedCoreDetectors.map((id) => ({ id, kind: 'detector' as const })),
    ...adapters.replacedCoreClassifiers.map((id) => ({ id, kind: 'classifier' as const })),
  ].flatMap((r) => {
    const by = replacedBy(r.id, r.kind);
    return by === null ? [] : [{ ...r, replacedBy: by }];
  });

  return successResponse({
    tenancy: multi ? 'multi' : 'single',
    // While either is set the stage refuses every call, and what the registry
    // holds is not what the app meant to run, so the page shows these instead.
    appInitFailure:
      adapters.appInitFailure === null
        ? null
        : { message: adapters.appInitFailure, remedy: refusalRemedy('app_init_failed') },
    coreFailure:
      adapters.coreFailure === null
        ? null
        : { message: adapters.coreFailure, remedy: refusalRemedy('core_install_failed') },
    adapters: rows,
    replaced,
    checkedAt: new Date().toISOString(),
  });
}, PLATFORM_ONLY);
