/**
 * Unit Tests: GET / PUT / DELETE /api/v1/orgs/[id]/billing/top-up (§144 t-1218)
 *
 * Runs the REAL `withAuth`, the REAL default policy, the REAL owner rule
 * (`assertMayChangeBilling`), the REAL query and body schemas, `toWire` and
 * `topUpErrorResponse`. The top-up module's functions are mocked (their rules
 * are pinned in tests/unit/lib/billing/balance/top-up.test.ts); `TopUpError`
 * is the real class. `getLocale` is mocked.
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

// An API-key session, switched on by a test (review round 2): the rest of the
// time the real check runs.
const apiKey = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/api-keys')>();
  return {
    ...actual,
    isApiKeySession: (session: Parameters<typeof actual.isApiKeySession>[0]) =>
      apiKey.on || actual.isApiKeySession(session),
  };
});

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

const mockGetLocale = vi.hoisted(() => vi.fn());
vi.mock('next-intl/server', () => ({ getLocale: mockGetLocale }));

interface MockDb {
  org: { findUnique: Mock };
  orgMembership: { findUnique: Mock };
  aiApiKey: { findFirst: Mock; update: Mock };
  orgSupportGrant: { findFirst: Mock };
  user: { findUnique: Mock };
}
const mockDb = vi.hoisted((): MockDb => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  orgSupportGrant: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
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

const mockSetTopUp = vi.hoisted(() => vi.fn());
const mockTopUpTerms = vi.hoisted(() => vi.fn());
const mockTopUpView = vi.hoisted(() => vi.fn());
const mockTurnOff = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/top-up', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/top-up')>()),
  setTopUp: mockSetTopUp,
  topUpTerms: mockTopUpTerms,
  topUpView: mockTopUpView,
  turnOffTopUp: mockTurnOff,
}));

import { DELETE, GET, PUT } from '@/app/api/v1/orgs/[id]/billing/top-up/route';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { TopUpError } from '@/lib/billing/balance/top-up';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { billingBuyerSlot, ownerMayBuy, setWhoMayBuy } from '@/lib/billing/buyers';

const ORG = 'cmorg000000000000000other';
const ELSEWHERE = 'cmorg00000000000000elsewh';
const USER_ID = 'cmjbv4i3x00003wsloputgwul';
const DIGEST = 'a'.repeat(64);

function actingAs(orgRole: string, orgId = ORG): void {
  const base = createMockAuthSession();
  mockGetSession.mockResolvedValue({
    session: { ...base.session, activeOrgId: orgId },
    user: { ...base.user, role: 'USER' },
  });
  mockDb.orgMembership.findUnique.mockResolvedValue({ role: orgRole, org: { status: 'ACTIVE' } });
}

function url(query = '', orgId = ORG): string {
  return `http://localhost/api/v1/orgs/${orgId}/billing/top-up${query}`;
}

function get(query = '', orgId = ORG) {
  return GET(new Request(url(query, orgId)) as unknown as NextRequest, {
    params: Promise.resolve({ id: orgId }),
  });
}

function put(body: unknown, orgId = ORG) {
  const request = new Request(url('', orgId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }) as unknown as NextRequest;
  return PUT(request, { params: Promise.resolve({ id: orgId }) });
}

function del(orgId = ORG) {
  return DELETE(new Request(url('', orgId), { method: 'DELETE' }) as unknown as NextRequest, {
    params: Promise.resolve({ id: orgId }),
  });
}

interface Answer {
  success: boolean;
  data?: Record<string, unknown> & {
    terms?: { digest: string; priceMinor: string } | null;
    settings?: Record<string, unknown>;
    month?: Record<string, unknown>;
    cardNeeded?: boolean;
  };
  error?: {
    code: string;
    message?: string;
    details?: { reason?: string; errors?: { path: string }[] };
  };
}

async function json(res: Response): Promise<Answer> {
  return JSON.parse(await res.text()) as Answer;
}

const BODY = {
  thresholdMicros: '5000000',
  packKey: 'starter',
  monthlyMaximumMinor: '5000',
  termsDigest: DIGEST,
};
const SETTINGS = { thresholdMicros: 5_000_000n, packKey: 'starter', monthlyMaximumMinor: 5000n };

function view(over: Record<string, unknown> = {}) {
  return {
    available: true,
    unavailable: null,
    state: 'off',
    settings: {
      enabled: false,
      thresholdMicros: null,
      packKey: null,
      monthlyMaximumMinor: null,
      maximumIncludesTax: true,
      pausedAt: null,
      dueAt: null,
    },
    inFlight: null,
    month: {
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: new Date('2027-01-01T00:00:00.000Z'),
      chargedMinor: 1200n,
      maximumMinor: null,
      currency: 'usd',
    },
    consent: null,
    packs: [
      {
        key: 'starter',
        label: 'Starter',
        currency: 'usd',
        priceMinor: 1000n,
        taxInclusive: false,
        micros: 10_000_000n,
      },
    ],
    currency: 'usd',
    ...over,
  };
}

const ON_SETTINGS = {
  enabled: true,
  thresholdMicros: 5_000_000n,
  packKey: 'starter',
  monthlyMaximumMinor: 5000n,
  maximumIncludesTax: true,
  pausedAt: null,
  dueAt: null,
};

function terms(over: Record<string, unknown> = {}) {
  return { text: 'the terms', locale: 'en', digest: DIGEST, priceMinor: 1000n, ...over };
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
  mockGetLocale.mockResolvedValue('en');
  mockDb.user.findUnique.mockResolvedValue({ name: 'Priya Nair' });
  mockTopUpView.mockResolvedValue(view());
  mockTopUpTerms.mockResolvedValue(terms());
  mockSetTopUp.mockResolvedValue({
    consentId: 'consent_new',
    endedConsentId: 'consent_old',
    cardNeeded: false,
  });
  mockTurnOff.mockResolvedValue({ endedConsentId: 'consent_old', wasOn: true });
});

describe('GET: the owner reads where top-up stands', () => {
  it('answers the view with every bigint as a decimal string, and no terms when off and none asked for', async () => {
    actingAs(ORG_OWNER_ROLE);

    const res = await get();

    expect(res.status).toBe(200);
    const body = await json(res);
    expect(mockTopUpView).toHaveBeenCalledWith(ORG);
    expect(mockTopUpTerms).not.toHaveBeenCalled();
    expect(body.data?.terms).toBeNull();
    expect(body.data?.month).toEqual({
      from: '2026-12-01T00:00:00.000Z',
      to: '2027-01-01T00:00:00.000Z',
      chargedMinor: '1200',
      maximumMinor: null,
      currency: 'usd',
    });
    expect(body.data?.packs).toEqual([
      {
        key: 'starter',
        label: 'Starter',
        currency: 'usd',
        priceMinor: '1000',
        taxInclusive: false,
        micros: '10000000',
      },
    ]);
  });

  it('answers a currency pause the job has not written yet with a null date, never an invented one (t-1246)', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(
      view({
        state: 'price_rose',
        currency: 'usd',
        priceRise: {
          pausedAt: null,
          currency: 'gbp',
          agreedMinor: 1000n,
          currentMinor: null,
          cause: 'currency',
          packLabel: 'Starter',
        },
      })
    );

    const body = await json(await get());

    expect(body.data?.state).toBe('price_rose');
    expect(body.data?.priceRise).toEqual({
      pausedAt: null,
      currency: 'gbp',
      agreedMinor: '1000',
      currentMinor: null,
      cause: 'currency',
      packLabel: 'Starter',
    });
  });

  it('renders the terms for query settings, in the viewer’s locale, with the amounts parsed to bigint', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockGetLocale.mockResolvedValue('fr');

    const res = await get('?thresholdMicros=5000000&packKey=starter&monthlyMaximumMinor=5000');

    expect(res.status).toBe(200);
    expect(mockTopUpTerms).toHaveBeenCalledWith(ORG, SETTINGS, 'fr');
    const body = await json(res);
    // The terms are on the wire with bigints as strings.
    expect(body.data?.terms).toEqual({
      text: 'the terms',
      locale: 'en',
      digest: DIGEST,
      priceMinor: '1000',
    });
  });

  it('with no query shows the terms of the settings in force when top-up is on', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(view({ state: 'on', settings: ON_SETTINGS }));

    const res = await get();

    expect(res.status).toBe(200);
    expect(mockTopUpTerms).toHaveBeenCalledWith(ORG, SETTINGS, 'en');
    expect((await json(res)).data?.terms?.digest).toBe(DIGEST);
  });

  it('query settings win over the settings in force', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(view({ state: 'on', settings: ON_SETTINGS }));

    await get('?thresholdMicros=1&packKey=big&monthlyMaximumMinor=9');

    expect(mockTopUpTerms).toHaveBeenCalledTimes(1);
    expect(mockTopUpTerms).toHaveBeenCalledWith(
      ORG,
      { thresholdMicros: 1n, packKey: 'big', monthlyMaximumMinor: 9n },
      'en'
    );
  });

  it('gives no terms when top-up cannot be set here, even for query settings', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(
      view({
        available: false,
        unavailable: { reason: 'provider_cannot', message: 'cannot' },
      })
    );

    const res = await get('?thresholdMicros=5000000&packKey=starter&monthlyMaximumMinor=5000');

    expect(res.status).toBe(200);
    expect(mockTopUpTerms).not.toHaveBeenCalled();
    const body = await json(res);
    expect(body.data?.available).toBe(false);
    // The asked-for settings say why they have no terms (review round 3).
    expect(body.data?.termsUnavailable).toEqual({ reason: 'provider_cannot', message: 'cannot' });
    expect(body.data?.unavailable).toEqual({ reason: 'provider_cannot', message: 'cannot' });
    expect(body.data?.terms).toBeNull();
  });

  it.each([
    ['one setting', '?thresholdMicros=5000000'],
    ['two settings', '?thresholdMicros=5000000&packKey=starter'],
    ['only the maximum', '?monthlyMaximumMinor=5000'],
    ['a non-decimal amount', '?thresholdMicros=-5&packKey=starter&monthlyMaximumMinor=5000'],
    ['a bad pack key', '?thresholdMicros=1&packKey=Bad%20Key&monthlyMaximumMinor=5000'],
  ])('is refused 400 for %s, reading nothing', async (_name, query) => {
    actingAs(ORG_OWNER_ROLE);

    const res = await get(query);

    expect(res.status).toBe(400);
    expect(mockTopUpView).not.toHaveBeenCalled();
    expect(mockTopUpTerms).not.toHaveBeenCalled();
  });

  it('still answers the view when the settings in force no longer fit the price list (review round 1)', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(view({ state: 'on', settings: ON_SETTINGS }));
    mockTopUpTerms.mockRejectedValue(
      new TopUpError(
        'INVALID',
        'The monthly maximum must be at least the price',
        'monthlyMaximumMinor'
      )
    );

    const res = await get();

    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data?.state).toBe('on');
    expect(body.data?.terms).toBeNull();
    expect(body.data?.termsUnavailable).toEqual({
      reason: 'invalid',
      message: 'The monthly maximum must be at least the price',
    });
  });

  it('rethrows an unexpected error from the settings in force as a 500', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(view({ state: 'on', settings: ON_SETTINGS }));
    mockTopUpTerms.mockRejectedValue(new Error('db down'));

    const res = await get();

    expect(res.status).toBe(500);
  });

  it('maps a refusal from rendering the terms (an unknown pack) to 400 on packKey', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpTerms.mockRejectedValue(
      new TopUpError('UNKNOWN_PACK', 'No pack has the key gold', 'packKey')
    );

    const res = await get('?thresholdMicros=1&packKey=gold&monthlyMaximumMinor=9');

    expect(res.status).toBe(400);
    expect((await json(res)).error?.details?.errors?.[0]?.path).toBe('packKey');
  });

  it('rethrows an unexpected error as a 500', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockRejectedValue(new Error('db down'));
    expect((await get()).status).toBe(500);
  });
});

describe('PUT: the owner turns top-up on or changes it', () => {
  it('passes the session user, the locale and the digest to setTopUp, and answers the view with cardNeeded', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockGetLocale.mockResolvedValue('de');
    mockSetTopUp.mockResolvedValue({
      consentId: 'consent_new',
      endedConsentId: null,
      cardNeeded: true,
    });
    mockTopUpView.mockResolvedValue(view({ state: 'card_needed', settings: ON_SETTINGS }));

    const res = await put(BODY);

    expect(res.status).toBe(200);
    expect(mockSetTopUp).toHaveBeenCalledWith({
      orgId: ORG,
      userId: USER_ID,
      settings: SETTINGS,
      locale: 'de',
      agreedDigest: DIGEST,
    });
    const body = await json(res);
    expect(body.data?.cardNeeded).toBe(true);
    expect(body.data?.state).toBe('card_needed');
    expect(body.data?.settings).toMatchObject({
      enabled: true,
      thresholdMicros: '5000000',
      monthlyMaximumMinor: '5000',
    });
  });

  it('answers cardNeeded false when a card is saved', async () => {
    actingAs(ORG_OWNER_ROLE);
    expect((await json(await put(BODY))).data?.cardNeeded).toBe(false);
  });

  it('audits org.billing.top_up_settings with the settings as decimal strings', async () => {
    actingAs(ORG_OWNER_ROLE);

    await put(BODY);

    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.billing.top_up_settings',
        entityType: 'org',
        entityId: ORG,
        actingOrgId: ORG,
        metadata: {
          enabled: true,
          consentId: 'consent_new',
          endedConsentId: 'consent_old',
          thresholdMicros: '5000000',
          packKey: 'starter',
          monthlyMaximumMinor: '5000',
          cardNeeded: false,
        },
      })
    );
  });

  it.each([
    ['a missing digest', { ...BODY, termsDigest: undefined }],
    ['a short digest', { ...BODY, termsDigest: 'abc' }],
    ['an upper-case digest', { ...BODY, termsDigest: 'A'.repeat(64) }],
    ['a negative amount', { ...BODY, thresholdMicros: '-1' }],
    ['a decimal amount', { ...BODY, monthlyMaximumMinor: '10.5' }],
    ['a number rather than a string', { ...BODY, monthlyMaximumMinor: 5000 }],
    ['a twenty-digit amount', { ...BODY, thresholdMicros: '1'.repeat(20) }],
    ['a bad pack key', { ...BODY, packKey: 'Starter Pack!' }],
    ['an extra key', { ...BODY, enabled: true }],
    ['no settings at all', {}],
  ])('is refused 400 for %s, writing and auditing nothing', async (_name, body) => {
    actingAs(ORG_OWNER_ROLE);

    const res = await put(body);

    expect(res.status).toBe(400);
    expect(mockSetTopUp).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('accepts the largest 19-digit amount', async () => {
    actingAs(ORG_OWNER_ROLE);

    await put({ ...BODY, thresholdMicros: '9999999999999999999' });

    expect(mockSetTopUp).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({ thresholdMicros: 9_999_999_999_999_999_999n }),
      })
    );
  });

  it.each([
    ['PROVIDER_CANNOT', 'cannot charge', 409, 'CONFLICT', 'provider_cannot'],
    ['TERMS_CHANGED', 'terms changed', 409, 'CONFLICT', 'terms_changed'],
    ['BILLING_OFF', 'billing off', 409, 'CONFLICT', 'billing_off'],
    ['NOT_PURCHASABLE', 'no price', 409, 'CONFLICT', 'not_purchasable'],
  ] as const)(
    'maps %s to %i with details.reason, auditing nothing',
    async (code, message, status, errorCode, reason) => {
      actingAs(ORG_OWNER_ROLE);
      mockSetTopUp.mockRejectedValue(new TopUpError(code, message));

      const res = await put(BODY);

      expect(res.status).toBe(status);
      const body = await json(res);
      expect(body.error?.code).toBe(errorCode);
      expect(body.error?.message).toBe(message);
      expect(body.error?.details?.reason).toBe(reason);
      expect(mockAudit).not.toHaveBeenCalled();
    }
  );

  it('maps INVALID to 400 on the field it names', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockSetTopUp.mockRejectedValue(new TopUpError('INVALID', 'too small', 'monthlyMaximumMinor'));

    const res = await put(BODY);

    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.error?.code).toBe('VALIDATION_ERROR');
    expect(body.error?.details?.errors?.[0]?.path).toBe('monthlyMaximumMinor');
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('maps UNKNOWN_PACK to 400 on packKey', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockSetTopUp.mockRejectedValue(new TopUpError('UNKNOWN_PACK', 'no gold', 'packKey'));

    const res = await put(BODY);

    expect(res.status).toBe(400);
    expect((await json(res)).error?.details?.errors?.[0]?.path).toBe('packKey');
  });

  it('maps ORG_NOT_FOUND to 404', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockSetTopUp.mockRejectedValue(new TopUpError('ORG_NOT_FOUND', 'Organisation not found'));

    const res = await put(BODY);

    expect(res.status).toBe(404);
    expect((await json(res)).error?.code).toBe('NOT_FOUND');
  });

  it('rethrows an unexpected error as a 500 that, in production, hides its message', async () => {
    envOverrides.NODE_ENV = 'production';
    actingAs(ORG_OWNER_ROLE);
    mockSetTopUp.mockRejectedValue(new Error('db password hunter2 leaked'));

    const res = await put(BODY);

    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('hunter2');
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('DELETE: the owner turns top-up off', () => {
  it('turns it off, audits it, and answers the view', async () => {
    actingAs(ORG_OWNER_ROLE);

    const res = await del();

    expect(res.status).toBe(200);
    expect(mockTurnOff).toHaveBeenCalledWith(ORG);
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        action: 'org.billing.top_up_settings',
        entityType: 'org',
        entityId: ORG,
        actingOrgId: ORG,
        metadata: { enabled: false, endedConsentId: 'consent_old', wasOn: true },
      })
    );
    expect((await json(res)).data?.state).toBe('off');
  });

  it('maps ORG_NOT_FOUND to 404 and audits nothing', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTurnOff.mockRejectedValue(new TopUpError('ORG_NOT_FOUND', 'Organisation not found'));

    expect((await del()).status).toBe(404);
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('rethrows an unexpected error as a 500', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTurnOff.mockRejectedValue(new Error('db down'));
    expect((await del()).status).toBe(500);
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('everyone else is refused before anything is read or written', () => {
  const calls = {
    GET: () => get(),
    PUT: () => put(BODY),
    DELETE: () => del(),
  };

  function expectUntouched(): void {
    expect(mockTopUpView).not.toHaveBeenCalled();
    expect(mockSetTopUp).not.toHaveBeenCalled();
    expect(mockTurnOff).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  }

  describe.each(Object.entries(calls))('%s', (method, call) => {
    // An ADMIN of the org may read where top-up stands since t-1219 (read-only,
    // `mayChange: false`); changing it stays the owner's (see the next describe).
    const refusedRoles: [string, string][] = [['a MEMBER of the org', DEFAULT_ORG_ROLE]];
    if (method !== 'GET') refusedRoles.unshift(['an ADMIN of the org', ORG_ADMIN_ROLE]);

    it.each(refusedRoles)('%s gets 403', async (_name, role) => {
      actingAs(role);
      expect((await call()).status).toBe(403);
      expectUntouched();
    });

    it('an OWNER acting in another org gets 403', async () => {
      actingAs(ORG_OWNER_ROLE, ELSEWHERE);
      expect((await call()).status).toBe(403);
      expectUntouched();
    });

    it('no session at all gets 401', async () => {
      mockGetSession.mockResolvedValue(null);
      expect((await call()).status).toBe(401);
      expectUntouched();
    });
  });
});

describe('GET: who sees it, and whether they may change it (t-1219)', () => {
  it('lets an ADMIN of the org read the view, read-only: mayChange false', async () => {
    actingAs(ORG_ADMIN_ROLE);

    const res = await get();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(mockTopUpView).toHaveBeenCalledWith(ORG);
    expect(body.data?.mayChange).toBe(false);
  });

  it('tells the OWNER mayChange true', async () => {
    actingAs(ORG_OWNER_ROLE);

    expect((await json(await get())).data?.mayChange).toBe(true);
  });

  it('still refuses an ADMIN who tries to set top-up, and an ADMIN who turns it off', async () => {
    actingAs(ORG_ADMIN_ROLE);

    expect((await put(BODY)).status).toBe(403);
    expect((await del()).status).toBe(403);
    expect(mockSetTopUp).not.toHaveBeenCalled();
    expect(mockTurnOff).not.toHaveBeenCalled();
  });

  it('says mayChange true on the PUT and DELETE answers, which only an owner reaches', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpTerms.mockResolvedValue(terms());

    expect((await json(await put(BODY))).data?.mayChange).toBe(true);
    expect((await json(await del())).data?.mayChange).toBe(true);
  });

  it('names whoever agreed to the consent in force, looked up by the consent’s user', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(
      view({ state: 'on', settings: ON_SETTINGS, consent: { userId: 'user_priya' } })
    );

    const body = await json(await get());

    expect(mockDb.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user_priya' },
      select: { name: true },
    });
    expect(body.data?.agreedBy).toBe('Priya Nair');
  });

  it('answers agreedBy null with no consent, without asking for a user', async () => {
    actingAs(ORG_OWNER_ROLE);

    const body = await json(await get());

    expect(body.data?.agreedBy).toBeNull();
    expect(mockDb.user.findUnique).not.toHaveBeenCalled();
  });

  it('keeps who agreed from an API-key session: no name and no user id, the settings and text still read', async () => {
    actingAs(ORG_OWNER_ROLE);
    apiKey.on = true;
    mockTopUpView.mockResolvedValue(
      view({ state: 'on', settings: ON_SETTINGS, consent: { userId: 'user_priya' } })
    );
    try {
      const body = await json(await get());

      expect(body.data?.agreedBy).toBeNull();
      expect(JSON.stringify(body.data)).not.toContain('user_priya');
      expect(JSON.stringify(body.data)).not.toContain('Priya Nair');
      expect(body.data?.mayChange).toBe(false);
      expect(body.data?.state).toBe('on');
    } finally {
      apiKey.on = false;
    }
  });

  it('answers agreedBy null when the agreeing account has been erased since', async () => {
    actingAs(ORG_OWNER_ROLE);
    mockTopUpView.mockResolvedValue(
      view({ state: 'on', settings: ON_SETTINGS, consent: { userId: null } })
    );

    const body = await json(await get());

    expect(body.data?.agreedBy).toBeNull();
  });
});

describe('an app answer that admits an ADMIN (t-1225)', () => {
  beforeEach(() => {
    setWhoMayBuy((buyer) => ownerMayBuy(buyer) || buyer.orgRole === ORG_ADMIN_ROLE);
  });
  afterEach(() => {
    billingBuyerSlot().answer = null;
  });

  it('admits the ADMIN to read, set and turn off automatic top-up', async () => {
    actingAs(ORG_ADMIN_ROLE);

    expect((await get()).status).toBe(200);
    expect(mockTopUpView).toHaveBeenCalledWith(ORG);
    expect((await put(BODY)).status).toBe(200);
    expect(mockSetTopUp).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG, userId: USER_ID })
    );
    expect((await del()).status).toBe(200);
    expect(mockTurnOff).toHaveBeenCalledWith(ORG);
  });
});
