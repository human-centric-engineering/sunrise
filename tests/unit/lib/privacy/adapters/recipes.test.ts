/**
 * Tests: the copy-in recipes under `.context/privacy/recipes/` (§128 t-1249).
 *
 * The recipes are documentation an app copies into `lib/app/privacy/`; core
 * never imports them. They are tested here so what an app copies works:
 * each recipe's mapping against a fixture in its vendor's response shape,
 * written from the vendor's published shape (no live service is reachable
 * from here, and none was called), and each adapter through the conformance
 * kit, against a stub speaking that shape. Each kit test below is the one
 * the recipe tells an app to copy.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetch as undiciFetch } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  COMPREHEND_TYPE_MAP,
  createComprehendDetector,
  mapComprehendEntities,
  textPieces,
  type ComprehendPiiInput,
  type ComprehendPiiOutput,
} from '@/.context/privacy/recipes/aws-comprehend';
import {
  AZURE_PII_MAX_DOCUMENT,
  AZURE_PII_TYPE_MAP,
  createAzurePiiDetector,
  mapAzurePiiResults,
} from '@/.context/privacy/recipes/azure-pii';
import {
  createPresidioDetector,
  mapPresidioResults,
  PRESIDIO_TYPE_MAP,
} from '@/.context/privacy/recipes/presidio';
import {
  assertPrivacyDetectorConforms,
  checkPrivacyDetector,
  CONFORMANCE_CHECKS,
} from '@/lib/privacy/adapters/conformance';
import { CORE_ENTITY_TYPES } from '@/lib/privacy/adapters/types';

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

/** Every email in `text`, as [start, end] in code points and in UTF-16. */
function findEmails(text: string) {
  return [...text.matchAll(EMAIL)].map((m) => {
    const cp = Array.from(text.slice(0, m.index)).length;
    return {
      utf16: [m.index, m.index + m[0].length] as const,
      codePoints: [cp, cp + Array.from(m[0]).length] as const,
    };
  });
}

/** Rejects when `signal` aborts; never resolves otherwise. */
function never(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener(
      'abort',
      () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
      { once: true }
    );
  });
}

const allPassed = CONFORMANCE_CHECKS.map((name) => [name, 'passed']);

