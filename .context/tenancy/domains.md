# Client domains: org subdomains and custom domains

**Status: binding spec for §140 (t-1135).** Built so far: the names, the
holds, the primary, the `subdomains` meter and their APIs (t-1136, "Names"
and "Several subdomains per org, one primary"), their screens (t-1137,
"The screens"), and host routing (t-1138, "Where a host becomes an org",
"How this sits beside a fork's own resolver" and "Admin only on the install
host"): a live subdomain is served as its org; and sign-in across
subdomains (t-1139, "Sign in once"). Links built on an org's host are
t-1140. Every later §140 task (t-1137 to t-1143) builds to this page. If a task finds a
rule here is wrong, change this page in that task's PR and say so in the PR
body. Do not build around it.

Today every org is served on the install's own host. This page says how a
host becomes an org: first **subdomains of the install's parent domain**
(`acme.example.com`), then **custom domains** an org owns (`www.acme.com`)
for its public pages only.

This is the riskiest security change on the plan. Three properties come
before everything else on this page:

1. **A host names at most one org, and only an org that holds it now.** A
   released or revoked name never names another org while links to it may
   still be in circulation.
2. **A lookup failure never falls back to the session's org.** If the host
   says org A and the platform cannot confirm it, the request fails. It is not
   served as whatever org the session names. This goes further than
   `lib/tenancy/resolver.ts`, which logs a throwing resolver at `error` and
   then falls back to the session's org. That is acceptable for a fork's
   optional hint; it is not for a hostname, so host routing answers 503
   instead. Do not copy the resolver's null-on-error shape here.
3. **Off by default, and behaviour-neutral when off.** With nothing
   configured, every request is handled exactly as today, and a test proves
   it.

## Quick Reference

| Need                                | Where (once built)                                                                 | Task   |
| ----------------------------------- | ---------------------------------------------------------------------------------- | ------ |
| Turn org subdomains on              | `ORG_SUBDOMAINS_PARENT=example.com` (unset = off)                                  | t-1138 |
| Turn custom domains on              | `DOMAIN_PROVIDER=vercel` (or `self-hosted`); unset = off                           | t-1142 |
| Host → org lookup                   | `lib/tenancy/host-routing.ts`; `proxy.ts` and `requestOrg()`                       | t-1138 |
| The org a public page is for        | `getRequestHostOrg()` (server; derives it from `Host` itself, never from a header) | t-1138 |
| Label format and reserved names     | `lib/tenancy/subdomain-names.ts`                                                   | t-1136 |
| Names the app keeps; the name check | `lib/app/subdomains.ts` (fork-owned, ships empty)                                  | t-1136 |
| Claim / release / set primary       | `/api/v1/orgs/[id]/subdomains`; the rules in `lib/tenancy/subdomains.ts`           | t-1136 |
| Review, revoke, block (staff)       | `/api/v1/admin/subdomains`                                                         | t-1136 |
| Org's page; staff review queue      | `/admin/domains` (org-tier); `/admin/subdomains` and `/admin/orgs/[id]` (staff)    | t-1137 |
| Links built for an org              | the org's primary subdomain host                                                   | t-1140 |
| Cookie, CORS, CSP per host          | `lib/auth/org-subdomain-session.ts`, `lib/security/headers.ts`                     | t-1139 |
| Where a sign-in may return to       | `signInReturnOrigins()` (`lib/tenancy/sign-in-return.ts`), `safeCallbackUrl()`     | t-1139 |
| Custom domain records and checks    | `/api/v1/orgs/[id]/domains`                                                        | t-1141 |
| Hosting-provider adapter            | `lib/domains/providers/`                                                           | t-1142 |
| Org's custom-domain page            | org-tier admin page with the DNS records to add                                    | t-1143 |

### Anti-patterns

- **Falling back to the session's org when the host lookup fails.** Answer
  503 for that request. A database blip must not serve org B's member their
  own org's pages under org A's name, or the other way round.
- **Trusting the host lookup to grant access.** The host picks the org. The
  guard still verifies membership (`lib/tenancy/entry.ts`), exactly as for the
  fork resolver's header today.
- **Reading the host in a page or handler and deciding the org there.** One
  place decides: the host-routing module. Server code reads its answer
  through `requestOrg()` (or `getRequestHostOrg()` on a public page), never
  from `x-sunrise-org` or the session's `activeOrgId` directly.
- **Freeing a released name at once.** A name is held for 90 days after it is
  released (below). Old emails and bookmarks point at it.
- **Putting the install on a provider-assigned host** (`*.vercel.app`,
  `*.onrender.com`, `*.up.railway.app`, `*.fly.dev`). Those are on the Public
  Suffix List, so a browser refuses a cookie for the parent, and you cannot
  add a wildcard under them anyway. Org subdomains need a domain the install
  owns.
- **Sharing the parent domain with anything else.** The session cookie is set
  on the parent, so the browser sends it to every host under it. A blog or a
  mail service on another subdomain of the same parent, run by someone else,
  would receive members' session tokens.
- **Signing in on an org host or a custom domain.** Sign-in is on the install
  host only (owner ruling). Custom domains never have a session at all.

## Turning org subdomains on

Set `ORG_SUBDOMAINS_PARENT` to the domain the subdomains sit under, at
`TENANCY_MODE=multi`:

```bash
ORG_SUBDOMAINS_PARENT="example.com"   # acme.example.com → the org holding "acme"
BETTER_AUTH_URL="https://app.example.com"  # the install host: admin and sign-in
```

- **At `single` it does nothing**, even when set. A subdomain picks one org
  among several, and at `single` every member's org is the install org,
  whose membership the entry rule projects rather than reads.
- **The install host is the host of `BETTER_AUTH_URL`.** It may sit under the
  parent (`app.example.com`) or be the bare parent itself. It is checked
  first, so it is never taken for an org, and its first label is reserved
  from claims.
- **DNS and a certificate for `*.<parent>`** must reach the app: see
  "Wildcard certificates for org subdomains" below and the deployment guide
  for your target.
- **Locally**, `*.localhost` resolves to your machine in most browsers. Use
  a parent with a dot, and put the install under it:
  `ORG_SUBDOMAINS_PARENT=sunrise.localhost` with
  `BETTER_AUTH_URL=http://app.sunrise.localhost:3000` serves
  `acme.sunrise.localhost:3000` as the org holding `acme`. **The parent
  cannot be `localhost` itself:** browsers drop a cookie whose `Domain` is a
  single label, so sign-in would answer 200 and store no session anywhere,
  and the app refuses to start with one (t-1139). With the install on bare
  `localhost`, every redirect from an org host to the admin or sign-in
  loops. Next.js makes a redirect relative when its host is the server's own listening
  `hostname:port` (`localhost:3000` under `next dev`), so the browser
  resolves it against the org host again. A deployed install is not
  affected unless the server itself listens under the install host's own
  name and port (`HOSTNAME`, or `next start -H`); the usual `0.0.0.0` is
  fine.

Unset, every request is handled exactly as before and nothing is read
(`tests/unit/lib/security/proxy-host-routing.test.ts`, "with nothing
configured").

## Where a host becomes an org

**Decision: the platform looks the host up in the proxy.** A new module,
`lib/tenancy/host-routing.ts`, runs in `proxy.ts`. It is Node code with
Prisma and a short cache. The fork's resolver (`lib/tenancy/resolver.ts` and
`lib/app/tenant-resolver.ts`) is unchanged and stays I/O-free.

**Both layers resolve, and each has one place that does it.** The proxy
needs the answer before anything renders: it sends `/admin` and sign-in paths
on an org host back to the install host, and answers 404 or 503. The server
also resolves, because the proxy does not see every path (below), through
**one function**, `requestOrg()` (t-1138), which every server read of "which
org is this request for" goes through.

**Rejected: resolve only in the server, from a label the proxy forwards.** The
server has many entry points: layouts, pages, route handlers, server actions,
and the guards. Left to each of them, one that forgot would serve the
session's org under another org's name. That is property 2 broken by
omission, and it is why the server side is one function with a test that
holds every caller to it, not a rule each entry point follows.

**The cost, accepted.** The proxy bundle carries Prisma. It already does:
`welcomeRedirectFor()` (`lib/tenancy/onboarding.ts`) reads the database from
the proxy, and the logging context brings in `lib/auth/config`. So keeping the
proxy free of Prisma is already not true, and this does not make it newly
untrue. The new cost is a database read when the cache misses, and only for
requests on an org host.

### How the proxy classifies a host

The host is the `Host` request header, lower-cased, with any port and any
trailing dot removed. A reverse proxy in front of the app must pass the
original `Host` through (Caddy and the managed providers do). The proxy does
**not** read `X-Forwarded-Host`, which a client can set.

| Host                                                                 | Kind          | What happens                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The install host (the host of `BETTER_AUTH_URL`)                     | install       | As today. The fork's resolver is asked as today.                                                                                                                                                                                                                       |
| Exactly one label under `ORG_SUBDOMAINS_PARENT` (`acme.example.com`) | org subdomain | Looked up. A live name sets the org. Anything else is a 404.                                                                                                                                                                                                           |
| `www.<parent>`                                                       | other         | As today. Never an org host, so an install on the bare parent keeps serving `www`.                                                                                                                                                                                     |
| Two or more labels under the parent (`a.b.example.com`)              | not an org    | 404. Only one level is ever an org.                                                                                                                                                                                                                                    |
| Any other host, with custom domains on                               | maybe custom  | Looked up as a custom domain. A live one sets the org. One whose TXT has verified but is not live yet answers only `/.well-known/sunrise-domain-check` (with its token) and 404 for everything else. Any other known one is a 404. An unknown one is handled as today. |
| Any other host, with custom domains off                              | other         | As today.                                                                                                                                                                                                                                                              |

"As today" for an unknown host keeps behaviour neutral: the provider's own
host (`my-app.vercel.app`) and the bare parent (`example.com`) keep working
as they do now. Refusing unknown hosts outright is a separate decision
(an allowed-hosts list) and not part of §140.

### What the lookup answers

Exactly one of:

- **An org.** The proxy sets `x-sunrise-org` to that org's id (sole writer,
  as today) and `x-sunrise-host-kind` to `subdomain` or `custom`. The org must
  be `ACTIVE`; a suspended org's host answers as an unknown name (404), so its
  public pages go dark with it.
