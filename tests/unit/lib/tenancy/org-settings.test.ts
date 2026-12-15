/**
 * Tests: the platform's slice of `Org.settings` (§108 t-713)
 *
 * The two halves that matter are asymmetric, and the tests say so:
 *
 * - **Reading** is per key. A window that cannot be read is absent, which the
 *   vocabulary already reads as "inherit the global one" — the whole slice is
 *   never discarded over one bad key, because that would silently shorten
 *   every other window an org had asked to lengthen.
 * - **Writing** replaces the `retention` slice and preserves everything else
 *   in the column, which is what a fork keeping its own org config there is
 *   relying on.
 *
 * @see lib/tenancy/org-settings.ts
 * @see lib/validations/tenancy.ts
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Prisma } from '@prisma/client';

const mockLogger = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

const mockFindUnique = vi.hoisted(() => vi.fn());
vi.mock('@/lib/db/client', () => ({
  prisma: { org: { findUnique: mockFindUnique } },
}));

import {
  ORG_ENTITLEMENTS_KEY,
  ORG_PLATFORM_AGENTS_KEY,
  ORG_QUOTAS_KEY,
  ORG_RETENTION_KEY,
  applyOrgSettingsPatch,
  loadOrgEntitlements,
  loadOrgMeterLimits,
  loadOrgQuotas,
  readOrgEntitlements,
  readOrgMeterLimits,
  writeOrgMeterLimits,
  writeOrgEntitlements,
  loadOrgRetention,
  loadPlatformAgentsMarker,
  readOrgRetention,
  isSettingsWriteConflict,
  readOrgLocale,
  readOrgPrivacy,
  writeOrgLocale,
  salvageOrgPrivacy,
  readOrgProviderPolicy,
  readOrgQuotas,
  readPlatformAgentsMarker,
  writeOrgPrivacy,
  writeOrgPrivacyServices,
  writeOrgProviderPolicy,
  writeOrgQuotas,
  writePlatformAgentsMarker,
  updateOrgQuotas,
  readOrgSignupPlan,
  restoreOrgSignupPlan,
  takeOrgSignupPlan,
} from '@/lib/tenancy/org-settings';

const ORG_A = 'cmorg00000000000000000orga';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('readOrgRetention', () => {
  it('reads the windows an org has set, keeping an explicit null as "forever"', () => {
    const slice = readOrgRetention({
      retention: { executionRetentionDays: 365, costLogRetentionDays: null },
    });

    expect(slice).toEqual({ executionRetentionDays: 365, costLogRetentionDays: null });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['an unset column', null],
    ['an absent column', undefined],
    ['a column with no retention slice', { theme: 'dark' }],
    ['an explicitly null slice', { retention: null }],
  ])('returns null for %s, so every window inherits', (_label, settings) => {
    expect(readOrgRetention(settings)).toBeNull();
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['settings that are not an object', 'not-json'],
    ['a retention slice that is not an object', { retention: 7 }],
  ])('warns and inherits everything for %s', (_label, settings) => {
    expect(readOrgRetention(settings, { orgId: ORG_A })).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ orgId: ORG_A })
    );
  });

  it('drops ONLY the unreadable window, and says which', () => {
    // The finding this shape exists for: reading the slice as a whole would
    // discard the 365-day execution window over the malformed one beside it,
    // and the org would silently inherit the platform's shorter default —
    // deleting nine months of history on a validation technicality.
    const slice = readOrgRetention(
      {
        retention: {
          executionRetentionDays: 365,
          costLogRetentionDays: 'thirty',
          evaluationRetentionDays: 0,
        },
      },
      { orgId: ORG_A }
    );

    expect(slice).toEqual({ executionRetentionDays: 365 });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('malformed'),
      expect.objectContaining({
        orgId: ORG_A,
        keys: expect.arrayContaining(['costLogRetentionDays', 'evaluationRetentionDays']),
      })
    );
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['past the bound', 4000],
    ['a string', '90'],
  ])('refuses %s as a window and inherits that one', (_label, value) => {
    expect(readOrgRetention({ retention: { executionRetentionDays: value } })).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalled();
  });

  it('ignores a key it does not recognise rather than failing the slice', () => {
    // The write path is strict, so an unknown key here came from a fork or an
    // older release. Treating it as fatal would be the whole-slice failure
    // this design exists to avoid.
    const slice = readOrgRetention({
      retention: { executionRetentionDays: 30, somethingElseRetentionDays: 9 },
    });

    expect(slice).toEqual({ executionRetentionDays: 30 });
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });
});

describe('loadOrgRetention', () => {
  it('reads one org by id and validates what it finds', async () => {
    mockFindUnique.mockResolvedValue({ settings: { retention: { webhookRetentionDays: 7 } } });

    await expect(loadOrgRetention(ORG_A)).resolves.toEqual({ webhookRetentionDays: 7 });
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: ORG_A },
      select: { settings: true },
    });
  });

  it('returns null for an org that is gone', async () => {
    mockFindUnique.mockResolvedValue(null);
    await expect(loadOrgRetention(ORG_A)).resolves.toBeNull();
  });
});

describe('applyOrgSettingsPatch: the retention slice', () => {
  it('replaces the slice and leaves a fork’s own keys alone', () => {
    const written = applyOrgSettingsPatch(
      { branding: { logo: 'x' }, retention: { webhookRetentionDays: 7 } },
      { retention: { executionRetentionDays: 30 } }
    );

    expect(written).toEqual({
      branding: { logo: 'x' },
      retention: { executionRetentionDays: 30 },
    });
  });

  it('replaces the slice outright rather than merging key by key', () => {
    // Merging would leave no way to stop overriding a window: a PATCH states
    // the org's whole set.
    const written = applyOrgSettingsPatch(
      { retention: { webhookRetentionDays: 7, costLogRetentionDays: 90 } },
      { retention: { costLogRetentionDays: 120 } }
    );

    expect(written).toEqual({ retention: { costLogRetentionDays: 120 } });
  });

  it('removes the slice on null, keeping the rest of the column', () => {
    expect(
      applyOrgSettingsPatch(
        { branding: { logo: 'x' }, retention: { webhookRetentionDays: 7 } },
        { retention: null }
      )
    ).toEqual({ branding: { logo: 'x' } });
  });

  it('nulls the column when nothing is left, so "never set" has one shape', () => {
    expect(
      applyOrgSettingsPatch({ retention: { webhookRetentionDays: 7 } }, { retention: null })
    ).toBe(Prisma.DbNull);
    expect(applyOrgSettingsPatch(null, { retention: null })).toBe(Prisma.DbNull);
  });

  it('writes the slice into an unset column', () => {
    expect(applyOrgSettingsPatch(null, { retention: { webhookRetentionDays: 7 } })).toEqual({
      [ORG_RETENTION_KEY]: { webhookRetentionDays: 7 },
    });
  });

  it('treats an empty slice as no slice, so "never set" keeps one spelling', () => {
    // `{}` names no window, so it says what `null` says. Storing it would
    // leave the column non-NULL for ever.
    expect(
      applyOrgSettingsPatch({ retention: { webhookRetentionDays: 7 } }, { retention: {} })
    ).toBe(Prisma.DbNull);
    expect(applyOrgSettingsPatch({ branding: { logo: 'x' } }, { retention: {} })).toEqual({
      branding: { logo: 'x' },
    });
  });

  it('leaves the slice alone when the patch names another slice entirely', () => {
    // Not reachable through the route today — the schema admits only
    // `retention` — but the column is shared and the next slice is a fork's.
    expect(
      applyOrgSettingsPatch(
        { branding: { logo: 'x' }, retention: { webhookRetentionDays: 7 } },
        { retention: undefined }
      )
    ).toEqual({ branding: { logo: 'x' }, retention: { webhookRetentionDays: 7 } });
  });

  it('replaces a column that is not an object at all', () => {
    // Nothing the platform writes produces this; a hand-edit can.
    expect(applyOrgSettingsPatch('nonsense', { retention: { webhookRetentionDays: 7 } })).toEqual({
      retention: { webhookRetentionDays: 7 },
    });
  });
});

describe('the platform-agents marker (§116 t-724)', () => {
  const marker = { hash: 'abc123', slugs: ['cleanup-agent', 'mcp-system'] };

  it('reads a well-formed marker and nothing else', () => {
    expect(ORG_PLATFORM_AGENTS_KEY).toBe('platformAgents');
    expect(readPlatformAgentsMarker({ platformAgents: marker })).toEqual(marker);
    // Anything unreadable means "never reconciled", so the job reconciles the
    // org and nothing is deactivated on a list it cannot trust.
    expect(readPlatformAgentsMarker(null)).toBeNull();
    expect(readPlatformAgentsMarker({ retention: {} })).toBeNull();
    expect(readPlatformAgentsMarker({ platformAgents: { hash: '', slugs: [] } })).toBeNull();
    expect(readPlatformAgentsMarker({ platformAgents: { hash: 'x', slugs: 'all' } })).toBeNull();
    expect(readPlatformAgentsMarker(['platformAgents'])).toBeNull();
  });

  it('loads one org’s marker, or null for an org that does not exist', async () => {
    mockFindUnique.mockResolvedValueOnce({ settings: { platformAgents: marker } });
    expect(await loadPlatformAgentsMarker('org_a')).toEqual(marker);
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: 'org_a' },
      select: { settings: true },
    });

    mockFindUnique.mockResolvedValueOnce(null);
    expect(await loadPlatformAgentsMarker('gone')).toBeNull();
  });

  it('writes the marker in a serializable transaction, keeping every other key', async () => {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue({
          settings: { retention: { webhookRetentionDays: 7 }, branding: { logo: 'x' } },
        }),
        update: vi.fn(),
      },
    };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));

    await writePlatformAgentsMarker('org_a', marker, { $transaction } as never);

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: 'org_a' },
      data: {
        settings: {
          retention: { webhookRetentionDays: 7 },
          branding: { logo: 'x' },
          platformAgents: marker,
        },
      },
    });
  });

  it('writes nothing for an org that is gone', async () => {
    const tx = { org: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() } };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));

    await writePlatformAgentsMarker('gone', marker, { $transaction } as never);

    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no row, so no write at all
  });

  it('keeps the retention slice’s own writes from dropping the marker', () => {
    // The other direction: an admin's retention PATCH merges into a column
    // that now carries the marker.
    expect(
      applyOrgSettingsPatch({ platformAgents: marker }, { retention: { webhookRetentionDays: 7 } })
    ).toEqual({
      platformAgents: marker,
      retention: { webhookRetentionDays: 7 },
    });
    expect(
      applyOrgSettingsPatch({ platformAgents: marker, retention: {} }, { retention: null })
    ).toEqual({
      platformAgents: marker,
    });
  });
});

describe('the LLM privacy settings (§127 t-1010)', () => {
  const STORED = {
    minimumMode: 'redact',
    protectedTerms: [{ value: 'Jane Hart', type: 'PERSON' }],
  };

  it('reads a stored slice as saved', () => {
    expect(readOrgPrivacy({ privacy: STORED, quotas: {} })).toEqual({
      ok: true,
      saved: true,
      value: STORED,
    });
  });

  it('reads an org that never saved one as not saved, with nothing set', () => {
    const none = { ok: true, saved: false, value: { minimumMode: null, protectedTerms: [] } };
    expect(readOrgPrivacy(null)).toEqual(none);
    expect(readOrgPrivacy(undefined)).toEqual(none);
    expect(readOrgPrivacy({ retention: {} })).toEqual(none);
    expect(readOrgPrivacy({ privacy: null })).toEqual(none);
  });

  it.each([['a string'], [['an', 'array']], [42]])(
    'fails closed on a settings column that is %j, not an object: it cannot be read for a slice',
    (settings) => {
      expect(readOrgPrivacy(settings)).toEqual({ ok: false, issues: ['(settings)'] });
    }
  );

  it.each([
    ['a mode that is not a minimum', { minimumMode: 'off', protectedTerms: [] }, ['minimumMode']],
    ['a missing key', { minimumMode: null }, ['protectedTerms']],
    ['a key it does not know', { ...STORED, extra: 1 }, ['(root)']],
    ['not an object', 'redact', ['(root)']],
  ])('fails closed on %s, saying where', (_label, slice, issues) => {
    expect(readOrgPrivacy({ privacy: slice })).toEqual({ ok: false, issues });
  });

  it('salvages what still parses of an unreadable slice, so a save does not drop it', () => {
    const settings = {
      privacy: {
        minimumMode: 'block',
        protectedTerms: [
          { value: 'Jane Hart', type: 'PERSON' },
          { value: 'Al', type: 'PERSON' },
          { value: 'a@b.com', type: 'EMAIL' },
        ],
        addedByAFork: true,
      },
    };

    expect(readOrgPrivacy(settings).ok).toBe(false);
    expect(salvageOrgPrivacy(settings)).toEqual({
      minimumMode: 'block',
      protectedTerms: [{ value: 'Jane Hart', type: 'PERSON' }],
    });
  });

  it.each([[null], ['a string'], [{ privacy: 'garbled' }], [{ privacy: { minimumMode: 'off' } }]])(
    'salvages nothing it cannot read from %j',
    (settings) => {
      expect(salvageOrgPrivacy(settings)).toEqual({ minimumMode: null, protectedTerms: [] });
    }
  );

  it('writes the slice in a serializable transaction, keeping every other key', async () => {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue({ settings: { quotas: { requestsPerMinute: 5 } } }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    const db = {
      $transaction: vi.fn((fn: (t: typeof tx) => unknown, options: unknown) => {
        expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
        return fn(tx);
      }),
    };

    const result = await writeOrgPrivacy(ORG_A, STORED as never, db as never);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { quotas: { requestsPerMinute: 5 }, privacy: STORED } },
    });
    expect(result).toEqual({
      previous: { ok: true, saved: false, value: { minimumMode: null, protectedTerms: [] } },
      stored: STORED,
    });
  });

  it('writes nothing for an invalid value', async () => {
    const db = { $transaction: vi.fn() };

    await expect(
      writeOrgPrivacy(ORG_A, { minimumMode: 'off', protectedTerms: [] } as never, db as never)
    ).rejects.toThrow();
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('returns null for an org that does not exist', async () => {
    const tx = { org: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() } };
    const db = { $transaction: vi.fn((fn: (t: typeof tx) => unknown) => fn(tx)) };

    expect(await writeOrgPrivacy(ORG_A, STORED as never, db as never)).toBeNull();
    expect(tx.org.update).not.toHaveBeenCalled();
  });
});

describe('the org default locale (§138 t-1071)', () => {
  it('reads a stored language tag', () => {
    expect(readOrgLocale({ locale: 'en-XA', retention: {} })).toBe('en-XA');
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('reads an org with no default as null, without a warning', () => {
    expect(readOrgLocale(null)).toBeNull();
    expect(readOrgLocale({ retention: {} })).toBeNull();
    expect(readOrgLocale({ locale: null })).toBeNull();
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['a number', 42],
    ['not a tag', 'English'],
    ['an object', { tag: 'en' }],
  ])('degrades %s to null, with a warning', (_label, value) => {
    expect(readOrgLocale({ locale: value }, { orgId: ORG_A })).toBeNull();
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Org default locale is malformed; treating the org as having no default',
      { orgId: ORG_A }
    );
  });

  it('keeps a tag that has no catalogue: whether it is served is the resolution’s question', () => {
    expect(readOrgLocale({ locale: 'fr' })).toBe('fr');
  });

  it('writes the slice, keeping every other key, and says what it replaced', async () => {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue({ settings: { quotas: { requestsPerMinute: 5 } } }),
        update: vi.fn(),
      },
    };
    const db = { $transaction: vi.fn((fn: (t: typeof tx) => unknown) => fn(tx)) };

    const result = await writeOrgLocale(ORG_A, 'en-XA', db as never);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { quotas: { requestsPerMinute: 5 }, locale: 'en-XA' } },
    });
    expect(result).toEqual({ previous: null, stored: 'en-XA', written: true });
  });

  it('removes the key on null', async () => {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue({ settings: { locale: 'en', quotas: {} } }),
        update: vi.fn(),
      },
    };
    const db = { $transaction: vi.fn((fn: (t: typeof tx) => unknown) => fn(tx)) };

    expect(await writeOrgLocale(ORG_A, null, db as never)).toEqual({
      previous: 'en',
      stored: null,
      written: true,
    });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { quotas: {} } },
    });
  });

  it('returns null for an org that does not exist', async () => {
    const tx = { org: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() } };
    const db = { $transaction: vi.fn((fn: (t: typeof tx) => unknown) => fn(tx)) };

    expect(await writeOrgLocale(ORG_A, 'en', db as never)).toBeNull();
    expect(tx.org.update).not.toHaveBeenCalled();
  });
});

describe('the provider policy (§120 t-742)', () => {
  it('reads a stored policy', () => {
    expect(
      readOrgProviderPolicy({ providers: { approved: ['openai'], jurisdictions: ['EU'] } })
    ).toEqual({ approved: ['openai'], jurisdictions: ['EU'] });
  });

  it('reads an org never granted anything as approved for nothing', () => {
    expect(readOrgProviderPolicy(null)).toEqual({ approved: [] });
    expect(readOrgProviderPolicy({ retention: { webhookRetentionDays: 7 } })).toEqual({
      approved: [],
    });
  });

  it('fails closed on a malformed slice — half a policy is wider than the one written', () => {
    // The approved set is readable; the restriction on it is not. Keeping the
    // set and dropping the restriction would permit what it refused.
    expect(
      readOrgProviderPolicy(
        { providers: { approved: ['openai'], jurisdictions: 'EU' } },
        { orgId: ORG_A },
        mockLogger as never
      )
    ).toEqual({ approved: [] });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Org provider policy is malformed; treating the org as approved for no provider',
      expect.objectContaining({ orgId: ORG_A, issues: ['jurisdictions'] })
    );
  });

  it('replaces the policy in a serializable transaction, keeping every other key', async () => {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue({
          settings: { retention: { webhookRetentionDays: 7 }, providers: { approved: ['a'] } },
        }),
        update: vi.fn(),
      },
    };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>, _opts?: unknown) =>
      fn(tx)
    );

    const written = await writeOrgProviderPolicy(ORG_A, { approved: ['b'], jurisdictions: null }, {
      $transaction,
    } as never);

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    // A null restriction is stored as no key, so "unrestricted" has one spelling.
    expect(written).toEqual({ previous: { approved: ['a'] }, stored: { approved: ['b'] } });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: {
        settings: { retention: { webhookRetentionDays: 7 }, providers: { approved: ['b'] } },
      },
    });
  });

  it('writes nothing for an org that is gone', async () => {
    const tx = { org: { findUnique: vi.fn().mockResolvedValue(null), update: vi.fn() } };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));

    expect(await writeOrgProviderPolicy('gone', { approved: [] }, { $transaction } as never)).toBe(
      null
    );
    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no row, so no write at all
  });

  it('keeps the retention slice’s own writes from dropping the policy', () => {
    const providers = { approved: ['openai'] };
    expect(applyOrgSettingsPatch({ providers }, { retention: null })).toEqual({ providers });
  });

  it('recognises a serialization clash and nothing else as a write conflict', () => {
    const clash = new Prisma.PrismaClientKnownRequestError('x', {
      code: 'P2034',
      clientVersion: 't',
    });
    const unique = new Prisma.PrismaClientKnownRequestError('x', {
      code: 'P2002',
      clientVersion: 't',
    });
    expect(isSettingsWriteConflict(clash)).toBe(true);
    expect(isSettingsWriteConflict(unique)).toBe(false);
    expect(isSettingsWriteConflict(new Error('x'))).toBe(false);
  });
});

describe('the approved privacy services (§128 t-1247)', () => {
  /** A `$transaction` over one org row holding `settings` (`undefined` = no such org). */
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue(settings === undefined ? null : { settings }),
        update: vi.fn(),
      },
    };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>, _opts?: unknown) =>
      fn(tx)
    );
    return { tx, db: { $transaction } as never, $transaction };
  }

  it('reads a stored list beside the grants', () => {
    expect(
      readOrgProviderPolicy({
        providers: { approved: ['a'], jurisdictions: ['EU'], privacyServices: ['app.x'] },
      })
    ).toEqual({ approved: ['a'], jurisdictions: ['EU'], privacyServices: ['app.x'] });
  });

  it('fails closed on a malformed list: nothing approved, and no list at all', () => {
    const policy = readOrgProviderPolicy(
      { providers: { approved: ['a'], privacyServices: 'app.x' } },
      { orgId: ORG_A },
      mockLogger as never
    );

    expect(policy).toEqual({ approved: [] });
    expect(policy).not.toHaveProperty('privacyServices');
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Org provider policy is malformed; treating the org as approved for no provider',
      expect.objectContaining({ orgId: ORG_A })
    );
  });

  it('replaces only the list, leaving the grants, the countries and every other key as stored', async () => {
    const { tx, db, $transaction } = txOver({
      retention: { webhookRetentionDays: 7 },
      providers: { approved: ['a', 'b'], jurisdictions: ['EU', 'UK'], privacyServices: ['old'] },
    });

    const written = await writeOrgPrivacyServices(ORG_A, ['new'], db);

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(written).toEqual({ ok: true, previous: ['old'], stored: ['new'], changed: true });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: {
        settings: {
          retention: { webhookRetentionDays: 7 },
          providers: {
            approved: ['a', 'b'],
            jurisdictions: ['EU', 'UK'],
            privacyServices: ['new'],
          },
        },
      },
    });
  });

  it('adds the list to a slice that had none, keeping the grants', async () => {
    const { tx, db } = txOver({ providers: { approved: ['a'] } });

    const written = await writeOrgPrivacyServices(ORG_A, ['x'], db);

    expect(written).toEqual({ ok: true, previous: [], stored: ['x'], changed: true });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { providers: { approved: ['a'], privacyServices: ['x'] } } },
    });
  });

  it('creates the slice for an org that never had one', async () => {
    const { tx, db } = txOver({ branding: { logo: 'x' } });

    await writeOrgPrivacyServices(ORG_A, ['x'], db);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: {
        settings: { branding: { logo: 'x' }, providers: { approved: [], privacyServices: ['x'] } },
      },
    });
  });

  it('drops duplicates and sorts, so one set has one stored form', async () => {
    const { tx, db } = txOver({ providers: { approved: [] } });

    const written = await writeOrgPrivacyServices(ORG_A, ['b', 'a', 'b'], db);

    expect(written).toMatchObject({ ok: true, stored: ['a', 'b'] });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { providers: { approved: [], privacyServices: ['a', 'b'] } } },
    });
  });

  it('writes nothing when the same set arrives in another order', async () => {
    const { tx, db } = txOver({ providers: { approved: [], privacyServices: ['a', 'b'] } });

    const written = await writeOrgPrivacyServices(ORG_A, ['b', 'a'], db);

    expect(written).toEqual({ ok: true, previous: ['a', 'b'], stored: ['a', 'b'], changed: false });
    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing changed, nothing written
  });

  it('removes the key for [], keeping the grants and the countries', async () => {
    const { tx, db } = txOver({
      providers: { approved: ['a'], jurisdictions: ['EU'], privacyServices: ['x'] },
    });

    const written = await writeOrgPrivacyServices(ORG_A, [], db);

    expect(written).toEqual({ ok: true, previous: ['x'], stored: [], changed: true });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { providers: { approved: ['a'], jurisdictions: ['EU'] } } },
    });
  });

  it('writes nothing for [] when there is no provider slice to remove a key from', async () => {
    const { tx, db } = txOver({ branding: { logo: 'x' } });

    const written = await writeOrgPrivacyServices(ORG_A, [], db);

    expect(written).toEqual({ ok: true, previous: [], stored: [], changed: false });
    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing stored, nothing to remove
  });

  it.each([
    ['a grant list that is not a list', { approved: 'a', privacyServices: ['x'] }],
    ['a country restriction that is not a list', { approved: ['a'], jurisdictions: 'EU' }],
    ['a key it does not know', { approved: ['a'], somethingNew: true }],
    ['a slice that is not an object', 'garbage'],
  ])('refuses %s, writing nothing', async (_label, slice) => {
    const { tx, db } = txOver({ providers: slice });

    expect(await writeOrgPrivacyServices(ORG_A, ['x'], db)).toEqual({
      ok: false,
      reason: 'policy_unreadable',
    });
    expect(tx.org.update).not.toHaveBeenCalled();
  });

  it('refuses a slice it cannot read even for [], so a revoke cannot overwrite it either', async () => {
    const { tx, db } = txOver({ providers: { approved: 'a' } });

    expect(await writeOrgPrivacyServices(ORG_A, [], db)).toEqual({
      ok: false,
      reason: 'policy_unreadable',
    });
    expect(tx.org.update).not.toHaveBeenCalled();
  });

  it('answers org_not_found for an org that does not exist, writing nothing', async () => {
    const { tx, db } = txOver(undefined);

    expect(await writeOrgPrivacyServices(ORG_A, ['x'], db)).toEqual({
      ok: false,
      reason: 'org_not_found',
    });
    expect(tx.org.update).not.toHaveBeenCalled();
  });

  it('lets writeOrgProviderPolicy replace the grants and countries while keeping a stored list', async () => {
    const { tx, db } = txOver({
      providers: { approved: ['a'], jurisdictions: ['EU'], privacyServices: ['x', 'y'] },
    });

    const written = await writeOrgProviderPolicy(
      ORG_A,
      { approved: ['b'], jurisdictions: null },
      db
    );

    expect(written?.stored).toEqual({ approved: ['b'], privacyServices: ['x', 'y'] });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { providers: { approved: ['b'], privacyServices: ['x', 'y'] } } },
    });
  });

  it('lets writeOrgProviderPolicy repair an unreadable slice whole, as before', async () => {
    const { tx, db } = txOver({ providers: { approved: ['a'], privacyServices: 'garbled' } });

    await writeOrgProviderPolicy(ORG_A, { approved: ['b'], jurisdictions: null }, db);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { providers: { approved: ['b'] } } },
    });
  });
});

