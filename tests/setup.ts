/**
 * Global Test Setup
 *
 * This file runs before all tests and sets up:
 * - Testing Library matchers
 * - Global mocks for Next.js modules
 * - Environment variables for testing
 */

/**
 * Set up test environment variables BEFORE any imports
 * This is critical because lib/env.ts validates environment variables at module load time
 */
// Use Object.defineProperty to set read-only NODE_ENV
Object.defineProperty(process.env, 'NODE_ENV', {
  value: 'test',
  writable: true,
  enumerable: true,
  configurable: true,
});
process.env.DATABASE_URL = 'postgresql://test:test@localhost:5432/test';
process.env.BETTER_AUTH_SECRET = 'test-secret-key-for-testing-only';
process.env.BETTER_AUTH_URL = 'http://localhost:3000';
process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';

// Email disabled by default in tests (prevents accidental email sending)
process.env.RESEND_API_KEY = '';
process.env.EMAIL_FROM = 'test@example.com';

// Rate-limit middleware disabled by default in tests. Unit and component
// tests exercise route handlers directly, so the project-root middleware
// (`middleware.ts`) doesn't normally run — but `applyRateLimit` is callable
// from any test and respects this flag, so setting it makes any incidental
// invocation a no-op. Tests that specifically exercise the rate-limit
// middleware OR want to verify section-tier behaviour at the route layer
// must clear this in their own `beforeEach` and reset bucket state per test.
process.env.RATE_LIMIT_BYPASS = 'true';

// The `/vitest` entry, not the bare package. The bare one registers the
// matchers on the global `expect` and types them by augmenting the `jest`
// namespace — which vitest ≤ 4 merged into its own `Assertion` for
// compatibility and vitest 5 does not, so on 5 every `toBeInTheDocument`
// fails type-check (7,419 errors when this was bumped). `/vitest` extends
// vitest's `expect` directly and augments `vitest`'s `Assertion`.
import '@testing-library/jest-dom/vitest';

// `findBy…` resolves on the commit that shows an element, and Testing Library's
// short wait usually lets the passive effects from that commit run. When they
// miss it, an assertion on what they did fails at random: `<SaveError>` moving
// focus failed main's CI at the 0.17.0 cut (t-995). So every async query and
// user-event call ends with those effects run.
if (typeof document !== 'undefined') {
  const { configure, getConfig } = await import('@testing-library/react/pure');
  const { reactEffects } = await import('@/tests/helpers/flush-react-effects');
  const { asyncWrapper } = getConfig();
  configure({
    asyncWrapper: async (cb) => {
      try {
        return await asyncWrapper(cb);
      } finally {
        reactEffects.flush();
      }
    },
  });
}
import { expect, vi, afterEach, afterAll } from 'vitest';

