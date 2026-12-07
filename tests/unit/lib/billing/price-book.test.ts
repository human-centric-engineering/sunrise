/**
 * Unit Tests: the price book and an org's pricing terms (§144 t-1215)
 *
 * The real `lib/billing/price-book.ts` over an in-memory stand-in for the two
 * tables that honours the date filters and orderings the module asks for, so
 * resolution by date is exercised rather than mocked away. The app's choice
 * goes through the real billing init gate from a mocked `lib/app/billing.ts`.
 * Pins: the version in force at a date, a future-dated version, the earliest
 * as a late version, pinning; each term kind and an override's effect; the
 * publish check against the app; drafts and publishing; the refusals when
 * adding a term; and config health's reading of pinned tiers.
 *
 * The database's own refusal of a change to a published version is proved
 * against Postgres by `npm run smoke:price-book`.
 *
 * @see lib/billing/price-book.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

vi.mock('@/lib/env', () => ({ env: { TENANCY_MODE: 'multi' } }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: vi.fn() }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

interface VersionRow {
  id: string;
  number: number | null;
  status: 'DRAFT' | 'PUBLISHED';
  effectiveFrom: Date | null;
  content: unknown;
  note: string | null;
  publishedAt: Date | null;
  publishedById: string | null;
  createdAt: Date;
  updatedAt: Date;
}
interface TermRow {
  id: string;
  orgId: string;
  kind: 'VERSION_PIN' | 'TIER' | 'MARKUP_OVERRIDE' | 'OWN_KEY_FEE';
  versionId: string | null;
  tierKey: string | null;
  bps: number | null;
  effectiveFrom: Date;
  reason: string;
  createdAt: Date;
}

const db = vi.hoisted(() => ({
  versions: [] as VersionRow[],
  terms: [] as TermRow[],
  orgs: new Set<string>(),
  costRows: [] as { model: string; orgId: string | null; ownKey: boolean }[],
  seq: 0,
}));

const mockRunAsOrg = vi.hoisted(() => vi.fn((_orgId: string, fn: () => Promise<unknown>) => fn()));
const mockRunAsSystem = vi.hoisted(() =>
  vi.fn((_reason: string, fn: () => Promise<unknown>) => fn())
);
vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  runAsOrg: mockRunAsOrg,
  runAsSystem: mockRunAsSystem,
}));

/** The subset of Prisma's filtering the module uses, over the in-memory rows. */
const mockPrisma = vi.hoisted(() => {
  type Where = Record<string, unknown>;
  const lte = (value: Date | null, filter: unknown): boolean => {
    if (filter === undefined) return true;
    const bound = (filter as { lte?: Date }).lte;
    return bound === undefined || (value !== null && value.getTime() <= bound.getTime());
  };
  const matchVersion = (row: VersionRow, where: Where = {}) =>
    (where.id === undefined || row.id === where.id) &&
    (where.status === undefined || row.status === where.status) &&
    (where.publishedById === undefined || row.publishedById === where.publishedById) &&
    lte(row.effectiveFrom, where.effectiveFrom);
  const sortBy = <T extends object>(rows: T[], orderBy: unknown): T[] => {
    const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Record<
      string,
      'asc' | 'desc'
    >[];
    return [...rows].sort((a, b) => {
      for (const key of keys) {
        const [field, dir] = Object.entries(key)[0];
        const ar: unknown = Reflect.get(a, field);
        const br: unknown = Reflect.get(b, field);
        const av = ar instanceof Date ? ar.getTime() : ar;
        const bv = br instanceof Date ? br.getTime() : br;
        if (av === bv) continue;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        const cmp = (av as number | string) < (bv as number | string) ? -1 : 1;
        return dir === 'desc' ? -cmp : cmp;
      }
      return 0;
    });
  };
  const matchTerm = (row: TermRow, where: Where = {}) =>
    (where.orgId === undefined || row.orgId === where.orgId) &&
    (where.kind === undefined ||
      ((where.kind as { in?: string[] }).in ?? [where.kind]).includes(row.kind)) &&
    lte(row.effectiveFrom, where.effectiveFrom);
  const p2002 = () =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '7.0.0',
    });
  return {
    org: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        db.orgs.has(where.id) ? { id: where.id } : null
      ),
    },
    priceBookVersion: {
      findFirst: vi.fn(async ({ where, orderBy }: { where?: Where; orderBy?: unknown }) => {
        // Copies, as Prisma returns: a later write must not change a row already read.
        const row = sortBy(
          db.versions.filter((r) => matchVersion(r, where)),
          orderBy
        )[0];
        return row ? { ...row } : null;
      }),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        const row = db.versions.find((r) => r.id === where.id);
        return row ? { ...row } : null;
      }),
      findMany: vi.fn(async ({ where, orderBy }: { where?: Where; orderBy?: unknown }) =>
        sortBy(
          db.versions.filter((r) => matchVersion(r, where)),
          orderBy
        ).map((r) => ({ ...r }))
      ),
      create: vi.fn(async ({ data }: { data: { content: unknown } }) => {
        if (db.versions.some((r) => r.status === 'DRAFT')) throw p2002();
        db.seq += 1;
        const row: VersionRow = {
          id: `cmversion000000000000000${db.seq}`,
          number: null,
          status: 'DRAFT',
          effectiveFrom: null,
          content: data.content,
          note: null,
          publishedAt: null,
          publishedById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        db.versions.push(row);
        return { ...row };
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<VersionRow> }) => {
        const rows = db.versions.filter((r) => matchVersion(r, where));
        for (const row of rows) {
          if (row.status === 'PUBLISHED') throw new Error('trigger: published');
          if (
            data.number !== undefined &&
            db.versions.some((r) => r !== row && r.number === data.number)
          ) {
            throw p2002();
          }
          Object.assign(row, data);
        }
        return { count: rows.length };
      }),
      deleteMany: vi.fn(async ({ where }: { where: Where }) => {
        const before = db.versions.length;
        db.versions = db.versions.filter((r) => !matchVersion(r, where));
        return { count: before - db.versions.length };
      }),
    },
    aiCostLog: {
      // groupBy(['model', 'orgId']) over the non-own-key rows, as the module asks.
      groupBy: vi.fn(async ({ where }: { where: { ownKey?: boolean } }) => {
        const rows = db.costRows.filter(
          (r) => where.ownKey === undefined || r.ownKey === where.ownKey
        );
        const seen = new Map<string, { model: string; orgId: string | null }>();
        for (const r of rows) seen.set(`${r.model}|${r.orgId}`, { model: r.model, orgId: r.orgId });
        return [...seen.values()];
      }),
    },
    orgPricingTerm: {
      findMany: vi.fn(async ({ where, orderBy }: { where?: Where; orderBy?: unknown }) =>
        sortBy(
          db.terms.filter((r) => matchTerm(r, where)),
          orderBy
        )
      ),
      create: vi.fn(async ({ data }: { data: Omit<TermRow, 'id' | 'createdAt'> }) => {
        db.seq += 1;
        const row: TermRow = {
          ...data,
          versionId: data.versionId ?? null,
          tierKey: data.tierKey ?? null,
          bps: data.bps ?? null,
          id: `cmterm00000000000000000${db.seq}`,
          createdAt: new Date(Date.now() + db.seq),
        };
        db.terms.push(row);
        return row;
      }),
    },
  };
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

