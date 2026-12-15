/**
 * Unit Tests: the install-org rule for the switch's reads (§132 t-1252)
 *
 * Real tenant context, env mocked. At `single` anyone the guard admitted
 * reads; at `multi` the install org, the system scope and an admin API key
 * do, and a session in a customer's org is refused with the shared-settings
 * reason.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
vi.mock('@/lib/env', () => ({ env: mockEnv }));

import { assertSwitchReadFromInstallOrg } from '@/lib/orchestration/knowledge/embedding-switch/access';
import { APIError } from '@/lib/api/errors';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { runAsOrg } from '@/lib/tenancy/context';
import { SHARED_SETTINGS_REFUSAL_CODE } from '@/lib/tenancy/shared-settings';

const session = { credential: 'session', userId: 'u1' };

beforeEach(() => {
  mockEnv.TENANCY_MODE = 'multi';
});

describe('assertSwitchReadFromInstallOrg', () => {
  it('lets the install org read', async () => {
    await expect(
      runAsOrg(INSTALL_ORG_ID, async () => assertSwitchReadFromInstallOrg(session))
    ).resolves.toBeUndefined();
  });

  it('refuses a session in a customer org with 403 and the shared-settings reason', async () => {
    const err = await runAsOrg('org_b', async () => assertSwitchReadFromInstallOrg(session)).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(APIError);
    expect((err as APIError).status).toBe(403);
    expect((err as APIError).details).toEqual({ reason: SHARED_SETTINGS_REFUSAL_CODE });
  });

  it('refuses a call stack that entered no org at multi', () => {
    expect(() => assertSwitchReadFromInstallOrg({ credential: 'session' })).toThrow(APIError);
  });

  it('lets an admin API key read, which enters no org', () => {
    expect(() => assertSwitchReadFromInstallOrg({ credential: 'api-key' })).not.toThrow();
  });

  it('lets anyone the guard admitted read at single', async () => {
    mockEnv.TENANCY_MODE = 'single';

    await expect(
      runAsOrg('org_b', async () => assertSwitchReadFromInstallOrg(session))
    ).resolves.toBeUndefined();
  });
});