/**
 * Refuse real network requests.
 *
 * A component that fetches on mount, in a test that hasn't stubbed `fetch`,
 * issues a genuine HTTP request. happy-dom's document URL is
 * `http://localhost:3000`, so a relative path resolves against it and the
 * suite spends the run connecting to a dev server that isn't there —
 * ~470 `ECONNREFUSED ::1:3000` lines per full run before this guard.
 *
 * Nothing failed because of it, but every one of those is a socket opened
 * during a test, and one still in flight when Vitest tears the environment
 * down is the shape of the `EnvironmentTeardownError` reported on #597.
 *
 * **It has to hook here, not `globalThis.fetch`.** happy-dom ships its own
 * fetch implementation (`happy-dom/lib/fetch/`) over `node:http`, and binds
 * its module references at import time — before this file runs. Patching
 * `globalThis.fetch`, or `node:http`'s `request`, intercepts none of it. That
 * is why the traffic was so hard to attribute: it appears in the output with
 * no test name attached, because it lands after the test that caused it.
 *
 * The rejection deliberately matches what happy-dom itself throws for a failed
 * connection — a `DOMException` named `NetworkError` (`happy-dom/lib/fetch/
 * Fetch.js:540`), not a `TypeError` — so a test that asserts on the error shape
 * sees no change. A test that *wants* a response must stub it:
 * `vi.stubGlobal('fetch', vi.fn())`, or mock the module that calls it.
 *
 * Known wart: happy-dom brackets this hook with `startTask()` / `endTask()` and
 * no `try/finally` (same file, ~line 115), so throwing here leaks one async
 * task. Nothing in the suite is affected — vitest tears down with `abort()`,
 * which resets the counters — but a test that awaits
 * `happyDOM.waitUntilComplete()` after a blocked request will hang to the 30s
 * timeout. Returning a `Response` is the only non-throwing exit the interceptor
 * offers, and that would turn a rejection into a success, which is the larger
 * lie.
 */
{
  interface InterceptedRequest {
    request: { url: string; signal?: AbortSignal };
  }
  interface HappyDomFetchSettings {
    interceptor: {
      // happy-dom `await`s the async hook, so a plain `void` return is a valid
      // "carry on with the real request" answer.
      beforeAsyncRequest?: (ctx: InterceptedRequest) => Promise<Response | void> | void;
      beforeSyncRequest?: (ctx: InterceptedRequest) => void;
    } | null;
  }
  const happyDom = (globalThis as { happyDOM?: { settings?: { fetch?: HappyDomFetchSettings } } })
    .happyDOM;

  const blocked = (url: string): DOMException =>
    new DOMException(
      `Blocked a real network request to ${url}. Tests must not reach the ` +
        `network: stub it with vi.stubGlobal('fetch', …), or mock the module ` +
        `that issues it. See tests/setup.ts.`,
      'NetworkError'
    );

  // happy-dom's interceptor signals refusal by throwing; node's rejects. Same
  // error either way, built once, so the two halves cannot drift.
  const refuse = (url: string): never => {
    throw blocked(url);
  };

  // Fail loud if the hook point moves. `settings.fetch.interceptor` is not a
  // stable API across happy-dom majors, and a silently-skipped guard restores
  // ~470 real connections per run with nothing pointing at the cause — the
  // original #597 diagnosis took five attempts precisely because this traffic
  // arrives unattributed.
  //
  // Keyed on the user-agent rather than on `globalThis.happyDOM`, so a rename
  // of that object still trips the check instead of skipping in silence — and
  // rather than on `typeof window`, which fires for ANY DOM environment. That
  // second point is not hypothetical: `jsdom` is a runtime dependency of this
  // repo, so `--environment jsdom` or a per-file `@vitest-environment jsdom`
  // would otherwise fail every affected file with a message blaming a
  // happy-dom upgrade that never happened. A non-happy-dom DOM environment
  // simply gets no guard, which is the status quo for it.
  const isHappyDom =
    typeof navigator !== 'undefined' && /happydom/i.test(navigator.userAgent ?? '');
  if (isHappyDom && !happyDom?.settings?.fetch) {
    throw new Error(
      'tests/setup.ts: happy-dom is the environment but `window.happyDOM.settings.fetch` ' +
        'is missing, so the network guard did not install. The hook point has probably ' +
        'moved in a happy-dom upgrade — re-point it rather than removing this check. ' +
        'See #597.'
    );
  }

  // happy-dom runs this hook BEFORE its own aborted-signal check
  // (`Fetch.js:115` vs `:127`), so refusing unconditionally would pre-empt
  // `AbortError` with `NetworkError` — silently disabling every
  // `if (err.name === 'AbortError') return` branch under test, of which
  // `chat-interface.tsx` and `approval-card.tsx` each have one. Mirror
  // happy-dom's check first so an aborted request still rejects as an abort.
  const refuseUnlessAborted = ({ request }: InterceptedRequest): void => {
    // happy-dom's own `data:` branch sits *after* this hook (`Fetch.js:133`),
    // so an unconditional refusal would block a URI that opens no socket at
    // all. Returning without throwing lets happy-dom resolve it normally.
    if (/^(data|blob):/i.test(request.url)) return;

    if (request.signal?.aborted) {
      throw (
        request.signal.reason ?? new DOMException('signal is aborted without reason', 'AbortError')
      );
    }
    return refuse(request.url);
  };

  if (happyDom?.settings?.fetch) {
    happyDom.settings.fetch.interceptor = {
      beforeAsyncRequest: refuseUnlessAborted,
      beforeSyncRequest: refuseUnlessAborted,
    };
  }

  /**
   * The same refusal for the node environment, which has no interceptor.
   *
   * The hook above is happy-dom's, so it only covers the 479 files that opt
   * into a DOM. Since `vitest.config.ts` defaults to `node`, the other 605 ran
   * against real undici with nothing in the way — the guard did not fail, it
   * simply was not there, which is the quieter half of the same problem it was
   * written for.
   *
   * Patching `globalThis.fetch` is right *here* and wrong for happy-dom, for
   * the reason the comment above gives: happy-dom binds its own fetch at import
   * time and never consults this global. Under node it is the only fetch there
   * is.
   *
   * Rejects rather than throws, because `fetch` never throws synchronously and
   * a test doing `await expect(...).rejects` should see the same shape it saw
   * under happy-dom. `vi.stubGlobal('fetch', …)` still overrides it, which is
   * the documented escape hatch.
   */
  if (!isHappyDom) {
    const realFetch = globalThis.fetch;
    const urlOf = (input: RequestInfo | URL): string => {
      if (typeof input === 'string') return input;
      if (input instanceof URL) return input.href;
      return input.url;
    };

    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      // `data:` and `blob:` open no socket; happy-dom resolves them normally,
      // so node must too or the two environments disagree.
      if (/^(data|blob):/i.test(url)) return realFetch(input, init);

      const signal =
        init?.signal ?? (typeof input === 'object' && 'signal' in input ? input.signal : null);
      if (signal?.aborted) {
        // `reason` is `any` and a test may set it to anything; only pass it on
        // when it is throwable, so the rejection is always an Error.
        const reason: unknown = signal.reason;
        return Promise.reject(
          reason instanceof Error
            ? reason
            : new DOMException('signal is aborted without reason', 'AbortError')
        );
      }
      return Promise.reject(blocked(url));
    };
  }
}

