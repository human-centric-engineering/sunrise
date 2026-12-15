/**
 * Smoke: an org's prepaid balance against the real dev database (§144 t-1216).
 *
 *   npm run smoke:credits
 *
 * Runs at TENANCY_MODE=multi, as the other billing smokes do. What the unit
 * tests cannot show, because they mock Prisma:
 *
 *   • **A paid call through `logCost` is debited once**, under the price book
 *     version the org is pinned to: one USAGE entry, part 0, pointing at its
 *     cost row, with the rule, tier and version; charging it again finds
 *     part 0 and writes nothing.
 *   • **The sweep catches a missed debit**: a cost row written without the
 *     inline charge is charged by `aiChargeSweep`, once, and a second sweep
 *     adds nothing.
 *   • **The three invariants hold under concurrency**: rounds of two general
 *     debits racing a grant, then the balance equals the ledger's sum and the
 *     lots' remainder.
 *   • **A failed charge is kept and retried past the day** (t-1233): a
 *     temporary trigger refuses the row's ledger insert, so the inline
 *     charge really fails and records it; the row and its record are aged two
 *     days, past the sweep's look-back, and the sweep still tries it; the
 *     trigger is dropped (the cause fixed) and two racing sweeps charge it
 *     once, at the hand-computed 4.2 credits (the 40% in force when the call
 *     was made, not today's 30%), and remove the record. A
 *     second failed row is written off by staff first: a zero entry marked
 *     `written_off`, never retried.
 *   • **Use made while exempt is never charged** (t-1235): calls made while
 *     the org is exempt, through `logCost` and written straight to the table
 *     as if the inline charge had died, up to the minute before the exemption
 *     ends and with the watermark two days behind, are charged by nothing
 *     when it ends; the first call after it is charged once.
 *   • **Use made while billing setup was broken** (t-1240): rows written
 *     not known, three days old, are never charged by the sweep; the settle
 *     job decides an exempt org's not chargeable with no entry, and a charged
 *     org's chargeable, charged once by two racing runs at the hand-computed
 *     5.6 credits (the 40% in force when the call was made), through the real partial index and account row; a row
 *     from before the install's first billing account is decided not
 *     chargeable.
 *   • **Staff try a waiting charge of an exempt org** (t-1237): the sweep
 *     leaves it while the org is exempt; staff's retry charges it once, at
 *     the hand-computed 3.9 credits, and removes its record; a second retry
 *     is refused, and the sweep afterwards charges nothing more.
 *   • **A shortfall, and its settlement** by the next lot.
 *   • **New work is refused below the reserve** with the `balance` code, and
 *     admitted work is not.
 *   • **An entry cannot be updated or deleted**, through Prisma or raw SQL,
 *     nor detached and then deleted while its org exists (t-1244).
 *   • **A lot lapses** on the hourly job.
 *   • **Erasing the org keeps its lots and ledger**, detached, and the audit
 *     row records the balance; the retention prune then deletes the entries
 *     once the period has passed (t-1244; on a database with no older
 *     detached records, so it deletes nobody else's early).
 *
 * It turns AI charging on itself (`setAiCharging`), since
 * `lib/app/*` ships with none. Its org's terms start a week back: pinned to
 * the fixture, so no other price list on the database prices its rows, and
 * marked up 40% until a day ago and 30% since, so a row aged past that day is
 * charged at the price of its call's date, never today's (t-1250). The
 * price book version it pins its org to is published, so it cannot be
 * deleted: it is made once, noted
 * `smoke:credits fixture`, and reused on every later run. Everything else it
 * makes it removes: the org is erased, which detaches its records, and the
 * detached rows are then deleted, which the ledger's trigger allows for a
 * row with no org. Skips clean when no database is reachable.
 */
import '@/prisma/load-env';

import { setAiCharging } from '@/lib/billing/ai-charging';
import {
  aiChargeSweep,
  chargeCostRow,
  chargeCostRowQuietly,
  chargeableAtCall,
  failingChargeSweeps,
  recordChargeFailure,
} from '@/lib/billing/balance/charge';
import { debitBalance, refundDebit } from '@/lib/billing/balance/debit';
import { balanceExpiry, pruneDetachedFinancialRecords } from '@/lib/billing/balance/expiry';
import { forgetBalances, withAdmittedWork } from '@/lib/billing/balance/gate';
import {
  grantBalance,
  retryWaitingCharges,
  writeOffWaitingCharges,
} from '@/lib/billing/balance/staff';
import { settleUnknownCharges } from '@/lib/billing/balance/settle-unknown';
import { mayStartWork } from '@/lib/billing/balance/start';
import { aiCharging, financialRecordRetentionYears } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { logCost } from '@/lib/orchestration/llm/cost-tracker';
import { spendCapRefusal } from '@/lib/orchestration/llm/spend-caps';
import { eraseOrg } from '@/lib/privacy/erase-org';
import { isMultiTenant, runAsOrg, runAsSystem } from '@/lib/tenancy/context';
import {
  emptyPriceBookContent,
  serializePriceBookContent,
  type PriceBookContent,
} from '@/lib/validations/price-book';

