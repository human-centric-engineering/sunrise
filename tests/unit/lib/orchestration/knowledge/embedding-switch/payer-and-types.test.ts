/**
 * Unit Tests: the who-pays default and the switch's refusal (§132 t-1252)
 *
 * The default is the operator, for every org and for documents of no org
 * (ruling 2); every refusal code has the status the API section fixes.
 */
import { describe, it, expect } from 'vitest';

import { whoPaysForEmbeddingSwitch } from '@/lib/orchestration/knowledge/embedding-switch/payer';
import {
  EmbeddingSwitchError,
  REEMBEDDING_STATES,
  RUNNING_STATES,
  SWITCH_STATES,
} from '@/lib/orchestration/knowledge/embedding-switch/types';
import { APIError } from '@/lib/api/errors';

describe('whoPaysForEmbeddingSwitch', () => {
  it.each(['org_a', null])('answers the operator for %s', (orgId) => {
    expect(whoPaysForEmbeddingSwitch({ orgId, switchId: 's', toModelId: 'm' })).toBe('operator');
  });
});

describe('EmbeddingSwitchError', () => {
  it.each([
    ['SWITCH_RUNNING', 409],
    ['SWITCH_NOT_FOUND', 404],
    ['SWITCH_NOT_CANCELLABLE', 409],
    ['MODEL_NOT_ACTIVE', 422],
    ['MODEL_AMBIGUOUS', 422],
    ['MODEL_IN_USE', 422],
    ['EMBEDDING_WIDTH_NOT_INDEXED', 422],
    ['NO_CURRENT_MODEL', 422],
    ['EMBEDDING_SWITCH_REQUIRED', 409],
  ] as const)('%s answers %i, as an APIError carrying its code and details', (code, status) => {
    const err = new EmbeddingSwitchError(code, 'words', { a: 1 });

    expect(err).toBeInstanceOf(APIError);
    expect(err.status).toBe(status);
    expect(err.code).toBe(code);
    expect(err.details).toEqual({ a: 1 });
    expect(err.name).toBe('EmbeddingSwitchError');
  });
});

describe('the states', () => {
  it('runs in embedding, ready and switching, and re-embeds (and cancels) before switching only', () => {
    expect(SWITCH_STATES).toEqual(['embedding', 'ready', 'switching', 'done', 'cancelled']);
    expect(RUNNING_STATES).toEqual(['embedding', 'ready', 'switching']);
    expect(REEMBEDDING_STATES).toEqual(['embedding', 'ready']);
  });
});
