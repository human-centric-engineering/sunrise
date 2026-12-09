/**
 * Unit Tests: the held rule on the org's billing answers (§144 t-1219)
 *
 * **Whatever an app declares, no answer an org can read carries vendor cost,
 * a markup, a tier's rate or how cost converts** (owner ruling, 2026-12-06,
 * held by Sunrise under every display setting). The org's balance, its
 * automatic top-up and its postpaid AI use are asked over the REAL routes,
 * the REAL views (`orgBalanceView`, `topUpView`, `topUpTerms`,
 * `orgPeriodChargesView`), the real policy and `toWire`; only Prisma, the
 * price list and the provider are mocked, and the rows and price list they
 * return are laced with sentinel pricing. Every combination of the display
 * settings is asked, and the whole answer text is searched.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import type { NextRequest } from 'next/server';

import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';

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
vi.mock('next-intl/server', () => ({ getLocale: vi.fn(async () => 'en') }));

interface MockDb {
  org: { findUnique: Mock };
  orgMembership: { findUnique: Mock };
  aiApiKey: { findFirst: Mock; update: Mock };
  orgSupportGrant: { findFirst: Mock };
  orgBillingAccount: { findUnique: Mock };
  billingLot: { findMany: Mock; aggregate: Mock };
  billingLedgerEntry: { findMany: Mock };
  billingPayment: { findFirst: Mock; findMany: Mock };
  topUpConsent: { findFirst: Mock };
  user: { findUnique: Mock };
  $queryRaw: Mock;
}
const mockDb = vi.hoisted((): MockDb => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  aiApiKey: { findFirst: vi.fn(), update: vi.fn() },
  orgSupportGrant: { findFirst: vi.fn() },
  orgBillingAccount: { findUnique: vi.fn() },
  billingLot: { findMany: vi.fn(), aggregate: vi.fn() },
  billingLedgerEntry: { findMany: vi.fn() },
  billingPayment: { findFirst: vi.fn(), findMany: vi.fn() },
  topUpConsent: { findFirst: vi.fn() },
  user: { findUnique: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock('@/lib/db/client', () => ({ prisma: mockDb }));

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/api/context', () => ({ getRouteLogger: vi.fn(async () => mockLog) }));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

const mockAiCharging = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/plans', () => ({
  aiCharging: mockAiCharging,
  billingTaxMode: () => 'none',
}));

vi.mock('@/lib/tenancy/context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/context')>()),
  runAsOrg: (_orgId: string, fn: () => unknown) => fn(),
}));

const fakeProvider = vi.hoisted(() => ({
  key: 'stripe',
  capabilities: { chargeWithoutCustomer: true },
  chargeForPack: vi.fn(),
  fetchPayment: vi.fn(),
}));
vi.mock('@/lib/billing/config', () => ({
  billingProvider: async () => fakeProvider,
  billingProviderChargesWithoutCustomer: () => true,
}));

const mockOrgCurrency = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/packs', () => ({ orgCurrency: mockOrgCurrency }));

const mockResolveOrgPricing = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/price-book', () => ({
  resolveOrgPricing: mockResolveOrgPricing,
  priceBookVersionAt: vi.fn(),
}));

const mockLoadSubscription = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/subscriptions', () => ({
  loadOrgSubscription: mockLoadSubscription,
  lockOrgBilling: vi.fn(),
}));

const mockChargeWithin = vi.hoisted(() => vi.fn());
const mockPostpaidCurrency = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/postpaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/postpaid')>()),
  aiChargeMicrosWithin: mockChargeWithin,
  postpaidCurrency: mockPostpaidCurrency,
}));

import { GET as getBalance } from '@/app/api/v1/orgs/[id]/billing/balance/route';
import { GET as getTopUp } from '@/app/api/v1/orgs/[id]/billing/top-up/route';
import { GET as getAiUse } from '@/app/api/v1/orgs/[id]/billing/ai-use/route';
import { __resetAuthorizationPolicyForTests } from '@/lib/auth/authorization';
import {
  defaultDisplay,
  type AiCharging,
  type AiChargingDisplay,
  type BillingPageSection,
} from '@/lib/billing/ai-charging';
import { createMockAuthSession } from '@/tests/helpers/auth';

const ORG = 'cmorg000000000000000other';

/** Sentinels: values only pricing, cost or conversion could put in an answer. */
const FORBIDDEN_KEYS = [
  'markupBps',
  'tierKey',
  'ruleKey',
  'microsPerUsd',
  'costLogId',
  'costUsd',
  'totalCostUsd',
  'priceBookVersionId',
  'usedFallback',
  'lateVersion',
  'ownKey',
  'notCharged',
];
const FORBIDDEN_VALUES = [
  '4321', // markupBps
  '777777', // microsPerUsd
  '31337', // a tier's rate
  '0.0123456', // a call's cost
  '0.012346',
  'cost-row-9', // costLogId
  'ver-secret', // price book version id
  'premium-tier',
  'cost_plus_markup',
];

