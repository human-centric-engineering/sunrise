/**
 * Unit Tests: the price book routes (§144 t-1215)
 *
 * GET/POST /api/v1/admin/billing/price-book
 * GET/PATCH/DELETE /api/v1/admin/billing/price-book/[id]
 * POST /api/v1/admin/billing/price-book/[id]/publish
 *
 * Real `withAdminAuth`, `priceBookErrorResponse` and the request schemas; the
 * `lib/billing/price-book` functions are mocked (what they write is pinned in
 * `tests/unit/lib/billing/price-book.test.ts`) but `PriceBookError` stays real.
 * Pins: platform admin only; every write refused from a customer's org before
 * the body is read and without an audit row; what each write audits; each
 * `PriceBookError` code's answer; and bodies refused before the lib is called.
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
  listPriceBookVersions: vi.fn(),
  getPriceBookVersion: vi.fn(),
  createPriceBookDraft: vi.fn(),
  updatePriceBookDraft: vi.fn(),
  deletePriceBookDraft: vi.fn(),
  publishPriceBookDraft: vi.fn(),
}));
vi.mock('@/lib/billing/price-book', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book')>()),
  ...mockLib,
}));

const mockStaff = vi.hoisted(() => ({
  staffPriceBookVersions: vi.fn(),
  staffChargingView: vi.fn(),
  requireChargingForStaff: vi.fn(),
  draftPublishProblems: vi.fn(),
  modelsWithoutRateIn: vi.fn(),
}));
// What the staff page reads is pinned in `tests/unit/lib/billing/price-book-routes.test.ts`;
// the guard options and the install-org refusal stay real.
vi.mock('@/lib/billing/price-book-routes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/price-book-routes')>()),
  ...mockStaff,
}));

import { GET as LIST, POST as CREATE } from '@/app/api/v1/admin/billing/price-book/route';
import { GET as GET_ONE, PATCH, DELETE } from '@/app/api/v1/admin/billing/price-book/[id]/route';
import { POST as PUBLISH } from '@/app/api/v1/admin/billing/price-book/[id]/publish/route';
import { PriceBookError, type PriceBookErrorCode } from '@/lib/billing/price-book';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import { registerForkAdmittingOrgOwners } from '@/tests/helpers/fork-admits-org-owners';

const OTHER = 'cmorg000000000000000other';
const VERSION_ID = 'cmver000000000000000aaaaa';
const SOURCE_ID = 'cmver000000000000000bbbbb';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return {
    ...base,
    session: { ...base.session, activeOrgId },
    user: { ...base.user, role },
  };
}

const BASE = 'http://localhost/api/v1/admin/billing/price-book';
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

function req(url: string, method: string, body?: unknown): NextRequest {
  return new Request(url, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }) as unknown as NextRequest;
}

const list = () => LIST(req(BASE, 'GET'));
const create = () => CREATE(req(BASE, 'POST'));
const getOne = (id = VERSION_ID) => GET_ONE(req(`${BASE}/${id}`, 'GET'), ctx(id));
const patch = (body: unknown, id = VERSION_ID) =>
  PATCH(req(`${BASE}/${id}`, 'PATCH', body), ctx(id));
const del = (id = VERSION_ID) => DELETE(req(`${BASE}/${id}`, 'DELETE'), ctx(id));
const publish = (body: unknown, id = VERSION_ID) =>
  PUBLISH(req(`${BASE}/${id}/publish`, 'POST', body), ctx(id));

async function json(res: Response) {
  return JSON.parse(await res.text()) as {
    success: boolean;
    data?: Record<string, unknown>;
    error?: { code: string; message?: string; details?: Record<string, unknown> };
  };
}

/** A draft's content as it travels over the API: every amount a decimal string. */
const WIRE_CONTENT = {
  microsPerUsd: { gbp: '1000000' },
  tiers: [{ key: 'standard', label: 'Standard', markupBps: 2000 }],
  defaultTier: 'standard',
  fallbackMarkupBps: null,
  ownKeyFeeBps: null,
  tokenRates: {},
  packs: [],
  planAllowances: {},
  unitValue: {},
};

