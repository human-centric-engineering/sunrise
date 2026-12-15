/**
 * Tests: lib/privacy/adapters/conformance.ts — the conformance kit an app runs
 * against its own detector (§128 t-1249).
 *
 * Three things are proved here:
 *
 * 1. The kit passes core's own detectors, one by one, and the configured HTTP
 *    detector against a local stub service that counts in code points (and,
 *    with a stub that never answers, shows the timeout and abort honoured).
 * 2. For every check there is a detector built to break that rule, and the
 *    kit fails it, on that check: a kit that passes everything proves nothing.
 * 3. The corpus score the kit reports for core's detectors together equals
 *    `baseline.json`, type by type, so the figures an app reads beside its
 *    own are the ones core's gate holds.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Core's detectors only: an app's own are not what this measures.
vi.mock('@/lib/app/privacy-adapters', () => ({ initAppPrivacyAdapters: () => undefined }));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  ASTRAL_PREFIX,
  assertPrivacyDetectorConforms,
  checkPrivacyDetector,
  CONFORMANCE_CHECKS,
  CONFORMANCE_PROBES,
  scorePrivacyDetectorOnCorpus,
  type ConformanceCheckName,
  type CorpusSetReport,
  type PrivacyConformanceReport,
} from '@/lib/privacy/adapters/conformance';
import { createHttpPrivacyDetector } from '@/lib/privacy/adapters/http-detector';
import {
  __resetPrivacyAdaptersForTests,
  getPrivacyAdapters,
} from '@/lib/privacy/adapters/registry';
import { runPrivacyDetectors } from '@/lib/privacy/adapters/run';
import type { DetectedSpan, PrivacyDetector } from '@/lib/privacy/adapters/types';
import baseline from '@/tests/fixtures/privacy/pii-corpus/baseline.json';

function check(report: PrivacyConformanceReport, name: ConformanceCheckName) {
  const found = report.checks.find((c) => c.name === name);
  if (!found) throw new Error(`no ${name} check in the report`);
  return found;
}

/** The figures baseline.json records, from a kit report. */
function asRecorded(set: CorpusSetReport) {
  return {
    cases: set.cases,
    types: Object.fromEntries(
      Object.entries(set.types).map(([type, t]) => [
        type,
        { labelled: t.labelled, recall: t.recall, precision: t.precision },
      ])
    ),
  };
}

beforeEach(() => {
  __resetPrivacyAdaptersForTests();
});

// ---------------------------------------------------------------------------
// A detector the faulty ones are built from: finds the email probe, in UTF-16
// ---------------------------------------------------------------------------

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

function emails(text: string): DetectedSpan[] {
  return [...text.matchAll(EMAIL)].map((m) => ({
    type: 'EMAIL',
    start: m.index,
    end: m.index + m[0].length,
    confidence: 0.9,
  }));
}

function detector(
  detect: PrivacyDetector['detect'],
  egress: PrivacyDetector['egress'] = 'self_hosted'
): PrivacyDetector {
  return { id: 'test.faulty', egress, entityTypes: ['EMAIL'], detect };
}

