// @vitest-environment node

/**
 * Unit tests: whose fault a failed embed call of the switch is (t-1285)
 *
 * `fetch` is stubbed to fail or answer as undici does, and the OpenAI-compatible
 * and Voyage providers make the call. So what reaches `providerFault` is what
 * the SDK, `withRetry` and `toProviderError` leave of the failure, not a copy of
 * its shape.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { APIConnectionTimeoutError } from 'openai';

import {
  mayBeTheDocument,
  providerFault,
} from '@/lib/orchestration/knowledge/embedding-switch/provider-fault';
import { OpenAiCompatibleProvider } from '@/lib/orchestration/llm/openai-compatible';
import { ProviderError, toProviderError } from '@/lib/orchestration/llm/provider';
import { ProviderCallRefusedError } from '@/lib/orchestration/llm/provider-eligibility';
import { SpendCapExceededError } from '@/lib/orchestration/llm/spend-caps';
import { VoyageProvider } from '@/lib/orchestration/llm/voyage';

afterEach(() => vi.unstubAllGlobals());

/** What undici rejects with when a connection fails: the reason is on `cause`. */
function networkFailure(code: string): TypeError {
  return new TypeError('fetch failed', {
    cause: Object.assign(new Error(`no: ${code}`), { code }),
  });
}

const PROVIDERS: Array<[string, () => OpenAiCompatibleProvider | VoyageProvider]> = [
  [
    'OpenAI-compatible',
    () =>
      new OpenAiCompatibleProvider({
        name: 'openai',
        baseUrl: 'https://embed.test/v1',
        apiKey: 'k',
        isLocal: false,
        maxRetries: 0,
      }),
  ],
  [
    'Voyage',
    () =>
      new VoyageProvider({
        name: 'voyage',
        type: 'voyage',
        isLocal: false,
        baseUrl: 'https://embed.test/v1',
        apiKey: 'k',
        maxRetries: 0,
      }),
  ],
];

describe.each(PROVIDERS)('a call through the %s provider', (_name, build) => {
  async function failWith(fetchImpl: () => Promise<Response>): Promise<unknown> {
    const fetchMock = vi.fn(fetchImpl);
    vi.stubGlobal('fetch', fetchMock);
    const err: unknown = await build()
      .embedMany(['text'], { model: 'm' })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    return err;
  }

  it('reads a refused connection as unreachable, though it is not marked retriable', async () => {
    const err = await failWith(() => Promise.reject(networkFailure('ECONNREFUSED')));
    // The premise of the bug, which stays so: no status, not retriable.
    expect(err).toMatchObject({ code: 'provider_error', retriable: false });
    expect((err as ProviderError).status).toBeUndefined();
    expect(providerFault(err)).toBe('unreachable');
  });

  it.each([
    'ECONNRESET',
    'ENOTFOUND',
    'EAI_AGAIN',
    'EHOSTUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET',
  ])('reads %s as unreachable', async (code) => {
    expect(providerFault(await failWith(() => Promise.reject(networkFailure(code))))).toBe(
      'unreachable'
    );
  });

  it('reads a host refused at each of its addresses as unreachable', async () => {
    const each = Object.assign(new AggregateError([new Error('v4'), new Error('v6')]), {
      code: 'ECONNREFUSED',
    });
    const err = await failWith(() =>
      Promise.reject(new TypeError('fetch failed', { cause: each }))
    );
    expect(providerFault(err)).toBe('unreachable');
  });

  it('reads an answer that makes no sense as the document’s', async () => {
    const err = await failWith(() => Promise.resolve(Response.json({ data: 'nonsense' })));
    expect(err).toMatchObject({ code: 'invalid_response' });
    expect(providerFault(err)).toBeNull();
  });

  it('reads a wait for an answer that ran out as unreachable, or perhaps the document’s', async () => {
    const err = await failWith(() => Promise.reject(networkFailure('UND_ERR_HEADERS_TIMEOUT')));
    expect(providerFault(err)).toBe('unreachable');
    expect(mayBeTheDocument(err)).toBe(true);
  });

  it.each([
    ['ECONNREFUSED', false],
    ['ENOTFOUND', false],
    // Not a slow connect: the OpenAI client reports that as its own timeout, so
    // the host is asked either way.
    ['ECONNRESET', true],
    ['UND_ERR_SOCKET', true],
  ])('%s could be one document’s doing: %s', async (code, expected) => {
    const err = await failWith(() => Promise.reject(networkFailure(code)));
    expect(mayBeTheDocument(err)).toBe(expected);
  });

  it.each([
    [500, true],
    [503, false],
    [429, false],
    [401, false],
  ])('a %i could be one document’s doing: %s', async (status, expected) => {
    const err = await failWith(() => Promise.resolve(Response.json({}, { status })));
    expect(mayBeTheDocument(err)).toBe(expected);
  });

  it.each([
    [429, 'busy'],
    [503, 'busy'],
    [401, 'needs_person'],
    [403, 'needs_person'],
    [400, null],
  ] as const)('reads a %i as %s', async (status, expected) => {
    const err = await failWith(() => Promise.resolve(Response.json({}, { status })));
    expect(providerFault(err)).toBe(expected);
  });
});

describe('a client’s own timeout is unreachable, or perhaps the document’s', () => {
  it.each([
    ['the OpenAI client’s', toProviderError(new APIConnectionTimeoutError(), 'x')],
    ['Voyage’s', new ProviderError('timed out', { code: 'timeout', retriable: true })],
  ])('%s', (_label, err) => {
    expect(providerFault(err)).toBe('unreachable');
    expect(mayBeTheDocument(err)).toBe(true);
  });
});

describe('an OpenAI account with no credit left', () => {
  it('needs a person, though it answers 429 and is marked retriable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { error: { message: 'You exceeded your quota', code: 'insufficient_quota' } },
          { status: 429 }
        )
      )
    );
    const err: unknown = await PROVIDERS[0][1]()
      .embedMany(['text'], { model: 'm' })
      .then(
        () => undefined,
        (e: unknown) => e
      );
    expect(err).toMatchObject({ status: 429, retriable: true });
    expect(providerFault(err)).toBe('needs_person');
  });
});

describe('the rest', () => {
  it.each([
    ['a spend cap', new SpendCapExceededError('global', 'openai'), 'needs_person'],
    [
      'a provider switched off',
      new ProviderError('gone', { code: 'embedding_provider_inactive', retriable: false }),
      'needs_person',
    ],
    [
      'a call made outside any org',
      new ProviderCallRefusedError('openai', 'no_org_scope'),
      'needs_person',
    ],
    ['the org’s own provider policy', new ProviderCallRefusedError('openai', 'policy'), null],
    ['a plain error', new Error('wrong width'), null],
    // Our own database refusing a connection is not the provider's.
    [
      'a refused connection that is not a provider’s',
      Object.assign(new Error('db'), { code: 'ECONNREFUSED' }),
      null,
    ],
    ['something thrown that is no error', 'no', null],
  ] as const)('%s', (_label, err, expected) => {
    expect(providerFault(err)).toBe(expected);
  });

  it('stops at a cause chain that loops', () => {
    const err = new ProviderError('loop', { code: 'provider_error', retriable: false });
    Object.assign(err, { cause: err });
    expect(providerFault(err)).toBeNull();
  });
});
