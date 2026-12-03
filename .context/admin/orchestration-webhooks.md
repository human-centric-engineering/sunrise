# Event Subscriptions UI

Admin UI for managing event subscriptions. Each subscription delivers
matching events to **one** of two channels:

- **Webhook** — HMAC-signed JSON POST to a URL you provide. Best for
  programmatic receivers (your backend, Zapier / n8n, Slack's
  incoming-webhook URL, etc.).
- **Email** — formatted email via Resend, rendered from the same
  payload a webhook receiver would have seen. Best for human
  notifications.

One subscription = one channel. Need both? Create two subscriptions.
Both share the same retry policy, DLQ behaviour, and per-row audit
trail (`AiWebhookDelivery`).

Historically this surface was webhook-only — the model is still named
`AiWebhookSubscription` and the routes are still under `/webhooks`
for API compatibility. The `channel` column on the row discriminates
which destination fields are used.

**Route:** `/admin/orchestration/event-subscriptions` (page-level label is "Event Subscriptions" — the underlying mechanism is still webhooks)

## Pages

| Route                                              | File                                                        | Purpose                                                                            |
| -------------------------------------------------- | ----------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `/admin/orchestration/event-subscriptions`         | `app/admin/orchestration/event-subscriptions/page.tsx`      | Tabbed surface: Subscriptions list + Dead Letter Queue (URL-synced via `?tab=...`) |
| `/admin/orchestration/event-subscriptions?tab=dlq` | same page                                                   | Active deep link for the dead-letter queue tab                                     |
| `/admin/orchestration/event-subscriptions/new`     | `app/admin/orchestration/event-subscriptions/new/page.tsx`  | Create subscription form                                                           |
| `/admin/orchestration/event-subscriptions/[id]`    | `app/admin/orchestration/event-subscriptions/[id]/page.tsx` | Edit subscription + test button + deliveries                                       |
| `/admin/orchestration/event-subscriptions/dlq`     | `app/admin/orchestration/event-subscriptions/dlq/page.tsx`  | Redirect to `?tab=dlq` for back-compat with earlier links                          |

## Components

### `EventSubscriptionsTabs`

`components/admin/orchestration/event-subscriptions-tabs.tsx`

