/**
 * Tests: the org's approval of an `external` privacy service (§128 t-1247) —
 * `lib/privacy/adapters/run.ts` asking `isPrivacyServiceApproved` before it
 * calls an external detector or sensitivity classifier.
 *
 * The runner, the registry and the org provider policy are all real. Only the
 * seams are replaced: the fork seam, core's defaults (none), the logger, the
 * env (TENANCY_MODE) and `prisma.org.findUnique`. The external service is a
 * REAL local HTTP server that records every request, so "the adapter was not
 * called" is "the server saw nothing", not "a mock was not invoked".
 *
 * Each "nothing reached the server" assertion is preceded by the same call
 * with approval, which does reach it.
 */
import { createServer, type Server } from 'node:http';
import { fetch as undiciFetch } from 'undici';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));
const mockEnv = vi.hoisted(() => ({ TENANCY_MODE: 'multi' }));
const db = vi.hoisted(() => ({
  findUnique: vi.fn<(args: { where: { id: string } }) => Promise<{ settings: unknown } | null>>(),
}));

vi.mock('@/lib/app/privacy-adapters', () => ({
  initAppPrivacyAdapters: () => seam.init(),
}));

vi.mock('@/lib/privacy/adapters/core-defaults', () => ({
  corePrivacyAdapters: () => ({
    detectors: [],
    tokenStrategy: null,
    policyResolvers: [],
    observers: [],
    classifiers: [],
    mediaProcessors: [],
  }),
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/env', () => ({ env: mockEnv }));

vi.mock('@/lib/db/client', () => ({
  prisma: { org: { findUnique: db.findUnique } },
}));

import { logger } from '@/lib/logging';
import { forgetOrgProviderPolicy } from '@/lib/orchestration/llm/org-provider-policy';
import {
  __resetPrivacyAdaptersForTests,
  registerPrivacyDetector,
  registerSensitivityClassifier,
} from '@/lib/privacy/adapters/registry';
import {
  runPrivacyDetectors,
  runSensitivityClassifiers,
  type AdapterFailure,
} from '@/lib/privacy/adapters/run';
import type { AdapterEgress } from '@/lib/privacy/adapters/types';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';
import { runAsOrg } from '@/lib/tenancy/context';

const TEXT = 'Hi, I am Priya Shah.';
const SERVICE_ID = 'acme.cloud';

const APPROVED_ORG = 'org-approved';
const PLAIN_ORG = 'org-plain';
const OTHER_ORG = 'org-other';

/** What the stub service answers every request with. */
const answerSchema = z.object({
  spans: z.array(
    z.object({
      type: z.string(),
      start: z.number(),
      end: z.number(),
      confidence: z.number(),
    })
  ),
  categories: z.array(z.string()),
});

const ANSWER = {
  spans: [{ type: 'PERSON', start: 9, end: 19, confidence: 0.9 }],
  categories: ['health'],
};

/** An org settings blob that approves `ids` and optionally restricts countries. */
function approving(ids: string[], jurisdictions?: string[]) {
  return {
    providers: { approved: [], privacyServices: ids, ...(jurisdictions ? { jurisdictions } : {}) },
  };
}

let server: Server;
let baseUrl: string;
/** Every request the stub service has received, by path. */
let requests: string[];
/** Each org's `settings`; an org absent here does not exist. */
let settingsByOrg: Record<string, unknown>;

beforeAll(async () => {
  // tests/setup.ts refuses every real request through the global fetch. These
  // go only to this file's own loopback stub, so the global is undici's own.
  vi.stubGlobal('fetch', undiciFetch);
  server = createServer((req, res) => {
    requests.push(req.url ?? '');
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(ANSWER));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('stub server has no port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  mockEnv.TENANCY_MODE = 'multi';
  settingsByOrg = {
    [INSTALL_ORG_ID]: null,
    [APPROVED_ORG]: approving([SERVICE_ID]),
    [PLAIN_ORG]: { providers: { approved: [] } },
    [OTHER_ORG]: approving([SERVICE_ID]),
  };
  __resetPrivacyAdaptersForTests();
  forgetOrgProviderPolicy();
  seam.init.mockReset();
  db.findUnique.mockReset();
  db.findUnique.mockImplementation(({ where }) =>
    Promise.resolve(where.id in settingsByOrg ? { settings: settingsByOrg[where.id] } : null)
  );
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(logger.debug).mockClear();
});

/** POST to the stub and read its (validated) answer. */
async function callStub(id: string, signal: AbortSignal) {
  const response = await fetch(`${baseUrl}/${id}`, {
    method: 'POST',
    body: TEXT,
    redirect: 'error',
    signal,
  });
  return answerSchema.parse(await response.json());
}

interface RegisterOptions {
  id?: string;
  egress?: AdapterEgress;
  /** `undefined` (as opposed to absent) registers no jurisdiction. */
  jurisdiction?: string | undefined;
  required?: boolean;
}

interface Outcome {
  /** Span types (detector) or category names (classifier) the service returned. */
  found: string[];
  failures: AdapterFailure[];
  /** Classifier only: outside classifiers skipped as not approved while another looked. */
  skipped: string[];
}

interface Harness {
  kind: 'detector' | 'classifier';
  register(options?: RegisterOptions): void;
  run(orgId?: string): Promise<Outcome>;
}

const detectorHarness: Harness = {
  kind: 'detector',
  register(o: RegisterOptions = {}) {
    const { id = SERVICE_ID, egress = 'external', required = false } = o;
    const jurisdiction = 'jurisdiction' in o ? o.jurisdiction : 'EU';
    registerPrivacyDetector(
      {
        id,
        egress,
        jurisdiction,
        entityTypes: ['PERSON'],
        detect: async (_input, ctx) => (await callStub(id, ctx.signal)).spans,
      },
      { required }
    );
  },
  async run(orgId) {
    const result = await runPrivacyDetectors(TEXT, {
      scopeId: 'conv-1',
      knownValues: [],
      ...(orgId ? { orgId } : {}),
    });
    return { found: result.spans.map((s) => s.type), failures: result.failures, skipped: [] };
  },
};

const classifierHarness: Harness = {
  kind: 'classifier',
  register(o: RegisterOptions = {}) {
    const { id = SERVICE_ID, egress = 'external' } = o;
    const jurisdiction = 'jurisdiction' in o ? o.jurisdiction : 'EU';
    registerSensitivityClassifier({
      id,
      egress,
      jurisdiction,
      categories: { health: 'personal' },
      classify: async (_input, ctx) =>
        (await callStub(id, ctx.signal)).categories.map((category) => ({ category })),
    });
  },
  async run(orgId) {
    const result = await runSensitivityClassifiers(
      { parts: [{ role: 'user', text: TEXT }] },
      { scopeId: 'conv-1', ...(orgId ? { orgId } : {}) }
    );
    return {
      found: result.categories.map((c) => c.category),
      failures: result.failures,
      skipped: result.notApproved,
    };
  },
};

/** Registers the adapters a test needs, as the app's init would. */
function install(h: Harness, ...options: RegisterOptions[]): void {
  seam.init.mockImplementation(() => {
    for (const o of options.length ? options : [{}]) h.register(o);
  });
}

const FOUND = { detector: ['PERSON'], classifier: ['health'] };

describe.each([detectorHarness, classifierHarness])(
  'an external $kind at TENANCY_MODE=multi',
  (h) => {
    const reached = FOUND[h.kind];

    it('is called, and its findings used, for an org that approved it', async () => {
      install(h);

      const result = await h.run(APPROVED_ORG);

      expect(requests).toEqual([`/${SERVICE_ID}`]);
      expect(result.found).toEqual(reached);
      expect(result.failures).toEqual([]);
      expect(db.findUnique).toHaveBeenCalledWith({
        where: { id: APPROVED_ORG },
        select: { settings: true },
      });
    });

    it('is not called for an org that has not approved it, and the refusal is a not_approved failure', async () => {
      install(h, { required: h.kind === 'detector' });
      // Positive control: the same registration, an org that approved it.
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];

      const result = await h.run(PLAIN_ORG);

      expect(requests).toEqual([]);
      expect(result.found).toEqual([]);
      expect(result.failures).toEqual([
        { adapterId: SERVICE_ID, required: h.kind === 'detector', reason: 'not_approved' },
      ]);
    });

    it('is not called for an org that does not exist', async () => {
      install(h);
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];

      const result = await h.run('org-missing');

      expect(requests).toEqual([]);
      expect(result.failures.map((f) => f.reason)).toEqual(['not_approved']);
    });

    it("is not called for an approved org whose jurisdictions exclude the service's", async () => {
      install(h, { jurisdiction: 'EU' });
      settingsByOrg[APPROVED_ORG] = approving([SERVICE_ID], ['EU', 'UK']);
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];
      forgetOrgProviderPolicy();
      settingsByOrg[APPROVED_ORG] = approving([SERVICE_ID], ['US']);

      const result = await h.run(APPROVED_ORG);

      expect(requests).toEqual([]);
      expect(result.failures.map((f) => f.reason)).toEqual(['not_approved']);
    });

    it('is not called when no org is named and none is in tenant context', async () => {
      install(h);
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];
      db.findUnique.mockClear();

      const result = await h.run(undefined);

      expect(requests).toEqual([]);
      expect(result.failures.map((f) => f.reason)).toEqual(['not_approved']);
      // No org to look up: refused without a read.
      expect(db.findUnique).not.toHaveBeenCalled();
    });

    it('takes the org from tenant context when the call names none', async () => {
      install(h);

      const result = await runAsOrg(APPROVED_ORG, () => h.run(undefined));

      expect(requests).toEqual([`/${SERVICE_ID}`]);
      expect(result.found).toEqual(reached);
    });

    it('prefers the org the call names over the one in tenant context', async () => {
      install(h);
      // Positive control: tenant context alone (approved) reaches it.
      await runAsOrg(OTHER_ORG, () => h.run(undefined));
      expect(requests).toHaveLength(1);
      requests = [];

      const result = await runAsOrg(OTHER_ORG, () => h.run(PLAIN_ORG));

      expect(requests).toEqual([]);
      expect(result.failures.map((f) => f.reason)).toEqual(['not_approved']);
    });

    it('is called for the install org without reading any policy', async () => {
      install(h);

      const result = await h.run(INSTALL_ORG_ID);

      expect(requests).toEqual([`/${SERVICE_ID}`]);
      expect(result.found).toEqual(reached);
      expect(db.findUnique).not.toHaveBeenCalled();
    });

    it('is called for an unapproved org at TENANCY_MODE=single, without reading any policy', async () => {
      install(h);
      // Positive control for the refusal this overrides.
      const refused = await h.run(PLAIN_ORG);
      expect(refused.failures.map((f) => f.reason)).toEqual(['not_approved']);
      expect(requests).toEqual([]);
      db.findUnique.mockClear();
      mockEnv.TENANCY_MODE = 'single';

      const result = await h.run(PLAIN_ORG);

      expect(requests).toEqual([`/${SERVICE_ID}`]);
      expect(result.found).toEqual(reached);
      expect(db.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown key', { providers: { approved: [], privacyServices: [SERVICE_ID], bogus: 1 } }],
      [
        'privacyServices that is not an array',
        { providers: { approved: [], privacyServices: SERVICE_ID } },
      ],
    ])('is not called when the org slice is malformed: %s', async (_name, malformed) => {
      install(h);
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];
      settingsByOrg[OTHER_ORG] = malformed;

      const result = await h.run(OTHER_ORG);

      expect(requests).toEqual([]);
      expect(result.failures.map((f) => f.reason)).toEqual(['not_approved']);
    });

    it('is not called when the org policy cannot be read, and a warning says so', async () => {
      install(h);
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];
      forgetOrgProviderPolicy();
      db.findUnique.mockRejectedValue(new Error('connection refused'));

      const result = await h.run(APPROVED_ORG);

      expect(requests).toEqual([]);
      expect(result.failures).toEqual([
        { adapterId: SERVICE_ID, required: false, reason: 'threw' },
      ]);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('approval could not be read'),
        expect.objectContaining({ adapterId: SERVICE_ID, errorName: 'Error', reason: 'threw' })
      );
    });

    it('is not called when the policy read hangs past the adapter timeout, and the pass is not held', async () => {
      install(h);
      await h.run(APPROVED_ORG);
      expect(requests).toHaveLength(1);
      requests = [];
      forgetOrgProviderPolicy();
      db.findUnique.mockImplementation(() => new Promise(() => undefined));

      const started = Date.now();
      const result = await h.run(APPROVED_ORG);

      // The default adapter timeout is 1s; the read never answers.
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(requests).toEqual([]);
      expect(result.failures).toEqual([
        { adapterId: SERVICE_ID, required: false, reason: 'timeout' },
      ]);
      forgetOrgProviderPolicy();
    });

    it("matches a jurisdiction registered in lower case against the org's upper-case restriction", async () => {
      install(h, { id: 'acme.lower', jurisdiction: 'eu' }, { id: 'acme.us', jurisdiction: 'us' });
      settingsByOrg[APPROVED_ORG] = approving(['acme.lower', 'acme.us'], ['EU']);

      const result = await h.run(APPROVED_ORG);

      // The EU service ran; the US one, under the same org, did not.
      expect(requests).toEqual(['/acme.lower']);
      if (h.kind === 'detector') {
        expect(result.failures).toEqual([
          { adapterId: 'acme.us', required: false, reason: 'not_approved' },
        ]);
      } else {
        // Another classifier looked, so the unapproved one is skipped, not failed.
        expect(result.failures).toEqual([]);
        expect(result.skipped).toEqual(['acme.us']);
      }
    });

    it('runs in_process and self_hosted adapters without asking the org', async () => {
      install(
        h,
        { id: 'acme.local', egress: 'in_process', jurisdiction: undefined },
        { id: 'acme.hosted', egress: 'self_hosted', jurisdiction: undefined }
      );

      const result = await h.run(PLAIN_ORG);

      expect(requests.sort()).toEqual(['/acme.hosted', '/acme.local']);
      expect(result.failures).toEqual([]);
      expect(db.findUnique).not.toHaveBeenCalled();
    });

    it('asks the org about the external adapter only, when adapters of every egress are registered', async () => {
      install(
        h,
        { id: 'acme.local', egress: 'in_process', jurisdiction: undefined },
        { id: 'acme.hosted', egress: 'self_hosted', jurisdiction: undefined },
        { id: 'acme.ext', egress: 'external' }
      );

      const result = await h.run(PLAIN_ORG);

      // The read happens (so "never asked" above is meaningful), once.
      expect(db.findUnique).toHaveBeenCalledTimes(1);
      expect(requests.sort()).toEqual(['/acme.hosted', '/acme.local']);
      if (h.kind === 'detector') {
        expect(result.failures).toEqual([
          { adapterId: 'acme.ext', required: false, reason: 'not_approved' },
        ]);
      } else {
        expect(result.failures).toEqual([]);
        expect(result.skipped).toEqual(['acme.ext']);
      }
    });
  }
);

