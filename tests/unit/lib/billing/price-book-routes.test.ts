/**
 * Unit Tests: what the price book routes share (§144 t-1215, t-1223)
 *
 * `lib/billing/price-book-routes.ts`. Prisma, the app's registration
 * (`aiCharging`, `registeredPlans`) and the tenancy scope are mocked; the
 * real `checkPriceBookForPublish` and content schema run. Pins: the install
 * org refusal; the pin count (each org's latest pin only); the list's
 * enrichment in a fixed number of queries; which models count as in use; and
 * what publishing the draft would refuse.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { APIError } from '@/lib/api/errors';
import type { AiCharging } from '@/lib/billing/ai-charging';
import { SHARED_SETTINGS_REFUSAL_CODE } from '@/lib/tenancy/shared-settings';

const mockPrisma = vi.hoisted(() => ({
  orgPricingTerm: { findMany: vi.fn() },
  user: { findMany: vi.fn() },
  aiAdminAuditLog: { findFirst: vi.fn() },
  aiCostLog: { groupBy: vi.fn() },
  aiAgent: { findMany: vi.fn() },
  aiProviderConfig: { findMany: vi.fn() },
  priceBookVersion: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

const mockPlans = vi.hoisted(() => ({ aiCharging: vi.fn(), registeredPlans: vi.fn() }));
vi.mock('@/lib/billing/plans', () => mockPlans);

vi.mock('@/lib/tenancy/context', () => ({
  runAsSystem: vi.fn(async (_why: string, fn: () => unknown) => fn()),
}));

const mockMayChange = vi.hoisted(() => vi.fn());
vi.mock('@/lib/tenancy/shared-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/shared-settings')>()),
  mayChangeOrgCommercialSettings: mockMayChange,
}));

import {
  draftPublishProblems,
  modelsInUse,
  modelsWithoutRateIn,
  pinnedOrgCounts,
  refuseChargingWriteOutsideInstallOrg,
  requireChargingForStaff,
  staffChargingView,
  staffPriceBookVersions,
} from '@/lib/billing/price-book-routes';
import { PriceBookError, type PriceBookVersionSummary } from '@/lib/billing/price-book';

const NOW = new Date('2027-06-01T12:00:00.000Z');

function charging(over: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'per_native_token',
    reserveMicros: 0n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    ...over,
  };
}

function summary(over: Partial<PriceBookVersionSummary>): PriceBookVersionSummary {
  return {
    id: 'v1',
    number: 1,
    status: 'PUBLISHED',
    effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    note: null,
    publishedAt: new Date('2026-01-01T00:00:00.000Z'),
    publishedById: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...over,
  };
}

/** A draft's content as stored: every amount a decimal string. */
function validContent(over: Record<string, unknown> = {}) {
  return {
    microsPerUsd: { unit: '1000000', gbp: '1000000' },
    tiers: [{ key: 'standard', label: 'Standard', markupBps: 2000 }],
    defaultTier: 'standard',
    fallbackMarkupBps: null,
    ownKeyFeeBps: null,
    tokenRates: {},
    packs: [],
    planAllowances: {},
    unitValue: { gbp: '40000' },
    ...over,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mockMayChange.mockReturnValue(true);
  mockPlans.aiCharging.mockReturnValue(charging());
  mockPlans.registeredPlans.mockReturnValue([]);
  mockPrisma.orgPricingTerm.findMany.mockResolvedValue([]);
  mockPrisma.user.findMany.mockResolvedValue([]);
  mockPrisma.aiAdminAuditLog.findFirst.mockResolvedValue(null);
  mockPrisma.aiCostLog.groupBy.mockResolvedValue([]);
  mockPrisma.aiAgent.findMany.mockResolvedValue([]);
  mockPrisma.aiProviderConfig.findMany.mockResolvedValue([]);
  mockPrisma.priceBookVersion.findMany.mockResolvedValue([]);
});

