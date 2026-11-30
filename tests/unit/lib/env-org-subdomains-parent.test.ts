// @vitest-environment node
/**
 * Tests: `lib/env.ts` refuses an install host outside the org-subdomain parent
 * (§140 t-1139).
 *
 * With `ORG_SUBDOMAINS_PARENT` set, the session cookie is set on the parent at
 * sign-in on the install host. A browser refuses a cookie for a domain the
 * host is not under, so an install elsewhere would leave nobody signed in on
 * an org host. The boot refuses it instead. The rule is tested through the
 * pure check, then through a real boot, as `env-sealed-secret-keyring.test.ts`
 * does.
 *
 * @see lib/env.ts — checkOrgSubdomainsParent
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const BASE: Record<string, string> = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/mydb',
  BETTER_AUTH_URL: 'https://app.example.com',
  BETTER_AUTH_SECRET: 'a'.repeat(32),
  NEXT_PUBLIC_APP_URL: 'https://app.example.com',
  NODE_ENV: 'test',
};

const MANAGED = [...Object.keys(BASE), 'ORG_SUBDOMAINS_PARENT', 'TENANCY_MODE'];

let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
});

afterEach(() => {
  for (const key of MANAGED) delete process.env[key];
  Object.assign(process.env, saved);
  vi.restoreAllMocks();
  vi.resetModules();
});

async function boot(vars: Record<string, string>) {
  for (const key of MANAGED) delete process.env[key];
  Object.assign(process.env, BASE, vars);
  vi.resetModules();
  return import('@/lib/env');
}

describe('checkOrgSubdomainsParent', () => {
  // The pure check, read from the module once it has booted with a valid env.
  async function check(values: Record<string, string | undefined>) {
    const { checkOrgSubdomainsParent } = await boot({});
    return checkOrgSubdomainsParent(values);
  }

  it('accepts an install host under the parent', async () => {
    expect(
      await check({
        ORG_SUBDOMAINS_PARENT: 'example.com',
        TENANCY_MODE: 'multi',
        BETTER_AUTH_URL: 'https://app.example.com',
      })
    ).toEqual({});
  });

  it('accepts the bare parent as the install host, in any case', async () => {
    expect(
      await check({
        ORG_SUBDOMAINS_PARENT: 'Example.com',
        TENANCY_MODE: 'multi',
        BETTER_AUTH_URL: 'https://EXAMPLE.com',
      })
    ).toEqual({});
  });

  it('accepts a local install under sunrise.localhost', async () => {
    expect(
      await check({
        ORG_SUBDOMAINS_PARENT: 'sunrise.localhost',
        TENANCY_MODE: 'multi',
        BETTER_AUTH_URL: 'http://app.sunrise.localhost:3000',
      })
    ).toEqual({});
  });

  // Checked by hand in Chromium: Domain=localhost is dropped, so sign-in
  // answers 200 and no session is stored, even on the install host.
  it('refuses a single-label parent such as localhost, whose cookie browsers drop', async () => {
    const errors = await check({
      ORG_SUBDOMAINS_PARENT: 'localhost',
      TENANCY_MODE: 'multi',
      BETTER_AUTH_URL: 'http://app.localhost:3000',
    });
    const message = errors.ORG_SUBDOMAINS_PARENT?.[0] ?? '';
    expect(message).toContain('is a single label');
    expect(message).toContain('locally, sunrise.localhost with');
  });

  it('reads the install host without a trailing dot, as host routing does', async () => {
    expect(
      await check({
        ORG_SUBDOMAINS_PARENT: 'example.com',
        TENANCY_MODE: 'multi',
        BETTER_AUTH_URL: 'https://app.example.com./',
      })
    ).toEqual({});
  });

  it('refuses an install host outside the parent', async () => {
    const errors = await check({
      ORG_SUBDOMAINS_PARENT: 'example.com',
      TENANCY_MODE: 'multi',
      BETTER_AUTH_URL: 'https://app.other.test',
    });
    const message = errors.ORG_SUBDOMAINS_PARENT?.[0] ?? '';
    expect(message).toContain('The install host (app.other.test, from BETTER_AUTH_URL)');
    expect(message).toContain('must be example.com or a host under');
  });

  it('refuses a host that only ends in the parent’s letters', async () => {
    const errors = await check({
      ORG_SUBDOMAINS_PARENT: 'example.com',
      TENANCY_MODE: 'multi',
      BETTER_AUTH_URL: 'https://notexample.com',
    });
    expect(errors.ORG_SUBDOMAINS_PARENT).toHaveLength(1);
  });

  it('checks nothing at single, where the parent does nothing', async () => {
    expect(
      await check({
        ORG_SUBDOMAINS_PARENT: 'localhost',
        TENANCY_MODE: 'single',
        BETTER_AUTH_URL: 'https://app.other.test',
      })
    ).toEqual({});
  });

  it('checks nothing when the parent is unset', async () => {
    expect(await check({ BETTER_AUTH_URL: 'https://app.other.test' })).toEqual({});
  });
});

describe('at boot', () => {
  it('boots with nothing configured, the shipped state', async () => {
    const { env } = await boot({});
    expect(env.ORG_SUBDOMAINS_PARENT).toBeUndefined();
  });

  it('boots with the install host under the parent', async () => {
    const { env } = await boot({ ORG_SUBDOMAINS_PARENT: 'example.com', TENANCY_MODE: 'multi' });
    expect(env.ORG_SUBDOMAINS_PARENT).toBe('example.com');
  });

  it('refuses to boot with the install host outside the parent, naming the variable', async () => {
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    await expect(
      boot({ ORG_SUBDOMAINS_PARENT: 'other.test', TENANCY_MODE: 'multi' })
    ).rejects.toThrow(/Environment validation failed/);
    expect(printed.join('\n')).toContain('ORG_SUBDOMAINS_PARENT');
  });

  it('leaves a malformed parent to the schema’s own message', async () => {
    const printed: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      printed.push(args.map(String).join(' '));
    });

    await expect(boot({ ORG_SUBDOMAINS_PARENT: 'https://other.test' })).rejects.toThrow(
      /Environment validation failed/
    );
    const output = printed.join('\n');
    expect(output).toContain('a bare domain name');
    expect(output).not.toContain('or a host under it');
  });
});
