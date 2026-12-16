/**
 * Unit Tests: POST /api/v1/orgs/[id]/billing/packs/checkout (§144 t-1217)
 *
 * Runs the REAL `withAuth`, the REAL default policy, the REAL owner rule
 * (`assertMayChangeBilling`), the REAL body schema and the REAL
 * `packCheckoutErrorResponse`. `startPackCheckout()` is mocked (its rules are
 * pinned in tests/unit/lib/billing/balance/packs.test.ts); `PackCheckoutError`
 * is the real class.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import type { NextRequest } from 'next/server';
import { DEFAULT_ORG_ROLE, ORG_ADMIN_ROLE, ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

const envOverrides = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock('@/lib/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/env')>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, key) =>
        typeof key === 'string' && key in envOverrides
          ? envOverrides[key]
          : (Reflect.get(target, key) as unknown),
    }),
  };
});

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

interface MockDb {
  org: { findUnique: Mock };
  orgMembership: { findUnique: Mock };
  aiApiKey: { findFirst: Mock; update: Mock };
  orgSupportGrant: { findFirst: Mock };
}
const mockDb = vi.hoisted((): MockDb => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  orgSupportGrant: { findFirst: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockDb }));

const mockAudit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: mockAudit }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));
vi.mock('@/lib/billing/plans', () => ({ aiCharging: vi.fn(), billingTaxMode: () => 'none' }));

const mockStart = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/packs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/packs')>()),
  startPackCheckout: mockStart,
}));

import { POST } from '@/app/api/v1/orgs/[id]/billing/packs/checkout/route';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { PackCheckoutError } from '@/lib/billing/balance/packs';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { billingBuyerSlot, ownerMayBuy, setWhoMayBuy } from '@/lib/billing/buyers';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';
const USER_ID = 'cmjbv4i3x00003wsloputgwul';

function actingAs(orgRole: string, orgId = ORG): void {
  const base = createMockAuthSession();
  mockGetSession.mockResolvedValue({
    session: { ...base.session, activeOrgId: orgId },
    user: { ...base.user, role: 'USER' },
  });
  mockDb.orgMembership.findUnique.mockResolvedValue({ role: orgRole, org: { status: 'ACTIVE' } });
}

function checkout(body: unknown = { packKey: 'starter' }, orgId = ORG) {
  const request = new Request(`http://localhost/api/v1/orgs/${orgId}/billing/packs/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
  return POST(request, { params: Promise.resolve({ id: orgId }) });
}

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: { url: string; paymentId: string; currency: string; priceMinor: unknown };
    error?: {
      code: string;
      details?: { reason?: string; errors?: { path: string }[] };
    };
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  for (const key of Object.keys(envOverrides)) delete envOverrides[key];
  envOverrides.TENANCY_MODE = 'multi';
  mockDb.aiApiKey.findFirst.mockResolvedValue(null);
  mockDb.orgSupportGrant.findFirst.mockResolvedValue(null);
  mockDb.org.findUnique.mockImplementation(async (args: { where: { id: string } }) => ({
    id: args.where.id,
    status: 'ACTIVE',
    name: 'Acme',
  }));
  mockStart.mockResolvedValue({
    url: 'https://checkout.test/p',
    paymentId: 'pay_1',
    currency: 'usd',
    priceMinor: 1000n,
  });
});

describe('the org’s OWNER', () => {
  it('starts a pack checkout, gets the price as a decimal string, and it is audited', async () => {
    actingAs(ORG_OWNER_ROLE);

    const res = await checkout();

    expect(res.status).toBe(200);
    expect(mockStart).toHaveBeenCalledWith(ORG, 'starter');
    expect((await json(res)).data).toEqual({
      url: 'https://checkout.test/p',
      paymentId: 'pay_1',
      currency: 'usd',
      priceMinor: '1000',
    });
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.billing.pack_checkout',
        entityType: 'org',
        entityId: ORG,
        actingOrgId: ORG,
        metadata: { pack: 'starter', paymentId: 'pay_1', currency: 'usd', priceMinor: '1000' },
      })
    );
  });

  it.each([
    ['a missing packKey', {}],
    ['a key that is not a switch key', { packKey: 'Starter Pack!' }],
    ['an extra key', { packKey: 'starter', extra: 1 }],
  ])('is refused 400 for %s, starting nothing', async (_name, body) => {
    actingAs(ORG_OWNER_ROLE);

    const res = await checkout(body);

    expect(res.status).toBe(400);
    expect(mockStart).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('maps a refusal through packCheckoutErrorResponse and audits nothing', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockStart.mockRejectedValue(new PackCheckoutError('CHECKOUT_OPEN', 'already open'));

    const res = await checkout();

    expect(res.status).toBe(409);
    const body = await json(res);
    expect(body.error?.code).toBe('CONFLICT');
    expect(body.error?.details?.reason).toBe('checkout_open');
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('answers an unknown pack 400 on packKey', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockStart.mockRejectedValue(new PackCheckoutError('UNKNOWN_PACK', 'No pack has the key gold'));

    const res = await checkout({ packKey: 'gold' });

    expect(res.status).toBe(400);
    expect((await json(res)).error?.details?.errors?.[0]?.path).toBe('packKey');
  });

  it('rethrows an unexpected error as a 500 that, in production, hides its message', async () => {
    envOverrides.NODE_ENV = 'production';
    actingAs(ORG_OWNER_ROLE);
    mockStart.mockRejectedValue(new Error('db password hunter2 leaked'));

    const res = await checkout();

    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('hunter2');
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('everyone else is refused before a checkout starts', () => {
  it.each([
    ['an ADMIN of the org', ORG_ADMIN_ROLE],
    ['a MEMBER of the org', DEFAULT_ORG_ROLE],
  ])('%s gets 403', async (_name, role) => {
    actingAs(role);
    expect((await checkout()).status).toBe(403);
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('an OWNER acting in another org gets 403', async () => {
    actingAs(ORG_OWNER_ROLE, ELSEWHERE);
    expect((await checkout()).status).toBe(403);
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('no session at all gets 401', async () => {
    mockGetSession.mockResolvedValue(null);
    expect((await checkout()).status).toBe(401);
    expect(mockStart).not.toHaveBeenCalled();
  });
});

describe('an app answer that admits an ADMIN (t-1225)', () => {
  beforeEach(() => {
    setWhoMayBuy((buyer) => ownerMayBuy(buyer) || buyer.orgRole === ORG_ADMIN_ROLE);
  });
  afterEach(() => {
    billingBuyerSlot().answer = null;
  });

  it('admits the ADMIN to a pack checkout', async () => {
    actingAs(ORG_ADMIN_ROLE);
    expect((await checkout()).status).toBe(200);
    expect(mockStart).toHaveBeenCalledWith(ORG, 'starter');
  });
});