- URL-synced tabs (`useUrlTabs`) at the top of the page: **Subscriptions** (default) and **Dead Letter Queue**.
- Both tabs are server-seeded by the parent page so `?tab=dlq` deep links render without a client-side fetch flash.
- A failed subscriptions load throws to the admin error boundary. A failed DLQ load shows a "Couldn't load the dead-letter queue" notice in that tab, with no count badge, and the Subscriptions tab still works: an empty queue is the all-clear, so a failure never renders as one (#518).
- The DLQ tab also renders a Dead Letter Queue overview FieldHelp explaining what lands here and the available actions (retry, discard, bulk replay).

### `WebhooksTable`

`components/admin/orchestration/webhooks-table.tsx`

- Table columns: URL (truncated + description), events (badges, max 3 + overflow count, plus a `Scoped` badge when the row has any `agentIds` / `workflowIds` set), delivery count, active Switch, created date, row actions dropdown (Edit, Delete)
- Active filter dropdown, pagination
- Inline active/inactive toggle via `Switch` — optimistic update with revert on failure
- Row actions dropdown with Edit (navigates to edit page) and Delete (AlertDialog confirmation)
- Create button links to `/event-subscriptions/new`. The DLQ surface is reached via the tabbed nav, not a separate button.

### `WebhookForm`

`components/admin/orchestration/webhook-form.tsx`

- URL input (required) with safety hint (private IPs, localhost, metadata endpoints blocked)
- Signing secret input with auto-generate, reveal/hide eye toggle, and clipboard-copy buttons. Generating a secret auto-reveals it so the user can capture it before saving. While the field has a value, an amber notice reminds the user to copy now — Sunrise never returns the secret again after save (the API's `SAFE_SELECT` strips it from every GET).
- 12 event checkboxes from `WEBHOOK_EVENT_TYPES` (including `execution_crashed` for engine-crash alerts — see [Hooks](../orchestration/hooks.md#event-types))
- Description textarea
- **Scope block** (between Events and Retry policy): two async-search `MultiSelect`s — "Limit to agents" and "Limit to workflows". Each multi-selects from the matching admin list endpoint (`?q=` server-side search, 50-row page, names rendered on chips via a pre-fetch). Both default to empty = "all agents / all workflows". Cap: 50 entries per dimension. Filters apply **dimension-specifically** (see [Entity-Scoped Subscriptions](../orchestration/hooks.md#entity-scoped-subscriptions)) — an agent filter does not restrict workflow-typed events and vice versa.
- Retry policy block: `maxAttempts` (1–10) and `retryBackoffSeconds` (comma-separated seconds, each 1–86400). Form input is seconds; API field is `retryBackoffMs` (millisecond array). Defaults: 3 attempts with `10, 60, 300` seconds. The form blocks submit unless the array has at least `maxAttempts - 1` entries.
- Active toggle
- In edit mode, empty secret field = keep current secret

### `WebhookTestButton`

`components/admin/orchestration/webhook-test-button.tsx`

- "Send test event" button shown on the edit page between the form and delivery history
- Sends a `ping` event to the configured URL via `POST /webhooks/:id/test`
- If the subscription has no signing secret, returns an error without dispatching ("Webhook has no signing secret. Set a secret before testing.")
- Displays result inline: green "Ping delivered (status) in Xms" or red error message
- 5-second timeout, uses the same HMAC signature flow as real deliveries

### `WebhookDlqTable`

`components/admin/orchestration/webhook-dlq-table.tsx`

- Lists `exhausted` deliveries across all subscriptions the calling admin owns, plus any whose subscription was deleted — single console for the "what's currently dead-lettered" question that the per-subscription view can't answer cleanly.
- Filters: subscription, event type, From / To date range. Filter changes refetch from `GET /webhooks/dlq`.
- Each row links to its parent subscription's edit page and shows the destination recorded on the delivery, event, last response code, attempts, last error.
- A row whose subscription was deleted reads "Deleted subscription" with its recorded destination ("Destination not recorded" on rows that predate recording), has no link, and cannot be retried. It can still be discarded.
- Row actions: retry (calls `POST /webhooks/deliveries/:id/retry`, same path as the per-subscription view) and discard (calls `DELETE /webhooks/deliveries/:id`, AlertDialog confirmation).
- **Bulk replay** button hits `POST /webhooks/dlq/replay`. With a subscription filter active, replays every exhausted row for that subscription (and respects the "To" date as a cutoff); without one, replays the rows visible on the current page whose subscription still exists.
- Pagination through `parsePaginationMeta`.

### `WebhookDeliveries`

`components/admin/orchestration/webhook-deliveries.tsx`

- Delivery history table for a specific webhook
- Columns: timestamp, event type, status badge (delivered/pending/failed/exhausted), HTTP response code, attempts, last error, retry button
- Status filter (all/delivered/pending/failed/exhausted)
- Retry button for failed/exhausted deliveries
- `lastError` column shows truncated error message for failed deliveries

## Where a delivery went

A delivery row records its own destination, because its subscription holds
only the current one and can be edited or deleted (§109 t-739). The rule and
its reasoning live in `lib/orchestration/webhooks/destination.ts`; in short:

- **`destination`** is what an admin reads: the URL's **origin only**
  (`https://hooks.slack.com`), or the email address, trimmed and lower-cased.
  A webhook URL often carries its credential in the path, the query, the
  userinfo or the fragment, and no heuristic can tell a short path token from
  a route name, so the row keeps none of them.
- **`destinationFingerprint`** is a keyed HMAC of the full destination
  (`v1:…`). The origin cannot tell one Slack webhook from another; the
  fingerprint can. From a server shell, `fingerprintDestination('webhook', url)`
  answers "was this delivery sent to exactly this URL?". It is keyed from
  `BETTER_AUTH_SECRET`, so rotating that secret makes earlier fingerprints
  unverifiable.
- **Retries follow the subscription's current destination.** When that has
  changed since the last attempt, the previous pair moves into
  `previousDestinations` (`[{ destination, destinationFingerprint, until }]`),
  so the row names every place the payload was sent.
- **Deleting a subscription keeps its deliveries** (`subscriptionId` becomes
  null): the deliveries are the org's record of where its customers' data
  went — minus the erased person's own address, which `eraseUser()` redacts
  to `[erased]`, and minus what an event said about an erased person (see
  [data erasure](../privacy/data-erasure.md), steps 5–7). An email
  subscription whose recipient is erased has its address cleared and is
  deactivated, with a `webhook_subscription.recipient_erased` audit entry;
  give it a new address to turn it back on. Any edit to it needs that new address
  in the same request, since an email subscription with no address is refused. A retry of
  an orphaned delivery is refused (`409`). With no creator left to scope by,
  an orphan is shown to the admins the authorization policy permits an
  unattributed read — platform admins by default — through the
  `webhookDelivery` kind and `lib/orchestration/access/webhook-delivery-access.ts`
  (see [Rows nobody owns](../auth/authorization.md#rows-nobody-owns)). Erasing
  the org still removes its deliveries, and retention prunes orphans by age
  like any other row.
- **Erasing the admin who created a subscription keeps it running** (t-782).
  `createdBy` becomes null and the subscription goes on delivering, with its
  deliveries still linked to it; the list marks it **Creator erased**. With no
  creator left to scope by, it is shown — and can be edited, tested, switched
  off or deleted — by the admins the authorization policy permits an ownerless
  `webhookSubscription`, platform admins by default, through
  `lib/orchestration/access/webhook-subscription-access.ts`. A fork that wants
  an org's own admins to inherit a departed colleague's integrations widens the
  policy for that kind; nothing in the routes changes.
- **Rows that predate recording** are filled from their subscription's
  current destination by the `022-delivery-destinations` seed unit, which is
  the best value available rather than a record. Rows whose subscription was
  already gone stay null.

Event-hook deliveries (`AiEventHookDelivery`) follow the same rules; see
[Event hooks](../orchestration/hooks.md#deliveries).

## Channel Behaviour

| Aspect              | Webhook channel                          | Email channel                                                                  |
| ------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| Destination field   | `url` (validated by `isSafeProviderUrl`) | `emailAddress` (RFC-shape check)                                               |
| Auth                | HMAC-SHA256 via `secret`                 | None — the channel is the auth                                                 |
| Payload             | JSON POST                                | React Email template (`emails/event-notification.tsx`)                         |
| Retry semantics     | Per-subscription `maxAttempts` + DLQ     | Same (against Resend); Resend also retries on its side                         |
| Send timeout        | 5 s (`DISPATCH_TIMEOUT_MS.webhook`)      | 15 s, render and send together (`DISPATCH_TIMEOUT_MS.email`, t-808); retriable |
| Audit row           | `AiWebhookDelivery`                      | `AiWebhookDelivery` (same table)                                               |
| Config requirements | None                                     | `RESEND_API_KEY` + `EMAIL_FROM` must be set; otherwise marked exhausted        |

The generic email template renders the same `{ event, timestamp, data }`
payload a webhook receiver would get — title from the event type, a
key/value detail table for non-action fields, a `changes` block with
from→to colouring, and Approve/Reject buttons when the payload
includes `approveUrl` / `rejectUrl` (i.e. `approval_required`).

**An email send is deduplicated across its automatic retries (t-822).** A
send that times out may still have been accepted by Resend, so each one
carries a Resend idempotency key,
`webhook-delivery/<deliveryId>/<sendGeneration>/<address hash>`:

- **Automatic retries** (the in-process timer and the maintenance tick) reuse
  the key, so a retry after a timed-out send Resend accepted does not send a
  second email. Resend answers it with the original send.
- **A manual retry or a DLQ replay** bumps the row's `sendGeneration` when it
  resets the row, so it gets a new key and sends again. An admin who resends
  means it.
- **An edited address** gives a new key, so a retry after the subscription's
  address changed is a send to the new address.
- **The key lasts 24 hours** at Resend. The automatic retries all fall well
  inside that: the backoff is capped at 86,400 s per step, but the defaults
  are 10, 60 and 300 s. A retry later than 24 hours after its first attempt
  is sent again.
- **The email shows the delivery's `createdAt`**, not a per-attempt time.
  Resend refuses a reused key on a request that differs from the first
  (409 `invalid_idempotent_request`). For the same reason, a retry of a
  payload an erasure redacted between attempts fails rather than sending
  the redacted copy.
- **A first attempt the tick recovers** (below) keeps the key too: the row
  still has the `sendGeneration` it was written with. If the lost attempt
  had reached Resend, the recovery does not send a second email.

## A delivery is never left unsent

Every row awaiting a send carries a `nextRetryAt`, a new one included (#1224).
A row is written `pending` holding a claim lease (`RETRY_CLAIM_LEASE_MS`, 5
minutes), which its first attempt claims before it sends. If the process ends
first (a serverless instance frozen or recycled, a restart), the lease runs out
and `processPendingRetries` on the maintenance tick claims and sends it. If the
first attempt wakes after the tick has claimed the row, its claim misses and it
does not send. A manual retry's reset takes a lease the same way, and a manual
retry of a `pending` row still holding its lease is refused (409): it is being
sent now. Event hooks follow the same lifecycle
([hooks](../orchestration/hooks.md#a-row-is-never-left-unsent)).

- **A recovered row goes out within the lease plus however long the tick's
  idle gate is skipping**, at most `MAINTENANCE_IDLE_MAX_SKIP_MS` (30 minutes
  by default). An instance that wrote the row and died cannot disarm another
  instance's gate; this is the same bound a retry whose process died has
  always had.
- **Delivery is at least once.** An attempt whose POST succeeded but whose
  outcome was never written (the process died, or the write failed) leaves
  the row holding its lease, and the tick sends it again. A receiver should
  tolerate a repeat, for example by de-duplicating on an id in the event's
  `data`. Email is covered by the Resend idempotency key above.

Before #1224 a new row had no `nextRetryAt`, and one whose first attempt never
ran was never sent: the tick only read rows that had failed once. Rows written
before then are not swept up, since an event sent weeks late is worse than one
not sent. They show as `pending` in the deliveries list, and can be retried by
hand.

## API Endpoints

Uses admin orchestration webhook endpoints:

- `GET /webhooks` — list (includes `_count.deliveries`)
- `POST /webhooks` — create
- `GET /webhooks/:id` — get
- `PATCH /webhooks/:id` — update; sends the `version` its read returned as `If-Match` (428 without one, 412 `STALE_RECORD` when the subscription changed since, an erasure included — t-899). The edit form and the list's active toggle show a notice saying so and keep the admin's edits; see [Saves of a record that moved on](../privacy/data-erasure.md#saves-of-a-record-that-moved-on-version-t-899)
- `DELETE /webhooks/:id` — delete (its deliveries are kept; see [Where a delivery went](#where-a-delivery-went))
- `POST /webhooks/:id/test` — send test ping event
- `GET /webhooks/:id/deliveries` — delivery history (scoped to the caller's own subscriptions, plus ones whose creator was erased where the policy permits)
- `GET /webhooks/deliveries?status=&subscriptionId=&orphaned=` — deliveries in any status across the subscriptions the caller may see, including those whose subscription was deleted (where the policy permits); the route that reaches a delivered orphan, which neither the per-subscription list nor the DLQ can
- `POST /webhooks/deliveries/:id/retry` — retry failed delivery (verifies parent subscription ownership; 409 when the subscription was deleted, when the delivery is `pending` and still holds its lease (it is being sent now, #1224), or when an erasure stopped the delivery — including one an attempt stopped itself, finding its address or a person its payload names erased since the subscriptions were read, t-886)
- `DELETE /webhooks/deliveries/:id` — permanently delete a delivery row (verifies parent subscription ownership, or that it was deleted; audit-logged as `webhook_delivery.delete`, naming the delivery's origin, never an email address)
- `GET /webhooks/dlq?page=&pageSize=&subscriptionId=&eventType=&since=&until=` — list exhausted deliveries across all subscriptions the calling admin may see (their own, plus ones whose creator was erased where the policy permits), plus orphaned deliveries. Always scoped to `status=exhausted` and that scope; filters narrow further.
- `GET /webhooks/dlq/stats` — depth signal for the health dashboard. Returns `{ exhausted24h, exhaustedTotal, oldestExhaustedAt }` over the same scope. Consumed by improvement #41 (health dashboard).
- `POST /webhooks/dlq/replay` — bulk replay. Body either `{ deliveryIds: string[] }` (explicit selection, max 500) or `{ subscriptionId, before? }` (replay all exhausted rows for one subscription, optionally capped by `createdAt < before`). Loops `retryDelivery()` with concurrency cap of 5. Ownership filter skips rows the caller doesn't own. Audit-logged as `webhook_delivery.replay_batch`.

Consumer-facing:

- `POST /api/v1/webhooks/trigger/:slug` — trigger a workflow via webhook (API-key auth, `webhook` scope)

## Signing Schemes

The two outbound webhook subsystems use **different** HMAC-SHA256 signing schemes:

| Aspect            | Webhook Subscriptions                      | Event Hooks                                                            |
| ----------------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| Header            | `X-Webhook-Signature`                      | `X-Sunrise-Signature` + `X-Sunrise-Timestamp`                          |
| Format            | Raw hex digest                             | `sha256=<hex>` prefixed                                                |
| Signed content    | JSON body only                             | `<timestamp>.<body>` (timestamp-prefixed)                              |
| Replay protection | None built-in                              | Timestamp in signed string; `verifyHookSignature` rejects >5 min drift |
| Implementation    | `lib/orchestration/webhooks/dispatcher.ts` | `lib/orchestration/hooks/signing.ts`                                   |

Receivers integrating with both must check for the appropriate header to determine which scheme to verify against.

## Sidebar

Linked from the admin sidebar under AI Orchestration as "Event Subscriptions", in the Operate subgroup after Approval Queue. Icon: `Webhook` from lucide-react.

## Related

- [Scheduling & Webhooks](../orchestration/scheduling.md)
- [Admin API reference](../orchestration/admin-api.md)