/**
 * Mock Next.js navigation hooks
 *
 * These are used frequently in components but need to be mocked for testing.
 *
 * The router comes from `createMockRouter()` rather than a literal so this
 * default stays complete as `AppRouterInstance` grows. Nothing type-checks a
 * `vi.mock` factory, so an incomplete literal here would not fail the build —
 * it would just hand every component that relies on this default a router
 * missing the new member, silently. That is the majority of the suite.
 *
 * The factory is imported *inside* an async mock factory on purpose:
 * `vi.mock` is hoisted above the import block, so referencing a top-level
 * import here risks a use-before-initialization error. A dynamic import runs
 * when the factory does, which is after module init.
 */
vi.mock('next/navigation', async () => {
  const { createMockRouter } = await import('@/tests/types/mocks');
  return {
    useRouter: vi.fn(() => createMockRouter()),
    usePathname: vi.fn(() => '/'),
    useSearchParams: vi.fn(() => new URLSearchParams()),
    useParams: vi.fn(() => ({})),
    redirect: vi.fn(),
    notFound: vi.fn(),
    unstable_rethrow: vi.fn(),
  };
});

/**
 * next-intl, read from the real source catalogue (§138 t-1073).
 *
 * Components take their text from `lib/i18n/messages/en.json`, so a test
 * renders the English a viewer sees with no provider wrapper, and a key the
 * catalogue lacks fails the test. `next-intl/server` cannot load outside a
 * request, so it is replaced outright. See `tests/helpers/i18n.ts`; a file
 * that needs another locale mocks the module itself.
 */
vi.mock('next-intl', async (importOriginal) => {
  const { nextIntlClientMock } = await import('@/tests/helpers/i18n');
  return { ...(await importOriginal<typeof import('next-intl')>()), ...nextIntlClientMock };
});
vi.mock('next-intl/server', async () => {
  // Load the client mock first. The helper imports `next-intl`, so a file that
  // reaches `next-intl/server` first (a server page) would otherwise build the
  // client mock from inside the helper's own evaluation, get it half-built,
  // and leave its client components on the real hooks (§138 t-1074).
  await import('next-intl');
  const { nextIntlServerMock } = await import('@/tests/helpers/i18n');
  return nextIntlServerMock;
});

