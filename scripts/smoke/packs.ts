/**
 * Smoke: buying a pack, the webhook adding its lot, and refunds and a lost
 * dispute kept as records and decided, against the real dev database (§144
 * t-1217, t-1239).
 *
 *   npm run smoke:packs
 *
 * Runs at `TENANCY_MODE=multi BILLING_PROVIDER=smoke` (the npm script sets
 * both). The provider is one this script registers, holding payments in
 * memory the way Stripe documents them: a checkout makes a payment carrying
 * the platform's `purchaseId` in its metadata, and each event says only that
 * a payment changed, so the webhook fetches it. What the unit tests cannot
 * show, because they mock Prisma:
 *
 *   • **The checkout writes a `PENDING` payment under the billing lock**, and
 *     a second checkout while it is open is refused.
 *   • **One lot per payment on a real Postgres**: the delivery adds the lot
 *     and its PURCHASE entry with the money value, the tax and the invoice
 *     reference; a replay is refused by the event ledger; a second event for
 *     the same payment changes nothing.
 *   • **A refund changes no credits by default** (t-1239): it is kept as an
 *     undecided record (one per rise in a running total; a replay makes no
 *     second), config health lists the org a day on, and a decision applies
 *     once: removing the unused credits writes one REFUND entry, deciding
 *     again is refused, leaving the balance alone removes nothing.
 *   • **A refund's event arriving before the payment's** finds a paid,
 *     refunded payment: the lot and one undecided record.
 *   • **A lost dispute after a decided refund** removes, by Sunrise's
 *     default, the rest of the pack once.
 *   • **Credits that expired unused are never removed again** (t-1231): a
 *     lost dispute on a pack spent in part and then lapsed removes the spent
 *     part alone, from the org's other pack.
 *   • **A refund that fails at the provider after credits were removed**
 *     marks its record once, with no ledger entry; config health lists the
 *     org; giving the credits back credits exactly that and settles it.
 *   • **An app's rule** reads the note a refund carried: a goodwill refund
 *     keeps the credits, an unused pack's refund removes them, and a rule
 *     that throws leaves the refund for a person.
 *   • The balance is the sum of the org's entries throughout.
 *
 * The price list version it pins its org to is published, so it cannot be
 * deleted: it is made once, noted `smoke:packs fixture`, and reused.
 * Everything else it makes it removes. Skips clean when no database is
 * reachable.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import '@/prisma/load-env';

import { setAiCharging } from '@/lib/billing/ai-charging';
import { BalanceError, debitBalance } from '@/lib/billing/balance/debit';
import { PackCheckoutError, startPackCheckout } from '@/lib/billing/balance/packs';
import {
  decideRefund,
  orgsWithFailedRefunds,
  orgsWithUndecidedRefunds,
  settleFailedRefund,
} from '@/lib/billing/balance/refund-decisions';
import { aiCharging } from '@/lib/billing/plans';
import {
  BillingSignatureError,
  registerBillingProvider,
  type BillingEvent,
  type BillingProvider,
  type PackCheckoutInput,
  type ProviderPayment,
} from '@/lib/billing/provider';
import { setBillingTax } from '@/lib/billing/tax';
import { handleBillingWebhook } from '@/lib/billing/webhook';
import { prisma } from '@/lib/db/client';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import {
  emptyPriceBookContent,
  serializePriceBookContent,
  type PriceBookContent,
} from '@/lib/validations/price-book';

const stamp = Date.now().toString(36);
const startedAt = new Date();
const PROVIDER = 'smoke';
const SECRET = 'smoke-packs-secret';
const FIXTURE_NOTE = 'smoke:packs fixture';
const PACK = 'smoke_pack_10';
/** The pack: £10.00 before tax buys 10 credits (10,000,000 micros). */
const PACK_MICROS = 10_000_000n;
const PRICE_MINOR = 1_000n;
const TAX_MINOR = 200n;