describe('the org caps (§110 t-788)', () => {
  /** A `$transaction` over one org row holding `settings`, recording the write. */
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue(settings === undefined ? null : { settings }),
        update: vi.fn(),
      },
    };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>, _opts?: unknown) =>
      fn(tx)
    );
    return { tx, db: { $transaction } as never, $transaction };
  }

  it('reads a cap an org has set, and {} for every way of having none', () => {
    expect(ORG_QUOTAS_KEY).toBe('quotas');
    expect(readOrgQuotas({ quotas: { monthlyBudgetUsd: 250 } })).toEqual({ monthlyBudgetUsd: 250 });
    expect(readOrgQuotas({ quotas: { monthlyBudgetUsd: 0 } })).toEqual({ monthlyBudgetUsd: 0 });
    expect(readOrgQuotas(null)).toEqual({});
    expect(readOrgQuotas({ retention: {} })).toEqual({});
    expect(readOrgQuotas({ quotas: null })).toEqual({});
    expect(readOrgQuotas({ quotas: {} })).toEqual({});
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('drops an unreadable cap with a warning rather than enforcing it', () => {
    expect(readOrgQuotas({ quotas: { monthlyBudgetUsd: -1 } }, { orgId: ORG_A })).toEqual({});
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dropped malformed org caps; the org is not capped by them',
      { orgId: ORG_A, keys: ['monthlyBudgetUsd'] }
    );

    mockLogger.warn.mockClear();
    expect(readOrgQuotas({ quotas: [10] }, { orgId: ORG_A })).toEqual({});
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Org quotas slice is not an object; the org has no cap of its own',
      { orgId: ORG_A }
    );
  });

  it('reads the request cap beside the budget, dropping only an unreadable one (§110 t-789)', () => {
    expect(
      readOrgQuotas({ quotas: { monthlyBudgetUsd: 10, requestsPerMinute: 600 } }, { orgId: ORG_A })
    ).toEqual({ monthlyBudgetUsd: 10, requestsPerMinute: 600 });
    expect(mockLogger.warn).not.toHaveBeenCalled();

    expect(
      readOrgQuotas({ quotas: { monthlyBudgetUsd: 10, requestsPerMinute: 0.5 } }, { orgId: ORG_A })
    ).toEqual({ monthlyBudgetUsd: 10 });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dropped malformed org caps; the org is not capped by them',
      { orgId: ORG_A, keys: ['requestsPerMinute'] }
    );
  });

  it('ignores a key it does not know, keeping the caps it does', () => {
    expect(readOrgQuotas({ quotas: { monthlyBudgetUsd: 10, futureCap: 3 } })).toEqual({
      monthlyBudgetUsd: 10,
    });
  });

  it('loads one org’s caps, and {} for an org that does not exist', async () => {
    mockFindUnique.mockResolvedValueOnce({ settings: { quotas: { monthlyBudgetUsd: 5 } } });
    expect(await loadOrgQuotas(ORG_A)).toEqual({ monthlyBudgetUsd: 5 });
    expect(mockFindUnique).toHaveBeenCalledWith({
      where: { id: ORG_A },
      select: { settings: true },
    });

    mockFindUnique.mockResolvedValueOnce(null);
    expect(await loadOrgQuotas('gone')).toEqual({});
  });

  it('writes the caps in a serializable transaction, keeping every other key', async () => {
    const { tx, db, $transaction } = txOver({
      providers: { approved: ['a'] },
      quotas: { monthlyBudgetUsd: 10 },
    });

    const written = await writeOrgQuotas(ORG_A, { monthlyBudgetUsd: 25 }, db);

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(written).toEqual({
      previous: { monthlyBudgetUsd: 10 },
      stored: { monthlyBudgetUsd: 25 },
    });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: {
        settings: { providers: { approved: ['a'] }, quotas: { monthlyBudgetUsd: 25 } },
      },
    });
  });

  it('removes the slice for null or {}, and NULLs a column left empty', async () => {
    const kept = txOver({ branding: { logo: 'x' }, quotas: { monthlyBudgetUsd: 10 } });
    expect(await writeOrgQuotas(ORG_A, null, kept.db)).toEqual({
      previous: { monthlyBudgetUsd: 10 },
      stored: {},
    });
    expect(kept.tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { branding: { logo: 'x' } } },
    });

    const emptied = txOver({ quotas: { monthlyBudgetUsd: 10 } });
    await writeOrgQuotas(ORG_A, {}, emptied.db);
    expect(emptied.tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: Prisma.DbNull },
    });
  });

  it('writes nothing for caps equal to what is stored, as for every slice', async () => {
    const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10 } });

    expect(await writeOrgQuotas(ORG_A, { monthlyBudgetUsd: 10 }, db)).toEqual({
      previous: { monthlyBudgetUsd: 10 },
      stored: { monthlyBudgetUsd: 10 },
    });
    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing changed, nothing written
  });

  it('treats a cap forwarded as undefined as no cap, removing the slice', async () => {
    // What a plan with no cap produces: `{ monthlyBudgetUsd: plan.cap }`. Zod
    // keeps the key, so counting keys would store `quotas: {}` for ever.
    const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10 } });

    expect(await writeOrgQuotas(ORG_A, { monthlyBudgetUsd: undefined }, db)).toEqual({
      previous: { monthlyBudgetUsd: 10 },
      stored: {},
    });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: Prisma.DbNull },
    });
  });

  it('validates what it is given, writing nothing for a bad cap or an unknown key', async () => {
    const { tx, db } = txOver({});

    await expect(writeOrgQuotas(ORG_A, { monthlyBudgetUsd: -5 }, db)).rejects.toThrow(
      /zero or positive/
    );
    await expect(
      writeOrgQuotas(ORG_A, { monthlyBudgetUsd: 5, typo: 1 } as never, db)
    ).rejects.toThrow(/typo/);
    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — refused before any write
  });

  it('writes nothing for an org that is gone', async () => {
    const { tx, db } = txOver(undefined);

    expect(await writeOrgQuotas('gone', { monthlyBudgetUsd: 5 }, db)).toBeNull();
    expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no row, so no write at all
  });

  it('a PATCH slice whose every key is undefined removes the slice', () => {
    expect(
      applyOrgSettingsPatch(
        { quotas: { monthlyBudgetUsd: 10 }, branding: { logo: 'x' } },
        { quotas: { monthlyBudgetUsd: undefined } }
      )
    ).toEqual({ branding: { logo: 'x' } });
    expect(
      applyOrgSettingsPatch(
        { quotas: { monthlyBudgetUsd: 10 } },
        { quotas: { monthlyBudgetUsd: undefined } }
      )
    ).toBe(Prisma.DbNull);
  });

  it('a PATCH replaces each slice it names and leaves the rest', () => {
    const current = {
      retention: { webhookRetentionDays: 7 },
      quotas: { monthlyBudgetUsd: 10 },
      branding: { logo: 'x' },
    };

    expect(applyOrgSettingsPatch(current, { quotas: { monthlyBudgetUsd: 20 } })).toEqual({
      retention: { webhookRetentionDays: 7 },
      quotas: { monthlyBudgetUsd: 20 },
      branding: { logo: 'x' },
    });
    expect(applyOrgSettingsPatch(current, { quotas: null })).toEqual({
      retention: { webhookRetentionDays: 7 },
      branding: { logo: 'x' },
    });
    // A retention-only patch carries the caps across untouched.
    expect(applyOrgSettingsPatch(current, { retention: null })).toEqual({
      quotas: { monthlyBudgetUsd: 10 },
      branding: { logo: 'x' },
    });
    expect(
      applyOrgSettingsPatch({ quotas: { monthlyBudgetUsd: 10 } }, { quotas: {}, retention: null })
    ).toBe(Prisma.DbNull);
  });
});

