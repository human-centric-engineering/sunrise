/**
 * Unit Tests: the billing webhook (§139 t-1094)
 *
 * The real `handleBillingWebhook()` over an in-memory subscription table and
 * event ledger behind a mocked Prisma whose `$transaction` rolls back on a
 * throw, and a fake provider that holds each subscription's current state the
 * way Stripe does: an event names a subscription, and what is applied is
 * whatever the provider holds when it is fetched. `applyPlan()` is replaced by
 * a recorder whose answer is idempotent, since its own writes are t-1093's
 * tests.
 *
 * Pins the spec's rules: nothing is read before the signature verifies; a
 * replay changes nothing; deliveries in any order end on the provider's state;
 * a failure part-way commits nothing, so the retry applies it; the lapsed
 * rule (past due keeps the plan, cancelled or unpaid applies the fallback,
 * none turns the lapsed plan's switches off, incomplete applies nothing); and
 * when a subscription is adopted, replaced, or refused.
 *
 * The same on a real database, RLS on: `npm run smoke:billing-webhook`.
 *
 * @see lib/billing/webhook.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const mockForgetOrgCap = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/llm/spend-caps', () => ({ forgetOrgCap: mockForgetOrgCap }));

const mockAudit = vi.hoisted(() => vi.fn());
vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({ logAdminAction: mockAudit }));

// A pack's payment (§144 t-1217): reconciling it is payments.test.ts's; here,
// only what the webhook hands it and does with the answer.
const mockReconcile = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/payments', () => ({ reconcilePayment: mockReconcile }));

const mockNotifyMoved = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/balance/ledger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/ledger')>()),
  notifyBalanceMoved: mockNotifyMoved,
}));

// ─── Plans ──────────────────────────────────────────────────────────────────

interface Plan {
  key: string;
  label: string;
  description: string;
  switches: Record<string, boolean>;
  meterLimits: Record<string, number | null>;
  aiBudgetUsd: number | null | undefined;
  priceLookupKey: string | null;
}

const plans = vi.hoisted(() => ({
  list: [] as Plan[],
  fallback: null as string | null,
  /** The app's way to charge for AI use: none, unless a test chooses postpaid. */
  aiCharging: null as { way: string; currencies: string[] } | null,
}));
vi.mock('@/lib/billing/plans', () => ({
  registeredPlans: () => plans.list,
  planOf: (key: string) => plans.list.find((p) => p.key === key),
  fallbackPlan: () => plans.list.find((p) => p.key === plans.fallback) ?? null,
  aiCharging: () => plans.aiCharging,
}));

function plan(key: string, overrides: Partial<Plan> = {}): Plan {
  return {
    key,
    label: key,
    description: '',
    switches: {},
    meterLimits: {},
    aiBudgetUsd: undefined,
    priceLookupKey: null,
    ...overrides,
  };
}

// ─── The org's settings, as applyPlan would leave them ──────────────────────

const settings = vi.hoisted(() => new Map<string, Record<string, unknown>>());
const mockApplyPlan = vi.hoisted(() =>
  vi.fn(async (orgId: string, p: { switches: Record<string, boolean>; aiBudgetUsd?: unknown }) => {
    const before = settings.get(orgId) ?? {};
    const after = {
      ...before,
      switches: { ...((before.switches as object) ?? {}), ...p.switches },
      ...(p.aiBudgetUsd !== undefined ? { aiBudgetUsd: p.aiBudgetUsd } : {}),
    };
    const changed = JSON.stringify(before) !== JSON.stringify(after);
    if (changed) settings.set(orgId, after);
    return {
      changed,
      switches: changed ? { from: before.switches ?? null, to: after.switches } : null,
      meterLimits: null,
      aiBudgetUsd:
        changed && before.aiBudgetUsd !== after.aiBudgetUsd
          ? { from: (before.aiBudgetUsd as number) ?? null, to: after.aiBudgetUsd as number }
          : null,
    };
  })
);
vi.mock('@/lib/billing/apply-plan', () => ({ applyPlan: mockApplyPlan }));

// Writing the subscription's currency to the org's account is postpaid.test.ts's;
// here, only when the webhook asks for it and with what.
const mockSyncCurrency = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _orgId: string, _currency: string | null | undefined) => 'set')
);
vi.mock('@/lib/billing/balance/postpaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/billing/balance/postpaid')>()),
  syncSubscriptionCurrency: mockSyncCurrency,
}));

// The settings slice's own read-modify-write is org-settings.test.ts; here,
// that a subscription settles the plan a signup chose (§139 t-1096).
const mockTakeSignupPlan = vi.hoisted(() => vi.fn(async () => null));
// Closing a period for usage reports (§139 t-1097): that the webhook hands the
// stored period and the sync to the close is pinned here; where it closes, and
// what closing writes, is usage-report.test.ts.
const mockCloseSynced = vi.hoisted(() =>
  vi.fn(async (_db: unknown, _stored: unknown, _subscription: unknown) => true)
);
vi.mock('@/lib/billing/usage-report', () => ({ closeSyncedPeriod: mockCloseSynced }));

vi.mock('@/lib/tenancy/org-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/tenancy/org-settings')>()),
  takeOrgSignupPlan: mockTakeSignupPlan,
}));

// ─── The database ───────────────────────────────────────────────────────────

interface RecordRow {
  orgId: string;
  planKey: string | null;
  provider: string | null;
  customerRef: string | null;
  subscriptionRef: string | null;
  status: 'INCOMPLETE' | 'ACTIVE' | 'PAST_DUE' | 'ENDED';
  providerStatus: string | null;
  cancelAtPeriodEnd: boolean;
  periodStart: Date | null;
  periodEnd: Date | null;
  endedAt?: Date | null;
  currency?: string | null;
  planAppliedAt: Date | null;
}
interface LedgerRow {
  provider: string;
  eventId: string;
  eventType: string;
  outcome: string;
  orgId: string;
}

const db = vi.hoisted(() => ({
  orgs: new Set<string>(),
  records: new Map<string, RecordRow>(),
  ledger: [] as LedgerRow[],
}));

