/**
 * Tests: the privacy stage's handling of files (§129): the guard that refuses
 * an `image` or `document` part attachment preparation did not check
 * (`media_unprepared`), `attachmentPolicyFor` (what preparation asks the stage
 * for) and `detectInAttachmentText` (what it counts a PDF's text with).
 *
 * The registry, the resolvers and Sunrise's own detectors are real. The app
 * seam is a stand-in each case fills, and the settings read is stubbed because
 * the stage reads the mode from it.
 *
 * @see lib/orchestration/llm/privacy-stage.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const seam = vi.hoisted(() => ({ init: vi.fn<() => void>() }));
const core = vi.hoisted(() => ({ fail: false }));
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
vi.mock('@/lib/privacy/adapters/core-defaults', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/privacy/adapters/core-defaults')>();
  return {
    ...real,
    corePrivacyAdapters: () => {
      if (core.fail) throw new Error('core install failed');
      return real.corePrivacyAdapters();
    },
  };
});
vi.mock('@/lib/orchestration/settings', () => ({
  getOrchestrationSettings: () => settings.read(),
}));
vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import {
  applyPrivacyStage,
  attachmentPolicyFor,
  detectInAttachmentText,
  PrivacyRefusedError,
  refusalRemedy,
} from '@/lib/orchestration/llm/privacy-stage';
import { PRIVACY_REFUSED } from '@/lib/orchestration/llm/provider';
import type { ContentPart, LlmMessage } from '@/lib/orchestration/llm/types';
import {
  markPrepared,
  noteReadText,
  noteUncheckedFile,
} from '@/lib/orchestration/privacy/media-mark';
import {
  createPrivacyScope,
  privacySummary,
  runInPrivacyScope,
} from '@/lib/orchestration/privacy/scope';
import {
  __resetPrivacyAdaptersForTests,
  registerPrivacyDetector,
  registerPrivacyPolicyResolver,
} from '@/lib/privacy/adapters/registry';
import type { DetectedSpan, PrivacyDetector, PrivacyPolicy } from '@/lib/privacy/adapters/types';

const EMAIL = 'priya.sharma@example.com';

function mode(privacyMode: unknown, extra: Record<string, unknown> = {}) {
  settings.read.mockResolvedValue({
    privacyMode,
    privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
    privacyProtectLocalProviders: false,
    ...extra,
  });
}

const imagePart = (): Extract<ContentPart, { type: 'image' }> => ({
  type: 'image',
  source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' },
});

const documentPart = (): Extract<ContentPart, { type: 'document' }> => ({
  type: 'document',
  name: 'a.pdf',
  source: { type: 'base64', mediaType: 'application/pdf', data: 'AAAA' },
});

/** A chat call whose last user message is the text and one file part. */
function chatCallWith(file: ContentPart, isLocal = false) {
  const messages: LlmMessage[] = [
    { role: 'system', content: 'You are a helpful agent.' },
    { role: 'user', content: [{ type: 'text', text: 'Here is my file.' }, file] },
  ];
  return {
    providerSlug: 'openai',
    isLocal,
    coverage: 'full' as const,
    args: [messages, { model: 'm' }],
  };
}

async function refusal(promise: Promise<unknown>): Promise<PrivacyRefusedError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  if (!(err instanceof PrivacyRefusedError))
    throw new Error(`expected a refusal, got ${String(err)}`);
  return err;
}

function spyDetector(): { detector: PrivacyDetector; detect: ReturnType<typeof vi.fn> } {
  const detect = vi.fn(async () => [] as DetectedSpan[]);
  return {
    detect,
    detector: { id: 'app.spy', egress: 'in_process', entityTypes: ['EMAIL'], detect },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetPrivacyAdaptersForTests();
  seam.init.mockImplementation(() => undefined);
  core.fail = false;
  mode('off');
});

