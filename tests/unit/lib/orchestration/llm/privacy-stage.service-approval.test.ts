/**
 * Tests: what the privacy stage does with an `external` privacy service the
 * call's org has not approved (§128 t-1247).
 *
 * The runner then reports it as a `not_approved` failure and never calls it.
 * The stage has no rule of its own for that: it must treat the failure exactly
 * as it treats a detector that threw. So every case here is written both ways,
 * with an unapproved service and with a detector that throws, and compared.
 *
 * Real: the stage, the registry, the runner, core's detectors, the org
 * provider policy. Stubbed: the fork seam, the orchestration settings read,
 * the logger, the env (TENANCY_MODE=multi) and the database.
 *
 * @see lib/orchestration/llm/privacy-stage.ts
 * @see lib/privacy/adapters/run.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));
const settings = vi.hoisted(() => ({
  read: vi.fn<() => Promise<Record<string, unknown>>>(),
}));
const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
const db = vi.hoisted(() => ({
  orgFindUnique:
    vi.fn<(args: { where: { id: string } }) => Promise<{ settings: unknown } | null>>(),
}));

vi.mock('@/lib/env', () => ({ env: mockEnv }));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: { findUnique: vi.fn(async () => null) },
    org: { findUnique: db.orgFindUnique },
  },
}));
vi.mock('@/lib/app/privacy-adapters', () => ({
  initAppPrivacyAdapters: () => seam.init(),
}));
vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: () => settings.read(),
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { forgetOrgProviderPolicy } from '@/lib/orchestration/llm/org-provider-policy';
import { applyPrivacyStage, PrivacyRefusedError } from '@/lib/orchestration/llm/privacy-stage';
import type { LlmMessage } from '@/lib/orchestration/llm/types';
import {
  createPrivacyScope,
  privacySummary,
  runInPrivacyScope,
  type PrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import {
  __resetPrivacyAdaptersForTests,
  registerPrivacyDetector,
  registerPrivacyObserver,
  registerPrivacyPolicyResolver,
  registerSensitivityClassifier,
} from '@/lib/privacy/adapters/registry';
import type { DetectedSpan, PrivacyEvent } from '@/lib/privacy/adapters/types';

const EMAIL = 'priya.sharma@example.com';
const SERVICE_ID = 'app.cloud';
const APPROVED_ORG = 'org-approved';
const PLAIN_ORG = 'org-plain';

/** Org settings: a provider slice that approves the service, or approves nothing. */
const SETTINGS_BY_ORG: Record<string, unknown> = {
  [APPROVED_ORG]: { providers: { approved: [], privacyServices: [SERVICE_ID] } },
  [PLAIN_ORG]: { providers: { approved: [] } },
};

function messages(): LlmMessage[] {
  return [
    { role: 'system', content: 'You are a helpful support agent.' },
    { role: 'user', content: `Hi, my email is ${EMAIL}.` },
  ];
}

function mode(privacyMode: string) {
  settings.read.mockResolvedValue({
    privacyMode,
    privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
    privacyProtectLocalProviders: false,
    privacyEmbeddingsPolicy: 'allow',
  });
}

function chatCall() {
  return {
    providerSlug: 'openai',
    isLocal: false,
    coverage: 'full' as const,
    args: [messages(), { model: 'm' }],
  };
}

async function inScope<T>(
  orgId: string,
  fn: () => Promise<T>
): Promise<{ result: T; scope: PrivacyScope }> {
  const scope = createPrivacyScope({ scopeId: 'conversation:c1', agentId: 'agent-1', orgId });
  const result = await runInPrivacyScope(scope, fn);
  return { result, scope };
}

async function refusal(promise: Promise<unknown>): Promise<PrivacyRefusedError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  if (!(err instanceof PrivacyRefusedError))
    throw new Error(`expected a refusal, got ${String(err)}`);
  return err;
}

/** An external, EU service detector whose `detect` is the returned spy. */
function externalService(required: boolean, alsoRegister: () => void = () => undefined) {
  const detect = vi.fn<() => Promise<DetectedSpan[]>>(() => Promise.resolve([]));
  seam.init.mockImplementation(() => {
    registerPrivacyDetector(
      { id: SERVICE_ID, egress: 'external', jurisdiction: 'EU', entityTypes: ['PERSON'], detect },
      { required }
    );
    alsoRegister();
  });
  return detect;
}

