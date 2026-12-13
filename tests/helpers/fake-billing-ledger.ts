/**
 * An in-memory stand-in for the slice of Prisma the prepaid ledger uses
 * (§144 t-1216): the account row, lots and entries, with the queries
 * `lib/billing/balance/ledger.ts`, `debit.ts` and `charge.ts` make. Enough to
 * run the ledger's real arithmetic in a unit test and read the three
 * invariants off the result; the database's own guarantees (the lock, the
 * trigger, the unique keys under concurrency) are `npm run smoke:credits`'s.
 *
 * Unique keys it enforces as Postgres would, throwing a P2002-shaped error:
 * `(costLogId, part)`, `(orgId, activityKey, idempotencyKey)` with nulls
 * distinct, and `reversesEntryId`. Failed charges (t-1233) are unique on
 * `costLogId`.
 */

import { Prisma } from '@prisma/client';

export interface FakeLot {
  id: string;
  kind: string;
  amountMicros: bigint;
  remainingMicros: bigint;
  moneyValueMinor: bigint;
  currency: string | null;
  expiresAt: Date | null;
  priceBookVersionId: string | null;
  planKey: string | null;
  periodStart: Date | null;
  reference: string | null;
  reason: string | null;
  /** A pack's payment (t-1217): unique, as the migration makes it. */
  paymentId: string | null;
  orgId: string | null;
  createdAt: Date;
}

