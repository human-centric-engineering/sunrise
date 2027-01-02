/**
 * Tests: the media processor slot (§129) — its registration in
 * `lib/privacy/adapters/registry.ts` and `readMedia()` in
 * `lib/privacy/adapters/run.ts`.
 *
 * The fork seam, core's defaults and the org approval are mocked, as in
 * `classifiers.test.ts` and `service-approval.test.ts`, so each case decides
 * what core installs, what the app registers and whether an outside service is
 * approved. The registry and the runner are real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));
const core = vi.hoisted(() => ({ adapters: vi.fn() }));
const approval = vi.hoisted(() => ({
  isApproved: vi.fn<(adapter: { id: string }, orgId?: string) => Promise<boolean>>(),
}));

vi.mock('@/lib/app/privacy-adapters', () => ({
  initAppPrivacyAdapters: () => seam.init(),
}));

vi.mock('@/lib/privacy/adapters/core-defaults', () => ({
  corePrivacyAdapters: () => core.adapters(),
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/orchestration/llm/org-provider-policy', () => ({
  isPrivacyServiceApproved: (adapter: { id: string }, orgId?: string) =>
    approval.isApproved(adapter, orgId),
}));

import {
  __resetPrivacyAdaptersForTests,
  DEFAULT_MEDIA_TIMEOUT_MS,
  getPrivacyAdapters,
  MAX_MEDIA_TIMEOUT_MS,
  registerMediaProcessor,
  registerPrivacyDetector,
  registerSensitivityClassifier,
} from '@/lib/privacy/adapters/registry';
import { readMedia } from '@/lib/privacy/adapters/run';
import type {
  MediaProcessor,
  MediaReadResult,
  PrivacyDetector,
  SensitivityClassifier,
} from '@/lib/privacy/adapters/types';

const PDF = 'application/pdf';
const PNG = 'image/png';

const DOC: MediaReadResult = { kind: 'document', text: 'hello' };

function processor(id: string, overrides: Partial<MediaProcessor> = {}): MediaProcessor {
  return {
    id,
    egress: 'in_process',
    mediaTypes: [PDF],
    read: () => Promise.resolve(DOC),
    ...overrides,
  };
}

/** A processor that answers `answer` and records that it was asked. */
function answering(
  id: string,
  answer: unknown,
  calls: string[],
  overrides: Partial<MediaProcessor> = {}
): MediaProcessor {
  return processor(id, {
    read: () => {
      calls.push(id);
      // The runner must validate whatever comes back, so the answer is untyped.
      return Promise.resolve(answer as MediaReadResult);
    },
    ...overrides,
  });
}

function emptyCore() {
  return {
    detectors: [],
    tokenStrategy: null,
    policyResolvers: [],
    observers: [],
    classifiers: [],
    mediaProcessors: [],
  };
}

function coreWith(...processors: MediaProcessor[]) {
  return { ...emptyCore(), mediaProcessors: processors.map((p) => ({ processor: p })) };
}

function detector(id: string, overrides: Partial<PrivacyDetector> = {}): PrivacyDetector {
  return {
    id,
    egress: 'in_process',
    entityTypes: ['PERSON'],
    detect: () => Promise.resolve([]),
    ...overrides,
  };
}

function classifier(id: string, overrides: Partial<SensitivityClassifier> = {}) {
  return {
    id,
    egress: 'in_process' as const,
    categories: { health: 'personal' as const },
    classify: () => Promise.resolve([]),
    ...overrides,
  };
}

/** Register the given processors as the app's init would. */
function appRegisters(...registrations: [MediaProcessor, { timeoutMs?: number }?][]): void {
  seam.init.mockImplementation(() => {
    for (const [p, options] of registrations) registerMediaProcessor(p, options);
  });
}

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

const ctx = { scopeId: 'conv-1', orgId: 'org-1' };

beforeEach(() => {
  __resetPrivacyAdaptersForTests();
  seam.init.mockReset();
  core.adapters.mockReset();
  core.adapters.mockImplementation(emptyCore);
  approval.isApproved.mockReset();
  approval.isApproved.mockResolvedValue(true);
});