- **No such name.** 404, rendered by the app's not-found page: the proxy
  rewrites the request to `/sunrise-host-not-found`, a static route that
  calls `notFound()`. Static, so a fork's root catch-all (`[...slug]`)
  cannot answer it instead. An API path gets
  the JSON envelope instead. Both headers are stripped. A host two or more
  labels deep, or a label no org could hold, is the same 404 without a read.
- **Could not look.** The database read failed or timed out. **503 with
  `Retry-After: 5`**, logged at `error` with the host and the reason. Never the
  install's pages, never the session's org.

On the install host the proxy sets `x-sunrise-host-kind: install` and asks the
fork's resolver exactly as today. Any other host that names no org (`www`,
the bare parent, a provider's own host) gets `other`, and the resolver too.

A lookup slower than 3 seconds counts as failed. The host lookup runs before
rate limiting, so the rate limiter can key on the host's org; its 404s, 503s
and redirects are not rate limited. So a client sending a fresh random label
on every request costs one indexed read of `org_subdomain.name` per request,
with no cap. That trade was taken in t-1138: revisit it, with a per-IP cap on
lookup misses, if it shows up as load.

### The cache, and how every instance sees a change

The lookup keeps a per-process cache: host → answer. A found answer is kept
for **30 seconds**, a not-found answer for **10 seconds**, so asking for the
same unknown name again is not a read each time. (A new random name each
time still is; see above.) The cache holds at most
10,000 entries, oldest dropped first. A failed lookup is never cached. The
cache is process-global state, so it is registered in
`lib/tenancy/process-state.ts` with its reason, and the scanner holds it to
that.

There is no cross-instance invalidation. **The TTL is the bound.** Every
instance sees a change within 30 seconds:

- **A release or a revocation** stops the name resolving within 30 seconds on
  every instance. The instance that made the change drops its own entry at
  once (`forgetSubdomainHost()`, called by claim, approve, release, refuse,
  revoke, block, suspending or reinstating the org, and org erasure).
- **A name moving to another org** cannot happen inside that window, because a
  released name is held for 90 days. So a stale cache can serve a name's last
  org for up to 30 seconds after release. It can never serve another org's
  pages under it.
- **A primary change** does not change resolution: every live name resolves.
  It changes only which host links use (t-1140).

A pub/sub invalidation would shorten the 30 seconds, at the cost of a new
moving part on the hot path. Revisit it if staff need a revocation to bite
faster than that.

### Paths the proxy does not see

The proxy's matcher skips paths that end in an image extension, so
`/api/v1/users/x.png` or `/dashboard/report.png` reaches a handler or page
without the proxy. On such a path nothing strips the headers a client sent,
so a client can send its own `x-sunrise-org` or `x-sunrise-host-kind`, or
none at all. If the server trusted either header, or took a missing one to
mean "install host", an org host would serve the session's org (or the
install's pages) there. That is property 2 broken.

