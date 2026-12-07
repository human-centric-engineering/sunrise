/**
 * Unit Tests: whether billing is on, and building the provider (§139 t-1094)
 *
 * The matrix of `BILLING_PROVIDER`, tenancy and keys; an app's own provider;
 * and the promise that the `stripe` package is loaded only when billing is on
 * with Stripe chosen. That last is checked twice: at run time (a mock of the
 * package records whether it was ever evaluated), and in the tree (nothing
 * but the adapter imports the package, and nothing imports the adapter but
 * the one dynamic `import()`), since a static import anywhere would load it
 * on every install.
 *
 * @see lib/billing/config.ts
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockEnv = vi.hoisted(() => ({
  TENANCY_MODE: 'multi',
  BILLING_PROVIDER: undefined as string | undefined,
  STRIPE_SECRET_KEY: undefined as string | undefined,
  STRIPE_WEBHOOK_SECRET: undefined as string | undefined,
}));
vi.mock('@/lib/env', () => ({ env: mockEnv }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const loaded = vi.hoisted(() => ({ stripe: false }));
vi.mock('stripe', () => {
  loaded.stripe = true;
  class Stripe {
    static errors = {
      StripeInvalidRequestError: class extends Error {},
      StripeSignatureVerificationError: class extends Error {},
    };
  }
  return { default: Stripe };
});

const appBilling = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock('@/lib/app/billing', () => ({ initAppBilling: () => appBilling.init() }));
vi.mock('@/lib/app/entitlements', () => ({ initAppEntitlements: vi.fn() }));

import {
  __resetBillingProviderForTests,
  billingEnabled,
  billingProvider,
  billingProviderChargesWithoutCustomer,
  billingProviderOneOffCheckout,
  billingProviderState,
  billingProviderTaxCapability,
} from '@/lib/billing/config';
import { __resetBillingPlansForTests } from '@/lib/billing/plans';
import {
  BillingCustomerMissingError,
  BillingPriceMissingError,
  registerBillingProvider,
  type BillingProvider,
} from '@/lib/billing/provider';

function setEnv(values: Partial<typeof mockEnv>): void {
  Object.assign(mockEnv, {
    TENANCY_MODE: 'multi',
    BILLING_PROVIDER: undefined,
    STRIPE_SECRET_KEY: undefined,
    STRIPE_WEBHOOK_SECRET: undefined,
    ...values,
  });
}

const STRIPE_ON = {
  BILLING_PROVIDER: 'stripe',
  STRIPE_SECRET_KEY: 'sk_test_x',
  STRIPE_WEBHOOK_SECRET: 'whsec_x',
};

function fakeProvider(
  key: string,
  tax?: 'calculates' | 'own',
  oneOffCheckout?: boolean
): BillingProvider {
  const capabilities = {
    ...(tax ? { tax } : {}),
    ...(oneOffCheckout !== undefined ? { oneOffCheckout } : {}),
  };
  return {
    key,
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
    // An adapter that sells packs implements both methods (round 3).
    ...(oneOffCheckout ? { createPackCheckout: vi.fn(), fetchPayment: vi.fn() } : {}),
  } as unknown as BillingProvider;
}

beforeEach(() => {
  setEnv({});
  appBilling.init.mockReset();
  __resetBillingPlansForTests();
  __resetBillingProviderForTests();
});

describe('billingProviderState', () => {
  it.each([
    ['unset', {}, { on: false, reason: 'unset', providerKey: null }],
    [
      'set at single',
      { ...STRIPE_ON, TENANCY_MODE: 'single' },
      { on: false, reason: 'single_tenant', providerKey: 'stripe' },
    ],
    [
      'stripe with no keys',
      { BILLING_PROVIDER: 'stripe' },
      { on: false, reason: 'not_configured', providerKey: 'stripe' },
    ],
    [
      'stripe with only the secret key',
      { BILLING_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_x' },
      { on: false, reason: 'not_configured', providerKey: 'stripe' },
    ],
    ['stripe with both keys', STRIPE_ON, { on: true, providerKey: 'stripe' }],
    [
      'a provider nothing registers',
      { BILLING_PROVIDER: 'paddle' },
      { on: false, reason: 'unknown_provider', providerKey: 'paddle' },
    ],
  ])('%s', (_name, values, expected) => {
    setEnv(values);
    expect(billingProviderState()).toEqual(expected);
    expect(billingEnabled()).toBe(expected.on);
  });

  it('turns on a provider the app registers, once its own keys are set', () => {
    let keysSet = false;
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'paddle',
        create: () => fakeProvider('paddle'),
        configured: () => keysSet,
      });
    });
    setEnv({ BILLING_PROVIDER: 'paddle' });

    expect(billingProviderState()).toMatchObject({ on: false, reason: 'not_configured' });
    keysSet = true;
    expect(billingProviderState()).toEqual({ on: true, providerKey: 'paddle' });
  });

  it('says registration failed, and stays off, when the app’s init threw after registering', () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({ key: 'paddle', create: () => fakeProvider('paddle') });
      throw new Error('a later plan was wrong');
    });
    setEnv({ BILLING_PROVIDER: 'paddle' });

    // Rolled back with the plans: no half-registered provider is selectable.
    expect(billingProviderState()).toEqual({
      on: false,
      reason: 'registration_failed',
      providerKey: 'paddle',
    });
  });
});

describe('registerBillingProvider', () => {
  it.each([
    ['core’s own key', { key: 'stripe', create: () => fakeProvider('stripe') }],
    ['a key that is not a key', { key: 'Pad dle', create: () => fakeProvider('x') }],
    ['no create()', { key: 'paddle' }],
    [
      'a tax capability that is not one',
      { key: 'paddle', create: () => fakeProvider('x'), tax: 'none' },
    ],
  ])('refuses %s', (_name, registration) => {
    expect(() =>
      registerBillingProvider(registration as Parameters<typeof registerBillingProvider>[0])
    ).toThrow();
  });

  it('names the tax capabilities it takes when refusing one (t-1210)', () => {
    expect(() =>
      registerBillingProvider({
        key: 'paddle',
        create: () => fakeProvider('paddle'),
        tax: 'yes' as unknown as 'own',
      })
    ).toThrow(
      'Billing provider "paddle" declares tax "yes"; it must be calculates or own, or left out'
    );
  });
});

describe('billingProviderTaxCapability (t-1210)', () => {
  it('is known for stripe without building it, and undefined when nothing is named', () => {
    setEnv({});
    expect(billingProviderTaxCapability()).toBeUndefined();
    loaded.stripe = false;
    setEnv({ BILLING_PROVIDER: 'stripe' });
    expect(billingProviderTaxCapability()).toBe('calculates');
    expect(loaded.stripe).toBe(false);
  });

  it('reads an app’s provider from its registration, without building it', () => {
    const create = vi.fn(() => fakeProvider('mor', 'own'));
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({ key: 'mor', create, tax: 'own' });
      registerBillingProvider({ key: 'plain', create: () => fakeProvider('plain') });
    });
    setEnv({ BILLING_PROVIDER: 'mor' });
    expect(billingProviderTaxCapability()).toBe('own');
    expect(create).not.toHaveBeenCalled();
    setEnv({ BILLING_PROVIDER: 'plain' });
    expect(billingProviderTaxCapability()).toBeUndefined();
    setEnv({ BILLING_PROVIDER: 'nobody' });
    expect(billingProviderTaxCapability()).toBeUndefined();
  });
});

describe('billingProvider', () => {
  it('is null, and never loads the stripe package, while billing is off', async () => {
    loaded.stripe = false;
    for (const values of [
      {},
      { BILLING_PROVIDER: 'stripe' },
      { ...STRIPE_ON, TENANCY_MODE: 'single' },
    ]) {
      setEnv(values);
      expect(await billingProvider()).toBeNull();
    }
    expect(loaded.stripe).toBe(false);
  });

  it('loads the stripe package once Stripe is chosen and configured, and builds it once', async () => {
    loaded.stripe = false;
    setEnv(STRIPE_ON);

    const first = await billingProvider();
    const second = await billingProvider();

    expect(loaded.stripe).toBe(true);
    expect(first?.key).toBe('stripe');
    expect(second).toBe(first);
  });

  it('builds an app’s provider from its create(), and refuses one that reports another key', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({ key: 'paddle', create: () => fakeProvider('paddle') });
      registerBillingProvider({ key: 'liar', create: () => fakeProvider('paddle') });
    });
    setEnv({ BILLING_PROVIDER: 'paddle' });
    expect((await billingProvider())?.key).toBe('paddle');

    __resetBillingProviderForTests();
    setEnv({ BILLING_PROVIDER: 'liar' });
    await expect(billingProvider()).rejects.toThrow(/reports its key/);
  });

  it('refuses to build an adapter whose tax capability differs from its registration (t-1210)', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'same',
        create: () => fakeProvider('same', 'own'),
        tax: 'own',
      });
      registerBillingProvider({
        key: 'under',
        create: () => fakeProvider('under'),
        tax: 'calculates',
      });
      registerBillingProvider({ key: 'over', create: () => fakeProvider('over', 'calculates') });
    });
    setEnv({ BILLING_PROVIDER: 'same' });
    expect((await billingProvider())?.capabilities).toEqual({ tax: 'own' });

    __resetBillingProviderForTests();
    setEnv({ BILLING_PROVIDER: 'under' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "under" is registered with tax calculates and declares capabilities.tax none'
    );

    __resetBillingProviderForTests();
    setEnv({ BILLING_PROVIDER: 'over' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "over" is registered with tax none and declares capabilities.tax calculates'
    );
  });

  it('tries again after a build that threw', async () => {
    let attempts = 0;
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'flaky',
        create: () => {
          attempts += 1;
          if (attempts === 1) throw new Error('not yet');
          return fakeProvider('flaky');
        },
      });
    });
    setEnv({ BILLING_PROVIDER: 'flaky' });

    await expect(billingProvider()).rejects.toThrow('not yet');
    expect((await billingProvider())?.key).toBe('flaky');
  });
});

describe('the stripe package is reachable only through the dynamic import', () => {
  const root = process.cwd();
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === 'node_modules' ? [] : sources(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }
  const files = ['lib', 'app', 'components', 'proxy.ts']
    .map((p) => join(root, p))
    .flatMap((p) => (statSync(p).isDirectory() ? sources(p) : [p]));

  it('nothing but the adapter imports the stripe package', () => {
    const importers = files
      .filter((file) =>
        /from ['"]stripe['"]|import\(['"]stripe['"]\)|require\(['"]stripe['"]\)/.test(
          readFileSync(file, 'utf8')
        )
      )
      .map((file) => relative(root, file));
    expect(importers).toEqual(['lib/billing/providers/stripe.ts']);
  });

  it('nothing imports the adapter statically; config.ts loads it with import()', () => {
    const statically = files
      .filter((file) =>
        /from ['"]@\/lib\/billing\/providers\/stripe['"]/.test(readFileSync(file, 'utf8'))
      )
      .map((file) => relative(root, file));
    expect(statically).toEqual([]);
    expect(readFileSync(join(root, 'lib/billing/config.ts'), 'utf8')).toMatch(
      /await import\('@\/lib\/billing\/providers\/stripe'\)/
    );
  });
});

describe('registerBillingProvider and oneOffCheckout (§144 t-1217)', () => {
  it.each([
    ['a string', 'yes'],
    ['a number', 1],
    ['null', null],
    ['an object', {}],
  ])('refuses %s, naming the key and the value', (_name, value) => {
    expect(() =>
      registerBillingProvider({
        key: 'paddle',
        create: () => fakeProvider('paddle'),
        oneOffCheckout: value as unknown as boolean,
      })
    ).toThrow(
      `Billing provider "paddle" declares oneOffCheckout ${JSON.stringify(value)}; it must be true, false, or left out`
    );
  });

  it.each([
    ['true', true],
    ['false', false],
    ['left out', undefined],
  ])('accepts %s, and keeps it on the registration', (_name, value) => {
    let registered = false;
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'paddle',
        create: () => fakeProvider('paddle', undefined, value),
        ...(value !== undefined ? { oneOffCheckout: value } : {}),
      });
      registered = true;
    });
    setEnv({ BILLING_PROVIDER: 'paddle' });

    expect(billingProviderOneOffCheckout()).toBe(value === true);
    expect(registered).toBe(true);
  });
});

describe('billingProviderOneOffCheckout (§144 t-1217)', () => {
  it('is false when no provider is named, without initialising the app', () => {
    setEnv({});
    expect(billingProviderOneOffCheckout()).toBe(false);
    expect(appBilling.init).not.toHaveBeenCalled();
  });

  it('is true for stripe without building it', () => {
    loaded.stripe = false;
    setEnv({ BILLING_PROVIDER: 'stripe' });
    expect(billingProviderOneOffCheckout()).toBe(true);
    expect(loaded.stripe).toBe(false);
  });

  it('reads an app’s provider from its registration, without building it, and is false for an unregistered key', () => {
    const create = vi.fn(() => fakeProvider('packs', undefined, true));
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({ key: 'packs', create, oneOffCheckout: true });
      registerBillingProvider({ key: 'subs', create: () => fakeProvider('subs') });
    });

    setEnv({ BILLING_PROVIDER: 'packs' });
    expect(billingProviderOneOffCheckout()).toBe(true);
    expect(create).not.toHaveBeenCalled();

    setEnv({ BILLING_PROVIDER: 'subs' });
    expect(billingProviderOneOffCheckout()).toBe(false);

    setEnv({ BILLING_PROVIDER: 'nobody' });
    expect(billingProviderOneOffCheckout()).toBe(false);
  });
});

describe('building an adapter against its oneOffCheckout registration (§144 t-1217)', () => {
  it('builds an adapter whose capability matches, true or false or both left out', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'on',
        create: () => fakeProvider('on', undefined, true),
        oneOffCheckout: true,
      });
      registerBillingProvider({
        key: 'off',
        create: () => fakeProvider('off', undefined, false),
        oneOffCheckout: false,
      });
      registerBillingProvider({ key: 'none', create: () => fakeProvider('none') });
    });

    for (const key of ['on', 'off', 'none']) {
      __resetBillingProviderForTests();
      setEnv({ BILLING_PROVIDER: key });
      expect((await billingProvider())?.key).toBe(key);
    }
  });

  it('refuses an adapter that declares oneOffCheckout without both methods (review round 3)', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'half',
        create: () =>
          ({
            key: 'half',
            capabilities: { oneOffCheckout: true },
            createPackCheckout: vi.fn(),
          }) as unknown as BillingProvider,
        oneOffCheckout: true,
      });
    });
    setEnv({ BILLING_PROVIDER: 'half' });
    await expect(billingProvider()).rejects.toThrow(
      'declares oneOffCheckout and must implement createPackCheckout and fetchPayment'
    );
  });

  it('refuses an adapter that differs from its registration, naming both', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'under',
        create: () => fakeProvider('under'),
        oneOffCheckout: true,
      });
      registerBillingProvider({
        key: 'over',
        create: () => fakeProvider('over', undefined, true),
      });
    });

    setEnv({ BILLING_PROVIDER: 'under' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "under" is registered with oneOffCheckout true and declares capabilities.oneOffCheckout false'
    );

    __resetBillingProviderForTests();
    setEnv({ BILLING_PROVIDER: 'over' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "over" is registered with oneOffCheckout false and declares capabilities.oneOffCheckout true'
    );
  });

  it('still refuses a tax mismatch first when both differ', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'both',
        create: () => fakeProvider('both', undefined, true),
        tax: 'own',
      });
    });
    setEnv({ BILLING_PROVIDER: 'both' });
    await expect(billingProvider()).rejects.toThrow(/registered with tax own/);
  });
});

describe('the provider’s missing-thing errors', () => {
  it('BillingPriceMissingError names the lookup key it could not find', () => {
    const error = new BillingPriceMissingError('pack_10');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('BillingPriceMissingError');
    expect(error.priceLookupKey).toBe('pack_10');
    expect(error.message).toContain('"pack_10"');
  });

  it('BillingCustomerMissingError names the customer reference it could not find', () => {
    const error = new BillingCustomerMissingError('cus_gone');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('BillingCustomerMissingError');
    expect(error.customerRef).toBe('cus_gone');
    expect(error.message).toContain('"cus_gone"');
  });
});

/** An adapter that charges without the customer, with what it declares and implements. */
function charger(key: string, declares: boolean, implement = declares): BillingProvider {
  return {
    key,
    ...(declares ? { capabilities: { chargeWithoutCustomer: true } } : {}),
    ...(implement ? { chargeForPack: vi.fn(), fetchPayment: vi.fn() } : {}),
  } as unknown as BillingProvider;
}