describe('the guard for files (media_unprepared)', () => {
  describe.each(['pseudonymise', 'redact', 'block'])('under %s', (privacyMode) => {
    beforeEach(() => mode(privacyMode));

    it.each([
      ['image', imagePart],
      ['document', documentPart],
    ])('refuses an unmarked %s part with the privacy_refused code', async (_kind, makePart) => {
      const err = await refusal(applyPrivacyStage(chatCallWith(makePart())));

      expect(err.reason).toBe('media_unprepared');
      expect(err.code).toBe(PRIVACY_REFUSED);
      expect(err.code).toBe('privacy_refused');
    });

    it('refuses a part marked as_uploaded: a failover must not carry it to a protecting policy', async () => {
      const err = await refusal(
        applyPrivacyStage(chatCallWith(markPrepared(imagePart(), 'as_uploaded')))
      );
      expect(err.reason).toBe('media_unprepared');
    });

    it('lets a part marked checked through', async () => {
      const call = chatCallWith(markPrepared(imagePart(), 'checked'));
      await expect(applyPrivacyStage(call)).resolves.toMatchObject({ args: expect.any(Array) });
    });

    // t-1259: the agent's switch sends a file nobody could read marked
    // unchecked; `block` promises nothing personal is sent, so it refuses one.
    it(`${privacyMode === 'block' ? 'refuses' : 'lets through'} a part marked unchecked`, async () => {
      const call = chatCallWith(markPrepared(imagePart(), 'unchecked'));
      if (privacyMode === 'block') {
        expect((await refusal(applyPrivacyStage(call))).reason).toBe('media_unprepared');
      } else {
        await expect(applyPrivacyStage(call)).resolves.toMatchObject({ args: expect.any(Array) });
      }
    });

    it('refuses before any detector runs', async () => {
      const { detector, detect } = spyDetector();
      seam.init.mockImplementation(() => registerPrivacyDetector(detector));

      await refusal(applyPrivacyStage(chatCallWith(imagePart())));

      expect(detect).not.toHaveBeenCalled();
    });

    it('does run the detectors for the same call once the part is marked (the spy is live)', async () => {
      const { detector, detect } = spyDetector();
      seam.init.mockImplementation(() => registerPrivacyDetector(detector));

      await applyPrivacyStage(chatCallWith(markPrepared(imagePart(), 'checked')));

      expect(detect).toHaveBeenCalled();
    });

    it('lets text-only messages through', async () => {
      const call = {
        providerSlug: 'openai',
        isLocal: false,
        coverage: 'full' as const,
        args: [[{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], { model: 'm' }],
      };
      await expect(applyPrivacyStage(call)).resolves.toBeDefined();
    });
  });

  it.each(['off', 'detect'])('does not refuse an unmarked image under %s', async (privacyMode) => {
    mode(privacyMode);
    const call = chatCallWith(imagePart());

    const result = await applyPrivacyStage(call);

    // Sent as it was.
    expect(result.args).toBe(call.args);
  });

  it('does not refuse an unmarked image to a local provider the layer skips', async () => {
    mode('pseudonymise', { privacyProtectLocalProviders: false });
    await expect(applyPrivacyStage(chatCallWith(imagePart(), true))).resolves.toBeDefined();
  });

  it('refuses an unmarked image to a local provider when the settings protect local providers', async () => {
    mode('pseudonymise', { privacyProtectLocalProviders: true });
    const err = await refusal(applyPrivacyStage(chatCallWith(imagePart(), true)));
    expect(err.reason).toBe('media_unprepared');
  });

  it('refuses when a resolver raises the mode of a call the settings would have sent', async () => {
    mode('off');
    seam.init.mockImplementation(() =>
      registerPrivacyPolicyResolver({ id: 'app.raise', resolve: () => ({ mode: 'redact' }) })
    );
    const err = await refusal(applyPrivacyStage(chatCallWith(imagePart())));
    expect(err.reason).toBe('media_unprepared');
  });

  it('looks only at a chat call: an embedding call carries no files', async () => {
    mode('pseudonymise', { privacyEmbeddingsPolicy: 'allow' });
    const result = await applyPrivacyStage({
      providerSlug: 'openai',
      isLocal: false,
      coverage: 'count',
      args: ['some text to embed'],
    });
    expect(result.args).toEqual(['some text to embed']);
  });
});

describe('files sent unchecked on the turn record (t-1259)', () => {
  const file = { id: 'f1', name: 'scan.pdf', mediaType: 'application/pdf' };

  it('names the file once a call carrying it is let through, and once however often it is resent', async () => {
    mode('pseudonymise');
    const scope = createPrivacyScope({ scopeId: 'turn' });
    const part = noteUncheckedFile(markPrepared(documentPart(), 'unchecked'), file);
    await runInPrivacyScope(scope, async () => {
      await applyPrivacyStage(chatCallWith(part));
      await applyPrivacyStage(chatCallWith({ ...part }));
    });

    expect(privacySummary(scope)?.uncheckedAttachments).toEqual([
      { name: 'scan.pdf', mediaType: 'application/pdf' },
    ]);
  });

  it('names nothing when the call is refused', async () => {
    mode('block');
    const scope = createPrivacyScope({ scopeId: 'turn' });
    const part = noteUncheckedFile(markPrepared(documentPart(), 'unchecked'), file);
    await runInPrivacyScope(scope, () => refusal(applyPrivacyStage(chatCallWith(part))));

    expect(privacySummary(scope)?.uncheckedAttachments).toBeUndefined();
  });
});

describe('refusalRemedy for media_unprepared', () => {
  it('names the file that prepares attachments and what a caller must do', () => {
    const remedy = refusalRemedy('media_unprepared');
    expect(remedy).toContain('lib/orchestration/privacy/attachments.ts');
    expect(remedy).toContain('an image or document that attachment preparation had not checked');
  });

  it('is a different text from the one for every other reason', () => {
    expect(refusalRemedy('media_unprepared')).not.toBe(refusalRemedy('stage_error'));
    expect(refusalRemedy('media_unprepared')).not.toBe(refusalRemedy('content_blocked'));
  });
});

describe('attachmentPolicyFor', () => {
  const provider = { slug: 'openai', isLocal: false };

  it.each(['detect', 'pseudonymise', 'redact', 'block'] as const)(
    'returns mode %s and not forwarded untouched for a remote provider',
    async (privacyMode) => {
      mode(privacyMode);
      const resolved = await attachmentPolicyFor(provider);
      expect(resolved?.policy.mode).toBe(privacyMode);
      expect(resolved?.forwardedUntouched).toBe(false);
    }
  );

  it('is forwarded untouched under off, for a remote provider too', async () => {
    mode('off');
    expect(await attachmentPolicyFor(provider)).toMatchObject({
      policy: { mode: 'off' },
      forwardedUntouched: true,
    });
  });

  it('is forwarded untouched for a local provider the settings do not protect', async () => {
    mode('pseudonymise', { privacyProtectLocalProviders: false });
    expect(await attachmentPolicyFor({ slug: 'ollama', isLocal: true })).toMatchObject({
      policy: { mode: 'pseudonymise', protectLocalProviders: false },
      forwardedUntouched: true,
    });
  });

  it('is not forwarded untouched for a local provider the settings protect', async () => {
    mode('pseudonymise', { privacyProtectLocalProviders: true });
    expect(await attachmentPolicyFor({ slug: 'ollama', isLocal: true })).toMatchObject({
      forwardedUntouched: false,
    });
  });

  it('carries the settings ignored types into the policy', async () => {
    mode('redact');
    const resolved = await attachmentPolicyFor(provider);
    expect(resolved?.policy.ignoredEntityTypes).toEqual(['DATE', 'LOCATION']);
  });

  it('applies a resolver that tightens the policy, as the stage does', async () => {
    mode('detect');
    seam.init.mockImplementation(() =>
      registerPrivacyPolicyResolver({ id: 'app.raise', resolve: () => ({ mode: 'block' }) })
    );
    expect((await attachmentPolicyFor(provider))?.policy.mode).toBe('block');
  });

  it('returns null when the app init failed', async () => {
    mode('pseudonymise');
    seam.init.mockImplementation(() => {
      throw new Error('app init broke');
    });
    expect(await attachmentPolicyFor(provider)).toBeNull();
  });

  it('returns null when a core adapter failed to install', async () => {
    mode('pseudonymise');
    core.fail = true;
    expect(await attachmentPolicyFor(provider)).toBeNull();
  });

  it('returns null when the stored mode is not one the layer knows', async () => {
    mode('shout');
    expect(await attachmentPolicyFor(provider)).toBeNull();
  });

  it('returns null when a policy resolver failed', async () => {
    mode('off');
    seam.init.mockImplementation(() =>
      registerPrivacyPolicyResolver({
        id: 'app.broken',
        resolve: () => {
          throw new Error('resolver broke');
        },
      })
    );
    expect(await attachmentPolicyFor(provider)).toBeNull();
  });
});

describe('detectInAttachmentText', () => {
  const policy: PrivacyPolicy = {
    mode: 'detect',
    ignoredEntityTypes: [],
    protectLocalProviders: false,
    onDetectorFailure: 'fallback',
    confidentialPersonal: 'allow',
    confidentialCommercial: 'allow',
  };

  it('finds an email in text, with offsets into the text it was given', async () => {
    const text = `Invoice for the order. Contact ${EMAIL} to query it.`;

    const found = await detectInAttachmentText(text, policy);

    const email = found.spans.find((s) => s.type === 'EMAIL');
    expect(email).toBeDefined();
    expect(text.slice(email!.start, email!.end)).toBe(EMAIL);
    expect(found.failedAdapters).toEqual([]);
    expect(found.incomplete).toBe(false);
  });

  it('returns spans sorted by start', async () => {
    const text = `First a@example.com then later b@example.org and c@example.net.`;
    const found = await detectInAttachmentText(text, policy);
    const starts = found.spans.map((s) => s.start);
    expect(starts.length).toBeGreaterThanOrEqual(3);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('finds nothing in text with nothing in it', async () => {
    const found = await detectInAttachmentText('Quarterly figures are attached.', policy);
    expect(found.spans).toEqual([]);
    expect(found.incomplete).toBe(false);
  });

  it('leaves out a type the policy ignores', async () => {
    const found = await detectInAttachmentText(`Mail ${EMAIL}`, {
      ...policy,
      ignoredEntityTypes: ['EMAIL'],
    });
    expect(found.spans.some((s) => s.type === 'EMAIL')).toBe(false);
  });

  it('is incomplete, naming the detector, when a required detector fails', async () => {
    seam.init.mockImplementation(() =>
      registerPrivacyDetector(
        {
          id: 'app.required',
          egress: 'in_process',
          entityTypes: ['PERSON'],
          detect: () => Promise.reject(new Error('detector broke')),
        },
        { required: true }
      )
    );

    const found = await detectInAttachmentText(`Mail ${EMAIL}`, policy);

    expect(found.incomplete).toBe(true);
    expect(found.failedAdapters).toEqual(['app.required']);
    // The detectors that did run still report.
    expect(found.spans.some((s) => s.type === 'EMAIL')).toBe(true);
  });

  it('is not incomplete when only an optional detector fails, but still names it', async () => {
    seam.init.mockImplementation(() =>
      registerPrivacyDetector({
        id: 'app.optional',
        egress: 'in_process',
        entityTypes: ['PERSON'],
        detect: () => Promise.reject(new Error('detector broke')),
      })
    );

    const found = await detectInAttachmentText(`Mail ${EMAIL}`, policy);

    expect(found.incomplete).toBe(false);
    expect(found.failedAdapters).toEqual(['app.optional']);
  });

  it('throws when the caller abandons it', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      detectInAttachmentText(`Mail ${EMAIL}`, policy, controller.signal)
    ).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('the text an image was read to (t-1258)', () => {
  const HEALTH = "I've been signed off with depression, how do I tell my manager?";

  it('is classified as typed text is: a confidential image is refused under a block policy', async () => {
    mode('pseudonymise', { privacyConfidentialPersonal: 'block' });
    const part = noteReadText(markPrepared(imagePart(), 'checked'), HEALTH);
    const err = await refusal(
      runInPrivacyScope(createPrivacyScope({ scopeId: 'img' }), () =>
        applyPrivacyStage(chatCallWith(part))
      )
    );
    expect(err.reason).toBe('confidential_blocked');
  });

  it('lets the same checked image through when its read text holds nothing confidential', async () => {
    mode('pseudonymise', { privacyConfidentialPersonal: 'block' });
    const part = noteReadText(markPrepared(imagePart(), 'checked'), 'Gross pay 2,450.00');
    await expect(
      runInPrivacyScope(createPrivacyScope({ scopeId: 'img' }), () =>
        applyPrivacyStage(chatCallWith(part))
      )
    ).resolves.toBeDefined();
  });

  it('never sends the read text: it is not in what the provider is given', async () => {
    mode('pseudonymise');
    const part = noteReadText(markPrepared(imagePart(), 'checked'), 'Gross pay 2,450.00');
    const result = await runInPrivacyScope(createPrivacyScope({ scopeId: 'img' }), () =>
      applyPrivacyStage(chatCallWith(part))
    );
    expect(JSON.stringify(result.args)).not.toContain('Gross pay');
  });
});