function charging(display: AiChargingDisplay, overrides: Partial<AiCharging> = {}): AiCharging {
  return {
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: 500n,
    ownKeyFee: false,
    refundRule: 'claw_back',
    topUpMaximumIncludesTax: true,
    exempt: () => false,
    display,
    ...overrides,
  };
}

function ownerActing(): void {
  const base = createMockAuthSession();
  mockGetSession.mockResolvedValue({
    session: { ...base.session, activeOrgId: ORG },
    user: { ...base.user, role: 'USER' },
  });
  mockDb.orgMembership.findUnique.mockResolvedValue({
    role: ORG_OWNER_ROLE,
    org: { status: 'ACTIVE' },
  });
}

/** A price list version laced with everything an org must not see. */
function pricedVersion(): unknown {
  return {
    version: {
      id: 'ver-secret',
      number: 3,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      content: {
        packs: [
          {
            key: 'starter',
            label: 'Starter',
            expiresAfterDays: 365,
            prices: { gbp: { priceMinor: 1000n, taxInclusive: true, micros: 10_000_000n } },
          },
        ],
        unitValue: { gbp: 80_000n },
        microsPerUsd: { gbp: 777_777n },
        tiers: [{ key: 'premium-tier', markupBps: 4321, rateMicros: 31_337n }],
      },
    },
    lateVersion: true,
    pinned: true,
    tierKey: 'premium-tier',
    missingTierKey: null,
    markupBps: 4321,
    markupOverridden: true,
    ownKeyFeeBps: 4321,
  };
}

/** A ledger row as a careless read could return it: pricing and cost columns included. */
function pricedRow(id: string, kind: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind,
    amountMicros: -30n,
    balanceAfterMicros: 970n,
    activityKey: 'chat',
    operation: 'chat_turn',
    reason: 'Support chat',
    occurredAt: new Date('2026-12-05T10:00:00.000Z'),
    lot: null,
    markupBps: 4321,
    tierKey: 'premium-tier',
    ruleKey: 'cost_plus_markup',
    priceBookVersionId: 'ver-secret',
    usedFallback: true,
    lateVersion: true,
    ownKey: true,
    notCharged: false,
    totalCostUsd: 0.0123456,
    costUsd: '0.012346',
    microsPerUsd: 777_777n,
    costLogId: 'cost-row-9',
    ...extra,
  };
}

function request(path: string): NextRequest {
  return new Request(
    `http://localhost/api/v1/orgs/${ORG}/billing/${path}`
  ) as unknown as NextRequest;
}

async function ask(
  route: typeof getBalance,
  path: string
): Promise<{ status: number; text: string }> {
  const res = await route(request(path), { params: Promise.resolve({ id: ORG }) });
  return { status: res.status, text: await res.text() };
}

