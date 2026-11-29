/**
 * Tests: lib/tenancy/subdomain-names.ts — the label format, the reserved
 * names, and the app's name check (§140 t-1136)
 *
 * The check's failure rules are the ones that matter most: a check that
 * throws, or answers nonsense, must hold the name (never allow it, never
 * refuse every claim), and an `initAppSubdomains()` that throws part-way must
 * leave no check registered.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('@/lib/logging', () => ({ logger: log }));

// The seam, filled per test. A factory rather than the real scaffold:
// tests/setup.ts pins it, and only its own readers restore it.
const app = vi.hoisted(() => ({ reserved: [] as unknown[], init: (): void => {} }));
vi.mock('@/lib/app/subdomains', () => ({
  get appReservedSubdomains() {
    return app.reserved;
  },
  initAppSubdomains: () => app.init(),
}));

import {
  appReservedNames,
  installHostLabel,
  isValidSubdomainLabel,
  normaliseSubdomainName,
  PLATFORM_RESERVED_SUBDOMAINS,
  registerSubdomainNameCheck,
  registeredSubdomainNameCheckCount,
  runSubdomainNameChecks,
  staticNameRefusal,
  __resetSubdomainNamesForTests,
} from '@/lib/tenancy/subdomain-names';

const ORG = { orgId: 'cmorg0000000000000000orga' };

beforeEach(() => {
  app.reserved = [];
  app.init = () => {};
  __resetSubdomainNamesForTests();
  vi.clearAllMocks();
});

describe('isValidSubdomainLabel', () => {
  it.each(['abc', 'acme', 'acme-corp', 'a1b2', 'a-b-c', `a${'b'.repeat(62)}`])(
    'accepts %s',
    (name) => {
      expect(isValidSubdomainLabel(name)).toBe(true);
    }
  );

  it.each([
    ['', 'empty'],
    ['ab', 'two characters'],
    [`a${'b'.repeat(63)}`, '64 characters'],
    ['1abc', 'a leading digit'],
    ['-abc', 'a leading hyphen'],
    ['abc-', 'a trailing hyphen'],
    ['ab--c', 'two hyphens in a row'],
    ['xn--abc', 'punycode'],
    ['Acme', 'upper case (normalise first)'],
    ['ac me', 'a space'],
    ['ac.me', 'a dot'],
    ['café', 'a non-ASCII letter'],
    ['acme_corp', 'an underscore'],
  ])('refuses %j (%s)', (name) => {
    expect(isValidSubdomainLabel(name)).toBe(false);
  });

  it('normalises by trimming and lower-casing', () => {
    expect(normaliseSubdomainName('  AcMe ')).toBe('acme');
  });
});

describe('installHostLabel', () => {
  it('is the first label of the install host', () => {
    expect(installHostLabel('https://app.example.com')).toBe('app');
    expect(installHostLabel('https://portal.example.com:8443/x')).toBe('portal');
    expect(installHostLabel('https://example.com')).toBe('example');
  });

  it('is null for an IP address or a URL that does not parse', () => {
    expect(installHostLabel('http://127.0.0.1:3000')).toBeNull();
    expect(installHostLabel('http://[::1]:3000')).toBeNull();
    expect(installHostLabel('not a url')).toBeNull();
  });
});

describe('staticNameRefusal — rules 1 to 3', () => {
  it('passes a valid name nobody reserves', () => {
    expect(staticNameRefusal('acme')).toBeNull();
  });

  it('refuses every platform-reserved name, and the spec’s examples are on the list', () => {
    for (const name of ['www', 'admin', 'api', 'mail', 'no-reply', 'wildcard']) {
      expect(PLATFORM_RESERVED_SUBDOMAINS.has(name)).toBe(true);
    }
    for (const name of PLATFORM_RESERVED_SUBDOMAINS) {
      expect(staticNameRefusal(name)).toBe('not_allowed');
    }
  });

  it('refuses the app’s reserved names, normalised', () => {
    app.reserved = [' Reports ', 'go-links'];
    expect(staticNameRefusal('reports')).toBe('not_allowed');
    expect(staticNameRefusal('go-links')).toBe('not_allowed');
    expect(staticNameRefusal('acme')).toBeNull();
  });
});

describe('appReservedNames', () => {
  it('drops an entry that is not a valid label, and logs it once', () => {
    const names = appReservedNames(['ok-name', 'x', 'bad--name', 42]);
    expect([...names]).toEqual(['ok-name']);
    appReservedNames(['x']);
    const dropped = log.warn.mock.calls.filter(([msg]) =>
      String(msg).includes('app-reserved name that is not a valid label')
    );
    expect(dropped.map(([, ctx]) => ctx)).toEqual([
      { entry: 'x' },
      { entry: 'bad--name' },
      { entry: '42' },
    ]);
  });
});

describe('runSubdomainNameChecks — rule 7', () => {
  it('allows with nothing registered', async () => {
    expect(registeredSubdomainNameCheckCount()).toBe(0);
    await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe('allow');
  });

  it.each(['allow', 'hold', 'refuse'] as const)('answers what one check answers: %s', async (v) => {
    registerSubdomainNameCheck(async () => v);
    await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe(v);
  });

  it('holds when a check throws, and logs it without the name', async () => {
    registerSubdomainNameCheck(() => {
      throw new Error('filter down');
    });
    await expect(runSubdomainNameChecks('rudeword', ORG)).resolves.toBe('hold');
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.error.mock.calls[0])).not.toContain('rudeword');
  });

  it.each([undefined, null, 'ALLOW', true, 1, { verdict: 'allow' }])(
    'holds when a check answers %j',
    async (answer) => {
      registerSubdomainNameCheck(() => answer as never);
      await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe('hold');
    }
  );

  it('takes the strictest answer of several, and stops at a refusal', async () => {
    const after = vi.fn(() => 'allow' as const);
    registerSubdomainNameCheck(() => 'allow');
    registerSubdomainNameCheck(() => 'hold');
    await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe('hold');
    registerSubdomainNameCheck(() => 'refuse');
    registerSubdomainNameCheck(after);
    await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe('refuse');
    expect(after).not.toHaveBeenCalled();
  });

  it('refuses to register something that is not a function', () => {
    expect(() => registerSubdomainNameCheck('nope' as never)).toThrow(TypeError);
  });
});

describe('the seam’s init', () => {
  it('runs once, lazily, before the first read', async () => {
    const init = vi.fn(() => registerSubdomainNameCheck(() => 'hold'));
    app.init = init;
    expect(init).not.toHaveBeenCalled();
    await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe('hold');
    await runSubdomainNameChecks('acme', ORG);
    expect(init).toHaveBeenCalledTimes(1);
  });

  it('rolls back every check a throwing init registered, so names are allowed', async () => {
    app.init = () => {
      registerSubdomainNameCheck(() => 'refuse');
      throw new Error('half-configured');
    };
    await expect(runSubdomainNameChecks('acme', ORG)).resolves.toBe('allow');
    expect(registeredSubdomainNameCheckCount()).toBe(0);
  });
});