let failures = 0;
function check(cond: boolean, msg: string): void {
  if (cond) {
    console.log(`  ✓ ${msg}`);
    return;
  }
  failures += 1;
  console.log(`  ✗ ${msg}`);
}

const fmt = (n: bigint) => n.toLocaleString('en-GB');

async function dbReachable(): Promise<boolean> {
  try {
    await runAsSystem('smoke: reachability', () => prisma.$queryRaw`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}

// ─── A provider holding payments in memory ──────────────────────────────────

const payments = new Map<string, ProviderPayment>();
const checkouts: PackCheckoutInput[] = [];
let seq = 0;

function sign(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('hex');
}

const smokeProvider: BillingProvider = {
  key: PROVIDER,
  capabilities: { tax: 'calculates', oneOffCheckout: true, refundEvents: true },
  createCheckout: () => Promise.reject(new Error('not used')),
  openPortal: () => Promise.reject(new Error('not used')),
  expireOpenCheckouts: () => Promise.resolve(),
  parseWebhook: ({ rawBody, headers }) => {
    const given = Buffer.from(headers.get('x-smoke-signature') ?? '', 'hex');
    const expected = Buffer.from(sign(rawBody), 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return Promise.reject(new BillingSignatureError());
    }
    return Promise.resolve(JSON.parse(rawBody) as BillingEvent);
  },
  fetchSubscription: () => Promise.resolve(null),
  listLiveSubscriptions: () => Promise.resolve([]),
  findCustomerRefs: () => Promise.resolve([]),
  reportUsage: () => Promise.resolve(),
  cancelSubscription: () => Promise.resolve(),
  createPackCheckout: (input) => {
    checkouts.push(input);
    return Promise.resolve({
      url: `https://checkout.smoke/${input.purchaseId}`,
      customerRef: input.customerRef ?? `cus_${stamp}_${input.orgId}`,
    });
  },
  fetchPayment: (ref) => Promise.resolve(payments.get(ref) ?? null),
};

/** The customer pays the checkout: the provider now holds a paid payment. */
function pay(input: PackCheckoutInput, overrides: Partial<ProviderPayment> = {}): string {
  const ref = `pi_${stamp}_${++seq}`;
  payments.set(ref, {
    ref,
    customerRef: `cus_${stamp}_${input.orgId}`,
    orgId: input.orgId,
    purchaseId: input.purchaseId,
    status: 'paid',
    currency: input.currency,
    amountMinor: PRICE_MINOR,
    taxMinor: TAX_MINOR,
    refundedMinor: 0n,
    dispute: 'none',
    invoiceRef: `in_${stamp}_${seq}`,
    ...overrides,
  });
  return ref;
}

function change(ref: string, patch: Partial<ProviderPayment>): void {
  const current = payments.get(ref);
  if (!current) throw new Error(`smoke: no payment ${ref}`);
  payments.set(ref, { ...current, ...patch });
}

function deliver(ref: string, orgId: string, id = `evt_${stamp}_${++seq}`) {
  const body = JSON.stringify({
    id,
    kind: 'payment_changed',
    providerType: 'charge.refunded',
    customerRef: `cus_${stamp}_${orgId}`,
    subscriptionRef: null,
    paymentRef: ref,
  } satisfies BillingEvent);
  return {
    id,
    result: handleBillingWebhook({
      providerKey: PROVIDER,
      rawBody: body,
      headers: new Headers({ 'x-smoke-signature': sign(body) }),
    }),
  };
}

