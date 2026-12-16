/**
 * Unit Tests: the failed-billing-setup config-health check (t-1242)
 *
 * When the app's `initAppBilling()` throws, the init gate rolls its setup
 * back. Config health shows one item saying so, whatever `BILLING_PROVIDER`
 * says, and nothing from what was thrown.
 *
 * Built on the real billing gate (`lib/billing/plans.ts`), the real provider
 * state (`lib/billing/config.ts`) and the real catalogue; only the app's seam
 * file is replaced, so a test can make its setup throw. The other checks'
 * reads are faked as healthy, as in run.test.ts.
 *
 * @see lib/config-health/checks.ts
 * @see .context/admin/config-health.md
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const envMock = vi.hoisted((): { env: Record<string, string | undefined> } => ({
  env: { NODE_ENV: 'production' },
}));
vi.mock('@/lib/env', () => envMock);
vi.mock('@/lib/logging', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/email/client', () => ({ isEmailEnabled: vi.fn(() => true) }));
vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiProviderConfig: {
      findMany: vi.fn(async () => [
        { id: 'p1', slug: 'p1', name: 'Local', providerType: 'ollama', isLocal: true },
      ]),
    },
    aiAgent: { findFirst: vi.fn(async () => null) },
  },
}));
vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: vi.fn(async () => ({
    privacyConfidentialPersonal: 'warn',
    privacyConfidentialCommercial: 'allow',
    confidentialModel: null,
    orgProviderKeysEnabled: false,
  })),
}));
vi.mock('@/lib/orchestration/llm/confidential-route', () => ({
  confidentialModelProblem: vi.fn(async () => null),
}));
vi.mock('@/lib/orchestration/model-lifecycle/uses', () => ({
  retiringModelsInUse: vi.fn(async () => ({
    retiring: 0,
    retired: 0,
    unknown: { retiring: 0, retired: 0 },
  })),
}));
vi.mock('@/lib/orchestration/knowledge/embedding-switch/mixed-store', () => ({
  vectorsOfAnotherModelWithNoSwitch: vi.fn(async () => false),
}));
vi.mock('@/lib/app/config-health', () => ({ appConfigHealthChecks: [] }));

/** What the app's setup does; each test sets it. Empty is the shipped seam. */
const appBilling = vi.hoisted((): { init: () => void } => ({ init: () => {} }));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: () => appBilling.init() }));

import { runConfigHealthChecks } from '@/lib/config-health/run';
import { CONFIG_HEALTH_CHECKS } from '@/lib/config-health/checks';
import { __resetBillingPlansForTests, registerPlan, setFallbackPlan } from '@/lib/billing/plans';
import { registerBillingProvider } from '@/lib/billing/provider';
import { overridePlatformMessages, __resetAppMessagesForTests } from '@/lib/i18n/registry';
import { logger } from '@/lib/logging';
import type { ConfigHealthReport, EvaluatedConfigCheck } from '@/lib/config-health/types';

/** A value that must never reach the report: what the setup threw carries it. */
const SECRET = 'test-only-secret-7c1e9a2b4d6f-not-real';

/** A setup that registers a provider and a fallback plan, then throws. */
function failingSetup(): void {
  registerBillingProvider({
    key: 'acme',
    create: () => {
      throw new Error('not built in these tests');
    },
    configured: () => true,
  });
  registerPlan({ key: 'free', label: 'Free', description: 'No charge', switches: {} });
  setFallbackPlan('free');
  throw new Error(`could not reach the billing API with key ${SECRET}`);
}

/** The applicable checks the admin is shown: unmet or unable to run. */
function shown(report: ConfigHealthReport): EvaluatedConfigCheck[] {
  return report.checks.filter((c) => c.applicable && !c.present);
}

function billingItems(report: ConfigHealthReport): string[] {
  return shown(report)
    .map((c) => c.key)
    .filter((key) => key.startsWith('billing_') || key.startsWith('ai_charging_'));
}

beforeEach(() => {
  envMock.env = { NODE_ENV: 'production', TENANCY_MODE: 'multi' };
  appBilling.init = () => {};
  __resetBillingPlansForTests();
  __resetAppMessagesForTests();
  vi.mocked(logger.error).mockClear();
  vi.stubEnv('VERCEL', '');
});

