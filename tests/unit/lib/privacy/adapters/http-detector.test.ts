/**
 * Tests: lib/privacy/adapters/http-detector.ts — the configured HTTP detector
 * (§128 t-1247).
 *
 * Against a real local stub server on loopback, so the request, the answer,
 * the redirect refusal and the size cap are what `fetch` really does. A
 * `self_hosted` config is what can reach loopback; an `external` one is
 * refused anywhere but a public https address, which is asserted at the
 * factory and never needs the network.
 *
 * The masking case runs the real privacy stage with the detector registered
 * from config alone, so "its spans are masked in a call" is the stage's own
 * output, not the runner's spans.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));
const settings = vi.hoisted(() => ({
  read: vi.fn<() => Promise<Record<string, unknown>>>(),
}));

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiAgent: { findUnique: vi.fn(async () => null) },
    org: { findUnique: vi.fn(async () => null) },
  },
}));
vi.mock('@/lib/app/privacy-adapters', () => ({
  initAppPrivacyAdapters: () => seam.init(),
}));
vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: () => settings.read(),
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/lib/logging';
import { applyPrivacyStage } from '@/lib/orchestration/llm/privacy-stage';
import { createPrivacyScope, runInPrivacyScope } from '@/lib/orchestration/privacy/scope';
import {
  createHttpPrivacyDetector,
  HTTP_DETECTOR_MAX_RESPONSE_BYTES,
  HttpDetectorError,
  type HttpPrivacyDetectorConfig,
} from '@/lib/privacy/adapters/http-detector';
import {
  __resetPrivacyAdaptersForTests,
  registerPrivacyDetector,
} from '@/lib/privacy/adapters/registry';
import { runPrivacyDetectors } from '@/lib/privacy/adapters/run';
import { MalformedSpansError } from '@/lib/privacy/adapters/spans';
import type { DetectContext, PrivacyDetector } from '@/lib/privacy/adapters/types';

// ---------------------------------------------------------------------------
// The stub service
// ---------------------------------------------------------------------------

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

type Handler = (req: Recorded, res: ServerResponse) => void;

const requests: Recorded[] = [];
let handler: Handler = (_req, res) => res.end('{"spans":[]}');
let server: Server;
let base = '';

beforeAll(async () => {
  // tests/setup.ts refuses every real request through the global fetch. This
  // file's requests go only to its own loopback stub, so the global is
  // undici's own fetch here: the same engine Node's built-in one is, and it
  // honours the safe dispatcher the detector passes (safe-dispatcher.test.ts).
  vi.stubGlobal('fetch', undiciFetch);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const recorded = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Answer every request with `spans` as JSON. */
function answering(spans: unknown, status = 200): void {
  handler = (_req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(spans));
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const KEY_VALUE = 'sk-test-SECRETVALUE-123';
const KEY_ENV = 'T1247_PRIVACY_KEY';

function config(extra: Partial<HttpPrivacyDetectorConfig> = {}): HttpPrivacyDetectorConfig {
  return {
    id: 'app.stub',
    url: `${base}/detect`,
    egress: 'self_hosted',
    entityTypes: ['MEMBER_ID', 'PERSON'],
    offsets: 'utf16',
    ...extra,
  };
}

function ctx(): DetectContext {
  return {
    signal: new AbortController().signal,
    scopeId: 's1',
    knownValues: [],
    priorSpans: [],
  };
}

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e
  );
}

