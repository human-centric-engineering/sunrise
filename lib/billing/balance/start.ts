/**
 * Whether new work may start (§144 t-1216,
 * `.context/billing/prepaid-balances.md#the-reserve-check`).
 *
 * {@link mayStartWork} answers, for an app and for the places that start
 * work, the question the spend gate answers for one call: the global monthly
 * cap, the org's monthly cap, then the org's prepaid balance against the
 * app's reserve. Both limits apply (owner ruling, 2026-12-06), and the first
 * reached is the one named. Inside work already admitted the balance is not
 * asked (work that is running is never stopped by it); the monthly caps are,
 * as the gate asks them of every call.
 *
 * A start point asks it, and on `allowed` wraps the work as admitted
 * (`withAdmittedWork`), so the work's later calls are not held to the balance.
 */

import { balanceShortfall } from '@/lib/billing/balance/gate';
import { SPEND_CAP_CODES } from '@/lib/orchestration/llm/provider';
import {
  globalCapStateOrSkip,
  orgCapStateOrSkip,
  type SpendCap,
} from '@/lib/orchestration/llm/spend-caps';

/** What {@link mayStartWork} answers. */
export type StartWorkAnswer =
  | { allowed: true }
  | {
      allowed: false;
      /** The limit reached first: `global`, `org` or `balance`. */
      cap: Exclude<SpendCap, 'agent'>;
      /** The code a refusal carries (`SPEND_CAP_CODES`), for the error registry. */
      code: (typeof SPEND_CAP_CODES)[Exclude<SpendCap, 'agent'>];
    };

/**
 * Whether `orgId` may start new paid AI work now. `ownKey`: the work runs on
 * the org's own key, which no monthly cap holds and the balance holds only
 * when the app charges an own-key fee. Never throws: a limit that cannot be
 * read is skipped, as the gate skips it.
 */
export async function mayStartWork(
  orgId: string | null,
  options: { ownKey?: boolean } = {}
): Promise<StartWorkAnswer> {
  if (!options.ownKey) {
    const [global, org] = await Promise.all([
      globalCapStateOrSkip({ mayStartWork: true }),
      orgCapStateOrSkip(orgId, { mayStartWork: true }),
    ]);
    if (global?.exceeded) return { allowed: false, cap: 'global', code: SPEND_CAP_CODES.global };
    if (org?.exceeded) return { allowed: false, cap: 'org', code: SPEND_CAP_CODES.org };
  }
  const short = await balanceShortfall(orgId, options);
  if (short) return { allowed: false, cap: 'balance', code: SPEND_CAP_CODES.balance };
  return { allowed: true };
}
