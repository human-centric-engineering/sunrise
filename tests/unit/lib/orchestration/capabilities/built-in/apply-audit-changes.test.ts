/**
 * Tests for the ApplyAuditChangesCapability built-in.
 *
 * Test Coverage:
 * - slug matches functionDefinition.name
 * - Validates valid input (model_id + changes array)
 * - Rejects invalid input (missing model_id, empty changes array)
 * - Happy path — applies valid changes and returns applied count
 * - Returns not_found error when model does not exist
 * - Skips changes where current value has drifted since the audit
 * - Returns invalid status for changes that fail updateProviderModelSchema validation
 * - Calls invalidateModelCache() after applying at least one change
 * - Writes lastAudit metadata to the model after successful changes
 * - Does NOT call invalidateModelCache() when no changes were applied
 *
 * @see lib/orchestration/capabilities/built-in/apply-audit-changes.ts
 */

import { Prisma } from '@prisma/client';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Module mocks — must be declared before dynamic imports
// ---------------------------------------------------------------------------

vi.mock('@/lib/db/client', () => {
  // `$transaction` invokes the callback with the same prisma stub, so
  // `tx.aiProviderModel.findUnique` / `tx.aiProviderModel.update` route
  // to the same mock fns the tests configure via `mockFindUnique` /
  // `mockUpdate` below. The serializable-isolation option is ignored
  // by the mock — tests assert behaviour, not isolation level.
  const prismaMock = {
    aiProviderModel: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    $transaction: vi.fn(),
  };
  prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => unknown) =>
    cb(prismaMock)
  );
  return { prisma: prismaMock };
});

vi.mock('@/lib/orchestration/llm/provider-selector', () => ({
  invalidateModelCache: vi.fn(),
}));