const DRAFT = { id: VERSION_ID, status: 'DRAFT', number: null, note: null, content: WIRE_CONTENT };

const CHARGING = { way: 'prepaid_unit', rule: 'per_native_token' };
const CHARGING_VIEW = {
  way: 'prepaid_unit',
  unit: { singular: 'credit', plural: 'credits' },
  currencies: ['gbp'],
  rule: 'per_native_token',
  ownKeyFee: false,
  plans: [{ key: 'pro', label: 'Pro' }],
};

type Write = {
  name: string;
  call: (body?: unknown) => Promise<Response>;
  libFn: ReturnType<typeof vi.fn>;
  /** A body that passes validation, where the route reads one. */
  body?: unknown;
};

const WRITES: Write[] = [
  { name: 'POST create draft', call: () => create(), libFn: mockLib.createPriceBookDraft },
  {
    name: 'PATCH draft',
    call: (b) => patch(b),
    libFn: mockLib.updatePriceBookDraft,
    body: { note: 'x' },
  },
  { name: 'DELETE draft', call: () => del(), libFn: mockLib.deletePriceBookDraft },
  {
    name: 'POST publish',
    call: (b) => publish(b),
    libFn: mockLib.publishPriceBookDraft,
    body: { note: 'Launch' },
  },
];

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
  mockLib.listPriceBookVersions.mockResolvedValue([]);
  mockStaff.staffPriceBookVersions.mockImplementation(async (versions: unknown) => versions);
  mockStaff.requireChargingForStaff.mockReturnValue(CHARGING);
  mockStaff.staffChargingView.mockReturnValue(CHARGING_VIEW);
  mockStaff.draftPublishProblems.mockResolvedValue([]);
  mockStaff.modelsWithoutRateIn.mockResolvedValue(null);
  mockLib.getPriceBookVersion.mockResolvedValue(DRAFT);
  mockLib.createPriceBookDraft.mockResolvedValue({ draft: DRAFT, copiedFromId: SOURCE_ID });
  mockLib.updatePriceBookDraft.mockResolvedValue({
    draft: DRAFT,
    changedFields: ['tiers'],
    noteChanged: false,
  });
  mockLib.deletePriceBookDraft.mockResolvedValue(undefined);
  mockLib.publishPriceBookDraft.mockResolvedValue({
    ...DRAFT,
    status: 'PUBLISHED',
    number: 3,
    note: 'Launch',
    effectiveFrom: new Date('2027-01-01T00:00:00.000Z'),
  });
});

