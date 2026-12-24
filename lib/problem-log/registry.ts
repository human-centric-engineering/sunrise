/**
 * What an entry in an org's problem log may say (sunrise#1560, t-1269).
 *
 * An entry stores an area, a code and a kind of related record, each from the
 * lists here, and never the words of an error. The message a person reads is
 * looked up from the code when the entry is read.
 *
 * A fork adds its own from `initAppProblemLog()` in `lib/app/problem-log.ts`,
 * which runs once, lazily, before the first read. That is also what makes the
 * registry the same in every copy of this module Next builds: each copy runs
 * the init for itself.
 *
 * @see .context/errors/problem-log.md
 */

import { initAppProblemLog } from '@/lib/app/problem-log';
import { createAppInitGate, restoreMap } from '@/lib/fork-init';
import { englishOnlyTranslator } from '@/lib/i18n/english-only';
import { logger } from '@/lib/logging';

/** How long an entry is kept unless the app says otherwise. */
export const DEFAULT_PROBLEM_RETENTION_DAYS = 90;
/** How many entries an org may gain in an hour unless the app says otherwise. */
export const DEFAULT_PROBLEMS_PER_HOUR = 200;

/**
 * The most each setting may be. Ten years, as for every other retention period.
 * A limit past ten thousand an hour is no limit, and one larger than the
 * database can count to would fail every write.
 */
const MOST: Readonly<Record<keyof ProblemLogSettings, number>> = {
  retentionDays: 3650,
  maxPerHour: 10_000,
};

/** Sunrise's own areas and codes. Their words are in `englishOnly.api.problemLog`. */
export const CORE_PROBLEM_CODES = {
  REQUEST_FAILED: 'requests',
  STREAM_FAILED: 'requests',
  CHAT_FAILED: 'chat',
  PAGE_FAILED: 'pages',
  BROWSER_CRASHED: 'pages',
} as const;

export type CoreProblemCode = keyof typeof CORE_PROBLEM_CODES;
type CoreProblemArea = (typeof CORE_PROBLEM_CODES)[CoreProblemCode];

/** The code for a failure nothing says more about. */
const GENERAL_CODE: CoreProblemCode = 'REQUEST_FAILED';

/** The kinds of record Sunrise's own entries point to. */
const CORE_RELATED_KINDS: ReadonlySet<string> = new Set(['conversation']);

const AREA_KEY = /^[a-z][a-z0-9_-]{0,63}$/;
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const KIND = /^[a-z][a-z0-9_-]{0,63}$/;
/** An id, not a sentence or an address: no spaces, no `@`. */
const RECORD_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_LABEL = 80;
const MAX_MESSAGE = 300;

/** An area of an app, with every code its entries may carry. */
export interface ProblemArea {
  /** `exports`: lower case, stored on each entry. */
  key: string;
  /** What an org's admins see: `Exports`. */
  label: string;
  /**
   * Each code and the message shown for it, or `null` for a general one. A
   * code belongs to one area, and cannot be one of Sunrise's.
   */
  codes: Readonly<Record<string, string | null>>;
  /** The kinds of record an entry may point to: `export`, `invoice`. */
  relatedKinds?: readonly string[];
}

/** A record an entry points to. */
export interface RelatedRecord {
  kind: string;
  id: string;
}

export interface ProblemLogSettings {
  /** Whole days an entry is kept. From 1 to 3650. */
  retentionDays?: number;
  /** Entries an org may gain in any hour. From 1 to 10000. A quarter may be browser crashes. */
  maxPerHour?: number;
}

interface RegisteredCode {
  area: string;
  message: string | null;
}

const areas = new Map<string, string>();
const codes = new Map<string, RegisteredCode>();
const relatedKinds = new Map<string, true>();
const settings = new Map<keyof ProblemLogSettings, number>();
let initFailed = false;