So **the server never takes the host's org from a header.** Correctness does
not rest on the proxy having run (t-1138):

- **`requestOrg()`** (`lib/tenancy/request-org.ts`) is the one server read
  of the org a request names before its session. It derives the host's org
  itself, from `Host`, through the same `lib/tenancy/host-routing.ts` module
  and the same per-process cache (held on `globalThis`, so the proxy and the
  server share one copy). On an org host that answer is the org, and any
  `x-sunrise-org` header is ignored. A lookup that fails throws
  `HostLookupError` (503), logged at `error`. A host that names no org throws
  `NotFoundError` (404). Off an org host it returns `x-sunrise-org`, as
  today. Callers pass it where the entry rule takes the "header" org
  (`enterSessionOrg`, `sessionActingOrgId`), so it wins over the session's
  `activeOrgId` and is verified like it. (Custom domains, t-1141, add the
  path list here.)
- **Every reader of the header is behind it:** `lib/auth/guards.ts` (the
  guards' org), `lib/auth/admin-page-viewer.ts` (four places),
  `lib/tenancy/shared-settings-access.ts`, `app/api/v1/orgs/route.ts`, and
  `components/maintenance-wrapper.tsx` (twice), which the first draft of
  this list missed. A whole-tree test,
  `tests/unit/lib/tenancy/request-org-readers.test.ts`, fails on any code
  naming `TENANT_HEADER_NAME` or the `x-sunrise-org` literal outside
  `proxy.ts`, `lib/tenancy/resolver.ts` and `lib/tenancy/request-org.ts`. It
  also pins the files that read a session's `activeOrgId`, each with why it
  is safe on an org host. A new one fails until it is listed.
- `getRequestHostOrg()`, for public pages, is `requestOrg()` without a
  session: it answers `{ orgId, hostKind }` for an org host, or null on any
  other, and never reads a header.
- **Credentials** check the host too: `credentialServesHost()` and
  `refuseCredentialOffHost()` in the same module. The guards (API keys), the
  embed routes and the MCP route answer 403 when the credential's org is not
  the host's. An unbound platform key is refused on every org host. The
  embed and MCP routes have no guard to turn a thrown error into a response,
  so they use `credentialHostRefusal()`, which returns the 403, the host's
  404 or the 503 (with `Retry-After`) as a value rather than throwing.
- **The matcher gains `'/api/:path*'`**, as it gained `'/admin/:path*'` in
  §111, so every API path gets the proxy's 404s and redirects whatever it
  ends in. This is for the redirects and the clean 404s, not for safety,
  which the first point already gives.
- The proxy still strips any inbound `x-sunrise-host-kind`, and writes it
  only as a hint for logging and rendering. Nothing decides access from it.

## How this sits beside a fork's own resolver

**On an org host or a custom domain, the platform's answer is final.** The
fork's resolver is not asked. The hostname is the strongest statement a
request makes about its org, and two answers that could disagree would be a
second way for the session's org to leak in.

**On the install host, the fork's resolver is asked exactly as today.** A
fork with a path scheme (`/t/<org>/...`) or a gateway header keeps working on
the install host.

**A fork turns the platform's routing off by leaving `ORG_SUBDOMAINS_PARENT`
and `DOMAIN_PROVIDER` unset.** That is also the default. A fork with its own
host scheme in its resolver keeps them unset. If both are configured for the
same hosts, the platform wins on those hosts, and the fork's resolver only
ever sees the install host. There is no seam to put the fork's resolver
first: a fork that wants host routing of its own does not want the
platform's.

## Names

The rules live in `lib/tenancy/subdomain-names.ts` (t-1136). The checks run
in this order, and the first that fails decides the answer:

1. **Format.** Lower-case ASCII letters, digits and hyphens; 3 to 63
   characters (63 is the DNS label limit); starts with a letter; does not end
   with a hyphen; no two hyphens in a row, which also rules out `xn--` and so
   punycode look-alikes. Input is trimmed and lower-cased before the check.
   No internationalised names: they open homograph attacks for little gain.
2. **The platform's reserved list.** Names the platform or a typical install
   uses for itself: `www`, `app`, `admin`, `api`, `auth`, `login`, `signup`,
   `account`, `accounts`, `dashboard`, `settings`, `billing`, `status`,
   `help`, `support`, `docs`, `blog`, `mail`, `email`, `smtp`, `imap`, `pop`,
   `ns1`, `ns2`, `dns`, `ftp`, `cdn`, `static`, `assets`, `media`,
   `files`, `uploads`, `img`, `images`, `dev`, `staging`, `test`, `preview`,
   `demo`, `sandbox`, `internal`, `system`, `platform`, `root`, `security`,
   `abuse`, `postmaster`, `hostmaster`, `webmaster`, `noreply`, `no-reply`,
   `autoconfig`, `autodiscover`, `localhost`, `wildcard`. **The install host's
   own label** (`app` in `app.example.com`) is always reserved, whatever it is.
   Names of one or two characters (`mx`, `ns`) never pass the format check,
   so they need no entry. The list is a platform constant; changing it is a
   PATCH, because it is not part of the public surface.
3. **The app's reserved names.** `lib/app/subdomains.ts` exports
   `appReservedSubdomains: string[]`, empty by default. Each entry must pass
   the format check (after trimming and lower-casing); one that does not is
   dropped and logged once. **The install host's label** is the first label
   of the host of `BETTER_AUTH_URL`, whatever that host is; an IP address has
   none.
4. **Blocked by platform staff.** Exact names only, stored, with who blocked
   it and why. A blocked name cannot be claimed, and blocking a name an org
   holds revokes it (below). Patterns are the name check's job, not this
   list's.
5. **Held after release.** See below.
6. **Taken.** Live or held for review by another org.
7. **The app's name check.** The app calls
   `registerSubdomainNameCheck(check)` (`lib/tenancy/subdomain-names.ts`)
   inside `initAppSubdomains()` in `lib/app/subdomains.ts`, which ships empty.
   The check is `(name, { orgId }) => 'allow' | 'hold' | 'refuse'`, sync or
   async. With nothing registered the answer is `allow`. **A check that throws,
   or answers anything else, is `hold`**: a broken filter sends names to staff
   review. It does not let them through, and it does not lock every org out of
   claiming. With several registered (a framework's and a leaf's), the
   strictest answer wins. This is where an obscenity filter goes later (owner
   ruling: none now).

A `hold` answer creates the name as **held for review**. It does not resolve,
it counts against the org's limit, and platform staff approve it (it goes
live) or refuse it (it is released with no hold period, because it was never
live). The API is `GET /api/v1/admin/subdomains` and
`POST …/[subdomainId]/approve` or `/refuse`. A refusal takes `{ reason }`,
which is kept on its audit entry: the row is deleted, so the audit log is the
only record of why. The org is not told the reason; the name leaves its list.
The queue's screen is `/admin/subdomains` (below).