describe('GET /api/v1/admin/billing/price-book', () => {
  it('lists the versions and says this caller may change them', async () => {
    mockLib.listPriceBookVersions.mockResolvedValue([
      { id: VERSION_ID, status: 'DRAFT', number: null },
      { id: SOURCE_ID, status: 'PUBLISHED', number: 2 },
    ]);

    const res = await list();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data?.mayChange).toBe(true);
    expect(body.data?.versions).toEqual([
      { id: VERSION_ID, status: 'DRAFT', number: null },
      { id: SOURCE_ID, status: 'PUBLISHED', number: 2 },
    ]);
  });

  it('answers the enriched versions, and how the app charges, built from the app’s choice', async () => {
    const raw = [{ id: VERSION_ID, status: 'DRAFT', number: null }];
    const enriched = [{ ...raw[0], pinnedOrgs: 0, publishedByName: null, startedByName: 'Ada' }];
    mockLib.listPriceBookVersions.mockResolvedValue(raw);
    mockStaff.staffPriceBookVersions.mockResolvedValue(enriched);

    const res = await list();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(mockStaff.staffPriceBookVersions).toHaveBeenCalledWith(raw);
    expect(body.data?.versions).toEqual(enriched);
    expect(mockStaff.staffChargingView).toHaveBeenCalledWith(CHARGING);
    expect(body.data?.charging).toEqual(CHARGING_VIEW);
  });

  it('answers 409 ai_charging_off from the charging check, naming the reason', async () => {
    mockStaff.requireChargingForStaff.mockImplementation(() => {
      throw new PriceBookError('AI_CHARGING_OFF', 'Charging is off');
    });

    const res = await list();
    const body = await json(res);

    expect(res.status).toBe(409);
    expect(body.error?.code).toBe('CONFLICT');
    expect(body.error?.details).toEqual({ reason: 'ai_charging_off' });
    expect(mockStaff.staffChargingView).not.toHaveBeenCalled();
  });

  it('answers 409 ai_charging_off while the app has not chosen a way to charge', async () => {
    mockLib.listPriceBookVersions.mockRejectedValue(
      new PriceBookError('AI_CHARGING_OFF', 'Charging is off')
    );

    const res = await list();
    const body = await json(res);

    expect(res.status).toBe(409);
    expect(body.error?.details).toEqual({ reason: 'ai_charging_off' });
  });

  it('lets any other failure through to the error handler', async () => {
    mockLib.listPriceBookVersions.mockRejectedValue(new Error('database down'));

    expect((await list()).status).toBe(500);
  });

  it('refuses a user who is not a platform admin without reading the versions', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await list();

    expect([401, 403]).toContain(res.status);
    expect(mockLib.listPriceBookVersions).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/admin/billing/price-book/[id]', () => {
  it('returns the version asked for, content included', async () => {
    const res = await getOne();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(mockLib.getPriceBookVersion).toHaveBeenCalledWith(VERSION_ID);
    expect(body.data).toMatchObject({ id: VERSION_ID, content: WIRE_CONTENT });
  });

  it('answers a published version with no publish problems and no unrated models, asking for neither', async () => {
    mockLib.getPriceBookVersion.mockResolvedValue({
      ...DRAFT,
      status: 'PUBLISHED',
      number: 2,
    });

    const res = await getOne();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ id: VERSION_ID, status: 'PUBLISHED' });
    expect(body.data).toHaveProperty('publishProblems', null);
    expect(body.data).toHaveProperty('modelsWithoutRate', null);
    expect(mockStaff.draftPublishProblems).not.toHaveBeenCalled();
    expect(mockStaff.modelsWithoutRateIn).not.toHaveBeenCalled();
  });

  it('answers a draft with what publishing would refuse and the models it has no rate for', async () => {
    const problems = [{ path: 'defaultTier', message: 'Name the tier' }];
    mockStaff.draftPublishProblems.mockResolvedValue(problems);
    mockStaff.modelsWithoutRateIn.mockResolvedValue(['claude-x']);

    const res = await getOne();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(mockStaff.draftPublishProblems).toHaveBeenCalledWith(VERSION_ID, WIRE_CONTENT, CHARGING);
    expect(mockStaff.modelsWithoutRateIn).toHaveBeenCalledWith(WIRE_CONTENT, CHARGING);
    expect(body.data).toMatchObject({
      id: VERSION_ID,
      content: WIRE_CONTENT,
      publishProblems: problems,
      modelsWithoutRate: ['claude-x'],
    });
  });

  it('answers a draft’s modelsWithoutRate as null when the app does not price by token rates', async () => {
    mockStaff.modelsWithoutRateIn.mockResolvedValue(null);

    const body = await json(await getOne());

    expect(body.data).toHaveProperty('modelsWithoutRate', null);
    expect(body.data).toHaveProperty('publishProblems', []);
  });

  it('answers 409 ai_charging_off for a draft when charging has been switched off', async () => {
    mockStaff.requireChargingForStaff.mockImplementation(() => {
      throw new PriceBookError('AI_CHARGING_OFF', 'Charging is off');
    });

    const res = await getOne();

    expect(res.status).toBe(409);
    expect((await json(res)).error?.details).toEqual({ reason: 'ai_charging_off' });
    expect(mockStaff.draftPublishProblems).not.toHaveBeenCalled();
  });

  it('is a 404 for a version that does not exist, with no details.reason', async () => {
    mockLib.getPriceBookVersion.mockRejectedValue(new PriceBookError('NOT_FOUND', 'gone'));

    const res = await getOne();
    const body = await json(res);

    expect(res.status).toBe(404);
    expect(body.error?.code).toBe('NOT_FOUND');
    expect(body.error?.details).toBeUndefined();
  });

  it('refuses an id that is not a cuid before reading', async () => {
    const res = await getOne('not-an-id!');

    expect(res.status).toBe(400);
    expect(mockLib.getPriceBookVersion).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await getOne();

    expect([401, 403]).toContain(res.status);
    expect(mockLib.getPriceBookVersion).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/admin/billing/price-book', () => {
  it('starts the draft with 201 and audits it, naming the version it copied', async () => {
    const res = await create();
    const body = await json(res);

    expect(res.status).toBe(201);
    expect(body.data).toMatchObject({ id: VERSION_ID, status: 'DRAFT' });
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'billing.price_book.draft_create',
        entityType: 'price_book_version',
        entityId: VERSION_ID,
        actingOrgId: null,
        metadata: { copiedFromId: SOURCE_ID },
      })
    );
  });

  it('audits a null copiedFromId when there was no version to copy', async () => {
    mockLib.createPriceBookDraft.mockResolvedValue({ draft: DRAFT, copiedFromId: null });

    await create();

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { copiedFromId: null } })
    );
  });
});