/** An in-process detector that always throws, with the same id and flag. */
function throwingDetector(required: boolean, alsoRegister: () => void = () => undefined) {
  seam.init.mockImplementation(() => {
    registerPrivacyDetector(
      {
        id: SERVICE_ID,
        egress: 'in_process',
        entityTypes: ['PERSON'],
        detect: () => Promise.reject(new Error('down')),
      },
      { required }
    );
    alsoRegister();
  });
}

function blockOnDetectorFailure() {
  registerPrivacyPolicyResolver({
    id: 'app.strict',
    resolve: () => ({ onDetectorFailure: 'block' }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetPrivacyAdaptersForTests();
  forgetOrgProviderPolicy();
  seam.init.mockImplementation(() => undefined);
  mockEnv.TENANCY_MODE = 'multi';
  mode('detect');
  db.orgFindUnique.mockImplementation(({ where }) =>
    Promise.resolve(where.id in SETTINGS_BY_ORG ? { settings: SETTINGS_BY_ORG[where.id] } : null)
  );
});

describe('a REQUIRED external detector the org has not approved', () => {
  it('refuses with detector_failed under onDetectorFailure block, as a required detector that throws does', async () => {
    // Control: the approved org is sent through, and the service is called.
    const detect = externalService(true, blockOnDetectorFailure);
    await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));
    expect(detect).toHaveBeenCalledTimes(1);
    detect.mockClear();

    const unapproved = await inScope(PLAIN_ORG, async () => refusal(applyPrivacyStage(chatCall())));

    expect(detect).not.toHaveBeenCalled();
    expect(unapproved.result.reason).toBe('detector_failed');
    expect(privacySummary(unapproved.scope)?.refused).toEqual(['detector_failed']);

    // The same, for a required detector that throws.
    __resetPrivacyAdaptersForTests();
    throwingDetector(true, blockOnDetectorFailure);
    const thrown = await inScope(PLAIN_ORG, async () => refusal(applyPrivacyStage(chatCall())));
    expect(thrown.result.reason).toBe(unapproved.result.reason);
    expect(privacySummary(thrown.scope)?.refused).toEqual(
      privacySummary(unapproved.scope)?.refused
    );
  });

  it('refuses a chat call under a masking mode, as a required detector that throws does', async () => {
    mode('pseudonymise');
    const detect = externalService(true);
    // Control: approved, the call is masked and sent.
    const { result: sent } = await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));
    expect(detect).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sent.args)).not.toContain(EMAIL);
    detect.mockClear();

    const unapproved = await inScope(PLAIN_ORG, async () => refusal(applyPrivacyStage(chatCall())));
    expect(detect).not.toHaveBeenCalled();

    __resetPrivacyAdaptersForTests();
    throwingDetector(true);
    const thrown = await inScope(PLAIN_ORG, async () => refusal(applyPrivacyStage(chatCall())));

    expect(unapproved.result.reason).toBe('detector_failed');
    expect(thrown.result.reason).toBe('detector_failed');
  });

  it('goes ahead, degraded, in mode detect under fallback, as a required detector that throws does', async () => {
    const detect = externalService(true);
    // Control: approved, the call is not degraded (the summary carries no flag).
    const approved = await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));
    expect(detect).toHaveBeenCalledTimes(1);
    expect(privacySummary(approved.scope)?.degraded).toBeFalsy();
    detect.mockClear();

    const unapproved = await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));

    expect(detect).not.toHaveBeenCalled();
    // Unchanged arguments: nothing was refused or masked.
    expect(unapproved.result.args).toEqual(chatCall().args);
    expect(privacySummary(unapproved.scope)).toMatchObject({
      degraded: true,
      failedAdapters: [SERVICE_ID],
    });

    __resetPrivacyAdaptersForTests();
    throwingDetector(true);
    const thrown = await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));
    expect(privacySummary(thrown.scope)).toMatchObject({
      degraded: true,
      failedAdapters: [SERVICE_ID],
    });
  });

  it('tells observers the call was degraded by that service, and nothing it was sent', async () => {
    const events: PrivacyEvent[] = [];
    externalService(true, () =>
      registerPrivacyObserver({ id: 'app.obs', observe: (e) => void events.push(e) })
    );

    await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));
    await new Promise((r) => setTimeout(r, 0));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      orgId: PLAIN_ORG,
      degraded: true,
      failedAdapters: [SERVICE_ID],
      outcome: 'sent',
    });
    expect(JSON.stringify(events)).not.toContain(EMAIL);
  });
});

