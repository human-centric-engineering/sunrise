/**
 * Tests: the subject-export sources that report a person's acts on a shared
 * record, one row per act (§125, §121 t-823, §140 t-1136): a waitlist opened
 * or closed, a support grant given or revoked, a subdomain claimed or
 * reviewed. Pins that each act appears only when this person did it, and
 * only once it happened, and that a person who did both acts gets two rows.
 *
 * @see lib/privacy/export-sources.ts
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: {
    waitlistListState: { findMany: vi.fn() },
    orgSupportGrant: { findMany: vi.fn() },
    orgSubdomain: { findMany: vi.fn() },
    orgProblem: { findMany: vi.fn() },
  },
}));

import { prisma } from '@/lib/db/client';
import { SUBJECT_DATA_SOURCES } from '@/lib/privacy/export-sources';

const ME = 'user-me';
const OTHER = 'user-other';
const SUBJECT = { userId: ME, email: 'me@example.test', emailVerified: true };
const D1 = new Date('2026-11-01T00:00:00Z');
const D2 = new Date('2026-11-02T00:00:00Z');
const D3 = new Date('2026-11-03T00:00:00Z');

function source(model: string) {
  const found = SUBJECT_DATA_SOURCES.find((s) => s.model === model);
  if (!found) throw new Error(`no source ${model}`);
  return found;
}

describe('WaitlistListState', () => {
  it('says which way the subject last turned each list', async () => {
    vi.mocked(prisma.waitlistListState.findMany).mockResolvedValue([
      { id: 'a', list: 'beta', open: true, changedAt: D1 },
      { id: 'b', list: 'pro', open: false, changedAt: D2 },
    ] as never);
    expect(await source('WaitlistListState').fetch(SUBJECT)).toEqual([
      { id: 'a', label: 'Opened the beta waitlist', createdAt: D1 },
      { id: 'b', label: 'Closed the pro waitlist', createdAt: D2 },
    ]);
  });
});

describe('OrgSupportGrant', () => {
  it('lists granting and revoking as separate acts, only the subject’s, in date order', async () => {
    vi.mocked(prisma.orgSupportGrant.findMany).mockResolvedValue([
      // Granted and revoked by the subject: two rows.
      {
        id: 'g1',
        createdAt: D1,
        revokedAt: D3,
        grantedById: ME,
        revokedById: ME,
        org: { name: 'Acme' },
      },
      // Granted by someone else, revoked by the subject.
      {
        id: 'g2',
        createdAt: D1,
        revokedAt: D2,
        grantedById: OTHER,
        revokedById: ME,
        org: { name: 'Beta' },
      },
      // Revoked by the subject on record, but with no revocation date: not reported.
      {
        id: 'g3',
        createdAt: D2,
        revokedAt: null,
        grantedById: OTHER,
        revokedById: ME,
        org: { name: 'Gamma' },
      },
    ] as never);
    expect(await source('OrgSupportGrant').fetch(SUBJECT)).toEqual([
      { id: 'g1:granted', label: 'Granted support access to Acme', createdAt: D1 },
      { id: 'g2:revoked', label: 'Revoked support access to Beta', createdAt: D2 },
      { id: 'g1:revoked', label: 'Revoked support access to Acme', createdAt: D3 },
    ]);
  });
});

describe('OrgSubdomain', () => {
  it('lists claiming and reviewing as separate acts, only the subject’s, once reviewed', async () => {
    vi.mocked(prisma.orgSubdomain.findMany).mockResolvedValue([
      {
        id: 's1',
        name: 'acme',
        createdAt: D1,
        reviewedAt: D3,
        claimedById: ME,
        reviewedById: ME,
        org: { name: 'Acme' },
      },
      {
        id: 's2',
        name: 'beta',
        createdAt: D1,
        reviewedAt: D2,
        claimedById: OTHER,
        reviewedById: ME,
        org: { name: 'Beta' },
      },
      {
        id: 's3',
        name: 'gamma',
        createdAt: D2,
        reviewedAt: null,
        claimedById: OTHER,
        reviewedById: ME,
        org: { name: 'Gamma' },
      },
    ] as never);
    expect(await source('OrgSubdomain').fetch(SUBJECT)).toEqual([
      { id: 's1:claimed', label: 'Claimed the subdomain acme for Acme', createdAt: D1 },
      { id: 's2:reviewed', label: 'Reviewed the subdomain beta for Beta', createdAt: D2 },
      { id: 's1:reviewed', label: 'Reviewed the subdomain acme for Acme', createdAt: D3 },
    ]);
  });
});

describe('OrgProblem', () => {
  it('gives the subject the reference, when and which org, and nothing the server log holds', async () => {
    vi.mocked(prisma.orgProblem.findMany).mockResolvedValue([
      {
        id: 'p1',
        reference: 'K7QM-3XTP',
        code: 'CHAT_FAILED',
        createdAt: D1,
        org: { name: 'Acme' },
      },
    ] as never);
    expect(await source('OrgProblem').fetch(SUBJECT)).toEqual([
      { id: 'p1', label: 'Failure K7QM-3XTP (CHAT_FAILED) in Acme', createdAt: D1 },
    ]);
    const [args] = vi.mocked(prisma.orgProblem.findMany).mock.calls[0];
    expect(args?.where).toEqual({ userId: ME });
    expect(args?.select).not.toHaveProperty('requestId');
  });
});
