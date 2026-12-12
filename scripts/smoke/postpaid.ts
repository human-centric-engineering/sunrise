/**
 * Smoke: AI use billed after the period, against the real dev database
 * (§144 t-1221).
 *
 *   npm run smoke:postpaid
 *
 * Runs at `TENANCY_MODE=multi BILLING_PROVIDER=smoke` (the npm script sets
 * both). What the unit tests cannot show, because they mock Prisma:
 *
 *   • **A postpaid org's paid calls through `logCost` are recorded, not
 *     debited**: one USAGE entry each, no lot, no balance moved. A local call
 *     and a call on the org's own key are not charged.
 *   • **The subscription's currency reaches the org's account.**
 *   • **A closed period waits for its charges**: §139's job leaves the
 *     `ai_charge_minor` report uncounted while a call in it has no charge (its
 *     inline charge was missed), and counts it once the sweep has charged it.
 *   • **One report, whose quantity is the hand-computed figure**: each call's
 *     charge by the spec's formula, summed in micros with an entry charged
 *     after the period before was counted, rounded half up to pence once.
 *   • **Replay-safe**: running the job again sends nothing more.
 *   • **The exports read the same rows**: the AI charges export's report row
 *     and the entries behind it sum to what was reported, the late charge
 *     marked; the ledger export lists the entries, a page of two at a time.
 *
 * The period is real and short: it ends three seconds after the calls. The
 * job and the sweep are then run with their clock moved past the settle
 * time and the watermark's hour of trail, rather than waiting for them.
 *
 * It sets the app's way to charge (`setAiCharging`), its plan and its
 * provider itself, since `lib/app/*` ships empty. The price book version it
 * pins its org to is published, so it cannot be deleted: it is made once,
 * noted `smoke:postpaid fixture`, and reused. Everything else it makes it
 * removes. Skips clean when no database is reachable.
 */
import '@/prisma/load-env';

import { setAiCharging } from '@/lib/billing/ai-charging';
import {
  aiChargesExportPages,
  type AiChargesExportRow,
} from '@/lib/billing/balance/ai-charges-export';
import { aiChargeSweep } from '@/lib/billing/balance/charge';
import { ledgerExportPages, type LedgerExportRow } from '@/lib/billing/balance/ledger-export';
import { countAiCharges, syncSubscriptionCurrency } from '@/lib/billing/balance/postpaid';
import { aiCharging, registerPlan } from '@/lib/billing/plans';
import { registerBillingProvider, type BillingProvider } from '@/lib/billing/provider';
import { runUsageReports } from '@/lib/billing/usage-report';
import { prisma } from '@/lib/db/client';
import { logCost } from '@/lib/orchestration/llm/cost-tracker';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import {
  emptyPriceBookContent,
  serializePriceBookContent,
  type PriceBookContent,
} from '@/lib/validations/price-book';

const stamp = Date.now().toString(36);
const PROVIDER = 'smoke';
const FIXTURE_NOTE = 'smoke:postpaid fixture';
const MINUTE = 60 * 1000;
/** One US dollar of charge is 79 pence: 790,000 micros of a pound. */
const MICROS_PER_USD_GBP = 790_000n;
const MARKUP_BPS = 2_000;
/** A charge the sweep wrote after the period before was counted, in micros. */
const LATE_MICROS = 1_234_567n;

let failures = 0;
function check(cond: boolean, msg: string): void {
  if (cond) {
    console.log(`  ✓ ${msg}`);
    return;
  }
  failures += 1;
  console.log(`  ✗ ${msg}`);
}