describe('registerBillingProvider and chargeWithoutCustomer (§144 t-1218)', () => {
  it.each([
    ['a string', 'yes'],
    ['a number', 1],
    ['null', null],
  ])('refuses %s, naming the key and the value', (_name, value) => {
    expect(() =>
      registerBillingProvider({
        key: 'paddle',
        create: () => fakeProvider('paddle'),
        chargeWithoutCustomer: value as unknown as boolean,
      })
    ).toThrow(
      `Billing provider "paddle" declares chargeWithoutCustomer ${JSON.stringify(value)}; it must be true, false, or left out`
    );
  });
});

describe('billingProviderChargesWithoutCustomer (§144 t-1218)', () => {
  it('is false when no provider is named, without initialising the app', () => {
    setEnv({});
    expect(billingProviderChargesWithoutCustomer()).toBe(false);
    expect(appBilling.init).not.toHaveBeenCalled();
  });

  it('is true for stripe without building it', () => {
    loaded.stripe = false;
    setEnv({ BILLING_PROVIDER: 'stripe' });
    expect(billingProviderChargesWithoutCustomer()).toBe(true);
    expect(loaded.stripe).toBe(false);
  });

  it('reads an app’s provider from its registration, without building it', () => {
    const create = vi.fn(() => charger('topup', true));
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({ key: 'topup', create, chargeWithoutCustomer: true });
      registerBillingProvider({ key: 'plain', create: () => fakeProvider('plain') });
    });

    setEnv({ BILLING_PROVIDER: 'topup' });
    expect(billingProviderChargesWithoutCustomer()).toBe(true);
    expect(create).not.toHaveBeenCalled();

    setEnv({ BILLING_PROVIDER: 'plain' });
    expect(billingProviderChargesWithoutCustomer()).toBe(false);

    setEnv({ BILLING_PROVIDER: 'nobody' });
    expect(billingProviderChargesWithoutCustomer()).toBe(false);
  });
});

