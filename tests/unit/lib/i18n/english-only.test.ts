/**
 * English-only catalogue strings (#1450). Staff pages, the orchestration
 * console and API text stay English (§138), but the strings in them that name
 * the tenant come from the catalogue's `englishOnly` namespace, so an app can
 * reword them ("team" for "organisation") with `overridePlatformMessages`.
 *
 * What has to hold: the pseudo-locale copies the namespace through as English;
 * an app's `en` override reaches it, in English and under `en-XA`; a real
 * locale is not told it is missing them; and code with no request formats
 * them, with arguments, from the merged English catalogue.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockLog = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
vi.mock('@/lib/logging', () => ({ logger: mockLog }));

/** What the fork's `initAppMessages()` does in each test. */
const appInit = vi.hoisted(() => ({ run: (): void => {} }));
vi.mock('@/lib/app/messages', () => ({ initAppMessages: () => appInit.run() }));

import en from '@/lib/i18n/messages/en.json';
import {
  catalogueFor,
  overridePlatformMessages,
  registerAppLocale,
  __resetAppMessagesForTests,
} from '@/lib/i18n/registry';
import { englishOnlyTranslator } from '@/lib/i18n/english-only';
import { pseudoLocalize, type MessageTree } from '@/lib/i18n/pseudo';
import { ENGLISH_ONLY_NAMESPACE } from '@/lib/i18n/tags';
import { meterLimitMessage } from '@/lib/tenancy/meters';
import { switchRequiredMessage } from '@/lib/tenancy/entitlements';

/** Every leaf of a tree, as `[dotted key, message]`. */
function leaves(tree: MessageTree, prefix = ''): Array<[string, string]> {
  return Object.entries(tree).flatMap(([key, value]) =>
    typeof value === 'string'
      ? [[`${prefix}${key}`, value] as [string, string]]
      : leaves(value, `${prefix}${key}.`)
  );
}

function subtree(catalogue: MessageTree, key: string): MessageTree {
  const value = catalogue[key];
  if (typeof value !== 'object') throw new Error(`no "${key}" group`);
  return value;
}

beforeEach(() => {
  vi.clearAllMocks();
  appInit.run = () => {};
  __resetAppMessagesForTests();
});

describe('the englishOnly namespace', () => {
  it('is the platform’s, top level, under the name the generator skips', () => {
    expect(ENGLISH_ONLY_NAMESPACE).toBe('englishOnly');
    expect(leaves(en.englishOnly).length).toBeGreaterThan(0);
  });

  it('is copied through the pseudo-locale unchanged, while the rest is accented', () => {
    const pseudo = catalogueFor('en-XA');
    expect(subtree(pseudo, ENGLISH_ONLY_NAMESPACE)).toEqual(en.englishOnly);
    // The generator still works on everything else.
    expect(subtree(pseudo, 'common').save).toBe('[Šåṽé]');
  });

  it('passes through only at the top level: a nested key of that name is accented', () => {
    const out = pseudoLocalize({ admin: { englishOnly: 'Save' }, englishOnly: { x: 'Save' } });
    expect(out).toEqual({ admin: { englishOnly: '[Šåṽé]' }, englishOnly: { x: 'Save' } });
  });

  it('takes an app’s en override, in English and under the pseudo-locale alike', () => {
    appInit.run = () => {
      overridePlatformMessages('en', {
        englishOnly: { staff: { orgs: { title: 'Teams' } } },
      });
    };
    expect(
      subtree(subtree(subtree(catalogueFor('en'), 'englishOnly'), 'staff'), 'orgs').title
    ).toBe('Teams');
    expect(
      subtree(subtree(subtree(catalogueFor('en-XA'), 'englishOnly'), 'staff'), 'orgs').title
    ).toBe('Teams');
  });

  it('is not counted as missing from an app locale', () => {
    appInit.run = () => {
      registerAppLocale('fr', { common: { save: 'Enregistrer' } });
    };
    catalogueFor('fr');
    const missing = mockLog.warn.mock.calls.filter(([msg]) =>
      String(msg).includes('missing from an app locale')
    );
    expect(missing).toHaveLength(1);
    const keys = (missing[0][1] as { keys: string[]; count: number }).keys;
    expect(keys.some((k) => k.startsWith(`${ENGLISH_ONLY_NAMESPACE}.`))).toBe(false);
    // The count is of translatable keys only.
    const translatable = leaves(en as unknown as MessageTree).filter(
      ([k]) => !k.startsWith(`${ENGLISH_ONLY_NAMESPACE}.`)
    ).length;
    expect((missing[0][1] as { count: number }).count).toBe(translatable - 1);
    // And an app locale still shows them, in English.
    expect(
      subtree(subtree(subtree(catalogueFor('fr'), 'englishOnly'), 'staff'), 'orgs').title
    ).toBe(en.englishOnly.staff.orgs.title);
  });
});

describe('englishOnlyTranslator', () => {
  it('formats a message with its arguments from the English catalogue', () => {
    const t = englishOnlyTranslator('englishOnly.api.meters');
    expect(t('limitReached', { limit: '5000', label: 'Seats' })).toBe(
      "Your organisation has reached its limit of 5000 for Seats. Ask whoever manages your organisation's account to raise it."
    );
  });

  it('formats plurals and selects', () => {
    const t = englishOnlyTranslator('englishOnly.orchestration.moveModelUses');
    expect(t('skipped', { count: 1 })).toBe('1 organisation skipped.');
    expect(t('skipped', { count: 3 })).toBe('3 organisations skipped.');
  });

  it('reads an app’s en override, registered after the translator module loaded', () => {
    appInit.run = () => {
      overridePlatformMessages('en', {
        englishOnly: {
          api: {
            meters: {
              limitReached:
                'Your team has reached its limit of {limit} for {label}. Ask whoever manages your team to raise it.',
            },
          },
        },
      });
    };
    expect(meterLimitMessage({ limit: 3, label: 'Seats' })).toBe(
      'Your team has reached its limit of 3 for Seats. Ask whoever manages your team to raise it.'
    );
  });

  it('gives a refusal the platform’s English when nothing is overridden', () => {
    expect(switchRequiredMessage('no_such_switch')).toBe(
      "Your organisation does not have no_such_switch. Ask whoever manages your organisation's account to switch it on."
    );
  });

  it('is English whatever locales are registered', () => {
    appInit.run = () => {
      registerAppLocale('fr', {
        englishOnly: { api: { meters: { limitReached: 'Limite {limit} {label}' } } },
      });
    };
    expect(meterLimitMessage({ limit: 3, label: 'Seats' })).toMatch(/^Your organisation has/);
  });
});