function expectHeld(text: string, except: readonly string[] = []): void {
  for (const key of FORBIDDEN_KEYS) {
    if (!except.includes(key)) expect(text, `key ${key}`).not.toContain(key);
  }
  for (const value of FORBIDDEN_VALUES) {
    if (!except.includes(value)) expect(text, `value ${value}`).not.toContain(value);
  }
}

interface Combo {
  name: string;
  display: AiChargingDisplay;
}

/** Every combination: worth × grant reason × low level (default, custom, never) × sections (all, one). */
function combos(): Combo[] {
  const base = defaultDisplay(500n);
  const out: Combo[] = [];
  for (const showWorth of [true, false]) {
    for (const showGrantReason of [true, false]) {
      for (const [lowName, lowBalanceMicros] of [
        ['default', base.lowBalanceMicros],
        ['custom', 7_777n],
        ['never', null],
      ] as const) {
        for (const [secName, sections] of [
          ['all', base.sections],
          ['one', ['balance'] as BillingPageSection[]],
        ] as const) {
          out.push({
            name: `[worth ${showWorth ? 'on' : 'off'} | reason ${showGrantReason ? 'on' : 'off'} | low ${lowName} | ${secName}]`,
            display: { showWorth, showGrantReason, lowBalanceMicros, sections },
          });
        }
      }
    }
  }
  return out;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetAuthorizationPolicyForTests();
  for (const key of Object.keys(envOverrides)) delete envOverrides[key];
  envOverrides.TENANCY_MODE = 'multi';
  ownerActing();

  mockDb.aiApiKey.findFirst.mockResolvedValue(null);
  mockDb.orgSupportGrant.findFirst.mockResolvedValue(null);
  mockDb.org.findUnique.mockImplementation(async (args: { where: { id: string } }) => ({
    id: args.where.id,
    status: 'ACTIVE',
    name: 'Acme',
  }));
  mockDb.orgBillingAccount.findUnique.mockResolvedValue({
    currency: 'gbp',
    balanceMicros: 1_240_000_000n,
    topUpEnabled: true,
    topUpThresholdMicros: 5_000_000n,
    topUpPackKey: 'starter',
    topUpMonthlyMaximumMinor: 5000n,
    topUpPausedAt: null,
    topUpDueAt: null,
    topUpMaximumNotifiedAt: null,
  });
  mockDb.billingLot.aggregate.mockResolvedValue({ _sum: { remainingMicros: null } });
  mockDb.billingLot.findMany.mockResolvedValue([
    {
      id: 'lot1',
      kind: 'GRANT',
      amountMicros: 100n,
      remainingMicros: 40n,
      expiresAt: null,
      createdAt: new Date('2026-12-01T00:00:00.000Z'),
    },
  ]);
  mockDb.billingLedgerEntry.findMany.mockResolvedValue([
    pricedRow('e1', 'ACTIVITY'),
    pricedRow('e2', 'GRANT'),
    pricedRow('e3', 'USAGE'),
    pricedRow('e4', 'PURCHASE', {
      lot: {
        kind: 'PURCHASE',
        planKey: null,
        periodStart: null,
        payment: {
          packKey: 'starter',
          topUp: true,
          amountMinor: 1000n,
          taxMinor: 0n,
          currency: 'gbp',
        },
      },
    }),
  ]);
  mockDb.billingPayment.findFirst.mockResolvedValue(null);
  mockDb.billingPayment.findMany.mockResolvedValue([
    {
      expectedMinor: 1000n,
      taxInclusive: true,
      amountMinor: 1000n,
      taxMinor: 0n,
      markupBps: 4321,
      priceBookVersionId: 'ver-secret',
    },
  ]);
  mockDb.topUpConsent.findFirst.mockResolvedValue({
    id: 'consent1',
    agreedAt: new Date('2026-12-02T00:00:00.000Z'),
    userId: 'user_priya',
    text: 'the agreed terms',
    locale: 'en',
  });
  mockDb.user.findUnique.mockResolvedValue({ name: 'Priya Nair' });

  mockOrgCurrency.mockResolvedValue('gbp');
  mockResolveOrgPricing.mockResolvedValue(pricedVersion());
  mockLoadSubscription.mockResolvedValue(null);
  mockPostpaidCurrency.mockResolvedValue('gbp');
  mockChargeWithin.mockResolvedValue(18_734_480n);
  // The period's recent charges, read raw: a row with pricing columns the
  // query never selects, to prove none can reach the answer.
  mockDb.$queryRaw.mockResolvedValue([{ ...pricedRow('e3', 'USAGE'), amountMicros: '-30' }]);
});