/** Every argument any log call was given, as one string. */
function allLogged(): string {
  return JSON.stringify(
    [logger.info, logger.warn, logger.error, logger.debug].flatMap((fn) => vi.mocked(fn).mock.calls)
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  requests.length = 0;
  handler = (_req, res) => res.end('{"spans":[]}');
  __resetPrivacyAdaptersForTests();
  seam.init.mockImplementation(() => undefined);
  settings.read.mockResolvedValue({
    privacyMode: 'redact',
    privacyIgnoredEntityTypes: [],
    privacyProtectLocalProviders: false,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Done-when 1: registered by config alone, its spans are masked
// ---------------------------------------------------------------------------

describe('registered by config alone', () => {
  it('masks what the service found in a real call through the privacy stage', async () => {
    const text = 'My member number is ZX-99187 thanks';
    const start = text.indexOf('ZX-99187');
    answering({
      spans: [{ type: 'MEMBER_ID', start, end: start + 'ZX-99187'.length, confidence: 0.9 }],
    });
    seam.init.mockImplementation(() =>
      registerPrivacyDetector(createHttpPrivacyDetector(config()), { required: true })
    );

    const scope = createPrivacyScope({ scopeId: 'conversation:c1' });
    const result = await runInPrivacyScope(scope, () =>
      applyPrivacyStage({
        providerSlug: 'openai',
        isLocal: false,
        coverage: 'full',
        args: [[{ role: 'user', content: text }], { model: 'm' }],
      })
    );

    const sent = JSON.stringify(result.args);
    expect(sent).not.toContain('ZX-99187');
    expect(sent).toContain('[MEMBER_ID_1]');
    // The service was asked, with the text and nothing else.
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('POST');
    expect(JSON.parse(requests[0].body)).toEqual({ text });
  });

  it('converts code-point offsets after an emoji, so the right characters are masked', async () => {
    // Two astral emoji before the value: code points and UTF-16 disagree by 2.
    const text = 'Hi 😀👍 Priya Shah here';
    const cpStart = [...text].join('').indexOf('Priya'); // UTF-16 index
    const cps = [...text];
    const cpIndex = cps.findIndex((_, i) => cps.slice(i, i + 5).join('') === 'Priya');
    expect(cpIndex).toBe(cpStart - 2);
    answering({
      spans: [
        { type: 'PERSON', start: cpIndex, end: cpIndex + 'Priya Shah'.length, confidence: 0.8 },
      ],
    });
    seam.init.mockImplementation(() =>
      registerPrivacyDetector(createHttpPrivacyDetector(config({ offsets: 'code_points' })))
    );

    const { spans, failures } = await runPrivacyDetectors(text, {
      scopeId: 's1',
      knownValues: [],
      detectorIds: ['app.stub'],
    });

    expect(failures).toEqual([]);
    expect(spans).toHaveLength(1);
    expect(text.slice(spans[0].start, spans[0].end)).toBe('Priya Shah');
  });

  it('passes UTF-16 offsets through unchanged when the service counts in them', async () => {
    const text = 'Hi 😀👍 Priya Shah here';
    const start = text.indexOf('Priya');
    answering({ spans: [{ type: 'PERSON', start, end: start + 10, confidence: 0.8 }] });
    const detector = createHttpPrivacyDetector(config());

    const spans = await detector.detect({ text }, ctx());

    expect(spans).toEqual([{ type: 'PERSON', start, end: start + 10, confidence: 0.8 }]);
    expect(text.slice(spans[0].start, spans[0].end)).toBe('Priya Shah');
  });

  it("renames the service's types through typeMap, and sends the configured language", async () => {
    answering({ spans: [{ type: 'PER', start: 0, end: 5, confidence: 0.5 }] });
    const detector = createHttpPrivacyDetector(
      config({ typeMap: { PER: 'PERSON' }, language: 'en' })
    );

    const spans = await detector.detect({ text: 'Priya is here' }, ctx());

    expect(spans[0].type).toBe('PERSON');
    expect(JSON.parse(requests[0].body)).toEqual({ text: 'Priya is here', language: 'en' });
  });

  it('sends the key from the named environment variable, in the named header with its prefix', async () => {
    vi.stubEnv(KEY_ENV, KEY_VALUE);
    const detector = createHttpPrivacyDetector(
      config({ key: { env: KEY_ENV, header: 'Authorization', prefix: 'Bearer ' } })
    );

    await detector.detect({ text: 'x' }, ctx());

    expect(requests[0].headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
  });
});

// ---------------------------------------------------------------------------
// Malformed answers and failures
// ---------------------------------------------------------------------------

describe('an answer that is not the contract', () => {
  it.each([
    ['not JSON', (_req: Recorded, res: ServerResponse) => res.end('<html>oops</html>')],
    [
      'the wrong shape',
      (_req: Recorded, res: ServerResponse) => res.end(JSON.stringify({ results: [] })),
    ],
    [
      'a span with no confidence',
      (_req: Recorded, res: ServerResponse) =>
        res.end(JSON.stringify({ spans: [{ type: 'PERSON', start: 0, end: 1 }] })),
    ],
  ])('is malformed when it is %s', async (_label, h) => {
    handler = h;
    const err = await thrown(createHttpPrivacyDetector(config()).detect({ text: 'abc' }, ctx()));
    expect(err).toBeInstanceOf(MalformedSpansError);
  });

  it('is malformed when a code-point span ends past the text', async () => {
    answering({ spans: [{ type: 'PERSON', start: 0, end: 50, confidence: 1 }] });
    const err = await thrown(
      createHttpPrivacyDetector(config({ offsets: 'code_points' })).detect({ text: 'abc' }, ctx())
    );
    expect(err).toBeInstanceOf(MalformedSpansError);
  });

  it('is malformed, and stops reading, past the size cap, with or without a content-length', async () => {
    const big = `{"spans":[],"pad":"${'x'.repeat(HTTP_DETECTOR_MAX_RESPONSE_BYTES)}"}`;
    // Declared length: refused before a byte is read.
    handler = (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(big),
      });
      res.end(big);
    };
    expect(
      await thrown(createHttpPrivacyDetector(config()).detect({ text: 'a' }, ctx()))
    ).toBeInstanceOf(MalformedSpansError);
    // Chunked, no length: counted as it arrives.
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(big.slice(0, 600_000));
      res.end(big.slice(600_000));
    };
    expect(
      await thrown(createHttpPrivacyDetector(config()).detect({ text: 'a' }, ctx()))
    ).toBeInstanceOf(MalformedSpansError);
    // Just under the cap is read.
    const fits = `{"spans":[],"pad":"${'x'.repeat(HTTP_DETECTOR_MAX_RESPONSE_BYTES - 100)}"}`;
    handler = (_req, res) => res.end(fits);
    await expect(createHttpPrivacyDetector(config()).detect({ text: 'a' }, ctx())).resolves.toEqual(
      []
    );
  });

  it('drops a span of a type the config did not declare, and keeps the rest', async () => {
    answering({
      spans: [
        { type: 'LOCATION', start: 0, end: 4, confidence: 0.9 },
        { type: 'PER', start: 9, end: 14, confidence: 0.8 },
      ],
    });
    const detector = createHttpPrivacyDetector(config({ typeMap: { PER: 'PERSON' } }));

    const spans = await detector.detect({ text: 'York and Priya' }, ctx());

    expect(spans).toEqual([{ type: 'PERSON', start: 9, end: 14, confidence: 0.8 }]);
  });

  it('drops an undeclared span even when its offsets run past the text', async () => {
    answering({
      spans: [
        { type: 'PERSON', start: 0, end: 5, confidence: 0.8 },
        { type: 'URL', start: 999, end: 1003, confidence: 0.9 },
      ],
    });
    const detector = createHttpPrivacyDetector(config({ offsets: 'code_points' }));

    const spans = await detector.detect({ text: 'Priya here' }, ctx());

    expect(spans).toEqual([{ type: 'PERSON', start: 0, end: 5, confidence: 0.8 }]);
  });

  it('fails, not malformed, when the connection drops mid-answer', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"spans":[');
      setTimeout(() => res.destroy(), 20);
    };
    const err = await thrown(createHttpPrivacyDetector(config()).detect({ text: 'a' }, ctx()));
    expect(err).toBeInstanceOf(HttpDetectorError);
    expect((err as Error).message).toContain('cut off');
  });

  it('fails on a non-2xx answer', async () => {
    answering({ error: 'nope' }, 500);
    const err = await thrown(createHttpPrivacyDetector(config()).detect({ text: 'a' }, ctx()));
    expect(err).toBeInstanceOf(HttpDetectorError);
    expect((err as Error).message).toContain('HTTP 500');
  });
});

// ---------------------------------------------------------------------------
// Done-when 7: destinations, redirects, and what is never revealed
// ---------------------------------------------------------------------------

describe('where it may send', () => {
  it.each([
    ['plain http', 'http://pii.example.com/detect'],
    ['a private address', 'https://10.0.0.5/detect'],
    ['loopback', 'https://127.0.0.1/detect'],
    ['cloud metadata', 'https://169.254.169.254/detect'],
  ])('refuses an external service at %s', (_label, url) => {
    expect(() =>
      createHttpPrivacyDetector(config({ egress: 'external', jurisdiction: 'EU', url }))
    ).toThrow(/external service/);
  });

  it('accepts an external service at a public https address', () => {
    const d = createHttpPrivacyDetector(
      config({ egress: 'external', jurisdiction: 'eu', url: 'https://pii.example.com/detect' })
    );
    expect(d.egress).toBe('external');
    expect(d.jurisdiction).toBe('EU');
  });

  it('lets a self-hosted service sit on loopback or the private network, never on link-local', () => {
    expect(() => createHttpPrivacyDetector(config({ url: 'http://10.0.0.5/x' }))).not.toThrow();
    expect(() =>
      createHttpPrivacyDetector(config({ url: 'http://localhost:3000/x' }))
    ).not.toThrow();
    expect(() => createHttpPrivacyDetector(config({ url: 'http://169.254.170.2/x' }))).toThrow();
  });

  it('refuses an address that is not a URL', () => {
    expect(() => createHttpPrivacyDetector(config({ url: 'not a url' }))).toThrow(
      /not a valid URL/
    );
  });

  it('refuses an address carrying credentials, and a health address that is refused', () => {
    expect(() =>
      createHttpPrivacyDetector(config({ url: `http://user:pass@127.0.0.1:1/x` }))
    ).toThrow(/credentials/);
    expect(() =>
      createHttpPrivacyDetector(
        config({
          egress: 'external',
          jurisdiction: 'EU',
          url: 'https://pii.example.com/detect',
          healthUrl: 'https://10.0.0.1/health',
        })
      )
    ).toThrow(/healthUrl/);
  });

  it('refuses a redirect and never asks where it pointed', async () => {
    handler = (req, res) => {
      if (req.url === '/detect') {
        res.writeHead(302, { location: `${base}/elsewhere` });
        res.end();
        return;
      }
      res.end('{"spans":[]}');
    };
    const err = await thrown(createHttpPrivacyDetector(config()).detect({ text: 'a' }, ctx()));
    expect(err).toBeInstanceOf(HttpDetectorError);
    expect(requests.map((r) => r.url)).toEqual(['/detect']);
  });
});

describe('a bad config throws at the factory', () => {
  it.each<[string, Partial<HttpPrivacyDetectorConfig> | Record<string, unknown>]>([
    ['in_process egress', { egress: 'in_process' }],
    ['external with no jurisdiction', { egress: 'external', url: 'https://pii.example.com/x' }],
    ['an invalid jurisdiction', { jurisdiction: 'not a code!' }],
    ['no offset unit', { offsets: undefined }],
    ['no entity types', { entityTypes: [] }],
    ['a typeMap naming an undeclared type', { typeMap: { PER: 'EMAIL' } }],
    ['a key variable that is not a name', { key: { env: 'MY-KEY', header: 'x-key' } }],
    ['a key header that is not a header name', { key: { env: 'K', header: 'bad header' } }],
    ['an unknown field', { retries: 3 }],
  ])('%s', (_label, extra) => {
    const bad = { ...config(), ...extra };
    expect(() => createHttpPrivacyDetector(bad)).toThrow(/privacy detector/);
  });

  it('registers through the registry, which normalises the jurisdiction too', () => {
    seam.init.mockImplementation(() =>
      registerPrivacyDetector(
        createHttpPrivacyDetector(
          config({ egress: 'external', jurisdiction: 'uk', url: 'https://pii.example.com/x' })
        )
      )
    );
    return runPrivacyDetectors('nothing', { scopeId: 's', knownValues: [] }).then(() => {
      expect(seam.init).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the key and the request text are never revealed', () => {
  const TEXT = 'Confidential: Priya Shah owes 4000';

  async function failures(detector: PrivacyDetector): Promise<string> {
    __resetPrivacyAdaptersForTests();
    seam.init.mockImplementation(() => registerPrivacyDetector(detector, { required: true }));
    const result = await runPrivacyDetectors(TEXT, { scopeId: 's', knownValues: [] });
    expect(result.failures).toHaveLength(1);
    let message = '';
    await detector.detect({ text: TEXT }, ctx()).catch((e: unknown) => {
      message = e instanceof Error ? `${e.name} ${e.message} ${String(e.stack)}` : String(e);
    });
    return message;
  }

  it('on a failed answer, a malformed one, a redirect, a missing key and an unreachable service', async () => {
    vi.stubEnv(KEY_ENV, KEY_VALUE);
    const keyed = { key: { env: KEY_ENV, header: 'x-api-key' } };
    const messages: string[] = [];

    // The service echoes what it got, so a leak of its answer would carry both.
    handler = (req, res) => {
      res.writeHead(500);
      res.end(`${req.body} ${JSON.stringify(req.headers)}`);
    };
    messages.push(await failures(createHttpPrivacyDetector(config(keyed))));

    handler = (req, res) => res.end(`not json ${req.body} ${JSON.stringify(req.headers)}`);
    messages.push(await failures(createHttpPrivacyDetector(config(keyed))));

    handler = (_req, res) => {
      res.writeHead(302, { location: `${base}/x?${KEY_VALUE}` });
      res.end();
    };
    messages.push(await failures(createHttpPrivacyDetector(config(keyed))));

    messages.push(
      await failures(
        createHttpPrivacyDetector(config({ key: { env: 'T1247_UNSET_VAR', header: 'x-api-key' } }))
      )
    );
    messages.push(
      await failures(createHttpPrivacyDetector(config({ ...keyed, url: 'http://127.0.0.1:1/x' })))
    );

    // Each produced an error, and the missing key names its variable.
    expect(messages.every((m) => m.length > 0)).toBe(true);
    expect(messages[3]).toContain('T1247_UNSET_VAR');
    const everything = `${messages.join('\n')}\n${allLogged()}`;
    expect(everything).not.toContain(KEY_VALUE);
    expect(everything).not.toContain('Priya');
    expect(everything).not.toContain('owes 4000');
  });
});

describe('health', () => {
  it('is absent with no health address', () => {
    expect(createHttpPrivacyDetector(config()).health).toBeUndefined();
  });

  it('GETs the health address and reports ok on a 2xx', async () => {
    handler = (_req, res) => res.end('ok');
    const detector = createHttpPrivacyDetector(config({ healthUrl: `${base}/health` }));
    await expect(detector.health?.()).resolves.toEqual({ ok: true });
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/health', body: '' });
  });

  it('reports not ok with a detail that holds no request text or key', async () => {
    vi.stubEnv(KEY_ENV, KEY_VALUE);
    handler = (_req, res) => {
      res.writeHead(503);
      res.end(KEY_VALUE);
    };
    const detector = createHttpPrivacyDetector(
      config({ healthUrl: `${base}/health`, key: { env: KEY_ENV, header: 'x-api-key' } })
    );
    const health = await detector.health?.();
    expect(health).toEqual({ ok: false, detail: 'The service answered HTTP 503' });

    const unreachable = createHttpPrivacyDetector(config({ healthUrl: 'http://127.0.0.1:1/h' }));
    const down = await unreachable.health?.();
    expect(down?.ok).toBe(false);
    expect(down?.detail).not.toContain(KEY_VALUE);
  });
});