async function fixtureVersion(): Promise<string> {
  return runAsSystem('smoke:packs price book fixture', async () => {
    const found = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED', note: FIXTURE_NOTE },
      select: { id: true },
    });
    if (found) return found.id;
    const content: PriceBookContent = {
      ...emptyPriceBookContent(),
      microsPerUsd: { unit: 100_000_000n },
      tiers: [{ key: 'standard', label: 'Standard', markupBps: 2_000 }],
      defaultTier: 'standard',
      packs: [
        {
          key: PACK,
          label: 'Smoke £10',
          priceLookupKey: 'smoke_packs_fixture_10',
          expiresAfterDays: 365,
          prices: {
            gbp: {
              micros: PACK_MICROS,
              priceMinor: PRICE_MINOR,
              taxInclusive: false,
              taxAt: 'purchase',
            },
          },
        },
      ],
    };
    const last = await prisma.priceBookVersion.aggregate({ _max: { number: true } });
    const now = new Date();
    const made = await prisma.priceBookVersion.create({
      data: {
        status: 'PUBLISHED',
        number: (last._max.number ?? 0) + 1,
        effectiveFrom: now,
        publishedAt: now,
        note: FIXTURE_NOTE,
        content: serializePriceBookContent(content),
      },
      select: { id: true },
    });
    return made.id;
  });
}

async function makeOrg(label: string, versionId: string): Promise<string> {
  const org = await prisma.org.create({
    data: { slug: `smoke-packs-${label}-${stamp}`, name: `Smoke packs ${label}` },
    select: { id: true },
  });
  await runAsOrg(org.id, () =>
    prisma.orgPricingTerm.create({
      data: {
        orgId: org.id,
        kind: 'VERSION_PIN',
        versionId,
        effectiveFrom: new Date(Date.now() - 60_000),
        reason: 'smoke:packs',
      },
    })
  );
  return org.id;
}

async function ledger(orgId: string) {
  return runAsOrg(orgId, async () => {
    const [account, entries, lots, rows] = await Promise.all([
      prisma.orgBillingAccount.findUnique({ where: { orgId } }),
      prisma.billingLedgerEntry.findMany({
        where: { orgId },
        orderBy: [{ createdAt: 'asc' }, { part: 'asc' }],
      }),
      prisma.billingLot.findMany({ where: { orgId } }),
      prisma.billingPayment.findMany({ where: { orgId }, orderBy: { createdAt: 'asc' } }),
    ]);
    const sum = entries.reduce((total, e) => total + e.amountMicros, 0n);
    return { balance: account?.balanceMicros ?? 0n, account, entries, lots, payments: rows, sum };
  });
}

/** Move a pack's lot past its date, so the next writer lapses it. */
async function lapseLotOf(orgId: string, paymentId: string): Promise<void> {
  await runAsOrg(orgId, () =>
    prisma.billingLot.update({
      where: { paymentId },
      data: { expiresAt: new Date(Date.now() - 1_000) },
    })
  );
}

async function records(orgId: string) {
  return runAsOrg(orgId, () =>
    prisma.billingPaymentReversal.findMany({
      where: { orgId },
      orderBy: [{ learnedAt: 'asc' }, { id: 'asc' }],
    })
  );
}

async function checkout(orgId: string): Promise<PackCheckoutInput> {
  await startPackCheckout(orgId, PACK);
  const made = checkouts.at(-1);
  if (!made) throw new Error('smoke: no checkout was made');
  return made;
}