describe('refuseChargingWriteOutsideInstallOrg', () => {
  it('lets a caller who may change commercial settings through, asking with its credential', () => {
    expect(() => refuseChargingWriteOutsideInstallOrg('session')).not.toThrow();
    expect(mockMayChange).toHaveBeenCalledWith('session');
  });

  it('refuses any other caller with a 403 naming the shared-settings reason', () => {
    mockMayChange.mockReturnValue(false);

    let thrown: unknown;
    try {
      refuseChargingWriteOutsideInstallOrg('api-key');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(APIError);
    const refusal = thrown as APIError;
    expect(refusal.status).toBe(403);
    expect(refusal.code).toBe('FORBIDDEN');
    expect(refusal.details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
    expect(refusal.message).toMatch(/install organisation/);
  });
});

describe('requireChargingForStaff', () => {
  it('answers the app’s choice', () => {
    const chosen = charging({ rule: 'cost_plus_markup' });
    mockPlans.aiCharging.mockReturnValue(chosen);

    expect(requireChargingForStaff()).toBe(chosen);
  });

  it('throws AI_CHARGING_OFF while the app does not charge for AI use', () => {
    mockPlans.aiCharging.mockReturnValue(null);

    let thrown: unknown;
    try {
      requireChargingForStaff();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(PriceBookError);
    expect((thrown as PriceBookError).code).toBe('AI_CHARGING_OFF');
    expect((thrown as PriceBookError).message).toBe(
      'AI charging is off: the app does not charge for AI use (setAiCharging() in lib/app/billing.ts)'
    );
  });
});

describe('staffChargingView', () => {
  it('names the unit, currencies, rule and own-key fee, and lists every plan by key and label only', () => {
    mockPlans.registeredPlans.mockReturnValue([
      { key: 'free', label: 'Free', priceLookupKey: null, secret: 'x' },
      { key: 'pro', label: 'Pro', priceLookupKey: 'lk_pro' },
    ]);

    const view = staffChargingView(
      charging({ currencies: ['gbp', 'usd'], ownKeyFee: true, rule: 'per_native_token' })
    );

    expect(view).toEqual({
      unit: { singular: 'credit', plural: 'credits' },
      currencies: ['gbp', 'usd'],
      rule: 'per_native_token',
      ownKeyFee: true,
      plans: [
        { key: 'free', label: 'Free' },
        { key: 'pro', label: 'Pro' },
      ],
    });
  });

  it('drops the unit’s key', () => {
    expect(staffChargingView(charging()).unit).toEqual({ singular: 'credit', plural: 'credits' });
    expect(staffChargingView(charging()).unit).not.toHaveProperty('key');
  });

  it('copies the currencies rather than sharing the frozen list', () => {
    const source = charging({ currencies: ['gbp'] });
    const view = staffChargingView(source);
    expect(view.currencies).toEqual(['gbp']);
    expect(view.currencies).not.toBe(source.currencies);
  });
});

describe('pinnedOrgCounts', () => {
  it('asks for pins dated at or before now, newest first, in one query', async () => {
    await pinnedOrgCounts(NOW);

    expect(mockPrisma.orgPricingTerm.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.orgPricingTerm.findMany).toHaveBeenCalledWith({
      where: { kind: 'VERSION_PIN', effectiveFrom: { lte: NOW } },
      orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { orgId: true, versionId: true },
    });
  });

  it('counts only each org’s latest pin, so a superseded pin holds nobody', async () => {
    mockPrisma.orgPricingTerm.findMany.mockResolvedValue([
      { orgId: 'org-a', versionId: 'v2' }, // latest for A
      { orgId: 'org-b', versionId: 'v2' },
      { orgId: 'org-a', versionId: 'v1' }, // A's older pin
      { orgId: 'org-c', versionId: 'v1' },
    ]);

    const counts = await pinnedOrgCounts(NOW);

    expect(Object.fromEntries(counts)).toEqual({ v2: 2, v1: 1 });
  });

  it('removes an org whose latest pin is back to no version', async () => {
    mockPrisma.orgPricingTerm.findMany.mockResolvedValue([
      { orgId: 'org-a', versionId: null }, // unpinned later
      { orgId: 'org-a', versionId: 'v1' },
      { orgId: 'org-b', versionId: 'v1' },
    ]);

    const counts = await pinnedOrgCounts(NOW);

    expect(Object.fromEntries(counts)).toEqual({ v1: 1 });
  });

  it('answers an empty map when no org is pinned', async () => {
    expect((await pinnedOrgCounts(NOW)).size).toBe(0);
  });
});

describe('staffPriceBookVersions', () => {
  const published1 = summary({ id: 'v1', number: 1, publishedById: 'u1' });
  const published2 = summary({ id: 'v2', number: 2, publishedById: 'u1' });
  const published3 = summary({ id: 'v3', number: 3, publishedById: 'u-gone' });
  const draft = summary({
    id: 'd1',
    number: null,
    status: 'DRAFT',
    effectiveFrom: null,
    publishedAt: null,
    publishedById: null,
  });

  it('adds each version’s pinned org count, and 0 for a version nobody holds', async () => {
    mockPrisma.orgPricingTerm.findMany.mockResolvedValue([
      { orgId: 'a', versionId: 'v2' },
      { orgId: 'b', versionId: 'v2' },
    ]);

    const out = await staffPriceBookVersions([published2, published1], NOW);

    expect(out.map((v) => [v.id, v.pinnedOrgs])).toEqual([
      ['v2', 2],
      ['v1', 0],
    ]);
  });

  it('gives the draft 0 pinned orgs even if a pin names its id', async () => {
    mockPrisma.orgPricingTerm.findMany.mockResolvedValue([{ orgId: 'a', versionId: 'd1' }]);

    const out = await staffPriceBookVersions([draft], NOW);

    expect(out[0].pinnedOrgs).toBe(0);
  });

  it('names the publisher, and null where the user is gone or there is none', async () => {
    mockPrisma.user.findMany.mockResolvedValue([{ id: 'u1', name: 'Ada' }]);

    const out = await staffPriceBookVersions([draft, published3, published1], NOW);

    expect(out.map((v) => [v.id, v.publishedByName])).toEqual([
      ['d1', null],
      ['v3', null],
      ['v1', 'Ada'],
    ]);
  });

  it('looks each publisher up once, in one query, whatever the number of versions', async () => {
    mockPrisma.user.findMany.mockResolvedValue([{ id: 'u1', name: 'Ada' }]);

    await staffPriceBookVersions([published1, published2, published3], NOW);

    expect(mockPrisma.user.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.user.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['u1', 'u-gone'] } },
      select: { id: true, name: true },
    });
  });

  it('asks for no users when nothing was published by anyone', async () => {
    await staffPriceBookVersions([draft], NOW);

    expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
  });

  it('reads who started the draft from its latest draft_create audit row, on the draft only', async () => {
    mockPrisma.aiAdminAuditLog.findFirst.mockResolvedValue({ user: { name: 'Grace' } });

    const out = await staffPriceBookVersions([draft, published1], NOW);

    expect(mockPrisma.aiAdminAuditLog.findFirst).toHaveBeenCalledWith({
      where: { action: 'billing.price_book.draft_create', entityId: 'd1' },
      orderBy: { createdAt: 'desc' },
      select: { user: { select: { name: true } } },
    });
    expect(out.map((v) => [v.id, v.startedByName])).toEqual([
      ['d1', 'Grace'],
      ['v1', null],
    ]);
  });

  it('answers a null starter when there is no audit row or its user is gone', async () => {
    expect((await staffPriceBookVersions([draft], NOW))[0].startedByName).toBeNull();

    mockPrisma.aiAdminAuditLog.findFirst.mockResolvedValue({ user: null });
    expect((await staffPriceBookVersions([draft], NOW))[0].startedByName).toBeNull();
  });

  it('reads no audit row when there is no draft', async () => {
    await staffPriceBookVersions([published1], NOW);

    expect(mockPrisma.aiAdminAuditLog.findFirst).not.toHaveBeenCalled();
  });

  it('keeps the version’s own fields and order', async () => {
    const out = await staffPriceBookVersions([published2, published1], NOW);

    expect(out[0]).toMatchObject({ id: 'v2', number: 2, status: 'PUBLISHED' });
    expect(out[1]).toMatchObject({ id: 'v1', number: 1 });
  });

  it('counts pins as of now when no time is given', async () => {
    await staffPriceBookVersions([published1]);

    const where = mockPrisma.orgPricingTerm.findMany.mock.calls[0][0].where;
    expect(where.effectiveFrom.lte).toBeInstanceOf(Date);
  });
});