Rules 4 to 6 are read once before the name check, so the first rule that
fails decides, and again inside the transaction that inserts, so a block,
hold or claim committed meanwhile is seen. "Taken" is the one read that must
see every org's names: it runs under the system scope and answers only yes or
no. Two orgs claiming one name at the same moment are decided by the unique
index on the name, which spans every org whatever row isolation lets a read
see: one insert lands, the other is told "taken".

**Refusal messages name the reason class only:** "not allowed", "taken" or
"not available yet" (a 409 whose `details.reason` is `not_allowed`, `taken`
or `not_available_yet`). They never say which list matched, so the reserved and
blocked lists cannot be read out one guess at a time. The claim endpoint sits
under the section's rate limit like every `/api/v1/**` route, with a per-org
sub-cap on claims (10 an hour) so name-probing is slow.

The seam follows `platform.seam-design`: it ships empty, the
`defaults.test.ts` row pins that, it is behaviour-neutral with nothing
registered (a test claims a name end to end), and it registers through the
shared fork-init gate so a throwing registration rolls back. **Realm:** the
claim API reads it in the server. The proxy never does, because the proxy
only reads names already claimed.

### How long a released name is held

**90 days.** For 90 days after a name stops being live, no other org can
claim it. After 90 days it is free. Whether the org that last held it may take
it back inside the window depends on why it stopped being live:

| Why it stopped being live | Held for | Last holder may reclaim?         | The hold records                                          |
| ------------------------- | -------- | -------------------------------- | --------------------------------------------------------- |
| The org released it       | 90 days  | Yes, at any time                 | the name, the date, and the org's id                      |
| Platform staff revoked it | 90 days  | **No**; only staff can return it | the name, the date, the org's id, and that it was revoked |
| The org was erased        | 90 days  | No (there is no org)             | the name and the date only                                |

**An org's own reclaimable holds are capped at its `subdomains` limit.** A
release that would give the org more reclaimable holds than its limit is
refused until one expires, is reclaimed, or staff clear it. Without the cap a
self-serve org at the default limit of one could claim and release in a loop
and lock hundreds of names away from every other org for 90 days each, with
its meter never reading above one. With it, an org at limit one can rename
once per 90 days, which is the case the hold has to allow.

**Reclaiming is claiming again.** An org takes back a name it released by
claiming it inside the hold: the claim runs every rule, and the org's own
released hold is the one hold that does not refuse it. Staff free a hold
early with `DELETE /api/v1/admin/subdomains/holds/[name]`: to return a name
they revoked, or to let an org at its cap release another.

A revocation is staff overriding the org, so the org cannot undo it by
reclaiming. Staff can also block the name, so it is never free. Erasure keeps
no org id on the hold, so the hold leaves no link to the erased org behind.

Why 90 days: invitation and password-reset links expire in days. Share links,
marketing emails, printed material and bookmarks last much longer. 90 days
covers most of that, while not leaving a popular name locked up for a year.
It is a platform constant. If an install needs a different window, that is a
config change to add then, not now.

Why it matters: without a hold, org B could claim `acme` an hour after org A
released it. Every old link to `acme.example.com` (including links in emails
Sunrise sent for org A) would then open org B's pages: a sign-in prompt that
looks like A's, or a form that collects A's customers' data.

## Several subdomains per org, one primary

