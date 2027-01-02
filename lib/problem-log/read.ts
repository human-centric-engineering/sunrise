/**
 * Reading the problem log (sunrise#1560, t-1269).
 *
 * Two readers, and nothing else may read the table:
 *
 * - {@link listProblems}: the current org's own entries, for its admins. It
 *   never returns the request id, which leads to the server's log and is for
 *   whoever runs the install. A fork's own page or route calls this after its
 *   own admission.
 * - {@link findProblemsByReference}: one reference, across every org, for
 *   platform staff only. It gives the org, the time and the request id.
 *
 * @see .context/errors/problem-log.md
 */

import type { Prisma } from '@prisma/client';

import { prisma } from '@/lib/db/client';
import {
  describeProblemArea,
  describeProblemCode,
  type RelatedRecord,
} from '@/lib/problem-log/registry';
import { requireOrgId, runAsSystem } from '@/lib/tenancy/context';

/** One entry, as an org's admins read it. */
export interface ProblemRecord {
  id: string;
  /** What the person was shown. Not unique: the same fault on a page repeats it. */
  reference: string;
  area: { key: string; label: string };
  code: string;
  /** Plain words for the code, from the app's list or Sunrise's. */
  message: string;
  createdAt: Date;
  /** Who was signed in. `null` for nobody, a job, or someone since erased. */
  person: { id: string; name: string | null } | null;
  related: RelatedRecord | null;
}

/** An entry as platform staff find it. */
export interface StaffProblemRecord {
  id: string;
  reference: string;
  org: { id: string; name: string; slug: string };
  area: { key: string; label: string };
  code: string;
  message: string;
  createdAt: Date;
  /** Find the server's log lines by this. `null` when the failure had none. */
  requestId: string | null;
}

/** Narrowing the list. Every filter only narrows; none can reach another org. */
export interface ProblemListOptions {
  page: number;
  limit: number;
  area?: string;
  code?: string;
  userId?: string;
  reference?: string;
  /** At or after. */
  from?: Date;
  /** Before. */
  to?: Date;
}

const NEWEST_FIRST: Prisma.OrgProblemOrderByWithRelationInput[] = [
  { createdAt: 'desc' },
  { id: 'desc' },
];

/**
 * The current org's entries, newest first. Throws outside an org, and in the
 * system scope: there is no asking for every org's.
 */
export async function listProblems(
  options: ProblemListOptions
): Promise<{ problems: ProblemRecord[]; total: number }> {
  const { page, limit, area, code, userId, reference, from, to } = options;
  const where: Prisma.OrgProblemWhereInput = {
    // Said outright, not left to row isolation, which a single-org install runs without.
    orgId: requireOrgId(),
    area,
    code,
    userId,
    reference,
    createdAt: { gte: from, lt: to },
  };
  const [rows, total] = await Promise.all([
    prisma.orgProblem.findMany({
      where,
      orderBy: NEWEST_FIRST,
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        reference: true,
        area: true,
        code: true,
        createdAt: true,
        relatedKind: true,
        relatedId: true,
        user: { select: { id: true, name: true } },
      },
    }),
    prisma.orgProblem.count({ where }),
  ]);
  const problems = rows.map((row) => ({
    id: row.id,
    reference: row.reference,
    area: describeProblemArea(row.area),
    code: row.code,
    message: describeProblemCode(row.code),
    createdAt: row.createdAt,
    person: row.user,
    related:
      row.relatedKind !== null && row.relatedId !== null
        ? { kind: row.relatedKind, id: row.relatedId }
        : null,
  }));
  return { problems, total };
}

/**
 * Every entry under one reference, whichever org it is in, newest first. The
 * caller must have admitted platform staff, and nobody else.
 */
export async function findProblemsByReference(options: {
  reference: string;
  page: number;
  limit: number;
}): Promise<{ problems: StaffProblemRecord[]; total: number }> {
  const { reference, page, limit } = options;
  return runAsSystem('problem-log: staff look up a reference in every org', async () => {
    const [rows, total] = await Promise.all([
      prisma.orgProblem.findMany({
        where: { reference },
        orderBy: NEWEST_FIRST,
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          reference: true,
          area: true,
          code: true,
          createdAt: true,
          requestId: true,
          org: { select: { id: true, name: true, slug: true } },
        },
      }),
      prisma.orgProblem.count({ where: { reference } }),
    ]);
    const problems = rows.map(({ area, ...row }) => ({
      ...row,
      area: describeProblemArea(area),
      message: describeProblemCode(row.code),
    }));
    return { problems, total };
  });
}