describe('registering a media processor', () => {
  it('registers a valid processor with a normalised, frozen registration', () => {
    appRegisters([
      processor('acme.ocr', {
        egress: 'external',
        jurisdiction: ' eu ',
        mediaTypes: [PDF, PNG, PDF],
      }),
    ]);

    const { mediaProcessors, appInitFailure } = getPrivacyAdapters();

    expect(appInitFailure).toBeNull();
    expect(mediaProcessors).toHaveLength(1);
    const [registration] = mediaProcessors;
    expect(registration.id).toBe('acme.ocr');
    expect(registration.egress).toBe('external');
    expect(registration.jurisdiction).toBe('EU');
    expect(registration.core).toBe(false);
    // De-duplicated, in declaration order, and frozen.
    expect(registration.mediaTypes).toEqual([PDF, PNG]);
    expect(Object.isFrozen(registration.mediaTypes)).toBe(true);
    expect(Object.isFrozen(registration)).toBe(true);
  });

  it("lists the app's processor before core's even though core installs first", () => {
    core.adapters.mockReturnValue(coreWith(processor('core.media')));
    appRegisters([processor('acme.first')], [processor('acme.second')]);

    const { mediaProcessors, coreFailure } = getPrivacyAdapters();

    expect(coreFailure).toBeNull();
    expect(mediaProcessors.map((p) => p.id)).toEqual(['acme.first', 'acme.second', 'core.media']);
    expect(mediaProcessors.map((p) => p.core)).toEqual([false, false, true]);
  });

  it('uses the default timeout when none is given and keeps one that is', () => {
    appRegisters([processor('acme.default')], [processor('acme.custom'), { timeoutMs: 20 }]);

    const byId = new Map(getPrivacyAdapters().mediaProcessors.map((p) => [p.id, p]));

    expect(DEFAULT_MEDIA_TIMEOUT_MS).toBe(15_000);
    expect(byId.get('acme.default')?.timeoutMs).toBe(15_000);
    expect(byId.get('acme.custom')?.timeoutMs).toBe(20);
  });

  it('accepts a timeout of exactly the maximum', () => {
    appRegisters([processor('acme.max'), { timeoutMs: MAX_MEDIA_TIMEOUT_MS }]);

    const snapshot = getPrivacyAdapters();

    expect(MAX_MEDIA_TIMEOUT_MS).toBe(60_000);
    expect(snapshot.appInitFailure).toBeNull();
    expect(snapshot.mediaProcessors[0].timeoutMs).toBe(60_000);
  });

  it.each([
    ['a core. prefix from an app', () => processor('core.sneaky'), /reserved/],
    ['an empty id', () => processor(''), /id must be a non-empty string/],
    [
      'an egress that is not one of the three',
      () => processor('acme.bad', { egress: 'cloud' as never }),
      /egress must be one of/,
    ],
    ['no egress', () => processor('acme.bad', { egress: undefined as never }), /egress must be/],
    ['an empty mediaTypes list', () => processor('acme.bad', { mediaTypes: [] }), /at least one/],
    [
      'mediaTypes that is missing',
      () => processor('acme.bad', { mediaTypes: undefined as never }),
      /at least one/,
    ],
    ['an upper-case media type (PDF)', () => processor('acme.bad', { mediaTypes: ['PDF'] }), /PDF/],
    [
      'a media type with no subtype (application)',
      () => processor('acme.bad', { mediaTypes: ['application'] }),
      /application/,
    ],
    [
      'a mixed-case media type (Application/PDF)',
      () => processor('acme.bad', { mediaTypes: ['Application/PDF'] }),
      /Application\/PDF/,
    ],
    [
      'one bad media type among good ones',
      () => processor('acme.bad', { mediaTypes: [PDF, 'image/PNG'] }),
      /image\/PNG/,
    ],
    [
      'a media type that is not a string',
      () => processor('acme.bad', { mediaTypes: [42 as never] }),
      /42/,
    ],
    [
      'a read that is not a function',
      () => processor('acme.bad', { read: 'nope' as never }),
      /read is not a function/,
    ],
    [
      'a health that is not a function',
      () => processor('acme.bad', { health: 'nope' as never }),
      /health is not a function/,
    ],
    [
      'a jurisdiction that is not a short code',
      () => processor('acme.bad', { jurisdiction: 'not a code!' }),
      /jurisdiction/,
    ],
  ])('rejects %s, rolling the init back', (_name, make, message) => {
    // A valid one registered first must be rolled back with the bad one.
    seam.init.mockImplementation(() => {
      registerMediaProcessor(processor('acme.good'));
      registerMediaProcessor(make());
    });

    const snapshot = getPrivacyAdapters();

    expect(snapshot.appInitFailure).toMatch(message);
    expect(snapshot.mediaProcessors).toEqual([]);
  });

  it.each([0, -5, MAX_MEDIA_TIMEOUT_MS + 1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects a timeoutMs of %s',
    (timeoutMs) => {
      appRegisters([processor('acme.slow'), { timeoutMs }]);

      const snapshot = getPrivacyAdapters();

      expect(snapshot.appInitFailure).toMatch(/timeoutMs must be between 1 and 60000/);
      expect(snapshot.mediaProcessors).toEqual([]);
    }
  );

  it('rejects a duplicate id', () => {
    seam.init.mockImplementation(() => {
      registerMediaProcessor(processor('acme.twice'));
      registerMediaProcessor(processor('acme.twice'));
    });

    expect(getPrivacyAdapters().appInitFailure).toMatch(/acme\.twice: already registered/);
  });

  it('reports a core processor that fails to install as coreFailure, not appInitFailure', () => {
    core.adapters.mockReturnValue(coreWith(processor('not-core-prefixed')));

    const snapshot = getPrivacyAdapters();

    expect(snapshot.coreFailure).toMatch(/must start with "core\."/);
    expect(snapshot.appInitFailure).toBeNull();
    expect(snapshot.mediaProcessors).toEqual([]);
  });

  it('rolls the processor back when the app init throws later, and records the failure', () => {
    core.adapters.mockReturnValue(coreWith(processor('core.media')));
    seam.init.mockImplementation(() => {
      registerMediaProcessor(processor('acme.doomed'));
      throw new Error('init broke');
    });

    const snapshot = getPrivacyAdapters();

    expect(snapshot.mediaProcessors.map((p) => p.id)).toEqual(['core.media']);
    expect(snapshot.appInitFailure).toMatch(/init broke/);
  });
});

describe('an outside media processor and the ids of other adapters', () => {
  it('refuses an external processor whose id is an external detector', () => {
    seam.init.mockImplementation(() => {
      registerPrivacyDetector(detector('acme.cloud', { egress: 'external' }));
      registerMediaProcessor(processor('acme.cloud', { egress: 'external' }));
    });

    expect(getPrivacyAdapters().appInitFailure).toMatch(/must be unique across detectors/);
  });

  it('refuses an external processor whose id is an external classifier', () => {
    seam.init.mockImplementation(() => {
      registerSensitivityClassifier(classifier('acme.cloud', { egress: 'external' }));
      registerMediaProcessor(processor('acme.cloud', { egress: 'external' }));
    });

    expect(getPrivacyAdapters().appInitFailure).toMatch(/must be unique across/);
  });

  it('refuses a detector registered after an external processor with the same id', () => {
    seam.init.mockImplementation(() => {
      registerMediaProcessor(processor('acme.cloud', { egress: 'external' }));
      registerPrivacyDetector(detector('acme.cloud', { egress: 'external' }));
    });

    expect(getPrivacyAdapters().appInitFailure).toMatch(/must be unique across/);
  });

  it('refuses a classifier registered after an external processor with the same id', () => {
    seam.init.mockImplementation(() => {
      registerMediaProcessor(processor('acme.cloud', { egress: 'external' }));
      registerSensitivityClassifier(classifier('acme.cloud'));
    });

    expect(getPrivacyAdapters().appInitFailure).toMatch(/must be unique across/);
  });

  it('refuses an in-process processor that shares an id with an external detector', () => {
    seam.init.mockImplementation(() => {
      registerPrivacyDetector(detector('acme.cloud', { egress: 'external' }));
      registerMediaProcessor(processor('acme.cloud'));
    });

    expect(getPrivacyAdapters().appInitFailure).toMatch(/must be unique across/);
  });

  it('allows an in-process processor to share an in-process detector id', () => {
    seam.init.mockImplementation(() => {
      registerPrivacyDetector(detector('acme.local'));
      registerMediaProcessor(processor('acme.local'));
    });

    const snapshot = getPrivacyAdapters();

    expect(snapshot.appInitFailure).toBeNull();
    expect(snapshot.detectors.map((d) => d.id)).toEqual(['acme.local']);
    expect(snapshot.mediaProcessors.map((p) => p.id)).toEqual(['acme.local']);
  });
});

describe('readMedia: which processors are asked, and in what order', () => {
  it('leaves external processors out when asked for in-house readers only, and asks them otherwise', async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(
      coreWith(answering('core.media', { kind: 'document', text: 'from core' }, calls))
    );
    appRegisters([
      answering('acme.outside', { kind: 'document', text: 'from outside' }, calls, {
        egress: 'external',
        jurisdiction: 'UK',
      }),
    ]);

    const inHouse = await readMedia(
      { mediaType: PDF, bytes: bytes(1) },
      { ...ctx, inHouseOnly: true }
    );
    expect(calls).toEqual(['core.media']);
    expect(inHouse.processorId).toBe('core.media');

    const any = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);
    expect(calls).toEqual(['core.media', 'acme.outside']);
    expect(any.processorId).toBe('acme.outside');
  });

  it('asks only the processors that declare the media type', async () => {
    const calls: string[] = [];
    appRegisters(
      [answering('acme.pdf', DOC, calls, { mediaTypes: [PDF] })],
      [
        answering('acme.png', { kind: 'image', width: 1, height: 1, words: [] }, calls, {
          mediaTypes: [PNG],
        }),
      ]
    );

    const outcome = await readMedia({ mediaType: PNG, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.png']);
    expect(outcome.processorId).toBe('acme.png');
  });

  it("asks the app's processor before core's, and core is never called once the app reads", async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(
      coreWith(answering('core.media', { kind: 'document', text: 'from core' }, calls))
    );
    appRegisters([answering('acme.first', { kind: 'document', text: 'from app' }, calls)]);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.first']);
    expect(outcome).toEqual({
      result: { kind: 'document', text: 'from app' },
      processorId: 'acme.first',
      failures: [],
    });
  });

  it('stops at the first processor that reads, leaving a later app processor uncalled', async () => {
    const calls: string[] = [];
    appRegisters(
      [answering('acme.one', { kind: 'document', text: 'one' }, calls)],
      [answering('acme.two', { kind: 'document', text: 'two' }, calls)]
    );

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.one']);
    expect(outcome.result).toEqual({ kind: 'document', text: 'one' });
  });

  it("hands on to core when the app's processor says unreadable, and core's read wins", async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(
      coreWith(answering('core.media', { kind: 'document', text: 'from core' }, calls))
    );
    appRegisters([answering('acme.app', { kind: 'unreadable', reason: 'corrupt' }, calls)]);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.app', 'core.media']);
    expect(outcome).toEqual({
      result: { kind: 'document', text: 'from core' },
      processorId: 'core.media',
      failures: [],
    });
  });

  it('returns the FIRST unreadable answer, with its processor, when every processor says unreadable', async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(
      coreWith(answering('core.media', { kind: 'unreadable', reason: 'unsupported' }, calls))
    );
    appRegisters(
      [answering('acme.one', { kind: 'unreadable', reason: 'no_text_layer' }, calls)],
      [answering('acme.two', { kind: 'unreadable', reason: 'corrupt' }, calls)]
    );

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.one', 'acme.two', 'core.media']);
    expect(outcome).toEqual({
      result: { kind: 'unreadable', reason: 'no_text_layer' },
      processorId: 'acme.one',
      failures: [],
    });
  });

  it('keeps an earlier unreadable answer when a later processor fails', async () => {
    appRegisters(
      [
        processor('acme.one', {
          read: () => Promise.resolve({ kind: 'unreadable', reason: 'too_large' }),
        }),
      ],
      [processor('acme.two', { read: () => Promise.reject(new Error('boom')) })]
    );

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(outcome.result).toEqual({ kind: 'unreadable', reason: 'too_large' });
    expect(outcome.processorId).toBe('acme.one');
    expect(outcome.failures).toEqual([{ adapterId: 'acme.two', required: false, reason: 'threw' }]);
  });

  it('returns unsupported with no processor when none declares the media type', async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(coreWith(answering('core.media', DOC, calls)));
    appRegisters([answering('acme.pdf', DOC, calls)]);

    const outcome = await readMedia({ mediaType: 'application/zip', bytes: bytes(1) }, ctx);

    expect(calls).toEqual([]);
    expect(outcome).toEqual({
      result: { kind: 'unreadable', reason: 'unsupported' },
      processorId: null,
      failures: [],
    });
  });

  it("returns 'other' with no processor when every candidate failed", async () => {
    appRegisters(
      [processor('acme.throws', { read: () => Promise.reject(new Error('boom')) })],
      [processor('acme.bad', { read: () => Promise.resolve('not a result' as never) })]
    );

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(outcome.result).toEqual({ kind: 'unreadable', reason: 'other' });
    expect(outcome.processorId).toBeNull();
    expect(outcome.failures).toEqual([
      { adapterId: 'acme.throws', required: false, reason: 'threw' },
      { adapterId: 'acme.bad', required: false, reason: 'malformed' },
    ]);
  });
});