vi.mock('@/lib/logging', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/orchestration/audit/admin-audit-logger', () => ({
  logAdminAction: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Dynamic imports (after mocks are in place)
// ---------------------------------------------------------------------------

const { prisma } = await import('@/lib/db/client');
const { invalidateModelCache } = await import('@/lib/orchestration/llm/provider-selector');
const { ApplyAuditChangesCapability, AUDITABLE_FIELDS } =
  await import('@/lib/orchestration/capabilities/built-in/apply-audit-changes');
const { CapabilityValidationError } =
  await import('@/lib/orchestration/capabilities/base-capability');
const { logAdminAction } = await import('@/lib/orchestration/audit/admin-audit-logger');

type AuditableField = (typeof AUDITABLE_FIELDS)[number];

// ---------------------------------------------------------------------------
// Typed mock aliases
// ---------------------------------------------------------------------------

const mockFindUnique = prisma.aiProviderModel.findUnique as ReturnType<typeof vi.fn>;
const mockUpdate = prisma.aiProviderModel.update as ReturnType<typeof vi.fn>;
const mockTransaction = (prisma as unknown as { $transaction: ReturnType<typeof vi.fn> })
  .$transaction;
const mockInvalidateModelCache = invalidateModelCache as ReturnType<typeof vi.fn>;

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

/** Minimal AiProviderModel DB row with sensible defaults */
function makeModel(overrides: Record<string, unknown> = {}) {
  return {
    id: 'model-1',
    name: 'GPT-4o',
    slug: 'gpt-4o',
    providerSlug: 'openai',
    modelId: 'gpt-4o',
    tierRole: 'reasoning',
    costEfficiency: 'medium',
    isDefault: true,
    metadata: null,
    ...overrides,
  };
}

/** A valid audit change that targets the `costEfficiency` field */
function makeChange(
  overrides: Partial<{
    field: AuditableField;
    currentValue: unknown;
    proposedValue: unknown;
    reason: string;
    confidence: 'high' | 'medium' | 'low';
  }> = {}
) {
  return {
    field: 'costEfficiency' as AuditableField,
    currentValue: 'medium',
    proposedValue: 'high',
    reason: 'Updated based on latest pricing data',
    confidence: 'high' as const,
    ...overrides,
  };
}

const context = { userId: 'u1', agentId: 'a1', conversationId: 'conv-1' };

// ---------------------------------------------------------------------------
// Test setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  vi.clearAllMocks();
  // Default: update succeeds
  mockUpdate.mockResolvedValue({});
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ApplyAuditChangesCapability', () => {
  describe('slug', () => {
    it('slug matches functionDefinition.name', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(cap.slug).toBe(cap.functionDefinition.name);
      expect(cap.slug).toBe('apply_audit_changes');
    });
  });

  describe('validate()', () => {
    it('accepts valid model_id and a single-item changes array', () => {
      const cap = new ApplyAuditChangesCapability();

      const result = cap.validate({
        model_id: 'model-abc',
        changes: [makeChange()],
      });

      expect('model_id' in result && result.model_id).toBe('model-abc');
      expect('changes' in result && result.changes).toHaveLength(1);
    });

    it('accepts up to 50 changes', () => {
      const cap = new ApplyAuditChangesCapability();
      const changes = Array.from({ length: 50 }, (_, i) =>
        makeChange({ field: 'costEfficiency', reason: `Reason ${i}` })
      );

      expect(() => cap.validate({ model_id: 'model-1', changes })).not.toThrow();
    });

    it('rejects when model_id is missing', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() => cap.validate({ changes: [makeChange()] })).toThrow(CapabilityValidationError);
    });

    it('rejects when model_id is an empty string', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() => cap.validate({ model_id: '', changes: [makeChange()] })).toThrow(
        CapabilityValidationError
      );
    });

    it('rejects when changes array is empty (min: 1)', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() => cap.validate({ model_id: 'model-1', changes: [] })).toThrow(
        CapabilityValidationError
      );
    });

    it('rejects when changes exceeds 50 items (max: 50)', () => {
      const cap = new ApplyAuditChangesCapability();
      const changes = Array.from({ length: 51 }, () => makeChange());
      expect(() => cap.validate({ model_id: 'model-1', changes })).toThrow(
        CapabilityValidationError
      );
    });

    it('rejects a change with an invalid confidence value', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          model_id: 'model-1',
          changes: [makeChange({ confidence: 'very-high' as 'high' })],
        })
      ).toThrow(CapabilityValidationError);
    });

    it('rejects a change with an empty field name', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          model_id: 'model-1',
          changes: [makeChange({ field: '' as AuditableField })],
        })
      ).toThrow(CapabilityValidationError);
    });
  });

  describe('validate() — field allowlist', () => {
    it('rejects field names not in AUDITABLE_FIELDS (e.g. "id")', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          model_id: 'model-1',
          changes: [makeChange({ field: 'id' as AuditableField })],
        })
      ).toThrow(CapabilityValidationError);
    });

    it('rejects identity fields like "createdBy"', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          model_id: 'model-1',
          changes: [makeChange({ field: 'createdBy' as AuditableField })],
        })
      ).toThrow(CapabilityValidationError);
    });

    it('rejects lifecycle fields like "isDefault"', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          model_id: 'model-1',
          changes: [makeChange({ field: 'isDefault' as AuditableField })],
        })
      ).toThrow(CapabilityValidationError);
    });

    it('rejects prototype pollution attempts ("__proto__")', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          model_id: 'model-1',
          changes: [makeChange({ field: '__proto__' as AuditableField })],
        })
      ).toThrow(CapabilityValidationError);
    });

    it('accepts all fields in the AUDITABLE_FIELDS allowlist', () => {
      const cap = new ApplyAuditChangesCapability();
      for (const field of AUDITABLE_FIELDS) {
        expect(() =>
          cap.validate({
            model_id: 'model-1',
            changes: [makeChange({ field })],
          })
        ).not.toThrow();
      }
    });
  });

  describe('validate() — multi-model input', () => {
    it('accepts multi-model format with models array', () => {
      const cap = new ApplyAuditChangesCapability();
      const result = cap.validate({
        models: [
          { model_id: 'model-1', changes: [makeChange()] },
          { model_id: 'model-2', changes: [makeChange({ field: 'tierRole' })] },
        ],
      });
      expect('models' in result && result.models).toHaveLength(2);
    });

    it('accepts multi-model input with empty models array as a no-op', () => {
      // Admins can reject every proposed change via the structured
      // approval UI; the resulting `{ models: [] }` payload is a valid
      // no-op rather than an error. The execute() path early-returns
      // when entries is empty.
      const cap = new ApplyAuditChangesCapability();
      const result = cap.validate({ models: [] });
      expect('models' in result && result.models).toEqual([]);
    });

    it('rejects multi-model input when a model has empty changes', () => {
      const cap = new ApplyAuditChangesCapability();
      expect(() =>
        cap.validate({
          models: [{ model_id: 'model-1', changes: [] }],
        })
      ).toThrow(CapabilityValidationError);
    });

    it('accepts approval payload with no models key (no-op for shared payload)', () => {
      const cap = new ApplyAuditChangesCapability();
      const result = cap.validate({ newModels: [], deactivateModels: [] });
      expect('models' in result && result.models).toEqual([]);
    });

    it('accepts a wrapped approval envelope from approval-actions', () => {
      // `approval-actions.executeApproval` writes the trace entry's
      // output as `{ approved, notes, actor, approvalPayload }`.
      // `argsFrom: 'review_changes'` forwards that whole object to this
      // capability, so the unwrap preprocess must lift the payload's
      // `models` key to top-level before schema validation.
      const cap = new ApplyAuditChangesCapability();
      const result = cap.validate({
        approved: true,
        notes: 'Reviewed',
        actor: 'admin:user-1',
        approvalPayload: {
          models: [
            {
              model_id: 'model-1',
              changes: [makeChange({ field: 'tierRole' })],
            },
          ],
          newModels: [],
          deactivateModels: [],
        },
      });
      expect('models' in result && result.models).toHaveLength(1);
    });
  });

  describe('execute() — multi-model', () => {
    it('applies changes across multiple models', async () => {
      mockFindUnique
        .mockResolvedValueOnce(makeModel({ id: 'model-1', costEfficiency: 'medium' }))
        .mockResolvedValueOnce(
          makeModel({ id: 'model-2', tierRole: 'worker', name: 'GPT-4o-mini' })
        );
      mockUpdate.mockResolvedValue({});
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          models: [
            {
              model_id: 'model-1',
              changes: [
                makeChange({
                  field: 'costEfficiency',
                  currentValue: 'medium',
                  proposedValue: 'high',
                }),
              ],
            },
            {
              model_id: 'model-2',
              changes: [
                makeChange({
                  field: 'tierRole',
                  currentValue: 'worker',
                  proposedValue: 'infrastructure',
                }),
              ],
            },
          ],
        },
        context
      );

      expect(result.success).toBe(true);
      expect(result.data?.applied).toBe(2);
    });

    it('marks changes as invalid when a model in multi-model input is missing', async () => {
      mockFindUnique.mockResolvedValueOnce(null);
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          models: [{ model_id: 'missing-model', changes: [makeChange()] }],
        },
        context
      );

      expect(result.success).toBe(true);
      expect(result.data?.invalid).toBe(1);
      expect(result.data?.applied).toBe(0);
      expect(result.data?.changes[0].status).toBe('invalid');
      expect(result.data?.changes[0].reason).toContain('missing-model');
    });
  });

  describe('shared settings (§107 t-751)', () => {
    it('declares that it changes a shared setting, so the dispatcher refuses it outside the install org', () => {
      expect(new ApplyAuditChangesCapability().writesSharedSettings).toBe(true);
    });
  });

  describe('execute() — model not found', () => {
    it('marks all changes as invalid when model is not found', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(null);
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        { model_id: 'missing-model', changes: [makeChange()] },
        context
      );

      // Assert: returns success with all changes invalid
      expect(result.success).toBe(true);
      expect(result.data?.invalid).toBe(1);
      expect(result.data?.applied).toBe(0);
      expect(result.data?.changes[0].status).toBe('invalid');
      expect(result.data?.changes[0].reason).toContain('missing-model');
    });

    it('never calls prisma.aiProviderModel.update when model is not found', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(null);
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute({ model_id: 'missing-model', changes: [makeChange()] }, context);

      // Assert
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('execute() — happy path', () => {
    it('applies a valid change and returns applied=1', async () => {
      // Arrange: model field matches the change currentValue
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert
      expect(result.success).toBe(true);
      expect(result.data?.applied).toBe(1);
      expect(result.data?.skipped).toBe(0);
      expect(result.data?.invalid).toBe(0);
      expect(result.data?.modelId).toBe('model-1');
      expect(result.data?.modelName).toBe('GPT-4o');
    });

    it('records the applied change with status applied in the changes array', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert
      expect(result.data?.changes).toHaveLength(1);
      expect(result.data?.changes[0]).toMatchObject({
        field: 'costEfficiency',
        previousValue: 'medium',
        newValue: 'high',
        status: 'applied',
      });
    });

    it('calls prisma.aiProviderModel.update with the correct field, then sets isDefault=false in metadata write', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert: first update is the field change (no isDefault)
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'model-1' },
          data: expect.objectContaining({
            costEfficiency: 'high',
          }),
        })
      );
      // Assert: second update is metadata + isDefault batched together
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'model-1' },
          data: expect.objectContaining({
            isDefault: false,
          }),
        })
      );
    });

    it('returns skipFollowup=true in the result', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [makeChange()],
        },
        context
      );

      // Assert
      expect(result.skipFollowup).toBe(true);
    });
  });

  describe('execute() — skipped changes (value drift)', () => {
    it('skips a change when current DB value differs from the change.currentValue', async () => {
      // Arrange: model has costEfficiency='low', but change expects 'medium'
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'low' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert
      expect(result.success).toBe(true);
      expect(result.data?.skipped).toBe(1);
      expect(result.data?.applied).toBe(0);
      expect(result.data?.changes[0]).toMatchObject({
        field: 'costEfficiency',
        status: 'skipped',
      });
    });

    it('includes a descriptive reason for skipped changes', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'low' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [makeChange({ field: 'costEfficiency', currentValue: 'medium' })],
        },
        context
      );

      // Assert
      expect(result.data?.changes[0].reason).toMatch(/changed since audit/i);
    });

    it('does not call update for skipped changes', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'low' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [makeChange({ field: 'costEfficiency', currentValue: 'medium' })],
        },
        context
      );

      // Assert: no field-update calls (only the metadata write would fire, but skipped=0 applied)
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('execute() — concurrency and array-aware drift', () => {
    it('applies the change when DB and audit arrays differ only in element order', async () => {
      // `deploymentProfiles` is the one array-typed AUDITABLE_FIELD. The LLM
      // has no obligation to emit elements in a fixed order, so a string-wise
      // JSON comparison would produce a spurious "Field value changed since
      // audit" skip when the LLM emits `['sovereign','hosted']` against a DB
      // value of `['hosted','sovereign']`. The valuesEqual helper sorts both
      // sides before comparing.
      mockFindUnique.mockResolvedValue(makeModel({ deploymentProfiles: ['hosted', 'sovereign'] }));
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({
              field: 'deploymentProfiles',
              currentValue: ['sovereign', 'hosted'],
              proposedValue: ['hosted'],
            }),
          ],
        },
        context
      );

      expect(result.success).toBe(true);
      expect(result.data?.applied).toBe(1);
      expect(result.data?.skipped).toBe(0);
    });

    it('still detects genuine drift on array fields (different elements, not just different order)', async () => {
      mockFindUnique.mockResolvedValue(makeModel({ deploymentProfiles: ['hosted'] }));
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({
              field: 'deploymentProfiles',
              currentValue: ['hosted', 'sovereign'],
              proposedValue: ['sovereign'],
            }),
          ],
        },
        context
      );

      expect(result.data?.skipped).toBe(1);
      expect(result.data?.applied).toBe(0);
    });

    it('wraps each per-change read+update in a serializable transaction', async () => {
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // The transaction option object must request Serializable isolation,
      // otherwise concurrent admin edits between the read and the write
      // can be silently overwritten.
      expect(mockTransaction).toHaveBeenCalled();
      const lastCallOpts = mockTransaction.mock.calls.at(-1)?.[1];
      expect(lastCallOpts).toEqual(expect.objectContaining({ isolationLevel: 'Serializable' }));
    });

    it('catches a concurrent overwrite via the in-transaction re-read (not the stale outer snapshot)', async () => {
      // First findUnique (no longer called outside the transaction — kept
      // as a leading mock for clarity): the value the audit observed.
      // Second findUnique (inside the transaction): a CHANGED value, as
      // if an admin saved between when the audit ran and when this apply
      // step fired. The drift check uses the FRESH inner value and
      // correctly emits 'skipped' rather than the cached 'medium'.
      mockFindUnique.mockResolvedValueOnce(makeModel({ costEfficiency: 'low' }));
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      expect(result.data?.skipped).toBe(1);
      expect(result.data?.applied).toBe(0);
      // The skip reason quotes the actual fresh-read value, not the
      // (non-existent) outer snapshot.
      expect(result.data?.changes[0].reason).toContain('low');
      expect(result.data?.changes[0].previousValue).toBe('low');
    });
  });

  describe('execute() — invalid changes (schema validation failure)', () => {
    it('marks a change as invalid when the proposed value fails updateProviderModelSchema', async () => {
      // Arrange: 'tierRole' expects specific enum values; 'not-a-real-tier' is invalid
      mockFindUnique.mockResolvedValue(makeModel({ tierRole: 'reasoning' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            {
              field: 'tierRole',
              currentValue: 'reasoning',
              proposedValue: 'not-a-real-tier',
              reason: 'Changing tier',
              confidence: 'high',
            },
          ],
        },
        context
      );

      // Assert
      expect(result.success).toBe(true);
      expect(result.data?.invalid).toBe(1);
      expect(result.data?.applied).toBe(0);
      expect(result.data?.changes[0]).toMatchObject({
        field: 'tierRole',
        status: 'invalid',
      });
    });

    it('includes a non-empty reason string for invalid changes', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ tierRole: 'reasoning' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            {
              field: 'tierRole',
              currentValue: 'reasoning',
              proposedValue: 'not-a-real-tier',
              reason: 'Changing tier',
              confidence: 'medium',
            },
          ],
        },
        context
      );

      // Assert
      expect(result.data?.changes[0].reason?.length).toBeGreaterThan(0);
    });

    it('does not call update for invalid changes', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ tierRole: 'reasoning' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            {
              field: 'tierRole',
              currentValue: 'reasoning',
              proposedValue: 'bad-value',
              reason: 'Reason',
              confidence: 'low',
            },
          ],
        },
        context
      );

      // Assert
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('execute() — DB update failure', () => {
    it('marks a change as invalid when prisma.update throws', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      // First update (field write) throws; metadata write is never reached
      mockUpdate.mockRejectedValue(new Error('DB connection lost'));
      const cap = new ApplyAuditChangesCapability();

      // Act
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert
      expect(result.success).toBe(true);
      expect(result.data?.invalid).toBe(1);
      expect(result.data?.changes[0].status).toBe('invalid');
      expect(result.data?.changes[0].reason).toMatch(/DB connection lost/);
    });
  });

  describe('execute() — serializable clash (t-1171)', () => {
    /** Prisma's own form of a SERIALIZABLE clash. */
    const p2034 = () =>
      new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict', {
        code: 'P2034',
        clientVersion: '7.10.1',
      });

    /** The pg driver adapter's unmapped form, built by shape. */
    const adapterConflict = () => {
      const error = new Error('TransactionWriteConflict', {
        cause: { kind: 'TransactionWriteConflict' },
      });
      error.name = 'DriverAdapterError';
      return error;
    };

    const input = {
      model_id: 'model-1',
      changes: [
        makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
      ],
    };

    it('retries a clash and applies the change once the retry commits', async () => {
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      mockTransaction.mockRejectedValueOnce(p2034());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(input, context);

      expect(mockTransaction).toHaveBeenCalledTimes(2);
      expect(result.data?.changes[0]).toMatchObject({ status: 'applied', newValue: 'high' });
      expect(result.data?.invalid).toBe(0);
    });

    it("retries the pg adapter's TransactionWriteConflict the same way", async () => {
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      mockTransaction.mockRejectedValueOnce(adapterConflict());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(input, context);

      expect(mockTransaction).toHaveBeenCalledTimes(2);
      expect(result.data?.changes[0].status).toBe('applied');
    });

    it('reports the change as failed once every attempt has clashed', async () => {
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      mockTransaction
        .mockRejectedValueOnce(p2034())
        .mockRejectedValueOnce(p2034())
        .mockRejectedValueOnce(p2034());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(input, context);

      expect(mockTransaction).toHaveBeenCalledTimes(3);
      expect(result.data?.changes[0].status).toBe('invalid');
      expect(result.data?.changes[0].reason).toMatch(/^Database update failed: .*write conflict/);
    });

    it('does not retry an error that is not a clash', async () => {
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      mockUpdate.mockRejectedValue(new Error('DB connection lost'));
      const cap = new ApplyAuditChangesCapability();

      await cap.execute(input, context);

      expect(mockTransaction).toHaveBeenCalledTimes(1);
    });

    it('merges audit metadata from the attempt that committed, not from a clashed one', async () => {
      // Attempt 1 reads the metadata another apply is about to replace, then
      // clashes with it; attempt 2 reads that apply's metadata. Merging the
      // first snapshot would overwrite the other apply's lastAudit.
      mockFindUnique
        .mockResolvedValueOnce(
          makeModel({ costEfficiency: 'medium', metadata: { note: 'stale', lastAudit: 'M0' } })
        )
        .mockResolvedValue(
          makeModel({ costEfficiency: 'medium', metadata: { note: 'kept', lastAudit: 'M1' } })
        );
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (cb: (tx: typeof prisma) => Promise<unknown>) => {
          await cb(prisma);
          throw p2034();
        }
      );
      const cap = new ApplyAuditChangesCapability();

      await cap.execute(input, context);

      const metadataWrite = mockUpdate.mock.calls
        .map(([args]) => (args as { data: Record<string, unknown> }).data)
        .find((data) => 'metadata' in data);
      expect(metadataWrite?.metadata).toMatchObject({ note: 'kept' });
    });

    it('reports drift from the attempt that committed, not from a clashed one', async () => {
      // The price pair is one unit. Attempt 1 reads the input price drifted,
      // then clashes at commit; attempt 2 reads only the output price drifted.
      // The input price's stale drift must not survive into the report.
      mockFindUnique
        .mockResolvedValueOnce(
          makeModel({ inputCostPerMillionTokens: 9, outputCostPerMillionTokens: 10 })
        )
        .mockResolvedValue(
          makeModel({ inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 11 })
        );
      // The first attempt runs its reads, then fails at commit.
      vi.mocked(prisma.$transaction).mockImplementationOnce(
        async (cb: (tx: typeof prisma) => Promise<unknown>) => {
          await cb(prisma);
          throw p2034();
        }
      );
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'inputCostPerMillionTokens', currentValue: 2, proposedValue: 3 }),
            makeChange({
              field: 'outputCostPerMillionTokens',
              currentValue: 10,
              proposedValue: 12,
            }),
          ],
        },
        context
      );

      expect(mockTransaction).toHaveBeenCalledTimes(2);
      const byField = Object.fromEntries(
        (result.data?.changes ?? []).map((c) => [c.field, c.reason])
      );
      expect(byField.outputCostPerMillionTokens).toBe(
        'Field value changed since audit (expected 10, found 11)'
      );
      expect(byField.inputCostPerMillionTokens).toBe(
        'Not applied: its paired field changed since audit'
      );
    });
  });

  describe('execute() — invalidateModelCache', () => {
    it('calls invalidateModelCache after at least one change is applied', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert
      expect(mockInvalidateModelCache).toHaveBeenCalledTimes(1);
    });

    it('does NOT call invalidateModelCache when all changes are skipped', async () => {
      // Arrange: value drifted — all changes will be skipped
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'low' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [makeChange({ field: 'costEfficiency', currentValue: 'medium' })],
        },
        context
      );

      // Assert
      expect(mockInvalidateModelCache).not.toHaveBeenCalled();
    });

    it('does NOT call invalidateModelCache when all changes are invalid', async () => {
      // Arrange: proposed value fails schema
      mockFindUnique.mockResolvedValue(makeModel({ tierRole: 'reasoning' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            {
              field: 'tierRole',
              currentValue: 'reasoning',
              proposedValue: 'bad-value',
              reason: 'Reason',
              confidence: 'low',
            },
          ],
        },
        context
      );

      // Assert
      expect(mockInvalidateModelCache).not.toHaveBeenCalled();
    });
  });

  describe('execute() — audit metadata', () => {
    it('writes lastAudit metadata to the model after applying changes', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium', metadata: null }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert: second update call writes the metadata
      expect(mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'model-1' },
          data: expect.objectContaining({
            metadata: expect.objectContaining({
              lastAudit: expect.objectContaining({
                agentId: 'a1',
                changesApplied: 1,
                changesSkipped: 0,
                changesInvalid: 0,
              }),
            }),
          }),
        })
      );
    });

    it('merges lastAudit into existing metadata without overwriting other keys', async () => {
      // Arrange: model already has metadata with a custom key
      mockFindUnique.mockResolvedValue(
        makeModel({
          costEfficiency: 'medium',
          metadata: { customKey: 'preserved' },
        })
      );
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert: the metadata update includes the existing key
      // mockUpdate.mock.calls is any[][] — cast to unknown first to avoid strict tuple errors
      const allCalls = mockUpdate.mock.calls as unknown as Array<
        [{ data: { metadata?: Record<string, unknown> } }]
      >;
      const metadataUpdateCall = allCalls.find((call) => call[0]?.data?.metadata !== undefined);
      expect(metadataUpdateCall).toBeDefined();
      expect(metadataUpdateCall![0].data.metadata).toMatchObject({
        customKey: 'preserved',
        lastAudit: expect.objectContaining({ agentId: 'a1' }),
      });
    });

    it('includes a timestamp string in lastAudit metadata', async () => {
      // Arrange
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
          ],
        },
        context
      );

      // Assert
      const allCalls = mockUpdate.mock.calls as unknown as Array<
        [{ data: { metadata?: Record<string, unknown> } }]
      >;
      const metadataUpdateCall = allCalls.find((call) => call[0]?.data?.metadata !== undefined);
      const lastAudit = (
        metadataUpdateCall![0].data.metadata as { lastAudit: { timestamp: string } }
      ).lastAudit;
      expect(typeof lastAudit.timestamp).toBe('string');
      expect(lastAudit.timestamp.length).toBeGreaterThan(0);
    });

    it('does NOT write audit metadata when applied=0', async () => {
      // Arrange: value has drifted — nothing applied
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'low' }));
      const cap = new ApplyAuditChangesCapability();

      // Act
      await cap.execute(
        {
          model_id: 'model-1',
          changes: [makeChange({ field: 'costEfficiency', currentValue: 'medium' })],
        },
        context
      );

      // Assert: no update calls at all (no field write, no metadata write)
      expect(mockUpdate).not.toHaveBeenCalled();
    });
  });

  describe('execute() — paired price changes (t-774)', () => {
    const IN = 'inputCostPerMillionTokens' as AuditableField;
    const OUT = 'outputCostPerMillionTokens' as AuditableField;

    function priceChanges(
      inProposed: unknown = 3,
      outProposed: unknown = 15,
      inCurrent: unknown = 2.5,
      outCurrent: unknown = 10
    ) {
      return [
        makeChange({ field: IN, currentValue: inCurrent, proposedValue: inProposed }),
        makeChange({ field: OUT, currentValue: outCurrent, proposedValue: outProposed }),
      ];
    }

    /** All writes to the price-bearing `data` objects (excludes metadata write). */
    function priceWrites() {
      return mockUpdate.mock.calls
        .map((c) => (c[0] as { data: Record<string, unknown> }).data)
        .filter((d) => IN in d || OUT in d);
    }

    const modelWithPrices = () =>
      makeModel({ inputCostPerMillionTokens: 2.5, outputCostPerMillionTokens: 10 });

    it('writes both prices in ONE update inside one transaction', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute({ model_id: 'model-1', changes: priceChanges() }, context);

      expect(result.data?.applied).toBe(2);
      expect(priceWrites()).toEqual([
        { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 },
      ]);
      // one transaction for the pair
      expect(mockTransaction).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['input cleared, output set', null, 5],
      ['input set, output cleared', 5, null],
    ])(
      'refuses a pair that would leave half a price (%s), writing nothing',
      async (_label, inProposed, outProposed) => {
        mockFindUnique.mockResolvedValue(modelWithPrices());
        const cap = new ApplyAuditChangesCapability();

        const result = await cap.execute(
          { model_id: 'model-1', changes: priceChanges(inProposed, outProposed) },
          context
        );

        expect(result.data?.invalid).toBe(2);
        expect(result.data?.changes.map((c) => c.reason)).toEqual([
          'Set the input and output prices together, or neither',
          'Set the input and output prices together, or neither',
        ]);
        expect(priceWrites()).toEqual([]);
        expect(mockTransaction).not.toHaveBeenCalled();
      }
    );

    it('treats a numeric-string currentValue as matching the stored number, not drift', async () => {
      // A model may write `"currentValue": "2.5"`; the row holds 2.5.
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: priceChanges(3, 15, '2.5', '10') },
        context
      );

      expect(result.data?.applied).toBe(2);
      expect(priceWrites()).toEqual([
        { inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 },
      ]);
    });

    it('clears both prices together', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: priceChanges(null, null) },
        context
      );

      expect(result.data?.applied).toBe(2);
      expect(priceWrites()).toEqual([
        { inputCostPerMillionTokens: null, outputCostPerMillionTokens: null },
      ]);
    });

    it('reads numeric-string prices (edited on the approval screen) as numbers', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: priceChanges('3.5', ' 16 ') },
        context
      );

      expect(result.data?.applied).toBe(2);
      expect(priceWrites()).toEqual([
        { inputCostPerMillionTokens: 3.5, outputCostPerMillionTokens: 16 },
      ]);
    });

    it('reports a lone price change as invalid "apply as a pair" and writes nothing', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: [priceChanges()[0]] },
        context
      );

      expect(result.data?.invalid).toBe(1);
      expect(result.data?.applied).toBe(0);
      expect(result.data?.changes[0].reason).toContain('apply as a pair');
      expect(mockUpdate).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    });

    it('reports a price field given twice as invalid and writes nothing for it', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();
      const [a] = priceChanges();

      const result = await cap.execute({ model_id: 'model-1', changes: [a, a] }, context);

      expect(result.data?.invalid).toBe(2);
      expect(result.data?.changes.every((c) => c.reason?.includes('apply as a pair'))).toBe(true);
      expect(priceWrites()).toHaveLength(0);
    });

    it('still applies non-price changes when the price changes are unpaired', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: [priceChanges()[0], makeChange()] },
        context
      );

      expect(result.data?.applied).toBe(1);
      expect(result.data?.invalid).toBe(1);
      expect(mockUpdate).toHaveBeenCalledWith({
        where: { id: 'model-1' },
        data: { costEfficiency: 'high' },
      });
      expect(priceWrites()).toHaveLength(0);
    });

    it('skips BOTH prices when only one has drifted, writing nothing', async () => {
      // output price changed in the DB since the audit
      mockFindUnique.mockResolvedValue(
        makeModel({ inputCostPerMillionTokens: 2.5, outputCostPerMillionTokens: 12 })
      );
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute({ model_id: 'model-1', changes: priceChanges() }, context);

      expect(result.data?.skipped).toBe(2);
      expect(result.data?.applied).toBe(0);
      const byField = Object.fromEntries(result.data!.changes.map((c) => [c.field, c]));
      expect(byField[OUT].reason).toContain('Field value changed since audit');
      expect(byField[IN].reason).toContain('its paired field changed since audit');
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('marks both invalid and writes nothing when one price fails validation', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: priceChanges(3, -1) },
        context
      );

      expect(result.data?.invalid).toBe(2);
      const byField = Object.fromEntries(result.data!.changes.map((c) => [c.field, c]));
      expect(byField[IN].reason).toContain('its paired change is invalid');
      expect(byField[OUT].reason).not.toContain('its paired change is invalid');
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects a price above 10000', async () => {
      mockFindUnique.mockResolvedValue(modelWithPrices());
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        { model_id: 'model-1', changes: priceChanges(10001, 15) },
        context
      );

      expect(result.data?.invalid).toBe(2);
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('coerces a numeric-string dimensions value', async () => {
      mockFindUnique.mockResolvedValue(makeModel({ dimensions: 1536 }));
      const cap = new ApplyAuditChangesCapability();

      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [makeChange({ field: 'dimensions', currentValue: 1536, proposedValue: '3072' })],
        },
        context
      );

      expect(result.data?.applied).toBe(1);
      expect(mockUpdate).toHaveBeenCalledWith({
        where: { id: 'model-1' },
        data: { dimensions: 3072 },
      });
    });
  });

  describe('execute() — mixed changes', () => {
    it('correctly tallies applied, skipped, and invalid across multiple changes', async () => {
      // Arrange: model has costEfficiency='medium', name='GPT-4o'
      // The model fixture has isActive=undefined, so we only set what we need.
      mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'medium' }));
      mockUpdate.mockResolvedValue({});
      const cap = new ApplyAuditChangesCapability();

      // Act:
      //   1. Applied  — costEfficiency matches currentValue='medium' → schema OK → applied
      //   2. Skipped  — costEfficiency currentValue='low' does not match model's 'medium' → skipped
      //   3. Invalid  — costEfficiency proposedValue='not-a-valid-rating' → schema fail → invalid
      const result = await cap.execute(
        {
          model_id: 'model-1',
          changes: [
            // Applied: current value matches, proposed value is valid
            makeChange({ field: 'costEfficiency', currentValue: 'medium', proposedValue: 'high' }),
            // Skipped: change expected 'low' but model has 'medium' (drifted)
            makeChange({ field: 'costEfficiency', currentValue: 'low', proposedValue: 'none' }),
            // Invalid: 'not-a-valid-rating' is not in ratingLevelSchema
            makeChange({
              field: 'costEfficiency',
              currentValue: 'medium',
              proposedValue: 'not-a-valid-rating',
            }),
          ],
        },
        context
      );

      // Assert
      expect(result.success).toBe(true);
      expect(result.data?.applied).toBe(1);
      expect(result.data?.skipped).toBe(1);
      expect(result.data?.invalid).toBe(1);
      expect(result.data?.changes).toHaveLength(3);
    });
  });
});