describe('the entitlement switches (§135 t-1033)', () => {
  /** A `$transaction` over one org row holding `settings`, recording the write. */
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue(settings === undefined ? null : { settings }),
        update: vi.fn(),
      },
    };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>, _opts?: unknown) =>
      fn(tx)
    );
    return { tx, db: { $transaction } as never, $transaction };
  }

  const NONE = { on: [], off: [], unreadable: false };

  it('reads every way of never having been set as nothing set on or off', () => {
    expect(ORG_ENTITLEMENTS_KEY).toBe('entitlements');
    expect(readOrgEntitlements(null)).toEqual(NONE);
    expect(readOrgEntitlements(undefined)).toEqual(NONE);
    expect(readOrgEntitlements({ quotas: { monthlyBudgetUsd: 5 } })).toEqual(NONE);
    expect(readOrgEntitlements({ entitlements: null })).toEqual(NONE);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('reads the keys set on and set off apart, each sorted', () => {
    expect(
      readOrgEntitlements({ entitlements: { on: ['reports', 'leads'], off: ['beta'] } })
    ).toEqual({ on: ['leads', 'reports'], off: ['beta'], unreadable: false });
    // Set to none: every switch set off, which is not the same as not set.
    expect(readOrgEntitlements({ entitlements: { on: [], off: ['leads', 'reports'] } })).toEqual({
      on: [],
      off: ['leads', 'reports'],
      unreadable: false,
    });
  });

  it('fails closed on a slice it cannot read: nothing on and flagged, so no default applies', () => {
    for (const settings of [
      { entitlements: ['reports'] },
      { entitlements: { on: 'reports', off: [] } },
      { entitlements: { switches: ['reports'] } },
      { entitlements: 'reports' },
      'not an object',
    ]) {
      mockLogger.warn.mockClear();
      expect(readOrgEntitlements(settings, { orgId: ORG_A })).toEqual({
        on: [],
        off: [],
        unreadable: true,
      });
      expect(mockLogger.warn).toHaveBeenCalledOnce();
    }
  });

  it('keeps what parses in a slice with one list missing, flagged unreadable, so a save can keep it', () => {
    expect(
      readOrgEntitlements({ entitlements: { on: ['old_pkg', 'reports'] } }, { orgId: ORG_A })
    ).toEqual({ on: ['old_pkg', 'reports'], off: [], unreadable: true });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Org entitlements slice is unreadable; the org has no switch on',
      { orgId: ORG_A }
    );
  });

  it('hands every caller a nothing-set answer it cannot change for the next', () => {
    const first = readOrgEntitlements(null);

    expect(() => (first.on as string[]).push('leads')).toThrow();
    expect(readOrgEntitlements(null).on).toEqual([]);
  });

  it('drops a stored key that is not a key, keeping the rest, and warns', () => {
    expect(
      readOrgEntitlements(
        { entitlements: { on: ['reports', 'Bad Key', 7, 'reports'], off: [null] } },
        { orgId: ORG_A }
      )
    ).toEqual({ on: ['reports'], off: [], unreadable: false });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Dropped malformed entitlement switches; the org does not have them',
      { orgId: ORG_A, dropped: 3 }
    );
  });

  it('reads a key stored both on and off as off, and warns', () => {
    expect(
      readOrgEntitlements(
        { entitlements: { on: ['leads', 'reports'], off: ['leads'] } },
        { orgId: ORG_A }
      )
    ).toEqual({ on: ['reports'], off: ['leads'], unreadable: false });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Entitlement switches stored both on and off; the org does not have them',
      { orgId: ORG_A, switches: ['leads'] }
    );
  });

  it('loads one org, and null for an org that does not exist', async () => {
    mockFindUnique.mockResolvedValueOnce({
      settings: { entitlements: { on: ['leads'], off: [] } },
    });
    expect(await loadOrgEntitlements(ORG_A)).toEqual({
      on: ['leads'],
      off: [],
      unreadable: false,
    });

    mockFindUnique.mockResolvedValueOnce(null);
    expect(await loadOrgEntitlements('gone')).toBeNull();
  });

  it('writes in a serializable transaction, handing the updater what is stored, keeping every other key', async () => {
    const { tx, db, $transaction } = txOver({
      quotas: { monthlyBudgetUsd: 10 },
      entitlements: { on: ['retired'], off: [] },
    });
    const next = vi.fn(() => ({ on: ['reports', 'leads', 'reports'], off: ['beta'] }));

    const written = await writeOrgEntitlements(ORG_A, next, db);

    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(next).toHaveBeenCalledWith({ on: ['retired'], off: [], unreadable: false });
    expect(written).toEqual({
      previous: { on: ['retired'], off: [], unreadable: false },
      previousStored: { on: ['retired'], off: [] },
      stored: { on: ['leads', 'reports'], off: ['beta'], unreadable: false },
      changed: true,
    });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: {
        settings: {
          quotas: { monthlyBudgetUsd: 10 },
          entitlements: { on: ['leads', 'reports'], off: ['beta'] },
        },
      },
    });
  });

  it('stores every switch set off, so the org does not read as having its defaults afterwards', async () => {
    const { tx, db } = txOver(null);

    const written = await writeOrgEntitlements(ORG_A, () => ({ on: [], off: ['leads'] }), db);

    expect(written?.stored).toEqual({ on: [], off: ['leads'], unreadable: false });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { entitlements: { on: [], off: ['leads'] } } },
    });
  });

  it('removes the slice for null or two empty lists, and NULLs a column left empty', async () => {
    const kept = txOver({ branding: { logo: 'x' }, entitlements: { on: ['leads'], off: [] } });
    expect(await writeOrgEntitlements(ORG_A, () => null, kept.db)).toEqual({
      previous: { on: ['leads'], off: [], unreadable: false },
      previousStored: { on: ['leads'], off: [] },
      stored: NONE,
      changed: true,
    });
    expect(kept.tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { branding: { logo: 'x' } } },
    });

    const emptied = txOver({ entitlements: { on: ['leads'], off: [] } });
    await writeOrgEntitlements(ORG_A, () => ({ on: [], off: [] }), emptied.db);
    expect(emptied.tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: Prisma.DbNull },
    });
  });

  it('writes nothing when the updater names a key that is not a key, or one both on and off', async () => {
    const malformed = txOver(null);
    await expect(
      writeOrgEntitlements(ORG_A, () => ({ on: ['Not A Key'], off: [] }), malformed.db)
    ).rejects.toThrow();
    expect(malformed.tx.org.update).not.toHaveBeenCalled();

    const both = txOver(null);
    await expect(
      writeOrgEntitlements(ORG_A, () => ({ on: ['leads'], off: ['leads'] }), both.db)
    ).rejects.toThrow();
    expect(both.tx.org.update).not.toHaveBeenCalled();
  });

  it('writes nothing, and says so, when it would store exactly what is stored', async () => {
    const same = txOver({ entitlements: { on: ['leads'], off: ['reports'] } });
    const written = await writeOrgEntitlements(
      ORG_A,
      () => ({ on: ['leads'], off: ['reports'] }),
      same.db
    );
    expect(written?.changed).toBe(false);
    expect(same.tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing to write

    const absent = txOver({ branding: { logo: 'x' } });
    expect((await writeOrgEntitlements(ORG_A, () => null, absent.db))?.changed).toBe(false);
    expect(absent.tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing to remove

    const left = txOver({ entitlements: { on: ['leads'], off: [] } });
    expect(await writeOrgEntitlements(ORG_A, () => undefined, left.db)).toEqual({
      previous: { on: ['leads'], off: [], unreadable: false },
      previousStored: { on: ['leads'], off: [] },
      stored: { on: ['leads'], off: [], unreadable: false },
      changed: false,
    });
    expect(left.tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — asked to leave it
  });

  it('replaces a settings column that is not an object, recording it whole, even to clear', async () => {
    const garbage = txOver('not-json');

    const written = await writeOrgEntitlements(ORG_A, () => null, garbage.db);

    // Not "equal" to nothing: the column is reset, as it was before the skip.
    expect(written?.changed).toBe(true);
    expect(written?.previousStored).toEqual({ settingsColumn: 'not-json' });
    expect(garbage.tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: Prisma.DbNull },
    });
  });

  it('writes a slice the read had to tidy, though the tidied value is the same', async () => {
    // A duplicate, a key both on and off, and a stray property: read as on [], off [leads].
    const untidy = txOver({
      entitlements: { on: ['leads'], off: ['leads', 'leads'], note: 'x' },
    });

    const written = await writeOrgEntitlements(
      ORG_A,
      () => ({ on: [], off: ['leads'] }),
      untidy.db
    );

    expect(written?.changed).toBe(true);
    expect(untidy.tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { entitlements: { on: [], off: ['leads'] } } },
    });
  });

  it('is null, writing nothing, for an org that does not exist', async () => {
    const { tx, db } = txOver(undefined);
    const next = vi.fn(() => ({ on: ['leads'], off: [] }));

    expect(await writeOrgEntitlements(ORG_A, next, db)).toBeNull();
    expect(next).not.toHaveBeenCalled();
    expect(tx.org.update).not.toHaveBeenCalled();
  });
});