import { initAppBilling } from '@/lib/app/billing';
import { setAiCharging, type AiChargingDefinition } from '@/lib/billing/ai-charging';
import { __resetBillingPlansForTests, aiCharging, registerPlan } from '@/lib/billing/plans';
import {
  __resetPriceBookCacheForTests,
  addOrgPricingTerm,
  checkPriceBookForPublish,
  createPriceBookDraft,
  deletePriceBookDraft,
  hasPublishedPriceBook,
  listOrgPricingTerms,
  listPriceBookVersions,
  modelsWithoutTokenRate,
  orgsMissingTier,
  PriceBookError,
  priceBookVersionAt,
  publishPriceBookDraft,
  resolveOrgPricing,
  updatePriceBookDraft,
} from '@/lib/billing/price-book';
import { __resetEntitlementRegistryForTests } from '@/lib/tenancy/entitlements';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import {
  emptyPriceBookContent,
  serializePriceBookContent,
  type PriceBookContent,
} from '@/lib/validations/price-book';

const ORG = 'cmorg000000000000000other';
const ADMIN = 'cmuser00000000000000admin';
const JAN = new Date('2027-01-01T00:00:00Z');
const FEB = new Date('2027-02-01T00:00:00Z');
const MAR = new Date('2027-03-01T00:00:00Z');

const CREDITS: AiChargingDefinition = {
  way: 'prepaid_unit',
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp', 'usd'],
  rule: 'cost_plus_markup',
};

function content(overrides: Partial<PriceBookContent> = {}): PriceBookContent {
  return {
    ...emptyPriceBookContent(),
    microsPerUsd: { unit: 100_000_000n },
    tiers: [
      { key: 'standard', label: 'Standard', markupBps: 3000 },
      { key: 'partner', label: 'Partner', markupBps: 1500 },
    ],
    defaultTier: 'standard',
    ...overrides,
  };
}

function publish(number: number, effectiveFrom: Date, c: PriceBookContent = content()): string {
  const id = `cmversionpublished00000${number}`;
  db.versions.push({
    id,
    number,
    status: 'PUBLISHED',
    effectiveFrom,
    content: serializePriceBookContent(c),
    note: null,
    publishedAt: effectiveFrom,
    publishedById: ADMIN,
    createdAt: effectiveFrom,
    updatedAt: effectiveFrom,
  });
  return id;
}

function term(
  kind: TermRow['kind'],
  effectiveFrom: Date,
  value: Partial<Pick<TermRow, 'versionId' | 'tierKey' | 'bps'>>
) {
  db.seq += 1;
  db.terms.push({
    id: `cmterm${String(db.seq).padStart(19, '0')}`,
    orgId: ORG,
    kind,
    versionId: null,
    tierKey: null,
    bps: null,
    ...value,
    effectiveFrom,
    reason: 'test',
    createdAt: new Date(effectiveFrom.getTime() + db.seq),
  });
}