async function dbReachable(): Promise<boolean> {
  try {
    await runAsSystem('smoke: reachability', () => prisma.$queryRaw`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}

type Report = Parameters<BillingProvider['reportUsage']>[0];
const reports: Report[] = [];

const smokeProvider: BillingProvider = {
  key: PROVIDER,
  createCheckout: () => Promise.reject(new Error('not used')),
  openPortal: () => Promise.reject(new Error('not used')),
  expireOpenCheckouts: () => Promise.resolve(),
  parseWebhook: () => Promise.reject(new Error('not used')),
  fetchSubscription: () => Promise.resolve(null),
  listLiveSubscriptions: () => Promise.resolve([]),
  findCustomerRefs: () => Promise.resolve([]),
  reportUsage: (input) => {
    reports.push(input);
    return Promise.resolve();
  },
  cancelSubscription: () => Promise.resolve(),
};

/** The published version this smoke prices by: found by its note, or made once. */
async function fixtureVersion(): Promise<string> {
  return runAsSystem('smoke:postpaid price book fixture', async () => {
    const found = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED', note: FIXTURE_NOTE },
      select: { id: true },
    });
    if (found) return found.id;
    const content: PriceBookContent = {
      ...emptyPriceBookContent(),
      microsPerUsd: { gbp: MICROS_PER_USD_GBP },
      tiers: [{ key: 'standard', label: 'Standard', markupBps: MARKUP_BPS }],
      defaultTier: 'standard',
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

/** Cost plus markup, by the spec's formula, rounded half up to a micro: one call's charge. */
function expectedCharge(totalCostUsd: number): bigint {
  const costMicroUsd = BigInt(Math.round(totalCostUsd * 1_000_000));
  const numerator = costMicroUsd * BigInt(10_000 + MARKUP_BPS) * MICROS_PER_USD_GBP;
  const denominator = 10_000n * 1_000_000n;
  return (2n * numerator + denominator) / (2n * denominator);
}

/** Micros of a pound as pence, rounded half up once. */
function toPence(micros: bigint): bigint {
  return (micros * 100n * 2n + 1_000_000n) / 2_000_000n;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  if (!isMultiTenant()) {
    console.error('✗ smoke:postpaid needs TENANCY_MODE=multi, as the other billing smokes');
    process.exit(1);
  }
  if (process.env.BILLING_PROVIDER !== PROVIDER) {
    console.error(`✗ smoke:postpaid needs BILLING_PROVIDER=${PROVIDER}`);
    process.exit(1);
  }
  if (!(await dbReachable())) {
    console.log('– no database reachable; skipped');
    return;
  }

  // The app's choices, made here because lib/app/billing.ts ships with none.
  // Read first so the (empty) init runs and keeps what is set after it. The
  // way is chosen before the plan: a plan billing ai_charge_minor registers
  // only under postpaid.
  aiCharging();
  setAiCharging({ way: 'postpaid', currencies: ['gbp'], rule: 'cost_plus_markup' });
  registerBillingProvider({ key: PROVIDER, create: () => smokeProvider });
  registerPlan({
    key: `smoke_postpaid_${stamp}`,
    label: 'Smoke postpaid',
    switches: {},
    priceLookupKey: `smoke_postpaid_${stamp}`,
    meteredItems: {
      ai_charge_minor: { overage: 'soft_cap', allowance: 0, providerMeter: 'smoke_ai_charges' },
    },
  });

  const versionId = await fixtureVersion();
  const costRowIds: string[] = [];
  const entryIds: string[] = [];
  let orgId: string | null = null;
  try {
    const org = await prisma.org.create({
      data: { slug: `smoke-postpaid-${stamp}`, name: 'Smoke postpaid' },
      select: { id: true },
    });
    const id = org.id;
    orgId = id;
    const start = new Date(Date.now() - MINUTE);
    const end = new Date(Date.now() + 3_000);
    const before = { from: new Date(start.getTime() - 60 * MINUTE), to: start };
    await runAsOrg(id, async () => {
      await prisma.orgPricingTerm.create({
        data: {
          orgId: id,
          kind: 'VERSION_PIN',
          versionId,
          effectiveFrom: new Date(Date.now() - 24 * 60 * MINUTE),
          reason: 'smoke:postpaid',
        },
      });
      await prisma.orgBillingSubscription.create({
        data: {
          orgId: id,
          provider: PROVIDER,
          customerRef: `cus_postpaid_${stamp}`,
          subscriptionRef: `sub_postpaid_${stamp}`,
          status: 'ACTIVE',
          providerStatus: 'active',
          providerLive: true,
          planKey: `smoke_postpaid_${stamp}`,
          periodStart: start,
          periodEnd: end,
          currency: 'gbp',
        },
      });
    });

    console.log("\nThe subscription's currency reaches the account");
    const synced = await runAsOrg(id, () =>
      prisma.$transaction((tx) => syncSubscriptionCurrency(tx, id, 'gbp'))
    );
    const account = await runAsOrg(id, () =>
      prisma.orgBillingAccount.findUnique({
        where: { orgId: id },
        select: { currency: true, balanceMicros: true },
      })
    );
    check(synced === 'set' && account?.currency === 'gbp', `the account is in gbp (${synced})`);

    console.log('\nPaid calls through logCost are recorded, not debited');
    const calls = [
      { inputTokens: 20_000, outputTokens: 2_000 },
      { inputTokens: 3_333, outputTokens: 777 },
      { inputTokens: 150_000, outputTokens: 9_000 },
    ];
    let charged = 0n;
    for (const call of calls) {
      const row = await runAsOrg(id, () =>
        logCost({
          model: 'claude-haiku-4-5',
          provider: 'anthropic',
          operation: 'chat',
          inputTokens: call.inputTokens,
          outputTokens: call.outputTokens,
        })
      );
      if (!row) throw new Error('logCost wrote no cost row');
      costRowIds.push(row.id);
      const want = expectedCharge(row.totalCostUsd);
      charged += want;
      const entries = await runAsOrg(id, () =>
        prisma.billingLedgerEntry.findMany({
          where: { costLogId: row.id },
          select: { kind: true, amountMicros: true, lotId: true, balanceAfterMicros: true },
        })
      );
      check(
        entries.length === 1 &&
          entries[0].kind === 'USAGE' &&
          entries[0].amountMicros === -want &&
          entries[0].lotId === null &&
          entries[0].balanceAfterMicros === 0n,
        `$${row.totalCostUsd.toFixed(6)} → one USAGE entry of -${want} micros, no lot, balance 0`
      );
    }
    const unpaid = [
      await runAsOrg(id, () =>
        logCost({
          model: 'claude-haiku-4-5',
          provider: 'anthropic',
          operation: 'chat',
          inputTokens: 50_000,
          outputTokens: 5_000,
          ownKey: true,
        })
      ),
      await runAsOrg(id, () =>
        logCost({
          model: 'llama3',
          provider: 'ollama',
          operation: 'chat',
          inputTokens: 50_000,
          outputTokens: 5_000,
          isLocal: true,
        })
      ),
    ];
    for (const row of unpaid) if (row) costRowIds.push(row.id);
    const unpaidEntries = await runAsOrg(id, () =>
      prisma.billingLedgerEntry.count({
        where: { costLogId: { in: unpaid.flatMap((row) => (row ? [row.id] : [])) } },
      })
    );
    check(
      unpaid.every((row) => row !== null) && unpaidEntries === 0,
      'own-key and local calls are not charged'
    );
    const balance = await runAsOrg(id, () =>
      prisma.orgBillingAccount.findUnique({ where: { orgId: id }, select: { balanceMicros: true } })
    );
    check(balance?.balanceMicros === 0n, 'no balance moved');

    // The period before was counted a moment ago, and the sweep then charged
    // a call from it: that charge is billed in this period.
    console.log('\nA charge written after the period before was counted');
    await runAsOrg(id, async () => {
      await prisma.billingUsageReport.create({
        data: {
          orgId: id,
          provider: PROVIDER,
          customerRef: `cus_postpaid_${stamp}`,
          subscriptionRef: `sub_postpaid_${stamp}`,
          planKey: `smoke_postpaid_${stamp}`,
          meterKey: 'ai_charge_minor',
          providerMeter: 'smoke_ai_charges',
          allowance: 0,
          periodStart: before.from,
          periodEnd: before.to,
          status: 'SENT',
          used: 0,
          quantity: 0,
          countedAt: new Date(start.getTime() + 5_000),
          sentAt: new Date(start.getTime() + 5_000),
        },
      });
      const late = await prisma.billingLedgerEntry.create({
        data: {
          orgId: id,
          kind: 'USAGE',
          amountMicros: -LATE_MICROS,
          balanceAfterMicros: 0n,
          movementId: `smoke-postpaid-late-${stamp}`,
          part: 0,
          occurredAt: new Date(before.to.getTime() - 10 * MINUTE),
          createdAt: new Date(start.getTime() + 10_000),
          operation: 'chat',
        },
        select: { id: true },
      });
      entryIds.push(late.id);
    });
    const beforeCount = await countAiCharges(id, before);
    check(beforeCount === 0, `the period before does not count it again (${beforeCount})`);

    // A call whose inline charge never happened (the process died between the
    // cost row and its charge): written straight to the table, so only the
    // sweep can charge it.
    const missedUsd = 0.012345;
    const missed = await runAsOrg(id, () =>
      prisma.aiCostLog.create({
        data: {
          orgId: id,
          model: 'claude-haiku-4-5',
          provider: 'anthropic',
          operation: 'chat',
          inputTokens: 1_000,
          outputTokens: 100,
          inputCostUsd: missedUsd,
          outputCostUsd: 0,
          totalCostUsd: missedUsd,
          // Made while the org was charged, as logCost would mark it (t-1235).
          chargeable: true,
        },
        select: { id: true },
      })
    );
    costRowIds.push(missed.id);
    charged += expectedCharge(missedUsd);

    console.log('\nThe period closes and waits for its charges');
    await sleep(Math.max(0, end.getTime() - Date.now()) + 1_000);
    const clock = new Date(end.getTime() + 6 * MINUTE);
    const report = () =>
      runAsOrg(id, () =>
        prisma.billingUsageReport.findUnique({
          where: {
            orgId_meterKey_periodStart: {
              orgId: id,
              meterKey: 'ai_charge_minor',
              periodStart: start,
            },
          },
        })
      );
    await runAsSystem('smoke: usageReports', () => runUsageReports(clock));
    const waiting = await report();
    check(
      waiting?.status === 'PENDING' && reports.length === 0,
      `closed, and not counted while a call in it waits for its charge (${waiting?.status})`
    );

    await runAsOrg(id, () => aiChargeSweep(new Date(end.getTime() + 65 * MINUTE)));
    const watermark = await runAsOrg(id, () =>
      prisma.orgBillingAccount.findUnique({
        where: { orgId: id },
        select: { chargedThrough: true },
      })
    );
    check(
      (watermark?.chargedThrough.getTime() ?? 0) >= end.getTime(),
      "the sweep's watermark is past the period's end"
    );
    const swept = await runAsOrg(id, () =>
      prisma.billingLedgerEntry.findFirst({
        where: { costLogId: missed.id, part: 0 },
        select: { amountMicros: true },
      })
    );
    check(
      swept?.amountMicros === -expectedCharge(missedUsd),
      `the sweep charged the missed call (${swept?.amountMicros} micros)`
    );

    console.log('\nOne report, of the hand-computed figure');
    const expected = toPence(charged + LATE_MICROS);
    console.log(
      `    hand-computed: (${charged} + ${LATE_MICROS}) micros = ${charged + LATE_MICROS} micros → ${expected} pence`
    );
    await runAsSystem('smoke: usageReports', () => runUsageReports(clock));
    const sent = await report();
    check(sent?.status === 'SENT', `the report is sent (${sent?.status})`);
    check(
      BigInt(sent?.used ?? -1) === expected && BigInt(sent?.quantity ?? -1) === expected,
      `it counted ${sent?.used} and reported ${sent?.quantity} pence; hand-computed ${expected}`
    );
    check(
      reports.length === 1 &&
        BigInt(reports[0].quantity) === expected &&
        reports[0].providerMeter === 'smoke_ai_charges' &&
        reports[0].final,
      `the provider was sent one final report of ${reports[0]?.quantity} on smoke_ai_charges`
    );

    console.log('\nReplay-safe');
    await runAsSystem('smoke: usageReports', () => runUsageReports(clock));
    await runAsSystem('smoke: usageReports', () =>
      runUsageReports(new Date(clock.getTime() + 60 * MINUTE))
    );
    const rows = await runAsOrg(id, () =>
      prisma.billingUsageReport.count({ where: { orgId: id, meterKey: 'ai_charge_minor' } })
    );
    check(reports.length === 1, `nothing more is sent (${reports.length} send)`);
    check(rows === 2, `one report per period (${rows} rows: this period and the one before)`);

    // The two CSV exports read the same rows through their own SQL (t-1221, t-1222).
    console.log('\nThe exports, against the same rows');
    const charging = aiCharging();
    if (!charging) throw new Error('no way to charge');
    const range = { from: before.from, to: new Date(end.getTime() + 60 * MINUTE), orgId: id };
    const exported: AiChargesExportRow[] = [];
    // Entry pages of 2, so the keyset on (occurredAt, id) is walked.
    for await (const page of aiChargesExportPages(range, 2)) exported.push(...page);
    const thisReport = exported.find(
      (r) => r.rowType === 'report' && r.periodStart.getTime() === start.getTime()
    );
    const behind = exported.filter(
      (r) => r.rowType === 'entry' && r.reportId === thisReport?.reportId
    );
    check(
      thisReport?.chargesMicros === charged + LATE_MICROS &&
        BigInt(thisReport.usedMinor ?? -1) === expected,
      `the AI charges export's report row: ${thisReport?.chargesMicros} micros, used ${thisReport?.usedMinor}`
    );
    check(
      behind.length === calls.length + 2 &&
        behind.reduce((sum, r) => sum - (r.amountMicros ?? 0n), 0n) === charged + LATE_MICROS,
      `${behind.length} entries behind it, summing to the report's micros`
    );
    check(
      behind.filter((r) => r.countedLate).length === 1,
      'the charge written after the period before was counted is marked counted_late'
    );
    const ledger: LedgerExportRow[] = [];
    for await (const page of ledgerExportPages(range, charging, 2)) ledger.push(...page);
    check(
      ledger.length === calls.length + 2 &&
        ledger.every((r) => r.kind === 'USAGE' && r.lotId === null && r.unit === 'gbp'),
      `the ledger export lists the ${ledger.length} USAGE entries, in gbp, with no lot`
    );
  } finally {
    await cleanUp(orgId, costRowIds, entryIds);
  }

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ smoke:postpaid passed');
}

/** Remove what the smoke made: the org (detaching its entries), then its entries and cost rows. */
async function cleanUp(orgId: string | null, costRowIds: string[], entryIds: string[]) {
  if (orgId === null) return;
  await runAsSystem('smoke:postpaid clean-up', async () => {
    await prisma.org.deleteMany({ where: { id: orgId } });
    // The org is gone, so its entries have no org: the trigger lets them go.
    await prisma.billingLedgerEntry.deleteMany({
      where: { orgId: null, OR: [{ costLogId: { in: costRowIds } }, { id: { in: entryIds } }] },
    });
    await prisma.aiCostLog.deleteMany({ where: { id: { in: costRowIds } } });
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
