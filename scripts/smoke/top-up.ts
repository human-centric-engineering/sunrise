/**
 * Smoke: automatic top-up against the real dev database (§144 t-1218).
 *
 *   npm run smoke:top-up
 *   STRIPE_MOCK_URL=http://localhost:12111 npm run smoke:top-up   # and the Stripe adapter
 *
 * Runs at `TENANCY_MODE=multi BILLING_PROVIDER=smoke` (the npm script sets
 * both, and empties `RESEND_API_KEY` so no email leaves). The provider is
 * one this script registers, holding payments in memory: a pack checkout and
 * a charge without the customer each make a payment carrying the platform's
 * `purchaseId`, and each event says only that a payment changed, so the
 * webhook fetches it. What the unit tests cannot show, because they mock
 * Prisma:
 *
 *   • **Opting in** writes a consent with the exact text and its locale; with
 *     no card saved, top-up waits paused, and a pack bought through checkout
 *     saves the card and resumes it.
 *   • **A debit below the threshold marks the account** and charges nothing.
 *   • **One charge**, from two job runs racing, on a real Postgres: the
 *     billing lock and the partial unique index `billing_payment_one_top_up_
 *     in_flight`. `paid` from the call credits nothing; the lot arrives by
 *     the event, through the webhook's reconcile.
 *   • **A second debit while one is in flight** charges nothing.
 *   • **The monthly maximum**, with tax, stops the next charge, and the
 *     owners are told once.
 *   • **A declined charge** fails the top-up, pauses top-up, and is not
 *     retried; turning top-up off ends the consent at once.
 *   • **An org that has not opted in** is never charged.
 *   • **A price that starts adding tax** (t-1241): agreed at £10.00
 *     including tax, the list moved to £10.00 plus tax; two racing runs
 *     charge nothing and pause once, and agreeing again lifts it.
 *   • **A pack withdrawn** (t-1241): three ticks charge nothing and write no
 *     payment, the pause is written once, and choosing another pack resumes.
 *   • **The billing currency changed after the consent** (t-1245): agreed
 *     in GBP, the account moved to USD; under `pause` and under `charge`
 *     three ticks charge nothing and pause once, and agreeing to new terms
 *     in USD resumes it, charged in USD.
 *   • **The currency pause shows at once** (t-1246): moved to USD, before
 *     any tick, the view under either rule is the currency pause with no
 *     date, and the read writes nothing.
 *   • **The month counts one currency** (t-1246): a £12.00 GBP top-up paid
 *     this month counts nothing against a $20.00 maximum agreed in USD
 *     since, so a $13.00 top-up (with its estimated $2.60 tax) is charged;
 *     summed across currencies it would have passed the maximum.
 *   • The balance is the sum of the org's entries throughout.
 *
 * With `STRIPE_MOCK_URL` set, a last section drives the real Stripe
 * adapter's `chargeForPack` against `stripe-mock`: every request it sends is
 * valid against Stripe's OpenAPI spec. stripe-mock keeps no state and
 * answers fixtures, so it cannot show a decline or the tax.
 *
 * The price list version it pins its orgs to is published, so it cannot be
 * deleted: it is made once, noted `smoke:top-up fixture`, and reused.
 * Everything else it makes it removes. Skips clean when no database is
 * reachable.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import '@/prisma/load-env';

import { setAiCharging } from '@/lib/billing/ai-charging';
import { debitBalance } from '@/lib/billing/balance/debit';
import { startPackCheckout } from '@/lib/billing/balance/packs';
import { grantBalance } from '@/lib/billing/balance/staff';
import { setTopUp, topUpTerms, topUpView, turnOffTopUp } from '@/lib/billing/balance/top-up';
import { balanceTopUpsFor } from '@/lib/billing/balance/top-up-job';
import { aiCharging } from '@/lib/billing/plans';
import {
  BillingSignatureError,
  registerBillingProvider,
  type BillingEvent,
  type BillingProvider,
  type ChargeForPackAnswer,
  type ChargeForPackInput,
  type PackCheckoutInput,
  type ProviderPayment,
} from '@/lib/billing/provider';
import { setBillingTax } from '@/lib/billing/tax';
import { handleBillingWebhook } from '@/lib/billing/webhook';
import { prisma } from '@/lib/db/client';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import { ORG_OWNER_ROLE } from '@/lib/tenancy/roles';
import {
  emptyPriceBookContent,
  serializePriceBookContent,
  type PriceBookContent,
} from '@/lib/validations/price-book';

const stamp = Date.now().toString(36);
const startedAt = new Date();
const PROVIDER = 'smoke';
const SECRET = 'smoke-top-up-secret';
const FIXTURE_NOTE = 'smoke:top-up fixture';
const PACK = 'smoke_top_up_10';
/** The pack: £10.00 before tax buys 10 credits (10,000,000 micros); £2.00 tax on it. */
const PACK_MICROS = 10_000_000n;
const PRICE_MINOR = 1_000n;
const TAX_MINOR = 200n;
/** Top up below 5 credits. */
const THRESHOLD = 5_000_000n;
/** At most £20.00 a month with tax: one top-up (£12.00) fits, a second (£24.00) does not. */
const MAXIMUM_MINOR = 2_000n;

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
const charges: ChargeForPackInput[] = [];
/** What the next charge answers: paid, or declined. */
let nextCharge: 'paid' | 'declined' = 'paid';
let seq = 0;