describe('every recipe maps only to Sunrise entity types', () => {
  it.each([
    ['presidio', PRESIDIO_TYPE_MAP],
    ['comprehend', COMPREHEND_TYPE_MAP],
    ['azure', AZURE_PII_TYPE_MAP],
  ])('%s', (_name, map) => {
    const core = new Set<string>(CORE_ENTITY_TYPES);
    expect(Object.values(map).filter((t) => !core.has(t))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Presidio
// ---------------------------------------------------------------------------

describe('Presidio recipe', () => {
  // Recorded shape: POST /analyze answers a bare list. Python offsets count
  // code points: "👋🏽" is two of them, four UTF-16 units.
  const text = '👋🏽 Hi, I am Sarah Thompson, email sarah@example.com';
  const fixture = [
    { entity_type: 'PERSON', start: 12, end: 26, score: 0.85, analysis_explanation: null },
    { entity_type: 'EMAIL_ADDRESS', start: 34, end: 51, score: 1.0 },
    { entity_type: 'URL', start: 40, end: 51, score: 0.5 },
    { entity_type: 'NRP', start: 3, end: 5, score: 0.9 },
    { entity_type: 'LOCATION', start: 0, end: 2, score: 0.2 },
  ];

  it('maps the recorded answer: renamed, code points converted, unmapped and low scores dropped', () => {
    const spans = mapPresidioResults(fixture, text);
    expect(spans.map((s) => [s.type, text.slice(s.start, s.end), s.confidence])).toEqual([
      ['PERSON', 'Sarah Thompson', 0.85],
      ['EMAIL', 'sarah@example.com', 1],
    ]);
  });

  it('refuses an answer that is not its shape, or outside the text', () => {
    expect(() => mapPresidioResults({ spans: [] }, text)).toThrow(/not a list/);
    // A bare phone match scores about 0.4: kept by the default floor.
    expect(
      mapPresidioResults([{ entity_type: 'PHONE_NUMBER', start: 3, end: 5, score: 0.4 }], text)
    ).toHaveLength(1);
    expect(() => mapPresidioResults([{ type: 'PERSON', start: 0, end: 1 }], text)).toThrow(
      /entity_type/
    );
    expect(() =>
      mapPresidioResults([{ entity_type: 'PERSON', start: 0, end: 99, score: 1 }], text)
    ).toThrow(/outside the text/);
    expect(() => mapPresidioResults([null], text)).toThrow(/not an object/);
  });

  describe('against a stub analyzer', () => {
    let server: Server;
    let base = '';
    const hung: ServerResponse[] = [];
    const bodies: unknown[] = [];

    beforeAll(async () => {
      server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          if (req.url?.startsWith('/stalled/')) {
            hung.push(res);
            return;
          }
          if (req.url === '/health') {
            res.end('Presidio Analyzer service is up');
            return;
          }
          if (req.url === '/broken/analyze') {
            res.writeHead(500);
            res.end();
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { text: string };
          bodies.push(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify(
              findEmails(body.text).map(({ codePoints: [start, end] }) => ({
                entity_type: 'EMAIL_ADDRESS',
                start,
                end,
                score: 1,
              }))
            )
          );
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterAll(async () => {
      for (const res of hung) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const presidio = (path = '') =>
      createPresidioDetector({
        baseUrl: `${base}${path}`,
        fetch: (input, init) =>
          undiciFetch(input as string, init as never) as unknown as Promise<Response>,
      });

    it('passes the conformance kit (the test to copy)', async () => {
      const report = await checkPrivacyDetector(presidio(), {
        timeoutMs: 300,
        stalled: presidio('/stalled'),
        corpus: false,
      });
      expect(report.checks.map((c) => [c.name, c.status])).toEqual(allPassed);
      assertPrivacyDetectorConforms(report);
      expect(bodies[0]).toEqual({ text: expect.any(String), language: 'en' });
    });

    it('reports an abandoned call as aborted, not as an unreachable analyzer', async () => {
      const controller = new AbortController();
      const call = presidio('/stalled').detect(
        { text: 'x' },
        { signal: controller.signal, scopeId: 's', knownValues: [], priorSpans: [] }
      );
      setTimeout(() => controller.abort(new Error('timed out')), 20);
      await expect(call).rejects.toThrow(/^timed out$/);
    });

    it('reports health, and fails a call the analyzer refuses', async () => {
      await expect(presidio().health?.()).resolves.toEqual({ ok: true });
      await expect(
        presidio('/broken').detect(
          { text: 'x' },
          { signal: new AbortController().signal, scopeId: 's', knownValues: [], priorSpans: [] }
        )
      ).rejects.toThrow(/HTTP 500/);
    });
  });

  it('refuses an address that is not http(s) or carries credentials', () => {
    expect(() => createPresidioDetector({ baseUrl: 'ftp://presidio' })).toThrow(/http or https/);
    expect(() => createPresidioDetector({ baseUrl: 'http://u:p@presidio' })).toThrow(/credentials/);
  });

  it('is self_hosted by default, and external (so approval-gated) when the app says another company runs it', () => {
    expect(createPresidioDetector({ baseUrl: 'http://presidio:3000' })).toMatchObject({
      egress: 'self_hosted',
    });
    expect(
      createPresidioDetector({
        baseUrl: 'https://presidio.vendor.example',
        egress: 'external',
        jurisdiction: 'UK',
      })
    ).toMatchObject({ egress: 'external', jurisdiction: 'UK' });
    expect(() =>
      createPresidioDetector({ baseUrl: 'https://presidio.vendor.example', egress: 'external' })
    ).toThrow(/jurisdiction/);
    expect(() =>
      createPresidioDetector({
        baseUrl: 'http://presidio.vendor.example',
        egress: 'external',
        jurisdiction: 'UK',
      })
    ).toThrow(/https/);
  });
});

// ---------------------------------------------------------------------------
// AWS Comprehend
// ---------------------------------------------------------------------------

describe('AWS Comprehend recipe', () => {
  // Recorded shape: DetectPiiEntitiesCommandOutput. Plain ASCII, so the
  // offset unit makes no difference here; the kit tests below exercise it.
  const text = 'Hello Zhang Wei, I am John. Email zhang@example.com, NI QQ123456C.';
  const fixture: ComprehendPiiOutput = {
    Entities: [
      { Score: 0.9997, Type: 'NAME', BeginOffset: 6, EndOffset: 15 },
      { Score: 0.9995, Type: 'NAME', BeginOffset: 22, EndOffset: 26 },
      { Score: 0.9999, Type: 'EMAIL', BeginOffset: 34, EndOffset: 51 },
      { Score: 0.98, Type: 'UK_NATIONAL_INSURANCE_NUMBER', BeginOffset: 56, EndOffset: 65 },
      { Score: 0.99, Type: 'AGE', BeginOffset: 0, EndOffset: 5 },
      { Score: 0.3, Type: 'NAME', BeginOffset: 28, EndOffset: 33 },
    ],
  };

  it('maps the recorded answer: renamed, unmapped and low scores dropped', () => {
    const spans = mapComprehendEntities(fixture, text, 'code_points');
    expect(spans.map((s) => [s.type, text.slice(s.start, s.end)])).toEqual([
      ['PERSON', 'Zhang Wei'],
      ['PERSON', 'John'],
      ['EMAIL', 'zhang@example.com'],
      ['UK_NINO', 'QQ123456C'],
    ]);
    expect(mapComprehendEntities({}, text, 'utf16')).toEqual([]);
  });

  it('converts code-point offsets after an emoji, and keeps UTF-16 ones', () => {
    const emoji = '😀 Email zhang@example.com';
    const [{ codePoints, utf16 }] = findEmails(emoji);
    const asCp = mapComprehendEntities(
      {
        Entities: [
          { Type: 'EMAIL', BeginOffset: codePoints[0], EndOffset: codePoints[1], Score: 1 },
        ],
      },
      emoji,
      'code_points'
    );
    const asUtf16 = mapComprehendEntities(
      { Entities: [{ Type: 'EMAIL', BeginOffset: utf16[0], EndOffset: utf16[1], Score: 1 }] },
      emoji,
      'utf16'
    );
    expect(emoji.slice(asCp[0].start, asCp[0].end)).toBe('zhang@example.com');
    expect(asUtf16).toEqual(asCp);
  });

  it('refuses an entity missing a field or outside the text', () => {
    expect(() => mapComprehendEntities({ Entities: [{ Type: 'NAME' }] }, text, 'utf16')).toThrow(
      /BeginOffset/
    );
    expect(() =>
      mapComprehendEntities(
        { Entities: [{ Type: 'NAME', BeginOffset: 0, EndOffset: 999, Score: 1 }] },
        text,
        'utf16'
      )
    ).toThrow(/outside the text/);
  });

  /** A fake `client.send`: answers in code points, as the stub of a service that counts them. */
  const sent: ComprehendPiiInput[] = [];
  const send = async (input: ComprehendPiiInput, { abortSignal }: { abortSignal: AbortSignal }) => {
    sent.push(input);
    await new Promise((resolve) => setTimeout(resolve, 1));
    abortSignal.throwIfAborted();
    return {
      Entities: findEmails(input.Text).map(({ codePoints: [b, e] }) => ({
        Type: 'EMAIL',
        BeginOffset: b,
        EndOffset: e,
        Score: 0.99,
      })),
    };
  };
  const comprehend = (
    offsets: 'utf16' | 'code_points',
    s: Parameters<typeof createComprehendDetector>[0]['send'] = send
  ) => createComprehendDetector({ jurisdiction: 'UK', offsets, send: s });

  it('passes the conformance kit (the test to copy)', async () => {
    const report = await checkPrivacyDetector(comprehend('code_points'), {
      timeoutMs: 300,
      stalled: comprehend('code_points', (_input, { abortSignal }) => never(abortSignal)),
      corpus: false,
    });
    expect(report.checks.map((c) => [c.name, c.status])).toEqual(allPassed);
    expect(sent[0]).toEqual({ Text: expect.any(String), LanguageCode: 'en' });
  });

  it('the kit catches the wrong offset unit, which is how an app settles it live', async () => {
    const report = await checkPrivacyDetector(comprehend('utf16'), {
      timeoutMs: 300,
      corpus: false,
    });
    expect(report.checks.find((c) => c.name === 'offsets')?.status).toBe('failed');
  });

  it('sends long text in overlapping pieces and maps each back to the whole', async () => {
    sent.length = 0;
    const filler = 'lorem ipsum 🙂 dolor '.repeat(1500);
    const long = `${filler}write to far@example.com ${filler}`;
    const spans = await comprehend('code_points').detect(
      { text: long },
      { signal: new AbortController().signal, scopeId: 's', knownValues: [], priorSpans: [] }
    );
    expect(sent.length).toBeGreaterThan(1);
    expect(spans.length).toBeGreaterThan(0);
    for (const s of spans) expect(long.slice(s.start, s.end)).toBe('far@example.com');
  });

  it('a failed SDK call fails without its message', async () => {
    const failing = comprehend('utf16', () =>
      Promise.reject(new Error('AccessDenied for text "secret value"'))
    );
    const err = await failing
      .detect(
        { text: 'x' },
        { signal: new AbortController().signal, scopeId: 's', knownValues: [], priorSpans: [] }
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/secret value/);
  });

  it('requires the offset unit', () => {
    expect(() =>
      createComprehendDetector({
        jurisdiction: 'UK',
        offsets: 'bytes' as never,
        send,
      })
    ).toThrow(/offsets/);
  });
});

// ---------------------------------------------------------------------------
// Azure AI Language
// ---------------------------------------------------------------------------

describe('Azure PII recipe', () => {
  // Recorded shape: POST /language/:analyze-text, kind PiiEntityRecognition,
  // stringIndexType Utf16CodeUnit, so offsets are JavaScript's.
  const text = '🎉 Call Parker Doe at 555-555-5555 or parker@contoso.com';
  const fixture = {
    kind: 'PiiEntityRecognitionResults',
    results: {
      documents: [
        {
          id: '1',
          redactedText: '🎉 Call ********** at ************ or ******************',
          entities: [
            {
              text: 'Parker Doe',
              category: 'Person',
              offset: 8,
              length: 10,
              confidenceScore: 0.98,
            },
            {
              text: '555-555-5555',
              category: 'PhoneNumber',
              offset: 22,
              length: 12,
              confidenceScore: 0.8,
            },
            {
              text: 'parker@contoso.com',
              category: 'Email',
              offset: 38,
              length: 18,
              confidenceScore: 0.8,
            },
            { text: 'Call', category: 'PersonType', offset: 3, length: 4, confidenceScore: 0.9 },
          ],
          warnings: [],
        },
      ],
      errors: [],
      modelVersion: '2023-09-01',
    },
  };

  it('maps the recorded answer: renamed, unmapped categories dropped, offsets already UTF-16', () => {
    const spans = mapAzurePiiResults(fixture, new Map([['1', text]])).get('1') ?? [];
    expect(spans.map((s) => [s.type, text.slice(s.start, s.end)])).toEqual([
      ['PERSON', 'Parker Doe'],
      ['PHONE', '555-555-5555'],
      ['EMAIL', 'parker@contoso.com'],
    ]);
  });

  it('refuses a document error, a missing result, a foreign id or an entity outside the text', () => {
    const docs = new Map([['1', text]]);
    expect(() =>
      mapAzurePiiResults(
        { results: { documents: [], errors: [{ id: '1', error: { code: 'InvalidDocument' } }] } },
        docs
      )
    ).toThrow(/document error/);
    expect(() => mapAzurePiiResults({ results: { documents: [], errors: [] } }, docs)).toThrow(
      /no result/
    );
    expect(() =>
      mapAzurePiiResults({ results: { documents: [{ id: '9', entities: [] }] } }, docs)
    ).toThrow(/not sent/);
    expect(() =>
      mapAzurePiiResults(
        {
          results: {
            documents: [
              {
                id: '1',
                entities: [{ category: 'Email', offset: 50, length: 20, confidenceScore: 1 }],
              },
            ],
          },
        },
        docs
      )
    ).toThrow(/outside the text/);
    expect(() => mapAzurePiiResults({ error: {} }, docs)).toThrow(/results/);
  });

  const KEY_ENV = 'T1249_AZURE_KEY';
  const requests: { url: string; headers: Headers; body: unknown }[] = [];
  /** A fake fetch speaking Azure's shape, offsets in UTF-16 as asked. */
  const azureFetch: typeof fetch = async (input, init) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
      analysisInput: { documents: { id: string; text: string }[] };
    };
    requests.push({
      url: input instanceof URL ? input.href : typeof input === 'string' ? input : input.url,
      headers: new Headers(init?.headers),
      body,
    });
    await new Promise((resolve) => setTimeout(resolve, 1));
    init?.signal?.throwIfAborted();
    return new Response(
      JSON.stringify({
        kind: 'PiiEntityRecognitionResults',
        results: {
          documents: body.analysisInput.documents.map((d) => ({
            id: d.id,
            entities: findEmails(d.text).map(({ utf16: [s, e] }) => ({
              text: d.text.slice(s, e),
              category: 'Email',
              offset: s,
              length: e - s,
              confidenceScore: 0.8,
            })),
            warnings: [],
          })),
          errors: [],
          modelVersion: '2023-09-01',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };
  const azure = (f: typeof fetch = azureFetch) =>
    createAzurePiiDetector({
      endpoint: 'https://my-language.cognitiveservices.azure.com',
      keyEnv: KEY_ENV,
      jurisdiction: 'UK',
      fetch: f,
    });

  beforeAll(() => {
    vi.stubEnv(KEY_ENV, 'azure-test-key');
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });

  it('passes the conformance kit (the test to copy)', async () => {
    const report = await checkPrivacyDetector(azure(), {
      timeoutMs: 300,
      stalled: azure((_input, init) => never(init?.signal ?? new AbortController().signal)),
      corpus: false,
    });
    expect(report.checks.map((c) => [c.name, c.status])).toEqual(allPassed);
    const [first] = requests;
    expect(first.url).toBe(
      'https://my-language.cognitiveservices.azure.com/language/:analyze-text?api-version=2023-04-01'
    );
    expect(first.headers.get('ocp-apim-subscription-key')).toBe('azure-test-key');
    expect(first.body).toMatchObject({
      kind: 'PiiEntityRecognition',
      parameters: { stringIndexType: 'Utf16CodeUnit' },
      analysisInput: { documents: [{ id: '1', language: 'en', text: expect.any(String) }] },
    });
  });

  it('sends long text as overlapping documents, batched, and maps each back', async () => {
    requests.length = 0;
    const filler = 'lorem ipsum 🙂 dolor '.repeat(1500);
    const long = `${filler}write to far@example.com ${filler}`;
    const spans = await azure().detect(
      { text: long },
      { signal: new AbortController().signal, scopeId: 's', knownValues: [], priorSpans: [] }
    );
    expect(requests.length).toBeGreaterThan(1);
    expect(spans.length).toBeGreaterThan(0);
    for (const s of spans) expect(long.slice(s.start, s.end)).toBe('far@example.com');
  });

  it('fails when the key is not set, and never puts the key in an error', async () => {
    vi.stubEnv(KEY_ENV, '');
    await expect(
      azure().detect(
        { text: 'x' },
        { signal: new AbortController().signal, scopeId: 's', knownValues: [], priorSpans: [] }
      )
    ).rejects.toThrow(new RegExp(`${KEY_ENV} is not set`));
    vi.stubEnv(KEY_ENV, 'azure-test-key');
    const err = await azure(async () => new Response('nope', { status: 401 }))
      .detect(
        { text: 'x' },
        { signal: new AbortController().signal, scopeId: 's', knownValues: [], priorSpans: [] }
      )
      .catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/HTTP 401/);
    expect((err as Error).message).not.toMatch(/azure-test-key/);
  });

  it('refuses an endpoint that is not https or carries credentials', () => {
    const base = { keyEnv: KEY_ENV, jurisdiction: 'UK' };
    expect(() => createAzurePiiDetector({ ...base, endpoint: 'http://x.example.com' })).toThrow(
      /https/
    );
    expect(() =>
      createAzurePiiDetector({ ...base, endpoint: 'https://u:p@x.example.com' })
    ).toThrow(/credentials/);
  });
});

// ---------------------------------------------------------------------------
// Splitting long text
// ---------------------------------------------------------------------------

describe('textPieces', () => {
  it('covers the text, stays under the limit, overlaps, and never splits an astral character', () => {
    const text = 'ab😀 '.repeat(4000);
    const pieces = textPieces(text, AZURE_PII_MAX_DOCUMENT, 200);
    expect(pieces.length).toBeGreaterThan(1);
    let covered = 0;
    for (const p of pieces) {
      expect(p.text.length).toBeLessThanOrEqual(AZURE_PII_MAX_DOCUMENT);
      expect(text.slice(p.offset, p.offset + p.text.length)).toBe(p.text);
      expect(p.offset).toBeLessThanOrEqual(covered);
      // No lone surrogate at either edge.
      expect(p.text).toBe(Array.from(p.text).join(''));
      expect(/^[\udc00-\udfff]|[\ud800-\udbff]$/.test(p.text)).toBe(false);
      covered = p.offset + p.text.length;
    }
    expect(covered).toBe(text.length);
  });

  it('returns short text whole', () => {
    expect(textPieces('hi', 10, 2)).toEqual([{ offset: 0, text: 'hi' }]);
  });
});
