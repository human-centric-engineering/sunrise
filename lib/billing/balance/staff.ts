/**
 * What platform staff do to an org's balance by hand, and the two reads of it
 * (§144 t-1216, `.context/billing/prepaid-balances.md#grants-adjustments-and-offline-purchases`).
 *
 * | Act                 | Makes                                                                     |
 * | ------------------- | ------------------------------------------------------------------------- |
 * | A grant             | A lot with no money value, and a GRANT entry                              |
 * | An offline purchase | A lot with the amount, money value, currency and reference staff give     |
 * | An adjustment up    | A lot with no money value, and an ADJUSTMENT entry                        |
 * | An adjustment down  | ADJUSTMENT entries drawing from lots in debit order, never past zero      |
 *
 * The routes audit each act (`logAdminAction`) and refuse it from outside the
 * install org; this module moves the balance and answers what it did.
 *
 * **Two reads.** {@link staffBalanceView} is everything, pricing included.
 * {@link orgBalanceView} is what the org's OWNER and ADMIN see, and never
 * carries vendor cost, a markup, a tier's rate or `microsPerUsd` (owner
 * ruling, 2026-12-06): an entry shows its kind, amount, the balance after it,
 * a label and when.
 */

import type { BillingEntryKind, BillingLotKind, Prisma } from '@prisma/client';

import { BalanceError, MAX_BALANCE_MICROS } from '@/lib/billing/balance/debit';
import { prepaidCharging } from '@/lib/billing/balance/gate';
import {
  AccountOrgMissingError,
  withAccountLock,
  type LockedLedger,
  type WrittenEntry,
} from '@/lib/billing/balance/ledger';
import { aiCharging } from '@/lib/billing/plans';
import { prisma } from '@/lib/db/client';
import { runAsOrg } from '@/lib/tenancy/context';

function requirePrepaid() {
  const charging = prepaidCharging();
  if (!charging) {
    throw new BalanceError(
      'NOT_PREPAID',
      aiCharging()
        ? 'The app bills AI use after the period (postpaid), so there is no balance to change'
        : 'AI charging is off: the app chose no way to charge'
    );
  }
  return charging;
}

async function requireOrg(orgId: string): Promise<void> {
  // `Org` is a system model, so this read needs no tenant scope.
  const org = await prisma.org.findUnique({ where: { id: orgId }, select: { id: true } });
  if (!org) throw new BalanceError('ORG_NOT_FOUND', 'Organisation not found');
}

/** What a staff act answers: the lot it made (if any), its entries and the balance after. */
export interface StaffActResult {
  lotId: string | null;
  entryIds: string[];
  balanceAfterMicros: bigint;
}

/** Refuse an amount coming in that would take the balance past what it may hold. */
function refuseOverMaximum(balanceMicros: bigint, amountMicros: bigint): void {
  if (balanceMicros + amountMicros > MAX_BALANCE_MICROS) {
    throw new BalanceError(
      'INVALID',
      `amountMicros: the balance may hold at most ${MAX_BALANCE_MICROS.toString()} micros`
    );
  }
}

/** {@link withAccountLock}, answering ORG_NOT_FOUND for an org erased meanwhile. */
async function locked<T>(orgId: string, fn: (ledger: LockedLedger) => Promise<T>): Promise<T> {
  try {
    return await withAccountLock(orgId, fn);
  } catch (error) {
    if (error instanceof AccountOrgMissingError) {
      throw new BalanceError('ORG_NOT_FOUND', 'Organisation not found');
    }
    throw error;
  }
}

function resultOf(lotId: string | null, entries: WrittenEntry[], balance: bigint): StaffActResult {
  return { lotId, entryIds: entries.map((e) => e.id), balanceAfterMicros: balance };
}

/** Give balance away: a lot with no money value, expiring when staff say or never. */
export async function grantBalance(
  orgId: string,
  input: { amountMicros: bigint; reason: string; expiresAt?: Date | null }
): Promise<StaffActResult> {
  requirePrepaid();
  await requireOrg(orgId);
  return locked(orgId, async (ledger) => {
    refuseOverMaximum(ledger.balanceMicros, input.amountMicros);
    const { lotId, entries } = await ledger.credit(
      'GRANT',
      'GRANT',
      input.amountMicros,
      { reason: input.reason, expiresAt: input.expiresAt ?? null },
      { reason: input.reason }
    );
    return resultOf(lotId, entries, ledger.balanceMicros);
  });
}

