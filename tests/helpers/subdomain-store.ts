/**
 * An in-memory stand-in for the three subdomain delegates and `org`, for
 * `lib/tenancy/subdomains.ts` tests (§140 t-1136).
 *
 * The rules under test read and write rows: which name is primary, which
 * hold is the org's, which live name is oldest. A delegate double that only
 * returns canned values would let those tests pass whatever the code asked
 * for, so this keeps real rows, answers the `where` shapes the module uses,
 * and enforces the unique indexes the way Postgres does, with the P2002 the
 * driver adapter raises (constraint named by index). `$transaction` runs the
 * callback against the same store, so a refusal thrown inside it leaves the
 * writes made before it in place: tests assert on refusals before any write,
 * as the module orders them.
 */

import { Prisma } from '@prisma/client';

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;
type Order = Record<string, unknown>;

function comparable(value: unknown): number | string {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' || typeof value === 'string') return value;
  return '';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !(value instanceof Date);
}

function matches(row: Row, where: Where | undefined): boolean {
  for (const [key, condition] of Object.entries(where ?? {})) {
    if (key === 'OR' && Array.isArray(condition)) {
      if (!condition.some((w: Where) => matches(row, w))) return false;
      continue;
    }
    if (isObject(condition)) {
      if ('not' in condition && row[key] === condition.not) return false;
      if ('gt' in condition && !(comparable(row[key]) > comparable(condition.gt))) return false;
      if ('in' in condition && !(condition.in as unknown[]).includes(row[key])) return false;
      continue;
    }
    if (row[key] !== condition) return false;
  }
  return true;
}

function sortRows(rows: Row[], orderBy: Order | Order[] | undefined): Row[] {
  const orders = orderBy === undefined ? [] : Array.isArray(orderBy) ? orderBy : [orderBy];
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      for (const [field, spec] of Object.entries(order)) {
        const direction = isObject(spec) ? spec.sort : spec;
        const nullsLast = isObject(spec) && spec.nulls === 'last';
        const av = a[field];
        const bv = b[field];
        if (av === bv) continue;
        if (av === null || av === undefined) return nullsLast ? 1 : -1;
        if (bv === null || bv === undefined) return nullsLast ? -1 : 1;
        const diff = comparable(av) < comparable(bv) ? -1 : 1;
        return direction === 'desc' ? -diff : diff;
      }
    }
    return 0;
  });
}

function uniqueViolation(model: string, index: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`Unique constraint failed on ${index}`, {
    code: 'P2002',
    clientVersion: 'test',
    meta: { modelName: model, driverAdapterError: { cause: { constraint: { index } } } },
  });
}

interface DelegateSpec {
  model: string;
  /** Unique columns and their index names. A null value is never a clash. */
  uniques: ReadonlyArray<{ field: string; index: string }>;
  defaults: () => Row;
  /** Relations each read adds to a row. */
  decorate?: (row: Row) => Row;
}

let nextId = 1;