const stamp = Date.now().toString(36);
/** The temporary trigger that makes a chosen row's charge fail (t-1233). */
const FAIL_FN = `smoke_credits_fail_${stamp}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const startedAt = new Date();
const FIXTURE_NOTE = 'smoke:credits fixture';
const CREDIT = 1_000_000n;
/** One US dollar of charge is 100 credits: a credit is one US cent. */
const MICROS_PER_USD = 100n * CREDIT;
const MARKUP_BPS = 3_000;
/**
 * The org's markup before its price changed (t-1250): an override in force
 * from {@link TERMS_FROM_MS} back until {@link PRICE_CHANGED_MS} back, when
 * it ends and the fixture's 30% applies. A row from before the change is
 * charged at this, so a charge priced by today's terms cannot pass.
 */
const THEN_MARKUP_BPS = 4_000;
/**
 * How far back the org's terms start: before every row the smoke prices, so
 * its own pin, not another price list on the database, prices them all
 * (t-1250). The pin names the fixture by id, so it holds however recently
 * the fixture was made.
 */
const TERMS_FROM_MS = 7 * DAY_MS;
/** When the org's price changed to today's: after the aged rows, before the rest. */
const PRICE_CHANGED_MS = DAY_MS;
const RESERVE = 5n * CREDIT;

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

/** The published version this smoke prices by: found by its note, or made once. */
async function fixtureVersion(): Promise<string> {
  return runAsSystem('smoke:credits price book fixture', async () => {
    const found = await prisma.priceBookVersion.findFirst({
      where: { status: 'PUBLISHED', note: FIXTURE_NOTE },
      select: { id: true },
    });
    if (found) return found.id;
    const content: PriceBookContent = {
      ...emptyPriceBookContent(),
      microsPerUsd: { unit: MICROS_PER_USD },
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

/** What cost plus markup charges a row of `totalCostUsd`, by the spec's formula. */
function expectedCharge(totalCostUsd: number, markupBps: number = MARKUP_BPS): bigint {
  const costMicroUsd = BigInt(Math.round(totalCostUsd * 1_000_000));
  const numerator = costMicroUsd * BigInt(10_000 + markupBps) * MICROS_PER_USD;
  const denominator = 10_000n * 1_000_000n;
  return (2n * numerator + denominator) / (2n * denominator);
}

interface LedgerState {
  balance: bigint;
  entrySum: bigint;
  lotRemainder: bigint;
  lotsNonZero: number;
}

async function ledgerState(orgId: string): Promise<LedgerState> {
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUniqueOrThrow({
      where: { orgId },
      select: { balanceMicros: true },
    });
    const entries = await prisma.billingLedgerEntry.aggregate({
      where: { orgId },
      _sum: { amountMicros: true },
    });
    const lots = await prisma.billingLot.aggregate({
      where: { orgId },
      _sum: { remainingMicros: true },
    });
    const nonZero = await prisma.billingLot.count({
      where: { orgId, remainingMicros: { not: 0n } },
    });
    return {
      balance: account.balanceMicros,
      entrySum: entries._sum.amountMicros ?? 0n,
      lotRemainder: lots._sum.remainingMicros ?? 0n,
      lotsNonZero: nonZero,
    };
  });
}

function checkInvariants(state: LedgerState, label: string): void {
  check(
    state.balance === state.entrySum,
    `${label}: the balance (${state.balance}) is the ledger's sum (${state.entrySum})`
  );
  if (state.balance >= 0n) {
    check(
      state.balance === state.lotRemainder,
      `${label}: the balance is the lots' remainder (${state.lotRemainder})`
    );
  } else {
    check(state.lotsNonZero === 0, `${label}: below zero, no lot has anything left`);
  }
}

async function entriesFor(orgId: string, costLogId: string) {
  return runAsOrg(orgId, () =>
    prisma.billingLedgerEntry.findMany({ where: { orgId, costLogId }, orderBy: { part: 'asc' } })
  );
}

/** The orgs the app exempts from charging, for the exemption case (t-1235). */
const exempted = new Set<string>();

/**
 * A cost row written straight to the table, as if the inline charge had died.
 * `chargeable` is what logCost would have marked it (t-1235): by default a
 * call made while the org was charged.
 */
async function strayCostRow(
  orgId: string,
  totalCostUsd: number,
  ageMs: number,
  chargeable: boolean | null = true
) {
  return runAsOrg(orgId, () =>
    prisma.aiCostLog.create({
      data: {
        chargeable,
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        inputTokens: 1000,
        outputTokens: 100,
        inputCostUsd: totalCostUsd / 2,
        outputCostUsd: totalCostUsd / 2,
        totalCostUsd,
        operation: 'chat',
        createdAt: new Date(Date.now() - ageMs),
      },
    })
  );
}