/** A refund's or lost dispute's record (t-1239). */
export interface FakeReversal {
  id: string;
  kind: string;
  key: string;
  providerRef: string | null;
  amountMinor: bigint;
  currency: string;
  reason: string | null;
  note: string | null;
  learnedAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
  decisionReason: string | null;
  requestedMicros: bigint | null;
  removedMicros: bigint | null;
  reach: string | null;
  movementId: string | null;
  failedAt: Date | null;
  failureSettledAt: Date | null;
  givenBackMicros: bigint | null;
  paymentId: string;
  orgId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface FakeEntry {
  id: string;
  kind: string;
  amountMicros: bigint;
  balanceAfterMicros: bigint;
  movementId: string;
  part: number;
  lotId: string | null;
  settledMicros: bigint | null;
  costLogId: string | null;
  activityKey: string | null;
  operation: string | null;
  idempotencyKey: string | null;
  reason: string | null;
  reversesEntryId: string | null;
  priceBookVersionId: string | null;
  ruleKey: string | null;
  tierKey: string | null;
  markupBps: number | null;
  usedFallback: boolean;
  lateVersion: boolean;
  ownKey: boolean;
  notCharged: string | null;
  occurredAt: Date;
  orgId: string | null;
  createdAt: Date;
}

export interface FakeAccount {
  id: string;
  orgId: string;
  currency: string | null;
  balanceMicros: bigint;
  chargedThrough: Date;
  /** When the charge sweep began failing for the org (t-1224); null while it is not. */
  chargeSweepFailingSince: Date | null;
  /** When the account was opened (t-1240 reads it); absent on accounts a test builds by hand. */
  createdAt?: Date;
}

/** A failed AI charge waiting to be charged or written off (t-1233). */
export interface FakeFailedCharge {
  id: string;
  costLogId: string;
  operation: string;
  activityKey: string | null;
  ownKey: boolean;
  occurredAt: Date;
  firstFailedAt: Date;
  lastFailedAt: Date;
  lastError: string;
  orgId: string;
}

type Where = Record<string, unknown>;

function uniqueViolation(target: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on ${target}`, {
    code: 'P2002',
    clientVersion: 'test',
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !(value instanceof Date);
}

/** Whether `row` matches a Prisma-style `where` (the operators the ledger uses). */
function matches(row: Record<string, unknown>, where: Where | undefined): boolean {
  if (!where) return true;
  for (const [key, condition] of Object.entries(where)) {
    if (key === 'OR') {
      const options = condition as Where[];
      if (!options.some((option) => matches(row, option))) return false;
      continue;
    }
    const value = row[key];
    if (isRecord(condition) && !(typeof condition === 'bigint')) {
      for (const [op, operand] of Object.entries(condition)) {
        if (
          op === 'gt' &&
          !(value !== null && (value as bigint | Date) > (operand as bigint | Date))
        )
          return false;
        if (
          op === 'lte' &&
          !(value !== null && (value as bigint | Date) <= (operand as bigint | Date))
        )
          return false;
        if (
          op === 'lt' &&
          !(value !== null && (value as bigint | Date) < (operand as bigint | Date))
        )
          return false;
        if (op === 'not' && value === operand) return false;
        if (op === 'in' && !(operand as unknown[]).includes(value)) return false;
        if (op === 'notIn' && (operand as unknown[]).includes(value)) return false;
        if (op === 'gte' && !(value !== null && (value as Date) >= (operand as Date))) return false;
      }
      continue;
    }
    if (condition instanceof Date) {
      if (!(value instanceof Date) || value.getTime() !== condition.getTime()) return false;
      continue;
    }
    if (value !== condition) return false;
  }
  return true;
}

function pick<T extends Record<string, unknown>>(row: T, select: unknown): Partial<T> {
  if (!isRecord(select)) return { ...row };
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(select)) if (key in row) out[key] = row[key];
  return out as Partial<T>;
}

/** The fake database: its rows, and a Prisma-like client over them. */
export function createFakeLedgerDb(options: { orgs?: string[] } = {}) {
  const orgs = new Set(options.orgs ?? []);
  const accounts = new Map<string, FakeAccount>();
  const lots: FakeLot[] = [];
  const entries: FakeEntry[] = [];
  const failed: FakeFailedCharge[] = [];
  const reversals: FakeReversal[] = [];
  const audits: Record<string, unknown>[] = [];
  let seq = 0;
  let clock = 0;
  const nextId = (prefix: string) => `${prefix}${(++seq).toString().padStart(6, '0')}`;
  // Strictly increasing creation times, so "older first" is well defined.
  const created = () => new Date(Date.UTC(2026, 11, 1) + ++clock);

  function entryView(entry: FakeEntry, select: unknown) {
    const base = pick(entry as unknown as Record<string, unknown>, select);
    if (isRecord(select) && 'reversedBy' in select) {
      const reversal = entries.find((e) => e.reversesEntryId === entry.id);
      base.reversedBy = reversal ? { id: reversal.id } : null;
    }
    if (isRecord(select) && 'lot' in select) {
      const lot = lots.find((l) => l.id === entry.lotId);
      base.lot = lot ? { id: lot.id, expiresAt: lot.expiresAt } : null;
    }
    return base;
  }

  const tx = {
    org: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        orgs.has(where.id) ? { id: where.id } : null,
    },
    // Hoisted below: a function declaration's object, filled before first use.
    get failedAiCharge() {
      return failedAiCharge;
    },
    get billingPaymentReversal() {
      return billingPaymentReversal;
    },
    aiAdminAuditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        audits.push(data);
        return { id: nextId('audit'), ...data };
      },
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('INSERT INTO "org_billing_account"')) {
        const [id, orgId, chargedThrough, createdAt] = values as [string, string, Date, Date];
        if (!accounts.has(orgId)) {
          accounts.set(orgId, {
            id,
            orgId,
            createdAt,
            currency: null,
            balanceMicros: 0n,
            chargedThrough,
            chargeSweepFailingSince: null,
          });
        }
        return 1;
      }
      throw new Error(`fake ledger: unexpected $executeRaw ${sql}`);
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      if (sql.includes('FROM "org_billing_account"') && sql.includes('FOR UPDATE')) {
        const account = accounts.get(values[0] as string);
        return account ? [{ ...account }] : [];
      }
      throw new Error(`fake ledger: unexpected $queryRaw ${sql}`);
    },
    orgBillingAccount: {
      findUnique: async ({ where, select }: { where: { orgId: string }; select?: unknown }) => {
        const account = accounts.get(where.orgId);
        return account ? pick(account as unknown as Record<string, unknown>, select) : null;
      },
      update: async ({ where, data }: { where: { orgId: string }; data: Partial<FakeAccount> }) => {
        const account = accounts.get(where.orgId);
        if (!account) throw new Error('fake ledger: no account');
        Object.assign(account, data);
        return { ...account };
      },
      upsert: async ({
        where,
        create,
        update,
      }: {
        where: { orgId: string };
        create: Partial<FakeAccount> & { orgId: string; chargedThrough: Date };
        update: Partial<FakeAccount>;
      }) => {
        const existing = accounts.get(where.orgId);
        if (existing) {
          Object.assign(existing, update);
          return { ...existing };
        }
        const account: FakeAccount = {
          id: `acct_${where.orgId}`,
          currency: null,
          balanceMicros: 0n,
          chargeSweepFailingSince: null,
          ...create,
        };
        accounts.set(where.orgId, account);
        return { ...account };
      },
      // `org: { status }` is not modelled: every org here is active.
      findMany: async ({ where, select }: { where?: Where; select?: unknown }) =>
        [...accounts.values()]
          .filter((account) => matches(account as unknown as Record<string, unknown>, where))
          .map((account) => pick(account as unknown as Record<string, unknown>, select)),
      updateMany: async ({ where, data }: { where: Where; data: Partial<FakeAccount> }) => {
        let count = 0;
        for (const account of accounts.values()) {
          if (matches(account as unknown as Record<string, unknown>, where)) {
            Object.assign(account, data);
            count += 1;
          }
        }
        return { count };
      },
    },
    billingLot: {
      findMany: async ({ where, select }: { where?: Where; select?: unknown }) =>
        lots
          .filter((lot) => matches(lot as unknown as Record<string, unknown>, where))
          .map((lot) => pick(lot as unknown as Record<string, unknown>, select)),
      findUnique: async ({
        where,
        select,
      }: {
        where: { id?: string; paymentId?: string };
        select?: unknown;
      }) => {
        const lot = lots.find((l) =>
          where.id !== undefined ? l.id === where.id : l.paymentId === where.paymentId
        );
        return lot ? pick(lot as unknown as Record<string, unknown>, select) : null;
      },
      findFirst: async ({ where, select }: { where?: Where; select?: unknown }) => {
        const lot = lots.find((l) => matches(l as unknown as Record<string, unknown>, where));
        return lot ? pick(lot as unknown as Record<string, unknown>, select) : null;
      },
      create: async ({ data }: { data: Partial<FakeLot> }) => {
        if (
          data.planKey != null &&
          data.periodStart != null &&
          lots.some(
            (l) =>
              l.orgId === data.orgId &&
              l.planKey === data.planKey &&
              l.periodStart?.getTime() === data.periodStart?.getTime()
          )
        ) {
          throw uniqueViolation('(orgId, planKey, periodStart)');
        }
        if (data.paymentId != null && lots.some((l) => l.paymentId === data.paymentId)) {
          throw uniqueViolation('paymentId');
        }
        const lot: FakeLot = {
          id: nextId('lot'),
          kind: data.kind ?? 'GRANT',
          amountMicros: data.amountMicros ?? 0n,
          remainingMicros: data.remainingMicros ?? 0n,
          moneyValueMinor: data.moneyValueMinor ?? 0n,
          currency: data.currency ?? null,
          expiresAt: data.expiresAt ?? null,
          priceBookVersionId: data.priceBookVersionId ?? null,
          planKey: data.planKey ?? null,
          periodStart: data.periodStart ?? null,
          reference: data.reference ?? null,
          reason: data.reason ?? null,
          paymentId: data.paymentId ?? null,
          orgId: data.orgId ?? null,
          createdAt: created(),
        };
        lots.push(lot);
        return { id: lot.id };
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { remainingMicros: bigint | { decrement?: bigint; increment?: bigint } };
      }) => {
        const lot = lots.find((l) => l.id === where.id);
        if (!lot) throw new Error('fake ledger: no lot');
        const change = data.remainingMicros;
        if (typeof change === 'bigint') lot.remainingMicros = change;
        else if (change.decrement !== undefined) lot.remainingMicros -= change.decrement;
        else if (change.increment !== undefined) lot.remainingMicros += change.increment;
        return { ...lot };
      },
    },
    billingLedgerEntry: {
      create: async ({ data, select }: { data: Partial<FakeEntry>; select?: unknown }) => {
        if (
          data.costLogId != null &&
          entries.some((e) => e.costLogId === data.costLogId && e.part === (data.part ?? 0))
        ) {
          throw uniqueViolation('(costLogId, part)');
        }
        if (
          data.activityKey != null &&
          data.idempotencyKey != null &&
          entries.some(
            (e) =>
              e.orgId === data.orgId &&
              e.activityKey === data.activityKey &&
              e.idempotencyKey === data.idempotencyKey
          )
        ) {
          throw uniqueViolation('(orgId, activityKey, idempotencyKey)');
        }
        if (
          data.reversesEntryId != null &&
          entries.some((e) => e.reversesEntryId === data.reversesEntryId)
        ) {
          throw uniqueViolation('reversesEntryId');
        }
        const entry: FakeEntry = {
          id: nextId('ent'),
          kind: data.kind ?? 'USAGE',
          amountMicros: data.amountMicros ?? 0n,
          balanceAfterMicros: data.balanceAfterMicros ?? 0n,
          movementId: data.movementId ?? '',
          part: data.part ?? 0,
          lotId: data.lotId ?? null,
          settledMicros: data.settledMicros ?? null,
          costLogId: data.costLogId ?? null,
          activityKey: data.activityKey ?? null,
          operation: data.operation ?? null,
          idempotencyKey: data.idempotencyKey ?? null,
          reason: data.reason ?? null,
          reversesEntryId: data.reversesEntryId ?? null,
          priceBookVersionId: data.priceBookVersionId ?? null,
          ruleKey: data.ruleKey ?? null,
          tierKey: data.tierKey ?? null,
          markupBps: data.markupBps ?? null,
          usedFallback: data.usedFallback ?? false,
          lateVersion: data.lateVersion ?? false,
          ownKey: data.ownKey ?? false,
          notCharged: data.notCharged ?? null,
          occurredAt: data.occurredAt ?? created(),
          orgId: data.orgId ?? null,
          createdAt: created(),
        };
        entries.push(entry);
        return entryView(entry, select);
      },
      findUnique: async ({
        where,
        select,
      }: {
        where: { costLogId_part: { costLogId: string; part: number } };
        select?: unknown;
      }) => {
        const { costLogId, part } = where.costLogId_part;
        const entry = entries.find((e) => e.costLogId === costLogId && e.part === part);
        return entry ? entryView(entry, select) : null;
      },
      findFirst: async ({ where, select }: { where?: Where; select?: unknown }) => {
        const entry = entries.find((e) => matches(e as unknown as Record<string, unknown>, where));
        return entry ? entryView(entry, select) : null;
      },
      findMany: async ({ where, select }: { where?: Where; select?: unknown }) =>
        entries
          .filter((e) => matches(e as unknown as Record<string, unknown>, where))
          .sort((a, b) => a.part - b.part)
          .map((e) => entryView(e, select)),
      /** By lot and kind, summing amounts: what a pack's credits read (t-1239). */
      groupBy: async ({ where }: { by: string[]; where?: Where }) => {
        const sums = new Map<string, { lotId: string | null; kind: string; sum: bigint }>();
        for (const e of entries) {
          if (!matches(e as unknown as Record<string, unknown>, where)) continue;
          const key = `${e.lotId ?? ''}|${e.kind}`;
          const known = sums.get(key) ?? { lotId: e.lotId, kind: e.kind, sum: 0n };
          known.sum += e.amountMicros;
          sums.set(key, known);
        }
        return [...sums.values()].map(({ lotId, kind, sum }) => ({
          lotId,
          kind,
          _sum: { amountMicros: sum },
        }));
      },
    },
  };

  /** Order rows by a Prisma-style `orderBy` list of `{ field: 'asc' | 'desc' }`. */
  function ordered<T>(rows: T[], orderBy: unknown): T[] {
    const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : []) as Record<
      string,
      'asc' | 'desc'
    >[];
    return [...rows].sort((a, b) => {
      for (const key of keys) {
        const [field, dir] = Object.entries(key)[0];
        const x = (a as Record<string, unknown>)[field] as Date | string;
        const y = (b as Record<string, unknown>)[field] as Date | string;
        if (x < y) return dir === 'asc' ? -1 : 1;
        if (x > y) return dir === 'asc' ? 1 : -1;
      }
      return 0;
    });
  }

  const failedAiCharge = {
    upsert: async ({
      where,
      create,
      update,
    }: {
      where: { costLogId: string };
      create: Omit<FakeFailedCharge, 'id'>;
      update: Partial<FakeFailedCharge>;
    }) => {
      const existing = failed.find((f) => f.costLogId === where.costLogId);
      if (existing) {
        Object.assign(existing, update);
        return { ...existing };
      }
      const row: FakeFailedCharge = { id: nextId('fail'), ...create };
      failed.push(row);
      return { ...row };
    },
    updateMany: async ({ where, data }: { where: Where; data: Partial<FakeFailedCharge> }) => {
      let count = 0;
      for (const row of failed) {
        if (matches(row as unknown as Record<string, unknown>, where)) {
          Object.assign(row, data);
          count += 1;
        }
      }
      return { count };
    },
    deleteMany: async ({ where }: { where: Where }) => {
      const gone = failed.filter((row) =>
        matches(row as unknown as Record<string, unknown>, where)
      );
      for (const row of gone) failed.splice(failed.indexOf(row), 1);
      return { count: gone.length };
    },
    findMany: async ({
      where,
      select,
      orderBy,
      take,
    }: {
      where?: Where;
      select?: unknown;
      orderBy?: unknown;
      take?: number;
    }) =>
      ordered(
        failed.filter((row) => matches(row as unknown as Record<string, unknown>, where)),
        orderBy
      )
        .slice(0, take ?? failed.length)
        .map((row) => pick(row as unknown as Record<string, unknown>, select)),
    count: async ({ where }: { where?: Where }) =>
      failed.filter((row) => matches(row as unknown as Record<string, unknown>, where)).length,
    groupBy: async ({ where, take }: { where?: Where; take?: number }) => {
      const first = new Map<string, Date>();
      for (const row of failed) {
        if (!matches(row as unknown as Record<string, unknown>, where)) continue;
        const known = first.get(row.orgId);
        if (!known || row.firstFailedAt < known) first.set(row.orgId, row.firstFailedAt);
      }
      return [...first.entries()]
        .sort(([oa, a], [ob, b]) => a.getTime() - b.getTime() || oa.localeCompare(ob))
        .slice(0, take ?? first.size)
        .map(([orgId, firstFailedAt]) => ({ orgId, _min: { firstFailedAt } }));
    },
  };

  const billingPaymentReversal = {
    findMany: async ({
      where,
      select,
      orderBy,
      take,
    }: {
      where?: Where;
      select?: unknown;
      orderBy?: unknown;
      take?: number;
    }) =>
      ordered(
        reversals.filter((row) => matches(row as unknown as Record<string, unknown>, where)),
        orderBy
      )
        .slice(0, take ?? reversals.length)
        .map((row) => pick(row as unknown as Record<string, unknown>, select)),
    findFirst: async ({ where, select }: { where?: Where; select?: unknown }) => {
      const row = reversals.find((r) => matches(r as unknown as Record<string, unknown>, where));
      return row ? pick(row as unknown as Record<string, unknown>, select) : null;
    },
    create: async ({ data, select }: { data: Partial<FakeReversal>; select?: unknown }) => {
      if (reversals.some((r) => r.paymentId === data.paymentId && r.key === data.key)) {
        throw uniqueViolation('(paymentId, key)');
      }
      const at = created();
      const row: FakeReversal = {
        id: nextId('rev'),
        kind: data.kind ?? 'REFUND',
        key: data.key ?? '',
        providerRef: data.providerRef ?? null,
        amountMinor: data.amountMinor ?? 0n,
        currency: data.currency ?? 'gbp',
        reason: data.reason ?? null,
        note: data.note ?? null,
        learnedAt: data.learnedAt ?? at,
        decidedAt: null,
        decidedBy: null,
        decisionReason: null,
        requestedMicros: null,
        removedMicros: null,
        reach: null,
        movementId: null,
        failedAt: null,
        failureSettledAt: null,
        givenBackMicros: null,
        paymentId: data.paymentId ?? '',
        orgId: data.orgId ?? null,
        createdAt: at,
        updatedAt: at,
      };
      reversals.push(row);
      return pick(row as unknown as Record<string, unknown>, select);
    },
    update: async ({ where, data }: { where: { id: string }; data: Partial<FakeReversal> }) => {
      const row = reversals.find((r) => r.id === where.id);
      if (!row) throw new Error('fake ledger: no reversal');
      Object.assign(row, data);
      return { ...row };
    },
    updateMany: async ({ where, data }: { where: Where; data: Partial<FakeReversal> }) => {
      let count = 0;
      for (const row of reversals) {
        if (matches(row as unknown as Record<string, unknown>, where)) {
          Object.assign(row, data);
          count += 1;
        }
      }
      return { count };
    },
    /** By payment, summing what decisions removed and gave back. */
    groupBy: async ({ where }: { by: string[]; where?: Where }) => {
      const sums = new Map<string, { removed: bigint; back: bigint }>();
      for (const row of reversals) {
        if (!matches(row as unknown as Record<string, unknown>, where)) continue;
        const known = sums.get(row.paymentId) ?? { removed: 0n, back: 0n };
        known.removed += row.removedMicros ?? 0n;
        known.back += row.givenBackMicros ?? 0n;
        sums.set(row.paymentId, known);
      }
      return [...sums.entries()].map(([paymentId, { removed, back }]) => ({
        paymentId,
        _sum: { removedMicros: removed, givenBackMicros: back },
      }));
    },
  };

  const client = {
    ...tx,
    $transaction: async <T>(fn: (client: typeof tx) => Promise<T>): Promise<T> => fn(tx),
  };

  /** The three invariants (prepaid-balances.md#the-live-balance), as a test reads them. */
  function invariants(orgId: string) {
    const balance = accounts.get(orgId)?.balanceMicros ?? 0n;
    const mine = entries.filter((e) => e.orgId === orgId);
    const entrySum = mine.reduce((sum, e) => sum + e.amountMicros, 0n);
    const orgLots = lots.filter((l) => l.orgId === orgId);
    const lotRemainder = orgLots.reduce((sum, l) => sum + l.remainingMicros, 0n);
    return {
      balance,
      entrySum,
      lotRemainder,
      anyLotLeft: orgLots.some((l) => l.remainingMicros !== 0n),
      anyLotNegative: orgLots.some((l) => l.remainingMicros < 0n),
    };
  }

  return { client, tx, accounts, lots, entries, failed, reversals, audits, orgs, invariants };
}

export type FakeLedgerDb = ReturnType<typeof createFakeLedgerDb>;
