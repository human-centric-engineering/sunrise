/**
 * Tests: app/sunrise-host-not-found/page.tsx — where the proxy rewrites a
 * page request on a host that names no org (§140 t-1138). It must render the
 * app's not-found page, so it calls `notFound()` and renders nothing itself.
 */
import { describe, expect, it, vi } from 'vitest';

const navigation = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  }),
}));
vi.mock('next/navigation', () => navigation);

import HostNotFoundPage, { metadata } from '@/app/sunrise-host-not-found/page';
import { HOST_NOT_FOUND_PATH } from '@/lib/tenancy/host-proxy';

describe('the host-not-found route', () => {
  it('calls notFound(), so the app’s not-found page answers with a 404', () => {
    expect(() => HostNotFoundPage()).toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    expect(navigation.notFound).toHaveBeenCalledTimes(1);
  });

  it('is kept out of search indexes', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
  });

  it('is the path the proxy rewrites to', () => {
    expect(HOST_NOT_FOUND_PATH).toBe('/sunrise-host-not-found');
  });
});
