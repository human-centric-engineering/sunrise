/**
 * Unit Tests: GET/POST /api/v1/admin/orgs/[id]/pricing-terms (§144 t-1215)
 *
 * Real `withAdminAuth`, `priceBookErrorResponse` and the term schema; the
 * `lib/billing/price-book` functions are mocked but `PriceBookError` stays
 * real. Pins: platform admin only; a term added only from the install org,
 * refused before the body is read; what is audited; each refusal's answer;
 * and that `current` carries what the terms resolve to, never the content.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { SHARED_SETTINGS_REFUSAL_CODE } from '@/lib/tenancy/shared-settings';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockGetSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/config', () => ({ auth: { api: { getSession: mockGetSession } } }));
vi.mock('next/headers', () => ({ headers: vi.fn(() => Promise.resolve(new Headers())) }));

const mockResolveApiKey = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  resolveApiKey: mockResolveApiKey,
}));

const mockPrisma = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockLogAdminAction = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: mockLogAdminAction,
}));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));

const mockLib = vi.hoisted(() => ({
  listOrgPricingTerms: vi.fn(),
  addOrgPricingTerm: vi.fn(),
  resolveOrgPricing: vi.fn(),
}));
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  ...mockLib,
}));

import { GET, POST } from '@/app/api/v1/admin/orgs/[id]/pricing-terms/route';
import { PriceBookError, type PriceBookErrorCode } from '@/lib/billing/price-book';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';
const VERSION_ID = 'cmver000000000000000aaaaa';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return {
    ...base,
    session: { ...base.session, activeOrgId },
    user: { ...base.user, role },
  };
}

const URL_FOR = (id: string) => `http://localhost/api/v1/admin/orgs/${id}/pricing-terms`;
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id = OTHER) => GET(new Request(URL_FOR(id)) as unknown as NextRequest, ctx(id));
const post = (body: unknown, id = OTHER) =>
  POST(
    new Request(URL_FOR(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    ctx(id)
  );

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message?: string; details?: Record<string, unknown> };
  };
}

const EFFECTIVE = new Date('2027-02-01T00:00:00.000Z');

const TERM = {
  id: 'cmterm00000000000000001',
  kind: 'tier',
  versionId: null,
  tierKey: 'premium',
  bps: null,
  effectiveFrom: EFFECTIVE,
  reason: 'Negotiated',
  createdAt: new Date('2026-12-06T00:00:00.000Z'),
};

const PRICING = {
  version: {
    id: VERSION_ID,
    number: 4,
    effectiveFrom: new Date('2026-06-01T00:00:00.000Z'),
    content: { microsPerUsd: { gbp: 1_000_000n }, secret: 'must-not-leak' },
  },
  lateVersion: false,
  pinned: true,
  tierKey: 'premium',
  missingTierKey: null,
  markupBps: 1500,
  markupOverridden: true,
  ownKeyFeeBps: 200,
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  mockEnv.TENANCY_MODE = 'multi';
  mockResolveApiKey.mockResolvedValue(null);
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockPrisma.org.findUnique.mockResolvedValue({ id: OTHER });
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockLib.listOrgPricingTerms.mockResolvedValue([TERM]);
  mockLib.resolveOrgPricing.mockResolvedValue(PRICING);
  mockLib.addOrgPricingTerm.mockResolvedValue(TERM);
});

describe('GET /api/v1/admin/orgs/[id]/pricing-terms', () => {
  it('lists the terms and what they resolve to, without the version’s content', async () => {
    const res = await get();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(mockLib.listOrgPricingTerms).toHaveBeenCalledWith(OTHER);
    expect(mockLib.resolveOrgPricing).toHaveBeenCalledWith(OTHER, expect.any(Date));
    expect(body.data).toMatchObject({ orgId: OTHER, mayChange: true });
    expect(body.data?.terms).toEqual([
      { ...TERM, effectiveFrom: EFFECTIVE.toISOString(), createdAt: TERM.createdAt.toISOString() },
    ]);
    expect(body.data?.current).toEqual({
      versionId: VERSION_ID,
      versionNumber: 4,
      pinned: true,
      lateVersion: false,
      tierKey: 'premium',
      missingTierKey: null,
      markupBps: 1500,
      markupOverridden: true,
      ownKeyFeeBps: 200,
    });
    expect(JSON.stringify(body)).not.toContain('must-not-leak');
  });

  it('says current is null when no version is published', async () => {
    mockLib.resolveOrgPricing.mockResolvedValue(null);

    const body = await json(await get());

    expect(body.data?.current).toBeNull();
    expect(body.data?.terms).toHaveLength(1);
  });

  it.each<[PriceBookErrorCode, number, Record<string, unknown> | undefined]>([
    ['AI_CHARGING_OFF', 409, { reason: 'ai_charging_off' }],
    ['ORG_NOT_FOUND', 404, undefined],
  ])('answers %s with %i', async (code, status, details) => {
    mockLib.listOrgPricingTerms.mockRejectedValue(new PriceBookError(code, `said ${code}`));

    const res = await get();

    expect(res.status).toBe(status);
    expect((await json(res)).error?.details).toEqual(details);
  });

  it('refuses an org id that is not a cuid before reading', async () => {
    const res = await get('nope!');

    expect(res.status).toBe(400);
    expect(mockLib.listOrgPricingTerms).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await get();

    expect([401, 403]).toContain(res.status);
    expect(mockLib.listOrgPricingTerms).not.toHaveBeenCalled();
    expect(mockLib.resolveOrgPricing).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/admin/orgs/[id]/pricing-terms', () => {
  it.each<[string, Record<string, unknown>, Record<string, unknown>, unknown]>([
    [
      'a tier',
      { kind: 'tier', tierKey: 'premium', reason: ' Negotiated ' },
      { kind: 'tier', tierKey: 'premium', reason: 'Negotiated' },
      'premium',
    ],
    [
      'a version pin',
      { kind: 'version_pin', versionId: VERSION_ID, reason: 'Grandfathered' },
      { kind: 'version_pin', versionId: VERSION_ID, reason: 'Grandfathered' },
      VERSION_ID,
    ],
    [
      'a markup override',
      { kind: 'markup_override', bps: 1500, reason: 'Deal' },
      { kind: 'markup_override', bps: 1500, reason: 'Deal' },
      1500,
    ],
    [
      'an own-key fee cleared with null',
      { kind: 'own_key_fee', bps: null, reason: 'Waived' },
      { kind: 'own_key_fee', bps: null, reason: 'Waived' },
      null,
    ],
  ])('adds %s with 201 and audits it against the org', async (_label, body, parsed, to) => {
    const kind = String(body.kind);
    mockLib.addOrgPricingTerm.mockResolvedValue({
      ...TERM,
      kind,
      tierKey: kind === 'tier' ? 'premium' : null,
      versionId: kind === 'version_pin' ? VERSION_ID : null,
      bps: to !== null && typeof to === 'number' ? to : null,
    });

    const res = await post(body);
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(mockLib.addOrgPricingTerm).toHaveBeenCalledWith(OTHER, parsed);
    expect(out.data?.term).toMatchObject({ id: TERM.id, kind });
    expect(out.data?.current).toMatchObject({ versionId: VERSION_ID, markupBps: 1500 });
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'org.pricing_term.add',
        entityType: 'org',
        entityId: OTHER,
        actingOrgId: OTHER,
        metadata: {
          termId: TERM.id,
          kind,
          value: to,
          effectiveFrom: EFFECTIVE.toISOString(),
          reason: TERM.reason,
        },
      })
    );
  });

  it('passes a parsed effectiveFrom date to the lib', async () => {
    await post({ kind: 'tier', tierKey: 'premium', reason: 'r', effectiveFrom: EFFECTIVE });

    expect(mockLib.addOrgPricingTerm).toHaveBeenCalledWith(
      OTHER,
      expect.objectContaining({ effectiveFrom: EFFECTIVE })
    );
  });

  it('answers with null current when no version is published', async () => {
    mockLib.resolveOrgPricing.mockResolvedValue(null);

    const out = await json(await post({ kind: 'tier', tierKey: 'premium', reason: 'r' }));

    expect(out.data?.current).toBeNull();
  });

  it('still answers 201 for a written term when resolving what it adds up to fails, so a retry does not add it twice', async () => {
    mockLib.resolveOrgPricing.mockRejectedValueOnce(new Error('content does not parse'));

    const res = await post({ kind: 'tier', tierKey: 'premium', reason: 'r' });
    const out = await json(res);

    expect(res.status).toBe(201);
    expect(out.data?.term).toMatchObject({ id: TERM.id });
    expect(out.data?.current).toBeNull();
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLog.error).toHaveBeenCalledWith(
      'Org pricing terms could not be resolved after adding one',
      expect.objectContaining({ orgId: OTHER, error: 'content does not parse' })
    );
  });

  it('refuses a platform admin switched into a customer org before reading the body, with no audit row', async () => {
    registerForkAdmittingOrgOwners();
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    const res = await post('not json at all');
    const out = await json(res);

    expect(res.status).toBe(403);
    expect(out.error?.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
    expect(mockLib.addOrgPricingTerm).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin and never calls the lib', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await post({ kind: 'tier', tierKey: 'premium', reason: 'r' });

    expect([401, 403]).toContain(res.status);
    expect(mockLib.addOrgPricingTerm).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown kind', { kind: 'discount', bps: 1, reason: 'r' }],
    ['bps over the cap', { kind: 'markup_override', bps: 100001, reason: 'r' }],
    ['negative bps', { kind: 'own_key_fee', bps: -1, reason: 'r' }],
    ['fractional bps', { kind: 'markup_override', bps: 1.5, reason: 'r' }],
    ['no reason', { kind: 'tier', tierKey: 'premium' }],
    ['a blank reason', { kind: 'tier', tierKey: 'premium', reason: '  ' }],
    ['a field of another kind', { kind: 'tier', tierKey: 'premium', bps: 5, reason: 'r' }],
    ['a pin that is not a cuid', { kind: 'version_pin', versionId: 'nope!', reason: 'r' }],
    ['a tier key with capitals', { kind: 'tier', tierKey: 'Premium', reason: 'r' }],
  ])('refuses %s with 400 and does not call the lib', async (_label, body) => {
    const res = await post(body);

    expect(res.status).toBe(400);
    expect((await json(res)).error?.code).toBe('VALIDATION_ERROR');
    expect(mockLib.addOrgPricingTerm).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each<[PriceBookErrorCode, number, string, Record<string, unknown> | undefined]>([
    ['AI_CHARGING_OFF', 409, 'CONFLICT', { reason: 'ai_charging_off' }],
    ['NOT_FOUND', 404, 'NOT_FOUND', undefined],
    ['ORG_NOT_FOUND', 404, 'NOT_FOUND', undefined],
    ['CONFLICT', 409, 'CONFLICT', { reason: 'conflict' }],
  ])('answers %s with %i and writes no audit row', async (code, status, errorCode, details) => {
    mockLib.addOrgPricingTerm.mockRejectedValue(new PriceBookError(code, `said ${code}`));

    const res = await post({ kind: 'tier', tierKey: 'premium', reason: 'r' });
    const out = await json(res);

    expect(res.status).toBe(status);
    expect(out.error?.code).toBe(errorCode);
    expect(out.error?.details).toEqual(details);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('answers INVALID with 400 VALIDATION_ERROR naming the issues, and writes no audit row', async () => {
    const issues = [{ path: 'effectiveFrom', message: 'A term cannot take effect before now' }];
    mockLib.addOrgPricingTerm.mockRejectedValue(new PriceBookError('INVALID', 'Bad term', issues));

    const res = await post({ kind: 'tier', tierKey: 'premium', reason: 'r' });
    const out = await json(res);

    expect(res.status).toBe(400);
    expect(out.error?.code).toBe('VALIDATION_ERROR');
    expect(out.error?.details).toEqual({ errors: issues });
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('lets any other failure through to the error handler', async () => {
    mockLib.addOrgPricingTerm.mockRejectedValue(new Error('database down'));

    expect((await post({ kind: 'tier', tierKey: 'premium', reason: 'r' })).status).toBe(500);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});