describe('PATCH /api/v1/admin/billing/price-book/[id]', () => {
  it('parses the content (amounts to bigint), trims the note, and audits the changed fields', async () => {
    const res = await patch({ content: WIRE_CONTENT, note: '  tweak  ' });

    expect(res.status).toBe(200);
    expect(mockLib.updatePriceBookDraft).toHaveBeenCalledWith(
      VERSION_ID,
      expect.objectContaining({
        note: 'tweak',
        content: expect.objectContaining({ microsPerUsd: { gbp: 1_000_000n } }),
      })
    );
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'billing.price_book.draft_update',
        entityType: 'price_book_version',
        entityId: VERSION_ID,
        actingOrgId: null,
        metadata: { changedFields: ['tiers'], noteChanged: false },
      })
    );
  });

  it('audits a note-only change', async () => {
    mockLib.updatePriceBookDraft.mockResolvedValue({
      draft: DRAFT,
      changedFields: [],
      noteChanged: true,
    });

    await patch({ note: 'new note' });

    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'billing.price_book.draft_update',
        metadata: { changedFields: [], noteChanged: true },
      })
    );
  });

  it('writes no audit row when nothing changed', async () => {
    mockLib.updatePriceBookDraft.mockResolvedValue({
      draft: DRAFT,
      changedFields: [],
      noteChanged: false,
    });

    const res = await patch({ content: WIRE_CONTENT });

    expect(res.status).toBe(200);
    expect(mockLib.updatePriceBookDraft).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an amount that is a JSON number',
      { content: { ...WIRE_CONTENT, microsPerUsd: { gbp: 1000000 } } },
    ],
    ['an empty body', {}],
    ['an unknown field', { note: 'x', extra: true }],
    ['a note over 2000 characters', { note: 'x'.repeat(2001) }],
    ['a basis-point rate over the cap', { content: { ...WIRE_CONTENT, ownKeyFeeBps: 100001 } }],
  ])('refuses %s with 400 and does not call the lib', async (_label, body) => {
    const res = await patch(body);

    expect(res.status).toBe(400);
    expect((await json(res)).error?.code).toBe('VALIDATION_ERROR');
    expect(mockLib.updatePriceBookDraft).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/v1/admin/billing/price-book/[id]', () => {
  it('deletes the draft and audits it', async () => {
    const res = await del();
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(mockLib.deletePriceBookDraft).toHaveBeenCalledWith(VERSION_ID);
    expect(body.data).toEqual({ id: VERSION_ID, deleted: true });
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'billing.price_book.draft_delete',
        entityType: 'price_book_version',
        entityId: VERSION_ID,
        actingOrgId: null,
      })
    );
  });
});