/**
 * Mock Next.js headers
 *
 * Used in Server Components and API routes
 */
vi.mock('next/headers', () => ({
  cookies: vi.fn(() => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    has: vi.fn(),
    getAll: vi.fn(() => []),
  })),
  headers: vi.fn(() => new Map()),
}));

/**
 * Pin the provider-eligibility seam to "registers nothing", for every test file.
 *
 * Same class as the brand pin below, and it arrived the same way: the seam's
 * auto-wire is lazy (`ensureWired` in `provider-eligibility.ts` imports this
 * scaffold on the first `resolveEligibleProviders`), so a fork that fills
 * `lib/app/llm-providers.ts` has its live rule applied inside the CORE suite.
 * Measured on a fork-shaped fill: 23 failures across four files that had done
 * nothing wrong — identity-default assertions get the fork's filtered copy, and
 * a test registering its own rule hits "a different resolver is already
 * registered" when the lazy wire runs the fork's registrar underneath it.
 *
 * Global rather than per-file for the reason spelled out under the brand pin:
 * enumerating call sites fixes the files a review named and does nothing about
 * the next one written. The two wiring tests that need the real thing override
 * this with their own `vi.mock`, and `defaults.test.ts` reads the genuine
 * scaffold with `vi.importActual` — which is what keeps "seams ship empty" able
 * to FAIL in a fork rather than being mocked into always passing.
 */
vi.mock('@/lib/app/llm-providers', () => ({
  registerAppProviderEligibility: () => {
    // Registers nothing, which is precisely Sunrise's shipped default.
  },
}));

/**
 * Pin the brand seam to "unconfigured", for every test file (#661).
 *
 * `BRAND` resolves from `lib/app/brand.ts`, a committed file a fork edits. That
 * means a fork's brand changes what `BRAND.name` returns inside the CORE test
 * suite, and dozens of core tests assert brand-derived copy ("Sign in to your
 * Sunrise account", "You've been invited to join Sunrise"). Every one of them
 * would fail in a fork that had done nothing wrong — the "core test a fork
 * cannot satisfy" class #660 is about.
 *
 * Enumerating those call sites was tried twice and was the wrong shape both
 * times: it fixed the files a review named while nothing stopped the next
 * brand-asserting test being written. Filling the seam and running the whole
 * suite gave the real number — seven files, nine cases — so this is global and
 * by construction instead.
 *
 * A test that needs a brand VALUE overrides this with its own HOISTED
 * `vi.mock` — see tests/unit/brand-fork-surfaces.test.tsx, which is the one file
 * that fills the seam and renders every brand-bearing surface with it. Do NOT
 * drive a brand with `vi.doMock` + `vi.resetModules()` + a re-import: the seam is
 * read at module scope, so that races the module graph and failed CI twice. The
 * one test that must read the real scaffold
 * uses `vi.importActual` (tests/unit/lib/app/defaults.test.ts), which is what
 * keeps the "seams ship empty" contract able to fail in a fork rather than
 * being mocked into always passing. Never `vi.doUnmock` this — that REMOVES the
 * pin rather than restoring it; defaults.test.ts fails if any file does.
 */
vi.mock('@/lib/app/brand', async (importOriginal) => {
  // DERIVED from the real module's export list, not a hand-written triple. A
  // fourth brand field added later would otherwise read `undefined` in every
  // test file — silently, since nothing links this factory to the seam.
  const actual = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.keys(actual).map((key) => [key, null]));
});

/**
 * Pin the email-override seam to "overrides nothing", for every test file (#895).
 *
 * Same class as the brand pin above: `emailOverrides` is read from
 * `lib/app/emails.ts`, a committed file a fork fills, so a fork that overrides
 * a template changes what `resolveEmailTemplate` returns inside the CORE suite
 * and reds `tests/unit/lib/email/registry.test.tsx`, which asserts the platform
 * default comes back. The fork has nothing of its own to change to fix it.
 *
 * Tests that need an override `vi.doMock` their own; restore this pin with
 * another `vi.doMock`, never `vi.doUnmock`, which removes it. The one file that
 * must read the real scaffold uses `vi.importActual`
 * (tests/unit/lib/app/defaults.test.ts), which keeps "seams ship empty" able to
 * fail in a fork.
 */