/**
 * Correct the balance. Up: a lot with no money value. Down: ADJUSTMENT
 * entries drawing from lots in debit order, refused (`INVALID`) past what
 * the org can spend, so a correction never makes a shortfall.
 */
export async function adjustBalance(
  orgId: string,
  input: { amountMicros: bigint; reason: string }
): Promise<StaffActResult> {
  requirePrepaid();
  await requireOrg(orgId);
  return locked(orgId, async (ledger) => {
    if (input.amountMicros > 0n) {
      refuseOverMaximum(ledger.balanceMicros, input.amountMicros);
      const { lotId, entries } = await ledger.credit(
        'ADJUSTMENT',
        'ADJUSTMENT',
        input.amountMicros,
        { reason: input.reason },
        { reason: input.reason }
      );
      return resultOf(lotId, entries, ledger.balanceMicros);
    }
    const down = -input.amountMicros;
    if (down > ledger.balanceMicros) {
      throw new BalanceError(
        'INVALID',
        `An adjustment down may take at most the balance (${ledger.balanceMicros.toString()} micros)`
      );
    }
    const entries = await ledger.draw('ADJUSTMENT', down, { reason: input.reason });
    return resultOf(null, entries, ledger.balanceMicros);
  });
}

/**
 * Record a payment made outside the provider: a lot of `amountMicros` worth
 * `moneyValueMinor` in `currency`, which must be the org's billing currency.
 * An account with no currency yet takes this one, if the app bills in it.
 */
export async function recordOfflinePurchase(
  orgId: string,
  input: {
    amountMicros: bigint;
    moneyValueMinor: bigint;
    currency: string;
    reference: string;
    reason?: string | null;
    expiresAt?: Date | null;
  }
): Promise<StaffActResult> {
  const charging = requirePrepaid();
  await requireOrg(orgId);
  if (!charging.currencies.includes(input.currency)) {
    throw new BalanceError(
      'INVALID',
      `currency: the app does not bill in "${input.currency}" (it bills in ${charging.currencies.join(', ')})`
    );
  }
  return locked(orgId, async (ledger) => {
    const held = ledger.account.currency;
    if (held !== null && held !== input.currency) {
      throw new BalanceError(
        'INVALID',
        `currency: this organisation is billed in "${held}", so an offline purchase must be too`
      );
    }
    if (held === null) {
      // The first thing to fix the currency (prepaid-balances.md#currency).
      await ledger.tx.orgBillingAccount.update({
        where: { orgId },
        data: { currency: input.currency },
      });
    }
    refuseOverMaximum(ledger.balanceMicros, input.amountMicros);
    const reason = input.reason ?? null;
    const { lotId, entries } = await ledger.credit(
      'OFFLINE_PURCHASE',
      'OFFLINE_PURCHASE',
      input.amountMicros,
      {
        moneyValueMinor: input.moneyValueMinor,
        currency: input.currency,
        reference: input.reference,
        reason,
        expiresAt: input.expiresAt ?? null,
      },
      { reason }
    );
    return resultOf(lotId, entries, ledger.balanceMicros);
  });
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/** A page of entries: newest first, from before `cursor` (an entry id). */
export interface EntryPage {
  limit: number;
  cursor?: string;
}

const LOT_SELECT = {
  id: true,
  kind: true,
  amountMicros: true,
  remainingMicros: true,
  moneyValueMinor: true,
  currency: true,
  expiresAt: true,
  priceBookVersionId: true,
  planKey: true,
  periodStart: true,
  reference: true,
  reason: true,
  createdAt: true,
} as const;

async function entryPage<S extends Record<string, true>>(
  orgId: string,
  page: EntryPage,
  select: S
) {
  const rows = await prisma.billingLedgerEntry.findMany({
    where: { orgId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: page.limit + 1,
    ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
    select,
  });
  const more = rows.length > page.limit;
  return { rows: more ? rows.slice(0, page.limit) : rows, more };
}

const STAFF_ENTRY_SELECT = {
  id: true,
  kind: true,
  amountMicros: true,
  balanceAfterMicros: true,
  movementId: true,
  part: true,
  lotId: true,
  settledMicros: true,
  costLogId: true,
  activityKey: true,
  operation: true,
  idempotencyKey: true,
  reason: true,
  reversesEntryId: true,
  priceBookVersionId: true,
  ruleKey: true,
  tierKey: true,
  markupBps: true,
  usedFallback: true,
  lateVersion: true,
  ownKey: true,
  notCharged: true,
  occurredAt: true,
  createdAt: true,
} as const;

/** Everything about an org's balance, for platform staff. */
export interface StaffBalanceView {
  account: {
    currency: string | null;
    balanceMicros: bigint;
    chargedThrough: Date;
    createdAt: Date;
  } | null;
  lots: Prisma.BillingLotGetPayload<{ select: typeof LOT_SELECT }>[];
  entries: Prisma.BillingLedgerEntryGetPayload<{ select: typeof STAFF_ENTRY_SELECT }>[];
  nextCursor: string | null;
}

/** Everything about an org's balance, for platform staff. */
export async function staffBalanceView(orgId: string, page: EntryPage): Promise<StaffBalanceView> {
  await requireOrg(orgId);
  requirePrepaid();
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: {
        currency: true,
        balanceMicros: true,
        chargedThrough: true,
        createdAt: true,
      },
    });
    const lots = await prisma.billingLot.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' },
      select: LOT_SELECT,
    });
    const { rows, more } = await entryPage(orgId, page, STAFF_ENTRY_SELECT);
    return { account, lots, entries: rows, nextCursor: more ? rows[rows.length - 1].id : null };
  });
}

