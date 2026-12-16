# Org Erasure

How Sunrise deletes an organisation and what goes with it (§106 t-672) — "delete
us" for a customer being offboarded. The entry point is `eraseOrg()` in
`lib/privacy/erase-org.ts`; the admin endpoint calls it. The per-person
counterpart is [Account Deletion & Right to Erasure](./data-erasure.md).

## Quick Reference

| Need                           | Use                                                                  |
| ------------------------------ | -------------------------------------------------------------------- |
| Erase an org (the only way)    | `eraseOrg()` — `lib/privacy/erase-org.ts`                            |
| The vendor erases a client     | `DELETE /api/v1/admin/orgs/[id]` (platform admin)                    |
| The export that precedes it    | [Org Data Export](./org-export.md)                                   |
| Suspend instead of erase       | `PATCH /api/v1/admin/orgs/[id]` with `{ status: "SUSPENDED" }`       |
| Proving it against a database  | `npm run smoke:tenancy`                                              |
| …at `multi`, holding documents | `scripts/smoke/tenancy-isolation.ts` section [20] (CI `smoke-multi`) |

### Anti-Pattern

**Don't** delete the row directly:

```typescript
// ❌ Leaves pending invitations into the org, and sessions pointing at an org
//    that no longer exists.
await prisma.org.delete({ where: { id: orgId } });
```

**Do** route through the service:

```typescript
// ✅ One transaction: invitations, session pointers, the org — and the cascade.
//    Then, after it commits, the org's storage prefix.
import { eraseOrg } from '@/lib/privacy/erase-org';

const { members, pendingInvitations, sessionsCleared, storageSwept } = await eraseOrg({
  orgId,
  actor: { kind: 'user', userId: session.user.id, clientIp: getClientIP(request) },
});

// A job with no user names itself instead. Never pass a made-up user id.
await eraseOrg({ orgId, actor: { kind: 'system', name: 'app.org-stage-job' } });
```

## What goes, and what stays