vi.mock('@/lib/app/emails', () => ({ emailOverrides: {} }));

/**
 * Pin the waitlist config seam to "no waitlist", for every test file (§125).
 *
 * Same class as the emails pin: `waitlistConfig` is read from
 * `lib/app/waitlist-config.ts`, a committed file a fork fills, so a fork that
 * has a waitlist would turn on the routes, the admin page and the erasure step
 * inside the CORE suite, and red every core test that asserts they are off.
 * Tests that need a waitlist `vi.doMock` their own config (and call
 * `__resetWaitlistConfigForTests()`); restore this pin with another
 * `vi.doMock`, never `vi.doUnmock`. `defaults.test.ts` reads the real scaffold
 * through `vi.importActual`.
 */
vi.mock('@/lib/app/waitlist-config', () => ({ waitlistConfig: null }));

/**
 * Pin the org-tier admin seam, the user-created seam and the erasure seam to
 * "registers nothing", for every test file (#1125, #1139).
 *
 * Same class as the pins above. Each scaffold is a lazy init that a core
 * registry runs on its first read, and a test-only reset re-arms it, so a fork
 * that fills one has its registrations live inside the CORE suite. Measured on
 * a fork-shaped fill of all three (orchestration closed to org admins, a
 * user-created hook that throws as one reaching a mocked database would, an
 * erasure cleanup hook): 40 failures across eight core files, beside the
 * `defaults.test.ts` rows a fork is meant to fail. Five of those files failed
 * for the closed section alone, where the issue had named three. That is the
 * enumerating failure the brand pin describes, so these are global too.
 *
 * Three files judge a fork's REAL seams and restore them with their own
 * `vi.mock(…, (importOriginal) => importOriginal())`: `defaults.test.ts`
 * ("seams ship empty", which must be able to fail in a fork),
 * `stale-writers.test.ts` (reads the fork's `registerStaleWriter()` calls) and
 * `admin-tier-roster.test.ts` (judges the fork's org-tier pages and the
 * switches they require). A fourth, `setup-seam-pins.test.ts`, reads each
 * real init with `vi.importActual` only to check the pin replaces it. A test that needs a seam filled mocks it itself, as
 * `org-tier-admin-pages.test.ts`, `user-created-hooks.test.ts`,
 * `erasure-hooks-seam.test.ts`, `org-created-hooks.test.ts`,
 * `signup-org.test.ts`, `app-pins.test.ts`, `authorization-safe-mode.test.ts`,
 * `authorization-async.test.ts` and `sealed-stores.test.ts` do.
 * A fork tests its own filled seam in `tests/unit/lib/app/<seam>.test.ts`,
 * which may read the real seam too. `defaults.test.ts` fails any other file
 * that reads a pinned seam past its pin, or unmocks one.
 *
 * Sixteen seams are pinned in this file, not every lazy init in `lib/app/`:
 * the four above (llm-providers, brand, emails, waitlist-config) and the twelve
 * inits below (admin-tier, user-created, erasure, org-created, signup-org,
 * model-pins, entitlements, access-explainer, billing, authorization,
 * sealed-stores, subdomains). The rest are #636's sweep.
 * `tests/unit/setup-seam-pins.test.ts` fails if one of the twelve inits stops
 * being replaced.
 */
