/**
 * What an entry may say: Sunrise's list, the app's, and nothing else.
 *
 * @see lib/problem-log/registry.ts
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { app, logger } = vi.hoisted(() => ({
  app: { init: (): void => {} },
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/app/problem-log', () => ({ initAppProblemLog: () => app.init() }));
vi.mock('@/lib/logging', () => ({ logger }));

import {
  __resetProblemRegistryForTests,
  classifyProblem,
  configureProblemLog,
  CORE_PROBLEM_CODES,
  describeProblemArea,
  describeProblemCode,
  isProblemCode,
  listProblemAreas,
  problemRetentionDays,
  problemsPerHour,
  registerProblemArea,
  relatedRecordOf,
  warnUnknownProblemCode,
  type ProblemArea,
} from '@/lib/problem-log/registry';

const EXPORTS: ProblemArea = {
  key: 'exports',
  label: 'Exports',
  codes: { EXPORT_FAILED: 'An export could not be finished.', EXPORT_SOURCE_GONE: null },
  relatedKinds: ['export'],
};

beforeEach(() => {
  vi.clearAllMocks();
  app.init = () => {};
  __resetProblemRegistryForTests();
});

describe('with nothing registered', () => {
  it('has a label and a message of its own for every core code', () => {
    const general = describeProblemCode('NOBODY_KNOWS');
    expect(general).toBe('Something went wrong.');
    for (const [code, area] of Object.entries(CORE_PROBLEM_CODES)) {
      expect(describeProblemCode(code)).toMatch(/^[A-Z].+\.$/);
      expect(describeProblemCode(code)).not.toBe(general);
      expect(describeProblemArea(area).label).toMatch(/^[A-Z][a-z]+$/);
    }
  });

  it('keeps entries 90 days, 200 an hour', () => {
    expect(problemRetentionDays()).toBe(90);
    expect(problemsPerHour()).toBe(200);
  });

  it('stores a code nobody registered as the general one, wherever it came from', () => {
    const general = { area: 'requests', code: 'REQUEST_FAILED' };
    expect(classifyProblem(undefined)).toEqual(general);
    expect(classifyProblem('Jo Smith, 4 High St')).toEqual(general);
    expect(classifyProblem(undefined, ['P2002', 'some words', 42, null])).toEqual(general);
    // On `Object.prototype`, so a careless lookup would find it.
    expect(classifyProblem('constructor', ['toString'])).toEqual(general);
  });
});

describe('an app’s areas', () => {
  beforeEach(() => {
    app.init = () => {
      registerProblemArea(EXPORTS);
      configureProblemLog({ retentionDays: 30, maxPerHour: 5 });
    };
  });

  it('are read on first use, with a general message for a code with none', () => {
    expect(describeProblemCode('EXPORT_FAILED')).toBe('An export could not be finished.');
    expect(describeProblemCode('EXPORT_SOURCE_GONE')).toBe('Something went wrong.');
    expect(describeProblemArea('exports')).toEqual({ key: 'exports', label: 'Exports' });
    expect(listProblemAreas().at(-1)).toEqual({
      key: 'exports',
      label: 'Exports',
      codes: ['EXPORT_FAILED', 'EXPORT_SOURCE_GONE'],
    });
    expect(problemRetentionDays()).toBe(30);
    expect(problemsPerHour()).toBe(5);
  });

  it('are found by the code on the error or the response, over a core code the caller named', () => {
    const exportFailed = { area: 'exports', code: 'EXPORT_FAILED' };
    expect(classifyProblem('EXPORT_FAILED')).toEqual(exportFailed);
    expect(classifyProblem('STREAM_FAILED', ['EXPORT_FAILED'])).toEqual(exportFailed);
    expect(classifyProblem(undefined, ['INTERNAL_ERROR', 'EXPORT_FAILED'])).toEqual(exportFailed);
    expect(classifyProblem('STREAM_FAILED', ['INTERNAL_ERROR'])).toEqual({
      area: 'requests',
      code: 'STREAM_FAILED',
    });
  });

  it.each([
    ['a kind on no list', { kind: 'invoice', id: 'i1' }],
    ['an id with spaces', { kind: 'export', id: 'the export for Jo' }],
    ['an email address', { kind: 'export', id: 'jo@example.com' }],
    ['an id too long to be one', { kind: 'export', id: 'x'.repeat(129) }],
    ['no id', { kind: 'export' }],
    ['something else', 'export:1'],
    ['nothing', undefined],
  ])('drops a related record with %s', (_what, related) => {
    expect(relatedRecordOf(related)).toBeNull();
  });

  it('keeps a related record of a kind it registered, or one of Sunrise’s', () => {
    expect(relatedRecordOf({ kind: 'export', id: 'cmx1', name: 'secret' })).toEqual({
      kind: 'export',
      id: 'cmx1',
    });
    expect(relatedRecordOf({ kind: 'conversation', id: 'c1' })).not.toBeNull();
  });
});

describe('a mistake in the app’s init', () => {
  it.each<[string, Partial<ProblemArea>]>([
    ['a key with capitals', { key: 'Exports' }],
    ['one of Sunrise’s areas', { key: 'chat' }],
    ['no label', { label: ' ' }],
    ['no codes', { codes: {} }],
    ['a code with spaces', { codes: { 'NOT A CODE': null } }],
    ['one of Sunrise’s codes', { codes: { CHAT_FAILED: 'Mine now.' } }],
    ['an empty message', { codes: { X_FAILED: '' } }],
    ['a message of any length', { codes: { X_FAILED: 'x'.repeat(301) } }],
    ['a kind with spaces', { relatedKinds: ['an export'] }],
  ])('refuses %s, registers nothing, and says so', (_what, wrong) => {
    app.init = () => {
      configureProblemLog({ retentionDays: 365 });
      registerProblemArea(EXPORTS);
      registerProblemArea({ ...EXPORTS, key: 'second', codes: { SECOND: null }, ...wrong });
    };
    expect(isProblemCode('EXPORT_FAILED')).toBe(false);
    expect(listProblemAreas().map((area) => area.key)).toEqual(['requests', 'chat', 'pages']);
    expect(relatedRecordOf({ kind: 'export', id: 'e1' })).toBeNull();
    expect(logger.error).toHaveBeenCalled();
  });

  it('refuses the same area or code twice', () => {
    registerProblemArea(EXPORTS);
    expect(() => registerProblemArea(EXPORTS)).toThrow('already taken');
    expect(() => registerProblemArea({ ...EXPORTS, key: 'other' })).toThrow('already taken');
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses %s as a number of days', (retentionDays) => {
    expect(() => configureProblemLog({ retentionDays })).toThrow(TypeError);
  });

  it('refuses a number the database could not use, and says what it may be', () => {
    configureProblemLog({ retentionDays: 3650, maxPerHour: 10_000 });
    expect(() => configureProblemLog({ retentionDays: 800_000 })).toThrow(
      'retentionDays must be a whole number from 1 to 3650'
    );
    expect(() => configureProblemLog({ maxPerHour: 1e20 })).toThrow(
      'maxPerHour must be a whole number from 1 to 10000'
    );
  });

  it('leaves the retention period unknown, not Sunrise’s shorter one', () => {
    app.init = () => {
      configureProblemLog({ retentionDays: 3650 });
      throw new Error('broken');
    };
    expect(problemRetentionDays()).toBeNull();
    expect(problemsPerHour()).toBe(200);
  });
});

it('says once that a named code is on no list, and never at length', () => {
  const words = 'x'.repeat(500);
  warnUnknownProblemCode(words);
  warnUnknownProblemCode(words);
  expect(logger.warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(logger.warn.mock.calls[0]).length).toBeLessThan(400);
});
