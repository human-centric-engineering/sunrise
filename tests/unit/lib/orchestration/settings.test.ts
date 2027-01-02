/**
 * Unit tests for lib/orchestration/settings.ts
 *
 * Covers the three exported functions:
 *   - parseStoredDefaults: valid input, invalid shapes (null, undefined, string, array,
 *     nested non-string values) all returning `{}`
 *   - hydrateSettings: stored values win over computed defaults; missing keys fall back
 *   - getOrchestrationSettings: calls prisma.upsert with correct args, returns hydrated result
 *
 * @see lib/orchestration/settings.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Prisma } from '@prisma/client';

// ─── Mock dependencies before module import ───────────────────────────────────

vi.mock('@/lib/db/client', () => ({
  prisma: {
    aiOrchestrationSettings: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
  },
}));

vi.mock('@/lib/orchestration/llm/model-registry', () => ({
  computeDefaultModelMap: vi.fn(() => ({
    routing: 'claude-haiku-4-5',
    chat: 'claude-haiku-4-5',
    reasoning: 'claude-opus-4-6',
    embeddings: 'claude-haiku-4-5',
  })),
}));

vi.mock('@/lib/logging', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// ─── Imports after mocks ──────────────────────────────────────────────────────

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import { computeDefaultModelMap } from '@/lib/orchestration/llm/model-registry';
import {
  parseStoredDefaults,
  parseSearchConfig,
  parseEscalationConfig,
  hydrateSettings,
  getOrchestrationSettings,
  invalidateOrchestrationSettingsCache,
  clampStuckThreshold,
  STUCK_THRESHOLD_BOUNDS,
} from '@/lib/orchestration/settings';
import { escalationConfigWriteSchema } from '@/lib/validations/orchestration';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const NOW = new Date('2026-04-11T00:00:00.000Z');

function makeRow(
  overrides: Partial<{
    defaultModels: Prisma.JsonValue;
    globalMonthlyBudgetUsd: number | null;
    searchConfig: Prisma.JsonValue | null;
    lastSeededAt: Date | null;
    defaultApprovalTimeoutMs: number | null;
    approvalDefaultAction: string | null;
    inputGuardMode: string | null;
    outputGuardMode: string | null;
    citationGuardMode: string | null;
    webhookRetentionDays: number | null;
    webhookDlqRetentionDays: number | null;
    costLogRetentionDays: number | null;
    auditLogRetentionDays: number | null;
    executionRetentionDays: number | null;
    evaluationRetentionDays: number | null;
    maxConversationsPerUser: number | null;
    maxMessagesPerConversation: number | null;
    embedAllowedOrigins: Prisma.JsonValue;
    stuckExecutionThresholdMins: number | null;
  }> = {}
) {
  return {
    id: 'cmjbv4i3x00003wsloputgwu1',
    slug: 'global' as const,
    defaultModels: {
      routing: 'claude-haiku-4-5',
      chat: 'claude-sonnet-4-6',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
    } satisfies Prisma.JsonObject,
    globalMonthlyBudgetUsd: null as number | null,
    searchConfig: null as Prisma.JsonValue | null,
    lastSeededAt: null as Date | null,
    defaultApprovalTimeoutMs: null as number | null,
    approvalDefaultAction: 'deny' as string | null,
    inputGuardMode: 'log_only' as string | null,
    outputGuardMode: 'log_only' as string | null,
    citationGuardMode: 'log_only' as string | null,
    webhookRetentionDays: null as number | null,
    webhookDlqRetentionDays: null as number | null,
    costLogRetentionDays: null as number | null,
    auditLogRetentionDays: null as number | null,
    executionRetentionDays: null as number | null,
    evaluationRetentionDays: null as number | null,
    maxConversationsPerUser: null as number | null,
    maxMessagesPerConversation: null as number | null,
    stuckExecutionThresholdMins: null as number | null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('parseStoredDefaults', () => {
  describe('valid input', () => {
    it('returns the object as-is when all values are strings', () => {
      const input = { routing: 'claude-haiku-4-5', chat: 'claude-sonnet-4-6' };
      expect(parseStoredDefaults(input)).toEqual(input);
    });

    it('returns an empty object when the input is an empty object', () => {
      expect(parseStoredDefaults({})).toEqual({});
    });
  });

  describe('invalid input collapses to {}', () => {
    it('returns {} when input is null', () => {
      expect(parseStoredDefaults(null)).toEqual({});
    });

    it('returns {} when input is undefined', () => {
      expect(parseStoredDefaults(undefined)).toEqual({});
    });

    it('returns {} when input is a string', () => {
      expect(parseStoredDefaults('not-an-object')).toEqual({});
    });

    it('returns {} when input is an array', () => {
      expect(parseStoredDefaults(['claude-haiku-4-5'])).toEqual({});
    });

    it('returns {} when values are numbers instead of strings', () => {
      // z.record(z.string(), z.string()) will reject number values
      expect(parseStoredDefaults({ chat: 42 })).toEqual({});
    });

    it('returns {} when values are nested objects instead of strings', () => {
      expect(parseStoredDefaults({ chat: { id: 'claude-haiku-4-5' } })).toEqual({});
    });

    it('returns {} when values contain a mix of valid and invalid types', () => {
      // An object where any value fails string validation collapses entirely
      expect(parseStoredDefaults({ chat: 'claude-sonnet-4-6', routing: 99 })).toEqual({});
    });

    it('returns {} when input is a boolean', () => {
      expect(parseStoredDefaults(true)).toEqual({});
    });

    it('returns {} when input is a number', () => {
      expect(parseStoredDefaults(123)).toEqual({});
    });
  });
});

describe('parseSearchConfig', () => {
  it('returns a valid SearchConfig when input is well-formed', () => {
    expect(parseSearchConfig({ keywordBoostWeight: -0.05, vectorWeight: 1.2 })).toEqual({
      keywordBoostWeight: -0.05,
      vectorWeight: 1.2,
    });
  });

  it('returns null when input is null', () => {
    expect(parseSearchConfig(null)).toBeNull();
  });

  it('returns null when input is undefined', () => {
    expect(parseSearchConfig(undefined)).toBeNull();
  });

  it('returns null when keywordBoostWeight is out of range (positive)', () => {
    expect(parseSearchConfig({ keywordBoostWeight: 0.5, vectorWeight: 1.0 })).toBeNull();
  });

  it('returns null when vectorWeight is out of range (too high)', () => {
    expect(parseSearchConfig({ keywordBoostWeight: -0.02, vectorWeight: 5.0 })).toBeNull();
  });

  it('returns null when input is a string', () => {
    expect(parseSearchConfig('not-an-object')).toBeNull();
  });

  it('accepts a partial config (every field is optional, resolveSearchWeights fills defaults)', () => {
    expect(parseSearchConfig({ keywordBoostWeight: -0.02 })).toEqual({
      keywordBoostWeight: -0.02,
    });
  });

  it('accepts a hybrid-only config without legacy weights', () => {
    expect(parseSearchConfig({ hybridEnabled: true, bm25Weight: 1.0 })).toEqual({
      hybridEnabled: true,
      bm25Weight: 1.0,
    });
  });
});

describe('parseEscalationConfig', () => {
  it('returns a valid EscalationConfig when input is well-formed', () => {
    // Arrange
    const input = { emailAddresses: ['admin@example.com', 'ops@example.com'] };

    // Act
    const result = parseEscalationConfig(input);

    // Assert — the schema applies the notifyOnPriority default ('all') when not supplied
    expect(result).toEqual({
      emailAddresses: ['admin@example.com', 'ops@example.com'],
      notifyOnPriority: 'all',
    });
    expect(result?.webhookUrl).toBeUndefined();
  });

  it('returns null when input is null', () => {
    // Arrange / Act / Assert
    expect(parseEscalationConfig(null)).toBeNull();
  });

  it('returns null when input is an invalid shape', () => {
    // Arrange — 'mode' is not a field in escalationConfigSchema; emailAddresses is required
    const invalid = { mode: 'not-a-valid-mode' };

    // Act
    const result = parseEscalationConfig(invalid);

    // Assert — Zod safeParse fails because emailAddresses is missing
    expect(result).toBeNull();
  });

  // #553. The SSRF guard deliberately does NOT live on this read path: it is on
  // `escalationConfigWriteSchema` (the API boundary) and on `notifyEscalation`
  // (the point of use). Rejecting here would make a stored value invisible to
  // the settings API, and because the form rebuilds the whole config blob on
  // save, the next save of any unrelated field would silently destroy it.
  describe('webhookUrl on the read path', () => {
    const base = { emailAddresses: ['ops@example.com'], notifyOnPriority: 'all' as const };

    it.each([
      ['a private RFC1918 target', 'http://10.0.1.5/hooks/escalate'],
      ['cloud metadata', 'http://169.254.169.254/latest/meta-data/'],
    ])('preserves %s so the operator can see and correct it', (_label, webhookUrl) => {
      const result = parseEscalationConfig({ ...base, webhookUrl });

      expect(result?.webhookUrl).toBe(webhookUrl);
    });

    it('still rejects a syntactically invalid URL', () => {
      expect(parseEscalationConfig({ ...base, webhookUrl: 'not-a-url' })).toBeNull();
    });

    it('still rejects a config that is invalid for another reason', () => {
      expect(parseEscalationConfig({ emailAddresses: ['not-an-address'] })).toBeNull();
    });
  });

  // t-791. Erasing the list's only recipient leaves it empty and keeps the
  // webhook. The read path must return that, or the form could not show it and
  // its next save would drop the webhook too; only the write path refuses it.
  describe('an empty recipient list', () => {
    const emptied = {
      emailAddresses: [],
      webhookUrl: 'https://hooks.example.com/escalate',
      notifyOnPriority: 'high' as const,
    };

    it('is readable, webhook and priority intact', () => {
      expect(parseEscalationConfig(emptied)).toEqual(emptied);
    });

    it('is not writable: the API boundary still requires an address', () => {
      const result = escalationConfigWriteSchema.safeParse(emptied);

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({
        path: ['emailAddresses'],
        message: 'At least one email address is required',
      });
      expect(
        escalationConfigWriteSchema.safeParse({ ...emptied, emailAddresses: ['ops@example.com'] })
          .success
      ).toBe(true);
    });
  });
});

describe('hydrateSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(computeDefaultModelMap).mockReturnValue({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      // Computed audio default is intentionally empty — audio support
      // is matrix-driven, the operator picks from active rows with
      // capabilities:['audio']. Mocking it as '' mirrors production.
      audio: '',
    });
  });

  it('returns an OrchestrationSettings object with the correct shape', () => {
    const row = makeRow();
    const result = hydrateSettings(row);

    expect(result.id).toBe(row.id);
    expect(result.slug).toBe('global');
    expect(result.globalMonthlyBudgetUsd).toBeNull();
    expect(result.searchConfig).toBeNull();
    expect(result.lastSeededAt).toBeNull();
    expect(result.createdAt).toBe(NOW);
    expect(result.updatedAt).toBe(NOW);
    expect(typeof result.defaultModels).toBe('object');
  });

  it('parses valid searchConfig from stored JSON', () => {
    const row = makeRow({
      searchConfig: { keywordBoostWeight: -0.05, vectorWeight: 1.2 },
    });
    const result = hydrateSettings(row);
    expect(result.searchConfig).toEqual({ keywordBoostWeight: -0.05, vectorWeight: 1.2 });
  });

  it('returns null searchConfig when stored JSON is invalid', () => {
    const row = makeRow({ searchConfig: 'bad-data' });
    const result = hydrateSettings(row);
    expect(result.searchConfig).toBeNull();
  });

  it('passes through lastSeededAt when set', () => {
    const seeded = new Date('2026-04-15T12:00:00Z');
    const row = makeRow({ lastSeededAt: seeded });
    const result = hydrateSettings(row);
    expect(result.lastSeededAt).toBe(seeded);
  });

  it('stored values override computed defaults for every known task type', () => {
    const row = makeRow({
      defaultModels: {
        routing: 'claude-sonnet-4-6',
        chat: 'claude-sonnet-4-6',
        reasoning: 'claude-sonnet-4-6',
        embeddings: 'claude-sonnet-4-6',
      },
    });

    const result = hydrateSettings(row);

    expect(result.defaultModels.routing).toBe('claude-sonnet-4-6');
    expect(result.defaultModels.chat).toBe('claude-sonnet-4-6');
    expect(result.defaultModels.reasoning).toBe('claude-sonnet-4-6');
    expect(result.defaultModels.embeddings).toBe('claude-sonnet-4-6');
  });

  it('falls back to computed defaults for task keys missing from stored map', () => {
    // Only 'chat' is stored; all other task types must come from computeDefaultModelMap
    const row = makeRow({ defaultModels: { chat: 'claude-sonnet-4-6' } });

    const result = hydrateSettings(row);

    expect(result.defaultModels.chat).toBe('claude-sonnet-4-6');
    expect(result.defaultModels.routing).toBe('claude-haiku-4-5');
    expect(result.defaultModels.reasoning).toBe('claude-opus-4-6');
    expect(result.defaultModels.embeddings).toBe('claude-haiku-4-5');
  });

  it('uses entirely computed defaults when stored defaultModels is an empty object', () => {
    const row = makeRow({ defaultModels: {} });

    const result = hydrateSettings(row);

    expect(result.defaultModels).toEqual({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      audio: '',
    });
  });

  it('uses entirely computed defaults when stored defaultModels is invalid JSON (string)', () => {
    const row = makeRow({ defaultModels: 'not-an-object' });

    const result = hydrateSettings(row);

    expect(result.defaultModels).toEqual({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      audio: '',
    });
  });

  it('uses entirely computed defaults when stored defaultModels is null', () => {
    // Prisma.JsonValue includes null
    const row = makeRow({ defaultModels: null });

    const result = hydrateSettings(row);

    expect(result.defaultModels).toEqual({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      audio: '',
    });
  });

  it('uses entirely computed defaults when stored values are non-string (numbers)', () => {
    const row = makeRow({ defaultModels: { chat: 42, routing: 99 } });

    const result = hydrateSettings(row);

    expect(result.defaultModels).toEqual({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      audio: '',
    });
  });

  it('does not include stored empty-string values — falls back to computed default', () => {
    // hydrateSettings checks `val.length > 0` before accepting a stored value
    const row = makeRow({
      defaultModels: {
        routing: '',
        chat: 'claude-sonnet-4-6',
        reasoning: '',
        embeddings: '',
      },
    });

    const result = hydrateSettings(row);

    // Empty strings are rejected; computed defaults fill in
    expect(result.defaultModels.routing).toBe('claude-haiku-4-5');
    expect(result.defaultModels.reasoning).toBe('claude-opus-4-6');
    expect(result.defaultModels.embeddings).toBe('claude-haiku-4-5');
    // Non-empty stored value still wins
    expect(result.defaultModels.chat).toBe('claude-sonnet-4-6');
  });

  it('preserves globalMonthlyBudgetUsd when set to a positive number', () => {
    const row = makeRow({ globalMonthlyBudgetUsd: 500 });

    const result = hydrateSettings(row);

    expect(result.globalMonthlyBudgetUsd).toBe(500);
  });

  it('slug is always "global" regardless of the row slug value', () => {
    // The implementation hard-codes slug: 'global' in the returned object
    const row = makeRow();

    const result = hydrateSettings(row);

    expect(result.slug).toBe('global');
  });

  it('returns null approvalDefaultAction when row value is an unknown string', () => {
    // Arrange — 'maybe' is not in VALID_APPROVAL_ACTIONS ('deny' | 'allow')
    const row = makeRow({ approvalDefaultAction: 'maybe' });

    // Act
    const result = hydrateSettings(row);

    // Assert — unknown value falls through to the null branch at L114
    expect(result.approvalDefaultAction).toBeNull();
  });

  it("falls back to 'log_only' when inputGuardMode is an unknown string", () => {
    // Arrange — 'panic' is not in VALID_GUARD_MODES
    const row = makeRow({ inputGuardMode: 'panic' });

    // Act
    const result = hydrateSettings(row);

    // Assert — unknown value falls through to null (disabled)
    expect(result.inputGuardMode).toBeNull();
  });

  it('falls back to null when outputGuardMode is an unknown string', () => {
    // Arrange — 'panic' is not in VALID_OUTPUT_GUARD_MODES
    const row = makeRow({ outputGuardMode: 'panic' });

    // Act
    const result = hydrateSettings(row);

    // Assert — unknown value falls through to null (disabled)
    expect(result.outputGuardMode).toBeNull();
  });

  it.each([
    [
      'both halves as one binding',
      { confidentialModelProvider: 'ollama-local', confidentialModel: 'llama3.1:8b' },
      { providerSlug: 'ollama-local', model: 'llama3.1:8b' },
    ],
    ['neither as none', { confidentialModelProvider: null, confidentialModel: null }, null],
    ['half a binding as none', { confidentialModelProvider: null, confidentialModel: 'x' }, null],
    ['a row from before the columns as none', {}, null],
  ])('reads the model for confidential messages: %s (§130 t-1038)', (_l, cols, expected) => {
    expect(hydrateSettings(makeRow(cols as never)).confidentialModel).toEqual(expected);
  });

  describe('embedAllowedOrigins normalisation (read-side safety net)', () => {
    it('normalises trailing-slash entries to canonical origin', () => {
      const row = makeRow({ embedAllowedOrigins: ['https://partner.com/'] });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('strips explicit default ports', () => {
      const row = makeRow({ embedAllowedOrigins: ['https://partner.com:443'] });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('strips paths', () => {
      const row = makeRow({ embedAllowedOrigins: ['https://partner.com/widget'] });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('preserves non-default ports', () => {
      const row = makeRow({ embedAllowedOrigins: ['https://partner.com:8443'] });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://partner.com:8443']);
    });

    it('drops invalid URL strings', () => {
      const row = makeRow({ embedAllowedOrigins: ['not-a-url', 'https://valid.com'] });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://valid.com']);
    });

    it('drops non-https non-localhost protocols', () => {
      const row = makeRow({
        embedAllowedOrigins: ['http://attacker.com', 'https://partner.com'],
      });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://partner.com']);
    });

    it('keeps http://localhost and http://127.0.0.1 for development', () => {
      const row = makeRow({
        embedAllowedOrigins: ['http://localhost:3000', 'http://127.0.0.1:8080/'],
      });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual([
        'http://localhost:3000',
        'http://127.0.0.1:8080',
      ]);
    });

    it('returns empty array for non-array input', () => {
      const row = makeRow({ embedAllowedOrigins: 'not-an-array' as unknown as Prisma.JsonValue });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual([]);
    });

    it('drops non-string entries', () => {
      const row = makeRow({
        embedAllowedOrigins: [
          'https://valid.com',
          123 as unknown as string,
          null as unknown as string,
        ] as unknown as Prisma.JsonValue,
      });
      expect(hydrateSettings(row).embedAllowedOrigins).toEqual(['https://valid.com']);
    });

    describe('observable drops (logger.warn)', () => {
      // Silent dropping of corrupted DB rows is a deeper bug surfaced during
      // the test-coverage uplift on this branch — admins importing or directly
      // writing a malformed allowlist would otherwise see all approval POSTs
      // return 403 with no signal in logs. parseEmbedAllowedOrigins now emits
      // a structured warning per drop while preserving the safety-net contract
      // (we never fail the request — just log + carry on with the valid subset).
      beforeEach(() => {
        vi.mocked(logger.warn).mockClear();
      });

      it('warns when the entire field is not an array', () => {
        const row = makeRow({
          embedAllowedOrigins: 'not-an-array' as unknown as Prisma.JsonValue,
        });
        hydrateSettings(row);
        expect(logger.warn).toHaveBeenCalledWith(
          'embedAllowedOrigins is not an array — ignoring entire field',
          { type: 'string' }
        );
      });

      it('warns when an entry is not a string and identifies its index', () => {
        const row = makeRow({
          embedAllowedOrigins: [
            'https://valid.com',
            42 as unknown as string,
          ] as unknown as Prisma.JsonValue,
        });
        hydrateSettings(row);
        expect(logger.warn).toHaveBeenCalledWith(
          'embedAllowedOrigins entry is not a string — dropping',
          { index: 1, type: 'number' }
        );
      });

      it('warns when an entry is an unparseable URL and includes the value plus parse error', () => {
        const row = makeRow({ embedAllowedOrigins: ['not-a-url'] });
        hydrateSettings(row);
        expect(logger.warn).toHaveBeenCalledWith(
          'embedAllowedOrigins entry is not a valid URL — dropping',
          expect.objectContaining({
            index: 0,
            value: 'not-a-url',
            error: expect.any(String),
          })
        );
      });

      it('warns when an entry has an unsupported protocol/host (e.g. http://attacker.com)', () => {
        const row = makeRow({ embedAllowedOrigins: ['http://attacker.com'] });
        hydrateSettings(row);
        expect(logger.warn).toHaveBeenCalledWith(
          'embedAllowedOrigins entry has unsupported protocol or host — dropping',
          expect.objectContaining({
            index: 0,
            value: 'http://attacker.com',
            protocol: 'http:',
            hostname: 'attacker.com',
          })
        );
      });

      it('does not warn when every entry is valid', () => {
        const row = makeRow({
          embedAllowedOrigins: ['https://partner.com', 'http://localhost:3000'],
        });
        hydrateSettings(row);
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it('does not warn when the field is null or undefined (default empty case)', () => {
        const row = makeRow({ embedAllowedOrigins: null as unknown as Prisma.JsonValue });
        hydrateSettings(row);
        expect(logger.warn).not.toHaveBeenCalled();
      });
    });
  });
});

describe('getOrchestrationSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Module-level cache outlives a test — every test starts cold.
    invalidateOrchestrationSettingsCache();
    vi.mocked(computeDefaultModelMap).mockReturnValue({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      // Computed audio default is intentionally empty — audio support
      // is matrix-driven, the operator picks from active rows with
      // capabilities:['audio']. Mocking it as '' mirrors production.
      audio: '',
    });
  });

  it('reads the existing row without writing (#442)', async () => {
    // This used to be an unconditional upsert — a write, taking a row lock, on
    // every read, including several per maintenance tick.
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(makeRow() as never);

    await getOrchestrationSettings();

    expect(prisma.aiOrchestrationSettings.findUnique).toHaveBeenCalledWith({
      where: { slug: 'global' },
    });
    expect(prisma.aiOrchestrationSettings.upsert).not.toHaveBeenCalled();
  });

  it('creates the singleton when the row is missing', async () => {
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(makeRow() as never);

    await getOrchestrationSettings();

    expect(prisma.aiOrchestrationSettings.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { slug: 'global' },
        create: expect.objectContaining({
          slug: 'global',
          globalMonthlyBudgetUsd: null,
          searchConfig: Prisma.JsonNull,
          lastSeededAt: null,
        }),
        // Still an upsert rather than a create: two instances booting at once
        // would otherwise race the unique constraint on `slug`. The empty
        // update is what makes losing that race harmless.
        update: {},
      })
    );
  });

  it('creates the singleton with no default model stored: nobody has chosen one (t-1283)', async () => {
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(
      makeRow({ defaultModels: {} }) as never
    );

    const result = await getOrchestrationSettings();

    const [arg] = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls.at(-1)!;
    expect(arg.create.defaultModels).toEqual({});
    // The suggestion still shows; nothing reads as stored.
    expect(result.defaultModels.chat).toBe('claude-haiku-4-5');
    expect(result.defaultModelsStored).toEqual({});
  });

  it('returns the hydrated OrchestrationSettings shape', async () => {
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(makeRow() as never);

    const result = await getOrchestrationSettings();

    expect(result.id).toBe('cmjbv4i3x00003wsloputgwu1');
    expect(result.slug).toBe('global');
    expect(result.globalMonthlyBudgetUsd).toBeNull();
    expect(result.createdAt).toEqual(NOW);
    expect(result.updatedAt).toEqual(NOW);
    expect(typeof result.defaultModels).toBe('object');
  });

  it('merges stored values correctly in the returned result', async () => {
    // Stored row has chat overridden; everything else falls back to computed
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
      makeRow({ defaultModels: { chat: 'claude-sonnet-4-6' } }) as never
    );

    const result = await getOrchestrationSettings();

    expect(result.defaultModels.chat).toBe('claude-sonnet-4-6');
    expect(result.defaultModels.routing).toBe('claude-haiku-4-5');
    expect(result.defaultModels.reasoning).toBe('claude-opus-4-6');
    expect(result.defaultModels.embeddings).toBe('claude-haiku-4-5');
  });

  it('returns entirely computed defaults when the stored models are invalid', async () => {
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(
      makeRow({ defaultModels: null }) as never
    );

    const result = await getOrchestrationSettings();

    expect(result.defaultModels).toEqual({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      audio: '',
    });
  });

  it('propagates a prisma read rejection', async () => {
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockRejectedValue(
      new Error('DB connection failed')
    );

    await expect(getOrchestrationSettings()).rejects.toThrow('DB connection failed');
  });

  it('does not cache a failed read', async () => {
    vi.mocked(prisma.aiOrchestrationSettings.findUnique)
      .mockRejectedValueOnce(new Error('DB connection failed'))
      .mockResolvedValueOnce(makeRow() as never);

    await expect(getOrchestrationSettings()).rejects.toThrow('DB connection failed');

    await expect(getOrchestrationSettings()).resolves.toMatchObject({ slug: 'global' });
  });

  describe('30s cache', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('serves a second call within the TTL without touching the database', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(makeRow() as never);

      await getOrchestrationSettings();
      await vi.advanceTimersByTimeAsync(29_000);
      await getOrchestrationSettings();

      expect(prisma.aiOrchestrationSettings.findUnique).toHaveBeenCalledOnce();
    });

    it('re-reads once the TTL has elapsed', async () => {
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(makeRow() as never);

      await getOrchestrationSettings();
      await vi.advanceTimersByTimeAsync(30_000);
      await getOrchestrationSettings();

      expect(prisma.aiOrchestrationSettings.findUnique).toHaveBeenCalledTimes(2);
    });

    it('re-reads immediately after an explicit invalidation', async () => {
      // The settings PATCH route calls this, so a save is visible at once
      // rather than up to 30s later.
      vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(makeRow() as never);

      await getOrchestrationSettings();
      invalidateOrchestrationSettingsCache();
      await getOrchestrationSettings();

      expect(prisma.aiOrchestrationSettings.findUnique).toHaveBeenCalledTimes(2);
    });
  });
});

// ─── A. clampStuckThreshold ───────────────────────────────────────────────────

describe('clampStuckThreshold', () => {
  describe('non-finite / non-number inputs return the default (5)', () => {
    it('returns 5 for null', () => {
      expect(clampStuckThreshold(null)).toBe(5);
    });

    it('returns 5 for undefined', () => {
      expect(clampStuckThreshold(undefined)).toBe(5);
    });

    it('returns 5 for NaN', () => {
      expect(clampStuckThreshold(NaN)).toBe(5);
    });

    it('returns 5 for Infinity', () => {
      expect(clampStuckThreshold(Infinity)).toBe(5);
    });

    it('returns 5 for a numeric string ("5")', () => {
      // clampStuckThreshold accepts number | null | undefined; a string is not a number
      expect(clampStuckThreshold('5' as unknown as number)).toBe(5);
    });

    it('returns 5 for a plain object ({})', () => {
      expect(clampStuckThreshold({} as unknown as number)).toBe(5);
    });
  });

  describe('below-minimum inputs clamp to 1', () => {
    it('returns 1 for 0', () => {
      expect(clampStuckThreshold(0)).toBe(1);
    });

    it('returns 1 for -5', () => {
      expect(clampStuckThreshold(-5)).toBe(1);
    });

    it('returns 1 for -1000', () => {
      expect(clampStuckThreshold(-1000)).toBe(1);
    });

    it('returns 1 for 0.4 (rounds to 0, then clamps to 1)', () => {
      // Math.round(0.4) === 0 which is below the minimum of 1
      expect(clampStuckThreshold(0.4)).toBe(1);
    });
  });

  describe('above-maximum inputs clamp to 1440', () => {
    it('returns 1440 for 1441', () => {
      expect(clampStuckThreshold(1441)).toBe(1440);
    });

    it('returns 1440 for 9999', () => {
      expect(clampStuckThreshold(9999)).toBe(1440);
    });

    it('returns 1440 for Number.MAX_SAFE_INTEGER', () => {
      expect(clampStuckThreshold(Number.MAX_SAFE_INTEGER)).toBe(1440);
    });
  });

  describe('in-range inputs pass through rounded', () => {
    it('returns 5 for 5', () => {
      expect(clampStuckThreshold(5)).toBe(5);
    });

    it('returns 10 for 10', () => {
      expect(clampStuckThreshold(10)).toBe(10);
    });

    it('returns 3 for 3.4 (rounds down)', () => {
      // Math.round(3.4) === 3
      expect(clampStuckThreshold(3.4)).toBe(3);
    });
  });
});

// ─── B. hydrateSettings — stuckExecutionThresholdMins integration ─────────────

describe('hydrateSettings — stuckExecutionThresholdMins', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(computeDefaultModelMap).mockReturnValue({
      routing: 'claude-haiku-4-5',
      chat: 'claude-haiku-4-5',
      reasoning: 'claude-opus-4-6',
      embeddings: 'claude-haiku-4-5',
      audio: '',
    });
  });

  it('passes through an in-range value unchanged (7 → 7)', () => {
    // Arrange: row stores 7 minutes
    const row = makeRow({ stuckExecutionThresholdMins: 7 });

    // Act
    const result = hydrateSettings(row);

    // Assert: hydrateSettings called clampStuckThreshold(7) which returns 7
    expect(result.stuckExecutionThresholdMins).toBe(7);
  });

  it('returns the default (5) when the row stores null', () => {
    // Arrange: null is the DB default for new rows
    const row = makeRow({ stuckExecutionThresholdMins: null });

    // Act
    const result = hydrateSettings(row);

    // Assert: clampStuckThreshold(null) returns 5
    expect(result.stuckExecutionThresholdMins).toBe(5);
  });

  it('returns the default (5) when the field is absent from the row entirely', () => {
    // Arrange: makeRow does not include stuckExecutionThresholdMins in this call
    // The row type marks it optional (?), so omitting it mirrors an older fixture.
    const row = (() => {
      const { stuckExecutionThresholdMins: _omitted, ...rest } = makeRow();
      return rest;
    })();

    // Act
    const result = hydrateSettings(row);

    // Assert: clampStuckThreshold(undefined) returns 5
    expect(result.stuckExecutionThresholdMins).toBe(5);
  });

  it('clamps an out-of-range low value (0 → 1)', () => {
    const row = makeRow({ stuckExecutionThresholdMins: 0 });
    expect(hydrateSettings(row).stuckExecutionThresholdMins).toBe(1);
  });

  it('clamps an out-of-range high value (9999 → 1440)', () => {
    const row = makeRow({ stuckExecutionThresholdMins: 9999 });
    expect(hydrateSettings(row).stuckExecutionThresholdMins).toBe(1440);
  });
});

// ─── C. STUCK_THRESHOLD_BOUNDS constant shape ────────────────────────────────

describe('STUCK_THRESHOLD_BOUNDS', () => {
  it('exports the correct min, max, and default values', () => {
    expect(STUCK_THRESHOLD_BOUNDS).toEqual({ min: 1, max: 1440, default: 5 });
  });

  it('min is 1', () => {
    expect(STUCK_THRESHOLD_BOUNDS.min).toBe(1);
  });

  it('max is 1440 (24 hours in minutes)', () => {
    expect(STUCK_THRESHOLD_BOUNDS.max).toBe(1440);
  });

  it('default is 5', () => {
    expect(STUCK_THRESHOLD_BOUNDS.default).toBe(5);
  });
});

// ─── LLM privacy settings (§127, t-991) ──────────────────────────────────────

describe('hydrateSettings — privacy', () => {
  it('passes a stored mode, ignored types and the local-provider flag through', () => {
    const result = hydrateSettings({
      ...makeRow(),
      privacyMode: 'detect',
      privacyIgnoredEntityTypes: ['DATE', 'LOCATION'],
      privacyProtectLocalProviders: true,
    });
    expect(result.privacyMode).toBe('detect');
    expect(result.privacyIgnoredEntityTypes).toEqual(['DATE', 'LOCATION']);
    expect(result.privacyProtectLocalProviders).toBe(true);
  });

  it('reads a stored mode that is not a mode as null, which the stage refuses on', () => {
    expect(hydrateSettings({ ...makeRow(), privacyMode: 'pseudonymize' }).privacyMode).toBeNull();
    expect(hydrateSettings({ ...makeRow(), privacyMode: null }).privacyMode).toBeNull();
  });

  it('reads a row shape from before the columns as off, with the default exclusions', () => {
    const result = hydrateSettings(makeRow());
    expect(result.privacyMode).toBe('off');
    expect(result.privacyIgnoredEntityTypes).toEqual(['DATE', 'LOCATION']);
    expect(result.privacyProtectLocalProviders).toBe(false);
    expect(result.privacyEmbeddingsPolicy).toBe('allow');
  });

  it('reads the embeddings policy, and one that is not a policy as local_only (t-992)', () => {
    expect(
      hydrateSettings({ ...makeRow(), privacyEmbeddingsPolicy: 'local_only' })
        .privacyEmbeddingsPolicy
    ).toBe('local_only');
    expect(
      hydrateSettings({ ...makeRow(), privacyEmbeddingsPolicy: 'allow' }).privacyEmbeddingsPolicy
    ).toBe('allow');
    expect(
      hydrateSettings({ ...makeRow(), privacyEmbeddingsPolicy: 'local' }).privacyEmbeddingsPolicy
    ).toBe('local_only');
  });

  it('reads ignored types that are not a list of type names as none ignored', () => {
    for (const bad of [{ a: 1 }, 'DATE', ['DATE', 'not a type'], ['DATE', 3]]) {
      expect(
        hydrateSettings({ ...makeRow(), privacyIgnoredEntityTypes: bad }).privacyIgnoredEntityTypes
      ).toEqual([]);
    }
  });

  it('leaves the privacy columns out of a created row, so the column default (detect) applies', async () => {
    invalidateOrchestrationSettingsCache();
    vi.mocked(prisma.aiOrchestrationSettings.findUnique).mockResolvedValue(null);
    vi.mocked(prisma.aiOrchestrationSettings.upsert).mockResolvedValue(makeRow() as never);

    await getOrchestrationSettings();

    const args = vi.mocked(prisma.aiOrchestrationSettings.upsert).mock.calls[0][0];
    expect(Object.keys(args.create).filter((k) => k.startsWith('privacy'))).toEqual([]);
  });
});