// ---------------------------------------------------------------------------
// Admin audit log (§136 t-1064)
// ---------------------------------------------------------------------------

describe('ApplyAuditChangesCapability — admin audit log (§136 t-1064)', () => {
  const mockLogAdminAction = vi.mocked(logAdminAction);

  it('writes one row per model naming each applied field, a price pair included', async () => {
    mockFindUnique.mockResolvedValue(
      makeModel({ inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 })
    );
    const cap = new ApplyAuditChangesCapability();

    await cap.execute(
      cap.validate({
        model_id: 'model-1',
        changes: [
          makeChange(),
          makeChange({ field: 'inputCostPerMillionTokens', currentValue: 3, proposedValue: 4 }),
          makeChange({ field: 'outputCostPerMillionTokens', currentValue: 15, proposedValue: 20 }),
        ],
      }),
      { ...context, workflowExecutionId: 'exec-1' }
    );

    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction).toHaveBeenCalledWith({
      userId: 'u1',
      action: 'provider_model.update',
      entityType: 'provider_model',
      entityId: 'model-1',
      entityName: 'GPT-4o',
      changes: {
        costEfficiency: { from: 'medium', to: 'high' },
        inputCostPerMillionTokens: { from: 3, to: 4 },
        outputCostPerMillionTokens: { from: 15, to: 20 },
      },
      metadata: { source: 'model_audit', workflowExecutionId: 'exec-1' },
    });
  });

  it('logs a price the analyser wrote as a string as the number it is, not redacted', async () => {
    mockFindUnique.mockResolvedValue(
      makeModel({ inputCostPerMillionTokens: 3, outputCostPerMillionTokens: 15 })
    );
    const cap = new ApplyAuditChangesCapability();

    await cap.execute(
      cap.validate({
        model_id: 'model-1',
        changes: [
          makeChange({ field: 'inputCostPerMillionTokens', currentValue: '3', proposedValue: 4 }),
          makeChange({
            field: 'outputCostPerMillionTokens',
            currentValue: '15',
            proposedValue: 20,
          }),
        ],
      }),
      context
    );

    expect(mockLogAdminAction.mock.calls[0][0].changes).toEqual({
      inputCostPerMillionTokens: { from: 3, to: 4 },
      outputCostPerMillionTokens: { from: 15, to: 20 },
    });
  });

  it('logs an embed visitor as no user, so the audit row is not lost to its foreign key', async () => {
    mockFindUnique.mockResolvedValue(makeModel());
    const cap = new ApplyAuditChangesCapability();

    await cap.execute(cap.validate({ model_id: 'model-1', changes: [makeChange()] }), {
      ...context,
      userId: 'embed_visitor-1',
    });

    expect(mockLogAdminAction.mock.calls[0][0].userId).toBeNull();
  });

  it('leaves a change skipped for drift out of the row', async () => {
    // The row moved on: costEfficiency is no longer what the audit saw.
    mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'none' }));
    const cap = new ApplyAuditChangesCapability();

    await cap.execute(
      cap.validate({
        model_id: 'model-1',
        changes: [
          makeChange(),
          makeChange({ field: 'latency', currentValue: undefined, proposedValue: 'fast' }),
        ],
      }),
      context
    );

    expect(mockLogAdminAction).toHaveBeenCalledTimes(1);
    expect(mockLogAdminAction.mock.calls[0][0].changes).toEqual({
      latency: { from: undefined, to: 'fast' },
    });
  });

  it('writes no row when nothing was applied', async () => {
    mockFindUnique.mockResolvedValue(makeModel({ costEfficiency: 'none' }));
    const cap = new ApplyAuditChangesCapability();

    await cap.execute(cap.validate({ model_id: 'model-1', changes: [makeChange()] }), context);

    expect(mockLogAdminAction).not.toHaveBeenCalled();
  });
});