/** Resolves after `ms`, whatever the signal does. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      },
      { once: true }
    );
  });
}

const goodDetector = detector(async ({ text }, ctx) => {
  await wait(5, ctx.signal);
  return emails(text);
});

const FAST = { corpus: false, timeoutMs: 100, graceMs: 100 } as const;

// ---------------------------------------------------------------------------
// The kit passes what conforms
// ---------------------------------------------------------------------------

describe('core detectors', () => {
  it.each(['core.rules', 'core.known-values', 'core.lists'])(
    'the kit passes %s, with every probe it declares checked for offsets',
    async (id) => {
      const registration = getPrivacyAdapters().detectors.find((d) => d.id === id);
      if (!registration) throw new Error(`${id} is not registered`);
      // Known values are how core.known-values finds anything at all.
      const probes = CONFORMANCE_PROBES.map((p) => ({
        ...p,
        knownValues: [{ type: p.type, value: p.value }],
      }));
      const report = await checkPrivacyDetector(registration.detector, {
        corpus: false,
        probes,
        timeoutMs: registration.timeoutMs,
      });
      expect(report.passed, JSON.stringify(report.checks, null, 2)).toBe(true);
      expect(check(report, 'offsets').status).toBe('passed');
      expect(check(report, 'well_formed').status).toBe('passed');
      expect(check(report, 'declared_types').status).toBe('passed');
      expect(() => assertPrivacyDetectorConforms(report)).not.toThrow();
    }
  );

  it('scores core’s detectors together exactly as baseline.json records, per entity type', async () => {
    const { detectors } = getPrivacyAdapters();
    const together: PrivacyDetector = {
      id: 'test.core-together',
      egress: 'in_process',
      entityTypes: [...new Set(detectors.flatMap((d) => d.entityTypes))],
      async detect({ text }, ctx) {
        // Through the runner, as corpus.test.ts measures them: order,
        // priorSpans and overlap merging are part of what the baseline holds.
        const result = await runPrivacyDetectors(text, {
          scopeId: ctx.scopeId,
          knownValues: ctx.knownValues,
          signal: ctx.signal,
        });
        if (result.failures.length > 0) throw new Error('a core detector failed');
        return result.spans;
      },
    };
    const corpus = await scorePrivacyDetectorOnCorpus(together);
    expect(corpus.development.failedCases).toEqual([]);
    expect(corpus.heldOut.failedCases).toEqual([]);
    expect(asRecorded(corpus.development)).toEqual(baseline.development);
    expect(asRecorded(corpus.heldOut)).toEqual(baseline.heldOut);
    // And the baseline is reported beside each type's figures.
    for (const [type, t] of Object.entries(corpus.heldOut.types)) {
      const recorded = baseline.heldOut.types[type as keyof typeof baseline.heldOut.types];
      expect(t.baseline).toEqual({ recall: recorded.recall, precision: recorded.precision });
    }
  }, 60_000);
});

describe('the configured HTTP detector against a local stub', () => {
  let server: Server;
  let base = '';
  const stalled: ServerResponse[] = [];

  beforeAll(async () => {
    // tests/setup.ts refuses the global fetch; this file reaches only its own
    // loopback stub, through undici's fetch (see http-detector.test.ts).
    vi.stubGlobal('fetch', undiciFetch);
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/stall') {
          stalled.push(res);
          return;
        }
        const { text } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string };
        // A service written in Python: it counts code points, and names the
        // type its own way.
        const spans = [...text.matchAll(EMAIL)].map((m) => {
          const start = Array.from(text.slice(0, m.index)).length;
          return {
            type: 'EMAIL_ADDRESS',
            start,
            end: start + Array.from(m[0]).length,
            confidence: 0.95,
          };
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ spans }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    for (const res of stalled) res.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const config = (path: string, offsets: 'utf16' | 'code_points' = 'code_points') =>
    createHttpPrivacyDetector({
      id: 'app.stub',
      url: `${base}${path}`,
      egress: 'self_hosted',
      entityTypes: ['EMAIL'],
      offsets,
      typeMap: { EMAIL_ADDRESS: 'EMAIL' },
    });

  it('passes every check, the timeout and abort shown against a stub that never answers', async () => {
    const report = await checkPrivacyDetector(config('/detect'), {
      timeoutMs: 300,
      stalled: config('/stall'),
    });
    expect(report.checks.map((c) => [c.name, c.status])).toEqual(
      CONFORMANCE_CHECKS.map((name) => [name, 'passed'])
    );
    expect(report.passed).toBe(true);
    // A service that finds emails only: full email recall, and it is scored
    // on every case without a failed call.
    expect(report.corpus?.development.failedCases).toEqual([]);
    expect(report.corpus?.development.types.EMAIL).toMatchObject({
      recall: 1,
      precision: 1,
      declared: true,
    });
    expect(report.corpus?.development.types.PERSON).toMatchObject({ declared: false });
  }, 60_000);

  it('fails offsets when the config says utf16 for a service that counts code points', async () => {
    const report = await checkPrivacyDetector(config('/detect', 'utf16'), FAST);
    expect(check(report, 'offsets').status).toBe('failed');
    expect(report.passed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// One detector per rule, built to break it: the kit fails each
// ---------------------------------------------------------------------------

describe('a detector that breaks a rule fails that check', () => {
  it('code-point offsets passed through after an emoji fail offsets', async () => {
    const codePoints = detector(async ({ text }) =>
      emails(text).map((s) => ({
        ...s,
        start: Array.from(text.slice(0, s.start)).length,
        end: Array.from(text.slice(0, s.end)).length,
      }))
    );
    const report = await checkPrivacyDetector(codePoints, FAST);
    const offsets = check(report, 'offsets');
    expect(offsets.status).toBe('failed');
    expect(offsets.detail).toMatch(/changed when emoji came before it/);
    expect(offsets.detail).toMatch(/The same spans, 5 units early/);
    expect(offsets.detail).toMatch(/UTF-16/);
    // Plain text alone could not have shown it: the answers were well formed.
    expect(check(report, 'well_formed').status).toBe('passed');
    expect(() => assertPrivacyDetectorConforms(report)).toThrow(/offsets: .*emoji/);
  });

  it('one that misses the value after emoji, or finds it differently, fails offsets and says which', async () => {
    const misses = detector(async ({ text }) =>
      /\p{Extended_Pictographic}/u.test(text) ? [] : emails(text)
    );
    const missed = await checkPrivacyDetector(misses, FAST);
    expect(check(missed, 'offsets').detail).toMatch(/missed the value after emoji/);

    const widens = detector(async ({ text }) =>
      emails(text).map((s) =>
        /\p{Extended_Pictographic}/u.test(text) ? { ...s, end: s.end + 1 } : s
      )
    );
    const widened = await checkPrivacyDetector(widens, FAST);
    expect(check(widened, 'offsets')).toMatchObject({ status: 'failed' });
    expect(check(widened, 'offsets').detail).toMatch(/found the value differently after emoji/);
  });

  it('one that ignores its signal fails timeout and abort', async () => {
    const deaf = detector(async ({ text }) => {
      await sleep(600);
      return emails(text);
    });
    const report = await checkPrivacyDetector(deaf, {
      corpus: false,
      timeoutMs: 50,
      graceMs: 100,
      probes: [], // offsets is not this detector's fault under test
    });
    expect(check(report, 'timeout')).toMatchObject({ status: 'failed' });
    expect(check(report, 'timeout').detail).toMatch(/does not honour the signal/);
    expect(check(report, 'abort')).toMatchObject({ status: 'failed' });
    expect(() => assertPrivacyDetectorConforms(report)).toThrow(/abort: /);
  });

  it('one that finishes its I/O and answers after the abort fails abort', async () => {
    // Fast enough to settle inside the grace, but with the result it should
    // have dropped: the runner discards it, the work went on regardless.
    const late = detector(async ({ text }) => {
      await sleep(20);
      return emails(text);
    });
    const report = await checkPrivacyDetector(late, { ...FAST, timeoutMs: 5 });
    expect(check(report, 'abort').status).toBe('failed');
    expect(check(report, 'abort').detail).toMatch(/returned a result after its signal aborted/);
    expect(check(report, 'timeout').status).toBe('failed');
  });

  it('one returning malformed spans fails well_formed', async () => {
    const broken = detector(async ({ text }) =>
      emails(text).map((s) => ({ ...s, end: text.length + 5 }))
    );
    const report = await checkPrivacyDetector(broken, FAST);
    expect(check(report, 'well_formed').status).toBe('failed');
    expect(check(report, 'well_formed').detail).toMatch(/out of range/);
    expect(check(report, 'offsets').status).toBe('failed');
  });

  it('one returning something that is not a list of spans fails well_formed', async () => {
    const report = await checkPrivacyDetector(
      detector(async () => ({ spans: [] }) as unknown as DetectedSpan[]),
      FAST
    );
    expect(check(report, 'well_formed').detail).toMatch(/not an array/);
  });

  it('one reporting a type it did not declare fails declared_types', async () => {
    const undeclared = detector(async ({ text }) => [
      ...emails(text),
      { type: 'PERSON', start: 0, end: 3, confidence: 0.5 },
    ]);
    const report = await checkPrivacyDetector(undeclared, FAST);
    expect(check(report, 'declared_types').status).toBe('failed');
    expect(check(report, 'declared_types').detail).toMatch(/PERSON/);
    // Structurally fine: it is the type that is wrong, and only that.
    expect(check(report, 'well_formed').status).toBe('passed');
  });

  it('checks the answers of the timeout and abort calls too', async () => {
    // Two offsets calls answer well; the third (the timeout call) does not.
    let calls = 0;
    const third = detector(async ({ text }) => {
      calls++;
      return calls === 3 ? [{ type: 'EMAIL', start: 0, end: 9999, confidence: 1 }] : emails(text);
    });
    const report = await checkPrivacyDetector(third, FAST);
    expect(check(report, 'offsets').status).toBe('passed');
    expect(check(report, 'well_formed')).toMatchObject({ status: 'failed' });
    expect(check(report, 'well_formed').detail).toMatch(/timeout call: span 0 is out of range/);
  });

  it('counts malformed corpus answers as failed cases, not as findings', async () => {
    let calls = 0;
    const sometimes = detector(async ({ text }) => {
      calls++;
      return calls > 2 && text.includes('@')
        ? [{ type: 'EMAIL', start: -1, end: 2, confidence: 1 }]
        : [];
    });
    const corpus = await scorePrivacyDetectorOnCorpus(sometimes);
    expect(corpus.development.failedCases.length).toBeGreaterThan(0);
    expect(corpus.development.types.EMAIL.detected).toBe(0);
  }, 60_000);
});

// ---------------------------------------------------------------------------
// What the kit says when it cannot see
// ---------------------------------------------------------------------------

describe('what the kit cannot observe', () => {
  it('reads a fast detector’s timeout and abort as not shown, which does not fail', async () => {
    const report = await checkPrivacyDetector(
      detector(async ({ text }) => emails(text)),
      FAST
    );
    expect(check(report, 'timeout').status).toBe('not_shown');
    expect(check(report, 'abort').status).toBe('not_shown');
    expect(report.passed).toBe(true);
  });

  it('fails a `stalled` detector that answers, since it showed nothing', async () => {
    const report = await checkPrivacyDetector(goodDetector, { ...FAST, stalled: goodDetector });
    // It answers in 5 ms, well inside the 100 ms timeout.
    expect(check(report, 'timeout').status).toBe('failed');
    expect(check(report, 'timeout').detail).toMatch(/is not stalled/);
  });

  it('passes the abort and timeout checks for a detector that honours its signal while stalled', async () => {
    const hangs = detector(async ({ text }, ctx) => {
      await wait(60_000, ctx.signal);
      return emails(text);
    });
    const report = await checkPrivacyDetector(goodDetector, { ...FAST, stalled: hangs });
    expect(check(report, 'timeout').status).toBe('passed');
    expect(check(report, 'abort').status).toBe('passed');
  });

  it('fails offsets when no probe has a type the detector declares, or it finds none', async () => {
    const other: PrivacyDetector = {
      id: 'test.other',
      egress: 'in_process',
      entityTypes: ['POLICY_NUMBER'],
      detect: async () => [],
    };
    const none = await checkPrivacyDetector(other, FAST);
    expect(check(none, 'offsets')).toMatchObject({ status: 'failed' });
    expect(check(none, 'offsets').detail).toMatch(/no probe has a type/);

    const blind = await checkPrivacyDetector(
      detector(async () => []),
      FAST
    );
    expect(check(blind, 'offsets').detail).toMatch(/found none of the probe values/);
  });

  it('gives the offsets probes a generous deadline, not the registration timeout', async () => {
    // A live service whose first call is slower than its timeout: the
    // offsets are still right, and the timeout check is what speaks to speed.
    const slowStart = detector(async ({ text }, ctx) => {
      await wait(150, ctx.signal);
      return emails(text);
    });
    const report = await checkPrivacyDetector(slowStart, { ...FAST, timeoutMs: 50 });
    expect(check(report, 'offsets').status).toBe('passed');
    expect(check(report, 'timeout').status).toBe('passed');
  });

  it('takes the app’s own probes, and checks them after the emoji prefix', async () => {
    const seen: string[] = [];
    const policy: PrivacyDetector = {
      id: 'test.policy',
      egress: 'in_process',
      entityTypes: ['POLICY_NUMBER'],
      async detect({ text }) {
        seen.push(text);
        const i = text.indexOf('PN-12345');
        return i === -1 ? [] : [{ type: 'POLICY_NUMBER', start: i, end: i + 8, confidence: 1 }];
      },
    };
    const report = await checkPrivacyDetector(policy, {
      ...FAST,
      probes: [{ type: 'POLICY_NUMBER', text: 'Your policy PN-12345 renews.', value: 'PN-12345' }],
    });
    expect(check(report, 'offsets').status).toBe('passed');
    expect(seen).toContain(`${ASTRAL_PREFIX}Your policy PN-12345 renews.`);
  });

  it('sends an external detector no known values, as the runner does', async () => {
    const knownSeen: number[] = [];
    const external = detector(async ({ text }, ctx) => {
      knownSeen.push(ctx.knownValues.length);
      return emails(text);
    }, 'external');
    await checkPrivacyDetector(external, {
      ...FAST,
      probes: [{ ...CONFORMANCE_PROBES[0], knownValues: [{ type: 'EMAIL', value: 'x@y.z' }] }],
    });
    expect(knownSeen.length).toBeGreaterThan(0);
    expect(new Set(knownSeen)).toEqual(new Set([0]));
  });

  it('refuses a probe whose value is not in its text exactly once, and a bad timeout', async () => {
    await expect(
      checkPrivacyDetector(goodDetector, {
        probes: [{ type: 'EMAIL', text: 'a@b.co and a@b.co', value: 'a@b.co' }],
      })
    ).rejects.toThrow(/exactly once/);
    await expect(checkPrivacyDetector(goodDetector, { timeoutMs: 0 })).rejects.toThrow(
      /must be positive/
    );
    await expect(checkPrivacyDetector(goodDetector, { graceMs: Infinity })).rejects.toThrow(
      /graceMs must be finite/
    );
    await expect(checkPrivacyDetector(goodDetector, { timeoutMs: 30_001 })).rejects.toThrow(
      /no registration may use/
    );
  });

  it('a detector that throws synchronously is a failed call, not a crash of the kit', async () => {
    const report = await checkPrivacyDetector(
      detector(() => {
        throw new Error('boom');
      }),
      FAST
    );
    expect(check(report, 'offsets').status).toBe('failed');
    expect(check(report, 'abort').status).toBe('not_shown');
    expect(check(report, 'abort').detail).toMatch(/it failed \(Error\) before its signal aborted/);
  });
});