describe('building an adapter against its chargeWithoutCustomer registration (§144 t-1218)', () => {
  it('builds an adapter whose capability matches its registration', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'charges',
        create: () => charger('charges', true),
        chargeWithoutCustomer: true,
      });
    });
    setEnv({ BILLING_PROVIDER: 'charges' });
    expect((await billingProvider())?.key).toBe('charges');
  });

  it('refuses an adapter that declares it without chargeForPack and fetchPayment', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'half',
        create: () => charger('half', true, false),
        chargeWithoutCustomer: true,
      });
    });
    setEnv({ BILLING_PROVIDER: 'half' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "half" declares chargeWithoutCustomer and must implement chargeForPack and fetchPayment'
    );
  });

  it('refuses an adapter that differs from its registration, naming both', async () => {
    appBilling.init.mockImplementation(() => {
      registerBillingProvider({
        key: 'under',
        create: () => charger('under', false),
        chargeWithoutCustomer: true,
      });
      registerBillingProvider({ key: 'over', create: () => charger('over', true) });
    });

    setEnv({ BILLING_PROVIDER: 'under' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "under" is registered with chargeWithoutCustomer true and declares capabilities.chargeWithoutCustomer false'
    );

    __resetBillingProviderForTests();
    setEnv({ BILLING_PROVIDER: 'over' });
    await expect(billingProvider()).rejects.toThrow(
      'Billing provider "over" is registered with chargeWithoutCustomer false and declares capabilities.chargeWithoutCustomer true'
    );
  });
});