// Each keeps the module's other exports, as the brand pin derives its keys: a
// fork may export more from these files, and a mock that dropped it would fail
// any core test whose imports reach it. Only the init is replaced.
vi.mock('@/lib/app/admin-tier', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppOrgTierAdminPages: () => {
    // Opens no page and closes no section: Sunrise's shipped default.
  },
}));
vi.mock('@/lib/app/user-created', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppUserCreatedHooks: () => {
    // Registers no hook: Sunrise's shipped default.
  },
}));
vi.mock('@/lib/app/erasure', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppErasureHooks: () => {
    // Registers no hook and declares no writer: Sunrise's shipped default.
  },
}));
// Not from a measured fill: pinned when the seam was added (t-1061), because a
// filled one changes what `createOrg()` writes, and the lifecycle tests assert
// that write exactly.
vi.mock('@/lib/app/org-created', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppOrgCreatedHooks: () => {
    // Registers no hook: Sunrise's shipped default.
  },
}));
// Pinned when the seam was added (t-1062), for the same reason: a filled one
// changes where every self-serve signup at `multi` lands, which the signup
// hook tests assert exactly.
vi.mock('@/lib/app/signup-org', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppSignupOrgResolver: () => {
    // Registers no resolver: Sunrise's shipped default.
  },
}));
// Pinned when the seam was added (t-1067): a filled one adds the app's pins to
// every model's uses and can refuse every move, which the uses, delete and
// move tests assert exactly.
vi.mock('@/lib/app/model-pins', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppModelPins: () => {
    // Registers no reporter and no check: Sunrise's shipped default.
  },
}));
// From a fork's fill (#1324): ConQuest registers its packages as switches,
// one keyed `lead_gen`. The registry runs the app's init on its first read, so
// that switch landed over the `lead_gen` fixture `admin/layout.test.tsx` and
// `admin-page-viewer-locked.test.ts` register, and both failed in the fork.
vi.mock('@/lib/app/entitlements', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppEntitlements: () => {
    // Registers no switch and no meter: Sunrise's shipped default.
  },
}));

// Pinned when the seam was added (§143 t-1090): a filled one regroups and
// rewords what the access-explainer tests assert exactly.
vi.mock('@/lib/app/access-explainer', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppAccessExplainer: () => {
    // Registers no area, surface, audience or section: Sunrise's shipped default.
  },
}));
// Pinned when the seam was added (§139 t-1093): a filled one registers plans
// that check their switches and meters against the entitlement registry, which
// the switches pin above leaves empty, so a fork's plans would fail to register
// in every core test, and the "no plan registered" assertions would not hold.
vi.mock('@/lib/app/billing', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppBilling: () => {
    // Registers no plan: Sunrise's shipped default.
  },
}));
// From a fork's fill (#1361): `getAuthorizationPolicy()` runs the app's init at
// the top of every guarded path, so a fork's policy decided who could reach
// what in core tests that assert Sunrise's own decision (about 158 cases across
// 36 files in the reporting fork).
vi.mock('@/lib/app/authorization', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppAuthorizationPolicy: () => {
    // Registers no policy: Sunrise's shipped default.
  },
}));
// From a fork's fill (#1359): the sealed-stores registry runs the app's init on
// its first read, so a fork's stores were walked by `resealSealedStores()` in
// `org-provider-keys.test.ts`, whose mocks cannot know the fork's tables.
vi.mock('@/lib/app/sealed-stores', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppSealedStores: () => {
    // Registers no store: Sunrise's shipped default.
  },
}));

// Pinned when the seam was added (§140 t-1136): a filled one reserves names
// and holds or refuses claims that the subdomain tests make and assert. The
// reserved list is a value, not an init, so it is pinned too.
vi.mock('@/lib/app/subdomains', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  appReservedSubdomains: [],
  initAppSubdomains: () => {
    // Registers no name check: Sunrise's shipped default.
  },
}));

// Pinned when the seam was added (t-1269): a filled one registers codes, moves
// the hourly limit and changes how long entries are kept, all of which the
// problem log's own tests assert.
vi.mock('@/lib/app/problem-log', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  initAppProblemLog: () => {
    // Registers no area, code or setting: Sunrise's shipped default.
  },
}));

/**
 * Mock Analytics
 *
 * Analytics hooks require AnalyticsProvider context.
 * We mock them globally to allow component testing without the provider.
 */
