/**
 * loadAdminBanners — runs the app's admin banners for the admin layout
 * (Sunrise Issue #1360).
 *
 * The owner's ruling is that the layout catches a banner that throws, logs it
 * and leaves it out, so one app strip cannot take every admin page down. These
 * tests pin that, the order, the "nothing to say" cases, and that the banners
 * run at once rather than one after another.
 *
 * @see lib/admin-banners/load.ts
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { loadAdminBanners } from '@/lib/admin-banners/load';
import type { AdminBanner } from '@/lib/admin-banners/types';
import { logger } from '@/lib/logging';

describe('loadAdminBanners', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns nothing for the list as it ships: empty', async () => {
    await expect(loadAdminBanners()).resolves.toEqual([]);
  });

  it('keeps the list order, for sync and async banners alike', async () => {
    const banners: AdminBanner[] = [
      { id: 'slow', render: () => new Promise((resolve) => setTimeout(() => resolve('A'), 10)) },
      { id: 'sync', render: () => 'B' },
      { id: 'async', render: () => Promise.resolve('C') },
    ];

    const loaded = await loadAdminBanners(banners);

    expect(loaded).toEqual([
      { id: 'slow', node: 'A' },
      { id: 'sync', node: 'B' },
      { id: 'async', node: 'C' },
    ]);
  });

  it('leaves out a banner with nothing to say', async () => {
    const banners: AdminBanner[] = [
      { id: 'null', render: () => null },
      { id: 'undefined', render: () => undefined },
      { id: 'false', render: () => false },
      { id: 'zero', render: () => 0 },
      { id: 'shown', render: () => 'shown' },
    ];

    const loaded = await loadAdminBanners(banners);

    // 0 is something React draws, so it is not "nothing to say".
    expect(loaded.map((b) => b.id)).toEqual(['zero', 'shown']);
  });

  it('logs and leaves out a banner that throws, and still shows the others', async () => {
    const boom = new Error('subscription row missing');
    const banners: AdminBanner[] = [
      { id: 'before', render: () => 'before' },
      {
        id: 'trial',
        render: () => {
          throw boom;
        },
      },
      { id: 'after', render: () => 'after' },
    ];

    const loaded = await loadAdminBanners(banners);

    expect(loaded.map((b) => b.id)).toEqual(['before', 'after']);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), boom, { bannerId: 'trial' });
  });

  it('logs and leaves out a banner whose render rejects', async () => {
    const boom = new Error('db down');
    const banners: AdminBanner[] = [
      { id: 'overdue', render: () => Promise.reject(boom) },
      { id: 'kept', render: () => 'kept' },
    ];

    const loaded = await loadAdminBanners(banners);

    expect(loaded).toEqual([{ id: 'kept', node: 'kept' }]);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), boom, { bannerId: 'overdue' });
  });

  it('starts every banner before any of them finishes', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const banners: AdminBanner[] = ['a', 'b'].map((id) => ({
      id,
      render: async () => {
        started.push(id);
        await gate;
        return id;
      },
    }));

    const loading = loadAdminBanners(banners);
    // Both have started while the first is still waiting on the gate.
    await Promise.resolve();
    expect(started).toEqual(['a', 'b']);

    release();
    await expect(loading).resolves.toEqual([
      { id: 'a', node: 'a' },
      { id: 'b', node: 'b' },
    ]);
  });
});