function sign(body: string): string {
  return createHmac('sha256', SECRET).update(body).digest('hex');
}

function customerOf(orgId: string): string {
  return `cus_${stamp}_${orgId}`;
}

function payment(input: { orgId: string; purchaseId: string; currency: string }): ProviderPayment {
  const ref = `pi_${stamp}_${++seq}`;
  return {
    ref,
    customerRef: customerOf(input.orgId),
    orgId: input.orgId,
    purchaseId: input.purchaseId,
    status: 'paid',
    currency: input.currency,
    amountMinor: PRICE_MINOR,
    taxMinor: TAX_MINOR,
    refundedMinor: 0n,
    dispute: 'none',
    invoiceRef: `in_${stamp}_${seq}`,
  };
}

const smokeProvider: BillingProvider = {
  key: PROVIDER,
  capabilities: {
    tax: 'calculates',
    oneOffCheckout: true,
    refundEvents: true,
    chargeWithoutCustomer: true,
  },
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
      customerRef: input.customerRef ?? customerOf(input.orgId),
    });
  },
  fetchPayment: (ref) => Promise.resolve(payments.get(ref) ?? null),
  // Idempotent on purchaseId, as the contract says: a repeat answers the first.
  chargeForPack: (input): Promise<ChargeForPackAnswer> => {
    charges.push(input);
    const made = [...payments.values()].find((p) => p.purchaseId === input.purchaseId);
    if (made) return Promise.resolve({ status: 'paid', paymentRef: made.ref });
    if (nextCharge === 'declined') {
      return Promise.resolve({ status: 'declined', paymentRef: null, reason: 'card_declined' });
    }
    const paid = payment(input);
    payments.set(paid.ref, paid);
    return Promise.resolve({ status: 'paid', paymentRef: paid.ref });
  },
};

function deliver(ref: string, orgId: string) {
  const body = JSON.stringify({
    id: `evt_${stamp}_${++seq}`,
    kind: 'payment_changed',
    providerType: 'payment_intent.succeeded',
    customerRef: customerOf(orgId),
    subscriptionRef: null,
    paymentRef: ref,
  } satisfies BillingEvent);
  return handleBillingWebhook({
    providerKey: PROVIDER,
    rawBody: body,
    headers: new Headers({ 'x-smoke-signature': sign(body) }),
  });
}

/** The pack at £10.00, plus tax unless `taxInclusive`. */
function smokePack(taxInclusive: boolean): PriceBookContent['packs'][number] {
  return {
    key: PACK,
    label: 'Smoke top-up £10',
    priceLookupKey: 'smoke_top_up_fixture_10',
    expiresAfterDays: null,
    prices: {
      gbp: { micros: PACK_MICROS, priceMinor: PRICE_MINOR, taxInclusive, taxAt: 'purchase' },
    },
  };
}