const mockPrisma = vi.hoisted(() => {
  const pick = (row: Record<string, unknown>, select?: Record<string, boolean>) =>
    select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k] ?? null])) : { ...row };
  const client = {
    org: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        db.orgs.has(where.id) ? { id: where.id } : null
      ),
    },
    orgBillingSubscription: {
      findUnique: vi.fn(
        async ({
          where,
          select,
        }: {
          where: {
            orgId?: string;
            provider_customerRef?: { provider: string; customerRef: string };
          };
          select?: Record<string, boolean>;
        }) => {
          let row: RecordRow | undefined;
          if (where.orgId) row = db.records.get(where.orgId);
          else if (where.provider_customerRef) {
            const { provider, customerRef } = where.provider_customerRef;
            row = [...db.records.values()].find(
              (r) => r.provider === provider && r.customerRef === customerRef
            );
          }
          return row ? pick({ ...row }, select) : null;
        }
      ),
      upsert: vi.fn(
        async ({
          where,
          create,
          update,
        }: {
          where: { orgId: string };
          create: Partial<RecordRow>;
          update: Partial<RecordRow>;
        }) => {
          const existing = db.records.get(where.orgId);
          const row: RecordRow = existing
            ? { ...existing, ...update }
            : {
                orgId: where.orgId,
                planKey: null,
                provider: null,
                customerRef: null,
                subscriptionRef: null,
                status: 'ACTIVE',
                providerStatus: null,
                cancelAtPeriodEnd: false,
                periodStart: null,
                periodEnd: null,
                planAppliedAt: null,
                ...create,
              };
          db.records.set(where.orgId, row);
          return row;
        }
      ),
    },
    billingWebhookEvent: {
      createMany: vi.fn(async ({ data }: { data: LedgerRow[] }) => {
        let count = 0;
        for (const row of data) {
          // The unique key on (provider, eventId), ON CONFLICT DO NOTHING.
          if (db.ledger.some((r) => r.provider === row.provider && r.eventId === row.eventId)) {
            continue;
          }
          db.ledger.push({ ...row });
          count += 1;
        }
        return { count };
      }),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { provider_eventId: { provider: string; eventId: string } };
          data: { outcome: string };
        }) => {
          const row = db.ledger.find(
            (r) =>
              r.provider === where.provider_eventId.provider &&
              r.eventId === where.provider_eventId.eventId
          );
          if (!row) throw new Error('no ledger row');
          row.outcome = data.outcome;
          return row;
        }
      ),
    },
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, orgId: string) =>
      db.orgs.has(orgId) ? [{ id: orgId }] : []
    ),
    // All or nothing: a throw restores what was there before.
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const before = {
        records: new Map([...db.records].map(([k, v]) => [k, { ...v }])),
        ledger: db.ledger.map((r) => ({ ...r })),
        settings: new Map([...settings].map(([k, v]) => [k, structuredClone(v)])),
      };
      try {
        return await fn(client);
      } catch (error) {
        db.records = before.records;
        db.ledger = before.ledger;
        settings.clear();
        for (const [k, v] of before.settings) settings.set(k, v);
        throw error;
      }
    }),
  };
  return client;
});
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

// ─── The provider ───────────────────────────────────────────────────────────

import type { BillingEvent, BillingProvider, ProviderSubscription } from '@/lib/billing/provider';
import { BillingSignatureError } from '@/lib/billing/provider';

const remote = vi.hoisted(() => ({ subscriptions: new Map<string, unknown>() }));

function sub(ref: string, overrides: Partial<ProviderSubscription> = {}): ProviderSubscription {
  return {
    ref,
    customerRef: 'cus_a',
    status: 'active',
    providerStatus: 'active',
    priceLookupKeys: ['pro_monthly'],
    periodStart: new Date('2026-11-01T00:00:00Z'),
    periodEnd: new Date('2026-12-01T00:00:00Z'),
    cancelAtPeriodEnd: false,
    endedAt: null,
    live: true,
    orgId: 'org_a',
    ...overrides,
  };
}

/** Put the provider's current state for a subscription. */
function holds(subscription: ProviderSubscription): void {
  remote.subscriptions.set(subscription.ref, subscription);
}

const fake = vi.hoisted((): { provider: unknown } => ({ provider: null }));
function makeProvider(): BillingProvider {
  return {
    key: 'stripe',
    createCheckout: vi.fn(),
    openPortal: vi.fn(),
    expireOpenCheckouts: vi.fn(),
    parseWebhook: vi.fn(async ({ rawBody, headers }: { rawBody: string; headers: Headers }) => {
      if (headers.get('x-signature') !== 'good') throw new BillingSignatureError();
      return JSON.parse(rawBody) as BillingEvent;
    }),
    fetchSubscription: vi.fn(
      async (ref: string) => (remote.subscriptions.get(ref) as ProviderSubscription) ?? null
    ),
    listLiveSubscriptions: vi.fn(async (customerRef: string) =>
      [...remote.subscriptions.values()]
        .map((s) => s as ProviderSubscription)
        .filter((s) => s.customerRef === customerRef && s.live)
    ),
    findCustomerRefs: vi.fn(async () => []),
    reportUsage: vi.fn(),
    cancelSubscription: vi.fn(),
  };
}
vi.mock('@/lib/billing/config', () => ({ billingProvider: async () => fake.provider }));

import { handleBillingWebhook } from '@/lib/billing/webhook';

const ORG = 'org_a';
let provider: BillingProvider;
let eventSeq = 0;

function deliver(
  event: Partial<BillingEvent> & { subscriptionRef: string | null },
  options: { signature?: string; providerKey?: string } = {}
) {
  const full: BillingEvent = {
    id: event.id ?? `evt_${++eventSeq}`,
    kind: event.kind ?? 'subscription_changed',
    providerType: event.providerType ?? 'customer.subscription.updated',
    customerRef: event.customerRef === undefined ? 'cus_a' : event.customerRef,
    subscriptionRef: event.subscriptionRef,
  };
  return handleBillingWebhook({
    providerKey: options.providerKey ?? 'stripe',
    rawBody: JSON.stringify(full),
    headers: new Headers({ 'x-signature': options.signature ?? 'good' }),
  });
}

function stored(): RecordRow | undefined {
  return db.records.get(ORG);
}