describe('the org meter limits (§135 t-1035)', () => {
  /** A `$transaction` over one org row holding `settings` (`undefined` = no such org). */
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue(settings === undefined ? null : { settings }),
        update: vi.fn(),
      },
    };
    const db = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    return { tx, db: db as never };
  }

  describe('readOrgMeterLimits', () => {
    it('reads the limits stored under quotas.meters, including 0', () => {
      expect(
        readOrgMeterLimits({ quotas: { meters: { seats: 5, convos: 0 } } }, { orgId: ORG_A })
      ).toEqual({ seats: 5, convos: 0 });
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['an unset column', null],
      ['a non-object column', 'nonsense'],
      ['no quotas slice', { retention: {} }],
      ['a non-object quotas slice', { quotas: [1] }],
      ['no meters key', { quotas: { monthlyBudgetUsd: 5 } }],
      ['a null meters key', { quotas: { meters: null } }],
    ])('returns {} without a warning for %s', (_what, settings) => {
      expect(readOrgMeterLimits(settings)).toEqual({});
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it.each([
      ['an array', [1, 2]],
      ['a number', 5],
      ['a string', 'seats'],
    ])('returns {} with a warning when meters is %s', (_what, meters) => {
      expect(readOrgMeterLimits({ quotas: { meters } }, { orgId: ORG_A })).toEqual({});
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Org meter limits are not an object; no meter limits the org',
        { orgId: ORG_A }
      );
    });

    it('drops a malformed key or value per key, keeping the readable ones, with one warning', () => {
      const limits = readOrgMeterLimits(
        {
          quotas: {
            meters: {
              seats: 5,
              'Bad-Key': 3,
              negative: -1,
              fractional: 1.5,
              text: '4',
              huge: 2_000_000_000,
              ok: 0,
            },
          },
        },
        { orgId: ORG_A }
      );

      expect(limits).toEqual({ seats: 5, ok: 0 });
      expect(mockLogger.warn).toHaveBeenCalledOnce();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Dropped malformed meter limits; those meters do not limit the org',
        { orgId: ORG_A, keys: ['Bad-Key', 'negative', 'fractional', 'text', 'huge'] }
      );
    });

    it('writes to an injected logger rather than the default', () => {
      const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };

      readOrgMeterLimits({ quotas: { meters: { bad: -1 } } }, {}, log as never);

      expect(log.warn).toHaveBeenCalledOnce();
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });
  });

  describe('loadOrgMeterLimits', () => {
    it('reads the limits for one org by id', async () => {
      mockFindUnique.mockResolvedValueOnce({ settings: { quotas: { meters: { seats: 3 } } } });

      expect(await loadOrgMeterLimits(ORG_A)).toEqual({ seats: 3 });
      expect(mockFindUnique).toHaveBeenCalledWith({
        where: { id: ORG_A },
        select: { settings: true },
      });
    });

    it('is null, not {}, for an org that does not exist', async () => {
      mockFindUnique.mockResolvedValueOnce(null);

      expect(await loadOrgMeterLimits('gone')).toBeNull();
    });
  });

  describe('writeOrgMeterLimits', () => {
    it('sets a limit in a serializable transaction, keeping other limits, the caps and other slices', async () => {
      const { tx, db } = txOver({
        providers: { approved: ['a'] },
        quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } },
      });

      const written = await writeOrgMeterLimits(ORG_A, { convos: 20 }, db);

      expect(written).toEqual({
        previous: { seats: 3 },
        previousStored: { seats: 3 },
        stored: { seats: 3, convos: 20 },
        changed: true,
      });
      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: {
          settings: {
            providers: { approved: ['a'] },
            quotas: { monthlyBudgetUsd: 10, meters: { seats: 3, convos: 20 } },
          },
        },
      });
    });

    it('changes an existing limit and leaves those it does not name', async () => {
      const { tx, db } = txOver({ quotas: { meters: { seats: 3, convos: 20 } } });

      const written = await writeOrgMeterLimits(ORG_A, { seats: 9 }, db);

      expect(written).toMatchObject({ stored: { seats: 9, convos: 20 }, changed: true });
      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { meters: { seats: 9, convos: 20 } } } },
      });
    });

    it('sets a limit of 0, which is a limit and not a clear', async () => {
      const { tx, db } = txOver(null);

      await writeOrgMeterLimits(ORG_A, { seats: 0 }, db);

      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { meters: { seats: 0 } } } },
      });
    });

    it('clears one limit with null, leaving the others', async () => {
      const { tx, db } = txOver({ quotas: { meters: { seats: 3, convos: 20 } } });

      const written = await writeOrgMeterLimits(ORG_A, { seats: null }, db);

      expect(written).toEqual({
        previous: { seats: 3, convos: 20 },
        previousStored: { seats: 3, convos: 20 },
        stored: { convos: 20 },
        changed: true,
      });
      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { meters: { convos: 20 } } } },
      });
    });

    it('removes the meters key when the last limit is cleared, keeping the caps', async () => {
      const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } } });

      await writeOrgMeterLimits(ORG_A, { seats: null }, db);

      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { monthlyBudgetUsd: 10 } } },
      });
    });

    it('removes the quotas slice when the last limit is cleared and there are no caps', async () => {
      const { tx, db } = txOver({ branding: { logo: 'x' }, quotas: { meters: { seats: 3 } } });

      await writeOrgMeterLimits(ORG_A, { seats: null }, db);

      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { branding: { logo: 'x' } } },
      });
    });

    it('NULLs the column when clearing the last limit leaves nothing in it', async () => {
      const { tx, db } = txOver({ quotas: { meters: { seats: 3 } } });

      await writeOrgMeterLimits(ORG_A, { seats: null }, db);

      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: Prisma.DbNull },
      });
    });

    it('carries caps as stored, even one this read could not make sense of', async () => {
      const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: -1, meters: { seats: 3 } } });

      await writeOrgMeterLimits(ORG_A, { convos: 1 }, db);

      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: {
          settings: { quotas: { monthlyBudgetUsd: -1, meters: { seats: 3, convos: 1 } } },
        },
      });
    });

    it('says changed: false and writes nothing when the limits are as they were', async () => {
      const { tx, db } = txOver({ quotas: { meters: { seats: 3 } } });

      expect(await writeOrgMeterLimits(ORG_A, { seats: 3 }, db)).toEqual({
        previous: { seats: 3 },
        previousStored: { seats: 3 },
        stored: { seats: 3 },
        changed: false,
      });
      expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing changed, nothing written
    });

    it('says changed: false when clearing a limit that was never set', async () => {
      const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10 } });

      expect(await writeOrgMeterLimits(ORG_A, { seats: null }, db)).toEqual({
        previous: {},
        previousStored: null,
        stored: {},
        changed: false,
      });
      expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing changed, nothing written
    });

    it('hands back the stored JSON as it was when a write drops an entry the read could not use', async () => {
      const { tx, db } = txOver({ quotas: { meters: { seats: 3, broken: -1 } } });

      const written = await writeOrgMeterLimits(ORG_A, { seats: 3 }, db);

      expect(written).toEqual({
        previous: { seats: 3 },
        previousStored: { seats: 3, broken: -1 },
        stored: { seats: 3 },
        changed: true,
      });
      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { meters: { seats: 3 } } } },
      });
    });

    it.each([
      ['a bad key', { 'Bad-Key': 1 }],
      ['a negative limit', { seats: -1 }],
      ['a fractional limit', { seats: 1.5 }],
      ['a limit over the sanity bound', { seats: 2_000_000_000 }],
      ['a string limit', { seats: '3' }],
    ])('throws a ZodError and writes nothing for %s', async (_what, change) => {
      const { tx, db } = txOver({});

      await expect(writeOrgMeterLimits(ORG_A, change as never, db)).rejects.toMatchObject({
        name: 'ZodError',
      });
      expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — refused before any write
    });

    it('is null for an org that does not exist, writing nothing', async () => {
      const { tx, db } = txOver(undefined);

      expect(await writeOrgMeterLimits('gone', { seats: 1 }, db)).toBeNull();
      expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — no row, so no write at all
    });
  });

  describe('the caps writers keep quotas.meters', () => {
    it('writeOrgQuotas replaces the caps and keeps the meter limits', async () => {
      const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } } });

      const written = await writeOrgQuotas(ORG_A, { monthlyBudgetUsd: 25 }, db);

      expect(written).toEqual({
        previous: { monthlyBudgetUsd: 10 },
        stored: { monthlyBudgetUsd: 25 },
      });
      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { monthlyBudgetUsd: 25, meters: { seats: 3 } } } },
      });
    });

    it('writeOrgQuotas(null) removes the caps but leaves the meter limits', async () => {
      const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } } });

      await writeOrgQuotas(ORG_A, null, db);

      expect(tx.org.update).toHaveBeenCalledWith({
        where: { id: ORG_A },
        data: { settings: { quotas: { meters: { seats: 3 } } } },
      });
    });

    it('writeOrgQuotas writes nothing when the caps are unchanged and the limits are there', async () => {
      const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } } });

      await writeOrgQuotas(ORG_A, { monthlyBudgetUsd: 10 }, db);

      expect(tx.org.update).not.toHaveBeenCalled(); // test-review:accept no_arg_called — nothing changed, nothing written
    });

    it('applyOrgSettingsPatch with a quotas slice replaces the caps and keeps the meter limits', () => {
      const current = {
        quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } },
        branding: { a: 1 },
      };

      expect(applyOrgSettingsPatch(current, { quotas: { monthlyBudgetUsd: 20 } })).toEqual({
        quotas: { monthlyBudgetUsd: 20, meters: { seats: 3 } },
        branding: { a: 1 },
      });
    });

    it('applyOrgSettingsPatch clearing the quotas slice keeps only the meter limits', () => {
      const current = { quotas: { monthlyBudgetUsd: 10, meters: { seats: 3 } } };

      expect(applyOrgSettingsPatch(current, { quotas: null })).toEqual({
        quotas: { meters: { seats: 3 } },
      });
      expect(applyOrgSettingsPatch(current, { quotas: { monthlyBudgetUsd: undefined } })).toEqual({
        quotas: { meters: { seats: 3 } },
      });
    });

    it('applyOrgSettingsPatch still removes the quotas slice when there are no meter limits', () => {
      expect(applyOrgSettingsPatch({ quotas: { monthlyBudgetUsd: 10 } }, { quotas: null })).toBe(
        Prisma.DbNull
      );
    });

    it('applyOrgSettingsPatch leaves quotas.meters alone on a patch that does not name quotas', () => {
      const current = { quotas: { meters: { seats: 3 } }, retention: { webhookRetentionDays: 7 } };

      expect(applyOrgSettingsPatch(current, { retention: null })).toEqual({
        quotas: { meters: { seats: 3 } },
      });
    });
  });
});