describe('POST /api/v1/admin/billing/price-book/[id]/publish', () => {
  it('publishes with the session user as publisher and audits version, date and note', async () => {
    const res = await publish({ note: '  Launch  ', effectiveFrom: '2027-01-01T00:00:00.000Z' });
    const body = await json(res);

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ id: VERSION_ID, status: 'PUBLISHED', number: 3 });
    expect(mockLib.publishPriceBookDraft).toHaveBeenCalledWith(
      VERSION_ID,
      { note: 'Launch', effectiveFrom: new Date('2027-01-01T00:00:00.000Z') },
      createMockAuthSession().user.id
    );
    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: createMockAuthSession().user.id,
        action: 'billing.price_book.publish',
        entityType: 'price_book_version',
        entityId: VERSION_ID,
        entityName: 'Version 3',
        actingOrgId: null,
        metadata: {
          number: 3,
          effectiveFrom: '2027-01-01T00:00:00.000Z',
          note: 'Launch',
        },
      })
    );
  });

  it.each([
    ['no note', {}],
    ['a blank note', { note: '   ' }],
    ['an unknown field', { note: 'x', extra: 1 }],
    ['an effectiveFrom that is not a date', { note: 'x', effectiveFrom: 'soon' }],
  ])('refuses %s with 400 and does not call the lib', async (_label, body) => {
    const res = await publish(body);

    expect(res.status).toBe(400);
    expect(mockLib.publishPriceBookDraft).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});

describe.each(WRITES)('$name', ({ call, libFn, body }) => {
  it('refuses a user who is not a platform admin and never calls the lib', async () => {
    mockGetSession.mockResolvedValue(session('USER'));

    const res = await call(body);

    expect([401, 403]).toContain(res.status);
    expect(libFn).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('refuses a platform admin switched into a customer org before reading the body, with no audit row', async () => {
    registerForkAdmittingOrgOwners();
    mockGetSession.mockResolvedValue(session('ADMIN', OTHER));

    // A body that is not JSON: the 403 must come before it is read.
    const res = await call('not json at all');
    const out = await json(res);

    expect(res.status).toBe(403);
    expect(out.error?.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
    expect(libFn).not.toHaveBeenCalled();
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it.each<[PriceBookErrorCode, number, string, Record<string, unknown> | undefined]>([
    ['AI_CHARGING_OFF', 409, 'CONFLICT', { reason: 'ai_charging_off' }],
    ['DRAFT_EXISTS', 409, 'CONFLICT', { reason: 'draft_exists' }],
    ['NOT_A_DRAFT', 409, 'CONFLICT', { reason: 'not_a_draft' }],
    ['CONFLICT', 409, 'CONFLICT', { reason: 'conflict' }],
    ['NOT_FOUND', 404, 'NOT_FOUND', undefined],
    ['ORG_NOT_FOUND', 404, 'NOT_FOUND', undefined],
  ])('answers %s with %i and writes no audit row', async (code, status, errorCode, details) => {
    libFn.mockRejectedValue(new PriceBookError(code, `said ${code}`));

    const res = await call(body);
    const out = await json(res);

    expect(res.status).toBe(status);
    expect(out.error?.code).toBe(errorCode);
    expect(out.error?.message).toBe(`said ${code}`);
    expect(out.error?.details).toEqual(details);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('answers INVALID with 400 VALIDATION_ERROR naming the issues, and writes no audit row', async () => {
    const issues = [
      { path: 'tiers.0.key', message: 'Listed twice' },
      { path: 'defaultTier', message: 'Not a tier' },
    ];
    libFn.mockRejectedValue(new PriceBookError('INVALID', 'Cannot publish', issues));

    const res = await call(body);
    const out = await json(res);

    expect(res.status).toBe(400);
    expect(out.error?.code).toBe('VALIDATION_ERROR');
    expect(out.error?.details).toEqual({ errors: issues });
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });

  it('lets any other failure through to the error handler with no audit row', async () => {
    libFn.mockRejectedValue(new Error('database down'));

    const res = await call(body);

    expect(res.status).toBe(500);
    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});
