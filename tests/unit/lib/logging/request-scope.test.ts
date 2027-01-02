/**
 * @see lib/logging/request-scope.ts
 */

import { describe, expect, it, vi } from 'vitest';

import { recordFailure, type CapturedFailure } from '@/lib/errors/failure';
import { runInRequestScope, setRequestOrg, setRequestUser } from '@/lib/logging/request-scope';

vi.mock('@/lib/logging', () => ({ logger: { error: vi.fn() } }));

const store = globalThis as unknown as {
  sunriseRequestScope: { getStore(): { userId?: string } | undefined };
};
const currentUser = () => store.sunriseRequestScope.getStore()?.userId;

describe('setRequestUser', () => {
  it('is seen by the rest of its own request, and by no other running beside it', async () => {
    const seen = (userId: string) =>
      runInRequestScope(new Request('http://x.test'), async () => {
        await Promise.resolve();
        setRequestUser(userId);
        await new Promise((resolve) => setTimeout(resolve, 1));
        return currentUser();
      });
    await expect(Promise.all([seen('ada'), seen('bob')])).resolves.toEqual(['ada', 'bob']);
    expect(currentUser()).toBeUndefined();
  });

  it('does nothing outside a request, where a failure is then nobody’s', () => {
    const capture = vi.fn((_failure: CapturedFailure) => undefined);
    vi.stubGlobal('sunriseCaptureFailure', capture);
    setRequestUser('ada');
    setRequestOrg('org-a');
    recordFailure('A job failed');
    vi.unstubAllGlobals();
    expect(currentUser()).toBeUndefined();
    expect(capture).toHaveBeenCalledOnce();
  });
});