describe('writeOrgEntitlements stores one set one way (§139 t-1093)', () => {
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue({ settings }),
        update: vi.fn(),
      },
    };
    const db = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    return { tx, db: db as never };
  }

  it('stores the keys sorted, so the same set in another order writes nothing', async () => {
    const { tx, db } = txOver({ entitlements: { on: ['a', 'b'], off: ['c'] } });

    const written = await writeOrgEntitlements(ORG_A, () => ({ on: ['b', 'a'], off: ['c'] }), db);

    expect(written?.changed).toBe(false);
    expect(tx.org.update).not.toHaveBeenCalled();
  });

  it('rewrites a set stored out of order once, sorted', async () => {
    const { tx, db } = txOver({ entitlements: { on: ['b', 'a'], off: [] } });

    await writeOrgEntitlements(ORG_A, () => ({ on: ['b', 'a'], off: [] }), db);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { entitlements: { on: ['a', 'b'], off: [] } } },
    });
  });
});

describe('updateOrgQuotas (§139 t-1093)', () => {
  /** A `$transaction` over one org row holding `settings` (`undefined` = no such org). */
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue(settings === undefined ? null : { settings }),
        update: vi.fn(),
      },
    };
    const db = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
    return { tx, db: db as never };
  }

  it('sets the named cap, keeping the other caps, the meter limits and other slices', async () => {
    const { tx, db } = txOver({
      providers: { approved: ['a'] },
      quotas: { requestsPerMinute: 60, meters: { seats: 3 } },
    });

    const written = await updateOrgQuotas(ORG_A, { monthlyBudgetUsd: 100 }, db);

    expect(written).toEqual({
      previous: { requestsPerMinute: 60 },
      stored: { requestsPerMinute: 60, monthlyBudgetUsd: 100 },
      changed: true,
    });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: {
        settings: {
          providers: { approved: ['a'] },
          quotas: { requestsPerMinute: 60, monthlyBudgetUsd: 100, meters: { seats: 3 } },
        },
      },
    });
  });

  it('removes a cap named with null, and the slice with it when nothing is left', async () => {
    const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 5 }, retention: {} });

    const written = await updateOrgQuotas(ORG_A, { monthlyBudgetUsd: null }, db);

    expect(written).toEqual({ previous: { monthlyBudgetUsd: 5 }, stored: {}, changed: true });
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { retention: {} } },
    });
  });

  it('writes nothing when the cap already holds that value', async () => {
    const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 100, requestsPerMinute: 60 } });

    const written = await updateOrgQuotas(ORG_A, { monthlyBudgetUsd: 100 }, db);

    expect(written?.changed).toBe(false);
    expect(tx.org.update).not.toHaveBeenCalled();
  });

  it('carries a cap it could not read rather than dropping it', async () => {
    const { tx, db } = txOver({ quotas: { requestsPerMinute: 'sixty' } });

    await updateOrgQuotas(ORG_A, { monthlyBudgetUsd: 1 }, db);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { quotas: { requestsPerMinute: 'sixty', monthlyBudgetUsd: 1 } } },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ['a value out of range', { monthlyBudgetUsd: -1 }],
    ['a key that is not a cap', { monthlyBudget: 5 }],
    ['a key that is not a cap, cleared', { monthlyBudget: null }],
  ])('refuses %s, writing nothing', async (_name, change) => {
    const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 5 } });

    await expect(updateOrgQuotas(ORG_A, change as never, db)).rejects.toThrow();
    expect(tx.org.update).not.toHaveBeenCalled();
  });

  it('is null for an org that does not exist', async () => {
    const { db } = txOver(undefined);

    expect(await updateOrgQuotas(ORG_A, { monthlyBudgetUsd: 5 }, db)).toBeNull();
  });

  it('leaves a cap named as undefined as it is: only null removes one', async () => {
    const { tx, db } = txOver({ quotas: { monthlyBudgetUsd: 5, requestsPerMinute: 60 } });

    await updateOrgQuotas(ORG_A, { monthlyBudgetUsd: 10, requestsPerMinute: undefined }, db);

    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: ORG_A },
      data: { settings: { quotas: { monthlyBudgetUsd: 10, requestsPerMinute: 60 } } },
    });
  });
});