describe('readMedia: a processor that fails hands the file on', () => {
  beforeEach(() => {
    core.adapters.mockReturnValue(
      coreWith(
        processor('core.media', { read: () => Promise.resolve({ kind: 'document', text: 'core' }) })
      )
    );
  });

  it('records a throw, and core reads instead', async () => {
    appRegisters([processor('acme.throws', { read: () => Promise.reject(new Error('boom')) })]);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(outcome.result).toEqual({ kind: 'document', text: 'core' });
    expect(outcome.processorId).toBe('core.media');
    expect(outcome.failures).toEqual([
      { adapterId: 'acme.throws', required: false, reason: 'threw' },
    ]);
  });

  it('records a synchronous throw as threw', async () => {
    appRegisters([
      processor('acme.sync', {
        read: () => {
          throw new Error('sync boom');
        },
      }),
    ]);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.sync', required: false, reason: 'threw' },
    ]);
    expect(outcome.processorId).toBe('core.media');
  });

  it('records a processor that never answers as a timeout, within its own timeoutMs', async () => {
    appRegisters([
      processor('acme.hang', { read: () => new Promise(() => undefined) }),
      { timeoutMs: 20 },
    ]);

    const started = Date.now();
    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(outcome.failures).toEqual([
      { adapterId: 'acme.hang', required: false, reason: 'timeout' },
    ]);
    expect(outcome.result).toEqual({ kind: 'document', text: 'core' });
  });

  it('aborts the signal a timed-out processor was given', async () => {
    let seen: AbortSignal | undefined;
    appRegisters([
      processor('acme.hang', {
        read: (_input, { signal }) => {
          seen = signal;
          return new Promise(() => undefined);
        },
      }),
      { timeoutMs: 20 },
    ]);

    await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(seen?.aborted).toBe(true);
  });

  it.each([
    ['a string', 'text'],
    ['null', null],
    ['an unknown kind', { kind: 'other', text: 'x' }],
    ['a document without text', { kind: 'document' }],
  ])('records %s as malformed', async (_name, answer) => {
    appRegisters([processor('acme.bad', { read: () => Promise.resolve(answer as never) })]);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.bad', required: false, reason: 'malformed' },
    ]);
    expect(outcome.processorId).toBe('core.media');
  });
});