function charges(definition: AiChargingDefinition = CREDITS, extra?: () => void) {
  __resetBillingPlansForTests();
  vi.mocked(initAppBilling).mockImplementation(() => {
    extra?.();
    setAiCharging(definition);
  });
  aiCharging();
}

beforeEach(() => {
  vi.clearAllMocks();
  db.versions = [];
  db.terms = [];
  db.orgs = new Set([ORG]);
  db.costRows = [];
  db.seq = 0;
  __resetEntitlementRegistryForTests();
  __resetBillingPlansForTests();
  __resetPriceBookCacheForTests();
  vi.mocked(initAppBilling).mockImplementation(() => {});
});

describe('the version in force at a date', () => {
  it('is the published one with the latest effectiveFrom at or before it', async () => {
    publish(1, JAN);
    publish(2, FEB);
    expect((await priceBookVersionAt(new Date('2027-01-20T00:00:00Z')))?.number).toBe(1);
    expect((await priceBookVersionAt(FEB))?.number).toBe(2);
    expect((await priceBookVersionAt(MAR))?.number).toBe(2);
  });

  it('is not a version published with a future date, until that date', async () => {
    publish(1, JAN);
    publish(2, MAR);
    expect((await priceBookVersionAt(FEB))?.number).toBe(1);
    expect((await priceBookVersionAt(MAR))?.number).toBe(2);
  });

  it('is never a draft', async () => {
    db.versions.push({
      id: 'cmdraft000000000000000001',
      number: null,
      status: 'DRAFT',
      effectiveFrom: JAN,
      content: serializePriceBookContent(content()),
      note: null,
      publishedAt: null,
      publishedById: null,
      createdAt: JAN,
      updatedAt: JAN,
    });
    expect(await priceBookVersionAt(MAR)).toBeNull();
    expect(await hasPublishedPriceBook()).toBe(false);
  });
});