/** The org has been through checkout: its customer is stored, no subscription yet. */
function linkCustomer(customerRef = 'cus_a'): void {
  db.records.set(ORG, {
    orgId: ORG,
    planKey: 'free',
    provider: 'stripe',
    customerRef,
    subscriptionRef: null,
    status: 'ACTIVE',
    providerStatus: null,
    cancelAtPeriodEnd: false,
    periodStart: null,
    periodEnd: null,
    planAppliedAt: new Date(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  db.orgs = new Set([ORG]);
  db.records = new Map();
  db.ledger = [];
  settings.clear();
  remote.subscriptions.clear();
  plans.list = [
    plan('free', { switches: { reports: false } }),
    plan('pro', { switches: { reports: true }, aiBudgetUsd: 100, priceLookupKey: 'pro_monthly' }),
    plan('team', { switches: { reports: true, sso: true }, priceLookupKey: 'team_monthly' }),
  ];
  plans.fallback = 'free';
  plans.aiCharging = null;
  provider = makeProvider();
  fake.provider = provider;
});

describe('verify first', () => {
  it('refuses a bad signature before anything is read or written', async () => {
    holds(sub('sub_1'));
    linkCustomer();

    const result = await deliver({ subscriptionRef: 'sub_1' }, { signature: 'forged' });

    expect(result).toEqual({ status: 'bad_signature' });
    expect(mockPrisma.orgBillingSubscription.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(provider.fetchSubscription).not.toHaveBeenCalled();
    expect(db.ledger).toEqual([]);
  });

  it('answers billing off, reading nothing, when no provider is on or the URL names another', async () => {
    fake.provider = null;
    expect(await deliver({ subscriptionRef: 'sub_1' })).toEqual({ status: 'billing_off' });

    fake.provider = provider;
    expect(await deliver({ subscriptionRef: 'sub_1' }, { providerKey: 'paddle' })).toEqual({
      status: 'billing_off',
    });
    expect(provider.parseWebhook).not.toHaveBeenCalled();
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('answers an event type it does not act on without reading or writing', async () => {
    const result = await deliver({ kind: 'ignored', subscriptionRef: null, customerRef: null });
    expect(result).toMatchObject({ status: 'ignored' });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('finding the org', () => {
  it('finds it by the stored customer, and puts it on the plan it bought', async () => {
    linkCustomer();
    holds(sub('sub_1'));

    const result = await deliver({
      kind: 'checkout_completed',
      providerType: 'checkout.session.completed',
      subscriptionRef: 'sub_1',
    });

    expect(result).toEqual({
      status: 'recorded',
      eventId: expect.any(String),
      orgId: ORG,
      outcome: 'applied',
    });
    expect(stored()).toMatchObject({
      planKey: 'pro',
      subscriptionRef: 'sub_1',
      status: 'ACTIVE',
      providerStatus: 'active',
      periodEnd: new Date('2026-12-01T00:00:00Z'),
    });
    expect(stored()?.planAppliedAt).toBeInstanceOf(Date);
    expect(mockApplyPlan).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ key: 'pro' }),
      expect.anything()
    );
    expect(db.ledger).toEqual([
      expect.objectContaining({
        orgId: ORG,
        eventType: 'checkout.session.completed',
        outcome: 'applied',
      }),
    ]);
  });

  it('falls back to the org id in the subscription metadata, and links the customer', async () => {
    // A checkout whose local write of the customer reference never landed.
    holds(sub('sub_1', { customerRef: 'cus_new' }));

    const result = await deliver({ subscriptionRef: 'sub_1', customerRef: 'cus_new' });

    expect(result).toMatchObject({ status: 'recorded', orgId: ORG, outcome: 'applied' });
    expect(stored()).toMatchObject({
      provider: 'stripe',
      customerRef: 'cus_new',
      subscriptionRef: 'sub_1',
      planKey: 'pro',
    });
  });

  it('drops an event that names no org that exists, writing nothing', async () => {
    holds(sub('sub_1', { orgId: 'org_erased', customerRef: 'cus_gone' }));

    const result = await deliver({ subscriptionRef: 'sub_1', customerRef: 'cus_gone' });

    expect(result).toMatchObject({ status: 'no_org' });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(db.ledger).toEqual([]);
    expect(mockLogger.warn).toHaveBeenCalled();
  });

  it('drops an event whose metadata org id is not an id', async () => {
    holds(sub('sub_1', { orgId: "x' OR 1=1", customerRef: 'cus_x' }));
    const result = await deliver({ subscriptionRef: 'sub_1', customerRef: 'cus_x' });
    expect(result).toMatchObject({ status: 'no_org' });
    expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
  });
});

describe('replays', () => {
  it('records an event once: a replay changes nothing and writes no second audit row', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    const event = { id: 'evt_same', subscriptionRef: 'sub_1' };

    const first = await deliver(event);
    const recordAfterFirst = structuredClone(stored());
    const second = await deliver(event);

    expect(first).toMatchObject({ status: 'recorded', outcome: 'applied' });
    expect(second).toEqual({ status: 'replay', eventId: 'evt_same', orgId: ORG });
    expect(stored()).toEqual(recordAfterFirst);
    expect(mockApplyPlan).toHaveBeenCalledTimes(1);
    expect(mockAudit).toHaveBeenCalledTimes(1);
    expect(db.ledger).toHaveLength(1);
  });

  it('a new event about a state already applied is recorded as unchanged, with no audit row', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    await deliver({ subscriptionRef: 'sub_1' });
    mockAudit.mockClear();

    const again = await deliver({ subscriptionRef: 'sub_1' });

    expect(again).toMatchObject({ status: 'recorded', outcome: 'unchanged' });
    expect(mockAudit).not.toHaveBeenCalled();
  });
});

describe('order', () => {
  it('a late "active" after the cancellation still ends on the fallback plan', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    await deliver({ subscriptionRef: 'sub_1' });
    // The provider cancels it; the cancellation arrives first, the older
    // update after it.
    holds(sub('sub_1', { status: 'ended', providerStatus: 'canceled', live: false }));

    await deliver({ subscriptionRef: 'sub_1', providerType: 'customer.subscription.deleted' });
    await deliver({ subscriptionRef: 'sub_1', providerType: 'customer.subscription.updated' });

    expect(stored()).toMatchObject({ status: 'ENDED', planKey: 'free' });
  });

  it('an upgrade and a cancellation in either order end on the provider’s state', async () => {
    for (const order of [
      ['upgrade', 'cancel'],
      ['cancel', 'upgrade'],
    ]) {
      db.records = new Map();
      db.ledger = [];
      settings.clear();
      linkCustomer();
      holds(sub('sub_1'));
      await deliver({ subscriptionRef: 'sub_1' });
      // Both happen at the provider before either event arrives.
      holds(
        sub('sub_1', {
          priceLookupKeys: ['team_monthly'],
          status: 'ended',
          providerStatus: 'canceled',
          live: false,
        })
      );
      for (const step of order) {
        await deliver({
          subscriptionRef: 'sub_1',
          providerType:
            step === 'cancel' ? 'customer.subscription.deleted' : 'customer.subscription.updated',
        });
      }
      expect(stored(), order.join(' then ')).toMatchObject({ status: 'ENDED', planKey: 'free' });
    }
  });

  it('a failure part-way commits nothing, so the retry is not mistaken for a replay', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    mockApplyPlan.mockRejectedValueOnce(new Error('database went away'));

    await expect(deliver({ id: 'evt_crash', subscriptionRef: 'sub_1' })).rejects.toThrow(
      'database went away'
    );
    expect(db.ledger).toEqual([]);
    expect(stored()?.subscriptionRef).toBeNull();

    const retried = await deliver({ id: 'evt_crash', subscriptionRef: 'sub_1' });
    expect(retried).toMatchObject({ status: 'recorded', outcome: 'applied' });
    expect(stored()).toMatchObject({ planKey: 'pro', subscriptionRef: 'sub_1' });
  });

  it('fetches inside the lock, after the ledger row is in', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    await deliver({ subscriptionRef: 'sub_1' });

    const lock = mockPrisma.$executeRaw.mock.invocationCallOrder[0];
    const ledger = mockPrisma.billingWebhookEvent.createMany.mock.invocationCallOrder[0];
    const fetches = vi.mocked(provider.fetchSubscription).mock.invocationCallOrder;
    expect(lock).toBeLessThan(ledger);
    expect(fetches.some((at) => at > ledger)).toBe(true);
  });
});

describe('lapsed subscriptions', () => {
  beforeEach(async () => {
    linkCustomer();
    holds(sub('sub_1'));
    await deliver({ subscriptionRef: 'sub_1' });
    mockApplyPlan.mockClear();
  });

  it('past due keeps the plan', async () => {
    holds(sub('sub_1', { status: 'past_due', providerStatus: 'past_due' }));
    await deliver({ kind: 'payment_failed', subscriptionRef: 'sub_1' });
    expect(stored()).toMatchObject({ status: 'PAST_DUE', planKey: 'pro' });
  });

  it.each(['canceled', 'unpaid'])('%s applies the fallback plan', async (providerStatus) => {
    holds(sub('sub_1', { status: 'ended', providerStatus, live: providerStatus === 'unpaid' }));
    await deliver({ subscriptionRef: 'sub_1' });
    expect(stored()).toMatchObject({ status: 'ENDED', planKey: 'free', providerStatus });
    expect(mockApplyPlan).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ key: 'free' }),
      expect.anything()
    );
    expect(settings.get(ORG)?.switches).toEqual({ reports: false });
  });

  it('with no fallback plan, turns off every switch the lapsed plan decided, and only those', async () => {
    plans.fallback = null;
    holds(sub('sub_1', { status: 'ended', providerStatus: 'canceled', live: false }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(stored()).toMatchObject({ status: 'ENDED', planKey: null });
    expect(mockApplyPlan).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({
        switches: { reports: false },
        meterLimits: {},
        aiBudgetUsd: undefined,
      }),
      expect.anything()
    );
  });

  it('cancelling at period end keeps the plan until the provider ends it', async () => {
    holds(sub('sub_1', { cancelAtPeriodEnd: true }));
    await deliver({ subscriptionRef: 'sub_1' });
    expect(stored()).toMatchObject({ status: 'ACTIVE', planKey: 'pro', cancelAtPeriodEnd: true });
  });

  it('forgets the cached AI budget after the commit when the budget changed', async () => {
    mockForgetOrgCap.mockClear();
    holds(sub('sub_1', { status: 'ended', providerStatus: 'canceled', live: false }));
    plans.list = plans.list.map((p) => (p.key === 'free' ? { ...p, aiBudgetUsd: 5 } : p));
    await deliver({ subscriptionRef: 'sub_1' });
    expect(mockForgetOrgCap).toHaveBeenCalledWith(ORG);
  });
});