describe('the signup plan (§139 t-1096)', () => {
  /** A `$transaction` over one org row holding `settings` (`undefined` = no such org). */
  function txOver(settings: unknown) {
    const tx = {
      org: {
        findUnique: vi.fn().mockResolvedValue(settings === undefined ? null : { settings }),
        update: vi.fn(),
      },
    };
    const $transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>, _opts?: unknown) =>
      fn(tx)
    );
    return { tx, db: { $transaction } as never, $transaction };
  }

  it('reads the waiting key, and null for none, an empty or a non-string value', () => {
    expect(readOrgSignupPlan({ signupPlan: 'pro' })).toBe('pro');
    expect(readOrgSignupPlan({ signupPlan: '' })).toBeNull();
    expect(readOrgSignupPlan({ signupPlan: 3 })).toBeNull();
    expect(readOrgSignupPlan({})).toBeNull();
    expect(readOrgSignupPlan(null)).toBeNull();
    expect(readOrgSignupPlan(['pro'])).toBeNull();
  });

  it('removes it and answers it when accepted, keeping every other key, serializably', async () => {
    const { tx, db, $transaction } = txOver({ signupPlan: 'pro', locale: 'fr', fork: { x: 1 } });

    expect(await takeOrgSignupPlan('org_a', (key) => key === 'pro', db)).toBe('pro');
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: 'org_a' },
      data: { settings: { locale: 'fr', fork: { x: 1 } } },
    });
    expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  });

  it('writes nothing and answers null when declined, when none waits, or while the org awaits its founder', async () => {
    const declined = txOver({ signupPlan: 'pro' });
    expect(await takeOrgSignupPlan('org_a', () => false, declined.db)).toBeNull();
    expect(declined.tx.org.update).not.toHaveBeenCalled();

    const none = txOver({ locale: 'fr' });
    expect(await takeOrgSignupPlan('org_a', () => true, none.db)).toBeNull();
    expect(none.tx.org.update).not.toHaveBeenCalled();

    const founding = txOver({ signupPlan: 'pro', awaitingFounder: true });
    expect(await takeOrgSignupPlan('org_a', () => true, founding.db)).toBeNull();
    expect(founding.tx.org.update).not.toHaveBeenCalled();
  });

  it('answers null for an org that does not exist', async () => {
    const { db } = txOver(undefined);
    expect(await takeOrgSignupPlan('gone', () => true, db)).toBeNull();
  });

  it('puts a taken plan back, keeping every other key', async () => {
    const { tx, db } = txOver({ locale: 'fr' });

    expect(await restoreOrgSignupPlan('org_a', 'pro', db)).toBe(true);
    expect(tx.org.update).toHaveBeenCalledWith({
      where: { id: 'org_a' },
      data: { settings: { locale: 'fr', signupPlan: 'pro' } },
    });
  });

  it('never replaces a plan already waiting, and answers false for a missing org', async () => {
    const waiting = txOver({ signupPlan: 'team' });
    expect(await restoreOrgSignupPlan('org_a', 'pro', waiting.db)).toBe(false);
    expect(waiting.tx.org.update).not.toHaveBeenCalled();

    const { db } = txOver(undefined);
    expect(await restoreOrgSignupPlan('gone', 'pro', db)).toBe(false);
  });
});