const appInit = createAppInitGate({
  label: 'problem-log: initAppProblemLog',
  subject: 'app problem areas, codes and settings',
  init: initAppProblemLog,
  snapshot: () => ({
    areas: new Map(areas),
    codes: new Map(codes),
    relatedKinds: new Map(relatedKinds),
    settings: new Map(settings),
  }),
  restore: (before) => {
    restoreMap(areas, before.areas);
    restoreMap(codes, before.codes);
    restoreMap(relatedKinds, before.relatedKinds);
    restoreMap(settings, before.settings);
  },
  onFailure: () => {
    initFailed = true;
  },
});

function isCoreCode(code: string): code is CoreProblemCode {
  return Object.hasOwn(CORE_PROBLEM_CODES, code);
}

function isCoreArea(area: string): area is CoreProblemArea {
  return Object.values<string>(CORE_PROBLEM_CODES).includes(area);
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max;
}

/**
 * Register one of your app's areas. Call it from `initAppProblemLog()`.
 *
 * Throws on a mistake (a key or code of the wrong shape, one already taken, an
 * empty message), which rolls back everything the init registered and logs why.
 */
export function registerProblemArea(area: ProblemArea): void {
  const { key, label } = area;
  if (typeof key !== 'string' || !AREA_KEY.test(key)) {
    throw new TypeError(`problem area key must match ${AREA_KEY.source}`);
  }
  if (isCoreArea(key) || areas.has(key)) throw new Error(`problem area "${key}" is already taken`);
  if (!text(label, MAX_LABEL)) {
    throw new TypeError(`problem area "${key}" needs a label of up to ${MAX_LABEL} characters`);
  }
  const entries = Object.entries(area.codes);
  if (entries.length === 0) throw new TypeError(`problem area "${key}" has no codes`);
  for (const [code, message] of entries) {
    if (!CODE.test(code)) throw new TypeError(`problem code "${code}" must match ${CODE.source}`);
    if (isCoreCode(code) || codes.has(code)) {
      throw new Error(`problem code "${code}" is already taken`);
    }
    if (message !== null && !text(message, MAX_MESSAGE)) {
      throw new TypeError(
        `problem code "${code}" needs a message of up to ${MAX_MESSAGE} characters, or null`
      );
    }
  }
  const kinds = area.relatedKinds ?? [];
  for (const kind of kinds) {
    if (typeof kind !== 'string' || !KIND.test(kind)) {
      throw new TypeError(`related kind must match ${KIND.source}`);
    }
  }

  areas.set(key, label);
  for (const [code, message] of entries) codes.set(code, { area: key, message });
  for (const kind of kinds) relatedKinds.set(kind, true);
}

/** Change how long entries are kept, or the hourly limit. Call it from `initAppProblemLog()`. */
export function configureProblemLog(changes: ProblemLogSettings): void {
  for (const key of ['retentionDays', 'maxPerHour'] as const) {
    const value = changes[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1 || value > MOST[key]) {
      throw new TypeError(
        `configureProblemLog: ${key} must be a whole number from 1 to ${MOST[key]}`
      );
    }
    settings.set(key, value);
  }
}

/** Entries an org may gain in any hour. */
export function problemsPerHour(): number {
  appInit.ensure();
  return settings.get('maxPerHour') ?? DEFAULT_PROBLEMS_PER_HOUR;
}

/**
 * How many of those may be crashes in the browser: a quarter. Any member can
 * report one, so they may not use up the room for the server's own failures.
 */
export function browserCrashesPerHour(): number {
  return Math.max(1, Math.floor(problemsPerHour() / 4));
}

/**
 * How many days entries are kept, or `null` when the app's init failed: the
 * period it meant to set is unknown, and a deleted entry cannot be put back.
 */
export function problemRetentionDays(): number | null {
  appInit.ensure();
  if (initFailed) return null;
  return settings.get('retentionDays') ?? DEFAULT_PROBLEM_RETENTION_DAYS;
}

