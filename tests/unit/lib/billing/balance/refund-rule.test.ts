/**
 * The refund rule's answers and Sunrise's defaults (§144 t-1239): a refund
 * waits for a person, a lost dispute removes the pack's credits less what was
 * already removed, below zero; and a rule's answer is checked before it is
 * applied.
 *
 * @see lib/billing/balance/refund-rule.ts
 */
import { describe, expect, it } from 'vitest';

import {
  checkDecision,
  defaultRefundDecision,
  isRemovalReach,
  REMOVAL_REACHES,
  type RefundFacts,
} from '@/lib/billing/balance/refund-rule';

const M = 1_000_000n;

function facts(over: Partial<RefundFacts> = {}): RefundFacts {
  return {
    recordId: 'rev_1',
    orgId: 'org_1',
    paymentId: 'pay_1',
    packKey: 'starter',
    kind: 'refund',
    currency: 'gbp',
    paidMinor: 4000n,
    refundedMinor: 2000n,
    amountMinor: 2000n,
    reason: null,
    note: null,
    credits: {
      packMicros: 500n * M,
      unusedMicros: 300n * M,
      usedMicros: 200n * M,
      expiredMicros: 0n,
      removedMicros: 0n,
      removableMicros: 500n * M,
    },
    ...over,
  };
}

describe('defaultRefundDecision', () => {
  it('leaves a refund for a person, whatever its credits', () => {
    expect(defaultRefundDecision(facts())).toEqual({ action: 'ask' });
    expect(
      defaultRefundDecision(facts({ credits: { ...facts().credits, usedMicros: 0n } }))
    ).toEqual({ action: 'ask' });
  });

  it('removes a lost dispute’s pack less what was already removed, below zero', () => {
    const decision = defaultRefundDecision(
      facts({ kind: 'dispute', credits: { ...facts().credits, removedMicros: 120n * M } })
    );
    expect(decision).toEqual({
      action: 'remove',
      micros: 380n * M,
      reach: 'below_zero',
      reason: 'lost dispute (Sunrise default)',
    });
  });
});

describe('checkDecision', () => {
  it.each([
    [{ action: 'ask' }, { action: 'ask' }],
    [{ action: 'ask', reason: 'ignored' }, { action: 'ask' }],
    [{ action: 'keep' }, { action: 'keep' }],
    [
      { action: 'keep', reason: 'goodwill' },
      { action: 'keep', reason: 'goodwill' },
    ],
    [
      { action: 'remove', micros: 3n, reach: 'pack' },
      { action: 'remove', micros: 3n, reach: 'pack' },
    ],
    // Removing nothing is keeping, as staff and decideRefund() name it.
    [
      { action: 'remove', micros: 0n, reach: 'balance', reason: 'r' },
      { action: 'keep', reason: 'r' },
    ],
    // A blank reason is no reason; one with spaces around it is trimmed.
    [{ action: 'keep', reason: '   ' }, { action: 'keep' }],
    [
      { action: 'remove', micros: 2n, reach: 'pack', reason: ' unused ' },
      { action: 'remove', micros: 2n, reach: 'pack', reason: 'unused' },
    ],
  ])('keeps a well-formed answer (case %#)', (answer, expected) => {
    expect(checkDecision(answer)).toEqual(expected);
  });

  it.each([
    ['nothing', undefined],
    ['a string', 'remove'],
    ['a list', [{ action: 'ask' }]],
    ['an unknown action', { action: 'refund' }],
    ['a number of micros', { action: 'remove', micros: 3, reach: 'pack' }],
    ['negative micros', { action: 'remove', micros: -1n, reach: 'pack' }],
    ['an unknown reach', { action: 'remove', micros: 1n, reach: 'everything' }],
    ['a reason that is not text', { action: 'keep', reason: 7 }],
    ['a reason too long', { action: 'keep', reason: 'x'.repeat(501) }],
  ])('refuses %s', (_label, answer) => {
    expect(checkDecision(answer)).toBeNull();
  });
});

describe('isRemovalReach', () => {
  it('knows the three reaches and nothing else', () => {
    expect(REMOVAL_REACHES).toEqual(['pack', 'balance', 'below_zero']);
    for (const reach of REMOVAL_REACHES) expect(isRemovalReach(reach)).toBe(true);
    expect(isRemovalReach('PACK')).toBe(false);
    expect(isRemovalReach(1)).toBe(false);
  });
});