/**
 * A published version noted `note`, found or made once: the fixture (the pack
 * at £10.00 plus tax), and for t-1241 one with the pack at £10.00 including
 * tax and one with the pack withdrawn.
 */
async function fixtureVersion(
  note = FIXTURE_NOTE,
  packs: PriceBookContent['packs'] = [smokePack(false)]
): Promise<string> {
  return runAsSystem('smoke:top-up price book fixture', async () => {
    const found = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED', note },
      select: { id: true },
    });
    if (found) return found.id;
    const content: PriceBookContent = {
      ...emptyPriceBookContent(),
      microsPerUsd: { unit: 100_000_000n },
      tiers: [{ key: 'standard', label: 'Standard', markupBps: 2_000 }],
      defaultTier: 'standard',
      packs,
    };
    const last = await prisma.priceBookVersion.aggregate({ _max: { number: true } });
    const now = new Date();
    const made = await prisma.priceBookVersion.create({
      data: {
        status: 'PUBLISHED',
        number: (last._max.number ?? 0) + 1,
        effectiveFrom: now,
        publishedAt: now,
        note,
        content: serializePriceBookContent(content),
      },
      select: { id: true },
    });
    return made.id;
  });
}

async function makeOrg(label: string, versionId: string, ownerId: string): Promise<string> {
  const org = await prisma.org.create({
    data: { slug: `smoke-top-up-${label}-${stamp}`, name: `Smoke top-up ${label}` },
    select: { id: true },
  });
  await prisma.orgMembership.create({
    data: { orgId: org.id, userId: ownerId, role: ORG_OWNER_ROLE },
  });
  await runAsOrg(org.id, () =>
    prisma.orgPricingTerm.create({
      data: {
        orgId: org.id,
        kind: 'VERSION_PIN',
        versionId,
        effectiveFrom: new Date(Date.now() - 60_000),
        reason: 'smoke:top-up',
      },
    })
  );
  return org.id;
}

let pins = 0;
/** Pin the org to another version from now: a later term than any before it. */
async function pin(orgId: string, versionId: string): Promise<void> {
  pins += 1;
  await runAsOrg(orgId, () =>
    prisma.orgPricingTerm.create({
      data: {
        orgId,
        kind: 'VERSION_PIN',
        versionId,
        effectiveFrom: new Date(Date.now() - 30_000 + pins * 1_000),
        reason: 'smoke:top-up',
      },
    })
  );
}

async function state(orgId: string) {
  return runAsOrg(orgId, async () => {
    const [account, entries, rows, consents] = await Promise.all([
      prisma.orgBillingAccount.findUnique({ where: { orgId } }),
      prisma.billingLedgerEntry.findMany({ where: { orgId } }),
      prisma.billingPayment.findMany({ where: { orgId }, orderBy: { createdAt: 'asc' } }),
      prisma.topUpConsent.findMany({ where: { orgId }, orderBy: { agreedAt: 'asc' } }),
    ]);
    const sum = entries.reduce((total, e) => total + e.amountMicros, 0n);
    const topUps = rows.filter((p) => p.topUp);
    return {
      balance: account?.balanceMicros ?? 0n,
      account,
      sum,
      payments: rows,
      topUps,
      consents,
    };
  });
}

let debits = 0;
function debit(orgId: string, amountMicros: bigint) {
  return debitBalance(orgId, {
    activity: 'smoke_export',
    amountMicros,
    idempotencyKey: `smoke-${stamp}-${++debits}`,
    reason: 'smoke:top-up spend',
  });
}

async function optIn(orgId: string, userId: string, maximumMinor: bigint, packKey = PACK) {
  const settings = { thresholdMicros: THRESHOLD, packKey, monthlyMaximumMinor: maximumMinor };
  const terms = await topUpTerms(orgId, settings, 'en');
  return {
    terms,
    set: await setTopUp({ orgId, userId, settings, locale: 'en', agreedDigest: terms.digest }),
  };
}

