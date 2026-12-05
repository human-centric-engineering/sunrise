/**
 * English-only strings outside a request (#1450).
 *
 * Some English that §138 ruled stays English is still read from the
 * catalogue, under `englishOnly`, so an app can reword it with
 * `overridePlatformMessages('en', …)`: a fork that calls the tenant a team
 * rather than an organisation, say. A page reads it like any other string
 * (`getTranslations('englishOnly.staff.orgs')`). Code with no request, such
 * as a refusal a route answers with, reads it here: from the built English
 * catalogue, the platform's strings with the app's `en` overrides merged in,
 * whoever asked and whatever language they read. API text never depends on
 * the caller's language.
 *
 * Server-only in practice: it reads the registry, which brings the catalogue
 * and the ICU parser. A module that a client component imports takes a
 * translator from its caller instead (`getUserFacingError`).
 *
 * @see .context/ui/i18n.md
 */

import { createTranslator, type NamespaceKeys, type NestedKeyOf } from 'next-intl';
import { messagesFor, type Messages } from '@/lib/i18n/catalogue';
import { DEFAULT_TIME_ZONE, I18N_FORMATS } from '@/lib/i18n/format';
import { DEFAULT_LOCALE } from '@/lib/i18n/tags';

/** A namespace under `englishOnly`: `englishOnly.api.meters`, … */
export type EnglishOnlyNamespace = Extract<
  NamespaceKeys<Messages, NestedKeyOf<Messages>>,
  `englishOnly.${string}`
>;

/** What {@link englishOnlyTranslator} returns for namespace `N`. */
export type EnglishOnlyTranslator<N extends EnglishOnlyNamespace> = ReturnType<
  typeof createTranslator<Messages, N>
>;

/**
 * A translator over the English catalogue for one English-only namespace,
 * synchronous and with no request: `t('limitReached', { limit, label })`.
 * Built on each call, so an override the app registers is always seen; the
 * catalogue itself is built once.
 */
export function englishOnlyTranslator<N extends EnglishOnlyNamespace>(
  namespace: N
): EnglishOnlyTranslator<N> {
  return createTranslator({
    locale: DEFAULT_LOCALE,
    messages: messagesFor(DEFAULT_LOCALE),
    namespace,
    timeZone: DEFAULT_TIME_ZONE,
    formats: I18N_FORMATS,
  });
}