describe('modelsInUse', () => {
  it('reads charged-org calls on the platform’s key from the last 30 days', async () => {
    await modelsInUse(charging(), NOW);

    expect(mockPrisma.aiCostLog.groupBy).toHaveBeenCalledWith({
      by: ['model', 'orgId'],
      where: {
        createdAt: { gte: new Date('2027-05-02T12:00:00.000Z'), lte: NOW },
        isLocal: false,
        ownKey: false,
        orgId: { not: null },
      },
    });
    expect(mockPrisma.aiAgent.findMany).toHaveBeenCalledWith({
      where: { isActive: true, model: { not: '' }, orgId: { not: null } },
      select: { model: true, provider: true, orgId: true },
      distinct: ['model', 'provider', 'orgId'],
    });
    expect(mockPrisma.aiProviderConfig.findMany).toHaveBeenCalledWith({
      where: { isLocal: true },
      select: { slug: true },
    });
  });

  it('answers the sorted unique union of the models calls used and agents are set to', async () => {
    mockPrisma.aiCostLog.groupBy.mockResolvedValue([
      { model: 'zeta', orgId: 'o1' },
      { model: 'alpha', orgId: 'o1' },
      { model: 'alpha', orgId: 'o2' },
    ]);
    mockPrisma.aiAgent.findMany.mockResolvedValue([
      { model: 'mid', provider: 'anthropic', orgId: 'o1' },
      { model: 'alpha', provider: 'anthropic', orgId: 'o3' },
    ]);

    expect(await modelsInUse(charging(), NOW)).toEqual(['alpha', 'mid', 'zeta']);
  });

  it('leaves out an org that is exempt, on both its calls and its agents', async () => {
    mockPrisma.aiCostLog.groupBy.mockResolvedValue([
      { model: 'billed-call', orgId: 'billed' },
      { model: 'free-call', orgId: 'free' },
    ]);
    mockPrisma.aiAgent.findMany.mockResolvedValue([
      { model: 'billed-agent', provider: 'anthropic', orgId: 'billed' },
      { model: 'free-agent', provider: 'anthropic', orgId: 'free' },
    ]);
    const exempt = vi.fn((org: { orgId: string }) => org.orgId === 'free');

    expect(await modelsInUse(charging({ exempt }), NOW)).toEqual(['billed-agent', 'billed-call']);
    expect(exempt).toHaveBeenCalledWith({ orgId: 'free' });
  });

  it('counts an org whose exempt check throws as charged', async () => {
    mockPrisma.aiCostLog.groupBy.mockResolvedValue([{ model: 'm', orgId: 'o1' }]);
    mockPrisma.aiAgent.findMany.mockResolvedValue([
      { model: 'agent-model', provider: 'anthropic', orgId: 'o1' },
    ]);
    const exempt = vi.fn(() => {
      throw new Error('boom');
    });

    expect(await modelsInUse(charging({ exempt }), NOW)).toEqual(['agent-model', 'm']);
  });

  it('counts an org as charged unless exempt answers exactly true', async () => {
    mockPrisma.aiCostLog.groupBy.mockResolvedValue([{ model: 'm', orgId: 'o1' }]);
    const exempt = vi.fn(() => undefined as unknown as boolean);

    expect(await modelsInUse(charging({ exempt }), NOW)).toEqual(['m']);
  });

  it('leaves out an agent on a local provider but keeps one on another provider', async () => {
    mockPrisma.aiProviderConfig.findMany.mockResolvedValue([{ slug: 'ollama' }]);
    mockPrisma.aiAgent.findMany.mockResolvedValue([
      { model: 'llama', provider: 'ollama', orgId: 'o1' },
      { model: 'claude', provider: 'anthropic', orgId: 'o1' },
    ]);

    expect(await modelsInUse(charging(), NOW)).toEqual(['claude']);
  });

  it('leaves out a row with no org', async () => {
    mockPrisma.aiCostLog.groupBy.mockResolvedValue([{ model: 'm', orgId: null }]);
    mockPrisma.aiAgent.findMany.mockResolvedValue([
      { model: 'a', provider: 'anthropic', orgId: null },
    ]);
    const exempt = vi.fn(() => false);

    expect(await modelsInUse(charging({ exempt }), NOW)).toEqual([]);
    expect(exempt).not.toHaveBeenCalled();
  });

  it('measures the 30 days from now when no time is given', async () => {
    await modelsInUse(charging());

    const { gte, lte } = mockPrisma.aiCostLog.groupBy.mock.calls[0][0].where.createdAt;
    expect(lte.getTime() - gte.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
  });
});

describe('modelsWithoutRateIn', () => {
  beforeEach(() => {
    mockPrisma.aiCostLog.groupBy.mockResolvedValue([
      { model: 'rated', orgId: 'o1' },
      { model: 'unrated', orgId: 'o1' },
    ]);
  });

  it('answers null, and reads nothing, unless the app prices by token rates', async () => {
    const out = await modelsWithoutRateIn(
      validContent(),
      charging({ rule: 'cost_plus_markup' }),
      NOW
    );

    expect(out).toBeNull();
    expect(mockPrisma.aiCostLog.groupBy).not.toHaveBeenCalled();
  });

  it('answers the models in use that the content has no rate for', async () => {
    const content = validContent({
      tokenRates: { rated: { unit: { input: '1', output: '2' } } },
    });

    expect(await modelsWithoutRateIn(content, charging(), NOW)).toEqual(['unrated']);
  });

  it('answers every model in use when the content has no token rates', async () => {
    expect(await modelsWithoutRateIn(validContent(), charging(), NOW)).toEqual([
      'rated',
      'unrated',
    ]);
  });

  it.each([
    ['null', null],
    ['a string', 'junk'],
    ['an array', []],
    ['tokenRates that is not an object', { tokenRates: 5 }],
  ])('treats %s content as having no rates, without throwing', async (_label, junk) => {
    expect(await modelsWithoutRateIn(junk, charging(), NOW)).toEqual(['rated', 'unrated']);
  });
});

describe('draftPublishProblems', () => {
  const DRAFT_ID = 'd1';

  it('answers the shape problems with their paths joined by dots, and reads no other version', async () => {
    const content = validContent({
      tiers: [{ key: 'standard', label: 'Standard', markupBps: 'x' }],
    });

    const out = await draftPublishProblems(DRAFT_ID, content, charging());

    expect(out.length).toBeGreaterThan(0);
    expect(out.map((issue) => issue.path)).toContain('tiers.0.markupBps');
    for (const issue of out) expect(issue.message).toEqual(expect.any(String));
    expect(mockPrisma.priceBookVersion.findMany).not.toHaveBeenCalled();
  });

  it('answers shape problems for junk that is not a document at all', async () => {
    const out = await draftPublishProblems(DRAFT_ID, 'junk', charging());

    expect(out).toHaveLength(1);
    expect(out[0].path).toBe('');
  });

  it('answers nothing for a draft that would publish', async () => {
    expect(await draftPublishProblems(DRAFT_ID, validContent(), charging())).toEqual([]);
  });

  it('answers what checking against the app’s registration refuses, naming the field', async () => {
    const content = validContent({ defaultTier: null });

    const out = await draftPublishProblems(DRAFT_ID, content, charging());

    expect(out).toContainEqual({
      path: 'defaultTier',
      message: 'Name the tier an org with no term is on',
    });
  });

  it('reads the other published versions, leaving out the draft’s own id', async () => {
    await draftPublishProblems(DRAFT_ID, validContent(), charging());

    expect(mockPrisma.priceBookVersion.findMany).toHaveBeenCalledWith({
      where: { status: 'PUBLISHED', id: { not: DRAFT_ID } },
      select: { content: true },
    });
  });

  const packContent = (lookupKey: string) =>
    validContent({
      packs: [
        {
          key: 'small',
          label: 'Small',
          priceLookupKey: lookupKey,
          expiresAfterDays: null,
          prices: {
            gbp: { micros: '10000000', priceMinor: '1000', taxInclusive: true, taxAt: 'purchase' },
          },
        },
      ],
    });

  it('refuses a lookup key another published version already uses', async () => {
    mockPrisma.priceBookVersion.findMany.mockResolvedValue([
      { content: { packs: [{ priceLookupKey: 'lk_taken' }] } },
    ]);

    const out = await draftPublishProblems(DRAFT_ID, packContent('lk_taken'), charging());

    expect(out).toEqual([
      expect.objectContaining({
        path: 'packs.0.priceLookupKey',
        message: expect.stringContaining('belongs to another version'),
      }),
    ]);
  });

  it('refuses a lookup key a registered plan uses, and ignores a plan with none', async () => {
    mockPlans.registeredPlans.mockReturnValue([
      { key: 'pro', label: 'Pro', priceLookupKey: 'lk_plan' },
      { key: 'free', label: 'Free', priceLookupKey: null },
    ]);

    const out = await draftPublishProblems(DRAFT_ID, packContent('lk_plan'), charging());

    expect(out.map((issue) => issue.path)).toEqual(['packs.0.priceLookupKey']);
  });

  it('accepts an unused lookup key and tolerates another version’s junk content', async () => {
    mockPrisma.priceBookVersion.findMany.mockResolvedValue([
      { content: 'junk' },
      { content: { packs: 5 } },
      { content: { packs: [{ priceLookupKey: 'lk_other' }] } },
    ]);

    expect(await draftPublishProblems(DRAFT_ID, packContent('lk_free'), charging())).toEqual([]);
  });

  it('checks plan allowances against the registered plan keys', async () => {
    mockPlans.registeredPlans.mockReturnValue([{ key: 'pro', label: 'Pro', priceLookupKey: null }]);
    const content = validContent({
      planAllowances: { pro: { unit: '5000000' }, ghost: { unit: '1' } },
    });

    const out = await draftPublishProblems(DRAFT_ID, content, charging());

    expect(out).toEqual([{ path: 'planAllowances.ghost', message: 'No plan has key "ghost"' }]);
  });
});