describe('readMedia: the bytes a processor is given', () => {
  it('gives each processor its own copy, so one cannot change what the next (or the caller) sees', async () => {
    const seenByB: number[][] = [];
    core.adapters.mockReturnValue(emptyCore());
    appRegisters(
      [
        processor('acme.a', {
          read: (input) => {
            input.bytes.fill(0xff);
            return Promise.resolve({ kind: 'unreadable', reason: 'other' });
          },
        }),
      ],
      [
        processor('acme.b', {
          read: (input) => {
            seenByB.push([...input.bytes]);
            return Promise.resolve(DOC);
          },
        }),
      ]
    );
    const original = bytes(1, 2, 3, 4);

    await readMedia({ mediaType: PDF, bytes: original }, ctx);

    expect(seenByB).toEqual([[1, 2, 3, 4]]);
    expect([...original]).toEqual([1, 2, 3, 4]);
  });

  it('passes the media type and the context, and no name', async () => {
    let received: { input: unknown; ctx: unknown } | undefined;
    appRegisters([
      processor('acme.spy', {
        read: (input, context) => {
          received = { input, ctx: context };
          return Promise.resolve(DOC);
        },
      }),
    ]);

    await readMedia(
      { mediaType: PDF, bytes: bytes(9) },
      { scopeId: 'conv-7', orgId: 'org-7', agentId: 'agent-7' }
    );

    expect(received?.input).toEqual({ mediaType: PDF, bytes: bytes(9) });
    expect(received?.ctx).toMatchObject({ scopeId: 'conv-7', orgId: 'org-7', agentId: 'agent-7' });
    expect(received?.ctx).toHaveProperty('signal');
  });
});