describe('the plan a signup chose (§139 t-1096)', () => {
  it('is settled by a subscription that gives access, whichever plan it is on', async () => {
    linkCustomer();
    holds(sub('sub_1'));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(mockTakeSignupPlan).toHaveBeenCalledTimes(1);
    const [orgId, accept] = mockTakeSignupPlan.mock.calls[0] as unknown as [
      string,
      (key: string) => boolean,
    ];
    expect(orgId).toBe(ORG);
    expect(accept('pro')).toBe(true);
    expect(accept('team')).toBe(true);
  });

  it('is left waiting by an incomplete first payment, for the owner to try again', async () => {
    linkCustomer();
    holds(sub('sub_1', { status: 'incomplete', providerStatus: 'incomplete' }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(mockTakeSignupPlan).not.toHaveBeenCalled();
  });
});

describe('incomplete and unknown prices', () => {
  it('an incomplete first payment applies nothing: the org keeps what it had', async () => {
    linkCustomer();
    holds(sub('sub_1', { status: 'incomplete', providerStatus: 'incomplete' }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(stored()).toMatchObject({
      status: 'INCOMPLETE',
      planKey: 'free',
      subscriptionRef: 'sub_1',
    });
    expect(mockApplyPlan).not.toHaveBeenCalled();
  });

  it('a price no plan names records the status and leaves the plan, with a warning', async () => {
    linkCustomer();
    holds(sub('sub_1', { priceLookupKeys: ['made_in_dashboard'] }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(stored()).toMatchObject({ status: 'ACTIVE', planKey: 'free', subscriptionRef: 'sub_1' });
    expect(mockApplyPlan).not.toHaveBeenCalled();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('names no plan'),
      expect.objectContaining({ priceLookupKeys: ['made_in_dashboard'] })
    );
  });
});

describe('the lapse happens once, and only after access', () => {
  it('an incomplete subscription that ends leaves the org as it was, a hand-assigned plan included', async () => {
    linkCustomer();
    db.records.set(ORG, { ...db.records.get(ORG)!, planKey: 'team' });
    holds(sub('sub_1', { status: 'incomplete', providerStatus: 'incomplete' }));
    await deliver({ subscriptionRef: 'sub_1' });

    holds(sub('sub_1', { status: 'ended', providerStatus: 'incomplete_expired', live: false }));
    await deliver({ subscriptionRef: 'sub_1' });

    expect(stored()).toMatchObject({ status: 'ENDED', planKey: 'team', providerLive: false });
    expect(mockApplyPlan).not.toHaveBeenCalled();
  });

  it('a later delivery about an ended subscription changes nothing more', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    await deliver({ subscriptionRef: 'sub_1' });
    holds(sub('sub_1', { status: 'ended', providerStatus: 'canceled', live: false }));
    await deliver({ subscriptionRef: 'sub_1' });
    expect(stored()?.planKey).toBe('free');
    mockApplyPlan.mockClear();

    const again = await deliver({ subscriptionRef: 'sub_1' });

    expect(again).toMatchObject({ outcome: 'unchanged' });
    expect(mockApplyPlan).not.toHaveBeenCalled();
  });

  it('records that an unpaid subscription can still be charged, for erasure', async () => {
    linkCustomer();
    holds(sub('sub_1'));
    await deliver({ subscriptionRef: 'sub_1' });
    holds(sub('sub_1', { status: 'ended', providerStatus: 'unpaid', live: true }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(stored()).toMatchObject({ status: 'ENDED', providerLive: true });
  });
});

describe('one subscription per org', () => {
  it('when the stored one ends, adopts the customer’s other live subscription in the same delivery', async () => {
    linkCustomer();
    holds(sub('sub_old'));
    await deliver({ subscriptionRef: 'sub_old' });
    // The org resubscribed on team; the new one's event came first and was
    // refused while the old one was live.
    holds(sub('sub_new', { priceLookupKeys: ['team_monthly'] }));
    expect(await deliver({ subscriptionRef: 'sub_new' })).toMatchObject({ outcome: 'not_applied' });

    holds(sub('sub_old', { status: 'ended', providerStatus: 'canceled', live: false }));
    await deliver({ subscriptionRef: 'sub_old' });

    expect(stored()).toMatchObject({
      subscriptionRef: 'sub_new',
      status: 'ACTIVE',
      planKey: 'team',
    });
  });

  it('adopts a paid subscription over an unfinished one, whatever order the provider lists them', async () => {
    linkCustomer();
    holds(sub('sub_old'));
    await deliver({ subscriptionRef: 'sub_old' });
    // Listed first: an abandoned checkout.
    holds(sub('sub_unpaid', { status: 'incomplete', providerStatus: 'incomplete' }));
    holds(sub('sub_paid', { priceLookupKeys: ['team_monthly'] }));

    holds(sub('sub_old', { status: 'ended', providerStatus: 'canceled', live: false }));
    await deliver({ subscriptionRef: 'sub_old' });

    expect(stored()).toMatchObject({ subscriptionRef: 'sub_paid', planKey: 'team' });
  });

  it('cancels an ended subscription that can still charge when a paid one is adopted in its place', async () => {
    linkCustomer();
    holds(sub('sub_old'));
    await deliver({ subscriptionRef: 'sub_old' });
    holds(sub('sub_new', { priceLookupKeys: ['team_monthly'] }));

    holds(sub('sub_old', { status: 'ended', providerStatus: 'unpaid', live: true }));
    await deliver({ subscriptionRef: 'sub_old' });

    expect(provider.cancelSubscription).toHaveBeenCalledWith('sub_old');
    expect(stored()).toMatchObject({ subscriptionRef: 'sub_new', planKey: 'team' });
  });

  it('does not adopt an unfinished one while the ended subscription can still charge', async () => {
    linkCustomer();
    holds(sub('sub_old'));
    await deliver({ subscriptionRef: 'sub_old' });
    holds(sub('sub_new', { status: 'incomplete', providerStatus: 'incomplete' }));

    holds(sub('sub_old', { status: 'ended', providerStatus: 'unpaid', live: true }));
    await deliver({ subscriptionRef: 'sub_old' });

    expect(provider.cancelSubscription).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({
      subscriptionRef: 'sub_old',
      status: 'ENDED',
      providerLive: true,
    });
  });

  it('forgets the cached budget when the lapse changed it, even if the adopted plan does not', async () => {
    // pro ($100) lapses to free ($10), and team, adopted in the same
    // delivery, is $10 too: only the first write moved the budget.
    plans.list = plans.list.map((p) =>
      p.key === 'free' || p.key === 'team' ? { ...p, aiBudgetUsd: 10 } : p
    );
    linkCustomer();
    holds(sub('sub_old'));
    await deliver({ subscriptionRef: 'sub_old' });
    holds(sub('sub_new', { priceLookupKeys: ['team_monthly'] }));
    await deliver({ subscriptionRef: 'sub_new' });
    mockForgetOrgCap.mockClear();

    holds(sub('sub_old', { status: 'ended', providerStatus: 'canceled', live: false }));
    await deliver({ subscriptionRef: 'sub_old' });

    expect(stored()).toMatchObject({ subscriptionRef: 'sub_new', planKey: 'team' });
    expect(mockForgetOrgCap).toHaveBeenCalledWith(ORG);
  });

  it('a new live subscription replaces a stored one that has ended', async () => {
    linkCustomer();
    holds(sub('sub_old', { status: 'ended', providerStatus: 'canceled', live: false }));
    await deliver({ subscriptionRef: 'sub_old' });
    holds(sub('sub_new', { priceLookupKeys: ['team_monthly'] }));

    await deliver({ subscriptionRef: 'sub_new' });

    expect(stored()).toMatchObject({
      subscriptionRef: 'sub_new',
      planKey: 'team',
      status: 'ACTIVE',
    });
  });

  it('a paid subscription replaces a stored one that can still charge, and cancels it', async () => {
    linkCustomer();
    holds(sub('sub_trial'));
    await deliver({ subscriptionRef: 'sub_trial' });
    // The trial paused with no card; the owner then bought a plan.
    holds(sub('sub_trial', { status: 'ended', providerStatus: 'paused', live: true }));
    await deliver({ subscriptionRef: 'sub_trial' });
    holds(sub('sub_paid', { priceLookupKeys: ['team_monthly'] }));

    await deliver({ subscriptionRef: 'sub_paid' });

    expect(provider.cancelSubscription).toHaveBeenCalledWith('sub_trial');
    expect(stored()).toMatchObject({
      subscriptionRef: 'sub_paid',
      planKey: 'team',
      status: 'ACTIVE',
    });
  });

  it('an unpaid new subscription waits, and cancels nothing, while the stored one can still charge', async () => {
    linkCustomer();
    holds(sub('sub_trial'));
    await deliver({ subscriptionRef: 'sub_trial' });
    holds(sub('sub_trial', { status: 'ended', providerStatus: 'paused', live: true }));
    await deliver({ subscriptionRef: 'sub_trial' });
    holds(sub('sub_new', { status: 'incomplete', providerStatus: 'incomplete' }));

    const result = await deliver({ subscriptionRef: 'sub_new' });

    expect(result).toMatchObject({ outcome: 'unchanged' });
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
    expect(stored()?.subscriptionRef).toBe('sub_trial');
  });

  it('a stored subscription that ended for good is replaced without a cancellation', async () => {
    linkCustomer();
    holds(sub('sub_old', { status: 'ended', providerStatus: 'canceled', live: false }));
    await deliver({ subscriptionRef: 'sub_old' });
    holds(sub('sub_new'));
    await deliver({ subscriptionRef: 'sub_new' });
    expect(provider.cancelSubscription).not.toHaveBeenCalled();
  });

  it('a late event for an old subscription that ended never replaces the live one', async () => {
    linkCustomer();
    holds(sub('sub_new'));
    await deliver({ subscriptionRef: 'sub_new' });
    holds(sub('sub_old', { status: 'ended', providerStatus: 'canceled', live: false }));

    const result = await deliver({ subscriptionRef: 'sub_old' });

    expect(result).toMatchObject({ outcome: 'unchanged' });
    expect(stored()).toMatchObject({ subscriptionRef: 'sub_new', planKey: 'pro' });
  });

  it('never moves an org linked to one customer onto another', async () => {
    linkCustomer('cus_a');
    holds(sub('sub_1', { customerRef: 'cus_other' }));

    const result = await deliver({ subscriptionRef: 'sub_1', customerRef: 'cus_a' });

    expect(result).toMatchObject({ outcome: 'not_applied' });
    expect(stored()).toMatchObject({
      customerRef: 'cus_a',
      subscriptionRef: null,
      planKey: 'free',
    });
    // Recorded, so a retry does not keep arriving as new.
    expect(db.ledger).toEqual([expect.objectContaining({ outcome: 'not_applied' })]);
  });

  it('refuses a subscription whose metadata names another org', async () => {
    linkCustomer();
    holds(sub('sub_1', { orgId: 'org_b' }));
    const result = await deliver({ subscriptionRef: 'sub_1' });
    expect(result).toMatchObject({ outcome: 'not_applied' });
    expect(stored()?.subscriptionRef).toBeNull();
  });

  it('records an event that names no subscription when the org has none', async () => {
    linkCustomer();
    const result = await deliver({ kind: 'payment_failed', subscriptionRef: null });
    expect(result).toMatchObject({ status: 'recorded', outcome: 'no_subscription' });
  });
});

describe('the audit row', () => {
  it('names the provider as the actor and what changed', async () => {
    linkCustomer();
    holds(sub('sub_1'));

    await deliver({ id: 'evt_audit', subscriptionRef: 'sub_1' });

    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: null,
        action: 'org.billing.sync',
        entityId: ORG,
        actingOrgId: ORG,
        changes: expect.objectContaining({
          plan: { from: 'free', to: 'pro' },
          status: { from: 'ACTIVE', to: 'ACTIVE' },
        }),
        metadata: expect.objectContaining({ provider: 'stripe', eventId: 'evt_audit' }),
      })
    );
  });
});

describe('closing a billing period for usage reports (t-1097)', () => {
  const NOV = new Date('2026-11-01T00:00:00Z');
  const DEC = new Date('2026-12-01T00:00:00Z');
  const JAN = new Date('2027-01-01T00:00:00Z');

  /** The org is on pro through sub_1, in November's period. */
  function onPro(overrides: Partial<RecordRow> = {}): void {
    db.records.set(ORG, {
      orgId: ORG,
      planKey: 'pro',
      provider: 'stripe',
      customerRef: 'cus_a',
      subscriptionRef: 'sub_1',
      status: 'ACTIVE',
      providerStatus: 'active',
      cancelAtPeriodEnd: false,
      periodStart: NOV,
      periodEnd: DEC,
      planAppliedAt: new Date(),
      ...overrides,
    });
  }

  it('hands the stored period, under the plan the org was on, and the synced subscription to the close', async () => {
    onPro();
    holds(sub('sub_1', { periodStart: DEC, periodEnd: JAN }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(mockCloseSynced).toHaveBeenCalledTimes(1);
    expect(mockCloseSynced).toHaveBeenCalledWith(
      expect.anything(),
      {
        orgId: ORG,
        provider: 'stripe',
        customerRef: 'cus_a',
        subscriptionRef: 'sub_1',
        planKey: 'pro',
        periodStart: NOV,
        periodEnd: DEC,
      },
      expect.objectContaining({ periodStart: DEC, periodEnd: JAN })
    );
    expect(stored()).toMatchObject({ periodStart: DEC, periodEnd: JAN });
  });

  it('hands an ended subscription over with when it ended, and stores that', async () => {
    onPro();
    const endedAt = new Date('2026-11-20T10:00:00Z');
    holds(sub('sub_1', { status: 'ended', providerStatus: 'canceled', live: false, endedAt }));

    await deliver({ subscriptionRef: 'sub_1', providerType: 'customer.subscription.deleted' });

    expect(mockCloseSynced).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ periodStart: NOV, planKey: 'pro' }),
      expect.objectContaining({ status: 'ended', endedAt })
    );
    expect(stored()).toMatchObject({ status: 'ENDED', endedAt });
  });

  it('closes nothing for a subscription that gave no plan, or one the record does not hold', async () => {
    // An unfinished checkout that expires was never on a plan's period.
    onPro({ status: 'INCOMPLETE' });
    holds(sub('sub_1', { status: 'ended', providerStatus: 'incomplete_expired', live: false }));
    await deliver({ subscriptionRef: 'sub_1' });
    expect(mockCloseSynced).not.toHaveBeenCalled();
  });

  it('a replay closes nothing again', async () => {
    onPro();
    holds(sub('sub_1', { periodStart: DEC, periodEnd: JAN }));

    await deliver({ id: 'evt_renew', subscriptionRef: 'sub_1' });
    await deliver({ id: 'evt_renew', subscriptionRef: 'sub_1' });

    expect(mockCloseSynced).toHaveBeenCalledTimes(1);
  });

  it('a failed close rolls the sync back, so the retry moves the period on and closes it', async () => {
    onPro();
    holds(sub('sub_1', { periodStart: DEC, periodEnd: JAN }));
    mockCloseSynced.mockRejectedValueOnce(new Error('database went away'));

    await expect(deliver({ id: 'evt_renew', subscriptionRef: 'sub_1' })).rejects.toThrow(
      'database went away'
    );
    expect(stored()).toMatchObject({ periodStart: NOV, periodEnd: DEC });
    expect(db.ledger).toEqual([]);

    await deliver({ id: 'evt_renew', subscriptionRef: 'sub_1' });
    expect(mockCloseSynced).toHaveBeenCalledTimes(2);
    expect(stored()).toMatchObject({ periodStart: DEC, periodEnd: JAN });
  });
});

describe('the subscription currency (§144 t-1221)', () => {
  it('stores the lower-cased currency of an active subscription and syncs it to the org account', async () => {
    linkCustomer();
    holds(sub('sub_1', { currency: 'GBP' }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(mockPrisma.orgBillingSubscription.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ currency: 'gbp' }),
        create: expect.objectContaining({ orgId: ORG, currency: 'gbp' }),
      })
    );
    expect(stored()).toMatchObject({ currency: 'gbp' });
    expect(mockSyncCurrency).toHaveBeenCalledTimes(1);
    expect(mockSyncCurrency).toHaveBeenCalledWith(expect.anything(), ORG, 'GBP');
  });

  it('syncs a past due subscription too', async () => {
    linkCustomer();
    holds(sub('sub_1', { status: 'past_due', providerStatus: 'past_due', currency: 'gbp' }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(mockSyncCurrency).toHaveBeenCalledWith(expect.anything(), ORG, 'gbp');
  });

  it('does not sync a subscription that ended, but still records its currency', async () => {
    linkCustomer();
    holds(sub('sub_1', { currency: 'gbp' }));
    await deliver({ subscriptionRef: 'sub_1' });
    mockSyncCurrency.mockClear();
    holds(
      sub('sub_1', {
        status: 'ended',
        providerStatus: 'canceled',
        live: false,
        endedAt: new Date('2026-11-20T10:00:00Z'),
        currency: 'gbp',
      })
    );

    await deliver({ subscriptionRef: 'sub_1', providerType: 'customer.subscription.deleted' });

    expect(mockSyncCurrency).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ status: 'ENDED', currency: 'gbp' });
  });

  it('does not sync an incomplete subscription', async () => {
    linkCustomer();
    holds(sub('sub_1', { status: 'incomplete', providerStatus: 'incomplete', currency: 'gbp' }));

    await deliver({ subscriptionRef: 'sub_1' });

    expect(mockSyncCurrency).not.toHaveBeenCalled();
  });

  it('keeps the stored currency when the adapter reports none', async () => {
    linkCustomer();
    holds(sub('sub_1', { currency: 'gbp' }));
    await deliver({ subscriptionRef: 'sub_1' });
    mockSyncCurrency.mockClear();

    holds(sub('sub_1', { cancelAtPeriodEnd: true }));
    const result = await deliver({ subscriptionRef: 'sub_1' });

    expect(result).toMatchObject({ status: 'recorded', outcome: 'applied' });
    expect(stored()).toMatchObject({ cancelAtPeriodEnd: true, currency: 'gbp' });
    expect(mockSyncCurrency).toHaveBeenCalledWith(expect.anything(), ORG, undefined);
  });

  it('a delivery where only the currency changed is applied, not unchanged', async () => {
    linkCustomer();
    holds(sub('sub_1', { currency: 'usd' }));
    await deliver({ subscriptionRef: 'sub_1' });
    mockPrisma.orgBillingSubscription.upsert.mockClear();

    const same = await deliver({ subscriptionRef: 'sub_1' });
    expect(same).toMatchObject({ outcome: 'unchanged' });
    expect(mockPrisma.orgBillingSubscription.upsert).not.toHaveBeenCalled();

    holds(sub('sub_1', { currency: 'gbp' }));
    const changed = await deliver({ subscriptionRef: 'sub_1' });

    expect(changed).toMatchObject({ status: 'recorded', outcome: 'applied' });
    expect(mockPrisma.orgBillingSubscription.upsert).toHaveBeenCalledTimes(1);
    expect(stored()).toMatchObject({ currency: 'gbp' });
  });
});

