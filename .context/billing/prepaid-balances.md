# Prepaid balances and pricing for AI use

An app on Sunrise that resells AI can cap an org's monthly spend (§110) and
sell it a subscription ([`billing.md`](./billing.md), §139). It cannot charge
for the AI itself: there is no markup, no price per token and no prepaid
balance. This spec adds that. An app charges for AI use **in prepaid credits
in its own unit**, or does not charge for it, and chooses **how a call is
priced**; the platform keeps the ledger, the balance, the price lists, the
checkout and the saved-card charge. There is no money balance and no AI line
on the subscription invoice ([Not built](#not-built)).

This is the binding spec for §144 (`f-prepaid-ai-credits`). Its tasks point
here rather than restate it. It was written from the tree at v0.24.0 and from
Stripe's documentation, without a Stripe account.

**Off by default.** With nothing registered, no table here is written, no
gate reads a balance, and every AI call behaves exactly as it does today
([At rest](#at-rest)).

## Status

Each section describes the design whether or not its task has merged.

| Part                                                                  | Task   | State     |
| --------------------------------------------------------------------- | ------ | --------- |
| This spec                                                             | t-1214 | **Built** |
| Price lists, pricing rules, an org's pricing terms                    | t-1215 | **Built** |
| The ledger, lots, the live balance, debits, the reserve check, expiry | t-1216 | **Built** |
| Refusing an unrated model; listing a failing sweep                    | t-1224 | **Built** |
| Buying a pack; refunds and disputes                                   | t-1217 | **Built** |
| Automatic top-up                                                      | t-1218 | **Built** |
| The org billing page and the staff org page                           | t-1219 | Not built |
| The price list page for staff                                         | t-1223 | Not built |
| Billing AI use after the period                                       | t-1221 | Removed   |
| The ledger as a CSV                                                   | t-1222 | **Built** |
| A refund takes nothing for credits that expired unused                | t-1231 | **Built** |
| Telling staff when a pack's refund fails at the provider              | t-1232 | **Built** |
| Keeping a failed AI charge until it is charged or written off         | t-1233 | **Built** |
| How long an erased org's financial records are kept, the app's        | t-1230 | **Built** |
| Never charging use made while exempt or before charging was on        | t-1235 | **Built** |
| Staff trying a waiting AI charge again from the org page              | t-1237 | **Built** |
| Deleting an erased org's top-up consents with its other records       | t-1236 | **Built** |
| A refund has no fixed effect on credits: a record, one rule, staff    | t-1239 | **Built** |
| Credits only: the two other ways removed ([Not built](#not-built))    | t-1238 | **Built** |
| Charging use made while billing setup was broken, once it is fixed    | t-1240 | **Built** |
| Top-up pauses on a withdrawn pack or a price that starts adding tax   | t-1241 | **Built** |
| A live org's ledger entry cannot be detached and then deleted         | t-1244 | **Built** |
| Top-up pauses when the billing currency is not the consent's          | t-1245 | **Built** |
| The currency pause shows at once; a month counts one currency         | t-1246 | **Built** |

**What t-1215 built.** `setAiCharging()` and `registerPricingRule()`
(`lib/billing/ai-charging.ts`), read through `aiCharging()` and
`pricingRuleOf()` in `lib/billing/plans.ts`, whose init gate snapshots them;
`priceAiCall()` and the two built-in rules (`lib/billing/pricing-rules.ts`);
versions, terms and `resolveOrgPricing()` (`lib/billing/price-book.ts`);
the content schema (`lib/validations/price-book.ts`); currency codes
(`lib/billing/currency.ts`); the routes
([price book](../api/admin-endpoints.md#price-book-ai-charging),
[an org's terms](../api/org-endpoints.md#an-orgs-pricing-terms-for-ai-use));
three config-health checks (`ai_charging_price_book`,
`ai_charging_missing_tier`, `ai_charging_unrated_model`); and `npm run smoke:price-book`, which proves the
trigger against Postgres. Where it chose something this spec leaves open, the
call is recorded on t-1215. Two details beyond the text above:
`priceAiCall()`'s answer also carries `balanceKey` and `lateVersion`; and a published version's `publishedById` may only be nulled
**alone**, so the trigger compares every other column.

**What t-1216 built.** `OrgBillingAccount`, `BillingLot` and
`BillingLedgerEntry` (migration `20261207100000_billing_ledger`, the
append-only trigger probed as A17); the one write path
(`withAccountLock()`, `lib/billing/balance/ledger.ts`); `chargeCostRow()`
from `logCost` and the `aiChargeSweep` job (`charge.ts`); `debitBalance()`
and `refundDebit()` (`debit.ts`); the reserve check, `withAdmittedWork()`
and `mayStartWork()` (`gate.ts`, `start.ts`), with the `balance` cap in
`spendCapRefusal`; the `balanceExpiry` job with plan allowances and the
`financialRecordRetention` prune (`expiry.ts`); staff grants, adjustments,
offline purchases and the two reads (`staff.ts`, routes under
`/api/v1/admin/orgs/[id]/balance` and `/api/v1/orgs/[id]/billing/balance`);
and `npm run smoke:credits`. Where it differs from the text below, or chose
what the text leaves open, the call is recorded on t-1216: a plan allowance
is made by the hourly job for both kinds of period, and by the reserve check
when the balance is short (not by the webhook); a new account's sweep
watermark starts an hour back, and the sweep never looks back more than a
day; a new workflow execution below the reserve never starts (the engine
throws the refusal), and a pending row a schedule or trigger made counts as
new; a chat turn let in on a local or own-key provider is not admitted work;
`debitBalance` refuses a debit that would take the balance below the
reserve; an adjustment down cannot pass the balance, and a balance holds at
most 4 × 10¹⁸ micros; the gate does not yet refuse a per-token call on an
unrated model before it is made, and config health does not yet list a
failing sweep (both built by t-1224, below).

**What t-1224 built.** The `unrated` cap (`model_unrated`): `unratedModel()`
in `gate.ts`, asked by `spendCapRefusal` with the call's `model`, which the
provider manager passes for every gated method that names one; and
`OrgBillingAccount.chargeSweepFailingSince` (migration
`20261207140000_charge_sweep_failure`), written by `aiChargeSweep` and read
by `failingChargeSweeps()` (`charge.ts`) for the config-health check
`ai_charging_sweep_failing`. Calls recorded on t-1224: the refusal is a
spend cap, so it reaches chat, workflows and the API as the balance's does;
it is named after the monthly caps and before the balance; a run fails when it throws or leaves a row it could
not charge; the check is critical; a lone row failing until it ages out of
the day's look-back clears the record before it reaches 24 hours (asked of
the owner, and answered by t-1233: a failed charge is now kept until it is
charged or written off, and the warning comes at an hour).

**What t-1233 built.** `FailedAiCharge` (migration
`20261211140000_failed_ai_charge`), written by `recordChargeFailure()` when a
charge fails inline or in the sweep, and retried by `aiChargeSweep` whatever
its age; `writeOffWaitingCharges()` (`staff.ts`) and
`POST /api/v1/admin/orgs/[id]/balance/waiting-charges`; the staff balance
read's `waitingCharges` and `waitingChargesTotal`, shown on the staff org
page (`OrgWaitingCharges`); the warning level `waitingChargeAlertMinutes`
beside `setAiCharging()`; and `ai_charging_sweep_failing` read from both.
`chargeSweepFailingSince` now means only that the sweep's runs fail as a
whole. Calls recorded on t-1233: its own table, not a mark on the cost row;
an exempt or suspended org's waiting charges stay, listed, until a person
ends them; the level is whole minutes from 1 to 1440; and (asked of the
owner) the day's look-back still lets an exemption's last day be charged
when it ends, as before. The owner ruled that a gap (12 Dec 2026), and
t-1235 closed it.

**What t-1235 built.** `AiCostLog.chargeable` (migration
`20261212100000_exempt_use_never_charged`), set by `logCost` in the cost
row's own insert from `chargeableAtCall()` (`charge.ts`): charging is on and
the org is not exempt. The sweep selects only chargeable rows,
and `chargeCostRow` charges a row by its mark without asking `exempt()`
again (`priceAiCall({ askExempt: false })`). Use is charged only if, when
the call was made, charging was on and the org was not exempt; what the org
is later never changes that, in either direction. Calls recorded on t-1235:
a mark on the cost row, not a per-org floor or a billing-owned record,
because only the row's own insert holds for a call whose inline charge never
ran; and the day's look-back stays, as a backstop on the scan only.

**What t-1240 built.** A third state for `AiCostLog.chargeable`: null, not
known (migration `20261213120000_chargeable_unknown`, which drops `NOT NULL`
and adds the partial index `ai_cost_log_chargeable_unknown`, probe A22).
`chargeableAtCall()` answers it only in a process whose billing init failed,
or when reading the app's charging throws; the system job `aiChargeSettle`
(`settleUnknownCharges()`, `lib/billing/balance/settle-unknown.ts`) and
`settleUnknownCostRow()` (`charge.ts`) decide and charge such rows in a
healthy process ([Where a debit happens](#where-a-debit-happens)). Calls
recorded on t-1240: nullable rather than a state column; a job of its own,
once per tick for the install, rather than a step in each org's sweep; an
exempt org's rows decided without opening its account; not-known rows are
counted nowhere staff look.

**What t-1241 built.** Automatic top-up's job pauses, once and under any
rule, an org whose pack has left the price list or has no price in the
consent's currency, and tells those told (`pack_withdrawn`,
`pack_no_price`); under `pause`, a price that stops including tax at the
same or a higher amount is a rise (`price_tax`), the consent's tax read from
the version it was agreed from (`consentTaxInclusive()`, `priceRise()` and
`packGone()` in `top-up.ts`). The billing page's paused state says which
(`TopUpView.priceRise.cause`). A member awaiting erasure is left out of both
member queries behind top-up's emails. No migration. Calls recorded on
t-1241.

**What t-1244 built.** The ledger's trigger lets an entry's `orgId` be set
to null only once no `org` row has it, so a live org's entry can no longer
be detached and then deleted ([Entries are append-only](#the-ledger-lots-and-the-balance)).
One migration, `20261215100000_ledger_detach_only_when_org_gone`, replacing
the trigger function. `npm run smoke:credits` proves it against a real
database, with the org's erasure and the retention prune. Calls recorded on
t-1244.

**What t-1245 built.** Owner ruling, 2026-12-14: a maximum agreed in one
currency cannot bound a charge in another. So automatic top-up's job
pauses, once and under either rule for a rise, an org whose billing
currency is not the open consent's, and tells those told
(`currency_changed`); the billing page's paused state says so
(`TopUpView.priceRise.cause` `currency`). Agreeing to the terms again, in
the new currency, lifts it. No migration: it is the same pause
(`topUpPriceRoseAt`), told apart by comparing the two currencies. Calls
recorded on t-1245.

**What t-1246 built.** Owner ruling, 2026-12-14, on two gaps t-1245 left.
The billing page shows the currency pause as soon as the account's
currency differs from the open consent's and top-up is on, before the job
has written the pause and under either rule for a rise: the job would
charge nothing. Until the job writes it, `TopUpView.priceRise.pausedAt` is
`null` and the page's wording states no date
(`admin.billing.prepaid.topUp.state.currencyChangedNotYet` and its
`…Viewer`). A page read writes nothing; the job still writes the pause
and sends the one email when a top-up falls due. The month's top-up total
counts only top-ups in the open consent's currency, read by one function
(`monthTopUpsMinor()`, given the currency) for the job's maximum check and
the page's "this month" alike: **a currency change starts the month's
count again in the new currency** (a return to an earlier currency in the
same month counts that currency's top-ups again), and agreeing to terms in
another currency than the newest consent's (open, or ended by turning
top-up off) clears the month's maximum notice, so those told can be told
again in it. `TopUpView.month.currency` names the currency the maximum and
the count are in, and both screens format them in it, in every state. No conversion: Sunrise holds no exchange rates. The
staff org page's top-up line says a currency pause is one, and gives the
maximum in the currency it was agreed in. No migration. Left as it is: a currency changed back while
paused reads as a price rise. Calls recorded on t-1246.

**What t-1237 built.** `retryWaitingCharges()` (`staff.ts`) and
`POST /api/v1/admin/orgs/[id]/balance/waiting-charges/retry`, audited as
`org.balance.charges_retried`; "Try now" beside "Write off" on the staff
org page (`RetryChargesDialog`), for one charge or every one listed; and
`costRowMissing` on each waiting charge and `waitingNotRetried` in the staff
balance read, so the page makes no new request. Calls recorded on t-1237:
the sweep still does not retry an exempt or suspended org's waiting charges
by itself; a person ends that wait.

**What t-1236 built.** `pruneDetachedFinancialRecords()` (`expiry.ts`) also
deletes detached top-up consents past the app's retention period, and its
answer and log line count them (`consentsDeleted`). No migration. Call
recorded on t-1236: a consent's age runs from when it ended, not when it was
agreed.

**What t-1238 changed.** Credits only (owner ruling, 12 Dec 2026): the money
balance and billing after the period, and everything that branched on them,
are gone ([Not built](#not-built)). `AI_CHARGING_WAYS` holds `prepaid_unit`
alone; `setAiCharging()`'s `way` is optional and defaults to it, its `unit`
is required, and the two old values are refused with a message saying they
are not offered. `balanceKeyOf()` is always `unit`, so pricing
reads no currency; the org's and staff's balance reads carry no `way`; the
billing page, the staff org page and the price list page show the credits
screens only. No migration changed what the database holds. Calls recorded
on t-1238: `way` stays, optional, so a later way is a new value and not a
breaking change; the subscription's currency stays, because packs read it.

**What t-1239 changed.** A refund has no fixed effect on credits (owner
ruling, 12 Dec 2026): `BillingPaymentReversal` (migration
`20261213110000_refund_decisions`, which also drops `BillingPayment`'s
share and failed-refund columns), the rule `refundDecision` on
`setAiCharging()` with `defaultRefundDecision`, the action `decideRefund()`
and `settleFailedRefund()` exported from `@/lib/billing/balance`, the route
`…/balance/refund-decisions`, the staff list (`OrgRefundDecisions`), the
config-health check `ai_charging_refund_undecided`, and Stripe's single
refunds (`ProviderPayment.refunds`). It replaces t-1217's refund rule and
the refund share, t-1231's ordering of a partial refund's share (credits
that expired are still never removed again), and t-1232's mark and its
second way out ([Refunds and disputes](#refunds-and-disputes)). Calls
recorded on t-1239.

**What t-1222 built.** `GET /api/v1/admin/billing/ledger/export`
(`lib/billing/balance/ledger-export.ts`), streamed through the billing
exports' CSV writer (`lib/billing/balance/csv.ts`), and the guide
[Reading the ledger export](#reading-the-ledger-export). Calls recorded on
t-1222: dates are UTC and the file is named for its scope and UTC dates;
the all-orgs file includes erased orgs' entries; the range has no cap. The
"provider's payment and invoice reference" is the lot's `reference` until
t-1217 adds `BillingPayment`.

**What t-1217 built.** `BillingPayment` and `BillingLot.paymentId`, unique
(migration `20261207120000_billing_payment`, its amounts' CHECK probed as
A18); the provider interface's one-off half (`oneOffCheckout`,
`refundEvents`, `createPackCheckout`, `fetchPayment`, `ProviderPayment`,
`payment_changed`; `chargeWithoutCustomer` is declared by no adapter until
t-1218); the pack checkout (`lib/billing/balance/packs.ts`,
`POST /api/v1/orgs/[id]/billing/packs/checkout`); `reconcilePayment`
(`lib/billing/balance/payments.ts`), run by the webhook under the account
row inside its own transaction (`withAccountLockIn`); the Stripe adapter's
mapping; config health's `billing_packs_unsupported`, and
`billing_tax_unsupported` for a pack taxed when spent through an `own`
adapter; and `npm run smoke:packs`. Where it chose what the text leaves
open, the call is recorded on t-1217: an abandoned `PENDING` checkout
blocks a new one for 35 minutes (its page at the provider expires 31
minutes after it is made, Stripe's minimum of thirty and a minute's
margin, so it can never be paid beside a newer one), and the next checkout after that fails it (the
webhook lifts it back if the provider later reports it paid); the payment
row commits before the provider is called, so a page handed out always has
its row (review round 2; the spec's three steps are under the lock, the
provider call is not); a paid amount that differs from the price, or a currency
other than the one sold, is logged and the lot still made; the lot expires
the pack's days from when the webhook first sees it paid; (a call on the
refund share here was replaced by t-1239's records); the org buys in its account's currency, else its
subscription's, else the app's first; a pack checkout saves no card
(t-1218's, with consent); `oneOffCheckout` is declared on the provider's
registration as `tax` is; Stripe's payment is read from its Checkout
Session, else from the invoice payments listed by the PaymentIntent; and a
`payment_changed` event for a payment the platform did not start (a
subscription's invoice) is recorded `no_payment` and changes nothing.

**What t-1218 built.** `TopUpConsent`, `BillingPayment.savesPaymentMethod`
and `OrgBillingAccount.topUpMaximumNotifiedAt` (migration
`20261207130000_top_up_consent`; one top-up in flight per org probed as
A19, one open consent per org as A20, a consent's amounts as A21);
`chargeForPack` on the interface with `ChargeForPackInput` and
`ChargeForPackAnswer`, and `chargeWithoutCustomer` on the Stripe adapter and
on the registration (`billingProviderChargesWithoutCustomer()`); the
settings, terms and consent (`lib/billing/balance/top-up.ts`;
`GET`/`PUT`/`DELETE /api/v1/orgs/[id]/billing/top-up`, an OWNER only); the
trigger (`markTopUpDue()` in the ledger, after a movement that lowered the
balance); the `balanceTopUps` job (`top-up-job.ts`); the two emails
(`emails/top-up-needs-you.tsx`, `emails/top-up-stopped.tsx`); config
health's `billing_top_up_unsupported`; top-up stopped first by an org's
erasure; and `npm run smoke:top-up`. Where it chose what the text leaves
open, or differs from it, the call is recorded on t-1218: Stripe charges a
top-up through an invoice, so tax is calculated, and `actionUrl` is that
invoice's own page rather than a new Checkout Session; the terms are
rendered by the API from the catalogue (`admin.billing.topUp.terms`) in the
viewer's language and agreed to by their SHA-256 digest (over the locale,
the exact settings and the text), so the text stored
is the text shown, and a price that changed meanwhile is refused
(`terms_changed`); turning top-up on with no card saved turns it on paused
(`cardNeeded`), and the owner buys a pack through the pack checkout, which
saves the card whenever top-up is on and, once paid, resumes it; "this
month's top-ups" are those made in the UTC month that are in flight, paid
or refunded (a refund gives no room back), with tax not yet known estimated
from the org's last paid payment; the monthly maximum's notice is the
stopped email, once a UTC month; the job charges an account below its
threshold that no debit marked, and never one with no open consent; a
`needs_customer` or `PENDING` top-up is fetched once more before it is
failed at 24 hours; a price missing at the provider fails and pauses with
no email.

**What t-1221 built, and t-1238 removed.** Billing AI use after the period:
its meter, its rules in plan registration, usage reports and notices, its
export, two config-health checks and its smoke script. All of it went with
the owner's ruling of 12 Dec 2026 ([Not built](#not-built)). What stayed from it: the subscription's
currency (`ProviderSubscription.currency`, `OrgBillingSubscription.currency`),
which packs read ([Currency](#currency)), and the ledger export's index on
`("occurredAt", "id")`, both in migration `20261207110000_ai_charge_meter`.

**What t-1219 built.** The screens. On the org's billing page
(`/admin/billing`), below the plan: the balance, the packs, automatic top-up
and the activity (design `prepaid-balances-agreed-screen-designs`, sections
A and B). Each of
the four is its own component in `components/admin/billing/prepaid/`, given
what it shows and making no request beyond its own saves, so a fork can place
one on a page of its own; `OrgAiBilling` arranges them as Sunrise draws them.
On the staff org page (`/admin/orgs/[id]`), **AI pricing** (the four terms,
their history and one form to change any of them) and **AI balance** (the
balance, top-up, grant / adjust / offline purchase, where the balance came
from, every movement with cost and markup, a filter by kind, paging and the
CSV). The routes gained what the screens read: the org's balance view carries
`belowReserve`, `lowBalanceMicros`, `sections`, `worth`, `packs`, each
entry's `source`, a grant's reason and `mayChange`; the top-up view carries
`mayChange` and `agreedBy`, and its `GET` admits an ADMIN read-only; the
staff balance read takes `group=`, and carries
`worth`, the reserve and each entry's `costUsd`. The fork's
[display settings](#display-settings) are new. Where it chose what the design
left open, the call is recorded on t-1219.

## Owner rulings this spec is built on

| Ruling                                                                                                                                                                                        | When       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| The balance is built in Sunrise: the mechanism is the platform's, the product is the app's (billing decision D1)                                                                              | 2026-12-06 |
| AI use is charged in prepaid credits in the app's own unit, or not at all: no money balance, no billing after the period (replaces the 6 Dec ruling that credits were one option among three) | 2026-12-12 |
| Provider-agnostic throughout: Stripe is the first adapter and nothing stored or decided names it                                                                                              | 2026-12-06 |
| The org never sees vendor cost or markup                                                                                                                                                      | 2026-12-06 |
| Price lists are rows platform staff publish from an admin page, not constants in code                                                                                                         | 2026-12-06 |
| A prepaid balance and §110's monthly spend limit both apply; work stops at whichever is reached first                                                                                         | 2026-12-06 |
| A model with no token rate is charged at vendor cost plus a fallback markup; with no fallback set the call is refused                                                                         | 2026-12-06 |
| A lost dispute on value already spent takes the balance negative, and new work stops (a default an app can replace since 12 Dec)                                                              | 2026-12-06 |
| A refund has no fixed effect on credits: Sunrise keeps a record, the app's rule decides, staff by default                                                                                     | 2026-12-12 |
| Reporting by financial period is deferred; until then staff export the ledger as a CSV                                                                                                        | 2026-12-06 |

## What the tree has, and has not

Checked against `main` at `ee97a594d`:

- **Billing has no notion of currency.** No model, type or function in
  `lib/billing/` names one, and a plan has one `priceLookupKey`. An org's
  billing currency is new here ([Currency](#currency)).
- **Checkout is subscriptions only.** `createCheckout` in
  `lib/billing/providers/stripe.ts` sends `mode: 'subscription'`, and
  `BillingProvider` (`lib/billing/provider.ts`) has no one-off payment, no
  saved payment method and no charge without the customer present.
- **`BillingEvent` has four kinds**, all about a subscription. One is
  `payment_failed`, a subscription invoice that did not collect. None is
  about a one-off payment, a refund or a dispute, and none carries a payment
  reference.
- **Every AI cost row is written by `logCost`**
  (`lib/orchestration/llm/cost-tracker.ts`). Seventeen call sites call it
  `void logCost(...)` and one awaits it. It never throws: a failed write is
  logged and answered `null`. It is kept alive past the response
  (`keepRunningAfterResponse`).
- **`AiCostLog` amounts are floats in US dollars** (`totalCostUsd`). A row
  holds its token counts, `isLocal`, `ownKey` (§137) and, when nobody could
  price it, `metadata.pricing: 'unknown'`. Such a row's token cost is zero,
  but `calculateCost` still adds the vendor's web searches and code runs, so
  its total is not always zero.
- **`assertWithinSpendCaps`** (`lib/orchestration/llm/spend-caps.ts`) runs
  before every vendor call, from the provider manager. It refuses a paid call
  on the platform's key when the global or the org's cap is reached, never a
  local call, and a call on the org's own key only for the agent's cap.
- **Billing serialises per org** with `lockOrgBilling()`
  (`lib/billing/subscriptions.ts`): an advisory transaction lock on
  `billing:<orgId>`, then the org row `FOR NO KEY UPDATE`. Checkout and the
  webhook hold it across a provider round trip.
- **Usage is reported once per period** through `reportUsage`, for a plan's
  `soft_cap` metered items only, as a whole number (`BillingUsageReport.used`
  is an `Int`). The platform's own AI meter, `ai_spend_cents`, counts vendor
  cost in US cents; any markup on it is one price at the provider for every
  org.
- **There is no dev provider in core.** The billing smoke scripts register
  one under the key `smoke` (`scripts/smoke/billing-webhook.ts`).
- **A cost row outlives its org and its user** (`onDelete: SetNull` on both):
  it is a billing record. Every other billing table cascades with the org.

## Charging in credits

An app that charges for AI use does it in **prepaid credits in its own unit**,
turned on in `initAppBilling()` (`lib/app/billing.ts`) with `setAiCharging()`,
for the install, not per org. An org holds a balance in the app's unit
(credits, say); a paid call draws it down by its price in that unit; packs
are sold in the org's own currency, through a provider with a one-off
checkout. How credits map to AI use is the app's choice, through the
[pricing rules](#pricing-rules).

```ts
setAiCharging({
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp', 'usd'], // what packs may be sold in; the first is the default
  rule: 'cost_plus_markup', // or 'per_native_token', or the key of a rule the app registers
  reserveMicros: 0n, // new work is refused below this; see The reserve check
  ownKeyFee: false, // whether calls on the org's own key (§137) are charged a fee
  refundDecision: defaultRefundDecision, // what a refund or lost dispute does to credits; see Refunds and disputes
  topUpMaximumIncludesTax: true, // see Automatic top-up
  exempt: ({ orgId }) => orgId === INSTALL_ORG_ID, // orgs never charged; this is the default
});
```

**`way` is optional.** Its one value is `prepaid_unit`, the default; an app
may write `way: 'prepaid_unit'` or leave it out. The two ways an earlier
design offered are refused with a message saying they are not offered
([Not built](#not-built)). The field stays so that a way added later is a new
value, never a breaking change to an app's setup.

**What is in code and what is a row.** The unit's name, which rule
prices a call, and the rule functions are code: they change what the system
does, so they ship with a deploy. Every number an org is charged by is a row
in a price list that staff publish ([The price book](#the-price-book)).

**Credits need no provider.** Like a plan given away, a balance fed only by
grants, plan allowances and purchases recorded by hand works with
`BILLING_PROVIDER` unset. Packs and automatic top-up need one.

**Every org is charged once charging is on**, except those `exempt` answers
true for. The default exempts the install org, whose AI use is the
operator's own. An org with no balance is refused paid AI calls; staff grant one, a plan includes an allowance, or the org buys a pack.

### Before you turn charging on

For the developer adding `setAiCharging()` to `initAppBilling()`. From the
deploy that makes the call:

- **Every org is charged** for its AI use except those `exempt` answers
  `true` for, which by default is the install org alone.
- **An org with no balance is refused** new paid AI calls
  on the platform's key at once (or one below `reserveMicros`): work already
  admitted finishes, a call on the org's own key is refused only when the app
  charges an own-key fee, and a local call never is
  ([The reserve check](#the-reserve-check)).
- **Nothing made before the deploy is charged**, the hour before it
  included. Each cost row records whether it could be charged when the call
  was made, and a row written while charging was off could not, so the
  sweep's first visit, which opens an org's account with its watermark an
  hour back, finds nothing to charge there. Rows written before Sunrise
  recorded this are never charged either, bar a charge already waiting
  (t-1233), which the migration keeps owed
  ([Where a debit happens](#where-a-debit-happens)).
- **Prices, grants and plan allowances can only be written once charging is
  on.** Before it, every route here answers `409 ai_charging_off`, so
  none of them can be put in place ahead of the deploy.

Three ways to prepare the orgs that already exist:

1. **Exempt them**, with `exempt` in `setAiCharging()`, in `initAppBilling()`.
   It is asked with the org's id only and must answer `true` synchronously:
   anything else, a promise or a throw included, charges the org. So it can
   exempt orgs the app knows by id (a list it holds); exempting those
   created before a date, or on a trial, needs the app to hold that answer
   by id already, since the function is given nothing else and cannot wait
   on a database read. Declaring it replaces Sunrise's default, so include
   the install org (`INSTALL_ORG_ID`, `lib/tenancy/constants.ts`) or it is
   charged too. When an exemption ends, none of the use made during it is
   charged, its last minute included; use made before it began stays owed
   ([Where a debit happens](#where-a-debit-happens)).
2. **Grant them credits.** Platform staff, from the install org, on the
   org's page (`/admin/orgs/[id]`, AI balance, the grant button) or with
   `POST /api/v1/admin/orgs/[id]/balance/grants`
   ([Grants](#grants-adjustments-and-offline-purchases)). Charging must
   be on first, so to have balances in place before anyone is
   refused, deploy with the existing orgs exempt, grant, then narrow
   `exempt` in a later deploy.
3. **Include credits in a plan.** Staff give a plan key an allowance
   (`planAllowances`) in a price book version on `/admin/billing/price-book`
   and publish it. Each org whose plan is that key gets a lot of it for the
   period it is in: made by the hourly `balanceExpiry` job, or by the
   reserve check when its balance is short. Plans apply at
   `TENANCY_MODE=multi` only (`registerPlan()` in `initAppBilling()`, and a
   plan assigned on the org's page or bought). The amount is read from the
   version in force when the period started (the earliest published, if none
   was then), so an allowance published mid-period reaches an org whose
   period began under an earlier version at its next period.

### At rest

`setAiCharging()` not called is the shipped state. Then:

- `logCost` writes its row and does nothing more;
- `spendCapRefusal` reads no balance;
- no ledger entry, lot or account is ever made, and no job here does any
  work;
- every route here answers `ai_charging_off`.

A test proves each of these (`platform.seam-design`), and the ships-empty
test has a row for the new seam value. The registration is in the billing
init gate's snapshot, so an `initAppBilling()` that throws after calling
`setAiCharging()` leaves nothing chosen.

### Display settings

What an org is shown of its balance is Sunrise's default, which a fork may
change (owner, 2026-12-09). An app declares it beside the rest of its choice, as
`setAiCharging({ ..., display })`, checked and frozen with the rest of the
definition and rolled back with it by the billing init gate:

| Setting            | Sunrise's default     | What it changes                                                                    |
| ------------------ | --------------------- | ---------------------------------------------------------------------------------- |
| `showWorth`        | `true`                | Whether the org's balance read carries `worth`, what the balance is worth in money |
| `showGrantReason`  | `true`                | Whether a grant's entry carries the reason staff gave                              |
| `lowBalanceMicros` | twice `reserveMicros` | Below it the org is told its balance is low; `null` for never                      |
| `sections`         | all four              | Which of `balance`, `packs`, `topUp`, `activity` the billing page shows            |

```typescript
setAiCharging({
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp'],
  rule: 'cost_plus_markup',
  reserveMicros: 5_000_000n,
  display: { showWorth: false, lowBalanceMicros: 50_000_000n, sections: ['balance', 'activity'] },
});
```

**The server applies them.** A worth or a grant reason turned off is not in
the org-facing answer at all, not merely hidden by the page. `sections`
filters only: the page keeps Sunrise's order, and a fork that wants another
order or place puts the pieces (`PrepaidBalanceCard`, `PrepaidPacksSection`,
`PrepaidTopUpSection`, `PrepaidActivitySection`) on
a page of its own, loading what they show from the same routes. With no
`display` declared, everything is as the design draws it. The low notice
shows only while automatic top-up is off: with it on there is nothing for
the org to do, and its paused, waiting and maximum states say so in their
own box. With a reserve of zero the default level is zero, so it never shows.

Whatever a fork declares, **no org-facing answer carries vendor cost, a
markup, a tier's rate or `microsPerUsd`**; the unit's display value
(`unitValue`, as `worth.unitValueMicros`) is the only figure of the price
list's the org is given. **No screen tests a role**: the buy buttons and
top-up controls show when the server's `mayChange` says this viewer may use
them, which is `assertMayChangeBilling()`'s answer.

## Amounts

No amount here is a float.

- **Money** is a whole number of the currency's minor units (pence, cents;
  yen has none), with its ISO 4217 code in lower case beside it.
- **A balance, a charge and a lot** are whole numbers of **micros**:
  millionths of the app's unit, a millionth of a credit. One AI call can cost
  a fraction of a credit, and a millionth leaves room for it.
- **Stored as `BigInt`** (Postgres `bigint`), and sent over the API as
  decimal strings. A JSON number loses precision past 2^53.
- **Rates are whole numbers too**: a markup in basis points (2,500 is 25%),
  a conversion in micros per US dollar, a token rate in micros per million
  tokens.

**The one float crosses once.** A cost row's `totalCostUsd` is turned into
whole micro-dollars (`Math.round(totalCostUsd × 1,000,000)`) at the top of
the pricing function. Everything after is integer arithmetic on `BigInt`.

**Rounding.**

| Where      | Rule                                                                              |
| ---------- | --------------------------------------------------------------------------------- |
| A charge   | Computed exactly as a fraction, rounded half up to a whole micro, once per call   |
| A purchase | No rounding: a pack is a whole number of micros for a whole number of minor units |

| Showing a balance | Rounded down for display only; the stored figure is never rounded |

So a call's rounding error is at most half a micro, and it does not build up.

### Currency

An org has one **billing currency**, held on its account
([`OrgBillingAccount`](#the-models)): what packs are priced in, and the
currency of each lot's money value. It is null until the first thing that
fixes it (a purchase, or staff setting it); until then the org buys in its
subscription's currency, if the app sells in it, else in the app's first
(`orgCurrency()`, `lib/billing/balance/packs.ts`). That is why the adapter
reports a subscription's currency (`ProviderSubscription.currency`) and the
webhook keeps it on the subscription row. Staff may change the account's
currency while it holds no lot with a money value and no payment. After that
it is fixed.

Vendor cost is in US dollars. Turning it into credits is a rate in the price
list ([Cost plus markup](#cost-plus-markup)), fixed for that version, so a
review of the rate is a new version.

## Pricing rules

One function answers what a cost row is charged:

```ts
priceAiCall({ orgId, at, cost }): Promise<AiCharge>

interface AiCharge {
  chargeMicros: bigint; // 0n for a call that is not charged
  notCharged: null | 'local' | 'own_key' | 'exempt' | 'refused_unpriced' | 'unpriced_cost';
  ruleKey: string; // 'cost_plus_markup', 'per_native_token', or the app's
  priceBookVersionId: string;
  tierKey: string | null;
  markupBps: number | null; // the markup applied, when one was
  usedFallback: boolean; // per_native_token only: the model had no rate
}
```

`cost` is the cost row's own fields: model, provider, the token counts,
`totalCostUsd`, `isLocal`, `ownKey`, `operation` and its metadata. `at` is
the cost row's `createdAt`, so a charge made late is priced as of the call.

A rule is a pure function from that and the org's terms to a charge. It
reads nothing else, so the same inputs always give the same charge, which is
what lets a charge be explained later from its recorded version and terms.

**Never charged, under any rule:**

- a local call (`isLocal`): it cost nothing;
- a call for an exempt org, asked when the call is made: the charge path
  decides it then and passes `askExempt: false`, so a later exemption never
  forgives a call made while charged (t-1235);
- a call on the org's own key (`ownKey`), unless the app set `ownKeyFee`.
  With it set, the charge is the vendor cost times the org's own-key fee
  rate (basis points, from the price list or the org's override), converted
  as cost plus markup converts. It is a fee for the platform, not a resale
  of the AI, and the ledger entry says so (`ownKey: true`).

### Cost plus markup

```
charge = costMicroUsd × (10,000 + markupBps) × microsPerUsd ÷ (10,000 × 1,000,000)
```

- `markupBps` is the org's: its override if it has one in force at `at`,
  else its tier's, else the price list's default tier's.
- `microsPerUsd` is the price list's rate for the app's unit: how many
  micros of a credit one US dollar of charge buys (ConQuest: a credit worth
  one US cent is 100,000,000).
- A cost row nobody could price (`metadata.pricing: 'unknown'`, cost zero)
  is charged zero. Config health already says the model has no price (#813).

**Under this rule the app's margin depends on Sunrise's cost figures matching
the vendor's bill.** The charge is the cost row's `totalCostUsd` plus the
markup, and that figure is Sunrise's own estimate from the model's listed
rates (`calculateCost`), not the vendor's invoice. A rate out of date in the
model catalogue, a vendor discount or surcharge, or a part of a call
Sunrise does not price makes the markup larger or smaller than the app
meant, and can make it negative. An operator compares the cost reports with
the vendor's bill; an app that needs a margin it can state exactly prices by
[per native token](#per-native-token) or a rule of its own.

### Per native token

A rate per model, in micros of the balance's unit per million tokens, for
input, output, cache reads and cache writes:

```
charge = (uncached × input + cacheRead × cacheReadRate + cacheWrite × cacheWriteRate
          + outputTokens × output) ÷ 1,000,000
```

- **The token counts come from the cost row.** `AiCostLog.inputTokens`
  includes cached tokens, so `uncached = inputTokens − cacheReadTokens −
cacheWriteTokens`, never below zero. Charging `inputTokens` at the input
  rate would charge cached tokens twice.
- Cache rates left out of the price list are the input rate.
- **The cost of the parts that are not tokens** is
  `totalCostUsd − inputCostUsd − outputCostUsd` on the cost row, never below
  zero. On a model with no rate it is the whole `totalCostUsd`.
- **What has no token rate is charged at cost plus the fallback markup**
  (owner ruling): a model the version has no rate for, and the parts of any
  call that are not tokens (the vendor's own web searches and code runs,
  transcription minutes, image and PDF attachments). `usedFallback` is true
  on the charge.
- **With no fallback markup in the version, a call on a model with no rate
  is refused before it is made** ([The reserve check](#the-reserve-check)
  runs the same lookup), and a call that slipped through is recorded with
  `notCharged: 'refused_unpriced'` and charged nothing. What slips through:
  a rate removed, or the version changed, between the gate and the cost
  row (the gate's read is cached for ten seconds); a call whose model the
  gate could not see (the deprecated `embed()`, a cost row an app writes
  for a call outside the provider manager); a gate whose price list read
  failed (skipped and logged, as the balance is); and a version with no
  conversion for the balance's key, which no rule can price.
- **A model with a rate, on a call with parts that are not tokens, and no
  fallback markup**: the tokens are charged at the rate and the other parts
  are charged nothing. It is not refused: the org's price for the model is
  published, and the operator chose to publish no markup.
- **A row nobody could price** (`metadata.pricing: 'unknown'`) is charged
  under either rule on whatever cost it does carry, by the same arithmetic.
  Where that is zero the entry is still made, with `notCharged:
'unpriced_cost'`, so the sweep does not return to it.
- Config health lists each model in use by a per-token org that the current
  version has no rate for.
- The published rate applies whatever tier served the call. A `flex` or
  `priority` call (`LlmUsage.serviceTier`) costs the platform less or more;
  the org's price does not move.

### A rule of the app's own

```ts
registerPricingRule({
  key: 'per_document',
  price: ({ cost, terms, version }) => ({ chargeMicros: 250_000n }),
});
```

Called from `initAppBilling()`, in the same init gate. The function gets the
cost row's fields, the org's terms and the version's content, and answers a
charge in micros. A throw, a negative, or anything that is not a `bigint` is
logged and the call is charged by cost plus markup under the org's terms
instead, so a broken rule neither gives AI away nor stops the org working.
The entry records the rule that actually priced it.

## The price book

Everything priced is published as a **version**: a document staff draft, date
and publish, and that never changes afterwards.

### What a version holds

`PriceBookVersion.content`, validated by one Zod schema
(`lib/validations/price-book.ts`):

| Field               | Meaning                                                                                                                                                                                                                                                      |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `microsPerUsd`      | `unit`: what one US dollar of charge is in credits                                                                                                                                                                                                           |
| `tiers`             | Each a key, a label and a markup in basis points                                                                                                                                                                                                             |
| `defaultTier`       | The tier an org with no term of its own is on                                                                                                                                                                                                                |
| `fallbackMarkupBps` | Per native token only: the markup for what has no rate; `null` to refuse instead                                                                                                                                                                             |
| `ownKeyFeeBps`      | The own-key fee rate, when the app charges one                                                                                                                                                                                                               |
| `tokenRates`        | Per model, in `unit`: input, output, and optionally cache read and cache write                                                                                                                                                                               |
| `packs`             | Each a key, a label, and per currency: the balance it adds (micros), its price (minor units), whether that price includes tax, and when tax is charged (`purchase` or `spend`); its lookup key at the provider; and how many days until it expires, or never |
| `planAllowances`    | Per plan key: the balance each period includes, in `unit`                                                                                                                                                                                                    |
| `unitValue`         | The unit's value per currency in micros of money, for display and for valuing a grant                                                                                                                                                                        |

The schema is checked against the app's registration as a version is
published: a plan key no plan has, a currency the app does not list, a tier
named as default that is not in `tiers`, token rates under cost plus markup
with no rule to read them, or a pack with no lookup key is refused, naming
the field.

### Versions

| Rule                                                                                 | Why                                                                                            |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| A version is `DRAFT` or `PUBLISHED`                                                  | A draft can be edited and deleted; nothing reads it                                            |
| One draft at a time                                                                  | Two drafts would each be based on the same version and the second publish would undo the first |
| A draft starts as a copy of the latest version                                       | A price change is an edit to what exists, not a retyping                                       |
| Publishing sets its number, who, when, a note                                        | The number is the next whole number, so versions read in order                                 |
| `effectiveFrom` is at or after the publish time, and after every published version's | Backdating would re-answer "what was the price on that date" for dates already charged         |
| A published version is never changed or deleted                                      | See below                                                                                      |
| A version may be published with a future date                                        | So a price change can be read, and announced, before it applies                                |

**The current version at a date** is the published one with the latest
`effectiveFrom` at or before it. With none published, charging is switched
on but nothing can be priced: orgs are refused paid calls, config health
says why, and no charge is invented.

**Immutability is enforced by the database**, since a mistyped price can now
go live with no code review (the cost the owner accepted). A trigger on
`price_book_version` raises on any `UPDATE` or `DELETE` of a row whose
status is `PUBLISHED`, and on an `UPDATE` that moves a row out of
`PUBLISHED`. The migration creates it, and a test proves an update through
Prisma and one through raw SQL are both refused. The only change to a
published row the trigger lets through is setting `publishedById` to null,
which a user's erasure does.

**Each version has its own lookup keys at the provider.** A pack's
`priceLookupKey` is unique across versions (`credits_500_v3`), so a
superseded price is archived at the provider, never edited. One lookup key
carries every currency: at Stripe, a price with `currency_options`, and the
checkout names the org's currency.

**Publishing is a platform-admin act**, audited (`logAdminAction`) with the
version, its effective date and note. So are creating and deleting a draft.

**Staff do it on a page** (t-1223): `/admin/billing/price-book`, "Price
list", platform admin only, linked from the admin sidebar while the app
charges for AI use. It lists the versions with how many orgs are pinned to
each, edits the draft section by section (only the sections the app's rule
and own-key fee read), lists what publishing would refuse while the draft is
saved, and publishes behind a confirmation that says it cannot be undone.
A published version is shown read only, with what changed from the version
before. Every amount stays a decimal string from the route to the form and
back. The routes it reads, and what it added to them, are in
[the admin endpoints](../api/admin-endpoints.md#price-book-ai-charging).

### An org's terms

An org is on the current version unless staff pin it. Its terms are dated
rows (`OrgPricingTerm`), never edited: a change is a new row.

| Term              | Value                                           |
| ----------------- | ----------------------------------------------- |
| `version_pin`     | A version id, or null to follow the current one |
| `tier`            | A tier key of the version the org is on         |
| `markup_override` | Basis points, or null to use the tier's         |
| `own_key_fee`     | Basis points, or null to use the version's      |

Each row has the date it takes effect (not before now), a reason, and is
written by a platform admin, audited. The term in force at a date is the
latest row of its kind at or before it. So the platform answers an org's
version, tier, rates and the charge for a cost row **for any date**, from
immutable versions and append-only terms.

**Pinning is grandfathering.** A pinned org keeps its version's prices when
a new one is published, until staff move it. A tier key a pinned org holds
that its version does not have reads as the default tier, and config health
says so.

Versions are install-wide, not org-owned: one price list for the operator.
The models declare that in the tenancy classification, and reads of a
version need no org scope.

## The ledger, lots and the balance

### The models

All in `prisma/schema/platform.prisma`. None is under a reserved tier.

| Model                    | One per                        | Holds                                                                                                                                                                                                                                    |
| ------------------------ | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PriceBookVersion`       | Version                        | Number, status, `effectiveFrom`, `content`, note, `publishedAt`, `publishedById`                                                                                                                                                         |
| `OrgPricingTerm`         | Change to an org's terms       | Kind, value, `effectiveFrom`, reason                                                                                                                                                                                                     |
| `OrgBillingAccount`      | Org                            | Currency, `balanceMicros`, `chargedThrough` (the sweep's watermark), `chargeSweepFailingSince`, top-up settings (on, threshold, pack, monthly maximum), `topUpDueAt`, `topUpPausedAt`, `topUpMaximumNotifiedAt`                          |
| `BillingLot`             | Purchase, allowance or grant   | Kind, `amountMicros`, `remainingMicros`, `moneyValueMinor`, currency, `expiresAt`, version, and what it came from (payment, plan and period, or reference)                                                                               |
| `BillingLedgerEntry`     | Movement                       | Kind, signed `amountMicros`, `balanceAfterMicros`, the lot, `costLogId` and `part` or the activity and its `idempotencyKey`, the entry it reverses, the pricing it used (with `notCharged` and `lateVersion`), `occurredAt`, `createdAt` |
| `BillingPayment`         | One-off payment                | Provider, payment and invoice references, pack, version, `status`, amounts paid, tax and refunded, dispute state, whether a top-up, whether its checkout saved the card                                                                  |
| `BillingPaymentReversal` | Refund or lost dispute         | Kind, the money, when learned of, the provider's reference, reason and note, and the credits decision: when, by whom, what was removed; a failed refund and how staff settled it (t-1239)                                                |
| `TopUpConsent`           | Agreement to automatic charges | Who agreed, when, the terms shown and their locale, the settings agreed to, the price list version, when it ended                                                                                                                        |
| `FailedAiCharge`         | Cost row whose charge failed   | The cost row, its operation and activity, own key or not, when the call was made, when charging it first and last failed, the last error's class or code (t-1233)                                                                        |

**The account row is made on first need, never by hand.** Every writer and
the gate's read first run `INSERT … ON CONFLICT ("orgId") DO NOTHING` for the
org, with a zero balance and `chargedThrough` at that moment. Its currency
is null until the first thing that fixes it: a purchase, or staff setting it
([Currency](#currency)).

`OrgBillingAccount.topUpPriceRoseAt` (t-1229) is top-up's second pause, set
when the pack's price rose above the consent's: apart from `topUpPausedAt`,
because only agreeing to the terms again lifts it ([When a charge does not
go through](#when-a-charge-does-not-go-through)).

**A payment's `status`** is one of `PENDING` (made, the provider has not
said), `NEEDS_CUSTOMER` (a top-up the bank wants the cardholder for), `PAID`,
`FAILED` (declined, abandoned or timed out) and `REFUNDED` (wholly). A
partial refund stays `PAID` with its refunded amount.

**An entry's two dates.** `occurredAt` is when the thing charged for
happened: the cost row's `createdAt` for a `USAGE` entry, the moment of the
write for every other kind. `createdAt` is when the entry was written. They
differ only when the sweep charges a row late.

A ledger entry's `kind`:

| Kind                | Sign | Made by                                             |
| ------------------- | ---- | --------------------------------------------------- |
| `PURCHASE`          | +    | A paid pack                                         |
| `OFFLINE_PURCHASE`  | +    | Staff recording a payment made outside the provider |
| `ALLOWANCE`         | +    | A plan's allowance for a period                     |
| `GRANT`             | +    | Staff giving balance away, with a reason            |
| `USAGE`             | −    | A paid AI call                                      |
| `ACTIVITY`          | −    | The app debiting something else it sells            |
| `ADJUSTMENT`        | ±    | Staff correcting, with a reason                     |
| `ACTIVITY_REVERSED` | +    | `refundDebit` giving back a general debit           |
| `EXPIRY`            | −    | A lot lapsing                                       |
| `REFUND`            | −    | The provider refunding a payment                    |
| `DISPUTE`           | −    | A dispute lost                                      |
| `SHORTFALL_SETTLED` | 0    | A new lot absorbing an earlier negative balance     |

**Billing records hold no `userId`**, as §139's do: the admin audit log says
who granted, adjusted or recorded. The two exceptions are attribution a
record is for: who agreed to automatic charges (`TopUpConsent.userId`) and
who published a version (`PriceBookVersion.publishedById`). Both are
`onDelete: SetNull` and both are in `SUBJECT_DATA_SOURCES`.

### One entry per paid call

Each paid call that is charged gets its own `USAGE` entry, pointing at its
cost row.

- **Why not a daily total.** A total cannot say which lot each call drew
  from, which version priced it, or be made exactly once per cost row without
  a second table that is the per-call row under another name.
- **What it costs.** As many entries as cost rows, kept for the retention
  period. `AiCostLog` already holds a row per call with more columns. An
  entry holds scalars only: the version id, the rule key, the tier key, the
  markup, and whether the fallback was used. The rates themselves are in the
  version, which cannot change, so "each debit records its rule, rates and
  version" holds without copying rates onto every row.
- **A call that draws from two lots is two entries**, numbered by `part`,
  each naming one lot. So no entry spans lots and there is no allocation
  table. `@@unique([costLogId, part])`, and part 0 always exists, which is
  the exactly-once key.

**Entries are append-only.** A trigger on `billing_ledger_entry` raises on
any `UPDATE` except one that changes `orgId` to null and no other column
once no `org` row has that id (an org's erasure: the foreign key's
`SET NULL` runs after the org row is deleted, t-1244), and on any `DELETE`
of a row whose `orgId` is not null. So a live org's ledger cannot be
changed, cut short, or detached and then deleted, and the retention job can
still delete a detached record when its time comes
([Privacy](#privacy-export-and-erasure)). A correction is a new `ADJUSTMENT`
entry. The other detached financial tables (lots, payments, refund records,
top-up consents) have no such trigger: the ledger is the record the balance
must equal, and they are guarded by the app's own writers only.

**`costLogId` is a plain column, not a foreign key.** Cost rows are pruned
on their own schedule (`pruneCostLogs`, `lib/orchestration/retention.ts`),
far sooner than a financial record may go, and any foreign-key action would
either block that prune or need the entry changed. The unique key on
`(costLogId, part)` does not need the cost row to exist. An entry therefore
carries what the accountant needs from the cost row itself (the pricing
scalars above, and own-key or not); the export joins to the cost row for
nothing.

### Lots

Every amount that comes in is a lot: what it added, what is left of it, what
was paid for it, and when it lapses.

| Lot from            | Money value                                 | Expires                                |
| ------------------- | ------------------------------------------- | -------------------------------------- |
| A pack              | What the provider says was paid, before tax | The pack's days from payment, or never |
| An offline purchase | The amount staff record                     | As staff set, or never                 |
| A plan's allowance  | Zero                                        | The end of the period it is for        |
| A grant             | Zero                                        | As staff set, or never                 |

**A debit draws from lots in this order:** allowance lots first; then the
lot that expires soonest; a lot that never expires last; the older lot on a
tie. **Every writer, once it holds the account row, first lapses the lots
that are due** (an `EXPIRY` entry each, as [Expiry](#expiry) describes), and
only then draws. So a lot past its date is never drawn from and never
counted, whether or not the hourly job has run.
Allowance first because it lapses at the period's end whatever happens, so
spending it first is always in the org's favour.

**What the accountant reads from them** (the CSV's guide, t-1222, works these
through):

- **Value used** in a period: for each `USAGE` and `ACTIVITY` entry in it,
  `amountMicros × lot.moneyValueMinor ÷ lot.amountMicros`.
- **Value lapsed**: the same, over `EXPIRY` entries.
- **Value still owed** at a date: for each lot, `remainingMicros` as of that
  date valued the same way, where what remained is the lot's amount less
  every entry against it up to then.

### The live balance

`OrgBillingAccount.balanceMicros` is a counter, changed in the same
transaction as each entry, so a check never sums the ledger. The entry's
`balanceAfterMicros` is the counter after it.

**The account row is the lock.** Every writer of a balance opens a
transaction as the org (`runAsOrg`), makes sure the row exists (the insert
above, which is what makes the next statement lock something for an org's
very first write), and takes
`SELECT … FROM org_billing_account WHERE "orgId" = $1 FOR UPDATE`. Then it
lapses the lots that are due, reads the lots it needs, writes its entries, updates the lots' remainders
and the counter, and commits.

- **Not the billing advisory lock**, which was the hypothesis. Checkout and
  the webhook hold `billing:<orgId>` across a provider round trip, sometimes
  three. A debit behind that would wait seconds on every call the org makes
  while a checkout is open. A debit takes the account row only, and holds it
  for a few statements.
- **A payment's webhook takes both**, in a fixed order: the billing lock
  (it writes the event ledger, as every delivery does), the provider fetch,
  and only then the account row, so the row is never held across the fetch.
  A debit takes one lock, so no cycle exists.
- **Lots are read after the account row is held**, never before: a
  `FOR UPDATE` that filters before it waits would otherwise act on
  remainders another debit has just changed.

**Invariants**, each asserted by a test that races two debits and a grant:

1. `balanceMicros` equals the sum of the org's entries' `amountMicros`.
2. While it is zero or more, it equals the sum of its lots' `remainingMicros`.
3. While it is negative, every lot's remainder is zero, and the negative
   amount is the **shortfall**.

**The shortfall.** Work already running is never stopped, so a balance can
go below zero ([The reserve check](#the-reserve-check)). A debit with no lot
left to draw from is an entry with no lot. When the next lot arrives, it
absorbs the shortfall first: its `remainingMicros` starts at its amount less
the shortfall, and a `SHORTFALL_SETTLED` entry of amount zero records how
much of which lot went to it, so value used can still be read lot by lot.

### Where a debit happens

In `logCost`'s write path, as a **second transaction after the cost row is
committed**, with a sweep behind it.

1. `writeCostLog` creates the cost row, and in the same insert records
   whether the call can be charged (`chargeable`, from `chargeableAtCall()`,
   t-1235): charging is on and the org is not exempt, asked at
   the moment of the call. A failed debit never loses a cost row.
2. It then calls `chargeCostRow(row)`: if charging is on and the row is
   chargeable and has an org, price it, then debit it. A failure is logged and swallowed, as the cost
   write's own failures are.
3. **The sweep makes it durable.** A per-org maintenance job
   (`aiChargeSweep`, every tick) finds the org's chargeable cost rows
   created after `chargedThrough` and more than a minute old that have no
   part-0 entry, charges each oldest first, and moves `chargedThrough`
   forward. So a process that died between the two transactions, or a debit
   that failed, is charged within a tick or two.

**Chargeability is decided when the call is made** (t-1235). Use is charged
only if, at the moment of the call, charging was on and the org was not
exempt. What the org is later never changes that, in either
direction: a call made while exempt, or before the app turned charging on,
is never charged, however soon the exemption ends or charging starts; a call made
while the org was charged stays owed if the org becomes exempt afterwards,
and `chargeCostRow` charges it without asking `exempt()` again. The mark is
in the cost row's own insert, so it holds for a call whose inline charge
never ran, needs no account, and adds no write. The sweep does not visit an
exempt org, so Sunrise charges nothing for an org while it is exempt: owed
use waits until it is not, or until staff retry it.

**When it cannot be known** (t-1240, owner ruling of 12 Dec 2026). A process
whose billing init failed has the app's charging and its `exempt` rule
rolled back with the rest of the setup, so it cannot ask them. Its calls are
marked **not known** (`chargeable` null), as are calls whose read of the
app's charging threw. The fault is shown to platform admins by config
health's `billing_setup_failed` (critical, so on every admin page; t-1242),
whatever `BILLING_PROVIDER` says, and its cause is in the server log. Nothing
else tells anyone: no email, no alert, and not-known rows are counted
nowhere. An app that simply does not charge for AI use still
marks its calls not chargeable, and a call with no org is never charged. A
not-known row is never charged inline nor by the sweep. A healthy process
decides it, by the app's rule then:

- **The `aiChargeSettle` job** (every tick, once for the install) reads the
  oldest 200 not-known rows that have an org, whatever their age, through a
  partial index that holds only those rows. With none, that is one probe of
  an empty index a tick for the whole install, not a read per org; with
  many, a tick decides at most 200 and the rest follow, oldest first. While
  the app does not charge for AI use, at rest or in a process whose own
  init failed, it makes no query and the rows are left, never charged.
- **An exempt org's rows become not chargeable**, by one statement per org
  that matches only rows still not known; no account is opened for it.
- **Every other org's rows become chargeable and are charged**, if the
  install had opened a billing account by the time the call was made. An
  account is opened only while the app charges (the sweep opens one for every
  org it charges, each tick), so a row from before the install's first was
  written while the app did not charge: it becomes not chargeable, and a
  deploy that turns charging on never charges a fault from before (review
  rounds 1 and 2). The job reads that first account's date once a run, only
  when there are rows. Each row is decided in one transaction under the
  account row the charge takes; within that transaction: the row is set
  chargeable by a statement that matches only while it is still null, then
  charged as any row, priced and dated as of the call. Two processes, or a
  process deciding the org exempt meanwhile, leave the second nothing to set,
  so a row is decided once and charged at most once. An `exempt()` that
  throws charges the org, as everywhere else. A local call, or one on the
  org's own key with no own-key fee, is set chargeable and charged nothing.
- **With no price book published** the rows stay not known and wait, as the
  sweep's do. **A charge that fails** is recorded as a waiting charge
  (t-1233), which the sweep retries whatever its age, and the row is set
  chargeable so it is not decided again; one from before the install first
  charged is set not chargeable instead, and nothing is recorded.

**The known limits:** an org whose exemption began or ended during the
fault is judged by its status when the healthy process decides, not at the
call; and an install that charged, stopped charging, and had a fault while
not charging has that use charged when charging resumes, since its first
account predates the fault.

**The watermark only passes a row that is settled**, and stays an hour
behind the newest row it has settled, so a cost row committed late is still
found. A row is settled when it has a part-0 entry, or when it is never
charged (not chargeable when made, local, own key with no fee: see
[Zero charges](#where-a-debit-happens)), which needs no entry because
pricing it again gives the same answer. A row that should be charged and
cannot be is recorded as a zero entry with its `notCharged` reason
(`refused_unpriced`, `unpriced_cost`) rather than skipped, so one bad row
never stalls an org's sweep.

- **No version was in force at the row's `createdAt`** (admitted work that
  ran before the first version was published): the row is priced by the
  earliest published version, and the entry says so (`lateVersion: true`).
- **No version is published at all**: the sweep does nothing for that org
  and config health says charging is chosen with no price list. The rows
  wait.
- **Any other failure** (the database, a bug) is remembered (t-1233). The
  cost row gets a `FailedAiCharge`: when charging it first and last failed,
  and the last error's class or code, never its message. It is written by
  `recordChargeFailure()` in a statement of its own after the failed charge,
  never inside its transaction, so a failing charge cannot take the record
  with it; a record that cannot be written is logged, and the row is still
  within the sweep's day. Only a chargeable row's charge is ever tried, so
  only one can be recorded. The sweep's new-rows pass leaves recorded rows
  out; after it, a retry pass takes what the new rows left of the run's 200
  (at least 50) of the org's records, the
  longest since tried first, **whatever their age**, and charges each. A
  charge that goes through (or finds the row already charged, or the org
  gone) deletes the record; one that fails again moves its last failure. A
  record whose cost row has been pruned cannot be charged and stays, failed
  with `cost_row_missing`, for staff. Rows waiting for a price book are not
  a failure, and while they wait the retries wait too.
- **A late charge is an ordinary one.** It is priced as of the call's time
  and dated by it (`occurredAt`). It may take the balance below zero, as any
  debit of use already had can: the reserve check refuses new work, never a
  charge for work done.
- **The day's look-back is a backstop on the scan, and nothing more.** The
  sweep never looks for new rows more than a day back, which bounds its
  query after the watermark has stood still. A chargeable row older than
  that whose inline charge never ran, and that no failure record holds, is
  left uncharged. It no longer protects exempt use or use from before
  charging was on: the row's own mark does that, at any age, so when an
  exemption ends none of its use is charged, its last minute included
  (t-1235, on the owner's ruling of 12 Dec 2026 that the last day being
  charged was a gap).
- **Staff try one now** (t-1237). Beside the write-off, staff may try one
  waiting charge, or every one listed, at once, and are told for each
  whether it was charged (and for how much, in the org's unit), was already
  charged, or failed again with its code. A charge that goes through leaves
  the list; one that fails stays, its last failure and error moved. **It
  works whatever the org's status now**, exempt or suspended included: the
  use was made while the org was charged, so it is owed, and `chargeCostRow`
  decides by the row's own mark, so the staff retry calls it directly while
  the sweep and the inline charge stay as they are. The charge may take the
  balance below zero, as any late charge can, and the confirmation says so
  before staff press it. Same guards as the write-off: platform staff only, from
  the install org, audited (`org.balance.charges_retried`, with each
  outcome), at most 100 a request, and refused, trying none, when any named
  charge stopped waiting since the page was loaded (checked under the
  account row; each charge then takes it itself, so a racing sweep charges
  it once and the retry answers already charged, or written off when staff
  wrote it off in between). A failed write to a record after its charge is
  logged and passed, so the act is always answered and audited with what it
  charged. A charge whose cost row
  has been pruned (`cost_row_missing`) cannot be priced: its line says so
  and offers only the write-off, and naming one refuses the retry.
- **Staff write one off.** On the org's page, its waiting charges are listed
  (when the call was made, what it was, how long it has failed, the error's
  code), and staff may write off one, or every one listed, with a reason:
  each gets a `USAGE` entry of zero whose `notCharged` is `written_off` and
  whose reason is staff's, and its record is deleted, so it is never retried
  and the ledger's CSV shows it. Platform staff only, from the install org,
  audited (`org.balance.charges_written_off`); refused, writing off none,
  when any of them stopped waiting since the page was loaded.
- **Config health warns after an hour** (`ai_charging_sweep_failing`,
  critical) while any org has a charge that has waited the app's level,
  whatever the org's status or exemption, until none waits: an exempt or
  suspended org's sweep does not run, so only a person ends its wait. The
  level is `setAiCharging({ waitingChargeAlertMinutes })`, whole minutes
  from 1 to 1440 (a day), 60 by default, checked, frozen and rolled back
  with the rest of the definition. The check also lists an active, charged
  org whose sweep **runs** have failed as a whole that long: a run that
  throws before it can try its rows sets the account's
  `chargeSweepFailingSince`, and a run that completes clears it, since rows
  such a run never tried still age out after a day. It names nothing but
  each org's id and name (`failingChargeSweeps()`), and no amount.
- **When the org changes.** While it is exempt or suspended, the sweep does
  not visit it, so Sunrise does not retry its waiting charges by itself, and
  the box on the org's page says so. They stay owed and listed until staff
  try them now or write them off, or until the org is charged and active
  again, when the sweep charges them (t-1237's call: t-1235's rule keeps the
  debt, it does not collect it while the app says the org is not charged).
  Erasing the org ends them with it (Cascade).

**Exactly once per cost row** is the unique key on `(costLogId, part)`: the
inline debit and the sweep can both try, and the second is a no-op.
`chargeCostRow` inserts part 0 with `ON CONFLICT DO NOTHING` semantics
(`createMany` with `skipDuplicates`, as the webhook's ledger does) and stops
when nothing was inserted.

**Why not one transaction with the cost row.** It was the simpler shape, and
rejected: a debit that failed would roll the cost row back with it, and a
cost row lost is spend the caps and the cost reports never see. `logCost`
exists to be forgiving for that reason.

**Why in `logCost` and not at each caller.** It is the one place every cost
row is written, so chat, workflows, evaluations, knowledge ingestion and an
app's own calls are all charged, and a new caller cannot forget to.

**Labelling a debit.** `LogCostParams` gains an optional `activity`: a short
key the app chooses (`report_draft`). It is stored in the cost row's
metadata and copied to the entry's `activityKey`, and is what the org's
billing page groups by. Left out, the entry shows the cost row's
`operation`.

**Zero charges.** A call that is not charged (not chargeable when made,
local, own key with no fee) gets no entry. A charged call whose charge rounds to zero gets an
entry of zero, so the sweep can tell it was settled; so does a call that
should have been charged and could not be (`refused_unpriced`,
`unpriced_cost`), with the reason in the entry's `notCharged`.

### The general debit

For anything else the app sells from the same balance:

```ts
debitBalance(orgId, {
  activity: 'export_pdf',
  amountMicros: 2_000_000n,
  idempotencyKey: exportId, // unique per org and activity: a unique index on (orgId, activity, idempotencyKey)
  reason: 'PDF export', // shown to the org
});
// → { status: 'debited', entryId, balanceAfterMicros }
//   | { status: 'already_debited', entryId }
//   | { status: 'refused', why: 'below_reserve' | 'no_balance' }
```

It runs the same transaction as a usage debit, under the same lock, and
draws from lots in the same order. Unlike a usage debit it **checks the
reserve inside the lock and can refuse**, because the app calls it before
doing the work, not after. A debit that spans lots is one entry per lot,
as a usage debit is; the first carries the key.

`refundDebit(orgId, { entryId })` gives a general debit back, for work the
app then could not do. It takes any entry of the debit, and for each of the
debit's entries writes an `ACTIVITY_REVERSED` entry of the opposite amount
naming the entry it reverses (unique, so a second call does nothing):

- to the same lot, raising its remainder, when the lot has not lapsed;
- as a new grant lot of that amount that never expires, when it has, or
  when the debit drew from no lot (a shortfall), in which case it settles
  the shortfall first as any new lot does.

So the three invariants hold after it. While the app does not charge for AI
use both throw, since there is no balance to draw.

### The reserve check

**New work is refused when the org's balance is at or below zero, or below
the app's `reserveMicros`**. Work already running
finishes.

The existing gate runs before every vendor call, including the tenth call of
a workflow that started an hour ago. Refusing there would stop running work,
which the feature rules out. So the gate needs to know whether a call
belongs to work already admitted:

- **`withAdmittedWork(fn)`** marks everything `fn` does as admitted
  (async-local, on `globalThis` for the reason `paidCallHold` is). The chat
  handler wraps a turn in it after the turn's own check passes; the workflow
  engine wraps an execution's steps, including one resumed by the
  maintenance tick or after an approval, since an execution that exists was
  admitted when it started.
- **`spendCapRefusal` gains a fourth cap, `balance`.** For a paid call on
  the platform's key by an org that is charged, outside admitted work, it
  reads the balance and refuses below the reserve. Inside admitted work it
  does not read it.
- **`mayStartWork(orgId)`** answers the same question for an app, and for
  the places that start work: a chat turn (beside `checkBudget`), a workflow
  execution, an evaluation run, a scheduled or webhook-triggered run. Each
  refuses to start, with the `balance` code, before wrapping the work.
- **A call nobody wrapped is new work.** Knowledge ingestion, an embedding,
  a one-off completion: each is gated at its own call. That is the safe
  default: a new call site is held to the balance until someone decides it
  is part of something already running.

**Both limits apply** (owner ruling). The order in `spendCapRefusal` is the
global cap, the org's cap, the balance, then a chat turn's hold. The first
reached is the one named, so an org admin with credits left who is stopped
by the monthly limit is told it was the limit. `SPEND_CAP_CODES`, the
operator message and the user-facing error registry each gain a `balance`
entry.

**Own-key calls** are held to the balance only when the app charges an
own-key fee. With no fee the vendor bills the org and the platform is owed
nothing.

**Under per native token with no fallback markup**, the same gate refuses a
call on a model the org's version has no rate for, inside admitted work too:
there is no price to charge it at. It is the `unrated` cap (`model_unrated`,
"Model Not Priced"), named after the monthly caps and before the balance,
since a top-up would not make the call priced. On the platform's key only (an own-key call is priced by the own-key fee, never
a token rate; a local call costs nothing). The provider manager passes the
call's model (`chat`, `chatStream`, `embedMany`, `transcribe`,
`transcribeStream`); no other cap reads it. The org's version and balance
key are read as of now and cached per org for ten seconds, as the balance
is.

**The gate's read is cached**, as the caps' totals are: the balance per org
for `SPEND_TOTAL_TTL_MS`, reduced in-process by each debit this process
makes. Another process's debits are seen when the entry expires, so until
then this process may think the balance higher than it is and admit work a
fresh read would refuse. That is bounded by what the org spends in ten
seconds, and is the same trade the caps make. A purchase or a grant made by
another process is likewise seen up to ten seconds late, which refuses work
for that long after a top-up. The gate's read lapses nothing: it subtracts
the remainder of lots past their date from the counter it read.

### Beside the monthly budget

§110's `quotas.monthlyBudgetUsd` is unchanged and still counts vendor cost
in US dollars on the platform's keys. A plan's `aiBudgetUsd` still writes
it. The balance is a second, independent limit in the app's unit. An app
that wants only the balance leaves the budget unset.

### Expiry

A per-org maintenance job (`balanceExpiry`, hourly) takes the account row,
and for each lot past its `expiresAt` with something left writes an `EXPIRY`
entry for the remainder, zeroes the lot and lowers the counter. The job is
the backstop for an org with no activity: every other writer does the same
for the lots that are due before it draws ([Lots](#lots)), so the hour
between runs never lets a lapsed lot be spent.

**A plan's allowance** is a lot made when a period starts:

- for a subscription at the provider, when the webhook's sync sees the
  period move on (where `closeSyncedPeriod` already acts), for the new
  period, expiring at its end;
- for a plan assigned by hand, by the same job at the start of each UTC
  month, expiring at the month's end.

One per org and period start, whatever the plan (t-1243): checked under the
account row, with a unique key on (org, plan, period start) behind it, so a
replayed webhook or a second instance makes one. The amount is the allowance in the version the org is on
when the period starts. An org that changes plan mid-period keeps the lot it
has and gets the new plan's at the next period.

### Grants, adjustments and offline purchases

Platform admin only, each with a reason, each audited:

| Act                 | Makes                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------- |
| A grant             | A lot with no money value, and a `GRANT` entry                                            |
| An offline purchase | A lot with the amount, currency and reference staff give, and an `OFFLINE_PURCHASE` entry |
| An adjustment up    | A lot with no money value, and an `ADJUSTMENT` entry                                      |
| An adjustment down  | `ADJUSTMENT` entries drawing from lots in debit order                                     |

An offline purchase's currency must be the org's billing currency. Its
reference (an invoice number, a bank transfer's) is free text of the
operator's, shown in the CSV so the accountant can match it.

## The provider interface

Additions to `BillingProvider`, all optional, so an adapter a fork already
has keeps compiling and simply cannot do them (`platform.downstream`).

```ts
interface BillingCapabilities {
  oneOffCheckout: boolean; // sell a pack
  chargeWithoutCustomer: boolean; // automatic top-up
  refundEvents: boolean; // tells the platform of refunds and disputes
}

interface BillingProvider {
  // … §139's methods, unchanged …

  /** What it can do beyond subscriptions. Left out: none of it. */
  readonly capabilities?: BillingCapabilities;

  /** A hosted checkout for one pack, paid once. */
  createPackCheckout?(input: {
    orgId: string;
    orgName: string;
    customerRef: string | null;
    purchaseId: string; // the platform's BillingPayment id: written to the payment's metadata
    priceLookupKey: string;
    currency: string;
    savePaymentMethod: boolean; // so a later charge can be made without the customer
    tax?: TaxInstruction; // billing.md, t-1210; left out: no tax
    successUrl: string;
    cancelUrl: string;
  }): Promise<{ url: string; customerRef: string }>;

  /**
   * Charge this customer for this pack, without them present. Idempotent on
   * purchaseId: a repeat answers what the first did.
   */
  chargeForPack?(input: {
    orgId: string;
    customerRef: string;
    subscriptionRef: string | null; // a merchant of record charges it to the subscription
    purchaseId: string;
    priceLookupKey: string;
    currency: string;
    tax?: TaxInstruction;
  }): Promise<
    | { status: 'paid' | 'pending'; paymentRef: string }
    | { status: 'needs_customer'; paymentRef: string; actionUrl: string }
    | { status: 'declined'; paymentRef: string | null; reason: string }
    | { status: 'no_payment_method' }
  >;

  /** The payment as the provider holds it now; null if it does not exist. */
  fetchPayment?(paymentRef: string): Promise<ProviderPayment | null>;
}

interface ProviderPayment {
  ref: string;
  customerRef: string;
  orgId: string | null; // from metadata, as a subscription's is
  purchaseId: string | null; // from metadata
  status: 'pending' | 'paid' | 'failed';
  currency: string;
  amountMinor: bigint; // paid, before tax
  taxMinor: bigint;
  refundedMinor: bigint; // of amountMinor: before tax, see billing.md; refunds that stand
  refunds?: readonly ProviderRefund[]; // t-1239: one by one, when the adapter can list them
  dispute: 'none' | 'open' | 'lost' | 'won';
  invoiceRef: string | null;
}
```

`BillingEvent` gains a kind, `payment_changed`, and an optional
`paymentRef`. A paid checkout, a failed one, a refund and each step of a
dispute are all that one kind: **the event says a payment changed, and the
platform fetches it**, which is §139's rule for subscriptions carried over.
`ProviderSubscription` gains `currency`.

**How the platform refuses what an adapter cannot do.** Each route and
setting asks the capability first and answers `provider_cannot` with a
sentence saying what the active provider lacks. Config health lists it once:
the app sells packs and the provider has no one-off checkout, say. Nothing
is half-enabled.

**Why "charge this customer for this pack".** Stripe does it as a payment
made off-session against a saved card. A merchant of record (Paddle) does it
as a one-off charge added to the customer's subscription. The method names
neither: it takes the customer, the pack's price and an idempotency id, and
answers whether it was paid, needs the customer, or was declined. An adapter
that can only do it for a customer with a subscription says
`no_payment_method` for one without.

### Stripe's mapping

| Platform             | Stripe                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `createPackCheckout` | A Checkout Session, `mode: 'payment'`, the price by lookup key, `currency`, `invoice_creation.enabled`, and `payment_intent_data.setup_future_usage: 'off_session'` when saving                                                                                                                                                                                                                                                                                    |
| `chargeForPack`      | An invoice (`collection_method: 'charge_automatically'`, `auto_advance: false`, `pending_invoice_items_behavior: 'exclude'`, the org and `purchaseId` in its metadata, `automatic_tax` when the instruction calculates) with the pack's price as its one line (`pricing.price`), finalised, then paid `off_session` with the customer's newest saved card; each step's idempotency key is `sunrise-top-up:<purchaseId>:<step>`. No saved card: `no_payment_method` |
| `needs_customer`     | The error code `authentication_required` or `invoice_payment_intent_requires_action`: the bank wants the cardholder. `actionUrl` is the invoice's own page (`hosted_invoice_url`), where the same payment is confirmed                                                                                                                                                                                                                                             |
| `declined`           | Any other card error; the invoice is voided                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `fetchPayment`       | The PaymentIntent, its latest charge, its refunds by status, disputes and invoice                                                                                                                                                                                                                                                                                                                                                                                  |
| `payment_changed`    | `checkout.session.completed` and `.async_payment_succeeded` / `.async_payment_failed` in payment mode, `payment_intent.succeeded`, `payment_intent.payment_failed`, `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`; `charge.refund.updated` and `refund.failed` (t-1232)                                                                                                                                                                     |

The operator adds those events to the webhook endpoint, and gives each
pack's price its lookup key and every currency it is sold in
(`billing.md`'s setup steps gain these in t-1217).

**Tax on an off-session charge (t-1218's call).** A bare PaymentIntent
carries no automatic tax calculation, so a top-up is charged through an
invoice: Stripe Tax calculates on the invoice when the instruction says
`calculate`, and the invoice records the tax that `fetchPayment` reads
through `invoicePayments` (the payment's metadata is on the invoice, which
`fetchPayment` reads too). The instruction's shape is `billing.md`'s and
does not change; only `calculate` applies, since a saved-card charge
collects no address or tax ID. Every parameter name was checked against the
`stripe` package's types (23.1.0); **not verified** on a live account:
that an invoice line by `pricing.price` takes the price's amount in the
invoice's currency from `currency_options`, that `listPaymentMethods` lists
the newest card first, and which of the two error codes an off-session
invoice payment raises when the bank wants the cardholder. `stripe-mock`
was not in the environment.

**The smoke provider** (`scripts/smoke/`) gains the three methods, holding
payments in memory, so the smoke scripts and the unit tests' fake adapter
exercise the platform's half with no vendor. `npm run smoke:top-up` (t-1218)
is automatic top-up's.

## Buying a pack

`POST /api/v1/orgs/[id]/billing/packs/checkout`, an org OWNER only, as a
subscription checkout is.

1. Under the billing lock: refuse if the org has an open pack checkout
   (one `BillingPayment` in `PENDING` that is not a top-up, at most thirty
   minutes old), as subscriptions refuse a second.
2. Insert the `BillingPayment` (`PENDING`), with the pack, the version it
   was read from, the currency and the price expected.
3. Call `createPackCheckout` with the payment's id as `purchaseId`, and send
   the owner to the URL.

**The webhook adds the lot.** On `payment_changed`, after the event ledger
insert and the fetch (§139's steps 1 to 4), `reconcilePayment` runs under
the account row:

- **Find the payment** by `purchaseId` from the provider's metadata, else by
  its payment reference.
- **If the provider says paid and the payment has no lot**: make the lot
  (amount from the pack in the payment's own version, money value the
  provider's `amountMinor`, expiry from the pack) and its `PURCHASE` entry;
  record the tax and the invoice reference. One lot per payment is a unique
  key, so a replay or a second event makes none.
- **Then bring refunds and the dispute up to date**
  ([below](#refunds-and-disputes)).
- A paid amount that differs from the version's price is logged and the lot
  still made from what was paid: the provider's state wins, and the mismatch
  is an operator's setup error to fix.

Reconciling is idempotent on the provider's state, so replayed and
reordered events converge: a refund's event arriving before the payment's
finds a paid, refunded payment and applies both.

## Refunds and disputes

Refunds are made at the provider, by the operator. Sunrise hears what was
refunded and never why: goodwill, a pack bought by mistake and a price
correction look the same. So **a refund has no fixed effect on credits**
(owner ruling, 12 Dec 2026: "there should not be a direct deterministic
relationship between a refund and removing credits. They're two different
actions"). Sunrise supplies a record, one rule and one action, with
defaults an app can replace (t-1239). It has no refund button.

### The record

Each refund Sunrise learns of, and each lost dispute, is a
`BillingPaymentReversal` row tied to its payment, made by
`reconcilePayment` under the account row (`syncReversals`,
`lib/billing/balance/refund-decisions.ts`):

| Column                                            | Holds                                                                                                           |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `kind`                                            | `REFUND` or `DISPUTE`                                                                                           |
| `amountMinor`, `currency`                         | The money, before tax. A lost dispute's is what was paid less what was refunded                                 |
| `learnedAt`                                       | When Sunrise learned of it                                                                                      |
| `providerRef`, `reason`, `note`                   | The provider's refund reference, its reason code and any note it carried, when it gave them                     |
| `decidedAt`, `decidedBy`, `decisionReason`        | Null until decided; then when, by whom (`STAFF`, `APP`, the app's `RULE`) and why                               |
| `requestedMicros`, `removedMicros`, `reach`       | What the decision asked to remove, what the ledger took (zero for "remove nothing"), and how far it could reach |
| `movementId`                                      | The ledger movement of its `REFUND` or `DISPUTE` entries                                                        |
| `failedAt`, `failureSettledAt`, `givenBackMicros` | A refund the provider later reports failed or cancelled; when staff settled it, and what they gave back         |

- **One record per refund.** An adapter that lists single refunds
  (`ProviderPayment.refunds`, optional) gives one record each, matched by
  its reference (`key` `refund:<ref>`). One that reports only the running
  total (`refundedMinor`) gives one record per rise (`total:<n>`). A lost
  dispute is one record (`dispute`). `(paymentId, key)` is unique, so a
  replayed or reordered event makes no second record, and the rule is asked
  only when a record is made.
- **Only a paid payment's.** A payment with no lot has nothing to decide,
  so a refund reported before it is paid makes a record once it is.
- **A refund that fails** at the provider marks its record (`failedAt`).
  Listed refunds say which; a running total that falls marks the
  standing record that fits the fall (exactly, else the newest that fit
  within it, else the newest), and what stands short of the total is a new record, in the same
  report too. A listed refund that a running-total record made
  earlier already stands for makes no second record. A refund already failed when Sunrise first fetched
  it reached nobody and makes no record.
- **A dispute opened, or won,** changes nothing and makes no record: most
  are answered.
- **`BillingPayment` keeps** `refundedMinor` (the provider's total, which
  the status and the screens read), `dispute` and `disputeAppliedAt` (now:
  when the lost dispute's record was made). Its share columns
  (`refundedMicros`, `disputeMicros`), the failed-refund mark
  (`refundFailedMicros`, `refundFailedMinor`, `refundFailedAt`) and
  `otherRefundMicros` were dropped by t-1239's migration: the record holds
  what they held, one row per event.

### The rule

On each new record, the app's `refundDecision` (on `setAiCharging()`) is
given the facts and answers:

```ts
setAiCharging({
  // …
  refundDecision: (facts: RefundFacts) =>
    | { action: 'remove'; micros: bigint; reach: 'pack' | 'balance' | 'below_zero'; reason?: string }
    | { action: 'keep'; reason?: string } // remove nothing
    | { action: 'ask' }, // leave it for a person
});

interface RefundFacts {
  recordId: string; orgId: string; paymentId: string; packKey: string;
  kind: 'refund' | 'dispute';
  currency: string;
  paidMinor: bigint;     // what was paid for the pack, before tax
  refundedMinor: bigint; // refunded so far, this one included
  amountMinor: bigint;   // this refund, or the lost dispute
  reason: string | null; // the provider's reason code
  note: string | null;   // a free-text note the refund carried
  credits: {
    packMicros: bigint; unusedMicros: bigint; usedMicros: bigint; expiredMicros: bigint;
    removedMicros: bigint;   // what earlier decisions for this payment removed, less any given back
    removableMicros: bigint; // the pack less what expired and what was already removed
  };
}
```

- **How far "remove" reaches is the rule's to say.** `pack`: only what is
  left of the pack. `balance`: then the org's other credits in debit order,
  never below zero. `below_zero`: past them, leaving a shortfall that the
  next credits settle first, and a balance below zero stops new work, as
  any does.
- **Every removal is cut to `removableMicros`**, whatever the rule says:
  credits that expired are never removed again (t-1231), and credits
  already removed for the payment are never removed twice. This is the one
  thing Sunrise enforces over a rule. A refund that failed still counts what it
  removed until staff give it back, so a lost dispute or a refund made again
  in its place never removes the same credits twice: staff give the failed
  refund's credits back first, then decide the new one. While such a failed
  refund waits to be settled, a new record for the payment is left for a
  person and the rule is not asked (t-1243).
- **A rule that throws, answers anything but the three, or runs past five
  seconds** (`RULE_TIMEOUT_MS`, one limit across every record one reconcile
  asks about) leaves the record for a person and logs
  an error. A rule may be async; it runs inside the webhook's transaction
  under the account row, so it must not call the provider or wait on
  anything slow. A blank reason is no reason, and "remove 0" is "keep".
- **It is part of `setAiCharging()`**, snapshotted and rolled back with the
  rest of `initAppBilling()`. `defaultRefundDecision` is exported, so a rule
  can decide some cases and fall through to Sunrise's default for the rest.

### The action

`decideRefund(orgId, recordId, { decision, reason, actor })`, exported from
`@/lib/billing/balance` for an app's own code and used by Sunrise's route
and page, applies a decision once: remove N (cut as above, reaching as far
as the decision says) or nothing (`keep`). In one transaction under the
account row it writes the `REFUND` or `DISPUTE` ledger entries (one
movement, from the pack first), the decision on the record, and an admin
audit row (`org.balance.refund_decided`: who, why, what was asked and what
was removed). **Deciding twice is refused** (`ALREADY_DECIDED`, 409
`already_decided` from the route), by whoever decided first, the rule
included. The actor is staff (`{ kind: 'staff', userId }`) or the app's
own code (`{ kind: 'app', name, userId? }`); the rule's decisions are
recorded as `RULE` with no user.

`settleFailedRefund(orgId, recordId, { giveBackMicros, reason, actor })`
settles a refund that failed after credits were removed for it: give back
up to what was removed (an `ADJUSTMENT` lot with no money value), or zero
to leave the balance alone. Once; audited as
`org.balance.refund_failure_settled`.

The route is `POST /api/v1/admin/orgs/[id]/balance/refund-decisions`
([endpoints](../api/org-endpoints.md#an-orgs-balance-for-platform-staff)),
platform admin only, from the install org.

### Sunrise's defaults

Each is what `defaultRefundDecision` answers, and each is replaced by the
app's rule:

- **A refund is left for a person.** It changes no credits and waits,
  undecided, on the staff org page. Sunrise cannot tell goodwill from a
  refund of an unused pack, and a default may promise only what Sunrise's
  own code enforces: the record, the list and config health, not an email.
- **A lost dispute removes the pack's credits less what was already removed
  for the payment, and may take the balance below zero** (the 6 Dec ruling,
  now a default): the money is gone. Cut, as every removal is, to what did
  not expire.

### Where staff see it

On the staff org page, in the AI balance, one line per undecided record:
"£20.00 of the £40.00 starter pack was refunded on 12 Dec. 300 of its 500
credits are unused." with the provider's reason and note when it gave
them, at most what can be removed, and three acts: **remove the unused
credits** (`pack`), **remove another amount** (`balance`, never below
zero), **leave the balance alone**. A lost dispute the app's rule left for
a person shows the same way. Below them, each refund that failed after
credits were removed for it, with the amount removed: **give the credits
back** (filled with that amount) or **leave the balance alone**. The list
comes in the staff balance read (`refundRecords`), so the page makes no new
request. Every word is in the message catalogue
(`englishOnly.staff.orgAi.balance.refunds`, `…forms.refund`), so an app
can reword it.

Config health warns staff with `ai_charging_refund_undecided` while any
record has waited undecided more than a day, and with
`ai_charging_refund_failed` while any failed refund that removed credits is
unsettled (both warnings, presence only). The org sees nothing new: its
balance moves only when a decision removes credits.

**No event is emitted** when a record is made or decided. The billing
mechanisms that exist do not fit (the gate cache's balance listener; the
event hooks, which deliver to the org's own admins' webhooks; the warn
overage's notice handler), and the rule already runs on every new record.
An app that wants to act on a decision decides through its own code.

**Known limit.** While a refund is undecided the org can spend the pack's
credits; nothing holds them. What it spends is used, so a later "remove
the unused credits" finds less.

### Five apps, five rules

**1. A goodwill refund leaves the credits alone.** Staff refund £20 of a
£40 pack at the provider as a goodwill gesture. With no rule, the record
waits; staff choose "Leave the balance alone" with the reason "goodwill".
An app that always marks goodwill refunds can decide it itself:

```ts
refundDecision: (facts) =>
  facts.note === 'goodwill' ? { action: 'keep', reason: 'goodwill' } : defaultRefundDecision(facts),
```

**2. A refund of an unused pack removes it.** An org buys a pack by
mistake and is refunded in full before using any of it:

```ts
refundDecision: (facts) =>
  facts.kind === 'refund' && facts.credits.usedMicros === 0n
    ? { action: 'remove', micros: facts.credits.unusedMicros, reach: 'pack', reason: 'unused pack refunded' }
    : defaultRefundDecision(facts),
```

**3. A refund made at the provider with nobody on the staff page.** An
operator refunds from Stripe's dashboard and never opens Sunrise. An app
decides what it can and leaves the rest:

```ts
refundDecision: (facts) => {
  if (facts.kind === 'dispute') return defaultRefundDecision(facts);
  const share = (facts.credits.packMicros * facts.amountMinor) / facts.paidMinor;
  if (facts.refundedMinor >= facts.paidMinor && facts.credits.usedMicros === 0n) {
    return { action: 'remove', micros: facts.credits.unusedMicros, reach: 'pack' };
  }
  if (share <= facts.credits.unusedMicros) return { action: 'remove', micros: share, reach: 'pack' };
  return { action: 'ask' }; // spent past the refund's share: a person decides
},
```

What it leaves waits on the staff page, and config health warns after a
day.

**4. A lost dispute.** By default it removes the pack's credits less what
was removed before, below zero. An app that treats disputes as fraud and
stops the org at once keeps that; one that absorbs them answers `keep`; one
that takes only what is left of the pack answers `reach: 'pack'`:

```ts
refundDecision: (facts) =>
  facts.kind === 'dispute'
    ? { action: 'remove', micros: facts.credits.removableMicros, reach: 'pack', reason: 'dispute: pack only' }
    : { action: 'ask' },
```

**5. A fork's own refund button.** A fork builds a "Refund" button that
asks staff why, then calls the provider's refund API itself with the
reason in the refund's metadata (Stripe: `metadata.sunrise_note`, which
the adapter passes as `note`). The webhook makes the record, and the rule
reads the note:

```ts
// The fork's button
await stripe.refunds.create({ payment_intent: ref, amount, metadata: { sunrise_note: 'unused' } });

// Its rule
refundDecision: (facts) => {
  if (facts.note === 'unused') return { action: 'remove', micros: facts.credits.removableMicros, reach: 'balance' };
  if (facts.note === 'goodwill') return { action: 'keep', reason: 'goodwill' };
  return defaultRefundDecision(facts);
},
```

A fork that would rather decide after the fact calls
`decideRefund(orgId, recordId, { decision, reason, actor: { kind: 'app', name: 'refund-button', userId } })`
from its own code, once the record exists.

## Automatic top-up

Off unless an org's OWNER turns it on, and refused (`provider_cannot`) under
a provider that cannot charge without the customer.

**The settings**: a threshold (micros), a pack, and a maximum to be charged
in a calendar month (UTC), in minor units. Whether the maximum counts tax is
the app's `topUpMaximumIncludesTax`; the job never counts it on a looser
basis than the open consent agreed to, so a maximum agreed as including tax
still counts tax after the app stops counting it (t-1243).

### Consent

Card networks require the cardholder's agreement before a merchant charges a
saved card on its own initiative, and a record of what was agreed. Turning
top-up on, and any change to its three settings, shows:

- the pack and its price, and what a price rise does (below);
- the threshold that triggers a charge;
- the most that can be charged in a month, and whether that includes tax;
- that charges are made without the owner present, to the card saved at
  their last purchase;
- how to turn it off, and that turning it off is immediate.

Agreeing writes a `TopUpConsent`: who, when, the exact text shown (with the
locale), the settings, and the version the price was read from. The earlier
consent, if any, is ended. Turning top-up off ends the consent at once and
asks for nothing. A charge already sent is not recalled.

**The API renders the terms** (t-1218), from the catalogue
(`admin.billing.topUp.terms`) in the viewer's language:
`GET …/billing/top-up?thresholdMicros=&packKey=&monthlyMaximumMinor=`
answers the text and its SHA-256 `digest`, and `PUT` with the settings and
that digest renders them again and stores them only when the digest
matches. So what is recorded is what was shown, and a price that changed in
between is refused (`terms_changed`) rather than agreed to unseen.

**What a price rise does is the app's choice, and the terms say only that**
(t-1229, owner ruling: Sunrise's default text promises only what its own
code enforces). `topUpPriceRise` beside the rest of `setAiCharging()`:

| `topUpPriceRise`  | The job, when the pack costs more than the consent's `priceMinor`  | The price paragraph (`admin.billing.topUp.terms.…`)                                                                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pause` (default) | Charges nothing and pauses top-up until the terms are agreed again | `priceRisePause`: "The pack’s price can change. If it rises above this price, no top-up is charged: automatic top-up pauses until the new price is agreed to on the billing page. A price that stays the same or falls is charged as it is when each top-up is made." |
| `charge`          | Charges the price in force, never past the monthly maximum         | `priceRiseCharge`: "The pack’s price can change. Each top-up is charged at the price in force when it is made, and never past the monthly maximum."                                                                                                                   |

The consent stores the wording for the rule in force when it was agreed. A
consent agreed before t-1229 keeps the text it was agreed under (which
promised notice); the job applies the rule in force now, so under `pause`
such an org is paused by a rise and shown the new terms to agree to.

**A fork can reword any paragraph.** The terms are rendered through
`messagesFor(locale)`, so an app's `overridePlatformMessages()` of a
paragraph is what is shown, what the digest is made from and what the
consent stores. Reword it to say what your code does: **an app whose
wording promises notice of a price change sends that notice itself**;
Sunrise sends none before a price applies.

It needs a saved payment method: if the org has none for top-ups (a paid
pack whose checkout saved the card, or a paid top-up, at the provider in
use), top-up is turned on **paused** and `PUT` answers `cardNeeded: true`;
the owner then buys a pack through the pack checkout, which saves the card
whenever top-up is on (`savePaymentMethod`, recorded as
`BillingPayment.savesPaymentMethod`), and its payment resumes top-up as the
next section says. A card removed at the provider is found by the charge
(`no_payment_method`), which pauses top-up.

### The charge

1. **A debit that leaves the balance below the threshold marks the account**
   (`topUpDueAt`), in its own transaction. It charges nothing itself.
2. **A per-org maintenance job** (`balanceTopUps`, every tick) takes each
   marked account under the billing lock and:
   - stops if a top-up is already in flight (a top-up `BillingPayment` in
     `PENDING` or `NEEDS_CUSTOMER`): **never two at once**, by a partial
     unique index as well as the check;
   - stops if the balance is back above the threshold;
   - under any rule, stops if the org's billing currency (the account's)
     is set and is not the open consent's (t-1245): a top-up would be
     charged in it, and the monthly maximum was agreed in the consent's.
     No payment is written, `topUpPriceRoseAt` is set once, and those told
     get `emails/top-up-stopped.tsx` (`currency_changed`, naming the new
     currency and the maximum in the one agreed) once, when the pause is
     written: a further change of currency while it is paused is not told
     again. So every check below runs in the consent's currency;
   - under any rule, stops if the pack has left the price list in force
     for the org, or is listed with no price in the consent's currency
     (t-1241): no payment is written, `topUpPriceRoseAt` is set once, and
     those told get `emails/top-up-stopped.tsx` (`pack_withdrawn`, or
     `pack_no_price`, which says there is no price rather than a new one)
     once per consent and price list version. Nothing can be charged, so an
     app whose rule is `charge` is paused too;
   - under `topUpPriceRise: 'pause'` (the default, t-1229), stops if the
     pack costs more, in the price list in force for the org (its pinned
     version, if staff pinned it) and in the consent's currency, than the
     open consent's `priceMinor`, or if its price included tax when agreed
     and adds tax now at the same or a higher listed amount (t-1241): no
     payment is written, `topUpPriceRoseAt` is set, and those told get
     `emails/top-up-stopped.tsx` (`price_rise`, or `price_tax`) once per
     consent and price list version. Listed prices are compared and no tax
     is estimated, so a switch the other way (plus tax becoming including
     tax) at the same or a lower amount is not a rise, nor is a lower amount
     plus tax. The consent does not store whether its price included tax:
     it stores the published version it was read from, which cannot change,
     and the answer is read from it. An equal or lower price is charged at
     the price in force, as is any price under `charge`;
   - stops, and notifies once, if this pack would take the month's top-ups
     (paid and in flight, with tax as the app set) past the maximum. Only
     top-ups in the consent's currency are counted (t-1246), on the billing
     page's "this month" too: a currency change starts the month's count
     again in the new currency (top-ups this month in a currency the org
     returns to count again), and nothing is converted. A paid
     top-up counts what was charged; one not yet paid counts its price,
     and, when the maximum includes tax and the price does not, tax
     estimated from the org's last paid payment. A refund gives no room
     back. Those told get `emails/top-up-stopped.tsx` once a UTC month;
     raising the maximum lets them be told again. A maximum below one
     pack's price (with its estimated tax, when the maximum counts tax and
     the price excludes it) is refused;
   - inserts the `BillingPayment`, calls `chargeForPack`, and records the
     answer.
3. **The lot arrives by the webhook**, as a pack's does. `paid` straight
   from the call is not trusted to credit: the event, and the fetch, are.
   A tick that finds a top-up `PENDING` for more than five minutes fetches
   it itself and reconciles, so a lost webhook does not strand it.
4. **A top-up with no answer recorded is asked again, not left.** If the
   process dies between inserting the payment and recording what
   `chargeForPack` said, the row is `PENDING` with no payment reference and
   nothing to fetch. The next tick calls `chargeForPack` again with the same
   `purchaseId`, which the contract makes safe: a repeat answers what the
   first did. It asks again only while the org still consents (top-up on,
   a consent in force); once top-up is off it fails the top-up instead,
   since the charge may never have been sent (t-1218 review round 3). A top-up still `PENDING` after 24 hours is failed, so it can
   never block the next one for good (it is fetched once more first), and
   top-up pauses, since the provider may still settle it (t-1218 review
   round 2). A failed top-up is never lifted back to `PENDING` by a later
   event, only to `PAID`, so two are never in flight.

The job also charges an account whose balance is below its threshold with
no mark (a mark is a second statement after the debit's, and a failure of
it is logged, not raised), and never one with no open consent.

### When a charge does not go through

**Who is told** (t-1234): every top-up email goes to one list, the org's
OWNERs always and every member the app's who-may-buy answer admits
(`setWhoMayBuy()`, asked per member with no session; see
[billing.md, Who may do what](./billing.md#who-may-do-what)). With no answer
set, the OWNERs alone. A member whose account erasure has been requested
is left out of either list until the erasure runs (t-1241). "Those told"
below means that list.

- **`needs_customer`**: those told are emailed
  (`emails/top-up-needs-you.tsx`) with `actionUrl`. The top-up waits in
  `NEEDS_CUSTOMER` for 24 hours, then fails, and top-up **pauses** as after
  a decline (t-1218 review round 1), so the card is not charged again the
  next tick and no fresh link is sent each day. No balance changes. Reminders
  are not sent. **While it waits, a failure reported for the first attempt
  does not fail it**: the link is a second payment at the provider for the
  same `purchaseId`, so an event is matched on its payment reference as well
  as the `purchaseId`, and a top-up in `NEEDS_CUSTOMER` moves only on a
  payment that succeeded or on the 24 hours passing.
- **`declined`** or **`no_payment_method`**: the top-up fails, top-up is
  **paused** on the account, and those told are emailed
  (`emails/top-up-stopped.tsx`) with a link to buy a pack. **No automatic retry**: repeating a charge a bank has declined risks
  the operator's standing with the card networks, and the next debit would
  otherwise retry it every tick. A pack bought through checkout, which saves
  the card again, resumes top-up: the webhook lifts the pause when a pack
  whose checkout saved the card is paid and the pause began before that
  checkout did. Changing the settings does not lift it, nor does turning
  top-up off and on again (the pause is kept while it is off).
- **Not recalled at the provider.** A top-up failed by the 24 hours, or by
  the org's erasure, is not cancelled at the provider: its invoice page
  stays payable, and a payment made there is credited by the webhook while
  the org exists. Cancelling it needs a provider method this feature does
  not add (t-1218 review round 2, declined).
- **The answer is the job's to record.** An event for a top-up whose answer
  the job has not yet recorded (still `PENDING`, no payment reference)
  changes nothing unless it reports the payment paid; the job then records
  the decline or the cardholder's link, with the pause and the email. A
  top-up the provider fails after the job recorded `pending` pauses top-up
  in the reconcile (no email).
- **A tax the provider cannot honour** writes no payment and charges
  nothing; config health's `billing_tax_unsupported` says why.
- **A price missing at the provider** fails the top-up and pauses top-up
  with no email: it is the operator's setup, logged as an error, and the
  owner cannot fix it by buying a pack that cannot be sold either.
- **A pack withdrawn, or with no price in the consent's currency**
  (t-1241, under any rule): nothing is charged and top-up pauses with the
  price rise's reason, `topUpPriceRoseAt`, once; the job logs it once and
  not every tick after. Those told are emailed once that the pack is no
  longer sold (or has no price in the currency agreed) and asked to choose
  another, and the billing page says the same, read-only to a viewer who may
  not buy, with "Choose another pack" for one who may. Agreeing to the terms
  of another pack lifts it. Under `charge` the job still looks each tick,
  finds the pause written and does nothing more, and a pack listed again is
  charged at its price, which lifts the pause, as for a price rise.
- **The billing currency changed after the terms were agreed** (t-1245,
  owner ruling, under any rule): the account's currency is set and is not
  the open consent's, so a top-up would be charged in a currency the
  monthly maximum does not bound. Nothing is charged and top-up pauses with
  the price rise's reason, `topUpPriceRoseAt`, once; the job logs it once
  and not every tick after. Those told are emailed once that the billing
  currency changed and the terms need agreeing to again, and the billing
  page says the same ("Paused: the billing currency changed"), read-only to
  a viewer who may not buy, with "Read the new terms" for one who may.
  Agreeing to the terms again, which renders them in the new currency,
  lifts it. It is checked before the pack, so a pack with no price in the
  new currency is told as the currency change. The page shows it from the
  moment the currencies differ (t-1246), before the job has written the
  pause and ahead of a card pause or the month's maximum: until then it
  names no date ("so no top-up will be charged under them"). Only a
  charge already with the provider is shown first.
- **A price above the one agreed** (t-1229, under `pause`), or one that now
  adds tax where it included it (t-1241): nothing is
  charged and top-up pauses with its own reason, `topUpPriceRoseAt`, kept
  apart from the pause above. **Only agreeing to the terms again lifts it**
  (the settings `PUT`, which renders the terms at the new price and writes
  a new consent); a pack bought through checkout does not. Agreeing again
  lifts only this pause: a declined card's stays until a pack is bought.
  The billing page shows both prices and the way to agree again to a
  viewer who may buy, and the same facts read-only to one who may not; the
  staff org page's top-up line says why it is paused. The email is a
  courtesy: nothing depends on it arriving. The pause holds only while the app's rule
  is `pause`: an app that moves to `charge` has a paused org charged at the
  next tick, which lifts it. A charge in a currency other than the
  consent's is the currency change above (t-1245), under any rule.
- Either way the org's limits hold: with a balance below the reserve, new
  work is refused until it is topped up.

## Tax

[`billing.md`](./billing.md#tax-at-checkout) specifies tax (§145's design;
t-1209, t-1210, built on this feature's branch): the provider calculates it,
and Sunrise switches it on and passes a neutral `TaxInstruction` at checkout.
`BillingCapabilities` gains `tax` there. This feature adds two things, and
**does not assume tax is charged at purchase**.

In the UK and EU a prepaid balance may count as a voucher that can be spent
on things taxed differently, in which case tax is due when it is spent, not
when it is bought. Which applies to an app is the accountant's answer. So
each pack says when its tax is charged. **`taxAt` is read only when the app
chose the tax mode `provider`**; under `none` no checkout passes an
instruction and the provider charges the price as it stands:

| `taxAt`    | At checkout and top-up                                               | Afterwards                                                                                  |
| ---------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `purchase` | The tax instruction is passed; the provider adds and records tax     | Nothing: the lot's money value is what was paid before tax                                  |
| `spend`    | The instruction says no tax; the full price is the lot's money value | Tax is owed on value used each period, which the accountant works out from the CSV (t-1222) |

Each price also says whether it includes tax (`inclusive`) or tax is added
(`exclusive`); the adapter passes that as the provider's price behaviour,
and the operator sets the provider's price to match.

The platform never calculates tax. Under `spend`, it reports value used and
the accountant applies the rate; a report line that does it is Financial
period reporting's, deferred.

## Reading the ledger export

Until reporting by financial period is built, platform staff download the
raw record and the accountant works from it (t-1222):

```
GET /api/v1/admin/billing/ledger/export?from=2026-11-01&to=2026-12-01[&orgId=…]
```

Every ledger entry whose `occurred_at_utc` is in `[from, to)`, oldest first,
for every org or the one `orgId` names. `from` and `to` are a date (midnight
UTC) or a date and time with its zone; every date in the file is UTC. The
all-orgs file includes the entries of erased orgs, with `org_id` and
`org_name` blank: they are still the operator's record. The file is
streamed, so any range can be asked for; each download is in the admin
audit log (`billing.ledger.export`: who, the range, all orgs or which).
Platform admin only.

### The columns

| Column                                   | Holds                                                                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `occurred_at_utc`                        | When the thing happened: the AI call's time for `USAGE`, the write's otherwise. The range filters on this              |
| `recorded_at_utc`                        | When the entry was written. Later than `occurred_at_utc` only for a call the sweep charged late                        |
| `entry_id`, `movement_id`, `part`        | The entry; the entries one movement wrote (a debit spanning lots) share a movement and are numbered from 0             |
| `org_id`, `org_name`                     | Blank for an erased org                                                                                                |
| `kind`                                   | One of the kinds in [The models](#the-models)                                                                          |
| `unit`                                   | What a micro is a millionth of: the app's unit (`credits`)                                                             |
| `amount_micros`, `balance_after_micros`  | Signed whole micros of `unit`; the balance after the entry                                                             |
| `settled_micros`                         | `SHORTFALL_SETTLED` only: how much of the lot went to the earlier shortfall (its `amount_micros` is 0)                 |
| `lot_id`, `lot_kind`                     | The lot the entry drew from or made; blank for a debit past the last lot (a shortfall)                                 |
| `lot_amount_micros`                      | What the lot added                                                                                                     |
| `lot_money_value_minor`, `lot_currency`  | What was paid for the lot, before tax, in whole minor units (pence, cents) of its currency; 0 for a grant or allowance |
| `lot_expires_at_utc`                     | When what is left of the lot lapses; blank for never                                                                   |
| `payment_reference`                      | The payment or invoice reference of the lot: today an offline purchase's, as staff wrote it                            |
| `price_book_version`, `rule`, `tier`     | How a `USAGE` entry was priced: the version's number, the rule and the org's tier                                      |
| `markup_bps`, `used_fallback`, `own_key` | The markup applied in basis points; whether the fallback markup priced it; whether it was a fee on the org's own key   |
| `not_charged`, `late_version`            | Why a call that should be charged was charged nothing; whether it was priced by a version published after it           |
| `activity`, `reason`                     | What the org is shown it was for (the app's activity, else the AI operation); why, as staff or the app wrote it        |
| `cost_log_id`, `reverses_entry_id`       | The AI cost row a `USAGE` entry charges; the entry an `ACTIVITY_REVERSED` gives back                                   |

**A past period can gain entries.** A charge that failed and was charged
later, or written off by staff, is dated by the call (`occurred_at_utc`)
however late it was written (t-1233), so an export of a period already taken
can come back with more rows. `recorded_at_utc` says when each was written:
compare it with the date of the earlier export to find them.

Text someone typed (an org's name, a reason, a reference, an activity) is
made safe for a spreadsheet: a cell starting with `=`, `+`, `-` or `@` gets
a leading `'`. Number columns are never changed, so a negative amount stays
a number.

**A pack's payment.** A lot bought through the provider will carry the
provider's payment and invoice references once packs are built (t-1217,
`BillingPayment`); today only an offline purchase has a reference.

### Three figures, worked from the file

Each figure values micros at what was paid for the lot they came from:
`micros × lot_money_value_minor ÷ lot_amount_micros`, a fraction of a
minor unit. **Add the exact fractions up, and round the total once**, half
up, to whole minor units; per currency (`lot_currency`). A grant's or an
allowance's micros are worth 0.

1. **Value used in a period.** Export the period. For each row whose `kind`
   is `USAGE`, `ACTIVITY` or `ACTIVITY_REVERSED` and that has a `lot_id`:
   `−amount_micros × lot_money_value_minor ÷ lot_amount_micros` (a
   reversal's amount is positive, so it takes value back). For each
   `SHORTFALL_SETTLED` row: `settled_micros × lot_money_value_minor ÷
lot_amount_micros`. Add them up. A debit past the last lot (no `lot_id`)
   is valued when the next lot settles it, in the period of that
   `SHORTFALL_SETTLED` row.
2. **Value lapsed in a period.** Export the period. For each `EXPIRY` row:
   `−amount_micros × lot_money_value_minor ÷ lot_amount_micros`. Add them up.
3. **Amount still owed to customers at a date `D`.** Export from the first
   entry up to `D` (`to=D`), and keep the rows whose `recorded_at_utc` is
   before `D` (the balance moved when the entry was written). For each
   `lot_id`, what was left of it at `D` is the sum of its rows'
   `amount_micros` less the sum of its rows' `settled_micros`. Value each
   lot's remainder as above and add them up. A lot past its expiry by `D`
   whose `EXPIRY` row is later than `D` is still counted: it had not lapsed
   in the ledger yet.

The three reconcile: what was paid for lots equals value used, plus value
lapsed, plus what is still owed, plus refunds and disputes (t-1217), over
the same span.

**`taxAt: spend`.** For a pack taxed when spent, tax is owed on **value
used** (figure 1) in the period, so the rate applies to that figure, from
the rows whose lot was such a pack; never to `amount_micros`, which is in
the balance's unit, and never to `lot_money_value_minor` as a whole, which
is what was paid, used or not. Under `taxAt: purchase` the provider charged
tax at purchase and the file needs nothing more for it. Which packs are
which is in the price book version the lot was read from.

## Who may do what

| Who                | May                                                                                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| An org OWNER       | Buy a pack; turn automatic top-up on and off and set it; see the balance and entries                                                                |
| An org ADMIN       | See the balance and entries                                                                                                                         |
| A MEMBER           | Nothing here                                                                                                                                        |
| Platform staff     | Draft and publish versions; set an org's terms; grant, adjust and record offline purchases; try or write off a waiting AI charge; export the ledger |
| The webhook, a job | Acts as no person; its changes are audited with the provider or the job as the actor                                                                |

The OWNER row is Sunrise's default. **Who may buy a pack and set automatic
top-up is the app's to decide** (t-1225): `setWhoMayBuy()` from
`initAppBilling()`, asked after the four floors no answer lifts (a browser
session, not a support session, acting in the org, not the install org). See
[billing.md, Who may do what](./billing.md#who-may-do-what).
The same answer decides who is emailed about automatic top-up, with the
OWNERs always among them (t-1234, [When a charge does not go
through](#when-a-charge-does-not-go-through)).

Staff acts take `mayChangeOrgCommercialSettings()`, as assigning a plan
does. **The org never sees vendor cost or markup** (owner ruling): no
org-facing route returns `totalCostUsd`, a markup, a tier's rate or
`microsPerUsd`. A per-token app may show its token rates, which are its
published prices.

## Privacy, export and erasure

- **Every model here is in the org export and erasure manifests**
  (`lib/privacy/org-sources.ts`), and the two with a `User` relation in
  `SUBJECT_DATA_SOURCES` and with `onDelete: SetNull`. A subject receives
  each consent they gave whole (the text, the settings, the org), since it
  is their own act.
- **Financial records are kept, not deleted.** `BillingLedgerEntry`,
  `BillingLot`, `BillingPayment`, `BillingPaymentReversal` (t-1239) and
  `TopUpConsent` are `onDelete: SetNull`
  on the org, as `AiCostLog` is: erasing an org detaches them. The org
  manifest has no word for that today (`SourceDisposition` is `export` or
  `attribution`, and it describes the export only): t-1216 lists each model
  there for export and states the retention in the row's reason, and whether
  the manifest needs a third disposition is a call for that task to record.
  **Each of these tables is added to `BACKFILL_EXEMPTIONS`
  (`lib/tenancy/isolation.ts`) with `null`**, as `ai_cost_log` is: without
  it, `db:tenancy:enable` would hand an erased org's records to the install
  org. They hold no person's details:
  amounts, dates, kinds, the provider's references, and free-text reasons
  and references staff wrote.
- **What erasure removes**: an erased person's `userId` from their consent
  (the record of what was agreed stays until the retention job deletes it),
  and from a version they published;
  the org's account, its terms and its top-up settings, which cascade; and
  free text is scrubbed where it could name someone: a consent's stored
  terms text is the platform's own wording and stays, while a grant's or an
  adjustment's `reason` and an offline purchase's `reference` are kept as
  the accounting record they are.
- **Kept for the retention period, then deleted.** A detached ledger entry,
  lot, payment, refund record or top-up consent is deleted once it is older
  than the app's period (a refund record by when it was learned of, and a
  payment only once no record names it, t-1239)
  (t-1230): `setFinancialRecordRetention({ years })` in `initAppBilling()`
  (`lib/billing/retention.ts`), whole years from 1 to 100, its own
  registration rather than part of `setAiCharging()`. With none declared it
  is **seven years**, Sunrise's default: six years from the end of the
  financial year a record falls in, which UK company and tax law ask for,
  rounded up. **The default is a starting point, not advice**: each
  operator confirms the period its own country and business ask for.
  **A shorter period deletes, for good**, every detached record older than
  it at the job's next run. The daily `financialRecordRetention` job does it,
  and the ledger's trigger allows it because the row's org is null. Each run
  logs how many entries, lots, payments and consents it deleted and the
  cutoff it used. A run while the app's billing init has failed deletes nothing and
  logs why: the period it declared was rolled back with everything else, and
  the default could be shorter than the app meant. A live org's records are
  not pruned: its balance is the sum of its ledger. The job runs while the app
  charges for AI use; an app that stops charging keeps
  its detached records until it charges again. **A top-up consent's age runs
  from when it ended** (t-1236): it authorised every top-up charged while it
  was open, and those payments are kept for the period from their own dates,
  so a consent agreed eight years ago and ended last year stays. Erasing an
  org ends its open consent; one detached with no end date is aged from when
  it was agreed. Nothing points at a consent by key (the audit log and the
  top-up emails name its id as text only), so deleting one cannot fail or
  orphan a row. A live org's consents are never deleted.
- **The provider's own records** (the customer, invoices, payments, the
  card) stay with the provider. The export includes each payment's and
  invoice's reference so the org can ask for them.
- **Erasing an org with a positive balance** does not refund it: that is a
  commercial act for the operator, made at the provider. The erasure's audit
  row records the balance and the value of its unspent lots at that moment.
  It turns top-up off and fails any top-up in flight before it cancels the
  org's subscriptions.

## Worked example: ConQuest

Credits, cost plus markup.

```ts
setAiCharging({
  way: 'prepaid_unit',
  unit: { key: 'credits', singular: 'credit', plural: 'ConQuest Credits' },
  currencies: ['gbp', 'usd'],
  rule: 'cost_plus_markup',
  reserveMicros: 5_000_000n, // 5 credits
  topUpMaximumIncludesTax: true,
});
```

Version 1, published by staff: a credit is one US cent of charge, so
`microsPerUsd.unit` is 100,000,000. Tiers `standard` at 3,000 basis points
and `partner` at 1,500; `standard` is the default. A pack `credits_1000`
adds 1,000,000,000 micros for £9.00 or $11.00, tax exclusive, taxed at
purchase, never expiring. The `pro` plan includes 500 credits a period.

An org on `pro`, tier `standard`, starts a period with a 500-credit
allowance lot (no money value, lapsing at the period's end) and buys the
pack: a second lot of 1,000 credits worth 900 pence.

A chat turn costs the platform $0.0421:

```
costMicroUsd = 42,100
charge = 42,100 × 13,000 × 100,000,000 ÷ (10,000 × 1,000,000) = 5,473,000 micros = 5.473 credits
```

It is drawn from the allowance lot first. The entry records version 1, rule
`cost_plus_markup`, tier `standard`, 3,000 basis points. The org's page
shows 1,494.527 credits. It shows no dollar figure.

Once the allowance is spent, a call of the same size draws 5.473 credits
from the bought lot: value used, 5.473 ÷ 1,000 × 900 pence, or 4.9257 pence.
At the period's end whatever is left of the allowance lapses, at no value.

With the balance at 4 credits a new chat turn is refused: below the reserve
of 5. A workflow already running finishes, taking the balance to −2.1
credits. A top-up of 1,000 credits then leaves 997.9: the new lot starts
with 997.9 remaining, and a `SHORTFALL_SETTLED` entry says 2.1 of it went to
the earlier calls.

## Worked example: per token

```ts
setAiCharging({
  unit: { key: 'credits', singular: 'credit', plural: 'credits' },
  currencies: ['gbp'],
  rule: 'per_native_token',
});
```

Version 1: a credit is one US cent of charge (`microsPerUsd.unit`
100,000,000). For `claude-sonnet-5-5`, in `unit`: input 300,000,000 micros
per million tokens (300 credits), output 1,500,000,000 (1,500 credits), cache
reads 30,000,000 (30 credits); `fallbackMarkupBps` 2,000. A pack
`credits_5000` adds 5,000,000,000 micros (5,000 credits) for £40.00.

An org buys it: one lot of 5,000 credits worth 4,000 pence. A call with
12,000 uncached input tokens, 30,000 cache-read tokens and 1,500 output
tokens:

```
charge = (12,000 × 300,000,000 + 30,000 × 30,000,000 + 1,500 × 1,500,000,000) ÷ 1,000,000
       = 3,600,000 + 900,000 + 2,250,000 = 6,750,000 micros = 6.75 credits
```

The page shows 4,993.25 credits. The entry records version 1, rule
`per_native_token`, no fallback.

The same org then uses a model added to the catalogue yesterday, with no
rate, on a call costing the platform $0.0100:

```
charge = 10,000 × 12,000 × 100,000,000 ÷ (10,000 × 1,000,000) = 1,200,000 micros = 1.2 credits
```

The entry says the fallback was used, and config health lists the model
until staff publish a version that rates it.

## Calls made in this spec

Each is recorded on t-1214 for the owner to change.

| Call                                                                                        | The alternative                                                  |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| An org follows the current version unless staff pin it                                      | Every org stays on the version it started on until staff move it |
| Once charging is on every org is charged, bar the install org and any the app exempts       | An org is charged only once staff open an account for it         |
| A declined top-up is not retried; top-up pauses until the owner buys a pack                 | Retry on a schedule (a day, three days) before pausing           |
| A top-up waiting on the cardholder fails after 24 hours                                     | Wait indefinitely, or a week                                     |
| Detached financial records are deleted after the app's period, 7 years by default (t-1230)  | A period fixed in Sunrise, 6 years exactly, or never             |
| The consent shows five things and stores the exact text                                     | Store only a terms version number                                |
| A registered rule that throws falls back to cost plus markup                                | Refuse the call, or charge nothing                               |
| Own-key calls are held to the balance only when the app charges an own-key fee              | Always, or never                                                 |
| A dispute that is opened changes nothing until it is lost                                   | Freeze the lot while it is open                                  |
| A refund removes nothing by itself: the app's rule or staff decide (t-1239)                 | A fixed share of the lot (t-1217's refund rule, removed)         |
| A refund that fails at the provider is not given back by itself: staff decide (t-1232)      | Restore the credits automatically                                |
| A charge that failed is kept and retried until it is charged or staff write it off (t-1233) | Leave it once it is past the sweep's day                         |
| Staff are warned once a charge has waited an hour; the app may set another level (t-1233)   | 24 hours, fixed                                                  |
| Use is charged only if chargeable when made, marked on the cost row (t-1235)                | A per-org floor moved forward whenever the org is seen exempt    |
| Exempt or suspended orgs' waiting charges wait for staff to retry or write off (t-1237)     | The sweep retries them by itself, whatever the org's status      |
| A billing currency other than the consent's pauses top-up under either rule (t-1245)        | Charge it in the new currency under `charge` (before t-1245)     |
| Use made while billing setup was broken is decided by the app's rule after the fix (t-1240) | Never charged, or charged whatever the app's rule says           |
| `setAiCharging()` keeps an optional `way` with one value, the default (t-1238)              | Drop the field, or keep it required                              |

## Not built

**Money balances and billing AI use on the invoice.** An earlier design
(owner, 6 Dec 2026) offered three ways to charge: credits, a prepaid balance
held in money (`prepaid_money`), and AI use priced and added to the
subscription's invoice after each period (`postpaid`, built by t-1221 as the
`ai_charge_minor` meter, the AI charges export and `smoke:postpaid`). The
owner ruled on 12 Dec 2026 to charge in credits only, the industry's usual
shape, and t-1238 removed the other two before the feature reached main.
`setAiCharging()` refuses either value with a message saying it is not
offered.

Why: in money, the amount charged for a call becomes a price a customer can
check against the vendor's published list, so a wrong figure in Sunrise's
cost estimate or a price list is a published price, or an invoice already
sent. In credits the app sets what a credit buys, and a correction is a new
price list version. None of the apps on Sunrise charged for anything yet, so
nothing was lost.

A fork that needs a money balance or billing after the period builds it: a
new value in `AI_CHARGING_WAYS`, its balance key, its debit or record, and
its report. The ledger, the pricing rules and the price book were built to
take one, so the work is the parts named above, not a new design.

## Not decided here

- **The price list page's design.** Staff publish from an admin page (owner
  ruling), and a page is built from an agreed drawing. Until it is, t-1215's
  routes are the way to draft and publish.
- **Closing financial periods, and report lines by period**: Financial
  period reporting, deferred. It adds a guard to the ledger so an entry
  cannot be dated into a closed period.
- **Refunding from the platform**, and refunding an erased org's balance.
- **Changing an org's billing currency** once it has a money-valued lot.
- **Pruning a live org's old entries**, which needs a balance checkpoint.
- **Moving a balance between orgs**, and a balance shared by several.

## Related

- [`billing.md`](./billing.md): plans, the adapter, the webhook's rule, usage reporting
- [`../tenancy/entitlements.md`](../tenancy/entitlements.md): meters and the AI budget
- [`../orchestration/resilience.md`](../orchestration/resilience.md): the spend caps and what a refusal looks like
- [`../privacy/org-export.md`](../privacy/org-export.md): the org manifests
- [`../privacy/data-erasure.md`](../privacy/data-erasure.md): why a billing record is retained