describe('readMedia: an external processor and the org approval', () => {
  it('never calls an external processor the org has not approved, and core reads instead', async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(
      coreWith(answering('core.media', { kind: 'document', text: 'core' }, calls))
    );
    appRegisters([answering('acme.cloud', DOC, calls, { egress: 'external', jurisdiction: 'EU' })]);
    approval.isApproved.mockResolvedValue(false);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['core.media']);
    expect(approval.isApproved).toHaveBeenCalledWith(
      { id: 'acme.cloud', jurisdiction: 'EU' },
      'org-1'
    );
    expect(outcome.failures).toEqual([
      { adapterId: 'acme.cloud', required: false, reason: 'not_approved' },
    ]);
    expect(outcome.processorId).toBe('core.media');
    expect(outcome.result).toEqual({ kind: 'document', text: 'core' });
  });

  it('calls an external processor the org has approved', async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(
      coreWith(answering('core.media', { kind: 'document', text: 'core' }, calls))
    );
    appRegisters([
      answering('acme.cloud', { kind: 'document', text: 'cloud' }, calls, { egress: 'external' }),
    ]);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.cloud']);
    expect(outcome).toEqual({
      result: { kind: 'document', text: 'cloud' },
      processorId: 'acme.cloud',
      failures: [],
    });
  });

  it('does not ask about approval for in-process or self-hosted processors', async () => {
    const calls: string[] = [];
    appRegisters(
      [answering('acme.local', { kind: 'unreadable', reason: 'other' }, calls)],
      [answering('acme.hosted', DOC, calls, { egress: 'self_hosted' })]
    );
    approval.isApproved.mockResolvedValue(false);

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual(['acme.local', 'acme.hosted']);
    expect(approval.isApproved).not.toHaveBeenCalled();
    expect(outcome.processorId).toBe('acme.hosted');
  });

  it('reports a failed approval read as that failure, not as not_approved, and does not call the processor', async () => {
    const calls: string[] = [];
    appRegisters([answering('acme.cloud', DOC, calls, { egress: 'external' })]);
    approval.isApproved.mockRejectedValue(new Error('db down'));

    const outcome = await readMedia({ mediaType: PDF, bytes: bytes(1) }, ctx);

    expect(calls).toEqual([]);
    expect(outcome.failures).toEqual([
      { adapterId: 'acme.cloud', required: false, reason: 'threw' },
    ]);
  });
});