describe('an OPTIONAL external detector the org has not approved', () => {
  it('is skipped, never called, and the call goes ahead marked degraded', async () => {
    const detect = externalService(false);
    // Control: the approved org's call reaches it, and is not degraded.
    const approved = await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));
    expect(detect).toHaveBeenCalledTimes(1);
    expect(privacySummary(approved.scope)?.degraded).toBeFalsy();
    detect.mockClear();

    const unapproved = await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));

    expect(detect).not.toHaveBeenCalled();
    expect(unapproved.result.args).toEqual(chatCall().args);
    expect(privacySummary(unapproved.scope)).toMatchObject({
      degraded: true,
      failedAdapters: [SERVICE_ID],
    });
    // Core's own detectors still ran: the email was counted.
    expect(privacySummary(unapproved.scope)?.counts.EMAIL).toBe(1);
  });

  it('does not refuse even under onDetectorFailure block, where a required one does', async () => {
    // Control: REQUIRED and unapproved, the same policy refuses.
    externalService(true, blockOnDetectorFailure);
    await inScope(PLAIN_ORG, async () => refusal(applyPrivacyStage(chatCall())));

    __resetPrivacyAdaptersForTests();
    const detect = externalService(false, blockOnDetectorFailure);
    const { scope } = await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));

    expect(detect).not.toHaveBeenCalled();
    expect(privacySummary(scope)).toMatchObject({ degraded: true, failedAdapters: [SERVICE_ID] });
  });
});

describe('an outside sensitivity classifier the org has not approved (§128 t-1247)', () => {
  /** Strict for personal content, with mode detect; plain text, nothing to find. */
  function strict() {
    settings.read.mockResolvedValue({
      privacyMode: 'detect',
      privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
      privacyProtectLocalProviders: false,
      privacyEmbeddingsPolicy: 'allow',
      privacyConfidentialPersonal: 'block',
      privacyConfidentialCommercial: 'allow',
    });
  }

  function outsideClassifier(options: { replace?: string } = {}) {
    const classify = vi.fn(() => Promise.resolve([]));
    seam.init.mockImplementation(() => {
      registerSensitivityClassifier(
        {
          id: SERVICE_ID,
          egress: 'external',
          jurisdiction: 'EU',
          categories: { health: 'personal' },
          classify,
        },
        options
      );
    });
    return classify;
  }

  it("is skipped while core's own classifier looked, so a strict policy does not refuse", async () => {
    strict();
    const classify = outsideClassifier();
    // Approved: it is called.
    await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));
    expect(classify).toHaveBeenCalled();
    classify.mockClear();

    const { result } = await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));

    expect(classify).not.toHaveBeenCalled();
    expect(result.args).toBeDefined();
  });

  it.each(['approved_only', 'local_only', 'block'])(
    'under %s, is recorded as skipped and degraded, not refused and not a failure (§128 t-1255)',
    async (policy) => {
      settings.read.mockResolvedValue({
        privacyMode: 'detect',
        privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
        privacyProtectLocalProviders: false,
        privacyEmbeddingsPolicy: 'allow',
        privacyConfidentialPersonal: policy,
        privacyConfidentialCommercial: 'allow',
      });
      const classify = outsideClassifier();

      const { result, scope } = await inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall()));

      // Not refused: sent as it was, and the outside service was never asked.
      expect(result.args).toEqual(chatCall().args);
      expect(classify).not.toHaveBeenCalled();
      const summary = privacySummary(scope);
      expect(summary?.degraded).toBe(true);
      expect(summary?.notApprovedAdapters).toEqual([SERVICE_ID]);
      // A skip, not a fault: nothing failed and nothing was refused.
      expect(summary?.failedAdapters).toBeUndefined();
      expect(summary?.refused).toBeUndefined();
    }
  );

  it('for an org that approved it, names nothing skipped and is not degraded by it', async () => {
    strict();
    const classify = outsideClassifier();

    const { scope } = await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));

    expect(classify).toHaveBeenCalled();
    const summary = privacySummary(scope);
    expect(summary?.notApprovedAdapters).toBeUndefined();
    expect(summary?.degraded).toBeUndefined();
  });

  it('fails closed when it replaced the only classifier, so nothing looked at the call', async () => {
    strict();
    const classify = outsideClassifier({ replace: 'core.sensitivity-phrases' });
    await inScope(APPROVED_ORG, () => applyPrivacyStage(chatCall()));
    expect(classify).toHaveBeenCalled();
    classify.mockClear();

    const err = await refusal(inScope(PLAIN_ORG, () => applyPrivacyStage(chatCall())));

    expect(classify).not.toHaveBeenCalled();
    expect(err.reason).toBe('confidential_unchecked');
  });
});
