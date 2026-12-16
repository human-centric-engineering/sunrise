/**
 * What an org's balance held when it was erased (§144 t-1216,
 * `.context/billing/prepaid-balances.md#privacy-export-and-erasure`).
 *
 * Erasing an org with a positive balance does not refund it: that is a
 * commercial act for the operator, made at the provider. The erasure's audit
 * row records the balance and the value of its unspent lots at that moment,
 * so the operator can. The lots and the ledger themselves are kept, detached
 * (SetNull), and the account cascades.
 */

import { prisma } from '@/lib/db/client';
import { runAsOrg } from '@/lib/tenancy/context';

/** The org's balance at erasure, for the `org.erase` audit row; null when it has no account. */
export interface BalanceAtErasure {
  /** The counter, in micros, as a decimal string. */
  balanceMicros: string;
  /** Lots with something left. */
  unspentLots: number;
  /**
   * What is left of the lots that were paid for, valued at what was paid
   * (`remaining × moneyValueMinor ÷ amount`, rounded down), per currency, in
   * minor units as decimal strings.
   */
  unspentValueMinor: Record<string, string>;
}

/** Read as the org, since the caller (a platform admin) acts in another. */
export async function balanceAtErasure(orgId: string): Promise<BalanceAtErasure | null> {
  return runAsOrg(orgId, async () => {
    const account = await prisma.orgBillingAccount.findUnique({
      where: { orgId },
      select: { balanceMicros: true },
    });
    if (!account) return null;
    const lots = await prisma.billingLot.findMany({
      where: { orgId, remainingMicros: { gt: 0n } },
      select: { amountMicros: true, remainingMicros: true, moneyValueMinor: true, currency: true },
    });
    const value = new Map<string, bigint>();
    for (const lot of lots) {
      if (lot.currency === null || lot.moneyValueMinor <= 0n || lot.amountMicros <= 0n) continue;
      const share = (lot.remainingMicros * lot.moneyValueMinor) / lot.amountMicros;
      value.set(lot.currency, (value.get(lot.currency) ?? 0n) + share);
    }
    return {
      balanceMicros: account.balanceMicros.toString(),
      unspentLots: lots.length,
      unspentValueMinor: Object.fromEntries(
        [...value].map(([currency, minor]) => [currency, minor.toString()])
      ),
    };
  });
}