async function main(): Promise<void> {
  if (!isMultiTenant()) {
    console.error('✗ smoke:credits needs TENANCY_MODE=multi, as the other billing smokes');
    process.exit(1);
  }
  if (!(await dbReachable())) {
    console.log('– no database reachable; skipped');
    return;
  }

  // The app's choice, made here because lib/app/billing.ts ships with none.
  // Read first so the (empty) init runs and keeps what is set after it.
  aiCharging();
  setAiCharging({
    way: 'prepaid_unit',
    unit: { key: 'credits', singular: 'credit', plural: 'credits' },
    currencies: ['gbp'],
    rule: 'cost_plus_markup',
    reserveMicros: RESERVE,
    exempt: ({ orgId: exemptId }) => exempted.has(exemptId),
  });

  const versionId = await fixtureVersion();
  const costRowIds: string[] = [];
  let orgId: string | null = null;
  let erased = false;
  try {
    const org = await prisma.org.create({
      data: { slug: `smoke-credits-${stamp}`, name: 'Smoke credits' },
      select: { id: true },
    });
    const id = org.id;
    orgId = id;
    // Pinned to the fixture from before every row priced here, so no other
    // list on the database prices any of them; marked up by 40% until a day
    // ago and by the fixture's 30% since, so an aged row's price is the one
    // in force when its call was made, and differs from today's (t-1250).
    // Written straight to the table: the API refuses a backdated term, and a
    // pin dated before its version (the fixture is made now on a fresh
    // database). Pricing does not read a pinned version's own date, and
    // backdating the fixture instead would add a list to the database's past.
    const termsFrom = new Date(Date.now() - TERMS_FROM_MS);
    await runAsOrg(id, () =>
      prisma.orgPricingTerm.createMany({
        data: [
          {
            orgId: id,
            kind: 'VERSION_PIN',
            versionId,
            effectiveFrom: termsFrom,
            reason: 'smoke:credits',
          },
          {
            orgId: id,
            kind: 'MARKUP_OVERRIDE',
            bps: THEN_MARKUP_BPS,
            effectiveFrom: termsFrom,
            reason: 'smoke:credits: the price before it changed',
          },
          {
            orgId: id,
            kind: 'MARKUP_OVERRIDE',
            bps: null,
            effectiveFrom: new Date(Date.now() - PRICE_CHANGED_MS),
            reason: 'smoke:credits: the price changes to the tier’s',
          },
        ],
      })
    );

    console.log('\nA balance, and a paid call through logCost');
    await grantBalance(id, { amountMicros: 100n * CREDIT, reason: 'smoke opening grant' });
    const row = await runAsOrg(id, () =>
      logCost({
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        inputTokens: 20_000,
        outputTokens: 2_000,
        operation: 'chat',
        activity: 'smoke_chat',
      })
    );
    check(row !== null, 'logCost wrote the cost row');
    if (!row) throw new Error('no cost row');
    costRowIds.push(row.id);
    const want = expectedCharge(row.totalCostUsd);
    const usage = await entriesFor(id, row.id);
    check(usage.length === 1, `one USAGE entry for the row (${usage.length})`);
    check(usage[0]?.part === 0 && usage[0].kind === 'USAGE', 'it is part 0, of kind USAGE');
    check(
      usage[0]?.amountMicros === -want,
      `it is the cost plus 30% in credits: ${usage[0]?.amountMicros} = -${want}`
    );
    check(
      usage[0]?.priceBookVersionId === versionId &&
        usage[0].ruleKey === 'cost_plus_markup' &&
        usage[0].tierKey === 'standard' &&
        usage[0].markupBps === MARKUP_BPS,
      'it records the version, rule, tier and markup that priced it'
    );
    check(usage[0]?.activityKey === 'smoke_chat', 'it carries the activity the caller named');
    check((await chargeCostRow(row)) === 'already_charged', 'charging the row again finds part 0');
    check((await entriesFor(id, row.id)).length === 1, 'and writes nothing');
    checkInvariants(await ledgerState(id), 'after the call');

    console.log('\nThe sweep charges a row the inline debit missed');
    const stray = await strayCostRow(id, 0.02, 2 * 60 * 1000);
    costRowIds.push(stray.id);
    check((await entriesFor(id, stray.id)).length === 0, 'the stray row has no entry');
    const swept = await runAsOrg(id, () => aiChargeSweep());
    check(swept.charged === 1, `the sweep charged one row (${swept.charged})`);
    const strayEntries = await entriesFor(id, stray.id);
    check(
      strayEntries.length === 1 && strayEntries[0].amountMicros === -expectedCharge(0.02),
      'the stray row is charged once, at its price'
    );
    check(
      strayEntries[0]?.occurredAt.getTime() === stray.createdAt.getTime(),
      'dated when the call happened, not when it was charged'
    );
    const again = await runAsOrg(id, () => aiChargeSweep());
    check(again.charged === 0, 'a second sweep charges nothing');
    check((await entriesFor(id, stray.id)).length === 1, 'the row still has one entry');

    console.log('\nUse made while exempt is never charged when the exemption ends (t-1235)');
    exempted.add(id);
    const exemptCall = await runAsOrg(id, () =>
      logCost({
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        inputTokens: 10_000,
        outputTokens: 1_000,
        operation: 'chat',
      })
    );
    if (!exemptCall) throw new Error('no cost row');
    costRowIds.push(exemptCall.id);
    check(!exemptCall.chargeable, 'a call made while exempt is stored as not chargeable');
    check(
      (await entriesFor(id, exemptCall.id)).length === 0,
      'and the inline charge wrote nothing'
    );
    // Rows whose inline charge never ran, marked as logCost marks them while
    // exempt: one from 23 hours ago (inside the day's look-back) and one from
    // the minute before the exemption ends.
    const markedExempt = chargeableAtCall(id);
    check(markedExempt === false, 'chargeableAtCall says no while the org is exempt');
    const earlier = await strayCostRow(id, 0.04, 23 * 60 * 60 * 1000, markedExempt);
    const lastMinute = await strayCostRow(id, 0.04, 2 * 60 * 1000, markedExempt);
    costRowIds.push(earlier.id, lastMinute.id);
    await runAsOrg(id, () =>
      prisma.aiCostLog.updateMany({
        where: { id: exemptCall.id },
        data: { createdAt: new Date(Date.now() - 3 * 60 * 1000) },
      })
    );
    // The watermark stood still while exempt: two days behind.
    await runAsOrg(id, () =>
      prisma.orgBillingAccount.update({
        where: { orgId: id },
        data: { chargedThrough: new Date(Date.now() - 2 * DAY_MS) },
      })
    );
    const whileExempt = await runAsOrg(id, () => aiChargeSweep());
    check(
      whileExempt.charged === 0 && whileExempt.settled === 0,
      'the sweep visits nothing while exempt'
    );
    exempted.delete(id);
    check(chargeableAtCall(id) === true, 'the exemption ends: a call now can be charged');
    const afterExempt = await runAsOrg(id, () =>
      logCost({
        model: 'claude-haiku-4-5',
        provider: 'anthropic',
        inputTokens: 10_000,
        outputTokens: 1_000,
        operation: 'chat',
      })
    );
    if (!afterExempt) throw new Error('no cost row');
    costRowIds.push(afterExempt.id);
    const firstAfter = await entriesFor(id, afterExempt.id);
    check(
      firstAfter.length === 1 &&
        firstAfter[0].amountMicros === -expectedCharge(afterExempt.totalCostUsd),
      'the first call after the exemption is charged once, at its price'
    );
    const ended = await runAsOrg(id, () => aiChargeSweep());
    check(
      ended.charged === 0 && ended.settled === 0,
      `the sweep after the exemption charges none of its use (${ended.charged} charged, ${ended.settled} settled)`
    );
    for (const [label, exemptRow] of [
      ['the call through logCost', exemptCall],
      ['the row from 23 hours before', earlier],
      ['the row from the minute before it ended', lastMinute],
    ] as const) {
      check((await entriesFor(id, exemptRow.id)).length === 0, `${label} has no entry`);
      check(
        (await chargeCostRow(exemptRow)) === 'not_charged',
        `and charging it again does nothing`
      );
    }
    checkInvariants(await ledgerState(id), 'after the exemption');

    console.log(
      '\nUse made while billing setup was broken is decided and charged after the fix (t-1240)'
    );
    // Rows as a process whose billing init failed writes them: not known.
    // Three days old, past the sweep's day, and the watermark two days back.
    const unknownExempt = await strayCostRow(id, 0.04, 3 * DAY_MS, null);
    const unknownOwed = await strayCostRow(id, 0.04, 3 * DAY_MS - 60_000, null);
    costRowIds.push(unknownExempt.id, unknownOwed.id);
    check(unknownOwed.chargeable === null, 'the row is stored as not known');
    const sweptPast = await runAsOrg(id, () => aiChargeSweep());
    check(
      sweptPast.charged === 0 && (await entriesFor(id, unknownOwed.id)).length === 0,
      'the sweep never charges a not-known row'
    );
    // The install has charged since its first billing account opened (this
    // org's, backdated three and a half days, or an older one on this
    // database); a row from a day before that is never charged.
    await runAsOrg(id, () =>
      prisma.orgBillingAccount.update({
        where: { orgId: id },
        data: { createdAt: new Date(Date.now() - 3.5 * DAY_MS) },
      })
    );
    const firstAccount = await runAsSystem('smoke:credits first account', () =>
      prisma.orgBillingAccount.aggregate({ _min: { createdAt: true } })
    );
    const chargingSince = firstAccount._min.createdAt ?? new Date();
    const unknownBefore = await strayCostRow(
      id,
      0.04,
      Date.now() - chargingSince.getTime() + DAY_MS,
      null
    );
    costRowIds.push(unknownBefore.id);
    // The org is exempt when the healthy process first decides the oldest.
    exempted.add(id);
    const settleAll = () => runAsSystem('smoke:credits settle', () => settleUnknownCharges());
    const settledExempt = await settleAll();
    check(
      settledExempt.exempt >= 1,
      `an exempt org’s not-known rows are decided (${settledExempt.exempt})`
    );
    const exemptNow = await runAsOrg(id, () =>
      prisma.aiCostLog.findUniqueOrThrow({ where: { id: unknownExempt.id } })
    );
    check(exemptNow.chargeable === false, 'and stored as not chargeable');
    check((await entriesFor(id, unknownExempt.id)).length === 0, 'with no entry');
    exempted.delete(id);
    // The run decided both rows, the org being exempt then. Put the second
    // back to not known, as if written after, and decide it as a charged org.
    await runAsOrg(id, () =>
      prisma.aiCostLog.updateMany({
        where: { id: { in: [unknownOwed.id, unknownBefore.id] } },
        data: { chargeable: null },
      })
    );
    const [settleA, settleB] = await Promise.all([settleAll(), settleAll()]);
    const unknownEntries = await entriesFor(id, unknownOwed.id);
    check(
      settleA.charged + settleB.charged === 1,
      `two racing runs charge it once (${settleA.charged} + ${settleB.charged})`
    );
    // 0.04 USD = 40,000 micro-USD; × 14,000 bps × 100,000,000 ÷ 10¹⁰ = 5,600,000 micros.
    check(
      expectedCharge(0.04, THEN_MARKUP_BPS) === 5_600_000n,
      'by hand: $0.04 at 40% is 5.6 credits'
    );
    check(
      unknownEntries.length === 1 && unknownEntries[0].amountMicros === -5_600_000n,
      `at the hand-computed 5.6 credits ($0.04 plus the 40% in force then, not today's 30%): ${unknownEntries[0]?.amountMicros}`
    );
    check(
      unknownEntries[0]?.occurredAt.getTime() === unknownOwed.createdAt.getTime(),
      'dated when the call was made, three days back'
    );
    const owedNow = await runAsOrg(id, () =>
      prisma.aiCostLog.findUniqueOrThrow({ where: { id: unknownOwed.id } })
    );
    check(owedNow.chargeable === true, 'and stored as chargeable');
    const beforeNow = await runAsOrg(id, () =>
      prisma.aiCostLog.findUniqueOrThrow({ where: { id: unknownBefore.id } })
    );
    check(
      beforeNow.chargeable === false && (await entriesFor(id, unknownBefore.id)).length === 0,
      'a not-known row from before the install first charged is never charged'
    );
    const settleAgain = await settleAll();
    check(
      (await entriesFor(id, unknownOwed.id)).length === 1 &&
        (await entriesFor(id, unknownExempt.id)).length === 0,
      `a later run charges neither again (${settleAgain.charged} charged)`
    );
    checkInvariants(await ledgerState(id), 'after settling not-known use');

    console.log('\nA failed charge is kept, retried past the day, and charged once (t-1233)');
    const failing = await strayCostRow(id, 0.03, 2 * 60 * 1000);
    const doomed = await strayCostRow(id, 0.05, 2 * 60 * 1000);
    costRowIds.push(failing.id, doomed.id);
    // The cause: the database refuses these two rows' ledger entries.
    await runAsSystem('smoke:credits failing trigger', async () => {
      await prisma.$executeRawUnsafe(
        `CREATE FUNCTION "${FAIL_FN}"() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'smoke: charge refused'; END $$`
      );
      await prisma.$executeRawUnsafe(
        `CREATE TRIGGER "${FAIL_FN}" BEFORE INSERT ON "billing_ledger_entry" FOR EACH ROW
         WHEN (NEW."costLogId" IN ('${failing.id}', '${doomed.id}')) EXECUTE FUNCTION "${FAIL_FN}"()`
      );
    });
    check((await chargeCostRowQuietly(failing)) === 'failed', 'the inline charge fails');
    check((await chargeCostRowQuietly(doomed)) === 'failed', 'and so does the other row’s');
    const failures = await runAsOrg(id, () =>
      prisma.failedAiCharge.findMany({ where: { orgId: id }, orderBy: { costLogId: 'asc' } })
    );
    check(failures.length === 2, `both failures are recorded (${failures.length})`);
    check(
      failures.every((r) => !r.lastError.includes('smoke: charge refused')),
      `the record keeps the error's code, not its message (${failures[0]?.lastError})`
    );
    // Aged past the day's look-back: the call and its first failure two days ago.
    const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
    await runAsOrg(id, async () => {
      await prisma.aiCostLog.updateMany({
        where: { id: { in: [failing.id, doomed.id] } },
        data: { createdAt: twoDaysAgo },
      });
      await prisma.failedAiCharge.updateMany({
        where: { orgId: id },
        data: { occurredAt: twoDaysAgo, firstFailedAt: twoDaysAgo, lastFailedAt: twoDaysAgo },
      });
    });
    const stillFailing = await runAsOrg(id, () => aiChargeSweep());
    check(
      stillFailing.failed === 2,
      `the sweep still tries both, two days old (${stillFailing.failed} failed)`
    );
    check(
      (await failingChargeSweeps()).some((org) => org.orgId === id),
      'config health lists the org: a charge has waited more than an hour'
    );
    await runAsSystem('smoke:credits fix the cause', async () => {
      await prisma.$executeRawUnsafe(`DROP TRIGGER "${FAIL_FN}" ON "billing_ledger_entry"`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION "${FAIL_FN}"()`);
    });
    // Before the next sweep, staff decide the other one is not to be charged.
    const writeOff = await writeOffWaitingCharges(id, {
      costLogIds: [doomed.id],
      reason: 'smoke: not to be charged',
    });
    check(writeOff.entryIds.length === 1, 'staff write the other one off');
    // Made two days ago, when the org's markup was 40%:
    // 0.03 USD = 30,000 micro-USD; × 14,000 bps × 100,000,000 ÷ 10¹⁰ = 4,200,000 micros.
    check(
      expectedCharge(0.03, THEN_MARKUP_BPS) === 4_200_000n,
      'by hand: $0.03 at 40% is 4.2 credits'
    );
    const raced = await Promise.all([
      runAsOrg(id, () => aiChargeSweep()),
      runAsOrg(id, () => aiChargeSweep()),
    ]);
    check(
      raced[0].charged + raced[1].charged === 1,
      `two racing sweeps charge it once (${raced[0].charged} + ${raced[1].charged})`
    );
    const late = await entriesFor(id, failing.id);
    check(
      late.length === 1 && late[0].amountMicros === -4_200_000n,
      `the cause fixed, it is charged once, at 4.2 credits, the price two days ago (${late[0]?.amountMicros})`
    );
    check(
      late[0]?.occurredAt.getTime() === twoDaysAgo.getTime(),
      'dated when the call was made, two days before'
    );
    const written = await entriesFor(id, doomed.id);
    check(
      written.length === 1 &&
        written[0].amountMicros === 0n &&
        written[0].notCharged === 'written_off' &&
        written[0].reason === 'smoke: not to be charged',
      'the written-off row has one zero entry, written_off, with the reason'
    );
    const leftOver = await runAsOrg(id, () =>
      prisma.failedAiCharge.count({ where: { orgId: id } })
    );
    check(leftOver === 0, 'no charge waits any more');
    check(
      !(await failingChargeSweeps()).some((org) => org.orgId === id),
      'and config health no longer lists the org'
    );
    const after = await runAsOrg(id, () => aiChargeSweep());
    check(after.charged === 0 && after.failed === 0, 'a later sweep charges and tries nothing');
    checkInvariants(await ledgerState(id), 'after the late charge');

    console.log('\nStaff try an exempt org’s waiting charge now (t-1237)');
    // A call made while the org was charged, whose charge failed and waits.
    const owed = await strayCostRow(id, 0.03, 2 * 60 * 1000);
    costRowIds.push(owed.id);
    check(
      await recordChargeFailure(owed, 'P2034', new Date()),
      'its failed charge is recorded, waiting'
    );
    exempted.add(id);
    const exemptSweep = await runAsOrg(id, () => aiChargeSweep());
    check(
      exemptSweep.charged === 0 && exemptSweep.failed === 0,
      'the org is exempt now: the sweep leaves the waiting charge'
    );
    check((await entriesFor(id, owed.id)).length === 0, 'so it has no entry yet');
    const retry = await retryWaitingCharges(id, { costLogIds: [owed.id] });
    const outcome = retry.retried?.[0];
    check(
      outcome?.outcome === 'charged' && outcome.amountMicros === 3_900_000n,
      `staff's retry charges it, for 3.9 credits (${JSON.stringify(outcome, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))})`
    );
    const owedEntries = await entriesFor(id, owed.id);
    check(
      owedEntries.length === 1 && owedEntries[0].amountMicros === -3_900_000n,
      'it is charged once, at its price'
    );
    check(
      (await runAsOrg(id, () => prisma.failedAiCharge.count({ where: { costLogId: owed.id } }))) ===
        0,
      'and no longer waits'
    );
    const retryAgain = await retryWaitingCharges(id, { costLogIds: [owed.id] }).then(
      () => 'tried',
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    );
    check(retryAgain.includes('no longer waiting'), 'a second retry is refused: it is not waiting');
    exempted.delete(id);
    const afterRetry = await runAsOrg(id, () => aiChargeSweep());
    check(
      afterRetry.charged === 0 && (await entriesFor(id, owed.id)).length === 1,
      'the sweep after the exemption charges it no more'
    );
    checkInvariants(await ledgerState(id), 'after the staff retry');

    console.log('\nThe general debit');
    const first = await debitBalance(id, {
      activity: 'smoke_export',
      amountMicros: 2n * CREDIT,
      idempotencyKey: `export-${stamp}`,
      reason: 'PDF export',
    });
    check(first.status === 'debited', `a debit goes through (${first.status})`);
    const repeat = await debitBalance(id, {
      activity: 'smoke_export',
      amountMicros: 2n * CREDIT,
      idempotencyKey: `export-${stamp}`,
      reason: 'PDF export',
    });
    check(
      repeat.status === 'already_debited' &&
        first.status === 'debited' &&
        repeat.entryId === first.entryId,
      'the same key answers the first debit'
    );
    const refund =
      first.status === 'debited' ? await refundDebit(id, { entryId: first.entryId }) : null;
    check(refund?.status === 'refunded', 'the debit is given back');
    const refundAgain =
      first.status === 'debited' ? await refundDebit(id, { entryId: first.entryId }) : null;
    check(refundAgain?.status === 'already_refunded', 'giving it back twice does nothing');
    const tooMuch = await debitBalance(id, {
      activity: 'smoke_export',
      amountMicros: 1_000n * CREDIT,
      idempotencyKey: `big-${stamp}`,
      reason: 'too much',
    });
    check(
      tooMuch.status === 'refused' && tooMuch.why === 'below_reserve',
      'a debit past the reserve is refused'
    );
    checkInvariants(await ledgerState(id), 'after the debits');

    console.log('\nTwo debits racing a grant');
    for (let round = 0; round < 8; round++) {
      await Promise.all([
        debitBalance(id, {
          activity: 'smoke_race',
          amountMicros: 3n * CREDIT,
          idempotencyKey: `a-${round}-${stamp}`,
          reason: 'race a',
        }),
        debitBalance(id, {
          activity: 'smoke_race',
          amountMicros: 1_500_000n,
          idempotencyKey: `b-${round}-${stamp}`,
          reason: 'race b',
        }),
        grantBalance(id, { amountMicros: 2n * CREDIT, reason: `race grant ${round}` }),
      ]);
    }
    checkInvariants(await ledgerState(id), 'after the race');

    console.log('\nA shortfall, and the next lot settling it');
    const before = await ledgerState(id);
    // Running work is never stopped: a usage debit past every lot.
    const big = await strayCostRow(id, Number(before.balance + 3n * CREDIT) / 1e8 / 1.3, 0);
    costRowIds.push(big.id);
    check((await chargeCostRow(big)) === 'charged', 'a usage debit past the balance is made');
    const short = await ledgerState(id);
    check(short.balance < 0n, `the balance is below zero (${short.balance})`);
    checkInvariants(short, 'in shortfall');
    const bigEntries = await entriesFor(id, big.id);
    check(
      bigEntries.some((e) => e.lotId === null && e.amountMicros < 0n),
      'the part past the last lot names no lot'
    );
    const settle = await grantBalance(id, { amountMicros: 10n * CREDIT, reason: 'settle' });
    const settled = await runAsOrg(id, () =>
      prisma.billingLedgerEntry.findFirst({
        where: { orgId: id, kind: 'SHORTFALL_SETTLED', lotId: settle.lotId },
      })
    );
    check(
      settled?.settledMicros === -short.balance && settled.amountMicros === 0n,
      `a SHORTFALL_SETTLED entry of zero says ${-short.balance} of the new lot went to it`
    );
    const lot = await runAsOrg(id, () =>
      prisma.billingLot.findUniqueOrThrow({ where: { id: settle.lotId ?? '' } })
    );
    check(
      lot.remainingMicros === 10n * CREDIT + short.balance,
      'the new lot starts at its amount less the shortfall'
    );
    checkInvariants(await ledgerState(id), 'after the settlement');

    console.log('\nThe reserve check');
    forgetBalances(id);
    const now = await ledgerState(id);
    // Bring the balance under the reserve, then ask.
    if (now.balance > RESERVE) {
      await debitBalance(id, {
        activity: 'smoke_drain',
        amountMicros: now.balance - RESERVE,
        idempotencyKey: `drain-${stamp}`,
        reason: 'drain to the reserve',
      });
    }
    const drainRow = await strayCostRow(id, 0.001, 0);
    costRowIds.push(drainRow.id);
    await chargeCostRow(drainRow);
    forgetBalances(id);
    const answer = await runAsOrg(id, () => mayStartWork(id));
    check(
      !answer.allowed && answer.cap === 'balance' && answer.code === 'balance_too_low',
      `new work is refused with the balance code (${JSON.stringify(answer)})`
    );
    const refused = await runAsOrg(id, () => spendCapRefusal('anthropic', false));
    check(refused?.cap === 'balance', 'the provider gate refuses a paid call as new work');
    const admitted = await runAsOrg(id, () =>
      withAdmittedWork(() => spendCapRefusal('anthropic', false))
    );
    check(admitted === null, 'inside admitted work the same call goes');
    const local = await runAsOrg(id, () => spendCapRefusal('ollama', true));
    check(local === null, 'a local call is never held to the balance');

    console.log('\nThe ledger is append-only');
    const anyEntry = usage[0];
    const updateRefused = await runAsOrg(id, () =>
      prisma.billingLedgerEntry.update({ where: { id: anyEntry.id }, data: { amountMicros: 0n } })
    ).then(
      () => false,
      (error: unknown) => String(error).includes('cannot be changed')
    );
    check(updateRefused, 'an update through Prisma is refused');
    const deleteRefused = await runAsSystem(
      'smoke:credits raw delete',
      () => prisma.$executeRaw`DELETE FROM "billing_ledger_entry" WHERE "id" = ${anyEntry.id}`
    ).then(
      () => false,
      (error: unknown) => String(error).includes('cannot be deleted')
    );
    check(deleteRefused, 'a delete through raw SQL is refused');
    // t-1244: the null-out erasure uses is refused while the org exists, so a
    // live org's entry cannot be detached and then deleted.
    const detachRefused = await runAsSystem(
      'smoke:credits raw detach',
      () =>
        prisma.$executeRaw`UPDATE "billing_ledger_entry" SET "orgId" = NULL WHERE "id" = ${anyEntry.id}`
    ).then(
      () => false,
      (error: unknown) => String(error).includes('still exists and cannot be detached')
    );
    check(detachRefused, 'detaching a live org’s entry through raw SQL is refused');
    const detachedThenDeleted = await runAsSystem('smoke:credits detach then delete', () =>
      prisma.$transaction([
        prisma.$executeRaw`UPDATE "billing_ledger_entry" SET "orgId" = NULL WHERE "id" = ${anyEntry.id}`,
        prisma.$executeRaw`DELETE FROM "billing_ledger_entry" WHERE "id" = ${anyEntry.id}`,
      ])
    ).then(
      () => true,
      () => false
    );
    const stillHeld = await runAsOrg(id, () =>
      prisma.billingLedgerEntry.findUnique({ where: { id: anyEntry.id }, select: { orgId: true } })
    );
    check(
      !detachedThenDeleted && stillHeld?.orgId === id,
      'detaching then deleting it in one transaction is refused, and it still belongs to its org'
    );

    console.log('\nA lot lapses');
    const lapsing = await grantBalance(id, {
      amountMicros: CREDIT,
      reason: 'lapses',
      expiresAt: new Date(Date.now() + 1500),
    });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const expiry = await runAsOrg(id, () => balanceExpiry());
    check(expiry.lapsed >= 1, `the hourly job lapses it (${expiry.lapsed})`);
    const lapsedLot = await runAsOrg(id, () =>
      prisma.billingLot.findUniqueOrThrow({ where: { id: lapsing.lotId ?? '' } })
    );
    check(lapsedLot.remainingMicros === 0n, 'nothing is left of it');
    checkInvariants(await ledgerState(id), 'after the lapse');

    console.log('\nErasing the org keeps its financial records');
    const counts = await ledgerState(id);
    const entryCount = await runAsOrg(id, () =>
      prisma.billingLedgerEntry.count({ where: { orgId: id } })
    );
    await eraseOrg({ orgId: id, actor: { kind: 'system', name: 'smoke:credits' } });
    erased = true;
    const kept = await runAsSystem('smoke:credits detached rows', () =>
      prisma.billingLedgerEntry.count({
        where: { orgId: null, costLogId: { in: costRowIds }, part: 0 },
      })
    );
    // Nine: the eight before t-1240, and the not-known row it charged.
    check(kept === 9, `the org's usage entries outlive it, detached (${kept})`);
    const audit = await runAsSystem('smoke:credits audit row', () =>
      prisma.aiAdminAuditLog.findFirst({
        where: { action: 'org.erase', entityId: id },
        select: { metadata: true },
      })
    );
    const recorded =
      audit?.metadata && typeof audit.metadata === 'object' && !Array.isArray(audit.metadata)
        ? audit.metadata.balance
        : undefined;
    check(
      typeof recorded === 'object' &&
        recorded !== null &&
        'balanceMicros' in recorded &&
        recorded.balanceMicros === counts.balance.toString(),
      'the erasure audit row records the balance it held'
    );
    check(entryCount > 0, `${entryCount} entries were written in all`);

    console.log('\nThe retention prune still deletes detached entries');
    // The real prune, with its clock set so the retention period has just
    // passed for every entry this run wrote. It deletes every detached
    // record older than that, so it runs only when none from before this run
    // exists (a fresh database); otherwise it is skipped, saying so, rather
    // than delete another erased org's records early.
    const fromBefore = { orgId: null, createdAt: { lt: startedAt } };
    const older = await runAsSystem('smoke:credits older detached rows', async () => {
      const counts = await Promise.all([
        prisma.billingLedgerEntry.count({ where: fromBefore }),
        prisma.billingLot.count({ where: fromBefore }),
        prisma.billingPayment.count({ where: fromBefore }),
        prisma.billingPaymentReversal.count({
          where: { orgId: null, learnedAt: { lt: startedAt } },
        }),
        prisma.topUpConsent.count({ where: { orgId: null, agreedAt: { lt: startedAt } } }),
      ]);
      return counts.reduce((sum, n) => sum + n, 0);
    });
    if (older > 0) {
      console.log(
        `  – skipped: ${older} detached financial records from before this run would be pruned with it`
      );
    } else {
      const newest = await runAsSystem('smoke:credits newest detached row', () =>
        prisma.billingLedgerEntry.findFirst({
          where: { orgId: null, createdAt: { gte: startedAt } },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true },
        })
      );
      const pruneAt = new Date((newest?.createdAt ?? new Date()).getTime() + 1);
      pruneAt.setUTCFullYear(pruneAt.getUTCFullYear() + financialRecordRetentionYears());
      const pruned = await runAsSystem('smoke:credits prune', () =>
        pruneDetachedFinancialRecords(pruneAt)
      );
      const left = await runAsSystem('smoke:credits detached rows left', () =>
        prisma.billingLedgerEntry.count({
          where: { orgId: null, costLogId: { in: costRowIds } },
        })
      );
      check(
        pruned.entriesDeleted >= kept && left === 0,
        `after the period the prune deletes the erased org’s entries (${pruned.entriesDeleted} deleted, ${left} left)`
      );
    }
  } finally {
    await cleanUp(orgId, erased, costRowIds);
  }

  if (failures > 0) {
    console.error(`\n✗ ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✓ smoke:credits passed');
}

/** Remove what the smoke made: the org (detaching its records), then the detached rows. */
async function cleanUp(orgId: string | null, erased: boolean, costRowIds: string[]) {
  if (orgId === null) return;
  await runAsSystem('smoke:credits clean-up', async () => {
    // A run that stopped before the cause was fixed leaves its trigger.
    await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS "${FAIL_FN}" ON "billing_ledger_entry"`);
    await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS "${FAIL_FN}"()`);
    if (!erased) await prisma.org.deleteMany({ where: { id: orgId } });
    // The org is gone, so its entries and lots have no org: the trigger lets
    // a detached entry go. Reversals first, then the rest, then the lots.
    const mine = { orgId: null, createdAt: { gte: startedAt } };
    await prisma.billingLedgerEntry.deleteMany({
      where: { ...mine, reversesEntryId: { not: null } },
    });
    await prisma.billingLedgerEntry.deleteMany({ where: mine });
    await prisma.billingLot.deleteMany({ where: mine });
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
