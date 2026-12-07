/**
 * Tax at checkout (§145, t-1210): whether the payment provider calculates
 * and collects tax, and the neutral instruction a checkout passes it.
 *
 * **The provider does the tax; the platform switches it on.** The platform
 * holds no rate, no registration and no seller details, and never works out
 * an amount of tax. An app chooses a mode with {@link setBillingTax} from
 * `initAppBilling()` (`lib/app/billing.ts`); it ships as `none`, under which
 * every checkout sends exactly what it sent before t-1210.
 *
 * **Read through `lib/billing/plans.ts`** (`billingTaxMode()`), which runs
 * the app's init lazily before the first read (`platform.seam-realm`). This
 * module only holds and checks the choice, so it imports nothing that runs
 * the init, and the billing init gate snapshots it: an init that throws after
 * choosing `provider` leaves the mode at `none` (`platform.seam-design`).
 *
 * No provider's word for tax crosses this file: {@link TaxInstruction} is
 * what an adapter is handed, and the Stripe adapter maps it to Checkout
 * Session parameters.
 *
 * @see .context/billing/billing.md#tax-at-checkout
 */

/** The two tax modes an app can choose. */
export const BILLING_TAX_MODES = ['none', 'provider'] as const;
export type BillingTaxMode = (typeof BILLING_TAX_MODES)[number];

/**
 * What an adapter can do about tax, declared on `BillingProvider.capabilities`
 * and on its registration. Left out, it cannot calculate tax.
 *
 * - `calculates`: it honours a {@link TaxInstruction} (Stripe).
 * - `own`: it is a merchant of record; it sells to the org and tax is its own,
 *   so it is passed no instruction.
 */
export const BILLING_TAX_CAPABILITIES = ['calculates', 'own'] as const;
export type BillingTaxCapability = (typeof BILLING_TAX_CAPABILITIES)[number];

/** What a checkout asks the provider to do about tax. Provider-neutral. */
export interface TaxInstruction {
  /** Calculate tax on this payment and collect it. */
  calculate: boolean;
  /** Ask a business customer for its tax ID (a VAT number). */
  collectTaxId: boolean;
  /** Ask for the billing address, and keep it on the customer. */
  collectBillingAddress: boolean;
}

/** What an app passes to {@link setBillingTax}. */
export interface BillingTaxDefinition {
  mode: BillingTaxMode;
}

/** The instruction a subscription checkout passes under `provider`. */
export const SUBSCRIPTION_TAX_INSTRUCTION: Readonly<TaxInstruction> = Object.freeze({
  calculate: true,
  collectTaxId: true,
  collectBillingAddress: true,
});

interface BillingTaxState {
  mode: BillingTaxMode;
}

const state: BillingTaxState = { mode: 'none' };

/**
 * The choice's live state, for the billing init gate's snapshot and restore
 * and for its reader (`lib/billing/plans.ts`). Not for anything else: read
 * through `billingTaxMode()`, which runs the app's init first.
 */
export function billingTaxSlot(): BillingTaxState {
  return state;
}

function isBillingTaxMode(value: unknown): value is BillingTaxMode {
  return typeof value === 'string' && (BILLING_TAX_MODES as readonly string[]).includes(value);
}

/** Whether a value is one of the {@link BILLING_TAX_CAPABILITIES}. */
export function isBillingTaxCapability(value: unknown): value is BillingTaxCapability {
  return (
    typeof value === 'string' && (BILLING_TAX_CAPABILITIES as readonly string[]).includes(value)
  );
}

/**
 * Choose whether the payment provider calculates tax at checkout, for the
 * install. Call from `initAppBilling()`; a later call replaces it. A mode
 * that is not `none` or `provider` throws, which rolls back the whole init.
 *
 * It does not ask whether the provider can: the provider is chosen by
 * `BILLING_PROVIDER`, which the init does not read. A provider that cannot is
 * refused at checkout ({@link BillingTaxUnsupportedError}) and shown by config
 * health (`billing_tax_unsupported`).
 */
export function setBillingTax(definition: BillingTaxDefinition): void {
  // Checked rather than trusted: an init written in JavaScript, or built from
  // config, can pass anything.
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('setBillingTax() needs an object: { mode }');
  }
  const mode: unknown = definition.mode;
  if (!isBillingTaxMode(mode)) {
    throw new Error(
      `Billing tax mode ${JSON.stringify(mode)} must be one of ${BILLING_TAX_MODES.join(', ')}`
    );
  }
  state.mode = mode;
}

/**
 * The app chose provider-calculated tax and the provider in use cannot do
 * it. No checkout starts: nothing is sold untaxed. The rest of billing (the
 * webhook, usage reports, the portal, erasure) stays on.
 */
export class BillingTaxUnsupportedError extends Error {
  constructor(readonly providerKey: string) {
    super(
      `This app charges tax through its payment provider, and the payment provider it uses ("${providerKey}") cannot calculate tax, so no checkout was started and nothing was charged. Ask platform staff to fix the billing setup.`
    );
    this.name = 'BillingTaxUnsupportedError';
  }
}

/**
 * The tax instruction a checkout passes its adapter, or `undefined` to pass
 * none. Every route that starts a payment asks this before creating anything
 * at the provider.
 *
 * - Under `none`, `undefined`, whatever `instruction` says: today's call.
 * - Under `provider`, `instruction` for an adapter that `calculates`;
 *   `undefined` for one whose tax is its `own`; and a throw for one that
 *   declares neither.
 *
 * @throws {BillingTaxUnsupportedError} under `provider` with no capability
 */
export function checkoutTaxInstruction(input: {
  mode: BillingTaxMode;
  providerKey: string;
  capability: BillingTaxCapability | undefined;
  instruction: Readonly<TaxInstruction>;
}): TaxInstruction | undefined {
  if (input.mode === 'none') return undefined;
  switch (input.capability) {
    case 'calculates':
      return { ...input.instruction };
    case 'own':
      return undefined;
    default:
      throw new BillingTaxUnsupportedError(input.providerKey);
  }
}
