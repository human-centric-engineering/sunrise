/**
 * Unit Tests: provider-calculated tax with a provider that cannot do it (t-1210)
 *
 * The done-when, in one place: an app that chose `setBillingTax({ mode:
 * 'provider' })` with a provider registered without the `tax` capability
 * gets 409 `tax_unsupported` from subscription checkout, before anything is
 * read or created, while the webhook still answers. The REAL
 * `lib/billing/config.ts`, `lib/billing/plans.ts` (and so the real init
 * gate), checkout and webhook modules; the app's `initAppBilling()` is the
 * one a fork would write, and only the session guard is replaced, by one
 * that admits an org OWNER.
 *
 * @see lib/billing/tax.ts
 * @see .context/billing/billing.md#the-instruction-and-the-capability
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const mockEnv = vi.hoisted(() => ({
  TENANCY_MODE: 'multi',
  BILLING_PROVIDER: 'acme',
  BETTER_AUTH_URL: 'https://app.test',
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/api/context', () => ({
  getRouteLogger: vi.fn(async () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
}));
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: vi.fn() }));

const ORG = 'cmorg000000000000000other';
vi.mock('@/lib/auth/guards', () => ({
  withAuth:
    (handler: (req: unknown, session: unknown, ctx: unknown) => Promise<Response>) =>
    (req: unknown, ctx: unknown) =>
      handler(
        req,
        {
          user: { id: 'cmjbv4i3x00003wsloputgwul', role: 'USER' },
          session: {},
          principal: { orgId: ORG, orgRole: 'OWNER', credential: 'session' },
        },
        ctx
      ),
}));
vi.mock('@/lib/auth/api-keys', () => ({ isApiKeySession: () => false }));

const db = vi.hoisted(() => ({ touched: vi.fn() }));
vi.mock('@/lib/db/client', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_t, key) => {
        db.touched(key);
        throw new Error(`a refused checkout must not reach prisma.${String(key)}`);
      },
    }
  ),
}));

const fake = vi.hoisted(() => ({
  capabilities: undefined as { tax?: 'calculates' | 'own' } | undefined,
  registeredTax: undefined as 'calculates' | 'own' | undefined,
  createCheckout: vi.fn(),
  parseWebhook: vi.fn(),
}));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));
vi.mock('@/lib/app/billing', async () => {
  const { registerPlan } = await import('@/lib/billing/plans');
  const { registerBillingProvider } = await import('@/lib/billing/provider');
  const { setBillingTax } = await import('@/lib/billing/tax');
  return {
    initAppBilling: () => {
      registerPlan({ key: 'pro', label: 'Pro', switches: {}, priceLookupKey: 'pro_monthly' });
      registerBillingProvider({
        key: 'acme',
        tax: fake.registeredTax,
        create: () => ({
          key: 'acme',
          capabilities: fake.capabilities,
          createCheckout: fake.createCheckout,
          parseWebhook: fake.parseWebhook,
          openPortal: vi.fn(),
          expireOpenCheckouts: vi.fn(),
          fetchSubscription: vi.fn(),
          listLiveSubscriptions: vi.fn(),
          findCustomerRefs: vi.fn(),
          reportUsage: vi.fn(),
          cancelSubscription: vi.fn(),
        }),
      });
      setBillingTax({ mode: 'provider' });
    },
  };
});

import { POST as WEBHOOK } from '@/app/api/v1/billing/webhook/[provider]/route';
import { POST as CHECKOUT } from '@/app/api/v1/orgs/[id]/billing/checkout/route';
import { __resetBillingProviderForTests } from '@/lib/billing/config';
import { __resetBillingPlansForTests } from '@/lib/billing/plans';

function checkout(): Promise<Response> {
  return CHECKOUT(
    new Request(`http://localhost/api/v1/orgs/${ORG}/billing/checkout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ planKey: 'pro' }),
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id: ORG }) }
  );
}

function webhook(): Promise<Response> {
  return WEBHOOK(
    new Request('http://localhost/api/v1/billing/webhook/acme', {
      method: 'POST',
      body: '{}',
    }) as unknown as NextRequest,
    { params: Promise.resolve({ provider: 'acme' }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetBillingPlansForTests();
  __resetBillingProviderForTests();
  fake.capabilities = undefined;
  fake.registeredTax = undefined;
  fake.parseWebhook.mockResolvedValue({
    id: 'evt_1',
    kind: 'ignored',
    providerType: 'invoice.created',
    customerRef: null,
    subscriptionRef: null,
  });
});

describe('provider tax chosen, and the provider cannot calculate tax', () => {
  it('checkout answers 409 tax_unsupported, saying why, and reaches neither the provider nor the database', async () => {
    const res = await checkout();

    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      success: boolean;
      error: { code: string; message: string; details?: { reason?: string } };
    };
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('CONFLICT');
    expect(body.error.details?.reason).toBe('tax_unsupported');
    expect(body.error.message).toBe(
      'This app charges tax through its payment provider, and the payment provider it uses ("acme") cannot calculate tax, so no checkout was started and nothing was charged. Ask platform staff to fix the billing setup.'
    );
    expect(fake.createCheckout).not.toHaveBeenCalled();
    expect(db.touched).not.toHaveBeenCalled();
  });

  it('the webhook still answers: billing stays on for orgs that already pay', async () => {
    const res = await webhook();

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { received: true, outcome: 'ignored' },
    });
    expect(fake.parseWebhook).toHaveBeenCalledTimes(1);
  });
});

describe('a registration that differs from what the adapter declares', () => {
  it('fails to build, so neither checkout nor the webhook runs on it', async () => {
    // Registered as calculating; the adapter declares nothing.
    fake.registeredTax = 'calculates';

    await expect(checkout()).rejects.toThrow(
      'Billing provider "acme" is registered with tax calculates and declares capabilities.tax none'
    );
    expect((await webhook()).status).toBe(500);
    expect(fake.createCheckout).not.toHaveBeenCalled();
    expect(fake.parseWebhook).not.toHaveBeenCalled();
  });
});