describe('how a refusal is logged', () => {
  it('logs a refused OPTIONAL detector at debug only', async () => {
    install(detectorHarness, { required: false });
    // Positive control: the approved org reaches it, so the refusal below is the policy's.
    await detectorHarness.run(APPROVED_ORG);
    expect(requests).toHaveLength(1);
    requests = [];

    await detectorHarness.run(PLAIN_ORG);

    expect(requests).toEqual([]);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('not approved'),
      expect.objectContaining({ adapterId: SERVICE_ID, required: false })
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('logs a refused REQUIRED detector as a warning', async () => {
    install(detectorHarness, { required: true });
    await detectorHarness.run(APPROVED_ORG);
    expect(requests).toHaveLength(1);
    requests = [];

    await detectorHarness.run(PLAIN_ORG);

    expect(requests).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('not approved'),
      expect.objectContaining({ adapterId: SERVICE_ID, required: true, orgId: PLAIN_ORG })
    );
    expect(logger.debug).not.toHaveBeenCalled();
  });

  it('logs a refused classifier, which is never required, at debug only', async () => {
    install(classifierHarness);
    await classifierHarness.run(APPROVED_ORG);
    expect(requests).toHaveLength(1);
    requests = [];

    await classifierHarness.run(PLAIN_ORG);

    expect(requests).toEqual([]);
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringContaining('not approved'),
      expect.objectContaining({ adapterId: SERVICE_ID, required: false })
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('a refused detector among others', () => {
  it('lets the approved services and the local detector run, in the same call', async () => {
    seam.init.mockImplementation(() => {
      detectorHarness.register({ id: 'acme.local', egress: 'in_process', jurisdiction: undefined });
      detectorHarness.register({ id: 'acme.eu', jurisdiction: 'EU', required: true });
      detectorHarness.register({ id: 'acme.us', jurisdiction: 'US', required: true });
    });
    settingsByOrg[APPROVED_ORG] = approving(['acme.eu', 'acme.us'], ['EU']);

    const result = await detectorHarness.run(APPROVED_ORG);

    expect(requests.sort()).toEqual(['/acme.eu', '/acme.local']);
    expect(result.failures).toEqual([
      { adapterId: 'acme.us', required: true, reason: 'not_approved' },
    ]);
  });
});