- An org may hold several live subdomains (for branding). **Exactly one is
  primary** whenever it holds any. The database holds "at most one": the
  primary carries `primaryOrgId` (its org's id; null on every other name),
  which is unique, and a CHECK keeps it on the org's own live name. Its first live name becomes primary. The
  org cannot release its primary while it holds another live name; it chooses
  a new primary first. A held-for-review name cannot be primary.
- **When staff take the primary away** (revoke or block it), the org's oldest
  remaining live name becomes primary in the same transaction, and the org's
  owners are emailed (`emails/subdomain-primary-removed.tsx`). Staff revoke
  with `POST /api/v1/admin/subdomains/[subdomainId]/revoke`, and block with
  `POST /api/v1/admin/subdomains/blocked`, which takes the name from an org
  that holds it in the same transaction. With no live name left the org has no primary, and links
  for it use the install host (t-1140), as for an org that never had one.
- **Every live name resolves to the org.** The primary is only the host that
  links use (t-1140). The others are not redirected to it, so a campaign
  address keeps showing its own host.
- **The count is a platform meter, `subdomains`** (§135's meters). It counts
  live and held-for-review names. **With no limit set, the limit is one**
  (owner ruling). This is unlike seats, where no limit means no cap, because a
  self-serve org must not be able to take many names. Staff raise it on the
  org's meter page, or the app's billing does with `writeOrgMeterLimits()`.
- **Unlike other meters, the check is exact and fails closed.** Names are
  scarce and unique, so the count and the claim run in one serialisable
  transaction, retried on a serialisation conflict
  (`lib/db/serializable-conflict.ts`), as the org lifecycle and support-grant
  writes already are. A count that cannot be read refuses the claim. The
  general meter rule (not atomic, fails open) is right for usage caps and
  wrong for a unique, scarce name.
- An app may register `subdomains` with its own count, as it can for seats.
  The default-one rule and the fail-closed check stay the platform's.
- **The new models are org data.** The subdomain and custom-domain models
  t-1136 and t-1141 add carry `orgId`, are classified in the tenancy
  classification, and join the org export manifest and `eraseOrg()` (§106).
  The 90-day hold row is the one exception: `eraseOrg()` clears its org id
  rather than deleting it, so the name stays held without linking it to the
  org.

## The screens

Built in t-1137. Each is a thin shell over the APIs above, which decide; the
screens add no rule of their own. Both are hidden at `TENANCY_MODE=single`,
where there is one org and nothing for a subdomain to choose between.

- **Domains** (`/admin/domains`, org-tier). The org's OWNER and ADMIN, for
  the org they act in: how many names it uses of its limit, the claim form
  (its `<FieldHelp>` gives the format, the reserved names, review and
  reclaiming), the names with their status (primary, live, awaiting review),
  make primary and release, and its released names still held, saying which
  it may take back. A refused claim is shown by its reason class, in plain
  words: not allowed (the format or a kept name, never which), taken, held
  after release, the org's limit, a name the org already has, or too many
  claims this hour. The page reads `GET /api/v1/orgs/[id]/subdomains` once.
- **Subdomains** (`/admin/subdomains`, platform staff). The names awaiting
  review across every org, oldest first, with approve and refuse (a reason
  is required), and the blocked names, with block and unblock. The sidebar
  item shows how many names await review, from the queue's `meta.total`,
  polled as the approval queue's count is.
- **`/admin/orgs/[id]`** lists the org's names, from the staff list with
  `orgId`: revoke on a live name, approve and refuse on one awaiting review.

Clearing a hold early (`DELETE …/holds/[name]`) has no screen yet: staff use
the API.

## Sign in once

**One session cookie, on the parent domain. Sign-in happens on the install
host** (owner ruling).

- better-auth's `advanced.crossSubDomainCookies` is turned on with
  `domain: ORG_SUBDOMAINS_PARENT` when org subdomains are on, and left off
  otherwise. The cookie stays `HttpOnly`, `Secure`, `SameSite=Lax`. It keeps
  the `__Secure-` prefix, which allows a `Domain`; the `__Host-` prefix does
  not and is not used.
- **What it requires of the install host:** it must be the parent itself or a
  host under it (`app.example.com` or `example.com` for parent
  `example.com`). Otherwise the cookie set at sign-in never reaches an org
  host. At `multi`, the app refuses to start (an env-validation error,
  `checkOrgSubdomainsParent()` in `lib/env.ts`) when `ORG_SUBDOMAINS_PARENT`
  is set and the host of `BETTER_AUTH_URL` is neither the parent nor under
  it. At `single` the parent does nothing, so it is not checked. The parent must be a domain the install owns. It cannot be on the
  Public Suffix List, and it must not be shared with services run by anyone
  else (see the anti-patterns).
- **Returning after sign-in.** An org host sends a signed-out visitor to
  `https://<install-host>/login?callbackUrl=https://acme.example.com/path`.
  The login page, on the server, asks `signInReturnOrigins()` which origins
  that URL may name: the install host's, and the callback's own when the
  host-routing lookup finds it a **live** org subdomain served with the
  install's scheme and port. It passes them to the form, whose
  `safeCallbackUrl(url, fallback, allowedOrigins)` follows an absolute URL
  on exactly those origins. Any other host, a released or held name, a URL
  with a username in it, or a lookup that fails falls back to the landing
  route. Without that check, an open redirect on the sign-in page is the
  obvious attack. The check is split because the form is a client
  component, and only the server can ask whether a name is live. A member
  **already signed in** who reaches the install host's sign-in pages from an
  org host (an existing member opening an invitation there, say) is sent
  straight back by the proxy when the `callbackUrl` passes the same check,
  and to the landing route otherwise. Sign-up does not return to the org
  host yet.
- **Sign-out and session reads on an org host** go to that host's own
  `/api/auth/*`, so better-auth's trusted origins include
  `https://*.<parent>`. This is safe only because the parent is dedicated to
  the install (above). Sign-in, sign-up and OAuth endpoints answer 404 on an
  org host (below), so a wildcard trusted origin does not open a second
  sign-in door.
- **Same-site is no longer a boundary between orgs.** `acme.example.com` and
  `globex.example.com` are the same site, so `SameSite=Lax` cookies ride on
  requests between them. The proxy's Origin check (`validateOrigin()`: the
  Origin's host must equal the Host for a state-changing request) is what stops
  a page on one org's host from posting to another's. It is now load-bearing,
  and it has two gaps to keep in view. It admits a state-changing request with
  no `Origin` header (browsers send one on every cross-origin POST, and the
  gap is for non-browser clients, which carry no cookie of the victim's). It
  also exempts `CROSS_ORIGIN_TOKEN_ROUTES`
  (`lib/security/cross-origin-token-routes.ts`), which is safe only because
  those routes read no cookie or session. Tests hold both:
  `proxy-sign-in-once.test.ts` refuses a POST from one org host to another,
  and `cross-origin-token-routes.test.ts` fails when a route the list
  matches, or the module it authenticates through, imports a session reader
  or reads a cookie. No org may ever have script of its own served from its
  host. A fork that wants
  org-authored HTML must serve it from a separate, cookie-less domain.
- **Passkeys (§142, journal note). Sunrise ships none**: no passkey plugin,
  table or relying-party id, so there is nothing here to set or count (owner
  ruling at t-1139). **A fork that adds better-auth's passkey plugin with
  org subdomains on sets `rpID` to `ORG_SUBDOMAINS_PARENT`.** A passkey is
  bound to its relying-party id, so with the parent as the id one passkey
  works on the install host and every org subdomain. Custom domains have no
  sign-in, so they need no passkeys. **Passkeys made before the switch stop
  working:** one registered under `app.example.com` fails the check once the
  id is `example.com`. An install that will use org subdomains sets the id
  to the parent from its first passkey; one that turns them on later has its
  people re-enrol, and the fork should say so to its operators.
- **The old host-only cookie.** Turning `crossSubDomainCookies` on changes the
  session cookie from host-only to `Domain=<parent>` under the same name, so a
  browser signed in before the switch holds both. The proxy clears the
  host-only copy (a `Set-Cookie` of the same name with no `Domain` and
  `Max-Age=0`) of every better-auth cookie a request carries, on every
  request that reaches the app: session reads and sign-out included. So the
  two cannot disagree about who is signed in. The browser does not say which
  copy it sent, so the deletion goes out whenever the name is present; it
  never touches the parent's copy. Someone whose only session predates the
  switch is signed out once and signs in again onto the parent.
- **Server self-calls on an org host.** A page rendering on
  `acme.example.com` that calls its own API through `serverFetch()` would
  otherwise reach the install host or loopback and act in the session's org,
  under acme's name. So on an org host `serverFetch()` sends the self-call
  for the org host, and the proxy routes it like any request to that host.
  Through the install's public URL it calls the org host's own address
  (`https://acme.example.com/...`), so TLS names the host the request is for;
  sending another host's `Host` over the install host's TLS is refused by
  many front ends. Through an internal address (loopback in development,
  `INTERNAL_API_URL`) it sends the org host's `Host` (rebuilt from the
  normalised name and a numeric port). `fetch` cannot set `Host`, so that
  call goes through `node:http(s)`, takes a string body only, and returns a
  3xx as it is. Rejected: a signed header naming the org, which would
  break decision 3 (the org comes from `Host`, never a header) and add a
  trusted input. On the install host, or with subdomains off, `serverFetch()`
  is the plain `fetch` it was.
- **Ending a session outside better-auth.** `/api/auth/clear-session` and
  account deletion delete the session cookies themselves, through
  `cookies()`, which reaches the host-only copies only. With subdomains on
  they also send the parent-domain deletions (`parentSessionCookieClears()`).
  Without them the session would survive, and clear-session, whose job is
  to break a redirect loop, would loop. A fork route that ends a session itself
  must do the same.

## Admin only on the install host

Nothing checks the host for `/admin` today. From t-1138, on an org host or a
custom domain:

| Path                                                                              | Org subdomain                                                 | Custom domain                                                                                                          |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `/admin/**` pages (platform and org-tier)                                         | 308 to the same path and query on the install host            | 404                                                                                                                    |
| Auth pages (`/login`, `/signup`, reset, verify, accept-invite)                    | 308 to the install host, with `callbackUrl` back to this host | 404                                                                                                                    |
| `/api/v1/admin/**`                                                                | 404 (JSON envelope)                                           | 404                                                                                                                    |
| `/api/auth/*` sign-in, sign-up, OAuth start and callback                          | 404                                                           | 404                                                                                                                    |
| `/api/auth/*` session read, sign-out                                              | served                                                        | 404                                                                                                                    |
| Protected app pages (`/dashboard`, `/settings`, `/profile`, `appProtectedRoutes`) | served, for the host's org; the guard verifies membership     | 404, like everything not under a custom-domain path. No redirect, so a custom domain never reveals the org's subdomain |
| Other `/api/v1/**`                                                                | served for the host's org                                     | 404, unless under a custom-domain path (below)                                                                         |
| Credential APIs (API key, embed token, MCP key)                                   | served when the credential's org is the host's org, else 403  | 404                                                                                                                    |
| Public pages                                                                      | served for the host's org                                     | served if under a custom-domain path                                                                                   |

Why redirect pages but 404 APIs: a person who follows an org-admin link on
the org host should land on the install host's admin, not on an error. An API
client should be told plainly the endpoint is not here. A redirect would carry
the credential to another host on some clients.

The credential row exists because a key is bound to the org it was minted in
(`entry.ts`). A request on org A's host carrying org B's key would otherwise
act in B while the host says A.

How t-1138 built the table (`lib/tenancy/host-proxy.ts`):

- **Which auth endpoints are refused.** Sign-in, sign-up, OAuth start and
  callback, and the steps the sign-in pages drive: `sign-in`, `sign-up`,
  `callback`, `oauth2`, `link-social`, `magic-link`, `forget-password`,
  `request-password-reset`, `reset-password`, `verify-email`,
  `send-verification-email` and `accept-invite` under `/api/auth`. Everything
  else under `/api/auth` is served, so an account's own settings work on the
  org host.
- **The sign-in pages** are `/login`, `/signup`, `/reset-password`,
  `/verify-email` and `/accept-invite`. A POST to one of these pages, or to
  `/admin/**`, gets a 303 instead of a 308, so the browser does not send a
  form body, password included, on to the install host. The redirect keeps
  every query parameter (a
  reset or invitation token) and sets `callbackUrl` to this host: the page's
  own `callbackUrl` when it is a root-relative path, else `/`. The org host's
  origin is rebuilt from its normalised name and a numeric port, never copied
  from `Host`, so a `Host` carrying userinfo cannot point it elsewhere.
- **A signed-out visitor to a protected page** goes straight to the install
  host's `/login` with `callbackUrl` set to the page here, one hop rather
  than two.
- **The return to the org host** is t-1139's: see "Sign in once" above.

## Cookies, CORS, CSP and frame-ancestors on an org host

- **Cookies:** the session cookie as above. The visitor-id cookie stays
  host-only, so each host gets its own anonymous id. Anonymous journeys are
  per host, which is what an org would expect. Nothing else is set on the
  parent.
- **CORS:** unchanged. `ALLOWED_ORIGINS` stays the list of foreign origins
  allowed to call the API. Each host calls only its own origin, so an org host
  needs no CORS entry. The embed widget's own origin allowlists are unchanged.
- **CSP:** unchanged in shape. `'self'` already means the host the page was
  served from, so `connect-src 'self'` and `form-action 'self'` are right on
  an org host. The nonce is per request as today. The one cross-host step is
  the sign-in redirect, a navigation, which `form-action` does not govern.
- **frame-ancestors:** unchanged. `'none'` and `DENY` everywhere, except paths
  under `lib/app/frameable-paths.json`, where the fork's
  `resolveAppFrameAncestors(request)` is asked. The `request` it receives is
  the **inbound** request, so its headers are whatever the client sent: a
  fork must never read `x-sunrise-org` from it. The proxy passes the
  resolved org as a second argument, `{ orgId, hostKind }`
  (`ResolvedRequestOrg` in `lib/tenancy/host-routing.ts`): the host's org on
  an org host, else the fork resolver's answer, else `null`. The fork-owned
  scaffold `lib/app/frame-ancestors.ts` is not edited. The proxy calls it
  through a type that takes the second argument, so a fork's existing
  one-argument resolver still compiles and merges, and a fork that answers
  per org adds the parameter to its own.
- **HSTS:** unchanged. Production already sends
  `max-age=31536000; includeSubDomains` on every host. When the install host
  is the bare parent (`example.com`), that tells browsers every host under the
  parent is HTTPS-only for a year. That is true with the wildcard certificate
  (below), and is one more reason the parent must not be shared with anything
  else. The deployment guide says so.

## Custom domains

**Public pages only. No sign-in, and no session cookie ever reaches them**
(the cookie is on the parent; a custom domain is not under it).

### What a custom domain serves

Core has almost no org-scoped public pages: `app/(public)` is the install's
home, legal, contact and waitlist pages. So a custom domain serves **only the
path prefixes the app lists** in `lib/app/subdomains.ts` as
`customDomainPaths: string[]`, which is empty by default, plus
`/.well-known/sunrise-domain-check` (below). With the list empty, a verified
custom domain answers 404 everywhere. That is the safe default: a custom
domain never shows the install's home page, legal pages or sign-in under a
client's name by accident. The prefixes are normalised and checked the way
`appProtectedRoutes` is (a lone `/` or an empty string is dropped), and t-1138
refuses a prefix that overlaps `/admin`, `/api/auth`, or a protected route.

### Verifying the org controls the domain

The hosting provider's own verification proves that **the install** may use
the domain. It does not prove **which org** controls it. Without a check of
our own, org A could add `globex.com` before Globex does, and receive Globex's
traffic the day Globex points its DNS at the provider. So the platform
verifies first (t-1141):

1. The org adds a domain. The platform stores it as **pending**, with a random
   token, and shows two records: a TXT record
   `_sunrise-verify.<domain>` = `<token>`, and the routing record the provider
   adapter names (a CNAME for a subdomain; for an apex, an A or ALIAS record
   where the provider supports one).
2. The platform checks the TXT record with its own DNS lookup, on request and
   on a schedule. Several orgs may have the same domain pending. **The first to
   verify gets it**; the others' pending rows are removed and their owners
   told. A pending domain that has not verified within 7 days is removed.
3. Once the TXT matches, the platform asks the provider adapter to add the
   domain (t-1142) and records the provider's status.
4. **Live** only when the adapter says the domain is configured and its
   certificate is issued, **and** a request to
   `https://<domain>/.well-known/sunrise-domain-check` returns this domain's
   token. That last step proves routing and certificate end to end, whichever
   provider is in front, and does not depend on a provider's status flag being
   right. Vercel's community threads report its `verified` flag reading `true`
   too early.

**The TXT record stays.** It is checked again every day for as long as the
domain is live. Three failed checks in a row (about 72 hours) take the domain
out of service: it stops resolving, and the org's owners are emailed. After 30
more days without the record it is removed from the provider and deleted. This
is what stops a domain that has expired, or been sold, from showing the old
org's pages to the new owner's visitors. A DNS lookup that fails (timeout,
SERVFAIL) is not a failed check; it is retried, and it does not count.

A domain under `ORG_SUBDOMAINS_PARENT`, or the install host, cannot be added
as a custom domain. Neither can a host on the Public Suffix List.

**Open for the owner (t-1141):** how many custom domains an org may have with
no limit set. The spec does not settle it, because it is a product term. The
mechanism is a `customDomains` meter with the same exact, fail-closed claim as
`subdomains`.

### The hosting-provider adapter

`lib/domains/providers/` (t-1142), chosen by `DOMAIN_PROVIDER`, the way
`BILLING_PROVIDER` chooses billing. Unset means custom domains are off. The
interface:

```typescript
interface DomainProvider {
  /** Add the domain to the deployment. Idempotent: an existing one is not an error. */
  add(domain: string): Promise<DomainProviderStatus>;
  /** Read the provider's view of the domain. */
  status(domain: string): Promise<DomainProviderStatus>;
  /** Remove it. Idempotent: an absent one is not an error. */
  remove(domain: string): Promise<void>;
  /** The routing record(s) the org must add, for the setup page. */
  dnsRecords(domain: string): DnsRecordInstruction[];
}

interface DomainProviderStatus {
  configured: boolean; // the provider sees the routing record
  certificate: 'pending' | 'issued' | 'failed' | 'unknown';
  /** Any extra record the provider itself asks for (e.g. Vercel's TXT when the domain was used elsewhere). */
  providerVerification: DnsRecordInstruction[];
}
```

**Provider calls are never on the request path.** Resolution reads only the
database. Every adapter call runs from the maintenance tick
(`lib/orchestration/maintenance`), with retries and back-off, so a provider
outage or rate limit delays a domain going live, or leaving, and never breaks
a page. The tick runs on every instance, so the domain work takes a lease and
one instance works the queue at a time; the adapter's calls are idempotent
in case two overlap anyway.

| When the provider is down or refuses | What happens                                                                                                                                                                                                                        |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `add` fails                          | The domain stays "verified, waiting for the host". Retried with back-off; the org's page says so.                                                                                                                                   |
| `status` fails                       | The last known status stands. Retried. Nothing goes live on a status that was not read.                                                                                                                                             |
| `remove` fails                       | **The platform stops resolving the domain at once**, because that is a database change. The provider removal is retried. Until it succeeds the provider still routes the domain to the install, and the install answers 404 for it. |
| Rate limited (429)                   | Back off to the provider's `Retry-After` where it sends one. Adds and removes are queued one at a time per install.                                                                                                                 |

**What ships in t-1142:** the interface, the **Vercel** adapter, and the
**self-hosted** adapter (below). Fly, Render and Railway have usable APIs (see
the spike) and are each a small adapter, built when an install on them needs
custom domains. They are not built speculatively.

**Self-hosted (`DOMAIN_PROVIDER=self-hosted`).** There is no provider API.
The deployment runs Caddy (or another proxy that supports on-demand TLS) in
front of the app. The platform ships an internal endpoint for Caddy's `ask`
check, `GET /api/v1/internal/domains/ask?domain=<host>`. It answers 200 only
for a custom domain whose TXT has verified (live or not yet live, since Caddy
must issue the certificate before the probe can make it live) and that has
not been taken out of service, and 404 for anything else. It reads the
database through a short cache of its own, keyed the same way as host
routing's, in milliseconds, with no DNS or network call, as Caddy's docs ask.
Every call comes from Caddy's one address, so the section's 100-a-minute cap
would refuse a burst of handshakes and Caddy would read the 429 as a refusal:
`rate-limit-policy.ts` gets a rule for this path that checks the secret
first, in constant time. A call with the right secret takes one shared bucket
named for the path, with a cap well above any handshake burst. A call with a
missing or wrong secret falls into the ordinary per-IP bucket. The secret is
never used as a bucket key, so it is never stored in the rate-limit store and
a guessed secret does not buy a fresh bucket.
It answers only a request carrying the shared secret from
`DOMAIN_ASK_SECRET` in its query string (Caddy's `ask` URL can carry one;
compared in constant time), and otherwise 404. Without that, anyone could
use it to list which domains the install serves. A secret in a query string
reaches access logs: the platform's own `http_access` line logs the path only,
never the query, and the deployment guide tells the operator not to log the
`ask` URL in Caddy and how to rotate the secret. `add`, `status` and
`remove` are then local:
`configured` and `certificate` come from the `.well-known` probe.

## Wildcard certificates for org subdomains

Org subdomains need `*.<parent>` routed to the app with a wildcard
certificate. Per supported target (the deployment guides gain a section each,
in t-1138):

| Target      | Wildcard                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vercel      | Add `*.<parent>` and the apex to the project. Vercel's guidance for wildcards is to put the parent on Vercel's nameservers (`ns1.vercel-dns.com`, `ns2.vercel-dns.com`), which is how it issues the wildcard certificate. Treat this as required; confirm on a real project in t-1138.                                                                                                                                                                                           |
| Render      | Supported. Needs CNAMEs for `*`, `_acme-challenge` (to `<service>.verify.renderdns.com`) and `_cf-custom-hostname`, plus the root pointing at Render. Remove AAAA records; allow `letsencrypt.org` and `pki.goog` in CAA.                                                                                                                                                                                                                                                        |
| Railway     | Supported. A wildcard and an explicit subdomain under it cannot belong to different services.                                                                                                                                                                                                                                                                                                                                                                                    |
| Fly.io      | `fly certs add "*.<parent>"`. Wildcards need the DNS-01 challenge: an `_acme-challenge` CNAME.                                                                                                                                                                                                                                                                                                                                                                                   |
| Self-hosted | A wildcard needs the DNS-01 challenge: Caddy's DNS challenge with a DNS-provider plugin and credentials, or a Certbot DNS plugin behind Nginx (the setup in `docker-self-hosted.md`). **Do not use on-demand TLS for org subdomains**: Let's Encrypt allows 50 new certificates per registered domain per week, so one certificate per subdomain caps the install at about 50 new names a week. On-demand TLS is for custom domains, which are each their own registered domain. |

## Spike: the hosting providers' domain APIs

**What the spike was.** A desk spike, 2026-11-29: each provider's current
public API reference and limits pages were read. No call was made against a
live account. The rules above deliberately do not rely on anything the spike
could not confirm: resolution never calls a provider, and going live is
proved by our own `.well-known` probe rather than a provider's flag. t-1142
confirms the Vercel adapter against a real project before it merges.

### Vercel

- **Add:** `POST /v10/projects/{idOrName}/domains`, body `{ "name": "<domain>" }`.
  The response carries `verified` and `verification[]`
  (`{ type, domain, value, reason }`; only `TXT` is documented). When
  `verified` is false, the domain needs the TXT challenge, which happens when
  it is used on another Vercel account. 400 when it is already on this
  project; 409 when it is on another project; 402 when the team has no payment
  method.
- **Verify:** `POST /v9/projects/{idOrName}/domains/{domain}/verify`. 400 names
  the reason: no TXT, wrong TXT, or a TXT verifying another project.
- **Status:** `GET /v9/projects/{idOrName}/domains/{domain}` gives `verified`.
  DNS configuration is a separate read (rate-limit name
  `api-domains-get-config`). Certificate status is not in the API pages read;
  certificates are automatic and take "5 to 10 minutes". CAA records must
  allow Let's Encrypt.
- **Remove:** `DELETE /v9/projects/{idOrName}/domains/{domain}`.
- **Rate limits:** domain add, update or remove 100 a minute per owner;
  verify 100 a minute; get 500 a minute; DNS config 500 a minute. Over the
  limit is a 429 `rate_limit_exceeded`.
- **Domains per project:** Hobby 50; Pro and Enterprise unlimited, with soft
  limits of 100,000 and 1,000,000.
- **Known issue:** community threads report the add response saying
  `verified: true` before the domain is usable. That is why going live waits
  for our own probe.

### Fly.io

- Machines API, `Authorization: Bearer <token>`.
  `POST /v1/apps/{app}/certificates/acme` `{ hostname }` →
  `status` (e.g. `pending_validation`), `dns_requirements`, `validation_errors`,
  `rate_limited_until`. `GET /v1/apps/{app}/certificates/{hostname}`;
  `POST .../{hostname}/check`; `DELETE .../{hostname}`.
- Validation by TLS-ALPN, HTTP-01, or DNS-01 (required for wildcards).
- Fly states no limits of its own. Let's Encrypt's apply: 50 certificates per
  registered domain a week, 5 duplicates a week, 5 failed validations per
  hostname an hour.

### Render

- `POST https://api.render.com/v1/services/{serviceId}/custom-domains`
  `{ name }` → `id`, `domainType` (`apex` or `subdomain`),
  `verificationStatus` (`verified` or `unverified`). A verify endpoint exists
  (`POST .../custom-domains/{idOrName}/verify`, 202). 429s carry
  `Retry-After` and `RateLimit-*` headers; the numbers are not published.
- Included custom domains are per workspace: Hobby 2, Pro 15, Scale 25; each
  beyond is $0.25 a month. **This bites a multi-tenant install hard** and
  belongs in the Render deployment guide.

### Railway

- GraphQL: `customDomainAvailable`, `customDomainCreate` (`projectId`,
  `environmentId`, `serviceId`, `domain`), `customDomain` (status:
  `verificationToken`, `dnsRecords { hostlabel requiredValue currentValue status }`,
  `certificateStatus` `PENDING | ISSUED | FAILED`), `customDomainDelete`.
- Errors arrive in the GraphQL `errors` array with HTTP 200, so an adapter
  must read the body, not the status.
- A TXT record is always required as well as the CNAME. There is no static IP,
  so an apex needs a CNAME-flattening, ALIAS or ANAME record. Certificates are
  tried for up to 72 hours. No API rate limit is published. Community threads
  report domains stuck in "validating ownership" when the TXT was missing from
  the response because the client did not request the field.

### Self-hosted (Caddy)

- On-demand TLS **must** be restricted. The `ask` URL is called with
  `?domain=`; a 2xx allows issuance, anything else refuses. It should answer
  in milliseconds with no DNS or network calls. `interval` and `burst` are no
  longer recommended.
- Caddy's own limit is 10 attempts per ACME account per 10 seconds. Failed
  issuance backs off up to a day between attempts, for up to 30 days.
- Wildcards need the DNS challenge.

## Decisions this spec takes

Recorded on §140 when t-1135 merges (`flow.decisions`):

1. Host routing is the platform's: the proxy resolves for redirects, 404s
   and 503s, and the server resolves through one function, `requestOrg()`,
   that every reader of the request's org goes through. Both use a 30-second
   cache. Rejected: a server-only resolve left to each entry point.
2. On org hosts the platform's answer is final; the fork's resolver keeps the
   install host; off unless configured.
3. A lookup failure is a 503; an unknown name is a 404; neither falls back.
   The server derives the host's org from `Host` itself and never from a
   header, so a path the proxy skips is no gap.
4. Released, revoked and erased names are held for 90 days; only a released
   name can be reclaimed by the org that held it, and an org's reclaimable
   holds are capped at its `subdomains` limit.
5. The `subdomains` meter's claim is exact and fails closed, unlike other
   meters.
6. A throwing name check holds the name for review.
7. Custom domains serve only app-listed paths; empty means 404 everywhere.
8. Platform DNS verification first, provider second, our own HTTPS probe to
   go live; the TXT is re-checked daily for as long as the domain is live.
9. Provider calls are never on the request path. t-1142 ships Vercel and
   self-hosted adapters only.

## Related

- [`context.md`](./context.md) — the read rule, the fork's resolver and the
  header contract this extends
- [`identity.md`](./identity.md) — `Org`, its status, and what a fork may add
- [`entitlements.md`](./entitlements.md) — meters, which `subdomains` and
  `customDomains` are
- [`../architecture/multi-tenancy-design.md`](../architecture/multi-tenancy-design.md)
  — the design record; tenant arrival beyond the session
- [`../security/`](../security/) — headers, CSP, CORS and the Origin check
