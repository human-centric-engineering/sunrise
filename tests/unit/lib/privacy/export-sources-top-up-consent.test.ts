/**
 * Tests: what a data subject receives about the top-up consents they gave
 * (§144 t-1218): each one whole, with the org it was for, its amounts as
 * decimal strings so the bundle serialises (review round 1: a raw `bigint`
 * made `Response.json` throw and the export answer 500).
 *
 * @see lib/privacy/export-sources.ts — the `TopUpConsent` source
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: { topUpConsent: { findMany: vi.fn() } },
}));

import { prisma } from '@/lib/db/client';
import { SUBJECT_DATA_SOURCES } from '@/lib/privacy/export-sources';

const source = SUBJECT_DATA_SOURCES.find((s) => s.model === 'TopUpConsent');

describe('the TopUpConsent subject-export source', () => {
  it('reads the subject’s own consents with their org, amounts as decimal strings', async () => {
    const agreedAt = new Date('2026-12-07T12:00:00Z');
    vi.mocked(prisma.topUpConsent.findMany).mockResolvedValue([
      {
        id: 'c1',
        text: 'The terms',
        locale: 'en',
        thresholdMicros: 5_000_000n,
        packKey: 'starter',
        currency: 'gbp',
        priceMinor: 1000n,
        monthlyMaximumMinor: 2000n,
        maximumIncludesTax: true,
        priceBookVersionId: 'v1',
        agreedAt,
        endedAt: null,
        userId: 'user-1',
        orgId: 'org-1',
        org: { id: 'org-1', slug: 'acme', name: 'Acme' },
      },
    ] as never);

    expect(source?.disposition).toBe('export');
    const rows = await source!.fetch({ userId: 'user-1', email: 'a@b.c', emailVerified: true });

    expect(prisma.topUpConsent.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      include: { org: { select: { id: true, slug: true, name: true } } },
      orderBy: { agreedAt: 'asc' },
    });
    expect(rows).toEqual([
      expect.objectContaining({
        id: 'c1',
        thresholdMicros: '5000000',
        priceMinor: '1000',
        monthlyMaximumMinor: '2000',
        agreedAt,
        org: { id: 'org-1', slug: 'acme', name: 'Acme' },
      }),
    ]);
    expect(() => JSON.stringify(rows)).not.toThrow();
  });
});