describe('billing_setup_failed', () => {
  it('fires, critical, when the setup failed and no payment provider is configured', async () => {
    appBilling.init = failingSetup;

    const report = await runConfigHealthChecks();

    expect(billingItems(report)).toEqual(['billing_setup_failed']);
    const item = shown(report)[0];
    expect(item).toMatchObject({
      key: 'billing_setup_failed',
      severity: 'critical',
      applicable: true,
      present: false,
      label: 'Billing setup failed',
    });
    expect(item.failed).toBeUndefined();
    expect(report.summary.critical).toBe(1);
  });

  it('fires at single tenancy too: the fault is not about the provider', async () => {
    envMock.env.TENANCY_MODE = 'single';
    appBilling.init = failingSetup;

    expect(billingItems(await runConfigHealthChecks())).toEqual(['billing_setup_failed']);
  });

  it('says in plain words what follows, from the catalogue', async () => {
    appBilling.init = failingSetup;

    const item = shown(await runConfigHealthChecks()).find((c) => c.key === 'billing_setup_failed');

    expect(item?.description).toContain('whatever BILLING_PROVIDER says');
    expect(item?.description).toContain('no plan applies');
    expect(item?.description).toContain('nothing is charged for AI use');
    expect(item?.description).toContain('unless the organisation is exempt by then');
    expect(item?.remediation).toContain('"billing: initAppBilling"');
  });

  it("takes an app's reworded catalogue entry, read when the report is built", async () => {
    appBilling.init = failingSetup;
    overridePlatformMessages('en', {
      englishOnly: {
        configHealth: {
          billingSetupFailed: {
            label: 'Payments setup failed',
            description: 'Teams are not charged until it is fixed.',
          },
        },
      },
    });

    const item = shown(await runConfigHealthChecks()).find((c) => c.key === 'billing_setup_failed');

    expect(item?.label).toBe('Payments setup failed');
    expect(item?.description).toBe('Teams are not charged until it is fixed.');
    // A key the app left alone keeps Sunrise's words.
    expect(item?.remediation).toContain('"billing: initAppBilling"');
  });

  it('carries nothing of what the setup threw, nor the environment', async () => {
    envMock.env.STRIPE_SECRET_KEY = SECRET;
    appBilling.init = failingSetup;

    const report = await runConfigHealthChecks();

    expect(billingItems(report)).toContain('billing_setup_failed');
    // The secret really was in what was thrown: the server log has it.
    expect(vi.mocked(logger.error)).toHaveBeenCalledWith(
      expect.stringContaining('billing: initAppBilling threw'),
      { error: expect.stringContaining(SECRET) }
    );
    const json = JSON.stringify(report);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain('could not reach the billing API');
    expect(json).not.toContain('at failingSetup');
  });

  it('is reported once when the provider it names was the app’s and went with the setup', async () => {
    envMock.env.BILLING_PROVIDER = 'acme';
    appBilling.init = failingSetup;

    const report = await runConfigHealthChecks();

    // Not billing_provider as well: that one is off only because of this fault.
    expect(billingItems(report)).toEqual(['billing_setup_failed']);
    expect(report.checks.find((c) => c.key === 'billing_provider')?.applicable).toBe(false);
  });

  it('is reported once with Stripe configured, though billing is on without the app’s fallback', async () => {
    envMock.env.BILLING_PROVIDER = 'stripe';
    envMock.env.STRIPE_SECRET_KEY = 'sk_test_x';
    envMock.env.STRIPE_WEBHOOK_SECRET = 'whsec_x';
    appBilling.init = failingSetup;

    const report = await runConfigHealthChecks();

    // The fallback the setup named was rolled back with it: not a second item.
    expect(billingItems(report)).toEqual(['billing_setup_failed']);
  });

  it('leaves a provider fault of its own beside it: Stripe chosen with its keys missing', async () => {
    envMock.env.BILLING_PROVIDER = 'stripe';
    appBilling.init = failingSetup;

    const report = await runConfigHealthChecks();

    expect(billingItems(report).sort()).toEqual(['billing_provider', 'billing_setup_failed']);
  });

  it('is silent when the setup succeeded', async () => {
    envMock.env.BILLING_PROVIDER = 'acme';
    appBilling.init = () => {
      registerBillingProvider({
        key: 'acme',
        create: () => {
          throw new Error('not built in these tests');
        },
        configured: () => true,
      });
      registerPlan({ key: 'free', label: 'Free', description: 'No charge', switches: {} });
      setFallbackPlan('free');
    };

    const report = await runConfigHealthChecks();

    expect(billingItems(report)).toEqual([]);
    expect(report.checks.find((c) => c.key === 'billing_setup_failed')).toMatchObject({
      applicable: true,
      present: true,
    });
  });

  it('is silent when the app registers nothing (the shipped seam)', async () => {
    const report = await runConfigHealthChecks();

    expect(billingItems(report)).toEqual([]);
    expect(report.checks.find((c) => c.key === 'billing_setup_failed')?.present).toBe(true);
  });

  it('keeps billing_provider for an unknown provider when the setup succeeded', async () => {
    envMock.env.BILLING_PROVIDER = 'acme';

    expect(billingItems(await runConfigHealthChecks())).toEqual(['billing_provider']);
  });

  it('detect() answers presence only: a boolean', () => {
    appBilling.init = failingSetup;
    const check = CONFIG_HEALTH_CHECKS.find((c) => c.key === 'billing_setup_failed');

    expect(check?.detect()).toBe(false);
  });
});
