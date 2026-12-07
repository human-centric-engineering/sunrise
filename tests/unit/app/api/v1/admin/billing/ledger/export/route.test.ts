/**
 * Unit Tests: GET /api/v1/admin/billing/ledger/export (§144 t-1222)
 *
 * Real `withAdminAuth`, the query schema, the CSV writer and the refusal;
 * `ledgerExportPages` is mocked (its own test runs it against a ledger), the
 * audit logger is a spy.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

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

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/plans')>()),
  aiCharging: mockAiCharging,
}));

const mockPages = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger-export', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/ledger-export')>()),
  ledgerExportPages: mockPages,
}));

const mockAudit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: mockAudit }));

const mockLimiter = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock('@/lib/security/rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/security/rate-limit')>()),
  exportLimiter: mockLimiter,
}));

import { GET } from '@/app/api/v1/admin/billing/ledger/export/route';
import { createMockAuthSession } from '@/tests/helpers/auth';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';

const ORG = 'cmorg00000000000000000acme';

function session(role: 'USER' | 'ADMIN', activeOrgId: string | null = INSTALL_ORG_ID) {
  const base = createMockAuthSession();
  return { ...base, session: { ...base.session, activeOrgId }, user: { ...base.user, role } };
}

const get = (query: string) =>
  GET(
    new Request(
      `http://localhost/api/v1/admin/billing/ledger/export${query}`
    ) as unknown as NextRequest,
    { params: Promise.resolve({}) }
  );

const ROW = {
  id: 'e1',
  occurredAt: new Date('2026-11-03T12:00:00.000Z'),
  createdAt: new Date('2026-11-03T12:00:00.000Z'),
  orgId: ORG,
  orgName: 'Acme',
  kind: 'USAGE',
  unit: 'credits',
  amountMicros: -5_473_000n,
  balanceAfterMicros: 1_494_527_000n,
  settledMicros: null,
  movementId: 'm1',
  part: 0,
  lotId: 'lot1',
  lotKind: 'ALLOWANCE',
  lotAmountMicros: 500_000_000n,
  lotMoneyValueMinor: 0n,
  lotCurrency: null,
  lotExpiresAt: null,
  reference: null,
  priceBookVersion: 1,
  ruleKey: 'cost_plus_markup',
  tierKey: 'standard',
  markupBps: 3000,
  usedFallback: false,
  ownKey: false,
  notCharged: null,
  lateVersion: false,
  activity: 'chat',
  reason: null,
  costLogId: 'c1',
  reversesEntryId: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  mockEnv.TENANCY_MODE = 'multi';
  mockResolveApiKey.mockResolvedValue(null);
  mockGetSession.mockResolvedValue(session('ADMIN'));
  mockAiCharging.mockReturnValue({ way: 'prepaid_unit', unit: { key: 'credits' } });
  mockLimiter.check.mockReturnValue({ success: true, limit: 10, remaining: 9, reset: 0 });
  mockPrisma.org.findUnique.mockResolvedValue({ id: INSTALL_ORG_ID });
  mockPrisma.orgMembership.findUnique.mockResolvedValue({
    role: 'OWNER',
    org: { status: 'ACTIVE' },
  });
  mockPages.mockImplementation(async function* () {
    yield [ROW];
  });
});

describe('GET /api/v1/admin/billing/ledger/export', () => {
  it('streams the CSV for every org, named for the range, and audits who, the range and all orgs', async () => {
    const res = await get('?from=2026-11-01&to=2026-12-01');
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="ledger-all-orgs-2026-11-01-to-2026-12-01-utc.csv"'
    );
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const [header, line] = text.split('\r\n');
    expect(
      header.startsWith(
        'occurred_at_utc,recorded_at_utc,entry_id,org_id,org_name,kind,unit,amount_micros'
      )
    ).toBe(true);
    expect(line).toContain(',USAGE,credits,-5473000,1494527000,');
    expect(mockPages).toHaveBeenCalledWith(
      { from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-12-01T00:00:00.000Z') },
      expect.objectContaining({ way: 'prepaid_unit' })
    );
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: expect.any(String),
        action: 'billing.ledger.export',
        entityType: 'billing_ledger',
        entityId: null,
        metadata: {
          from: '2026-11-01T00:00:00.000Z',
          to: '2026-12-01T00:00:00.000Z',
          scope: 'all_orgs',
          orgId: null,
        },
      })
    );
    expect(mockAudit.mock.calls[0][0]).not.toHaveProperty('actingOrgId');
    expect(mockLog.info).toHaveBeenCalledWith(
      'Ledger export written',
      expect.objectContaining({ rows: 1, orgId: null })
    );
  });

  it('exports one org, audited against that org', async () => {
    const res = await get(`?from=2026-11-01T00:00:00Z&to=2026-11-15T12:00:00%2B01:00&orgId=${ORG}`);
    await res.text();

    expect(res.status).toBe(200);
    expect(mockPages).toHaveBeenCalledWith(
      {
        from: new Date('2026-11-01T00:00:00.000Z'),
        to: new Date('2026-11-15T11:00:00.000Z'),
        orgId: ORG,
      },
      expect.anything()
    );
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: ORG,
        actingOrgId: ORG,
        metadata: expect.objectContaining({ scope: 'one_org', orgId: ORG }),
      })
    );
  });

  it.each([
    ['no range', ''],
    ['no to', '?from=2026-11-01'],
    ['to not after from', '?from=2026-11-01&to=2026-11-01'],
    ['a time with no zone', '?from=2026-11-01T00:00:00&to=2026-12-01'],
    ['a date that is not one', '?from=2026-13-45&to=2026-12-01'],
    ['an org id that is not one', '?from=2026-11-01&to=2026-12-01&orgId=../etc'],
  ])('refuses %s with 400, before reading or auditing', async (_name, query) => {
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(mockPages).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('refuses a user who is not a platform admin, before reading or auditing', async () => {
    mockGetSession.mockResolvedValue(session('USER'));
    const res = await get('?from=2026-11-01&to=2026-12-01');
    expect([401, 403]).toContain(res.status);
    expect(mockPages).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('refuses with no session', async () => {
    mockGetSession.mockResolvedValue(null);
    const res = await get('?from=2026-11-01&to=2026-12-01');
    expect(res.status).toBe(401);
    expect(mockPages).not.toHaveBeenCalled();
  });

  it('answers 409 ai_charging_off when the app chose no way to charge', async () => {
    mockAiCharging.mockReturnValue(null);
    const res = await get('?from=2026-11-01&to=2026-12-01');
    const body = JSON.parse(await res.text()) as { error: { details: { reason: string } } };
    expect(res.status).toBe(409);
    expect(body.error.details.reason).toBe('ai_charging_off');
    expect(mockPages).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('answers 429 past the export sub-cap, keyed on the user', async () => {
    mockLimiter.check.mockReturnValue({
      success: false,
      limit: 10,
      remaining: 0,
      reset: Date.now() + 1000,
    });
    const res = await get('?from=2026-11-01&to=2026-12-01');
    expect(res.status).toBe(429);
    expect(mockLimiter.check).toHaveBeenCalledWith(expect.stringMatching(/^export:ledger:user:/));
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('logs no completion when the stream breaks off', async () => {
    mockPages.mockImplementation(async function* () {
      yield [ROW];
      throw new Error('gone');
    });
    const res = await get('?from=2026-11-01&to=2026-12-01');
    await expect(res.text()).rejects.toThrow('gone');
    expect(mockLog.info).not.toHaveBeenCalledWith('Ledger export written', expect.anything());
  });
});
