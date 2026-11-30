# Tenant Context

Which org a request — or a job, or a script — is acting for, how that is
decided, and what reads it. The second piece of the multi-tenancy programme
([design record](../architecture/multi-tenancy-design.md), Hub §106); the
identity it rests on is [`identity.md`](./identity.md). Row isolation (§107)
and the job scopes (§108) build on the primitive this page describes and are
named here only where it has to promise them something.

**At `TENANCY_MODE=single` the install org is the only answer**, and every
component on this page runs anyway — that is the point. A single-tenant
install exercises the same guard entry, the same policy arm, the same
context and the same data-layer chokepoint every multi-tenant install does,
with the install org where a tenant would be. Nothing here changes what a single-tenant install does, and
[`authorization-org.test.ts`](../../tests/unit/lib/auth/authorization-org.test.ts)
proves it by sweep rather than by sentence.

## Quick Reference

| Need                                          | Use                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------- |
| The org this call stack acts for              | `getTenantContext()` (nullable) / `requireTenantContext()` — `lib/tenancy/context.ts` |
| Run something as an org / as the platform     | `runAsOrg(orgId, fn)` / `runAsSystem(reason, fn)` — same module                       |
| Iterate every active org, one scope each      | `forEachOrg(fn)` — same module; the maintenance tick's per-org jobs run through it    |
| Arm a PROCESS-lifetime timer inside a request | `runDetached(fn)` — same module; the store is captured when `setInterval` is called   |
| Is this install multi-tenant?                 | `isMultiTenant()` — same module (`env.TENANCY_MODE`)                                  |
| How the guards decide the org for a request   | `enterSessionOrg` / `enterApiKeyOrg` — `lib/tenancy/entry.ts`                         |
| The org facts the policy is told              | `viewer.orgId` / `viewer.orgRole` on `AuthorizationPrincipal`; `scope.org`            |
| Resolve a tenant in the proxy (fork)          | `registerAppTenantResolver()` — `lib/app/tenant-resolver.ts` (Web-standard only)      |
| The header the proxy writes, the guards read  | `TENANT_HEADER_NAME` = `x-sunrise-org` — `lib/tenancy/resolver.ts`                    |
| The org a request names, on the server        | `requestOrg()` — `lib/tenancy/request-org.ts`; the only reader of the header (§140)   |
| The org a public page's host is for           | `getRequestHostOrg()` — same module; derived from `Host`, never a header              |
| The org in a log line                         | `orgId` in `getRequestContext()` / `getFullContext()` — `lib/logging/context.ts`      |

### Anti-Pattern

**Don't** read the org from the session, the header, or the tenant context
inside a handler or a policy:

```typescript
// ❌ Three different answers on a bad day, and none of them verified.
const orgId = session.session.activeOrgId ?? request.headers.get('x-sunrise-org');

// ❌ A policy that sniffs the context is testable only inside a scope, and
//    wrong for a caller holding a principal but no context.
canAdminister: async (viewer) => getTenantContext()?.role === 'OWNER';
```

```typescript
// ✅ The guard decided once, verified membership, and told everyone.
//    Handlers and jobs read the context; policies read the principal.
const { orgId } = requireTenantContext(); // in a handler or a job
canAdminister: async (viewer, resource) =>
  // in a policy
  resource?.orgId !== undefined &&
  resource.orgId === viewer.orgId &&
  orgAdministers(viewer.orgRole);
```

## The primitive — `lib/tenancy/context.ts`

An `AsyncLocalStorage<TenantContext>` (the `lib/auth/signup-mode.ts`
precedent), where

```typescript
interface TenantContext {
  orgId: string | null; // null only for a `system` scope
  source:
    | 'session'
    | 'api-key'
    | 'embed-token'
    | 'mcp-key'
    | 'resolver'
    | 'inbound-trigger'
    | 'approval-token' // a signed token naming a ROW (t-708)
    | 'public-form' // an anonymous public write the route places (a waitlist join, §125)
    | 'waitlist-link' // a waitlist email's confirm or leave link, naming an entry (§125 t-977)
    | 'system'
    | 'job'
    | 'implicit';
  role?: OrgRole | null; // the caller's role in orgId, when the entering code looked it up
  support?: SupportEntry; // the grant a 'support' entry was admitted under (§121)
}
```