describe('readMedia: an abandoned call', () => {
  it('calls nothing when the outer signal is already aborted, and reports each as aborted', async () => {
    const calls: string[] = [];
    core.adapters.mockReturnValue(coreWith(answering('core.media', DOC, calls)));
    appRegisters(
      [answering('acme.one', DOC, calls)],
      [answering('acme.cloud', DOC, calls, { egress: 'external' })]
    );

    const outcome = await readMedia(
      { mediaType: PDF, bytes: bytes(1) },
      { ...ctx, signal: AbortSignal.abort() }
    );

    expect(calls).toEqual([]);
    expect(approval.isApproved).not.toHaveBeenCalled();
    expect(outcome.failures).toEqual([
      { adapterId: 'acme.one', required: false, reason: 'aborted' },
      { adapterId: 'acme.cloud', required: false, reason: 'aborted' },
      { adapterId: 'core.media', required: false, reason: 'aborted' },
    ]);
    expect(outcome.result).toEqual({ kind: 'unreadable', reason: 'other' });
    expect(outcome.processorId).toBeNull();
  });

  it('reports a processor running when the call is abandoned as aborted', async () => {
    const controller = new AbortController();
    appRegisters([
      processor('acme.slow', {
        read: () => {
          controller.abort();
          return new Promise(() => undefined);
        },
      }),
    ]);

    const outcome = await readMedia(
      { mediaType: PDF, bytes: bytes(1) },
      { ...ctx, signal: controller.signal }
    );

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.slow', required: false, reason: 'aborted' },
    ]);
  });
});