/** The kinds whose `reason` the app wrote for the org to read. */
const ORG_FACING_REASON: ReadonlySet<BillingEntryKind> = new Set(['ACTIVITY', 'ACTIVITY_REVERSED']);

/**
 * What an org-facing entry is labelled: the app's activity key, else the
 * cost row's operation, else its kind.
 */
export function entryLabel(entry: {
  kind: BillingEntryKind;
  activityKey: string | null;
  operation: string | null;
}): string {
  return entry.activityKey ?? entry.operation ?? entry.kind.toLowerCase();
}

/** An org's balance as its OWNER and ADMIN see it: no cost, markup, tier rate or conversion. */
export interface OrgBalanceView {
  way: 'prepaid_unit' | 'prepaid_money';
  unit: { key: string; singular: string; plural: string } | null;
  currency: string | null;
  balanceMicros: bigint;
  reserveMicros: bigint;
  lots: {
    id: string;
    kind: BillingLotKind;
    amountMicros: bigint;
    remainingMicros: bigint;
    expiresAt: Date | null;
    createdAt: Date;
  }[];
  entries: {
    id: string;
    kind: BillingEntryKind;
    amountMicros: bigint;
    balanceAfterMicros: bigint;
    label: string;
    reason: string | null;
    occurredAt: Date;
  }[];
  nextCursor: string | null;
}

/** The read behind `GET /api/v1/orgs/[id]/billing/balance`. */
export async function orgBalanceView(orgId: string, page: EntryPage): Promise<OrgBalanceView> {
  await requireOrg(orgId);
  const charging = requirePrepaid();
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: { currency: true, balanceMicros: true },
    });
    // What the org can spend: lots past their date that no writer has lapsed
    // yet are left out of both, as the reserve check leaves them out.
    const now = new Date();
    const lapsed = await prisma.billingLot.aggregate({
      where: { orgId, remainingMicros: { gt: 0n }, expiresAt: { lte: now } },
      _sum: { remainingMicros: true },
    });
    const lots = await prisma.billingLot.findMany({
      where: {
        orgId,
        remainingMicros: { gt: 0n },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        kind: true,
        amountMicros: true,
        remainingMicros: true,
        expiresAt: true,
        createdAt: true,
      },
    });
    const { rows, more } = await entryPage(orgId, page, {
      id: true,
      kind: true,
      amountMicros: true,
      balanceAfterMicros: true,
      activityKey: true,
      operation: true,
      reason: true,
      occurredAt: true,
    });
    return {
      way: charging.way === 'prepaid_unit' ? 'prepaid_unit' : 'prepaid_money',
      unit: charging.unit ? { ...charging.unit } : null,
      currency:
        account?.currency ?? (charging.way === 'prepaid_money' ? charging.currencies[0] : null),
      balanceMicros: (account?.balanceMicros ?? 0n) - (lapsed._sum.remainingMicros ?? 0n),
      reserveMicros: charging.reserveMicros,
      lots,
      entries: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        amountMicros: row.amountMicros,
        balanceAfterMicros: row.balanceAfterMicros,
        label: entryLabel(row),
        reason: ORG_FACING_REASON.has(row.kind) ? row.reason : null,
        occurredAt: row.occurredAt,
      })),
      nextCursor: more ? rows[rows.length - 1].id : null,
    };
  });
}