async function main(): Promise<void> {
  if (!isMultiTenant()) {
    console.error('✗ smoke:top-up needs TENANCY_MODE=multi, as the other billing smokes');
    process.exit(1);
  }
  if (process.env.BILLING_PROVIDER !== PROVIDER) {
    console.error(`✗ smoke:top-up needs BILLING_PROVIDER=${PROVIDER}`);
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
    topUpMaximumIncludesTax: true,
  });
  setBillingTax({ mode: 'provider' });
  registerBillingProvider({
    key: PROVIDER,
    create: () => smokeProvider,
    tax: 'calculates',
    oneOffCheckout: true,
    chargeWithoutCustomer: true,
  });

  const versionId = await fixtureVersion();
  const orgIds: string[] = [];
  const owner = await prisma.user.create({
    data: { name: 'Smoke top-up owner', email: `smoke-top-up-${stamp}@example.com` },
    select: { id: true },
  });
  try {
    // ─── Opt in, with no card saved ──────────────────────────────────────────
    console.log('\nOpting in');
    const orgId = await makeOrg('a', versionId, owner.id);
    orgIds.push(orgId);
    const { terms, set } = await optIn(orgId, owner.id, MAXIMUM_MINOR);
    let s = await state(orgId);
    const consent = s.consents[0];
    check(
      s.consents.length === 1 &&
        consent.text === terms.text &&
        consent.locale === 'en' &&
        consent.userId === owner.id &&
        consent.priceBookVersionId === versionId &&
        consent.thresholdMicros === THRESHOLD &&
        consent.monthlyMaximumMinor === MAXIMUM_MINOR &&
        consent.maximumIncludesTax &&
        consent.endedAt === null,
      `consent recorded: who, when, ${consent?.text.length ?? 0} characters of text in ${consent?.locale ?? '-'}, threshold ${fmt(THRESHOLD)}, maximum ${fmt(MAXIMUM_MINOR)} with tax, version ${consent?.priceBookVersionId === versionId ? 'pinned' : '?'}`
    );
    console.log(`    “${terms.text.split('\n\n')[0]}”`);
    check(
      set.cardNeeded &&
        s.account?.topUpEnabled === true &&
        s.account.topUpPausedAt !== null &&
        (await topUpView(orgId)).state === 'card_needed',
      `no card saved yet: top-up on and waiting (state card_needed)`
    );

    console.log('\nA pack bought through checkout saves the card');
    await startPackCheckout(orgId, PACK);
    const bought = checkouts.at(-1);
    if (!bought) throw new Error('smoke: no checkout was made');
    const packPaid = payment(bought);
    payments.set(packPaid.ref, packPaid);
    await deliver(packPaid.ref, orgId);
    s = await state(orgId);
    check(
      bought.savePaymentMethod &&
        s.payments[0].savesPaymentMethod &&
        s.balance === PACK_MICROS &&
        s.account?.topUpPausedAt === null &&
        (await topUpView(orgId)).state === 'on',
      `checkout saved the card; paid, balance ${fmt(s.balance)}; top-up resumed (state on)`
    );

    // ─── A debit below the threshold, and one charge ─────────────────────────
    console.log('\nA debit below the threshold');
    await debit(orgId, 8_000_000n);
    s = await state(orgId);
    check(
      s.balance === 2_000_000n && s.account?.topUpDueAt !== null && charges.length === 0,
      `balance ${fmt(s.balance)} < ${fmt(THRESHOLD)}: account marked, nothing charged by the debit`
    );

    const raced = await Promise.all([balanceTopUpsFor(orgId), balanceTopUpsFor(orgId)]);
    s = await state(orgId);
    const topUp = s.topUps[0];
    check(
      charges.length === 1 &&
        s.topUps.length === 1 &&
        raced[0].charged + raced[1].charged === 1 &&
        topUp.status === 'PENDING' &&
        topUp.paymentRef !== null &&
        charges[0].purchaseId === topUp.id,
      `two job runs racing: one charge (purchase ${topUp?.id ?? '-'}), PENDING with reference ${topUp?.paymentRef ?? '-'}`
    );
    check(
      s.balance === 2_000_000n && s.account?.topUpDueAt === null,
      `"paid" from the call credits nothing: balance still ${fmt(s.balance)}; mark cleared`
    );

    console.log('\nA second debit while one is in flight');
    await debit(orgId, 500_000n);
    const second = await balanceTopUpsFor(orgId);
    s = await state(orgId);
    check(
      charges.length === 1 && second.charged === 0 && s.topUps.length === 1,
      `balance ${fmt(s.balance)}: no second charge while the first is in flight`
    );

    console.log('\nThe lot arrives by the event');
    const delivered = await deliver(topUp.paymentRef ?? '', orgId);
    s = await state(orgId);
    check(
      delivered.status === 'recorded' &&
        delivered.outcome === 'applied' &&
        s.topUps[0].status === 'PAID' &&
        s.balance === 11_500_000n &&
        s.sum === s.balance,
      `webhook reconciled it: top-up PAID, balance ${fmt(s.balance)} (= sum of entries ${fmt(s.sum)})`
    );

    // ─── The monthly maximum, with tax ───────────────────────────────────────
    console.log('\nThe monthly maximum');
    await debit(orgId, 7_000_000n);
    const stopped = await balanceTopUpsFor(orgId);
    s = await state(orgId);
    const notified = s.account?.topUpMaximumNotifiedAt ?? null;
    check(
      stopped.atMaximum === 1 &&
        stopped.charged === 0 &&
        charges.length === 1 &&
        notified !== null &&
        (await topUpView(orgId)).state === 'at_maximum',
      `balance ${fmt(s.balance)}: £12.00 charged this month with tax, the next £12.00 would pass £20.00, so none charged; owners told (state at_maximum)`
    );
    await debit(orgId, 100_000n);
    await balanceTopUpsFor(orgId);
    s = await state(orgId);
    check(
      charges.length === 1 && s.account?.topUpMaximumNotifiedAt?.getTime() === notified?.getTime(),
      `asked again this month: still no charge, and the owners are not told twice`
    );

    // ─── Declined: fail, pause, no retry ─────────────────────────────────────
    console.log('\nA declined charge');
    const raised = await optIn(orgId, owner.id, 10_000n);
    s = await state(orgId);
    check(
      s.consents.length === 2 &&
        s.consents[0].endedAt !== null &&
        s.consents[1].endedAt === null &&
        !raised.set.cardNeeded,
      `raising the maximum to £100.00 ends the first consent and records a second`
    );
    nextCharge = 'declined';
    await debit(orgId, 100_000n);
    await balanceTopUpsFor(orgId);
    s = await state(orgId);
    const declined = s.topUps.at(-1);
    check(
      charges.length === 2 &&
        declined?.status === 'FAILED' &&
        s.account?.topUpPausedAt !== null &&
        (await topUpView(orgId)).state === 'paused',
      `declined: top-up FAILED, top-up paused (state paused), balance unchanged at ${fmt(s.balance)}`
    );
    await balanceTopUpsFor(orgId);
    await balanceTopUpsFor(orgId);
    check(charges.length === 2, `two more ticks: no retry (${charges.length} charges in all)`);

    console.log('\nTurning it off');
    await turnOffTopUp(orgId);
    s = await state(orgId);
    check(
      s.consents.every((c) => c.endedAt !== null) && s.account?.topUpEnabled === false,
      `top-up off; every consent ended`
    );
    check(s.sum === s.balance, `balance equals the sum of entries (${fmt(s.sum)})`);

    // ─── Never opted in ──────────────────────────────────────────────────────
    console.log('\nAn org that has not opted in');
    const orgB = await makeOrg('b', versionId, owner.id);
    orgIds.push(orgB);
    await grantBalance(orgB, { amountMicros: 6_000_000n, reason: 'smoke:top-up' });
    await debit(orgB, 2_000_000n);
    await balanceTopUpsFor(orgB);
    s = await state(orgB);
    check(
      charges.length === 2 &&
        s.topUps.length === 0 &&
        s.balance === 4_000_000n &&
        s.account?.topUpDueAt === null,
      `balance ${fmt(s.balance)}, below any threshold: not marked, never charged`
    );

    // ─── t-1241: a price that starts adding tax, and a pack withdrawn ────────
    console.log('\nA price that starts adding tax (t-1241)');
    const inclusiveId = await fixtureVersion(`${FIXTURE_NOTE}: including tax (t-1241)`, [
      smokePack(true),
    ]);
    const withdrawnId = await fixtureVersion(`${FIXTURE_NOTE}: pack withdrawn (t-1241)`, [
      { ...smokePack(false), key: `${PACK}_other`, label: 'Smoke other pack' },
    ]);
    nextCharge = 'paid';
    const orgC = await makeOrg('c', inclusiveId, owner.id);
    orgIds.push(orgC);
    await optIn(orgC, owner.id, 10_000n);
    // The stand-in provider adds £2.00 tax to every payment, so this purchase
    // of a price that includes tax logs a paid amount unlike the price: the
    // provider's arithmetic, not what this section shows.
    await startPackCheckout(orgC, PACK);
    const cBought = checkouts.at(-1);
    if (!cBought) throw new Error('smoke: no checkout was made');
    const cPaid = payment(cBought);
    payments.set(cPaid.ref, cPaid);
    await deliver(cPaid.ref, orgC);
    s = await state(orgC);
    check(
      s.consents.length === 1 &&
        s.consents[0].priceBookVersionId === inclusiveId &&
        s.consents[0].priceMinor === PRICE_MINOR &&
        (await topUpView(orgC)).state === 'on',
      'agreed to £10.00 including tax, card saved (state on)'
    );
    // The list now sells the same pack at £10.00 plus tax.
    await pin(orgC, versionId);
    const chargesBefore = charges.length;
    await debit(orgC, 8_000_000n);
    const taxed = await Promise.all([balanceTopUpsFor(orgC), balanceTopUpsFor(orgC)]);
    s = await state(orgC);
    const taxView = await topUpView(orgC);
    check(
      taxed[0].charged + taxed[1].charged === 0 &&
        charges.length === chargesBefore &&
        s.topUps.length === 0 &&
        s.account?.topUpPriceRoseAt !== null &&
        taxView.state === 'price_rose' &&
        taxView.priceRise?.cause === 'tax' &&
        taxView.priceRise.currentMinor === PRICE_MINOR,
      `£10.00 including tax became £10.00 plus tax: nothing charged, paused once (state price_rose, cause ${taxView.priceRise?.cause ?? '-'})`
    );
    await optIn(orgC, owner.id, 10_000n);
    s = await state(orgC);
    check(
      s.account?.topUpPriceRoseAt === null && s.consents.at(-1)?.priceBookVersionId === versionId,
      'agreeing to the terms at £10.00 plus tax lifts the pause'
    );

    console.log('\nA pack withdrawn from the price list (t-1241)');
    await pin(orgC, withdrawnId);
    const gone = [
      await balanceTopUpsFor(orgC),
      await balanceTopUpsFor(orgC),
      await balanceTopUpsFor(orgC),
    ];
    s = await state(orgC);
    const goneView = await topUpView(orgC);
    const pausedAt = s.account?.topUpPriceRoseAt ?? null;
    check(
      gone.every((r) => r.charged === 0) &&
        charges.length === chargesBefore &&
        s.topUps.length === 0 &&
        pausedAt !== null &&
        goneView.state === 'price_rose' &&
        goneView.priceRise?.cause === 'withdrawn',
      `three ticks: nothing charged, no payment written, paused (state price_rose, cause ${goneView.priceRise?.cause ?? '-'})`
    );
    await balanceTopUpsFor(orgC);
    s = await state(orgC);
    check(
      s.account?.topUpPriceRoseAt?.getTime() === pausedAt?.getTime(),
      'paused once: a later tick leaves the pause as it was'
    );
    const other = await optIn(orgC, owner.id, 10_000n, `${PACK}_other`);
    s = await state(orgC);
    check(
      !other.set.cardNeeded &&
        s.account?.topUpPriceRoseAt === null &&
        s.account.topUpPackKey === `${PACK}_other` &&
        (await topUpView(orgC)).state === 'on',
      'choosing another pack and agreeing to its terms resumes top-up (state on)'
    );
    check(s.sum === s.balance, `balance equals the sum of entries (${fmt(s.sum)})`);

    // ─── t-1245: the billing currency changed after the consent ──────────────
    console.log('\nThe billing currency changed after the consent (t-1245)');
    const charging = {
      unit: { key: 'credits', singular: 'credit', plural: 'credits' },
      currencies: ['gbp', 'usd'],
      rule: 'cost_plus_markup',
      topUpMaximumIncludesTax: true,
    } as const;
    setAiCharging({ ...charging, topUpPriceRise: 'pause' });
    const bothId = await fixtureVersion(`${FIXTURE_NOTE}: GBP and USD (t-1245)`, [
      {
        ...smokePack(false),
        prices: {
          ...smokePack(false).prices,
          usd: { micros: PACK_MICROS, priceMinor: 1_300n, taxInclusive: false, taxAt: 'purchase' },
        },
      },
    ]);
    const orgD = await makeOrg('d', bothId, owner.id);
    orgIds.push(orgD);
    await optIn(orgD, owner.id, 10_000n);
    await startPackCheckout(orgD, PACK);
    const dBought = checkouts.at(-1);
    if (!dBought) throw new Error('smoke: no checkout was made');
    const dPaid = payment(dBought);
    payments.set(dPaid.ref, dPaid);
    await deliver(dPaid.ref, orgD);
    s = await state(orgD);
    check(
      s.account?.currency === 'gbp' &&
        s.consents.at(-1)?.currency === 'gbp' &&
        (await topUpView(orgD)).state === 'on',
      'agreed to a £100.00 monthly maximum in GBP, card saved'
    );
    // A GBP top-up paid this month (t-1246): £10.00 + £2.00 tax.
    await debit(orgD, 8_000_000n);
    await balanceTopUpsFor(orgD);
    s = await state(orgD);
    const gbpTopUp = s.topUps[0];
    if (gbpTopUp?.paymentRef) await deliver(gbpTopUp.paymentRef, orgD);
    s = await state(orgD);
    const dTopUps = s.topUps.length;
    check(
      dTopUps === 1 &&
        s.topUps[0].currency === 'gbp' &&
        s.topUps[0].status === 'PAID' &&
        (await topUpView(orgD)).month.chargedMinor === 1_200n,
      `a GBP top-up paid this month: £12.00 counted (${s.topUps[0]?.status ?? '-'})`
    );
    // Staff move the org to USD since.
    await runAsOrg(orgD, () =>
      prisma.orgBillingAccount.update({ where: { orgId: orgD }, data: { currency: 'usd' } })
    );
    // t-1246, gap 1: the page shows the pause before any tick has written it.
    for (const rule of ['pause', 'charge'] as const) {
      setAiCharging({ ...charging, topUpPriceRise: rule });
      const early = await topUpView(orgD);
      const untouched = await state(orgD);
      check(
        early.state === 'price_rose' &&
          early.priceRise?.cause === 'currency' &&
          early.priceRise.pausedAt === null &&
          early.priceRise.currency === 'gbp' &&
          early.currency === 'usd' &&
          untouched.account?.topUpPriceRoseAt === null,
        `t-1246: under ${rule}, before any tick, the currency pause shows with no date and the read wrote nothing (state ${early.state}, cause ${early.priceRise?.cause ?? '-'})`
      );
    }
    await debit(orgD, 8_000_000n);
    const dBefore = charges.length;
    for (const rule of ['pause', 'charge'] as const) {
      setAiCharging({ ...charging, topUpPriceRise: rule });
      const ticks = [
        await balanceTopUpsFor(orgD),
        await balanceTopUpsFor(orgD),
        await balanceTopUpsFor(orgD),
      ];
      s = await state(orgD);
      const movedView = await topUpView(orgD);
      const firstPause = s.account?.topUpPriceRoseAt ?? null;
      await balanceTopUpsFor(orgD);
      const again = await state(orgD);
      check(
        ticks.every((r) => r.charged === 0) &&
          charges.length === dBefore &&
          s.topUps.length === dTopUps &&
          firstPause !== null &&
          again.account?.topUpPriceRoseAt?.getTime() === firstPause.getTime() &&
          movedView.state === 'price_rose' &&
          movedView.priceRise?.cause === 'currency' &&
          movedView.priceRise.currency === 'gbp' &&
          movedView.currency === 'usd',
        `under ${rule}: nothing charged, no payment written, paused once (state ${movedView.state}, cause ${movedView.priceRise?.cause ?? '-'})`
      );
      // The next rule starts from no pause, to show it pauses too.
      await runAsOrg(orgD, () =>
        prisma.orgBillingAccount.update({
          where: { orgId: orgD },
          data: { topUpPriceRoseAt: null, topUpDueAt: new Date() },
        })
      );
    }
    // Paused again under charge, then new terms agreed in USD.
    await balanceTopUpsFor(orgD);
    // A $20.00 maximum: $13.00 + $2.60 estimated tax fits only if the £12.00
    // GBP top-up is not counted as $12.00 (t-1246).
    const usd = await optIn(orgD, owner.id, 2_000n);
    s = await state(orgD);
    const usdView = await topUpView(orgD);
    check(
      usd.terms.currency === 'usd' &&
        s.consents.at(-1)?.currency === 'usd' &&
        s.account?.topUpPriceRoseAt === null,
      'agreeing to new terms in USD lifts the pause'
    );
    check(
      usdView.month.chargedMinor === 0n && usdView.state === 'on',
      `t-1246: the month's count starts again in USD (${usdView.month.chargedMinor} counted of 2000), the GBP top-up not counted`
    );
    const usdTick = await balanceTopUpsFor(orgD);
    s = await state(orgD);
    const usdTopUps = s.topUps.filter((row) => row.currency === 'usd');
    check(
      usdTick.atMaximum === 0 &&
        charges.length === dBefore + 1 &&
        charges.at(-1)?.currency === 'usd' &&
        s.topUps.length === dTopUps + 1 &&
        usdTopUps.length === 1 &&
        usdTopUps[0].expectedMinor === 1_300n,
      't-1246: the next tick charges the pack once, in USD at $13.00, under the $20.00 maximum'
    );
    setAiCharging({ ...charging, currencies: ['gbp'] });
  } finally {
    await cleanUp(orgIds, owner.id);
  }

  const mock = process.env.STRIPE_MOCK_URL;
  if (mock) await stripeMockSection(mock);
  else console.log('\n– STRIPE_MOCK_URL not set; the Stripe adapter section was skipped');

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ smoke:top-up passed');
}

