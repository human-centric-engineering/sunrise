/**
 * Tests: what a data subject receives about the price book versions they
 * published (§144 t-1215): that they published each one, and when. Never the
 * prices: the version is the operator's price list, not theirs.
 *
 * @see lib/privacy/export-sources.ts — the `PriceBookVersion` source
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: { priceBookVersion: { findMany: vi.fn() } },
}));

import { prisma } from '@/lib/db/client';
import { SUBJECT_DATA_SOURCES } from '@/lib/privacy/export-sources';

const source = SUBJECT_DATA_SOURCES.find((s) => s.model === 'PriceBookVersion');

describe('the PriceBookVersion subject-export source', () => {
  it('is an attribution keyed on the publisher, and asks for no content', async () => {
    const publishedAt = new Date('2027-01-01T00:00:00Z');
    const createdAt = new Date('2026-12-20T00:00:00Z');
    vi.mocked(prisma.priceBookVersion.findMany).mockResolvedValue([
      { id: 'v1', number: 1, publishedAt, createdAt },
      // A row the trigger would never let lose its number or date: still labelled, never dropped.
      { id: 'v2', number: null, publishedAt: null, createdAt },
    ] as never);

    expect(source?.disposition).toBe('attribution');
    const rows = await source!.fetch({ userId: 'user-1', email: 'a@b.c', emailVerified: true });

    const [args] = vi.mocked(prisma.priceBookVersion.findMany).mock.calls[0] as [
      { where: unknown; select: Record<string, unknown> },
    ];
    expect(args.where).toEqual({ publishedById: 'user-1' });
    expect(Object.keys(args.select).sort()).toEqual(['createdAt', 'id', 'number', 'publishedAt']);
    expect(rows).toEqual([
      { id: 'v1', label: 'Published price list version 1', createdAt: publishedAt },
      { id: 'v2', label: 'Published price list version ?', createdAt },
    ]);
  });
});
