/**
 * The embedding model switch: its states, the shapes the API answers with,
 * and the refusal every part of it throws (§132 t-1252).
 *
 * The shapes are fixed by the agreed design ("Core: the API") so the screens
 * (t-1254) and the cut-over (t-1253) can be built beside this module. See
 * `.context/orchestration/embedding-switch.md`.
 */

import { APIError } from '@/lib/api/errors';

/**
 * Where a switch is. `embedding` re-embeds beside the old vectors; `ready`
 * once every org is finished or has only failed documents left; `switching`
 * while the cut-over moves the new vectors across (t-1253); `done` after it;
 * `cancelled` when an admin cancelled before the cut-over.
 */
export const SWITCH_STATES = ['embedding', 'ready', 'switching', 'done', 'cancelled'] as const;
export type EmbeddingSwitchState = (typeof SWITCH_STATES)[number];

/** States in which a switch holds the install: no other may start. */
export const RUNNING_STATES: readonly EmbeddingSwitchState[] = ['embedding', 'ready', 'switching'];

/** States in which the re-embedding job works, and cancel is allowed. */
export const REEMBEDDING_STATES: readonly EmbeddingSwitchState[] = ['embedding', 'ready'];

/** One org's progress, as `ai_embedding_switch_org.state` records it. */
export type EmbeddingSwitchOrgState = 'embedding' | 'ready';

/** A model, as the API names it: the id rows record, its provider's slug, its width. */
export interface EmbeddingModelRef {
  modelId: string;
  provider: string;
  dimensions: number;
}

/** A model the admin could switch to, and why not when they cannot. */
export interface EmbeddingSwitchCandidate extends EmbeddingModelRef {
  selectable: boolean;
  whyNot: string | null;
}

/** A failed document in an org's progress. */
export interface EmbeddingSwitchFailedDocument {
  documentId: string;
  name: string;
  reason: string;
}

/** One org's part of a {@link EmbeddingSwitchRun}. `orgId` and `name` are null for documents of no org. */
export interface EmbeddingSwitchRunOrg {
  orgId: string | null;
  name: string | null;
  documentsDone: number;
  documentsTotal: number;
  state: EmbeddingSwitchOrgState;
  costUsd: number;
  failed: EmbeddingSwitchFailedDocument[];
}

/** The `Run` the design fixes: one answer carries every org, so a screen makes no call per row. */
export interface EmbeddingSwitchRun {
  id: string;
  state: EmbeddingSwitchState;
  fromModelId: string;
  toModelId: string;
  startedAt: string;
  startedBy: { id: string; name: string } | null;
  chunksDone: number;
  chunksTotal: number;
  costUsd: number;
  /** How many documents are recorded as failed, across every org. */
  failedDocuments: number;
  orgs: EmbeddingSwitchRunOrg[];
  switchedAt: string | null;
}

/** `GET .../embeddings/switch`. */
export interface EmbeddingSwitchView {
  current: EmbeddingModelRef | null;
  run: EmbeddingSwitchRun | null;
  candidates: EmbeddingSwitchCandidate[];
}

/** `POST .../embeddings/switch/estimate`. `estimatedCostUsd` is null for a model with no list price. */
export interface EmbeddingSwitchEstimate {
  chunks: number;
  orgs: number;
  estimatedCostUsd: number | null;
  local: boolean;
}

export type EmbeddingSwitchErrorCode =
  | 'SWITCH_RUNNING'
  | 'SWITCH_NOT_FOUND'
  | 'SWITCH_NOT_CANCELLABLE'
  | 'MODEL_NOT_ACTIVE'
  | 'MODEL_AMBIGUOUS'
  | 'MODEL_IN_USE'
  | 'EMBEDDING_WIDTH_NOT_INDEXED'
  | 'NO_CURRENT_MODEL'
  | 'EMBEDDING_SWITCH_REQUIRED';

const STATUS_FOR: Record<EmbeddingSwitchErrorCode, number> = {
  SWITCH_RUNNING: 409,
  SWITCH_NOT_FOUND: 404,
  SWITCH_NOT_CANCELLABLE: 409,
  MODEL_NOT_ACTIVE: 422,
  MODEL_AMBIGUOUS: 422,
  MODEL_IN_USE: 422,
  EMBEDDING_WIDTH_NOT_INDEXED: 422,
  NO_CURRENT_MODEL: 422,
  EMBEDDING_SWITCH_REQUIRED: 409,
};

/**
 * A refused switch action. An `APIError`, so a route that lets it propagate
 * answers with its status and `code` through the guard's error handler, and
 * a client branches on the code rather than the words.
 */
export class EmbeddingSwitchError extends APIError {
  declare readonly code: EmbeddingSwitchErrorCode;

  constructor(code: EmbeddingSwitchErrorCode, message: string, details?: Record<string, unknown>) {
    super(message, code, STATUS_FOR[code], details);
    this.name = 'EmbeddingSwitchError';
  }
}