describe('a pack payment (§144 t-1217)', () => {
  type Reconciled = {
    outcome: 'applied' | 'unchanged' | 'not_applied' | 'no_payment';
    paymentId: string | null;
    status: string | null;
    lotId: string | null;
    reversedMicros: bigint;
    movedMicros: bigint;
  };

  function reconciled(overrides: Partial<Reconciled> = {}): Reconciled {
    return {
      outcome: 'applied',
      paymentId: 'pay_1',
      status: 'PAID',
      lotId: 'lot_1',
      reversedMicros: 0n,
      movedMicros: 5_000_000n,
      ...overrides,
    };
  }

  function providerPayment(overrides: Record<string, unknown> = {}) {
    return {
      ref: 'pi_1',
      customerRef: 'cus_a',
      orgId: ORG as string | null,
      purchaseId: 'pay_1',
      status: 'paid',
      currency: 'usd',
      amountMinor: 500n,
      taxMinor: 0n,
      refundedMinor: 0n,
      dispute: 'none',
      invoiceRef: null,
      ...overrides,
    };
  }

  const fetchPayment = vi.fn();

  function deliverPayment(
    event: { id?: string; customerRef?: string | null; paymentRef?: string | null } = {}
  ) {
    const full: BillingEvent = {
      id: event.id ?? `evt_pay_${++eventSeq}`,
      kind: 'payment_changed',
      providerType: 'payment_intent.succeeded',
      customerRef: event.customerRef === undefined ? 'cus_a' : event.customerRef,
      subscriptionRef: null,
      paymentRef: event.paymentRef === undefined ? 'pi_1' : event.paymentRef,
    };
    return handleBillingWebhook({
      providerKey: 'stripe',
      rawBody: JSON.stringify(full),
      headers: new Headers({ 'x-signature': 'good' }),
    });
  }

  beforeEach(() => {
    fetchPayment.mockReset();
    fetchPayment.mockResolvedValue(providerPayment());
    provider.fetchPayment = fetchPayment;
    mockReconcile.mockReset();
    mockReconcile.mockResolvedValue(reconciled());
  });

  describe('finding the org', () => {
    it('finds it by the stored customer without fetching the payment to find it', async () => {
      linkCustomer();

      const result = await deliverPayment();

      expect(result).toMatchObject({ status: 'recorded', orgId: ORG });
      // The one fetch is the locked one inside applyPaymentEvent.
      expect(fetchPayment).toHaveBeenCalledTimes(1);
      expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
    });

    it('falls back to the org id in the payment metadata when no customer is linked', async () => {
      const result = await deliverPayment({ customerRef: 'cus_unlinked' });

      expect(result).toMatchObject({ status: 'recorded', orgId: ORG });
      // Once to find the org, once under the lock.
      expect(fetchPayment).toHaveBeenCalledTimes(2);
      expect(fetchPayment).toHaveBeenCalledWith('pi_1');
      expect(mockPrisma.org.findUnique).toHaveBeenCalledWith({
        where: { id: ORG },
        select: { id: true },
      });
    });

    it('drops an event with no customer match and no payment reference', async () => {
      const result = await deliverPayment({ customerRef: null, paymentRef: null });

      expect(result).toMatchObject({ status: 'no_org' });
      expect(fetchPayment).not.toHaveBeenCalled();
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockReconcile).not.toHaveBeenCalled();
    });

    it('drops an event when the provider cannot fetch payments', async () => {
      provider.fetchPayment = undefined;

      const result = await deliverPayment({ customerRef: null });

      expect(result).toMatchObject({ status: 'no_org' });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('drops an event whose payment names no org, or one that is not an id', async () => {
      fetchPayment.mockResolvedValue(providerPayment({ orgId: null }));
      expect(await deliverPayment({ customerRef: null })).toMatchObject({ status: 'no_org' });

      fetchPayment.mockResolvedValue(providerPayment({ orgId: "x' OR 1=1" }));
      expect(await deliverPayment({ customerRef: null })).toMatchObject({ status: 'no_org' });

      expect(mockPrisma.org.findUnique).not.toHaveBeenCalled();
      expect(mockReconcile).not.toHaveBeenCalled();
    });

    it('drops an event whose payment names an org that does not exist', async () => {
      fetchPayment.mockResolvedValue(providerPayment({ orgId: 'org_erased' }));

      const result = await deliverPayment({ customerRef: null });

      expect(result).toMatchObject({ status: 'no_org' });
      expect(mockPrisma.org.findUnique).toHaveBeenCalledWith({
        where: { id: 'org_erased' },
        select: { id: true },
      });
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('applying it', () => {
    beforeEach(() => linkCustomer());

    it('reconciles the fetched payment in the transaction and writes its outcome to the ledger', async () => {
      const payment = providerPayment({ amountMinor: 1200n });
      fetchPayment.mockResolvedValue(payment);
      mockReconcile.mockResolvedValue(reconciled({ outcome: 'unchanged', movedMicros: 0n }));

      const result = await deliverPayment({ id: 'evt_p1' });

      expect(mockReconcile).toHaveBeenCalledTimes(1);
      expect(mockReconcile).toHaveBeenCalledWith(mockPrisma, {
        orgId: ORG,
        providerKey: 'stripe',
        payment,
      });
      expect(result).toEqual({
        status: 'recorded',
        eventId: 'evt_p1',
        orgId: ORG,
        outcome: 'unchanged',
      });
      expect(db.ledger).toEqual([
        expect.objectContaining({
          eventId: 'evt_p1',
          eventType: 'payment_intent.succeeded',
          outcome: 'unchanged',
          orgId: ORG,
        }),
      ]);
      // A payment event touches no subscription or plan.
      expect(mockApplyPlan).not.toHaveBeenCalled();
      expect(stored()?.subscriptionRef).toBeNull();
    });

    it('records not_applied with a warning when the event has no payment reference', async () => {
      const result = await deliverPayment({ paymentRef: null });

      expect(result).toMatchObject({ status: 'recorded', outcome: 'not_applied' });
      expect(mockReconcile).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('not applied'),
        expect.objectContaining({ orgId: ORG, paymentRef: null })
      );
      expect(db.ledger[0]).toMatchObject({ outcome: 'not_applied' });
      expect(mockNotifyMoved).toHaveBeenCalledTimes(0);
      expect(mockAudit).not.toHaveBeenCalled();
    });

    it('records not_applied with a warning when the provider cannot fetch payments', async () => {
      provider.fetchPayment = undefined;

      const result = await deliverPayment();

      expect(result).toMatchObject({ status: 'recorded', outcome: 'not_applied' });
      expect(mockReconcile).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('not applied'),
        expect.objectContaining({ paymentRef: 'pi_1' })
      );
      expect(db.ledger[0]).toMatchObject({ outcome: 'not_applied' });
    });

    it('records not_applied with a warning when the provider has no such payment', async () => {
      fetchPayment.mockResolvedValue(null);

      const result = await deliverPayment();

      expect(result).toMatchObject({ status: 'recorded', outcome: 'not_applied' });
      expect(mockReconcile).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('not applied'),
        expect.objectContaining({ eventId: expect.any(String), paymentRef: 'pi_1' })
      );
      expect(db.ledger[0]).toMatchObject({ outcome: 'not_applied' });
    });

    it('writes no_payment to the ledger for a payment the platform did not start', async () => {
      mockReconcile.mockResolvedValue(
        reconciled({
          outcome: 'no_payment',
          paymentId: null,
          status: null,
          lotId: null,
          movedMicros: 0n,
        })
      );

      const result = await deliverPayment();

      expect(result).toMatchObject({ status: 'recorded', outcome: 'no_payment' });
      expect(db.ledger[0]).toMatchObject({ outcome: 'no_payment' });
      expect(mockAudit).not.toHaveBeenCalled();
    });

    it('rolls the ledger row back when reconciling throws, so the retry applies it', async () => {
      mockReconcile.mockRejectedValue(new Error('db down'));

      await expect(deliverPayment({ id: 'evt_retry' })).rejects.toThrow('db down');
      expect(db.ledger).toEqual([]);
      expect(mockNotifyMoved).not.toHaveBeenCalled();

      mockReconcile.mockResolvedValue(reconciled());
      const retry = await deliverPayment({ id: 'evt_retry' });
      expect(retry).toMatchObject({ status: 'recorded', outcome: 'applied' });
    });
  });

  describe('after the commit', () => {
    beforeEach(() => linkCustomer());

    it('tells the gate how far the balance moved, and audits an applied payment', async () => {
      mockReconcile.mockResolvedValue(
        reconciled({
          paymentId: 'pay_9',
          status: 'REFUNDED',
          lotId: 'lot_9',
          reversedMicros: 3_000_000n,
          movedMicros: -3_000_000n,
        })
      );

      await deliverPayment({ id: 'evt_audit' });

      expect(mockNotifyMoved).toHaveBeenCalledWith(ORG, -3_000_000n);
      expect(mockAudit).toHaveBeenCalledTimes(1);
      expect(mockAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: null,
          action: 'org.billing.payment',
          entityType: 'org',
          entityId: ORG,
          actingOrgId: ORG,
          metadata: {
            provider: 'stripe',
            eventId: 'evt_audit',
            eventType: 'payment_intent.succeeded',
            paymentId: 'pay_9',
            paymentRef: 'pi_1',
            status: 'REFUNDED',
            lotId: 'lot_9',
            // A bigint cannot go into JSON metadata.
            reversedMicros: '3000000',
          },
        })
      );
    });

    it('notifies the gate on every outcome but audits only an applied one', async () => {
      mockReconcile.mockResolvedValue(reconciled({ outcome: 'unchanged', movedMicros: 0n }));

      await deliverPayment();

      expect(mockNotifyMoved).toHaveBeenCalledWith(ORG, 0n);
      expect(mockAudit).not.toHaveBeenCalled();
    });

    it('notifies and audits nothing for a replay', async () => {
      await deliverPayment({ id: 'evt_dup' });
      mockNotifyMoved.mockClear();
      mockAudit.mockClear();
      mockReconcile.mockClear();

      const second = await deliverPayment({ id: 'evt_dup' });

      expect(second).toMatchObject({ status: 'replay' });
      expect(mockReconcile).not.toHaveBeenCalled();
      expect(mockNotifyMoved).not.toHaveBeenCalled();
      expect(mockAudit).not.toHaveBeenCalled();
    });

    it('does not notify the gate when the transaction fails', async () => {
      mockReconcile.mockRejectedValue(new Error('boom'));
      await expect(deliverPayment()).rejects.toThrow('boom');
      expect(mockNotifyMoved).not.toHaveBeenCalled();
      expect(mockAudit).not.toHaveBeenCalled();
    });
  });
});
