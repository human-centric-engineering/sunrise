/**
 * An in-memory `org_problem` table for tests: enough of Prisma's API that the
 * filters the code asks for are applied, so a missing one shows up as a row
 * that should not be there.
 */

export interface ProblemRow {
  id: string;
  orgId: string;
  reference: string;
  area: string;
  code: string;
  userId: string | null;
  relatedKind: string | null;
  relatedId: string | null;
  requestId: string | null;
  createdAt: Date;
}

interface Where {
  id?: string | { in: string[] };
  createdAt?: { gte?: Date; lt?: Date };
  [column: string]: unknown;
}

export function problemRow(over: Partial<ProblemRow> & Pick<ProblemRow, 'id'>): ProblemRow {
  return {
    orgId: 'install',
    reference: 'K7QM-3XTP',
    area: 'requests',
    code: 'REQUEST_FAILED',
    userId: null,
    relatedKind: null,
    relatedId: null,
    requestId: null,
    createdAt: new Date(),
    ...over,
  };
}

function matches(row: ProblemRow, { createdAt, id, ...rest }: Where = {}): boolean {
  if (typeof id === 'string' && row.id !== id) return false;
  if (typeof id === 'object' && !id.in.includes(row.id)) return false;
  if (createdAt?.gte && row.createdAt < createdAt.gte) return false;
  if (createdAt?.lt && row.createdAt >= createdAt.lt) return false;
  return Object.entries(rest).every(
    ([column, value]) => value === undefined || row[column as keyof ProblemRow] === value
  );
}

interface Query {
  where?: Where;
  skip?: number;
  take?: number;
  orderBy?: unknown;
  select?: Record<string, unknown>;
}

export function createProblemStore() {
  const rows: ProblemRow[] = [];
  const names: Record<string, string> = {};

  /** Only the columns asked for, so a test sees what a caller could. */
  function pick(row: ProblemRow, select?: Record<string, unknown>): Record<string, unknown> {
    if (!select) return { ...row };
    const out: Record<string, unknown> = {};
    for (const column of Object.keys(select)) {
      if (column === 'user') {
        out.user = row.userId ? { id: row.userId, name: names[row.userId] ?? null } : null;
      } else if (column === 'org') {
        out.org = { id: row.orgId, name: `Org ${row.orgId}`, slug: row.orgId };
      } else {
        out[column] = row[column as keyof ProblemRow];
      }
    }
    return out;
  }

  const orgProblem = {
    findMany: ({ where, skip = 0, take, orderBy, select }: Query) => {
      const oldestFirst = JSON.stringify(orderBy ?? '').includes('asc');
      const found = rows
        .filter((row) => matches(row, where))
        .sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) * (oldestFirst ? 1 : -1));
      const page = found.slice(skip, take === undefined ? undefined : skip + take);
      return Promise.resolve(page.map((row) => pick(row, select)));
    },
    findFirst: ({ where, select }: Query) => {
      const row = rows.find((one) => matches(one, where));
      return Promise.resolve(row ? pick(row, select) : null);
    },
    count: ({ where, take }: Query = {}) =>
      Promise.resolve(rows.filter((row) => matches(row, where)).slice(0, take).length),
    create: ({ data }: { data: Omit<ProblemRow, 'id'> }) => {
      const row = { id: `p${rows.length + 1}`, ...data };
      rows.push(row);
      return Promise.resolve({ id: row.id });
    },
    updateMany: ({ where, data }: { where: Where; data: Partial<ProblemRow> }) => {
      const found = rows.filter((row) => matches(row, where));
      for (const row of found) Object.assign(row, data);
      return Promise.resolve({ count: found.length });
    },
    deleteMany: ({ where }: Query) => {
      const kept = rows.filter((row) => !matches(row, where));
      const count = rows.length - kept.length;
      rows.splice(0, rows.length, ...kept);
      return Promise.resolve({ count });
    },
  };

  return { rows, names, orgProblem };
}