vi.mock('@/lib/analytics', () => ({
  useAnalytics: vi.fn(() => ({
    track: vi.fn().mockResolvedValue({ success: true }),
    identify: vi.fn().mockResolvedValue({ success: true }),
    page: vi.fn().mockResolvedValue({ success: true }),
    reset: vi.fn().mockResolvedValue({ success: true }),
    isReady: true,
    isEnabled: true,
    providerName: 'Console',
  })),
  useFormAnalytics: vi.fn(() => ({
    trackFormSubmitted: vi.fn().mockResolvedValue({ success: true }),
  })),
  EVENTS: {
    USER_SIGNED_UP: 'user_signed_up',
    USER_LOGGED_IN: 'user_logged_in',
    USER_LOGGED_OUT: 'user_logged_out',
    SETTINGS_TAB_CHANGED: 'settings_tab_changed',
    PROFILE_UPDATED: 'profile_updated',
    PASSWORD_CHANGED: 'password_changed',
    PREFERENCES_UPDATED: 'preferences_updated',
    AVATAR_UPLOADED: 'avatar_uploaded',
    ACCOUNT_DELETED: 'account_deleted',
  },
}));

/**
 * Mock Analytics Events (for useFormAnalytics and EVENTS constants)
 */
vi.mock('@/lib/analytics/events', () => ({
  useFormAnalytics: vi.fn(() => ({
    trackFormSubmitted: vi.fn().mockResolvedValue({ success: true }),
  })),
  EVENTS: {
    USER_SIGNED_UP: 'user_signed_up',
    USER_LOGGED_IN: 'user_logged_in',
    USER_LOGGED_OUT: 'user_logged_out',
    SETTINGS_TAB_CHANGED: 'settings_tab_changed',
    PROFILE_UPDATED: 'profile_updated',
    PASSWORD_CHANGED: 'password_changed',
    PREFERENCES_UPDATED: 'preferences_updated',
    AVATAR_UPLOADED: 'avatar_uploaded',
    ACCOUNT_DELETED: 'account_deleted',
  },
}));

/**
 * Mock API Context (getRouteLogger)
 *
 * Many API routes use getRouteLogger for request-scoped logging.
 * This global mock returns a logger with standard methods.
 */
vi.mock('@/lib/api/context', () => ({
  getRouteLogger: vi.fn(() =>
    Promise.resolve({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      withContext: vi.fn().mockReturnThis(),
    })
  ),
}));

/**
 * Block the database (#924).
 *
 * The suite has no database (#630), but `DATABASE_URL` above is real-looking
 * and `lib/db/client.ts` builds a real Pool and PrismaClient. A test without
 * its own `vi.mock('@/lib/db/client')` reached them through any server helper,
 * and a helper that caught the connection error turned it into a quiet pass.
 *
 * The guard imports cleanly and throws on use; the `afterEach` below fails the
 * test that used it, even when a helper swallowed the throw. A per-file
 * `vi.mock('@/lib/db/client', …)` replaces it. See `tests/helpers/db-guard.ts`.
 */
vi.mock('@/lib/db/client', async () => {
  const { createDbGuardClient } = await import('@/tests/helpers/db-guard');
  const { Prisma } = await vi.importActual<typeof import('@prisma/client')>('@prisma/client');
  const prisma = createDbGuardClient(Object.values(Prisma.ModelName));
  return { prisma, default: prisma };
});

/**
 * Clean up after each test
 *
 * Restore all mocks to prevent test interference
 */
afterEach(async () => {
  vi.restoreAllMocks();

  const { failOnUnmockedDbUses } = await import('@/tests/helpers/db-guard');
  failOnUnmockedDbUses();
});

/**
 * A database use after the last test — an `afterAll` cleanup whose helper
 * swallowed the guard's throw — has no `afterEach` left to report it (#924).
 */
afterAll(async () => {
  const { failOnUnmockedDbUses } = await import('@/tests/helpers/db-guard');
  failOnUnmockedDbUses("This file's afterAll");
});

/**
 * Extend Vitest matchers with custom assertions
 *
 * Add any custom matchers here if needed
 */
expect.extend({
  // Example custom matcher (can add more as needed):
  // toBeValidCuid(received: string) {
  //   const pass = /^c[a-z0-9]{24}$/i.test(received);
  //   return {
  //     pass,
  //     message: () => `Expected ${received} to be a valid CUID`,
  //   };
  // },
});