**One store per process, not per module graph (#1138).** Next evaluates a
module once per module graph: the route handlers in one, `instrumentation.ts`
in another. A `globalThis` singleton built at boot, such as the capability
dispatcher, runs the instrumentation graph's code, so a module-level store
would leave it reading an empty copy while the route that called it is inside
an org, and at `multi` its queries throw "No tenant context". So the store
lives on `globalThis` (`sunriseTenantContext`), and so do the two others such
a singleton reads: the subject context (`sunriseSubjectContext`,
`lib/auth/subject-context.ts`) and the paid-call hold (`sunrisePaidCallHold`,
`lib/orchestration/llm/spend-caps.ts`). They are shared together on purpose.
With only the tenant store shared, the dispatcher's reads would run in the
right org, but the subject store would answer `none`, which is not narrowed by
owner. A loud failure would become a quiet, over-wide read. Sharing the handle
shares no contents: a scope still covers only its own call stack.
`txScope` (`lib/db/tenancy-extension.ts`) and `invitedSignupContext`
(`lib/auth/signup-mode.ts`) stay per graph, because each is written and read
in one graph. Their docblocks and the
[`process-state.ts`](../../lib/tenancy/process-state.ts) rows say why.
[`context-shared-store.test.ts`](../../tests/unit/lib/tenancy/context-shared-store.test.ts)
loads each shared module twice and fails if any of them goes back to module
level.

- **`getTenantContext()`** — the scope, or `null` when none was entered.
- **`requireTenantContext()`** — the scope; at `multi` **throws** when none
  was entered (a request path or job nobody taught to enter one — refusing
  before a query runs wide is the only safe answer); at `single` answers the
  install org marked `implicit`, the eighth source, so a log line can tell it
  from a real entry.
- **`orgIdForCall()`** — the org a provider call is charged to or governed
  by, for a per-org control on it (the spend caps, the LLM privacy floor):
  the entered org, or at `single` the install org; `null` at `multi` with no
  org, which the eligibility gate has already refused. It never throws.
- **`requireOrgId()`** — the entered org, for a lookup that has to name it: a
  per-org unique key (`orgId_slug` on an agent, a knowledge base or a
  document, t-708) cannot be asked without saying whose `support` is meant.
  The same answers as `requireTenantContext`, and the `system` scope is
  refused too — a global scope cannot name one org's row by slug, it has to
  search (`findFirst({ where: { slug } })` inside an org is the shape every
  slug read uses).
- **`runAsOrg(orgId, fn, { source?, role? })`** — the scope covers `fn`'s
  whole async subtree and nothing outside it. A throw does not leak the
  context to the next caller; concurrent work on the same process does not
  see it. The six ALS guarantees are pinned by
  [`context.test.ts`](../../tests/unit/lib/tenancy/context.test.ts). The
  seam **awaits `fn` inside the scope** rather than merely calling it there:
  a `PrismaPromise` is lazy and reads the context when it is awaited, so
  `runAsOrg(org, () => prisma.x.findMany())` — a non-async callback — would
  otherwise hand the promise out unawaited and lose its org (§107 t-704
  measured it both ways; t-706 fixed it here rather than as a rule for every
  caller).
- **`runAsSystem(reason, fn)`** — the audited platform bypass: no org, and
  the reason logged at `info` on every entry. For genuinely global work
  only; at `multi` this is the one scope the data layer lets through
  unscoped — it sets `app.bypass_rls` for the transaction instead of an org
  (below).
- **`runAsCredentialLookup(credential, fn)`** (t-709) — the same null-org
  system scope, for the ONE read that learns which org a credential belongs
  to: a key hash, an embed token, an MCP key, a trigger row, an execution
  named by an approval token. Logged at `debug`, because it runs once per
  credential-authenticated request and an `info` line per entry would drown
  the signal `runAsSystem`'s log exists to give (an unexplained bypass); the
  sites are enumerable by grep, and what an audit needs is that nothing but
  the lookup — and the credential's last-used touch, which rides with it —
  runs inside one.
- **`runAsCrossOrgCount(reason, fn)`** (§107 t-752) — the same null-org
  system scope, for a read-only count of who uses a piece of global config
  across every org (a provider, model, capability, tag or profile). Logged at
  `debug` for `runAsCredentialLookup`'s reason: the admin pages ask on every
  load. It has one caller, `lib/orchestration/admin/global-config-usage.ts`,
  which names only the caller's own rows and returns another org's as
  numbers, and `tests/unit/lib/tenancy/cross-org-count-sites.test.ts`
  (always-run) fails naming any other. Nothing makes the scope itself
  read-only; that module's queries do, which is why it is confined there.
- **`runAsLivenessProbe(fn)`** (#1262) — the same null-org system scope, for
  the database liveness probe's `SELECT 1` in `getDatabaseHealth()`, which the
  unauthenticated `/api/health` route calls with no org to enter, and in
  `checkDatabaseConnection()` (t-1055). Logged at `debug` for
  `runAsCredentialLookup`'s reason: monitors poll it every few seconds. It
  reads no rows, is called from one file, `lib/db/utils.ts`, and
  `tests/unit/lib/tenancy/liveness-probe-sites.test.ts` (always-run) fails
  naming any other.
- **`runAsFounderRelease(userId, fn)`** (t-1084) — the same null-org system
  scope, for `releaseFoundedSignupOrgs()`'s one statement, which releases the
  signup orgs one founder can now act in. It runs on an auth hook's stack,
  which entered no org, on every sign-in at `multi`, so it is logged at
  `debug` for `runAsCredentialLookup`'s reason. It is called from one file,
  `lib/tenancy/lifecycle.ts` (`completeFoundedSignupOrgs()`), and
  `tests/unit/lib/tenancy/founder-release-sites.test.ts` (always-run) fails
  naming any other.
- **`runAsFounderJoin(userId, fn)`** (found in §139 t-1096) — the same, for
  the batch `writeNewUserMemberships()` sends when a founder's own membership
  is written: the membership upserts and the raw removal of their signup org's
  awaiting-founder mark. It runs on an auth hook's stack (the user-create hook,
  the sign-in heal), which entered no org; without it every self-serve signup
  at `multi` lost its founder's membership. Logged at `debug`, called from one
  file, `lib/tenancy/membership.ts`, and pinned by the same test.
- **`runDetached(fn)`** (§108 t-715) — runs `fn` outside every scope, for
  arming something whose lifetime is the **process's** from inside a request.
  Synchronous and unawaited, unlike the runners above: a caller arms a timer
  rather than running a query. It has **no caller in the tree** since §39 t-718
  took the stateful MCP transport, which is why the rule matters more than the
  count. See "A timer is stamped where it was armed" below.
- **`forEachOrg(fn)`** — one `runAsOrg` scope per `ACTIVE` org, sequential on
  purpose (per-org batch caps are meaningless if every org runs at once).
  The maintenance tick's per-org jobs run through it (§108 t-711) — see
  "Background work" below.

## Who enters it — the read rule

The guards enter the org for every request they admit, from one of three
sources, and it is decided **once** ([`lib/tenancy/entry.ts`](../../lib/tenancy/entry.ts)):

| Source              | Where the org comes from                                                                                                       | Verified against membership?                                                                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolver` (header) | `requestOrg()`: an org subdomain's org (§140, from `Host`), else `x-sunrise-org` written by the proxy from the fork's resolver | **Always** — including the install org, including a platform admin. The header picks _which_ org; it never grants entry. Wins over the session for that request.                                                                                                                                |
| `session`           | `session.session.activeOrgId` (t-670)                                                                                          | When it names a non-install org, or at `multi`. **At `single`, null or the install org enters the install org with no read** — the role is the platform role projected by `initialMembershipFor`'s rule.                                                                                        |
| `support`           | the resolver header or `activeOrgId`, as for a session (t-824)                                                                 | A platform admin at `multi` who is **not** a member, admitted under the org's open support grant (`verifiedSupportGrant`), re-read every request. Role `ADMIN`, plus `support: { grantId, level, expiresAt }` on the entry and the context.                                                     |
| `api-key`           | the key's `orgId` — the org it was minted in (t-673)                                                                           | `admin` scope ⇒ a platform credential, **no org entered** (finding 13), refused (`admin-key-owner-not-admin`) once its owner is no longer a platform admin (#746). Otherwise: bound ⇒ that org, verified against the owner's membership; unbound ⇒ install org at `single`, refused at `multi`. |
| `embed-token`       | the token's `orgId` (t-673)                                                                                                    | No user to verify: the org's own status is read with the token (`resolveCredentialOrg`) — a suspended org's tokens are refused. Unbound ⇒ install org at `single`, refused at `multi`.                                                                                                          |
| `mcp-key`           | the key's `orgId` (t-673)                                                                                                      | As `embed-token`, and refused once its creator is no longer a member of the org (#1358) or could no longer mint the key there (t-1132). The transport wraps each method in `runAsOrg`; the key is deleted with its org.                                                                         |

**Why the install org needs no read at `single`.** Every user is a member of
the install org (the identity invariant) and their role in it is the platform
role's projection — the ONE statement the migration's backfill and the signup
hook also apply. Reading the row would confirm what the rule already says. It
is also what keeps the guards' hot path free of a per-request query on every
single-tenant install, and every route test that runs the real guards free of
a Prisma mock it never needed (124 test files run them; 91 mock Prisma
without `orgMembership`, 32 not at all). The row is kept in step with the
projection: a platform-role change re-applies the rule to the install
membership (ruling a, [identity.md](./identity.md#the-invariant-one-install-org-every-user-a-member)),
and the members API refuses to edit install-org roles. An invitation cannot set
one either: the invite route refuses an install-org `orgRole`, and one written
before it did is ignored (#871).

**A support entry is a session that presents as an org ADMIN** (§121 t-824).
The guards hand the policy and the handler the default user role in place of
the platform one, so nothing downstream treats the actor as a platform admin
while they are in the org, and a READ_ONLY grant refuses every write in the
guard. The rules are in [support-access.md](./support-access.md#entering-under-a-grant-t-824).

**A refusal is a 403 that names nothing.** "Not a member" and "no such org"
are one answer; a suspended org is refused with the same words. The guard's
log line (`tenancy: refused to enter an org for a request`) carries the
reason.

**Two routes do not enter the session's org:** `POST /api/v1/orgs/switch`
and `GET /api/v1/orgs` declare `tenancy: { entersOrg: false, because }`
(`WithAuthOptions`), so a member whose active org was suspended, or who was
removed from it, can still see their orgs and reach the way out — a switch
behind the refusal would lock them out of every other org they belong to. Both
handlers run outside any scope, with no org facts on the principal, and read
only the caller's own membership rows (the switch checks membership of the org
it switches _to_, or, for a platform admin at `multi`, that org's open
support grant, writing a `support.enter` audit row).
The marker carries a required `because`, like `ownership`; it is not a lever
for making a 403 go away. Sign-in helps too: `activeOrgForSession` chooses
among the user's **active** orgs, so a member of one suspended and one active
org starts in the active one; a user whose every org is suspended starts in
the most recent of them and is refused at entry, which is what suspension
means.

**A shared-settings write is refused outside the install org** (§107 t-751).
`withAdminAuth(handler, { writesSharedSettings: true })` enters the session's
org as usual, then, after the policy has admitted the caller, refuses a write
at `multi` from any org but the install org, with a 403 that says to switch
to the install org. An unbound admin API key enters no org, and the guard
admits it as the install org; `canChangeSharedSettings()` itself refuses an
empty context, so a capability dispatched with no org entered is refused.
It is the one guard check that reads which org was entered rather than
whether the caller may enter it; the rule and what declares it are in
[isolation.md](./isolation.md#the-policy).
The admin pages show the same rule as read-only before a write is tried
(§107 t-753): `getSharedSettingsAccess()` reads the request's org with
`sessionActingOrgId()` (in `lib/tenancy/entry.ts`), the derivation
`GET /api/v1/orgs` also uses. That derivation is not an entry, so it does not
verify the membership.

**Then the guard carries the org two ways:** on the principal (`viewer.orgId`,
`viewer.orgRole`) for the policy, and as the tenant context that the
route's `resource` resolver, the policy call and the handler all run inside
— one `runAsOrg` around all three, so the resolver's own query is scoped the
same way the handler's are.
A platform credential runs outside any scope.

**Also entered, by the guard-less routes themselves:** the webhook trigger
(`app/api/v1/webhooks/trigger/[slug]`) from its API key; the three embed
routes (`app/api/v1/embed/**`) from the embed token; the MCP transport
(`app/api/v1/mcp`) from the MCP key — each resolver applies the read rule
and the route wraps its handler in `runAsOrg` (t-673). **An agent invite
token enters nothing**: it is a gate the session passes through, and
`lib/orchestration/invite-tokens.ts` compares the token's org with the one
the guard entered ([agent-visibility.md](../orchestration/agent-visibility.md#org-binding-106)).
**Entered from the row, by the two routes whose credential is a signed token
naming a row rather than a principal** (t-708): the inbound trigger route
(`app/api/v1/inbound/[channel]/[slug]`) and the HMAC approval routes
(`approvals/[id]/{approve,reject,status}` and their `chat`/`embed` variants,
through `runAsExecutionOrg` in `lib/orchestration/approval-route-helpers.ts`).
Nothing has authenticated when they look their row up, so that one read —
the trigger by `(channel, workflow.slug)`, the execution by id — runs under
`runAsCredentialLookup` (`inbound-trigger`, `approval-token`; t-709 moved
them from `runAsSystem` to the quieter scope), and the row's `orgId` with its org's status goes through the same
`resolveCredentialOrg` rule a credential's does before the rest of the
request runs inside `runAsOrg(orgId, …, { source: 'inbound-trigger' |
'approval-token' })`. A refusal — no org at `multi`, a suspended org — is
the route's usual 404. The background engine drain and resume start
inside that scope and keep it. A waitlist email's confirm and leave links
(`POST /api/v1/waitlist/{confirm,leave}`, through `runAsWaitlistEntryOrg` in
`lib/waitlist/entry-org.ts`) enter the same way, as `waitlist-link`.
**The credential resolvers read their row the same way** (t-709):
`resolveApiKey` (`lib/auth/api-keys.ts`), `resolveEmbedToken`
(`lib/embed/auth.ts`) and `authenticateMcpRequest`
(`lib/orchestration/mcp/auth.ts`) each read a tenant-owned credential row
**to learn** the org the guard or route then enters, so that one lookup —
and the `lastUsedAt` touch that rides with it, which has no org to run in
either (a platform `admin` key has none) — runs under
`runAsCredentialLookup(<credential>)`. The resolver hands the org back; it
never enters it. Pinned in each resolver's unit test by recording
`getTenantContext()` inside the prisma mock at `multi` with no context.
**Background work enters it per job** (§108 t-711). Every task in the
maintenance tick — the platform's own (`lib/orchestration/maintenance/platform-jobs.ts`),
the schedules sweep, and a fork's `registerAppJob` registrations — declares a
`scope` and is run by `lib/orchestration/maintenance/job-scope.ts`:

- **`'per-org'`** — `forEachOrg`: once per `ACTIVE` org, each run inside
  `runAsOrg(orgId, …, { source: 'job' })`. Inside it the data layer stamps
  every create and, at `multi`, the policies confine every read and write —
  so a `take: 50` in the job body is a per-org cap. This is the scope for
  **every** job that touches a tenant-owned table, including the ones that
  read like global queue drains: the zombie reaper writes lease events,
  orphan/pending recovery and the scheduler start the engine (and the `void
drainEngine` continuation keeps the scope it was started in — pinned by
  test), the evaluation worker writes cases. Under the system scope nothing
  is stamped, and each of those would land a `NULL`-org row outside every
  policy for good. At `single` the one org is the install org and the run
  happens once, with the result untouched; at `multi` the results fold
  across orgs and a failing org is contained, logged with its id, and the
  next org still runs.
- **`{ system: reason }`** — `runAsSystem(reason)`, once, for genuinely global
  work: in core, the prune of the two system audit tables
  (`auditLogRetention`) and the idle gate's horizon read (the earliest
  `nextRunAt` across every org). The reason is what the audit line carries.

A tick fired from an admin's session does **not** inherit that admin's org:
each job enters its own scope, and `tests/unit/lib/orchestration/maintenance/run-tick.test.ts`
starts the tick inside a foreign org to prove it. Nor is it narrowed to that
admin's own rows: `runScopedJob` runs every job across owners
(`runAcrossOwners`, §115 t-803), so the owner layer reads a job's queries as it
reads the cron tick's ([authorization.md → The owner chokepoint](../auth/authorization.md#the-owner-chokepoint)). A fork's job with no
`scope` gets `'per-org'` — a job that forgets is scoped, never bypassing
([scheduling.md → App jobs](../orchestration/scheduling.md#app-jobs--the-fork-seam-on-the-tick)).
The smoke scripts under `scripts/smoke/` run their `main` inside
`runAsOrg(INSTALL_ORG_ID)`; `scripts/smoke/tenancy-isolation.ts` drives a
per-org job through the registry as its scenario [10].

## The fork's resolver — `lib/app/tenant-resolver.ts`

A subdomain scheme, a path prefix, a header from an upstream gateway:
Sunrise core does not know which and ships none. A fork registers **one**
resolver from the scaffold (`registerAppTenantResolver()` →
`registerTenantResolver(fn)` in `lib/tenancy/resolver.ts`); `proxy.ts` calls
the scaffold once at module scope and asks the resolver on every request.

The header contract — the `x-visitor-id` shape, and the `else` is the
security property:

```typescript
const tenantOrgId = resolveTenantFromRequest(request);
if (tenantOrgId) requestHeaders.set('x-sunrise-org', tenantOrgId);
else requestHeaders.delete('x-sunrise-org'); // strip any inbound copy
```

The proxy is the header's **sole writer**, so a client cannot pick its org by
header; the guard trusts it for _which_ org only because of that, and still
verifies membership. A resolver that throws answers `null` and the proxy logs
it at `error` — every request it throws on falls back to the session's org
while the hostname says otherwise, which must never be silent — and an answer
that is not org-id shaped (`[A-Za-z0-9_-]{1,200}`) is `null` too, so a value
derived from an inbound header can never make `Headers.set` throw. The
second half is load-bearing on its own: the proxy's
matcher skips paths ending in an image extension (`/api/v1/users/x.png`
reaches a guard unproxied), and there the header arrives unstripped — which
lets a caller enter only an org they are already a member of, exactly what
the switch lets them do. A resolver picks; membership admits. A resolver that throws answers `null` (the proxy strips
the header rather than 500-ing the site). **Web-standard only**: the resolver
runs in the proxy, so `Request`, `URL`, `Headers` and nothing that needs Node
or Prisma — answer from what you can verify without I/O (the hostname, a
signed cookie) and leave the membership check to the guard. (The proxy's
bundle already carries `lib/auth/config` through the logging context and
`AsyncLocalStorage` through `signup-mode.ts`; the constraint is on the
resolver and its module, which stay import-free.)

**On an org host the platform answers, and the resolver is not asked**
(§140 t-1138). With `ORG_SUBDOMAINS_PARENT` set at `multi`, the proxy looks
a subdomain up itself (`lib/tenancy/host-routing.ts`) and writes the
header from that answer. On every other host the resolver is asked as
above. [`domains.md`](./domains.md#how-this-sits-beside-a-forks-own-resolver)
has the rule.

**The server reads the header through `requestOrg()` only**
(`lib/tenancy/request-org.ts`). It derives an org host's org from `Host`
itself and ignores the header there, because on a path the matcher skips
nothing stripped what the client sent. Off an org host it returns the
header, as before. A whole-tree test
(`tests/unit/lib/tenancy/request-org-readers.test.ts`) fails on any other
reader of `TENANT_HEADER_NAME`, and pins the files that read a session's
`activeOrgId`.

Standing steps the scaffold carries, all enforced: a row in
`defaults.test.ts`, the `### Covered` bullet in `VERSIONING.md`, the
registrar count and `proxy.ts` as a consumer in `fork-init-seams.test.ts`,
and its row in [`fork-init-seams.md`](../architecture/fork-init-seams.md).

## What reads it

- **The authorization policy** reads the org facts from the **principal**,
  never from the context — [`auth/authorization.md`](../auth/authorization.md#the-org-input)
  has the arm and everything it deliberately does not grant.
- **The log context**: `getRequestContext()` and `getFullContext()` carry
  `orgId` inside a scope and omit it outside, so scoping a breach to an org
  is a lookup on the logs.
- **The admin layout and the maintenance wrapper** pass the session's org on
  the principal with no org role: they ask with `resource: null`, where the
  org arm grants nothing by design, so a membership read could not change the
  answer.
- **The data layer** — the section below — stamps and scopes every query by
  it, which is why `multi` throws rather than answers when nothing entered a
  context.

## The data layer — `lib/db/tenancy-extension.ts`

The client every importer receives from `lib/db/client.ts` is the base
`PrismaClient` through `withTenancy()`, a Prisma `$extends` that reads this
context below the handler (and, over it, the owner layer of §115 —
[Authorization → The owner chokepoint](../auth/authorization.md#the-owner-chokepoint)). No route, job or script learns about `orgId`.
Two behaviours, and only these:

- **Every create of a tenant-owned row is stamped** with the context's org
  — at `single` the install org when nothing entered a context — in both
  modes, one code path. The walk runs on every write whatever the root model
  (an `AiAgent` update carrying a nested `embedTokens.create`), descends
  nested `create` / `createMany` / `connectOrCreate` / `update` / `upsert`,
  and stamps **create-shaped nodes only**: an update payload is never
  stamped, because that would move a row between orgs wherever RLS is not
  enforcing. The stamp takes the form the row already uses — the scalar
  `orgId`, or `org: { connect }` when the row names a relation carrying its
  own foreign key (`creator: { connect }`), since Prisma's checked create
  form forbids the scalar beside it; which relations those are is read from
  the schema the client embeds (`lib/tenancy/classification.ts`,
  `foreignKeyRelations`). An explicit `orgId` or `org` is never overwritten;
  a create reached through the org relation itself is left to the nesting;
  under `runAsSystem` nothing is stamped.
- **At `multi` every operation on a tenant-owned model, every raw op, every
  read on a non-tenant model that reaches a tenant-owned one through a
  relation at any depth (an `include` / `select` / `_count`, a relation
  filter, a relation `orderBy` — `aiCapability.findMany({ include: { agents } })` would
  otherwise answer "no agents" for every org under the policies rather than
  fail), and — when a context exists — every write on any model runs as
  `$transaction([set_config('app.current_org', <org>, true), op])`**, the
  transaction-local GUC the `org_isolation` policies read; `runAsSystem`
  sets `app.bypass_rls` instead. An interactive or batch `$transaction`
  gets one setter at its top (the override delegates to the runtime's own
  `$transaction` with the outermost client as `this`, so a later layer's
  hooks fire inside transactions too). Reads on non-tenant models stay
  unwrapped; a no-context write on a non-tenant root passes through — that
  is `POST /orgs/switch` writing `Session.activeOrgId`. **An operation that
  needs an org and has none throws before any SQL** — a path nobody taught
  to enter an org fails loud instead of reading wide. A `$transaction`
  opened for one org refuses an op for another inside it.

  The one such path that existed — the credential resolvers' own row
  lookup, which reads a tenant-owned row **to learn** the org it will then
  enter — runs under `runAsCredentialLookup` since t-709 (above); the
  chokepoint sees a null-org system scope and sets the bypass for that one
  statement.

At `single` **no `set_config` is ever issued** and no transaction is opened
that the caller did not ask for. The design record's Spike register
([`multi-tenancy-design.md`](../architecture/multi-tenancy-design.md#spike-register))
carries the measurements behind each rule; the bypass-as-GUC choice (item 9)
is a §107 journal decision.

Enabling `multi` is only correct with the policies enabled
(`npm run db:tenancy:enable`) and the app connecting as a `NOBYPASSRLS` role
that does not own the tables — on Neon the deploy role has `BYPASSRLS` and
is never subject to a policy. The policies, the switch, the role split and
the drift probes are [`isolation.md`](./isolation.md).

## Adding process-global state — the one review step the context cannot cover

`runAsOrg` scopes a query. It does not scope a `Map`. A module-level holder
outlives the scope that filled it, so **a cache filled inside org A and read
inside org B is a cross-tenant read that every control on this page allows**:
the query that filled it was correctly scoped, and the read that served it
was not a query at all.

**Arming a repeating timer is the same review step even though it adds no
holder.** A timer inherits a scope rather than storing one, so none of the
triggers below fire and neither does the manifest test — the MCP instance was
found by reading the manifest's rows back against the tree, not by any check. If
a change calls `setInterval` (or re-arms a `setTimeout`) from anything built
lazily and kept for the process, answer
[the timer question](#a-timer-is-stamped-where-it-was-armed-not-where-it-fires)
above before going on.

So when a change adds module-level mutable state anywhere in `lib/` — a
cache, a registry, a counter, a latch, a `globalThis` bag — or arms a timer whose
work belongs to the process rather than to one org, the review step is one
question, and the answer goes in
[`lib/tenancy/process-state.ts`](../../lib/tenancy/process-state.ts) as a row:

> **If two orgs used this install, could one org's entry be served to the
> other?**

- **No, the key is unique across orgs** (a cuid, a credential id) —
  `row-keyed`, and name the key. Say so if the holder has a shared size cap:
  that is a noisy-neighbour question, not an isolation one.
- **No, it is partitioned by org** — `org-keyed`.
- **No, nothing tenant-derived goes in** — `no-tenant-data` for code
  registrations and latches, `global-config` for a cache of rows the
  classification says have no org.
- **Yes, and that is right** — `shared-by-decision`, with what it protects
  and the trigger that should make someone revisit it.
- **Yes, and it is not right** — that is a defect, not a posture. Fix it, or
  file the task and name it in the row.

**And ask it of the fill query, not just the key.** A cache can be keyed
correctly and still be filled wrongly. The test is what the query that
populates it _filters on_: an id unique across orgs (a cuid `findUnique`)
answers the same under `runAsSystem` as under an org scope, so a
system-scoped fill is harmless. Anything two orgs share — an event type, a
per-org-unique **slug**, a number — answers from an arbitrary org, or from
all of them, once `app.bypass_rls` is on. Three caches in `lib/` had that
shape and all three now refuse the system scope rather than caching under a
sentinel (§108 t-712).

`tests/unit/lib/tenancy/process-state.test.ts` fails on a holder with no row
and on a row whose holder has gone, so for the shapes it can see the step
cannot be skipped. **It cannot see a holder built by a factory it does not
know by name** — `const limiter = createRateLimiter(...)` is state, and
nothing in that syntax says so — which is why the list of stateful factories
in the test is hand-kept and why this step is written as a question rather
than as "run the tests". And even where it does fire, the test only checks
that an answer exists. **Which answer is right is this
question, and it is the reviewer's.** A cache keyed by a slug, a name or any
other label two orgs can both use is the shape to look for; it is what took
the event-hook cache a minute of every org dispatching one org's webhooks.

## A timer is stamped where it was armed, not where it fires

`runAsOrg` scopes an async subtree, and a timer callback is not in it — it is a
new one, starting from the store that was captured **when `setInterval` was
called**. So a timer armed inside a request runs, for ever, as that request:

- every line it logs is attributed to that org on the admin Logs page
  (§108 t-714 stamps entries from the context);
- at `multi` every query it makes is scoped to that org by the data layer.

The pattern that produces it is the one this codebase uses deliberately.
A lazily constructed singleton is built by whichever request reaches it first
(`platform.seam-realm` — a registry filled at boot is empty in the realm that
reads it), so its constructor runs inside that request's org, and anything it
arms inherits it until the process restarts. "Construct it eagerly" is
therefore not the fix.

**Arm it through `runDetached`.** One call, at the arming site; the callback
body needs no change.

```typescript
// ❌ Inherits the org of whichever request built the singleton, for ever.
this.sweepTimer = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);

// ✅ Every tick runs outside any scope, so its lines are unstamped.
this.sweepTimer = runDetached(() => setInterval(() => this.sweep(), SWEEP_INTERVAL_MS));
```

**Nothing in the tree currently needs this.** The one caller was
`McpSessionManager`'s eviction sweep, and the whole stateful MCP transport went in
§39 t-718; every timer in the table below keeps its context, which is the right
answer for each of them. The primitive stays because the RULE is the asset — the
next process-lifetime timer armed from a request needs it, and without it the
choice on offer is `runAsSystem` (wrong, see below) or re-deriving
`AsyncLocalStorage.exit` at the call site. `context.test.ts` pins the Node
behaviour the rule rests on, in both directions, so the day Node stops propagating
into a timer is the day that file goes red.

**The question is whether the timer's work belongs to one org at all, or to the
process** — not whether it outlives the request that armed it. That second test
is the tempting one and it is wrong: a delivery retry is armed inside a request
and fires a minute after the response, and it still belongs to that org. Most
timers here belong to one org's work, and those must KEEP their context:

| Timer                                                                                                                | Lives as long as | Scope                                                                   |
| -------------------------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------- |
| An execution's lease heartbeat (`lib/orchestration/engine/lease.ts`)                                                 | one execution    | the execution's org — it writes that org's lease row                    |
| A hook or webhook delivery retry (`lib/orchestration/hooks/registry.ts`, `lib/orchestration/webhooks/dispatcher.ts`) | one delivery     | the delivery's org — it reads and writes that org's rows                |
| The maintenance tick's overrun watchdog                                                                              | one tick         | the tick's own scope; its warning belongs to whoever triggered the tick |
| A `fetch` abort, an SSE keepalive, a retry backoff sleep                                                             | one request      | the request's; nothing tenant-visible happens in the callback           |

Detaching any of these would not fix an attribution, it would break a write: at
`multi` a create with no org in context is refused before any SQL.

**Not `runAsSystem`** for a process-lifetime timer either, though it would work. That logs
its reason at `info` on every entry — once every few minutes, for the life of
the process — and it is the audited _database bypass_: at `multi` it sets
`app.bypass_rls`, a claim about what the code may read that arming a timer is
not making. `runDetached` enters no scope, so a detached caller that asks for an
org is refused like any other path nobody taught to enter one.

## Proving it

- [`tests/unit/lib/tenancy/context.test.ts`](../../tests/unit/lib/tenancy/context.test.ts)
  — the six ALS behaviours, both modes of `requireTenantContext`,
  `runAsSystem`'s logged reason, `forEachOrg`'s one-scope-per-active-org,
  and the seam keeping a non-async callback's context. Plus `runDetached` with
  REAL timers in both directions: a timer armed through it fires with no org,
  and the same timer armed without it fires with the arming request's — the
  propagation §108 t-715 exists to interrupt, pinned so the primitive cannot
  quietly become dead weight.
- [`tests/unit/lib/orchestration/maintenance/job-scope.test.ts`](../../tests/unit/lib/orchestration/maintenance/job-scope.test.ts),
  [`platform-jobs.test.ts`](../../tests/unit/lib/orchestration/maintenance/platform-jobs.test.ts),
  [`app-jobs.test.ts`](../../tests/unit/lib/orchestration/maintenance/app-jobs.test.ts),
  [`run-tick.test.ts`](../../tests/unit/lib/orchestration/maintenance/run-tick.test.ts)
  — the job scopes: every platform task's declared scope, once inside the
  install org at `single` with the summary unchanged, once per org at
  `multi` with the fold and per-org containment, the system scope's audit
  line, and a tick started inside a foreign org sweeping every org.
- [`tests/unit/lib/db/tenancy-extension.test.ts`](../../tests/unit/lib/db/tenancy-extension.test.ts)
  — the real generated client and the real extension on a recording driver
  adapter: the stamped column on every create shape at both modes, no
  `set_config` at `single`, the exact statements and transaction boundaries
  at `multi`, the bypass GUC under `runAsSystem`, the refusal with no
  context, and the undocumented `__internalParams.transaction` the
  pass-through keys on.
- [`tests/unit/lib/tenancy/entry.test.ts`](../../tests/unit/lib/tenancy/entry.test.ts)
  — every arm of the read rule, both credentials, both modes; the install
  org's no-read at `single` asserted by the mock never being called.
- [`tests/unit/lib/auth/guards-tenancy.test.ts`](../../tests/unit/lib/auth/guards-tenancy.test.ts)
  — the three sources through the real guards, refusals, the header winning,
  the handler inside the scope the policy saw.
- [`tests/unit/lib/security/proxy.test.ts`](../../tests/unit/lib/security/proxy.test.ts)
  — `x-sunrise-org` set from a resolver and stripped without one.
- [`tests/unit/lib/auth/authorization-org.test.ts`](../../tests/unit/lib/auth/authorization-org.test.ts)
  — the org arm, the byte-identical sweep, parity and reachability with an
  org admin on the roster.
- [`tests/unit/lib/tenancy/resolver.test.ts`](../../tests/unit/lib/tenancy/resolver.test.ts)
  — the registry, including a throwing resolver answering `null`.
- [`tests/unit/lib/tenancy/process-state.test.ts`](../../tests/unit/lib/tenancy/process-state.test.ts)
  — the posture manifest against the `lib/` tree, both directions, preceded by
  a block of self-tests proving the scanner can report before a clean result
  is trusted (each one is a shape that fooled an earlier version of it).
- [`tests/unit/lib/orchestration/hooks/registry.tenancy.test.ts`](../../tests/unit/lib/orchestration/hooks/registry.tenancy.test.ts)
  — two orgs through the real context: each dispatches its own hook, signed
  with its own secret, verified against the real signing scheme.

## Related

- [Org identity](./identity.md) — the org and membership the context names
- [Authorization](../auth/authorization.md) — the policy that reads the org
- [Multi-tenancy design record](../architecture/multi-tenancy-design.md) —
  the request-path diagram this page implements down to the policy
- [Fork init seams](../architecture/fork-init-seams.md) — the registrar family
  the resolver scaffold joins
