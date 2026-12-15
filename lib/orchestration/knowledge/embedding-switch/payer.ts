/**
 * Who pays for re-embedding an org's chunks during a switch (§132 t-1252).
 *
 * **The app's one place to change it.** Ruling 2 (2026-12-15): the operator
 * pays. The cost of each org's re-embedding is still recorded per org, on its
 * progress row (`costUsd`) and on the cost row's metadata, but the cost row
 * carries no org, so it is not charged to the org's prepaid balance and not
 * counted against its monthly cap. An app that wants an org to pay for its own
 * re-embedding changes this function to answer `'org'` for it: the cost row is
 * then written in the org, charged and capped like any other call of its own.
 *
 * Asked once per org per job run. Not a registered seam: editing this file is
 * the change, and in a fork it is a divergence-ledger row
 * (`.context/orchestration/embedding-switch.md`, "What an app changes").
 */

/** Who a switch's re-embedding spend belongs to. */
export type EmbeddingSwitchPayer = 'operator' | 'org';

/** What the decision is asked about. */
export interface EmbeddingSwitchPayerQuery {
  /** The org whose chunks are re-embedded; null for documents of no org, which only the operator can pay for. */
  orgId: string | null;
  /** The switch, by id. */
  switchId: string;
  /** The model the chunks are re-embedded with. */
  toModelId: string;
}

/**
 * Who pays for one org's re-embedding. Core's answer is the operator, for
 * every org. An `'org'` answer for documents of no org is read as the
 * operator's: there is no org to charge.
 */
export function whoPaysForEmbeddingSwitch(_query: EmbeddingSwitchPayerQuery): EmbeddingSwitchPayer {
  return 'operator';
}
