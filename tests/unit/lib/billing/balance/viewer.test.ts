/**
 * Unit Tests: lib/billing/balance/viewer.ts (§144 t-1219)
 *
 * `assertMayChangeBilling` is mocked (its rules are pinned in the org-access
 * tests); the real `ForbiddenError` and `ConflictError` stand for its
 * refusals. Pins: only its refusals mean "no", any other failure is thrown on,
 * and the consent's agreer is looked up by id and nulled when there is none.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import { ConflictError, ForbiddenError } from '@/lib/api/errors';
import type { AuthenticatedSession } from '@/lib/auth/guards';

const mockAssert = vi.hoisted(() => vi.fn());
vi.mock('@/lib/billing/org-access', () => ({ assertMayChangeBilling: mockAssert }));

const mockPrisma = vi.hoisted(() => ({ user: { findUnique: vi.fn() } }));
vi.mock('@/lib/db/client', () => ({ prisma: mockPrisma }));

import { consentAgreedBy, viewerMayChangeBilling } from '@/lib/billing/balance/viewer';

const SESSION = { user: { id: 'u1' } } as unknown as AuthenticatedSession;
const ORG = 'cmorg000000000000000other';

beforeEach(() => {
  vi.clearAllMocks();
  mockAssert.mockReturnValue(undefined);
});

describe('viewerMayChangeBilling', () => {
  it('is true when the policy’s check passes, asked about this session and org', () => {
    expect(viewerMayChangeBilling(SESSION, ORG)).toBe(true);
    expect(mockAssert).toHaveBeenCalledWith(SESSION, ORG);
  });

  it('is false when the check refuses with a ForbiddenError', () => {
    mockAssert.mockImplementation(() => {
      throw new ForbiddenError('not yours');
    });

    expect(viewerMayChangeBilling(SESSION, ORG)).toBe(false);
  });

  it('is false when the check refuses with a ConflictError (a support session, the install org)', () => {
    mockAssert.mockImplementation(() => {
      throw new ConflictError('not from here');
    });

    expect(viewerMayChangeBilling(SESSION, ORG)).toBe(false);
  });

  it('throws on any other failure, rather than showing a read-only page for a fault', () => {
    const fault = new Error('policy exploded');
    mockAssert.mockImplementation(() => {
      throw fault;
    });

    expect(() => viewerMayChangeBilling(SESSION, ORG)).toThrow(fault);
  });
});

describe('consentAgreedBy', () => {
  it('answers null for no consent, without reading a user', async () => {
    expect(await consentAgreedBy(null)).toBeNull();
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('answers the name of the user, asking only for the name', async () => {
    mockPrisma.user.findUnique.mockResolvedValue({ name: 'Priya Nair' });

    expect(await consentAgreedBy('user_priya')).toBe('Priya Nair');
    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user_priya' },
      select: { name: true },
    });
  });

  it('answers null when the account has been erased since', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(null);

    expect(await consentAgreedBy('user_gone')).toBeNull();
  });
});