function makeDelegate(rows: Row[], spec: DelegateSpec) {
  const out = (row: Row): Row => (spec.decorate ? spec.decorate({ ...row }) : { ...row });
  const assertUnique = (candidate: Row, except: Row | null): void => {
    for (const { field, index } of spec.uniques) {
      const value = candidate[field];
      if (value === null || value === undefined) continue;
      if (rows.some((r) => r !== except && r[field] === value)) {
        throw uniqueViolation(spec.model, index);
      }
    }
  };
  const write = (row: Row, data: Row): Row => {
    const next = { ...row, ...data, updatedAt: new Date() };
    assertUnique(next, row);
    Object.assign(row, next);
    return row;
  };
  return {
    findUnique: async ({ where }: { where: Where }) => {
      const row = rows.find((r) => matches(r, where));
      return row ? out(row) : null;
    },
    findFirst: async ({ where, orderBy }: { where?: Where; orderBy?: Order | Order[] }) => {
      const row = sortRows(
        rows.filter((r) => matches(r, where)),
        orderBy
      )[0];
      return row ? out(row) : null;
    },
    findMany: async ({
      where,
      orderBy,
      skip,
      take,
    }: { where?: Where; orderBy?: Order | Order[]; skip?: number; take?: number } = {}) => {
      const sorted = sortRows(
        rows.filter((r) => matches(r, where)),
        orderBy
      );
      return sorted.slice(skip ?? 0, take === undefined ? undefined : (skip ?? 0) + take).map(out);
    },
    count: async ({ where }: { where?: Where } = {}) =>
      rows.filter((r) => matches(r, where)).length,
    create: async ({ data }: { data: Row }) => {
      const row: Row = {
        id: `cmrow${String(nextId++).padStart(20, '0')}`,
        ...spec.defaults(),
        ...data,
      };
      assertUnique(row, null);
      rows.push(row);
      return out(row);
    },
    update: async ({ where, data }: { where: Where; data: Row }) => {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error(`${spec.model}.update: no row`);
      return out(write(row, data));
    },
    updateMany: async ({ where, data }: { where?: Where; data: Row }) => {
      const hit = rows.filter((r) => matches(r, where));
      for (const row of hit) write(row, data);
      return { count: hit.length };
    },
    delete: async ({ where }: { where: Where }) => {
      const index = rows.findIndex((r) => matches(r, where));
      if (index < 0) throw new Error(`${spec.model}.delete: no row`);
      const [row] = rows.splice(index, 1);
      return out(row);
    },
    deleteMany: async ({ where }: { where?: Where } = {}) => {
      const keep = rows.filter((r) => !matches(r, where));
      const count = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count };
    },
    upsert: async ({ where, create, update }: { where: Where; create: Row; update: Row }) => {
      const row = rows.find((r) => matches(r, where));
      if (row) return out(write(row, update));
      const created: Row = {
        id: `cmrow${String(nextId++).padStart(20, '0')}`,
        ...spec.defaults(),
        ...create,
      };
      assertUnique(created, null);
      rows.push(created);
      return out(created);
    },
  };
}

/** The store's rows, for a test to seed and assert on. */
export interface SubdomainStoreRows {
  orgs: Row[];
  subdomains: Row[];
  holds: Row[];
  blocked: Row[];
}

/** A fresh store and a `prisma` double over it. */
export function createSubdomainStore() {
  const rows: SubdomainStoreRows = { orgs: [], subdomains: [], holds: [], blocked: [] };
  const orgOf = (id: unknown) => {
    const org = rows.orgs.find((o) => o.id === id);
    return org ? { id: org.id, name: org.name, slug: org.slug } : null;
  };
  const prisma = {
    org: makeDelegate(rows.orgs, {
      model: 'Org',
      uniques: [{ field: 'slug', index: 'org_slug_key' }],
      defaults: () => ({ settings: null, status: 'ACTIVE' }),
    }),
    orgSubdomain: makeDelegate(rows.subdomains, {
      model: 'OrgSubdomain',
      uniques: [
        { field: 'name', index: 'org_subdomain_name_key' },
        { field: 'primaryOrgId', index: 'org_subdomain_primaryOrgId_key' },
      ],
      defaults: () => ({
        status: 'LIVE',
        primaryOrgId: null,
        liveAt: null,
        claimedById: null,
        reviewedById: null,
        reviewedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      decorate: (row) => ({ ...row, claimedBy: null, org: orgOf(row.orgId) }),
    }),
    orgSubdomainHold: makeDelegate(rows.holds, {
      model: 'OrgSubdomainHold',
      uniques: [{ field: 'name', index: 'org_subdomain_hold_name_key' }],
      defaults: () => ({ orgId: null, revoked: false, createdAt: new Date() }),
    }),
    orgSubdomainBlockedName: makeDelegate(rows.blocked, {
      model: 'OrgSubdomainBlockedName',
      uniques: [{ field: 'name', index: 'org_subdomain_blocked_name_name_key' }],
      defaults: () => ({ blockedById: null, createdAt: new Date() }),
      decorate: (row) => ({ ...row, blockedBy: null }),
    }),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(prisma),
  };
  return { rows, prisma };
}

/** An org row, with its `subdomains` limit when given. */
export function orgRow(id: string, options: { subdomainsLimit?: number } = {}): Row {
  return {
    id,
    slug: id,
    name: `Org ${id}`,
    status: 'ACTIVE',
    settings:
      options.subdomainsLimit === undefined
        ? null
        : { quotas: { meters: { subdomains: options.subdomainsLimit } } },
  };
}