/** Whether a code is on Sunrise's list or the app's. */
export function isProblemCode(code: unknown): code is string {
  appInit.ensure();
  return typeof code === 'string' && (isCoreCode(code) || codes.has(code));
}

/** Whether a code is the one for a failure nothing says more about. */
export function isGeneralProblemCode(code: string): boolean {
  return code === GENERAL_CODE;
}

/**
 * The area and code to store for a failure.
 *
 * `named` is the code the caller gave `recordFailure()`. `carried` is what the
 * error or the response had as its code, which is any string at all, so it
 * counts only when the app registered it. An app's code says more than
 * Sunrise's general ones, so a registered `carried` wins over a core `named`:
 * a stream that breaks on `EXPORT_FAILED` is kept as that.
 */
export function classifyProblem(
  named: unknown,
  carried: readonly unknown[] = []
): { area: string; code: string } {
  appInit.ensure();
  for (const code of [named, ...carried]) {
    const registered = typeof code === 'string' ? codes.get(code) : undefined;
    if (registered) return { area: registered.area, code: code as string };
  }
  const code = typeof named === 'string' && isCoreCode(named) ? named : GENERAL_CODE;
  return { area: CORE_PROBLEM_CODES[code], code };
}

/** The related record, when its kind is registered and its id has the shape of one. */
export function relatedRecordOf(related: unknown): RelatedRecord | null {
  appInit.ensure();
  if (typeof related !== 'object' || related === null) return null;
  const { kind, id } = related as Partial<Record<keyof RelatedRecord, unknown>>;
  if (typeof kind !== 'string' || typeof id !== 'string') return null;
  if (!CORE_RELATED_KINDS.has(kind) && !relatedKinds.has(kind)) return null;
  return RECORD_ID.test(id) ? { kind, id } : null;
}

/** An area as it is shown. One the app no longer registers keeps its key. */
export function describeProblemArea(area: string): { key: string; label: string } {
  appInit.ensure();
  if (isCoreArea(area)) {
    return {
      key: area,
      label: englishOnlyTranslator('englishOnly.api.problemLog')(`areas.${area}`),
    };
  }
  return { key: area, label: areas.get(area) ?? area };
}

/** The message for a code: its own, or a general one. */
export function describeProblemCode(code: string): string {
  appInit.ensure();
  const t = englishOnlyTranslator('englishOnly.api.problemLog');
  if (isCoreCode(code)) return t(`codes.${code}`);
  return codes.get(code)?.message ?? t('general');
}

/** Every area and its codes, for a filter on a fork's page. Sunrise's own first. */
export function listProblemAreas(): { key: string; label: string; codes: string[] }[] {
  appInit.ensure();
  const all = [
    ...Object.entries<string>(CORE_PROBLEM_CODES),
    ...[...codes].map(([code, { area }]) => [code, area] as const),
  ];
  const byArea = new Map<string, string[]>();
  for (const [code, area] of all) byArea.set(area, [...(byArea.get(area) ?? []), code]);
  return [...byArea].map(([area, list]) => ({ ...describeProblemArea(area), codes: list }));
}

const warned = new Set<string>();

/** Say once, in the log, that a code named in `recordFailure()` is on no list. */
export function warnUnknownProblemCode(code: string): void {
  const shown = code.slice(0, 64);
  if (warned.has(shown) || warned.size >= 100) return;
  warned.add(shown);
  logger.warn('problem-log: a failure named a code nobody registered; a general one was kept', {
    problemCode: shown,
    hint: 'Register it with registerProblemArea() in lib/app/problem-log.ts.',
  });
}

/** Test-only: empty the registry and re-arm the init. */
export function __resetProblemRegistryForTests(): void {
  areas.clear();
  codes.clear();
  relatedKinds.clear();
  settings.clear();
  warned.clear();
  initFailed = false;
  appInit.reset();
}