describe('readMedia: validating what a processor answers', () => {
  /** Run one processor that answers `answer` for `mediaType`. */
  async function readAnswer(mediaType: string, answer: unknown) {
    appRegisters([
      processor('acme.p', {
        mediaTypes: [mediaType],
        read: () => Promise.resolve(answer as never),
      }),
    ]);
    return readMedia({ mediaType, bytes: bytes(1) }, ctx);
  }

  const word = (overrides: Record<string, unknown> = {}) => ({
    text: 'Priya',
    box: { x: 1, y: 2, width: 3, height: 4 },
    confidence: 0.9,
    ...overrides,
  });
  const image = (words: unknown[]) => ({ kind: 'image', width: 100, height: 50, words });

  it('treats an image media type answered with a document as malformed', async () => {
    const outcome = await readAnswer(PNG, { kind: 'document', text: 'plain text' });

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.p', required: false, reason: 'malformed' },
    ]);
    expect(outcome.processorId).toBeNull();
  });

  it('treats a document media type answered with an image as malformed', async () => {
    const outcome = await readAnswer(PDF, image([]));

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.p', required: false, reason: 'malformed' },
    ]);
  });

  it('returns a valid image result with its words, frozen', async () => {
    const outcome = await readAnswer(
      PNG,
      image([word(), word({ text: 'Shah', box: { x: 4, y: 2, width: 96, height: 48 } })])
    );

    expect(outcome.failures).toEqual([]);
    expect(outcome.processorId).toBe('acme.p');
    expect(outcome.result).toEqual({
      kind: 'image',
      width: 100,
      height: 50,
      words: [
        { text: 'Priya', box: { x: 1, y: 2, width: 3, height: 4 }, confidence: 0.9 },
        { text: 'Shah', box: { x: 4, y: 2, width: 96, height: 48 }, confidence: 0.9 },
      ],
    });
    expect(Object.isFrozen(outcome.result)).toBe(true);
    if (outcome.result.kind !== 'image') throw new Error('expected an image result');
    expect(Object.isFrozen(outcome.result.words)).toBe(true);
    expect(Object.isFrozen(outcome.result.words[0].box)).toBe(true);
  });

  it('accepts an image with no words, and a box that exactly fills the image', async () => {
    const empty = await readAnswer(PNG, image([]));
    expect(empty.result).toEqual({ kind: 'image', width: 100, height: 50, words: [] });

    __resetPrivacyAdaptersForTests();
    const full = await readAnswer(
      PNG,
      image([word({ box: { x: 0, y: 0, width: 100, height: 50 } })])
    );
    expect(full.failures).toEqual([]);
    expect(full.processorId).toBe('acme.p');
  });

  it('copies only the declared fields of a word, dropping extras', async () => {
    const outcome = await readAnswer(PNG, image([{ ...word(), secret: 'leak' }]));

    if (outcome.result.kind !== 'image') throw new Error('expected an image result');
    expect(outcome.result.words[0]).not.toHaveProperty('secret');
  });

  it.each([
    ['a box that runs past the right edge', word({ box: { x: 99, y: 0, width: 2, height: 1 } })],
    ['a box that runs past the bottom edge', word({ box: { x: 0, y: 49, width: 1, height: 2 } })],
    ['a negative x', word({ box: { x: -1, y: 0, width: 1, height: 1 } })],
    ['a negative y', word({ box: { x: 0, y: -0.5, width: 1, height: 1 } })],
    ['a negative width', word({ box: { x: 5, y: 0, width: -1, height: 1 } })],
    ['a confidence of 1.5', word({ confidence: 1.5 })],
    ['a negative confidence', word({ confidence: -0.1 })],
    ['a NaN confidence', word({ confidence: Number.NaN })],
    ['a NaN box coordinate', word({ box: { x: Number.NaN, y: 0, width: 1, height: 1 } })],
    ['no box', word({ box: undefined })],
    ['text that is not a string', word({ text: 7 })],
    ['a word that is not an object', 'Priya'],
  ])('treats an image word with %s as malformed', async (_name, bad) => {
    const outcome = await readAnswer(PNG, image([word(), bad]));

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.p', required: false, reason: 'malformed' },
    ]);
    expect(outcome.processorId).toBeNull();
  });

  it.each([
    ['a zero width', { kind: 'image', width: 0, height: 50, words: [] }],
    ['a NaN height', { kind: 'image', width: 100, height: Number.NaN, words: [] }],
    ['words that is not a list', { kind: 'image', width: 100, height: 50, words: 'no' }],
  ])('treats an image with %s as malformed', async (_name, bad) => {
    const outcome = await readAnswer(PNG, bad);

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.p', required: false, reason: 'malformed' },
    ]);
  });

  it('treats an unreadable answer with an unknown reason as malformed', async () => {
    const outcome = await readAnswer(PDF, { kind: 'unreadable', reason: 'too_sleepy' });

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.p', required: false, reason: 'malformed' },
    ]);
    expect(outcome.result).toEqual({ kind: 'unreadable', reason: 'other' });
  });

  it.each(['no_text_layer', 'unsupported', 'corrupt', 'too_large', 'low_confidence', 'other'])(
    'accepts the unreadable reason %s',
    async (reason) => {
      const outcome = await readAnswer(PDF, { kind: 'unreadable', reason });

      expect(outcome.failures).toEqual([]);
      expect(outcome.result).toEqual({ kind: 'unreadable', reason });
      expect(outcome.processorId).toBe('acme.p');
    }
  );

  it('cuts an unreadable detail longer than 200 characters to 200', async () => {
    const outcome = await readAnswer(PDF, {
      kind: 'unreadable',
      reason: 'other',
      detail: 'x'.repeat(500),
    });

    expect(outcome.result).toEqual({
      kind: 'unreadable',
      reason: 'other',
      detail: 'x'.repeat(200),
    });
  });

  it('keeps a short detail whole, and drops a blank one', async () => {
    const short = await readAnswer(PDF, { kind: 'unreadable', reason: 'other', detail: 'short' });
    expect(short.result).toEqual({ kind: 'unreadable', reason: 'other', detail: 'short' });

    __resetPrivacyAdaptersForTests();
    const blank = await readAnswer(PDF, { kind: 'unreadable', reason: 'other', detail: '   ' });
    expect(blank.result).toEqual({ kind: 'unreadable', reason: 'other' });
    expect(blank.result).not.toHaveProperty('detail');
  });

  it('returns a document with its pagesWithoutText, frozen', async () => {
    const outcome = await readAnswer(PDF, {
      kind: 'document',
      text: 'body',
      pagesWithoutText: [2, 5],
    });

    expect(outcome.result).toEqual({ kind: 'document', text: 'body', pagesWithoutText: [2, 5] });
    if (outcome.result.kind !== 'document') throw new Error('expected a document result');
    expect(Object.isFrozen(outcome.result)).toBe(true);
    expect(Object.isFrozen(outcome.result.pagesWithoutText)).toBe(true);
  });

  it('omits pagesWithoutText when the list is empty', async () => {
    const outcome = await readAnswer(PDF, { kind: 'document', text: 'body', pagesWithoutText: [] });

    expect(outcome.result).toEqual({ kind: 'document', text: 'body' });
    expect(outcome.result).not.toHaveProperty('pagesWithoutText');
  });

  it.each([
    ['page 0', [0]],
    ['a negative page', [-1]],
    ['a non-integer page', [1.5]],
    ['a page that is not a number', ['2']],
    ['a list that is not an array', 2],
  ])('treats pagesWithoutText with %s as malformed', async (_name, pages) => {
    const outcome = await readAnswer(PDF, {
      kind: 'document',
      text: 'body',
      pagesWithoutText: pages,
    });

    expect(outcome.failures).toEqual([
      { adapterId: 'acme.p', required: false, reason: 'malformed' },
    ]);
    expect(outcome.processorId).toBeNull();
  });

  it('accepts an empty document text', async () => {
    const outcome = await readAnswer(PDF, { kind: 'document', text: '' });

    expect(outcome.result).toEqual({ kind: 'document', text: '' });
    expect(outcome.processorId).toBe('acme.p');
  });
});