describe.each(combos())('display $name', ({ display }) => {
  it('the balance answer carries no cost, markup, tier rate or conversion', async () => {
    mockAiCharging.mockReturnValue(charging(display));

    const { status, text } = await ask(getBalance, 'balance');

    // A real answer, not an error body that would pass vacuously.
    expect(status).toBe(200);
    expect(text).toContain('"balanceMicros":"1240000000"');
    expect(text).toContain('"packs":[{"key":"starter"');
    expectHeld(text);
    // The display values the org IS given, by the setting.
    expect(text.includes('"worth"')).toBe(display.showWorth);
    expect(text.includes('80000')).toBe(display.showWorth);
  });

  it('the top-up answer, with its terms, carries none of them either', async () => {
    mockAiCharging.mockReturnValue(charging(display, { way: 'prepaid_money', unit: null }));

    const { status, text } = await ask(
      getTopUp,
      'top-up?thresholdMicros=5000000&packKey=starter&monthlyMaximumMinor=5000'
    );

    expect(status).toBe(200);
    expect(text).toContain('"agreedBy":"Priya Nair"');
    expect(text).toContain('"digest"');
    // `priceBookVersionId` on the terms is asked in its own test below.
    expectHeld(text, ['priceBookVersionId', 'ver-secret']);
  });

  it('the postpaid AI-use answer carries none of them either', async () => {
    mockAiCharging.mockReturnValue(charging(display, { way: 'postpaid', unit: null }));

    const { status, text } = await ask(getAiUse, 'ai-use');

    expect(status).toBe(200);
    expect(text).toContain('"chargedMinor":"1873"');
    expectHeld(text);
  });
});

describe('the top-up terms', () => {
  it('carry no price list version id, which is not the org’s to read', async () => {
    mockAiCharging.mockReturnValue(
      charging(defaultDisplay(500n), { way: 'prepaid_money', unit: null })
    );

    const { text } = await ask(
      getTopUp,
      'top-up?thresholdMicros=5000000&packKey=starter&monthlyMaximumMinor=5000'
    );

    expect(text).toContain('"digest"');
    // `topUpTerms()` returns `priceBookVersionId` for the consent it writes;
    // the route strips it, since the held rule lists it with the pricing
    // columns.
    expect(text).not.toContain('priceBookVersionId');
    expect(text).not.toContain('ver-secret');
  });
});

describe('the answers are real answers', () => {
  it('lets the display values through that the org may be given, to prove the search is not vacuous', async () => {
    mockAiCharging.mockReturnValue(charging(defaultDisplay(500n)));

    const { text } = await ask(getBalance, 'balance');

    // `unitValueMicros` is the one price-list figure the org may have; it is
    // not `microsPerUsd`, and the search above would catch the latter.
    expect(text).toContain('"unitValueMicros":"80000"');
    expect(text).toContain('"amountMinor":"9920"');
  });

  it('the search does catch a leak: it flags the sentinel row text when a row is printed whole', () => {
    const leaked = JSON.stringify({ e: { markupBps: 4321, costLogId: 'cost-row-9' } });

    expect(() => expectHeld(leaked)).toThrow();
  });
});