async function main(): Promise<void> {
  if (!isMultiTenant()) {
    console.error('✗ smoke:packs needs TENANCY_MODE=multi, as the other billing smokes');
    process.exit(1);
  }
  if (process.env.BILLING_PROVIDER !== PROVIDER) {
    console.error(`✗ smoke:packs needs BILLING_PROVIDER=${PROVIDER}`);
    process.exit(1);
  }
  if (!(await dbReachable())) {
    console.log('– no database reachable; skipped');
    return;
  }

  // The app's choices, made here because lib/app/billing.ts ships with none.
  aiCharging();
  setAiCharging({
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
  });
  setBillingTax({ mode: 'provider' });
  registerBillingProvider({
    key: PROVIDER,
    create: () => smokeProvider,
    tax: 'calculates',
    oneOffCheckout: true,
  });

  const versionId = await fixtureVersion();
  const orgIds: string[] = [];
  try {
    // ─── Buy, deliver, replay ────────────────────────────────────────────────
    console.log('\nBuying a pack');
    const orgId = await makeOrg('a', versionId);
    orgIds.push(orgId);
    const first = await checkout(orgId);
    check(
      first.currency === 'gbp' &&
        first.savePaymentMethod === false &&
        first.priceLookupKey === 'smoke_packs_fixture_10',
      `checkout started in gbp for lookup key ${first.priceLookupKey}, card not saved`
    );
    check(
      JSON.stringify(first.tax) ===
        JSON.stringify({ calculate: true, collectTaxId: true, collectBillingAddress: true }),
      `tax instruction under provider mode, taxAt purchase: ${JSON.stringify(first.tax)}`
    );
    let state = await ledger(orgId);
    check(
      state.payments.length === 1 &&
        state.payments[0].status === 'PENDING' &&
        state.payments[0].id === first.purchaseId &&
        state.payments[0].expectedMinor === PRICE_MINOR,
      `payment ${first.purchaseId} PENDING, expecting ${fmt(PRICE_MINOR)} minor`
    );
    const second = await startPackCheckout(orgId, PACK).then(
      () => 'started',
      (error: unknown) => (error instanceof PackCheckoutError ? error.code : String(error))
    );
    check(second === 'CHECKOUT_OPEN', `a second checkout while it is open: ${second}`);

    const ref = pay(first);
    const delivered = deliver(ref, orgId);
    const answer = await delivered.result;
    state = await ledger(orgId);
    const lot = state.lots[0];
    check(
      answer.status === 'recorded' &&
        answer.outcome === 'applied' &&
        state.balance === PACK_MICROS &&
        state.lots.length === 1,
      `delivered: ${answer.status} (${answer.status === 'recorded' ? answer.outcome : '-'}); balance ${fmt(state.balance)} micros`
    );
    check(
      lot?.kind === 'PURCHASE' &&
        lot.moneyValueMinor === PRICE_MINOR &&
        lot.currency === 'gbp' &&
        lot.paymentId === first.purchaseId &&
        lot.expiresAt !== null,
      `one PURCHASE lot of ${fmt(lot?.amountMicros ?? 0n)} micros, money value ${fmt(lot?.moneyValueMinor ?? 0n)} minor, expiring ${lot?.expiresAt?.toISOString().slice(0, 10) ?? 'never'}`
    );
    const paid = state.payments[0];
    check(
      paid.status === 'PAID' &&
        paid.taxMinor === TAX_MINOR &&
        paid.amountMinor === PRICE_MINOR &&
        paid.invoiceRef !== null &&
        paid.paymentRef === ref &&
        state.account?.currency === 'gbp',
      `payment PAID, amount ${fmt(paid.amountMinor ?? 0n)} + tax ${fmt(paid.taxMinor ?? 0n)}, invoice ${paid.invoiceRef ?? '-'}; account currency ${state.account?.currency ?? '-'}`
    );

    const replay = await deliver(ref, orgId, delivered.id).result;
    const again = await deliver(ref, orgId).result;
    state = await ledger(orgId);
    check(
      replay.status === 'replay' &&
        again.status === 'recorded' &&
        again.outcome === 'unchanged' &&
        state.lots.length === 1 &&
        state.balance === PACK_MICROS,
      `replayed: ${replay.status}; a second event: ${again.status} (${again.status === 'recorded' ? again.outcome : '-'}); still one lot`
    );

    // ─── A refund is left for a person, then decided once ────────────────────
    console.log('\nA refund, left for a person by default');
    await debitBalance(orgId, {
      activity: 'smoke_export',
      amountMicros: 3_000_000n,
      idempotencyKey: `smoke-${stamp}`,
      reason: 'smoke:packs spend',
    });
    change(ref, { refundedMinor: 250n });
    await deliver(ref, orgId).result;
    state = await ledger(orgId);
    let recs = await records(orgId);
    check(
      recs.length === 1 &&
        recs[0].kind === 'REFUND' &&
        recs[0].amountMinor === 250n &&
        recs[0].decidedAt === null &&
        state.balance === 7_000_000n &&
        !state.entries.some((e) => e.kind === 'REFUND'),
      `spent 3,000,000, refunded 250 of 1,000: one undecided record, no REFUND entry; balance ${fmt(state.balance)}`
    );
    const waiting = await orgsWithUndecidedRefunds(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
    check(
      waiting.some((o) => o.orgId === orgId),
      `a day on, config health lists the org (${waiting.length} org(s) with a refund undecided)`
    );
    await deliver(ref, orgId).result;
    check(
      (await records(orgId)).length === 1,
      'a refund event delivered again makes no second record'
    );
    const staff = { kind: 'app' as const, name: 'smoke:packs staff', userId: null };
    const removed = await decideRefund(orgId, recs[0].id, {
      decision: { action: 'remove', micros: 7_000_000n, reach: 'pack' },
      reason: 'smoke: remove the unused credits',
      actor: staff,
    });
    state = await ledger(orgId);
    check(
      removed.removedMicros === 7_000_000n &&
        state.balance === 0n &&
        state.entries.filter((e) => e.kind === 'REFUND').length === 1 &&
        state.sum === state.balance,
      `decided: remove the 7,000,000 unused: REFUND ${fmt(-removed.removedMicros)}; balance ${fmt(state.balance)}`
    );
    const twice = await decideRefund(orgId, recs[0].id, {
      decision: { action: 'keep' },
      reason: 'smoke: again',
      actor: staff,
    }).then(
      () => 'decided again',
      (error: unknown) => (error instanceof BalanceError ? error.code : String(error))
    );
    check(twice === 'ALREADY_DECIDED', `deciding it twice: ${twice}`);
    change(ref, { refundedMinor: PRICE_MINOR });
    await deliver(ref, orgId).result;
    recs = await records(orgId);
    const rest = recs.find((r) => r.key === 'total:2');
    check(
      recs.length === 2 && rest?.amountMinor === 750n && rest.decidedAt === null,
      `refunded the rest: a second record of ${fmt(rest?.amountMinor ?? 0n)} minor, undecided`
    );
    const kept = await decideRefund(orgId, rest?.id ?? '', {
      decision: { action: 'keep' },
      reason: 'smoke: goodwill, leave the balance alone',
      actor: staff,
    });
    state = await ledger(orgId);
    check(
      kept.removedMicros === 0n &&
        state.balance === 0n &&
        state.payments[0].status === 'REFUNDED' &&
        state.sum === state.balance,
      `decided: leave the balance alone: nothing removed; payment ${state.payments[0].status}`
    );

    // ─── A refund's event arriving first ─────────────────────────────────────
    console.log('\nA refund arriving before the payment’s event');
    const orgB = await makeOrg('b', versionId);
    orgIds.push(orgB);
    const refB = pay(await checkout(orgB), { refundedMinor: 800n });
    await deliver(refB, orgB).result;
    state = await ledger(orgB);
    recs = await records(orgB);
    check(
      state.lots.length === 1 &&
        state.balance === PACK_MICROS &&
        recs.length === 1 &&
        recs[0].amountMinor === 800n &&
        recs[0].decidedAt === null,
      `paid and refunded 800 in one fetch: the lot, and one undecided record; balance ${fmt(state.balance)}`
    );

    // ─── A lost dispute after a decided refund ───────────────────────────────
    console.log('\nA dispute lost after half was refunded and decided');
    const orgC = await makeOrg('c', versionId);
    orgIds.push(orgC);
    const refC = pay(await checkout(orgC));
    await deliver(refC, orgC).result;
    change(refC, { refundedMinor: 500n });
    await deliver(refC, orgC).result;
    const halfC = (await records(orgC))[0];
    await decideRefund(orgC, halfC?.id ?? '', {
      decision: { action: 'remove', micros: 5_000_000n, reach: 'pack' },
      reason: 'smoke: half the pack',
      actor: staff,
    });
    change(refC, { dispute: 'lost' });
    await deliver(refC, orgC).result;
    await deliver(refC, orgC).result;
    state = await ledger(orgC);
    recs = await records(orgC);
    const disputes = state.entries.filter((e) => e.kind === 'DISPUTE');
    const disputeRec = recs.find((r) => r.kind === 'DISPUTE');
    check(
      disputes.length === 1 &&
        disputes[0].amountMicros === -5_000_000n &&
        disputeRec?.decidedBy === 'RULE' &&
        disputeRec.removedMicros === 5_000_000n &&
        recs.filter((r) => r.kind === 'DISPUTE').length === 1 &&
        state.balance === 0n &&
        state.payments[0].dispute === 'LOST',
      `by default the dispute removed the other half once: DISPUTE ${disputes.map((e) => fmt(e.amountMicros)).join(', ')}; balance ${fmt(state.balance)}`
    );

    // ─── A lost dispute on a pack spent in part and then lapsed ──────────────
    console.log('\nA lost dispute after the pack’s credits expired');
    const orgD = await makeOrg('d', versionId);
    orgIds.push(orgD);
    const checkoutD = await checkout(orgD);
    const refD = pay(checkoutD);
    await deliver(refD, orgD).result;
    await debitBalance(orgD, {
      activity: 'smoke_export',
      amountMicros: 4_000_000n,
      idempotencyKey: `smoke-d-${stamp}`,
      reason: 'smoke:packs spend',
    });
    await lapseLotOf(orgD, checkoutD.purchaseId);
    // A second pack, bought after the first lapsed, is what a removal past the first draws from.
    const refD2 = pay(await checkout(orgD));
    await deliver(refD2, orgD).result;
    change(refD, { dispute: 'lost' });
    await deliver(refD, orgD).result;
    state = await ledger(orgD);
    const takenD = state.entries.filter((e) => e.kind === 'DISPUTE');
    check(
      takenD.reduce((total, e) => total - e.amountMicros, 0n) === 4_000_000n &&
        state.balance === 6_000_000n &&
        state.sum === state.balance,
      `spent 4,000,000, 6,000,000 lapsed, then lost in dispute: only the spent part removed (DISPUTE ${takenD.map((e) => fmt(e.amountMicros)).join(', ')}), from the second pack; balance ${fmt(state.balance)}`
    );

    // ─── A refund that fails at the provider after credits were removed ──────
    console.log('\nA refund that fails at the provider');
    const orgF = await makeOrg('f', versionId);
    orgIds.push(orgF);
    const refF = pay(await checkout(orgF));
    await deliver(refF, orgF).result;
    const standing = { ref: `re_${stamp}_f`, amountMinor: 400n, reason: null, note: null };
    change(refF, { refundedMinor: 400n, refunds: [{ ...standing, status: 'standing' }] });
    await deliver(refF, orgF).result;
    const recF = (await records(orgF))[0];
    await decideRefund(orgF, recF?.id ?? '', {
      decision: { action: 'remove', micros: 4_000_000n, reach: 'pack' },
      reason: 'smoke: the refund’s share',
      actor: staff,
    });
    change(refF, { refundedMinor: 0n, refunds: [{ ...standing, status: 'failed' }] });
    await deliver(refF, orgF).result;
    await deliver(refF, orgF).result;
    state = await ledger(orgF);
    const failedF = (await records(orgF))[0];
    const listed = await orgsWithFailedRefunds();
    check(
      failedF?.failedAt !== null &&
        failedF?.removedMicros === 4_000_000n &&
        state.balance === 6_000_000n &&
        (await records(orgF)).length === 1 &&
        listed.some((o) => o.orgId === orgF),
      `removed 4,000,000, then the refund failed (delivered twice): marked once, no new entry, balance ${fmt(state.balance)}; config health lists the org`
    );
    const given = await settleFailedRefund(orgF, failedF?.id ?? '', {
      giveBackMicros: 4_000_000n,
      reason: 'smoke: give the credits back',
      actor: staff,
    });
    await deliver(refF, orgF).result;
    state = await ledger(orgF);
    check(
      given.givenBackMicros === 4_000_000n &&
        state.balance === PACK_MICROS &&
        !(await orgsWithFailedRefunds()).some((o) => o.orgId === orgF) &&
        state.sum === state.balance,
      `given back: balance ${fmt(state.balance)}, settled and not listed again`
    );

    // ─── The app's own rule, reading the note a refund button left ───────────
    console.log('\nAn app’s rule');
    setAiCharging({
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp'],
      rule: 'cost_plus_markup',
      refundDecision: (facts) => {
        if (facts.note === 'boom') throw new Error('smoke: a rule that throws');
        if (facts.note === 'goodwill') return { action: 'keep', reason: 'goodwill' };
        if (facts.credits.usedMicros === 0n) {
          return { action: 'remove', micros: facts.credits.unusedMicros, reach: 'pack' };
        }
        return { action: 'ask' };
      },
    });
    const orgE = await makeOrg('e', versionId);
    orgIds.push(orgE);
    const refE1 = pay(await checkout(orgE));
    await deliver(refE1, orgE).result;
    const refund = (refName: string, note: string | null) => ({
      ref: `re_${stamp}_${refName}`,
      amountMinor: PRICE_MINOR,
      status: 'standing' as const,
      reason: 'requested_by_customer',
      note,
    });
    change(refE1, { refundedMinor: PRICE_MINOR, refunds: [refund('e1', 'goodwill')] });
    await deliver(refE1, orgE).result;
    let recsE = await records(orgE);
    state = await ledger(orgE);
    check(
      recsE.length === 1 &&
        recsE[0].decidedBy === 'RULE' &&
        recsE[0].removedMicros === 0n &&
        recsE[0].note === 'goodwill' &&
        state.balance === PACK_MICROS,
      `a goodwill refund (its note): the rule kept the credits; balance ${fmt(state.balance)}`
    );
    const refE2 = pay(await checkout(orgE));
    await deliver(refE2, orgE).result;
    change(refE2, { refundedMinor: PRICE_MINOR, refunds: [refund('e2', null)] });
    await deliver(refE2, orgE).result;
    state = await ledger(orgE);
    recsE = await records(orgE);
    check(
      recsE.length === 2 && state.balance === PACK_MICROS && state.sum === state.balance,
      `a refund of an unused pack: the rule removed its ${fmt(PACK_MICROS)}; balance ${fmt(state.balance)}`
    );
    const refE3 = pay(await checkout(orgE));
    await deliver(refE3, orgE).result;
    change(refE3, { refundedMinor: PRICE_MINOR, refunds: [refund('e3', 'boom')] });
    await deliver(refE3, orgE).result;
    recsE = await records(orgE);
    check(
      recsE.length === 3 && recsE.some((r) => r.note === 'boom' && r.decidedAt === null),
      'a rule that throws leaves the refund for a person'
    );
  } finally {
    await cleanUp(orgIds);
  }

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ smoke:packs passed');
}

/** Remove the orgs (detaching their records), then the detached rows this run made. */
async function cleanUp(orgIds: string[]): Promise<void> {
  await runAsSystem('smoke:packs clean-up', async () => {
    await prisma.org.deleteMany({ where: { id: { in: orgIds } } });
    const mine = { orgId: null, createdAt: { gte: startedAt } };
    await prisma.billingLedgerEntry.deleteMany({
      where: { ...mine, reversesEntryId: { not: null } },
    });
    await prisma.billingLedgerEntry.deleteMany({ where: mine });
    await prisma.billingLot.deleteMany({ where: mine });
    await prisma.billingPaymentReversal.deleteMany({ where: mine });
    await prisma.billingPayment.deleteMany({ where: mine });
  });
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
