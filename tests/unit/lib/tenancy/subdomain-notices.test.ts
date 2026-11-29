/**
 * Tests: lib/tenancy/subdomain-notices.ts — telling an org's owners their
 * primary subdomain was taken away (§140 t-1136)
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@react-email/render';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: log }));

const mockSendEmail = vi.hoisted(() => vi.fn());
vi.mock('@/lib/email/send', () => ({ sendEmail: mockSendEmail }));
vi.mock('@/lib/email/locale', () => ({
  emailLocaleForUser: vi.fn(async () => ({ locale: 'en', timeZone: 'UTC' })),
}));

const db = vi.hoisted(() => ({
  org: { findUnique: vi.fn() },
  orgMembership: { findMany: vi.fn() },
}));
vi.mock('@/lib/db/client', () => ({ prisma: db }));

import { emailOwnersPrimaryRemoved } from '@/lib/tenancy/subdomain-notices';

const ORG = 'cmorg000000000000000other';
const REMOVED = { subdomainId: 'cmsub0000000000000000prime', orgId: ORG, name: 'acme' };

beforeEach(() => {
  vi.clearAllMocks();
  db.org.findUnique.mockResolvedValue({ name: 'Acme Ltd' });
  db.orgMembership.findMany.mockResolvedValue([
    { user: { id: 'u1', email: 'one@acme.test' } },
    { user: { id: 'u2', email: 'two@acme.test' } },
  ]);
  mockSendEmail.mockResolvedValue({ success: true });
});

describe('emailOwnersPrimaryRemoved', () => {
  it('emails each owner once, naming the name that went and the new primary', async () => {
    await emailOwnersPrimaryRemoved({ ...REMOVED, newPrimary: 'acme-two' });

    expect(db.orgMembership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orgId: ORG, role: 'OWNER' } })
    );
    expect(mockSendEmail.mock.calls.map(([o]) => [o.to, o.idempotencyKey])).toEqual([
      ['one@acme.test', `subdomain-primary-removed:${REMOVED.subdomainId}:u1`],
      ['two@acme.test', `subdomain-primary-removed:${REMOVED.subdomainId}:u2`],
    ]);
    const [{ subject, react }] = mockSendEmail.mock.calls[0];
    expect(subject).toBe('Acme Ltd: your primary subdomain acme was removed');
    const text = await render(react, { plainText: true });
    expect(text).toContain('acme-two is now your primary subdomain');
  });

  it('says links fall back to the platform when no live name is left', async () => {
    await emailOwnersPrimaryRemoved({ ...REMOVED, newPrimary: null });
    const text = await render(mockSendEmail.mock.calls[0][0].react, { plainText: true });
    expect(text).toContain("the platform's own address");
    expect(text).not.toContain('is now your primary');
  });

  it('throws when a send fails, after trying every owner', async () => {
    mockSendEmail.mockResolvedValueOnce({ success: false });
    await expect(emailOwnersPrimaryRemoved({ ...REMOVED, newPrimary: null })).rejects.toThrow(
      '1 owner'
    );
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it('emails nobody, and logs, for an org with no owner', async () => {
    db.orgMembership.findMany.mockResolvedValue([]);
    await emailOwnersPrimaryRemoved({ ...REMOVED, newPrimary: null });
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no owner'), { orgId: ORG });
  });
});