describe('resolveOrgPricing', () => {
  it('answers null when nothing is published', async () => {
    expect(await resolveOrgPricing(ORG, MAR)).toBeNull();
  });

  it('puts an org with no terms on the current version’s default tier and markup', async () => {
    publish(1, JAN);
    expect(await resolveOrgPricing(ORG, FEB)).toMatchObject({
      version: { number: 1 },
      lateVersion: false,
      pinned: false,
      tierKey: 'standard',
      missingTierKey: null,
      markupBps: 3000,
      markupOverridden: false,
      ownKeyFeeBps: null,
    });
  });

  it('prices a date before the first version by the earliest one, as a late version', async () => {
    publish(1, FEB);
    publish(2, MAR);
    expect(await resolveOrgPricing(ORG, JAN)).toMatchObject({
      version: { number: 1 },
      lateVersion: true,
    });
  });

  it('follows the current version unless pinned, and keeps a pinned org on its version', async () => {
    const v1 = publish(
      1,
      JAN,
      content({ tiers: [{ key: 'standard', label: 'S', markupBps: 3000 }] })
    );
    publish(2, MAR, content({ tiers: [{ key: 'standard', label: 'S', markupBps: 4000 }] }));
    term('VERSION_PIN', FEB, { versionId: v1 });
    expect(await resolveOrgPricing(ORG, new Date('2027-03-15T00:00:00Z'))).toMatchObject({
      version: { number: 1 },
      pinned: true,
      markupBps: 3000,
    });
    // Before the pin took effect it followed the current version, which was 1 then too.
    expect((await resolveOrgPricing(ORG, new Date('2027-01-15T00:00:00Z')))?.pinned).toBe(false);
  });

  it('follows the current version again after a pin is cleared', async () => {
    const v1 = publish(1, JAN);
    publish(2, MAR);
    term('VERSION_PIN', FEB, { versionId: v1 });
    term('VERSION_PIN', new Date('2027-03-10T00:00:00Z'), { versionId: null });
    expect(await resolveOrgPricing(ORG, new Date('2027-03-15T00:00:00Z'))).toMatchObject({
      version: { number: 2 },
      pinned: false,
    });
  });

  it('applies the tier term in force at the date, and not one that takes effect later', async () => {
    publish(1, JAN);
    term('TIER', FEB, { tierKey: 'partner' });
    expect(await resolveOrgPricing(ORG, MAR)).toMatchObject({
      tierKey: 'partner',
      markupBps: 1500,
    });
    expect(await resolveOrgPricing(ORG, new Date('2027-01-15T00:00:00Z'))).toMatchObject({
      tierKey: 'standard',
      markupBps: 3000,
    });
  });

  it('takes the latest row of a kind, so a newer term replaces an older one', async () => {
    publish(1, JAN);
    term('TIER', JAN, { tierKey: 'partner' });
    term('TIER', FEB, { tierKey: 'standard' });
    expect((await resolveOrgPricing(ORG, MAR))?.tierKey).toBe('standard');
  });

  it('reads a tier the version lacks as the default tier, and says which it was', async () => {
    const v1 = publish(
      1,
      JAN,
      content({ tiers: [{ key: 'standard', label: 'S', markupBps: 3000 }] })
    );
    term('VERSION_PIN', JAN, { versionId: v1 });
    term('TIER', JAN, { tierKey: 'partner' });
    expect(await resolveOrgPricing(ORG, FEB)).toMatchObject({
      tierKey: 'standard',
      markupBps: 3000,
      missingTierKey: 'partner',
    });
  });

  it('lets a markup override win over the tier, and a null override hand it back', async () => {
    publish(1, JAN);
    term('TIER', JAN, { tierKey: 'partner' });
    term('MARKUP_OVERRIDE', FEB, { bps: 500 });
    expect(await resolveOrgPricing(ORG, FEB)).toMatchObject({
      tierKey: 'partner',
      markupBps: 500,
      markupOverridden: true,
    });
    term('MARKUP_OVERRIDE', MAR, { bps: null });
    expect(await resolveOrgPricing(ORG, MAR)).toMatchObject({
      markupBps: 1500,
      markupOverridden: false,
    });
  });

  it('takes the own-key fee from the org’s term over the version’s', async () => {
    publish(1, JAN, content({ ownKeyFeeBps: 500 }));
    expect((await resolveOrgPricing(ORG, FEB))?.ownKeyFeeBps).toBe(500);
    term('OWN_KEY_FEE', FEB, { bps: 100 });
    expect((await resolveOrgPricing(ORG, FEB))?.ownKeyFeeBps).toBe(100);
  });

  it('hands out the version deep-frozen, so nothing can change the copy every org is priced from', async () => {
    publish(1, JAN);
    const pricing = await resolveOrgPricing(ORG, FEB);
    const content = pricing!.version.content;
    expect(Object.isFrozen(content)).toBe(true);
    expect(Object.isFrozen(content.tiers)).toBe(true);
    expect(Object.isFrozen(content.tiers[0])).toBe(true);
    expect(Object.isFrozen(content.microsPerUsd)).toBe(true);
    expect(() => {
      (content.tiers as unknown as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it('reads the org’s terms as the org', async () => {
    publish(1, JAN);
    await resolveOrgPricing(ORG, FEB);
    expect(mockRunAsOrg).toHaveBeenCalledWith(ORG, expect.any(Function));
  });
});

describe('checkPriceBookForPublish', () => {
  const none = new Set<string>();
  function check(
    c: PriceBookContent,
    definition: AiChargingDefinition = CREDITS,
    plans: Set<string> = none,
    otherLookupKeys: Set<string> = none
  ) {
    charges(definition);
    const charging = aiCharging();
    if (!charging) throw new Error('no charging');
    return checkPriceBookForPublish(c, charging, plans, otherLookupKeys).map((i) => i.path);
  }

  it('passes a complete version for the app', () => {
    expect(check(content())).toEqual([]);
  });

  it('needs a tier, a default tier, and a conversion for every balance key', () => {
    expect(
      check(
        { ...emptyPriceBookContent() },
        { way: 'prepaid_money', currencies: ['gbp', 'usd'], rule: 'cost_plus_markup' }
      )
    ).toEqual(['tiers', 'defaultTier', 'microsPerUsd.gbp', 'microsPerUsd.usd']);
  });

  it('refuses a currency the app does not list, wherever it appears', () => {
    const pack = {
      key: 'credits_1000',
      label: '1,000 credits',
      priceLookupKey: 'credits_1000_v1',
      expiresAfterDays: null,
      prices: {
        eur: {
          micros: 1_000_000_000n,
          priceMinor: 1000n,
          taxInclusive: false,
          taxAt: 'purchase' as const,
        },
      },
    };
    expect(
      check(content({ microsPerUsd: { unit: 1n, eur: 1n }, packs: [pack], unitValue: { eur: 1n } }))
    ).toEqual(['microsPerUsd.eur', 'packs.0.prices.eur', 'unitValue.eur']);
  });

  it('refuses token rates and a fallback under cost plus markup, which reads neither', () => {
    expect(
      check(
        content({
          fallbackMarkupBps: 2000,
          tokenRates: { m: { unit: { input: 1n, output: 1n } } },
        })
      )
    ).toEqual(['tokenRates', 'fallbackMarkupBps']);
  });

  it('takes token rates and a fallback under per native token, keyed by the balance', () => {
    const def: AiChargingDefinition = { ...CREDITS, rule: 'per_native_token' };
    expect(
      check(
        content({
          fallbackMarkupBps: 2000,
          tokenRates: { m: { unit: { input: 1n, output: 1n } } },
        }),
        def
      )
    ).toEqual([]);
    expect(check(content({ tokenRates: { m: { gbp: { input: 1n, output: 1n } } } }), def)).toEqual([
      'tokenRates.m.gbp',
    ]);
  });

  it('needs an own-key fee rate exactly when the app charges one', () => {
    expect(check(content(), { ...CREDITS, ownKeyFee: true })).toEqual(['ownKeyFeeBps']);
    expect(check(content({ ownKeyFeeBps: 500 }))).toEqual(['ownKeyFeeBps']);
    expect(check(content({ ownKeyFeeBps: 500 }), { ...CREDITS, ownKeyFee: true })).toEqual([]);
  });

  it('refuses an allowance for a plan nobody registered', () => {
    expect(
      check(content({ planAllowances: { pro: { unit: 1n } } }), CREDITS, new Set(['pro']))
    ).toEqual([]);
    expect(check(content({ planAllowances: { gold: { unit: 1n } } }))).toEqual([
      'planAllowances.gold',
    ]);
  });

  it('refuses packs and allowances under postpaid, and a unit value under a money way', () => {
    const pack = {
      key: 'p',
      label: 'P',
      priceLookupKey: 'p_v1',
      expiresAfterDays: 365,
      prices: { gbp: { micros: 1n, priceMinor: 1n, taxInclusive: true, taxAt: 'spend' as const } },
    };
    expect(
      check(
        content({
          microsPerUsd: { gbp: 790_000n },
          packs: [pack],
          planAllowances: { pro: { gbp: 1n } },
          unitValue: { gbp: 1n },
        }),
        { way: 'postpaid', currencies: ['gbp'], rule: 'cost_plus_markup' },
        new Set(['pro'])
      )
    ).toEqual(['packs', 'planAllowances', 'unitValue']);
  });

  it('refuses a pack lookup key another version already used', () => {
    const pack = {
      key: 'credits_1000',
      label: '1,000 credits',
      priceLookupKey: 'credits_1000_v1',
      expiresAfterDays: null,
      prices: {
        gbp: { micros: 1n, priceMinor: 900n, taxInclusive: false, taxAt: 'purchase' as const },
      },
    };
    expect(check(content({ packs: [pack] }), CREDITS, none, new Set(['credits_1000_v1']))).toEqual([
      'packs.0.priceLookupKey',
    ]);
  });
});

describe('drafts', () => {
  it('answers ai_charging_off for every operation while the app charges nothing', async () => {
    const off = { code: 'AI_CHARGING_OFF' };
    await expect(listPriceBookVersions()).rejects.toMatchObject(off);
    await expect(createPriceBookDraft()).rejects.toMatchObject(off);
    await expect(updatePriceBookDraft('x', { note: 'n' })).rejects.toMatchObject(off);
    await expect(deletePriceBookDraft('x')).rejects.toMatchObject(off);
    await expect(publishPriceBookDraft('x', { note: 'n' }, ADMIN)).rejects.toMatchObject(off);
    await expect(listOrgPricingTerms(ORG)).rejects.toMatchObject(off);
    await expect(
      addOrgPricingTerm(ORG, { kind: 'markup_override', bps: 1, reason: 'r' })
    ).rejects.toMatchObject(off);
    expect(mockPrisma.priceBookVersion.create).not.toHaveBeenCalled();
  });

  it('starts the first draft empty, and a later one as a copy of the latest version', async () => {
    charges();
    const first = await createPriceBookDraft();
    expect(first.copiedFromId).toBeNull();
    expect(first.draft.content).toEqual(serializePriceBookContent(emptyPriceBookContent()));
    await deletePriceBookDraft(first.draft.id);

    publish(
      1,
      JAN,
      content({ tiers: [{ key: 'gold', label: 'Gold', markupBps: 1 }], defaultTier: 'gold' })
    );
    const v2 = publish(2, FEB);
    const second = await createPriceBookDraft();
    expect(second.copiedFromId).toBe(v2);
    expect(second.draft.content).toEqual(serializePriceBookContent(content()));
  });

  it('copies the latest version as stored, even one a later schema would refuse', async () => {
    charges();
    const stored = { ...serializePriceBookContent(content()), retired: true };
    db.versions.push({
      id: 'cmversionold0000000000001',
      number: 1,
      status: 'PUBLISHED',
      effectiveFrom: JAN,
      content: stored,
      note: null,
      publishedAt: JAN,
      publishedById: ADMIN,
      createdAt: JAN,
      updatedAt: JAN,
    });
    const { draft } = await createPriceBookDraft();
    expect(draft.content).toEqual(stored);
  });

  it('allows one draft at a time', async () => {
    charges();
    await createPriceBookDraft();
    await expect(createPriceBookDraft()).rejects.toMatchObject({ code: 'DRAFT_EXISTS' });
  });

  it('says a draft exists when another admin’s lands between the check and the insert', async () => {
    charges();
    mockPrisma.priceBookVersion.findFirst.mockResolvedValueOnce(null);
    await createPriceBookDraft();
    mockPrisma.priceBookVersion.findFirst.mockResolvedValueOnce(null);
    await expect(createPriceBookDraft()).rejects.toMatchObject({ code: 'DRAFT_EXISTS' });
  });

  it('saves content in canonical form and reports which fields changed', async () => {
    charges();
    const { draft } = await createPriceBookDraft();
    const result = await updatePriceBookDraft(draft.id, { content: content(), note: 'Q1 prices' });
    expect(result.changedFields).toEqual(['defaultTier', 'microsPerUsd', 'tiers']);
    expect(result.noteChanged).toBe(true);
    expect(result.draft.content).toEqual(serializePriceBookContent(content()));
    expect(result.draft.note).toBe('Q1 prices');

    const again = await updatePriceBookDraft(draft.id, { content: content() });
    expect(again.changedFields).toEqual([]);
    expect(again.noteChanged).toBe(false);
  });

  it('refuses to change or delete a published version, and says one that does not exist is not found', async () => {
    charges();
    const v1 = publish(1, JAN);
    await expect(updatePriceBookDraft(v1, { note: 'x' })).rejects.toMatchObject({
      code: 'NOT_A_DRAFT',
    });
    await expect(deletePriceBookDraft(v1)).rejects.toMatchObject({ code: 'NOT_A_DRAFT' });
    await expect(deletePriceBookDraft('cmmissing0000000000000001')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(db.versions).toHaveLength(1);
  });
});

describe('publishing', () => {
  async function draftOf(c: PriceBookContent) {
    const { draft } = await createPriceBookDraft();
    await updatePriceBookDraft(draft.id, { content: c });
    return draft.id;
  }

  it('numbers the version next, dates it now by default, and records who and why', async () => {
    charges();
    publish(1, JAN);
    const id = await draftOf(content());
    const now = new Date('2027-02-10T00:00:00Z');
    const version = await publishPriceBookDraft(id, { note: 'New tiers' }, ADMIN, now);
    expect(version).toMatchObject({
      status: 'PUBLISHED',
      number: 2,
      effectiveFrom: now,
      publishedAt: now,
      publishedById: ADMIN,
      note: 'New tiers',
    });
  });

  it('takes a future date, so a price change can be announced before it applies', async () => {
    charges();
    const id = await draftOf(content());
    const now = new Date('2027-02-10T00:00:00Z');
    const version = await publishPriceBookDraft(id, { note: 'n', effectiveFrom: MAR }, ADMIN, now);
    expect(version.effectiveFrom).toEqual(MAR);
    expect(await priceBookVersionAt(now)).toBeNull();
  });

  it('refuses a date before now, or at or before the latest version’s', async () => {
    charges();
    publish(1, MAR);
    const id = await draftOf(content());
    const now = new Date('2027-02-10T00:00:00Z');
    const issues = await publishPriceBookDraft(
      id,
      { note: 'n', effectiveFrom: JAN },
      ADMIN,
      now
    ).catch((e: unknown) => (e instanceof PriceBookError ? e.issues.map((i) => i.message) : []));
    expect(issues).toEqual([
      'Must not be before now',
      expect.stringContaining('Must be after 2027-03-01T00:00:00.000Z'),
    ]);
    await expect(
      publishPriceBookDraft(id, { note: 'n', effectiveFrom: MAR }, ADMIN, now)
    ).rejects.toMatchObject({ code: 'INVALID' });
    // Still a draft.
    expect(db.versions.find((r) => r.id === id)?.status).toBe('DRAFT');
  });

  it('refuses a draft that does not fit the app, naming each field, and publishes nothing', async () => {
    charges(CREDITS, () => registerPlan({ key: 'pro', label: 'Pro', switches: {} }));
    const id = await draftOf(
      content({ defaultTier: null, planAllowances: { gold: { unit: 1n } } })
    );
    const error = await publishPriceBookDraft(id, { note: 'n' }, ADMIN).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PriceBookError);
    expect((error as PriceBookError).issues.map((i) => i.path)).toEqual([
      'defaultTier',
      'planAllowances.gold',
    ]);
    expect(db.versions.find((r) => r.id === id)?.status).toBe('DRAFT');
  });

  it('is not stopped by an old version a later schema would refuse, and still reads its lookup keys', async () => {
    charges();
    const pack = {
      key: 'credits_1000',
      label: '1,000 credits',
      priceLookupKey: 'credits_1000_v1',
      expiresAfterDays: null,
      prices: { gbp: { micros: '1', priceMinor: '900', taxInclusive: false, taxAt: 'purchase' } },
    };
    // Stored content the current schema refuses (a field it does not know).
    db.versions.push({
      id: 'cmversionold0000000000001',
      number: 1,
      status: 'PUBLISHED',
      effectiveFrom: JAN,
      content: { ...serializePriceBookContent(content()), packs: [pack], retired: true },
      note: null,
      publishedAt: JAN,
      publishedById: ADMIN,
      createdAt: JAN,
      updatedAt: JAN,
    });
    const id = await draftOf(content());
    const now = new Date('2027-02-10T00:00:00Z');
    expect((await publishPriceBookDraft(id, { note: 'n' }, ADMIN, now)).number).toBe(2);

    // …and a lookup key it used is still refused to a later draft.
    const { draft } = await createPriceBookDraft();
    await updatePriceBookDraft(draft.id, {
      content: content({
        packs: [
          {
            ...pack,
            prices: {
              gbp: { micros: 1n, priceMinor: 900n, taxInclusive: false, taxAt: 'purchase' },
            },
          },
        ],
      }),
    });
    const error = await publishPriceBookDraft(draft.id, { note: 'n' }, ADMIN, MAR).catch(
      (e: unknown) => e
    );
    expect((error as PriceBookError).issues.map((i) => i.path)).toEqual(['packs.0.priceLookupKey']);
  });

  it('refuses a pack lookup key a plan already uses', async () => {
    charges(CREDITS, () =>
      registerPlan({ key: 'pro', label: 'Pro', switches: {}, priceLookupKey: 'pro_monthly' })
    );
    const id = await draftOf(
      content({
        packs: [
          {
            key: 'p',
            label: 'P',
            priceLookupKey: 'pro_monthly',
            expiresAfterDays: null,
            prices: { gbp: { micros: 1n, priceMinor: 1n, taxInclusive: false, taxAt: 'purchase' } },
          },
        ],
      })
    );
    const error = await publishPriceBookDraft(id, { note: 'n' }, ADMIN).catch((e: unknown) => e);
    expect((error as PriceBookError).issues.map((i) => i.path)).toEqual(['packs.0.priceLookupKey']);
  });

  it('says so when another version took the number at the same moment', async () => {
    charges();
    const id = await draftOf(content());
    mockPrisma.priceBookVersion.updateMany.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.0.0',
      })
    );
    await expect(publishPriceBookDraft(id, { note: 'n' }, ADMIN)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });
});

describe('addOrgPricingTerm', () => {
  const NOW = new Date('2027-02-10T00:00:00Z');

  it('writes the term as the org, effective now by default', async () => {
    charges();
    const term = await addOrgPricingTerm(
      ORG,
      { kind: 'markup_override', bps: 500, reason: 'Launch partner' },
      NOW
    );
    expect(term).toMatchObject({ kind: 'markup_override', bps: 500, effectiveFrom: NOW });
    expect(mockRunAsOrg).toHaveBeenCalledWith(ORG, expect.any(Function));
    expect(db.terms[0]).toMatchObject({ orgId: ORG, kind: 'MARKUP_OVERRIDE', bps: 500 });
  });

  it('takes a date a moment before now as now: the request’s own transit', async () => {
    charges();
    const term = await addOrgPricingTerm(
      ORG,
      {
        kind: 'markup_override',
        bps: 1,
        reason: 'r',
        effectiveFrom: new Date(NOW.getTime() - 5_000),
      },
      NOW
    );
    expect(term.effectiveFrom).toEqual(NOW);
  });

  it('refuses a term that would take effect before now', async () => {
    charges();
    await expect(
      addOrgPricingTerm(
        ORG,
        { kind: 'markup_override', bps: 1, reason: 'r', effectiveFrom: JAN },
        NOW
      )
    ).rejects.toMatchObject({ code: 'INVALID', issues: [{ path: 'effectiveFrom' }] });
    expect(db.terms).toHaveLength(0);
  });

  it('refuses an org that does not exist', async () => {
    charges();
    await expect(
      addOrgPricingTerm(
        'cmorg00000000000000nobody',
        { kind: 'tier', tierKey: null, reason: 'r' },
        NOW
      )
    ).rejects.toMatchObject({ code: 'ORG_NOT_FOUND' });
  });

  it('pins only to a published version already in force when the pin takes effect', async () => {
    charges();
    const v1 = publish(1, JAN);
    const future = publish(2, MAR);
    await expect(
      addOrgPricingTerm(ORG, { kind: 'version_pin', versionId: future, reason: 'r' }, NOW)
    ).rejects.toMatchObject({ code: 'INVALID', issues: [{ path: 'versionId' }] });
    await expect(
      addOrgPricingTerm(
        ORG,
        { kind: 'version_pin', versionId: 'cmmissing0000000000000001', reason: 'r' },
        NOW
      )
    ).rejects.toMatchObject({ code: 'INVALID' });
    expect(
      await addOrgPricingTerm(ORG, { kind: 'version_pin', versionId: v1, reason: 'r' }, NOW)
    ).toMatchObject({ kind: 'version_pin', versionId: v1 });
  });

  it('takes a tier only if the version the org is on then has it', async () => {
    charges();
    publish(1, JAN);
    await expect(
      addOrgPricingTerm(ORG, { kind: 'tier', tierKey: 'gold', reason: 'r' }, NOW)
    ).rejects.toMatchObject({ code: 'INVALID', issues: [{ path: 'tierKey' }] });
    expect(
      await addOrgPricingTerm(ORG, { kind: 'tier', tierKey: 'partner', reason: 'r' }, NOW)
    ).toMatchObject({ tierKey: 'partner' });
  });

  it('refuses a tier while nothing is published, but takes clearing one', async () => {
    charges();
    await expect(
      addOrgPricingTerm(ORG, { kind: 'tier', tierKey: 'partner', reason: 'r' }, NOW)
    ).rejects.toMatchObject({ code: 'INVALID' });
    expect(
      await addOrgPricingTerm(ORG, { kind: 'tier', tierKey: null, reason: 'r' }, NOW)
    ).toMatchObject({ tierKey: null });
  });

  it('refuses an own-key fee when the app charges none', async () => {
    charges();
    await expect(
      addOrgPricingTerm(ORG, { kind: 'own_key_fee', bps: 100, reason: 'r' }, NOW)
    ).rejects.toMatchObject({ code: 'INVALID', issues: [{ path: 'kind' }] });
    charges({ ...CREDITS, ownKeyFee: true });
    expect(
      await addOrgPricingTerm(ORG, { kind: 'own_key_fee', bps: 100, reason: 'r' }, NOW)
    ).toMatchObject({ kind: 'own_key_fee', bps: 100 });
  });

  it('lists the org’s terms newest first, by their API names', async () => {
    charges();
    term('TIER', JAN, { tierKey: 'partner' });
    term('MARKUP_OVERRIDE', FEB, { bps: 500 });
    const terms = await listOrgPricingTerms(ORG);
    expect(terms.map((t) => t.kind)).toEqual(['markup_override', 'tier']);
  });
});

describe('orgsMissingTier', () => {
  it('lists a pinned org whose tier its version lacks, until it moves to one it has', async () => {
    const v1 = publish(1, JAN, content({ tiers: [{ key: 'standard', label: 'S', markupBps: 1 }] }));
    publish(2, FEB);
    term('VERSION_PIN', JAN, { versionId: v1 });
    term('TIER', JAN, { tierKey: 'partner' });
    expect(await orgsMissingTier(MAR)).toEqual([{ orgId: ORG, versionId: v1, tierKey: 'partner' }]);
    expect(mockRunAsSystem).toHaveBeenCalled();

    // Moved to a tier the version has: no longer listed.
    term('TIER', FEB, { tierKey: 'standard' });
    expect(await orgsMissingTier(MAR)).toEqual([]);
  });

  it('lists an org following the current version once a new version drops its tier', async () => {
    publish(1, JAN);
    term('TIER', JAN, { tierKey: 'partner' });
    expect(await orgsMissingTier(new Date('2027-01-15T00:00:00Z'))).toEqual([]);
    const v2 = publish(2, FEB, content({ tiers: [{ key: 'standard', label: 'S', markupBps: 1 }] }));
    expect(await orgsMissingTier(MAR)).toEqual([{ orgId: ORG, versionId: v2, tierKey: 'partner' }]);
  });

  it('lists an org priced by the earliest version as a late version, when that lacks its tier', async () => {
    const v1 = publish(1, MAR, content({ tiers: [{ key: 'standard', label: 'S', markupBps: 1 }] }));
    term('TIER', JAN, { tierKey: 'partner' });
    expect(await orgsMissingTier(FEB)).toEqual([{ orgId: ORG, versionId: v1, tierKey: 'partner' }]);
  });

  it('does not list an org whose tier term is cleared, or that holds no tier', async () => {
    publish(1, JAN, content({ tiers: [{ key: 'standard', label: 'S', markupBps: 1 }] }));
    term('TIER', JAN, { tierKey: null });
    expect(await orgsMissingTier(MAR)).toEqual([]);
  });
});

describe('modelsWithoutTokenRate', () => {
  const rated = (): PriceBookContent =>
    content({
      tokenRates: { 'claude-sonnet-5-5': { unit: { input: 1n, output: 1n } } },
      fallbackMarkupBps: 2000,
    });

  it('lists a model a charged org used that the version it is on does not rate', async () => {
    charges({ ...CREDITS, rule: 'per_native_token' });
    publish(1, JAN, rated());
    db.costRows = [
      { model: 'claude-sonnet-5-5', orgId: ORG, ownKey: false },
      { model: 'brand-new-model', orgId: ORG, ownKey: false },
      { model: 'brand-new-model', orgId: ORG, ownKey: false },
    ];
    expect(await modelsWithoutTokenRate(aiCharging()!, FEB)).toEqual(['brand-new-model']);
    expect(mockRunAsSystem).toHaveBeenCalled();
    // Counted in the database, never by loading the rows.
    expect(mockPrisma.aiCostLog.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ['model', 'orgId'],
        where: expect.objectContaining({ ownKey: false, isLocal: false }),
      })
    );
  });

  it('leaves out an exempt org, and own-key calls even when the app charges a fee for them', async () => {
    charges({ ...CREDITS, rule: 'per_native_token', ownKeyFee: true });
    publish(1, JAN, { ...rated(), ownKeyFeeBps: 500 });
    db.costRows = [
      { model: 'install-model', orgId: INSTALL_ORG_ID, ownKey: false },
      { model: 'own-key-model', orgId: ORG, ownKey: true },
    ];
    expect(await modelsWithoutTokenRate(aiCharging()!, FEB)).toEqual([]);
  });

  it('reads a pinned org’s own version, not the current one', async () => {
    charges({ ...CREDITS, rule: 'per_native_token' });
    const v1 = publish(1, JAN, content({ fallbackMarkupBps: 2000 }));
    publish(2, FEB, rated());
    term('VERSION_PIN', JAN, { versionId: v1 });
    db.costRows = [{ model: 'claude-sonnet-5-5', orgId: ORG, ownKey: false }];
    expect(await modelsWithoutTokenRate(aiCharging()!, MAR)).toEqual(['claude-sonnet-5-5']);
  });

  it('reads the earliest version for calls made before any version applied', async () => {
    charges({ ...CREDITS, rule: 'per_native_token' });
    publish(1, MAR, rated());
    db.costRows = [{ model: 'brand-new-model', orgId: ORG, ownKey: false }];
    expect(await modelsWithoutTokenRate(aiCharging()!, FEB)).toEqual(['brand-new-model']);
  });

  it('lists nothing while nothing is published', async () => {
    charges({ ...CREDITS, rule: 'per_native_token' });
    db.costRows = [{ model: 'brand-new-model', orgId: ORG, ownKey: false }];
    expect(await modelsWithoutTokenRate(aiCharging()!, FEB)).toEqual([]);
  });
});