**First, with billing on, the org's subscriptions at the payment provider are
cancelled** (§139 t-1094, `lib/billing/erase.ts`): every live subscription of
every customer the org has there, found by the stored reference and by the
provider's search of customer metadata. The billing rows are the platform's
only link to that customer, so this happens before anything is deleted, and a
refusal from the provider stops the erasure with nothing deleted. While the
org may still be paying at a provider that is not switched on, erasure is
refused (`409 BILLING_NOT_CANCELLED`); see
[Billing: Privacy](../billing/billing.md#privacy).

Then one transaction, in this order, and then a storage sweep:

1. **Pending invitations into the org** — `Verification` rows whose metadata
   names it. They have no FK to `Org`, so nothing else would remove them, and
   an invitation accepted after the org was gone would create a membership
   the database refuses.
2. **The `activeOrgId` pointer on every session still acting in the org** is
   set to null. `session` is better-auth's table and carries no FK, so the
   pointer is cleared by hand before the row it names goes. The guard then
   resolves null to the install org at `single` and refuses with `no-org` at
   `multi` until the user switches or is invited somewhere. One window to
   know about: the session cookie cache (5 minutes,
   [security.md](../auth/security.md)) can still present the erased org as the
   session's active org until it expires; every guarded request in that window
   is refused at entry (`not-a-member`, since the membership is gone), and
   `GET /api/v1/orgs` plus the switch — the two routes that do not enter the
   org — remain the way to another org, as they are for a suspended one.
3. **The org row.** Memberships and the four credential kinds cascade from it
   (`onDelete: Cascade` on each) — nothing here enumerates them, and a model
   that joins the org later joins the cascade by declaring the same policy —
   a fork's org table included. `org-sources.test.ts` fails on any `orgId`
   model whose `Org` relation is missing or declares neither `Cascade` nor
   `SetNull` (§109 t-737).

   **Financial records are detached, kept, then deleted** (§144). An erased
   org's ledger entries, lots, payments, refund records (t-1239) and top-up
   consents are `SetNull`, as its cost rows are. The daily
   `financialRecordRetention` job deletes the detached entries, lots,
   payments, refund records and top-up consents once they are older than the
   app's period (a consent by when it ended, t-1236; a refund record by when
   it was learned of, and a payment only once no record names it, t-1239): `setFinancialRecordRetention({ years })` in `initAppBilling()`,
   seven years when it declares none (t-1230). Seven years is a starting
   point, not advice: each operator confirms the period its own country and
   business ask for. A shorter period deletes, for good, every detached
   record older than it at the job's next run, and each run logs how many of
   each it deleted and the cutoff. A run after the app's billing init failed
   deletes nothing. See
   [Prepaid balances: Privacy](../billing/prepaid-balances.md#privacy-export-and-erasure).

   Two things about the cascade were measured, not assumed (§106 t-730),
   against Postgres as the restricted role with the policies on. First, an
   org holding knowledge documents erases cleanly, though
   `ai_knowledge_document.knowledgeBaseId` is `ON DELETE RESTRICT`. The
   knowledge base's cascade fires first, but every direct cascade from the org
   is queued before the RESTRICT check the knowledge base's deletion queues,
   so the documents are gone by the time it runs. Second, erasure doesn't
   depend on which org the caller is in. It reads and writes only system
   tables (`Org`, `OrgMembership`, `Verification`, `Session`), and foreign-key
   actions bypass row security. So it works from inside another org (an
   admin's session) and from no org (an admin API key) alike.

4. **The org's stored files, after the commit** (§109 t-736). At `multi`,
   files the org's agents upload live under `orgs/{orgId}/`
   ([Storage tenancy](../storage/tenancy.md)), and
   `eraseOrg` deletes that prefix once the transaction has committed. It runs
   afterwards because an object store cannot join a database transaction:
   deleting first would leave a rolled-back org with its files gone. The
   result's `storageSwept` says how it went — `true`, `false` (the provider
   failed; logged, and `sweepErasedOrgStorage` finishes it, below), or `null`
   (no storage configured).

   **The sweep runs once.** An agent upload already in flight in the org when
   it is erased can land in `orgs/{orgId}/` after the sweep. Suspend the org
   first (below) so no new turn starts, then erase. If `storageSwept` was
   `false`, or you erased without suspending, run
   `sweepErasedOrgStorage(orgId)` (same file) from a one-off script: a second
   `DELETE` cannot, because the org row is gone and it answers `404
ORG_NOT_FOUND`. It refuses an org that still exists.
   S3 and Vercel Blob prefix deletes follow every page of the listing, and an
   S3 per-object failure makes the result `false`.

   **Files uploaded before org prefixes existed stay.** Keys like
   `agent-uploads/{agentId}/…` name no org, so nothing can say they were this
   org's, and the prefix sweep does not reach them. Avatars stay too: they are
   the user's (`avatars/{userId}/…`), and users are not erased with an org.

**Users are never deleted.** This is ruling a on the feature, and the docblock
in `erase-org.ts` records the alternatives so it reads as a decision rather
than an omission:

- _Cascade the users_ — erases accounts nobody asked to erase, and other orgs'
  members with them. Rejected.
- _Refuse to erase an org with members_ — makes offboarding a two-step with a
  manual roster purge, and the roster purge would be the cascade anyway.
  Rejected.
- **A member left with no membership keeps their account.** Their sessions
  pointing at the erased org have the pointer cleared, and
  `activeOrgForSession` gives them the install-org default at their next
  sign-in. Deleting the account is `eraseUser()`, on their own request or an
  admin's, with a receipt.

**The admin audit rows made in the org stay, still naming it** (t-1005).
`AiAdminAuditLog.actingOrgId` has no FK, like `supportOrgId`, so the org delete
neither removes them nor nulls the column, and `eraseOrg` changes none of
them. The log is the vendor's (a system model), not the org's data. The people
on those rows are erased through `eraseUser()`, which nulls `userId`.
`erase-org.test.ts` asserts both halves: no change to the rows already there (it adds its own
`org.erase` row, below), and no relation on the
column.

**The install org is refused** (ruling b). It is the one row that always
exists; `eraseOrg` throws `INSTALL_ORG_IMMUTABLE` before opening a
transaction, and the endpoint answers 400 with that code.

**No receipt.** The org is not a data subject; the memberships that go with it
are exported to their subjects while they exist, not after.

**One audit row, written by `eraseOrg` itself** (t-1202, #1368). Inside the
transaction, after the org row goes, `eraseOrg` writes an `org.erase` admin
audit row (`ORG_ERASE_AUDIT_ACTION`) naming the org (`entityId`,
`entityName`, `actingOrgId`) and the counts in `metadata`. So it lands only
with the erasure: a refusal or a rollback writes none. Who did it comes from
the `actor` every caller passes:

| `actor`                                     | `userId` on the row | Also recorded                        |
| ------------------------------------------- | ------------------- | ------------------------------------ |
| `{ kind: 'user', userId, clientIp? }`       | the user            | `clientIp`                           |
| `{ kind: 'system', name }` (a job, no user) | `null`              | `metadata.systemActor`: the job name |

`userId` has an FK to `User`, so a made-up id such as `'system:my-job'` would
fail the insert and roll the erasure back; a system job names itself instead.
A system actor with an empty name, or a user actor whose user does not exist,
is refused before anything is touched, the payment provider included. The row
is written before the org row is deleted, so inside a support session in that
org its grant stamp is set to null by the cascade, like every other support
row's.
Callers write no row of their own: the admin route does not, and an app job
that wrote its own `org.erase` row before t-1202 should stop, or each erasure
is recorded twice. The acting user or job and the counts are also logged.

## The database part is all-or-nothing; the storage sweep is not

A throw inside the transaction rolls the whole erasure back — the org either
exists with every row, or is gone with every row. This is the opposite of
`eraseUser()`, where app-side cleanup hooks are swallowed so app trouble can
never block a person's erasure. The asymmetry is deliberate: an org erasure is
an operator action with an operator watching, and a half-erased org is worse
than a refused one.

The storage sweep (step 4) is the exception, and the only one. It runs after
the commit, so by then the org is gone; a sweep failure is reported as
`storageSwept: false` and logged, never thrown, because a throw would tell the
operator the org still exists. The operator watching is the reason it is
reported rather than swallowed.

## Suspension is not erasure

`PATCH /api/v1/admin/orgs/[id]` with `{ status: "SUSPENDED" }` keeps every row
and refuses every request into the org at the guard
([context.md](../tenancy/context.md)). Members are not signed out; their next
request is refused and `POST /api/v1/orgs/switch` is their way to another org.
Reinstating is the same write back, with nothing to repair. Suspend first when
the question is "should this customer still have access"; erase when the
answer is "and delete our data".

## Related Documentation

- [Org Data Export](./org-export.md) — give them their data first
- [Account Deletion & Right to Erasure](./data-erasure.md) — the per-person counterpart
- [Tenancy: Org Identity](../tenancy/identity.md) — the lifecycle, and the rules the members API enforces
- [Org Endpoints](../api/org-endpoints.md) — the HTTP reference