// ─── The real Stripe adapter against stripe-mock ────────────────────────────

async function stripeMockSection(url: string): Promise<void> {
  console.log(`\nThe Stripe adapter's chargeForPack against stripe-mock (${url})`);
  const { createStripeProvider } = await import('@/lib/billing/providers/stripe');
  const target = new URL(url);
  const stripe = createStripeProvider({
    secretKey: 'sk_test_123',
    webhookSecret: 'whsec_smoke',
    api: {
      host: target.hostname,
      port: Number(target.port || 12111),
      protocol: target.protocol === 'https:' ? 'https' : 'http',
    },
  });
  try {
    const answer = await stripe.chargeForPack?.({
      orgId: 'org_smoke',
      customerRef: 'cus_smoke',
      subscriptionRef: null,
      purchaseId: `purchase_${stamp}`,
      priceLookupKey: 'smoke_top_up_fixture_10',
      currency: 'gbp',
      tax: { calculate: true, collectTaxId: true, collectBillingAddress: true },
    });
    check(
      answer !== undefined,
      `chargeForPack: every request stripe-mock accepts (answered ${answer?.status ?? '-'})`
    );
  } catch (error) {
    check(false, `chargeForPack: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Remove the orgs (detaching their records), the owner, then the detached rows this run made. */
async function cleanUp(orgIds: string[], ownerId: string): Promise<void> {
  await runAsSystem('smoke:top-up clean-up', async () => {
    await prisma.org.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
    const mine = { orgId: null, createdAt: { gte: startedAt } };
    await prisma.billingLedgerEntry.deleteMany({
      where: { ...mine, reversesEntryId: { not: null } },
    });
    await prisma.billingLedgerEntry.deleteMany({ where: mine });
    await prisma.billingLot.deleteMany({ where: mine });
    await prisma.billingPayment.deleteMany({ where: mine });
    await prisma.topUpConsent.deleteMany({ where: { orgId: null, agreedAt: { gte: startedAt } } });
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
