/**
 * Smoke: buying a pack, the webhook adding its lot, and refunds and a
 * dispute taking it back, against the real dev database (§144 t-1217).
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
 *   • **Refunds take the lot's share**, a part and then the rest, and past
 *     what is left of the lot the balance goes negative (`claw_back`); the
 *     shares sum to the lot exactly.
 *   • **A refund's event arriving before the payment's** finds a paid,
 *     refunded payment and applies both.
 *   • **A lost dispute after a half refund** takes the other half.
 *   • **A refund that fails at the provider** (t-1232) marks its payment
 *     once, with no ledger entry and no balance change; config health lists
 *     the org; giving the credits back credits exactly the mark's amount
 *     and clears it, and settling another way clears it with no entry.
 *   • **Credits that expired unused are not taken twice** (t-1231): a pack
 *     whose lot lapsed unused, refunded in full, takes nothing from the
 *     org's other lot; one part spent and part lapsed, refunded in parts,
 *     takes back the spent part alone, from the other lot.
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
import { debitBalance } from '@/lib/billing/balance/debit';
import { PackCheckoutError, startPackCheckout } from '@/lib/billing/balance/packs';
import { orgsWithFailedRefunds } from '@/lib/billing/balance/payments';
import { adjustBalance, settleRefundFailure } from '@/lib/billing/balance/staff';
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
    refundRule: 'claw_back',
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

    // ─── Spend, then refund part and the rest ────────────────────────────────
    console.log('\nRefunds');
    await debitBalance(orgId, {
      activity: 'smoke_export',
      amountMicros: 3_000_000n,
      idempotencyKey: `smoke-${stamp}`,
      reason: 'smoke:packs spend',
    });
    change(ref, { refundedMinor: 250n });
    await deliver(ref, orgId).result;
    state = await ledger(orgId);
    const lotAfterPart = state.lots.find((l) => l.id === lot?.id);
    check(
      state.balance === 4_500_000n && lotAfterPart?.remainingMicros === 4_500_000n,
      `spent 3,000,000, refunded 250 of 1,000: REFUND -2,500,000 from the lot; balance ${fmt(state.balance)}`
    );
    change(ref, { refundedMinor: PRICE_MINOR });
    await deliver(ref, orgId).result;
    state = await ledger(orgId);
    const refunds = state.entries.filter((e) => e.kind === 'REFUND');
    const refundSum = refunds.reduce((total, e) => total - e.amountMicros, 0n);
    check(
      refundSum === PACK_MICROS &&
        state.balance === -3_000_000n &&
        state.payments[0].status === 'REFUNDED',
      `refunded in full: REFUND ${refunds.map((e) => fmt(e.amountMicros)).join(', ')} (sum ${fmt(refundSum)}); balance ${fmt(state.balance)}; payment ${state.payments[0].status}`
    );
    check(state.sum === state.balance, `balance equals the sum of entries (${fmt(state.sum)})`);
    const once = await deliver(ref, orgId).result;
    check(
      once.status === 'recorded' && once.outcome === 'unchanged',
      `a refund event replayed under a new id takes nothing more: ${once.status === 'recorded' ? once.outcome : once.status}`
    );

    // ─── A refund's event arriving first ─────────────────────────────────────
    console.log('\nA refund arriving before the payment’s event');
    const orgB = await makeOrg('b', versionId);
    orgIds.push(orgB);
    const refB = pay(await checkout(orgB), { refundedMinor: 800n });
    await deliver(refB, orgB).result;
    state = await ledger(orgB);
    check(
      state.lots.length === 1 &&
        state.lots[0].remainingMicros === 2_000_000n &&
        state.balance === 2_000_000n &&
        state.sum === state.balance,
      `one delivery made the lot and took 8,000,000: lot left ${fmt(state.lots[0]?.remainingMicros ?? 0n)}; balance ${fmt(state.balance)}`
    );

    // ─── A lost dispute after a half refund ──────────────────────────────────
    console.log('\nA dispute lost after half was refunded');
    const orgC = await makeOrg('c', versionId);
    orgIds.push(orgC);
    const refC = pay(await checkout(orgC));
    await deliver(refC, orgC).result;
    change(refC, { refundedMinor: 500n });
    await deliver(refC, orgC).result;
    change(refC, { dispute: 'lost' });
    await deliver(refC, orgC).result;
    await deliver(refC, orgC).result;
    state = await ledger(orgC);
    const disputes = state.entries.filter((e) => e.kind === 'DISPUTE');
    check(
      disputes.length === 1 &&
        disputes[0].amountMicros === -5_000_000n &&
        state.balance === 0n &&
        state.payments[0].dispute === 'LOST' &&
        state.payments[0].disputeMicros === 5_000_000n,
      `DISPUTE ${disputes.map((e) => fmt(e.amountMicros)).join(', ')} once, after REFUND -5,000,000; balance ${fmt(state.balance)}`
    );

    // ─── Credits that expired unused (t-1231) ────────────────────────────────
    console.log('\nA refund after the pack’s credits expired');
    const orgD = await makeOrg('d', versionId);
    orgIds.push(orgD);
    const checkoutD = await checkout(orgD);
    const refD = pay(checkoutD);
    await deliver(refD, orgD).result;
    await debitBalance(orgD, {
      activity: 'smoke_export',
      amountMicros: 4_000_000n,
      idempotencyKey: `smoke-lapse-${stamp}`,
      reason: 'smoke:packs spend before the lapse',
    });
    await lapseLotOf(orgD, checkoutD.purchaseId);
    const refD2 = pay(await checkout(orgD));
    await deliver(refD2, orgD).result;
    state = await ledger(orgD);
    const lapsedD = state.entries.filter((e) => e.kind === 'EXPIRY');
    check(
      lapsedD.length === 1 &&
        lapsedD[0].amountMicros === -6_000_000n &&
        state.balance === PACK_MICROS,
      `spent 4,000,000 of the first pack, the rest lapsed: EXPIRY ${lapsedD.map((e) => fmt(e.amountMicros)).join(', ')}; a second pack bought; balance ${fmt(state.balance)}`
    );
    change(refD, { refundedMinor: 300n });
    await deliver(refD, orgD).result;
    change(refD, { refundedMinor: PRICE_MINOR });
    await deliver(refD, orgD).result;
    await deliver(refD, orgD).result;
    state = await ledger(orgD);
    const refundsD = state.entries.filter((e) => e.kind === 'REFUND');
    const takenD = refundsD.reduce((total, e) => total - e.amountMicros, 0n);
    const payD = state.payments.find((p) => p.id === checkoutD.purchaseId);
    check(
      takenD === 4_000_000n &&
        state.balance === 6_000_000n &&
        payD?.refundedMicros === PACK_MICROS &&
        payD.status === 'REFUNDED' &&
        state.sum === state.balance,
      `refunded 300 then the rest: REFUND ${refundsD.map((e) => fmt(e.amountMicros)).join(', ')} (the spent 4,000,000 only, from the second pack); balance ${fmt(state.balance)}`
    );

    const orgE = await makeOrg('e', versionId);
    orgIds.push(orgE);
    const checkoutE = await checkout(orgE);
    const refE = pay(checkoutE);
    await deliver(refE, orgE).result;
    await lapseLotOf(orgE, checkoutE.purchaseId);
    const refE2 = pay(await checkout(orgE));
    await deliver(refE2, orgE).result;
    change(refE, { refundedMinor: PRICE_MINOR });
    await deliver(refE, orgE).result;
    change(refE, { refundedMinor: PRICE_MINOR, dispute: 'lost' });
    await deliver(refE, orgE).result;
    state = await ledger(orgE);
    const takenE = state.entries.filter((e) => e.kind === 'REFUND' || e.kind === 'DISPUTE');
    const otherLot = state.lots.find((l) => l.paymentId !== checkoutE.purchaseId);
    check(
      takenE.length === 0 &&
        otherLot?.remainingMicros === PACK_MICROS &&
        state.balance === PACK_MICROS &&
        state.sum === state.balance,
      `a pack lapsed unused, refunded in full and then lost in dispute: ${takenE.length} REFUND or DISPUTE entries; the other pack's lot left ${fmt(otherLot?.remainingMicros ?? 0n)}; balance ${fmt(state.balance)}`
    );

    // ─── A refund that fails at the provider (t-1232) ────────────────────────
    console.log('\nA refund that fails at the provider');
    const orgF = await makeOrg('f', versionId);
    orgIds.push(orgF);
    const checkoutF = await checkout(orgF);
    const refF = pay(checkoutF);
    await deliver(refF, orgF).result;
    change(refF, { refundedMinor: 400n });
    await deliver(refF, orgF).result;
    const beforeFailure = await ledger(orgF);
    // The refund fails: the provider no longer counts it, and says how much failed.
    change(refF, { refundedMinor: 0n, refundFailedMinor: 400n });
    const failedDelivery = deliver(refF, orgF);
    await failedDelivery.result;
    await deliver(refF, orgF, failedDelivery.id).result;
    await deliver(refF, orgF).result;
    state = await ledger(orgF);
    const markF = state.payments.find((p) => p.id === checkoutF.purchaseId);
    check(
      state.entries.length === beforeFailure.entries.length &&
        state.balance === 6_000_000n &&
        markF?.refundFailedMicros === 4_000_000n &&
        markF.refundFailedMinor === 400n &&
        markF.refundFailedAt !== null,
      `refunded 400, then it failed (delivered, replayed, again): no new entry, balance ${fmt(state.balance)}; marked ${fmt(markF?.refundFailedMicros ?? 0n)} micros for ${fmt(markF?.refundFailedMinor ?? 0n)} minor`
    );
    const listed = await orgsWithFailedRefunds();
    check(
      listed.some((o) => o.orgId === orgF),
      `config health lists the org (${listed.length} org(s) with a failed refund)`
    );
    const given = await adjustBalance(orgF, {
      amountMicros: markF?.refundFailedMicros ?? 0n,
      reason: `Refund of payment ${checkoutF.purchaseId} failed: credits given back`,
      refundFailurePaymentId: checkoutF.purchaseId,
      refundFailureMicros: markF?.refundFailedMicros ?? 0n,
    });
    await deliver(refF, orgF).result;
    state = await ledger(orgF);
    const clearedF = state.payments.find((p) => p.id === checkoutF.purchaseId);
    const adjustments = state.entries.filter((e) => e.kind === 'ADJUSTMENT');
    check(
      given.refundFailure?.micros === 4_000_000n &&
        adjustments.length === 1 &&
        adjustments[0].amountMicros === 4_000_000n &&
        state.balance === PACK_MICROS &&
        clearedF?.refundFailedAt === null &&
        clearedF.refundedMicros === 0n &&
        state.sum === state.balance &&
        !(await orgsWithFailedRefunds()).some((o) => o.orgId === orgF),
      `credits given back: ADJUSTMENT ${adjustments.map((e) => fmt(e.amountMicros)).join(', ')}; balance ${fmt(state.balance)}; mark cleared and not set again by a later event; config health clear for the org`
    );

    const orgG = await makeOrg('g', versionId);
    orgIds.push(orgG);
    const checkoutG = await checkout(orgG);
    const refG = pay(checkoutG);
    await deliver(refG, orgG).result;
    change(refG, { refundedMinor: PRICE_MINOR });
    await deliver(refG, orgG).result;
    change(refG, { refundedMinor: 0n, refundFailedMinor: PRICE_MINOR });
    await deliver(refG, orgG).result;
    const entriesBeforeSettle = (await ledger(orgG)).entries.length;
    await settleRefundFailure(orgG, {
      paymentId: checkoutG.purchaseId,
      refundFailureMicros: PACK_MICROS,
      reason: 'smoke:packs paid by bank transfer',
    });
    await deliver(refG, orgG).result;
    state = await ledger(orgG);
    const settledG = state.payments.find((p) => p.id === checkoutG.purchaseId);
    check(
      state.entries.length === entriesBeforeSettle &&
        state.balance === 0n &&
        settledG?.refundFailedAt === null &&
        settledG.otherRefundMicros === PACK_MICROS,
      `a full refund failed, settled another way: no entry, balance ${fmt(state.balance)}, mark cleared and not set again`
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
