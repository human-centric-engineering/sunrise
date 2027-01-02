# Org Endpoints

The organisation API (§106). Two views, decided by the authorization policy
rather than by URL:

- **The member view** under `/api/v1/orgs` — what a person may do with the
  orgs they belong to. `withAuth`; the org's own OWNER/ADMIN administer its
  members through the policy's org arm.
- **The platform view** under `/api/v1/admin/orgs` — the vendor's acts:
  create, rename, suspend, export, delete. `withAdminAuth`, platform admins
  only. See the control-plane split in
  [`multi-tenancy.md`](../architecture/multi-tenancy.md#the-control-plane-which-admin-surfaces-are-whose).

Every rule the routes enforce — the install org's immutability, the
last-OWNER guard, the install org's roles following the platform role — lives
in `lib/tenancy/lifecycle.ts`, and every refusal from it carries a `code` in
the error envelope alongside the message.

All responses use the standard envelope (`{ success, data }` /
`{ success: false, error: { code, message } }`). Rate limits are the section
tier (`/api/v1/**` 100/min per user; `/api/v1/admin/**` the admin tier), plus
the per-admin export sub-cap noted below.

## Who may call what

| Route                                         | Guard           | Admitted                                                                                                                                                                                                    |
| --------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/orgs`                            | `withAuth`      | Any signed-in user (their own memberships). Does **not** enter the session's org.                                                                                                                           |
| `POST /api/v1/orgs/switch`                    | `withAuth`      | Any member of the target org, browser session only. Does **not** enter the session's org.                                                                                                                   |
| `GET /api/v1/orgs/[id]`                       | `withAuth`      | Any member of that org (keyed on the caller's own membership).                                                                                                                                              |
| `GET/POST /api/v1/orgs/[id]/members`          | `withAuth`      | The org's OWNER/ADMIN **while acting in it**, or a platform admin — the policy's org arm. Browser session only (`GET` included: the roster is people).                                                      |
| `PATCH/DELETE …/members/[userId]`             | `withAuth`      | As above. Granting `OWNER`, or changing / removing an `OWNER`, needs an OWNER (or platform admin).                                                                                                          |
| `PUT …/members/[userId]/tiers`                | `withAuth`      | As above. A MEMBER's named-tier grant (t-1123); an ADMIN may set it.                                                                                                                                        |
| `PUT /api/v1/orgs/[id]/locale`                | `withAuth`      | The org's OWNER/ADMIN **while acting in it**. Browser session only; not a support session.                                                                                                                  |
| `GET /api/v1/orgs/[id]/problems`              | `withAuth`      | The policy, about `org.problems`: by default the org's OWNER/ADMIN. Acting in the org, browser session only.                                                                                                |
| `GET /api/v1/orgs/[id]/audit-log`             | `withAuth`      | As the roster: the org's OWNER/ADMIN while acting in it, or a platform admin. Browser session only (every row names a person).                                                                              |
| `POST /api/v1/orgs/[id]/invitations`          | `withAuth`      | As above. Inviting as `OWNER` needs an OWNER (or platform admin). Not the install org. Per-IP invite sub-cap.                                                                                               |
| `GET /api/v1/orgs/[id]/invitations`           | `withAuth`      | As above. The org's own pending invitations; platform invitations are left out. Browser session only.                                                                                                       |
| `DELETE …/invitations/[email]`                | `withAuth`      | As above. Withdrawing an `OWNER` invitation needs an OWNER (or platform admin). Browser session only.                                                                                                       |
| `POST /api/v1/invitations/accept`             | `withAuth`      | A session signed in as the invited, verified address; browser session only. Per-IP accept-invite sub-cap.                                                                                                   |
| `POST /api/v1/invitations/decline`            | none            | Whoever holds the invitation token. Per-IP accept-invite sub-cap.                                                                                                                                           |
| `GET/POST /api/v1/admin/orgs`                 | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET/PATCH/DELETE /api/v1/admin/orgs/[id]`    | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET /api/v1/admin/orgs/[id]/export`          | `withAdminAuth` | Platform admins; per-admin sub-cap.                                                                                                                                                                         |
| `GET/PUT /api/v1/admin/orgs/[id]/providers`   | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET/PUT /api/v1/admin/orgs/[id]/privacy`     | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET/PATCH/DELETE …/orgs/[id]/entitlements`   | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET/PATCH …/orgs/[id]/meters`                | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET/PATCH …/orgs/[id]/plan`                  | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET/POST …/orgs/[id]/pricing-terms`          | `withAdminAuth` | Platform admins.                                                                                                                                                                                            |
| `GET …/orgs/[id]/balance`, `POST …/balance/*` | `withAdminAuth` | Platform admins; writes from the install org only.                                                                                                                                                          |
| `GET /api/v1/orgs/[id]/billing/balance`       | `withAuth`      | The org's **OWNER** or **ADMIN** while acting in it, and a platform admin.                                                                                                                                  |
| `GET /api/v1/orgs/[id]/billing`               | `withAuth`      | The org's **OWNER** or **ADMIN** while acting in it, and a platform admin. `mayChange` says whether the caller may buy or open the portal; `whoMayBuy` (`'owner'` or `'app'`) says whose rule decides that. |
| `POST /api/v1/orgs/[id]/billing/checkout`     | `withAuth`      | Whoever may buy for the org while acting in it: its **OWNER**, unless the app says otherwise with `setWhoMayBuy()`. Browser session only; not a support session, a platform admin, or the install org.      |
| `POST /api/v1/orgs/[id]/billing/portal`       | `withAuth`      | As above.                                                                                                                                                                                                   |
| `POST …/billing/packs/checkout`               | `withAuth`      | As above.                                                                                                                                                                                                   |
| `PUT`/`DELETE …/billing/top-up`               | `withAuth`      | As above. `GET` is the org's **OWNER** or **ADMIN** acting in it, and a platform admin; `mayChange` says who may set it.                                                                                    |
| `POST /api/v1/orgs/[id]/billing/signup-plan`  | `withAuth`      | As above.                                                                                                                                                                                                   |
| `POST /api/v1/billing/webhook/[provider]`     | none            | The payment provider: its signature over the raw body. IP-keyed section cap.                                                                                                                                |

"While acting in it" is t-671's rule: the policy compares the org the guard
_entered_ for the request — the session's active org, or the proxy's
resolver header — with the org the URL names. An org ADMIN of X acting in the
install org gets `403 Access denied` on `/orgs/X/members`; they switch first.
A MEMBER, a non-member and a caller naming an org that does not exist get the
same 403 — nothing enumerates. An API key of any scope is refused on every
members route: a key is narrower than its owner, and no scope means "manage
the org" — an `admin` key is a platform credential and uses the platform view.

**OWNER standing.** An org ADMIN administers the roster — MEMBERs and other
ADMINs — but may not grant `OWNER` (to anyone, themself included), change an
OWNER's role, or remove an OWNER: `403 OWNER_STANDING`. Only an OWNER, or a
platform admin, may. Without this the last-OWNER guard would protect the
_count_ of owners while a delegate rewrote _who_ they are in two requests.

## Member view

### List my orgs

```
GET /api/v1/orgs
```

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "activeOrgId": "install",
    "orgs": [
      {
        "id": "install",
        "slug": "install",
        "name": "Default organisation",
        "status": "ACTIVE",
        "role": "OWNER",
        "joinedAt": "2026-09-17T12:00:00.000Z",
        "active": true
      }
    ]
  }
}
```

`activeOrgId` is the org the guard would enter for this request, in the entry
rule's precedence: the proxy's resolver header if a fork registered one, else
the stored pointer, else the install org at `single` and `null` at `multi`. Suspended orgs are listed with their status rather than hidden — a
member whose active org was suspended is refused everywhere else, and this
list is how they find the org to switch to.

### Switch active org

✅ **Implemented in:** `app/api/v1/orgs/switch/route.ts`

**Purpose**: Change the org the current session acts in. The session's
`activeOrgId` is chosen at sign-in; this is the one way to change it afterwards.

```
POST /api/v1/orgs/switch
```

**Authentication**: Required (browser session — an API-key caller is refused,
because a credential's org is fixed at mint)

**Request Body**:

```json
{ "orgId": "install" }
```

**Validation**: `switchOrgSchema` from `lib/validations/tenancy.ts` —
`orgId` required, non-empty; the caller must be a member.

**Response** (200 OK) — also re-issues the session cookie cache so the next
request reads the new org:

```json
{
  "success": true,
  "data": {
    "activeOrgId": "install",
    "org": { "id": "install", "slug": "install", "name": "Default organisation" }
  }
}
```

**Error Responses**:

- **400 Validation Error**: Missing or empty `orgId`
- **401 Unauthorized**: Not authenticated
- **403 Forbidden**: Not a member of that org (the same answer whether the org
  exists or not), the org is suspended, or the caller is an API key

### One org, as a member

```
GET /api/v1/orgs/[id]
```

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "id": "cmorg…",
    "slug": "acme",
    "name": "Acme",
    "status": "ACTIVE",
    "createdAt": "…",
    "settings": { "retention": { "executionRetentionDays": 365 }, "locale": "en" },
    "memberCount": 4,
    "role": "MEMBER",
    "joinedAt": "…"
  }
}
```

`settings.retention` is the org's own retention windows, `null` when it has set
none and is on every global window (§108 t-713 — see
[Data Retention](../orchestration/retention.md#per-org-windows)). **Only that
slice is published here**, not the `Org.settings` column: this route is readable
by every MEMBER, a fork keeps its own org config in the same JSON, and the
platform can only vouch for the key it owns. The whole column is on the
platform-admin view below. A window whose stored value cannot be read is
reported as absent, exactly as the sweep treats it.

`settings.locale` is the org's default interface language (§138), `null` when
it has none. A value that is not a language tag reads as `null`. See
[Interface languages](../ui/i18n.md).

- **403 Forbidden** `Access denied`: not a member, or no such org.

### The org's default language

```
PUT /api/v1/orgs/[id]/locale
{ "locale": "en-XA" }
```

Sets the language the org's members see when they have not chosen one of their
own; `null` clears it. The locale must be one the interface has a catalogue
for (`400` otherwise). Answers `{ "orgId": "…", "locale": "en-XA" }`. A change
is audited as `org.locale.update`; saving the value already stored writes and
audits nothing.

- **403 Forbidden**: not the org's OWNER/ADMIN, not acting in this org, an API
  key, or a support session (it is the org's own choice).
- **409 Conflict**: another settings write landed at the same time; retry.

### The roster

```
GET /api/v1/orgs/[id]/members
```

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "orgId": "cmorg…",
    "members": [
      {
        "id": "cm…",
        "name": "Jane",
        "email": "jane@acme.example",
        "image": null,
        "role": "OWNER",
        "tiers": [],
        "joinedAt": "…"
      }
    ],
    "grantableTiers": [{ "name": "media", "label": "Media library", "description": "…" }]
  }
}
```

- `tiers`: the named tiers the member's grant lists (t-1123), empty for none.
- `grantableTiers`: the tiers an org admin may grant here, in registration
  order, named in the viewer's language. Empty unless the app registered a
  grantable tier, and always empty for the install org. See
  [Granting named tiers](../auth/authorization.md#granting-named-tiers).

### Add a member

```
POST /api/v1/orgs/[id]/members
```

**Request Body** (`addOrgMemberSchema`):

```json
{ "userId": "cm…", "role": "MEMBER" }
```

- `userId`: required, an existing user's id (cuid). The seeded SERVICE account
  is refused as if missing.
- `role`: optional, `OWNER` / `ADMIN` / `MEMBER`. Default `MEMBER` — except
  that, when no role is asked for, the org's **first member who isn't
  platform staff** becomes `OWNER` (the invitation path's bootstrap; staff
  already in the org don't stop it, #1178, and any non-staff member, an ADMIN
  included, does), when the caller holds owner standing. `OWNER` needs OWNER
  standing.
  On the install org a `role` is refused: roles there follow the platform role.
- `tiers`: optional, named tiers granted with the membership (t-1123). Refused
  beside a `role` other than `MEMBER` (`409 GRANT_NEEDS_MEMBER`) and on the
  install org (`400 INSTALL_ORG_MEMBERSHIP`); each must be grantable
  (`400 TIER_NOT_GRANTABLE` otherwise, and always at `single`). All before
  anything is written. With no `role`, a newcomer whose role is decided for
  them takes no grant, because that role already opens every tier: one the
  first-owner bootstrap makes `OWNER`, or one a surviving signup record (t-838)
  places at `ADMIN`. The add still succeeds, and the response's `tiers` is
  `[]` (t-1126). Check `tiers` rather than assume what was asked was written.

Adding by id enrols the user without asking them — it mirrors the platform
admin naming an owner at creation, and the org's administrators already see
the roster. The consenting path is an invitation, which the invitee accepts:
`POST /api/v1/orgs/[id]/invitations` below, or the platform's
`POST /api/v1/users/invite` with `orgId`. The `404` for an unknown id confirms
only that a cuid — unguessable — does not name a user.

**Response** (201 Created): the membership row (`id`, `orgId`, `userId`,
`role`, `createdAt`, `updatedAt`) and `tiers`: the named tiers its grant lists
once the add commits. That is the tiers written, `[]` when none were (above), or
for a healed `MEMBER` with no `tiers` asked, the grant the heal wrote.

**Error Responses**: `400` with code `INSTALL_ORG_MEMBERSHIP` (a role on the
install org) · `403 OWNER_STANDING` · `403 FORBIDDEN` with
`details.reason: 'meter_limit_reached'` (the org is at its seats limit, §135
t-1035; asked after the checks below, so they answer first. A platform admin
is not refused, a user who is platform staff takes no seat, and a user with
an open invitation into the org already holds one) · `404 USER_NOT_FOUND` ·
`409 ALREADY_MEMBER`.

### Invite someone into the org

```
POST /api/v1/orgs/[id]/invitations
POST /api/v1/orgs/[id]/invitations?resend=true
```

The org's own invitation (§111 t-813), behind the Members page. Same admission
as the members routes. The invitee joins this org on acceptance, as a platform
`USER`.

**An address that already has an account is invited the same way** (#1199).
The answer does not depend on whether the account exists. The email asks an
existing account to sign in and accept (`POST /api/v1/invitations/accept`)
rather than set a password. Pending invitations are kept one per (email, org),
so an invitation into another org neither blocks this one nor is touched by
it. See [identity.md](../tenancy/identity.md#accepting-as-an-existing-account).

**Request Body** (`inviteOrgMemberSchema`):

```json
{ "name": "Ada", "email": "ada@example.com", "orgRole": "MEMBER", "tiers": ["media"] }
```

- `orgRole`: optional, default `MEMBER` on acceptance. `OWNER` needs OWNER
  standing.
- `tiers`: optional, named tiers a `MEMBER` invitation grants (t-1123),
  written as the membership's grant when it is accepted. Refused beside
  another role (`409 GRANT_NEEDS_MEMBER`) and for a tier that is not
  grantable (`400 TIER_NOT_GRANTABLE`). A resend that names none keeps the
  pending invitation's that are still grantable, and drops them if the
  resend moves the invitation to another role.
- No platform `role` and no `orgId`. A `role` key is dropped.
- `?resend=true` re-issues this org's pending invitation. It keeps the
  pending `orgRole` unless the body names one. Replacing a pending `OWNER`
  invitation needs OWNER standing, whatever role the body sends.

**Response** (201 Created): `{ message, invitation: { email, name, orgId,
orgRole, tiers, invitedAt, expiresAt }, emailStatus }`. That is the platform route's
shape without `role` and **without `link`**. The token in the link is all
`accept-invite` asks for before it creates a verified account with a
password the caller chooses. An inviter who held it could therefore open an
account for an address they do not own. It goes to the invitee by email only. If
`emailStatus` is not `sent`, the invitation is stored, and a platform admin
re-sends it from Users. A platform resend keeps the pending org. If an invitation into this org is already
pending, the answer is `200` with `emailStatus: "pending"` and no link. Send
`?resend=true` to issue a new token.

**Error Responses**: `400 INSTALL_ORG_MEMBERSHIP` (invite into the install org
from Users) · `400 ORG_NOT_ACTIVE` (suspended) · `403 OWNER_STANDING` ·
`403 FORBIDDEN` with `details.reason: 'meter_limit_reached'` (a new invitation
when the org is at its seats limit, §135 t-1035: a pending invitation holds a
seat; a resend and a platform admin are not refused) ·
`409 ALREADY_MEMBER` (already a member of this org) · `409 CONFLICT` (a
platform invitation for this email is pending, carrying a platform role or
naming no org, or one this route cannot read; it is left untouched and not
named) · `429` (invite sub-cap).

### List and withdraw the org's invitations

```
GET    /api/v1/orgs/[id]/invitations
DELETE /api/v1/orgs/[id]/invitations/[email]
```

The org's own admin can see the invitations their org has waiting and take
one back (t-1172, #1414), without asking platform staff. Same admission as
the members routes; browser session only. The rules are `withdrawInvitation()`
in `lib/tenancy/lifecycle.ts`; the reads are `listOrgInvitations()` and
`orgInvitationsFor()` in `lib/utils/invitation-token.ts`.

**What counts as the org's own:** an invitation into this org that is not a
platform invitation (`isPlatformInvitation`: a platform role, or the install
org). A platform invitation into the org is the platform's, revoked from
Users; a row whose metadata cannot be read names no org. Neither is listed,
and either reads as not found on `DELETE`. Another org's invitation for the
same address is never touched. The install org has no invitations of its
own, so its list is empty.

**`GET` response** (200 OK): `{ orgId, invitations: [{ email, name, orgRole,
tiers, invitedBy: { id, name }, invitedAt, expiresAt }] }`, unexpired only,
newest first, unpaginated (a pending invitation holds a seat, so an org's are
few). `orgRole` is `null` for the default, `MEMBER`. `invitedBy.name` is
`null` once the inviter's account is gone.

**`DELETE`** withdraws this org's invitation for the address (expired ones
too: withdrawing is a cleanup). The link in it stops working and the seat it
held is free. The segment is decoded and normalised as the invite body's
email is. Withdrawing an `OWNER` invitation needs OWNER standing, as inviting
and re-sending one does, so an ADMIN cannot cancel the invitation of an owner
who will outrank them. An expired `OWNER` invitation needs no standing: it
can make no one an owner. An audit row `invitation.withdraw` (entity type
`invitation`) names the org and the role it granted, not the address: the
invitee is not the actor, and audit rows outlive erasure. The structured log
line carries the address.

**`DELETE` response** (200 OK): `{ orgId, email, withdrawn: true }`.

**Error Responses**: `400` (the segment is not an email address) ·
`403 OWNER_STANDING` · `404 INVITATION_NOT_FOUND` (none of the org's own for
the address, including when it went between the read and the delete).

### A member's console access (named tiers)

```
PUT /api/v1/orgs/[id]/members/[userId]/tiers    { "tiers": ["media", "brand"] }
```

Sets the named tiers a MEMBER holds in the org (t-1123): the grant lists
exactly these, in registration order. `[]` removes it. Same admission as the
members routes; an ADMIN may set it, since every named tier is narrower than
their role. Browser session only. See
[Granting named tiers](../auth/authorization.md#granting-named-tiers).

**Response** (200 OK): `{ orgId, userId, tiers }`.

**Error Responses**: `400` validation (not a list of tier names) ·
`400 INSTALL_ORG_MEMBERSHIP` · `400 TIER_NOT_GRANTABLE` (names each) ·
`404 NOT_A_MEMBER` · `409 GRANT_NEEDS_MEMBER` (the member is an OWNER or
ADMIN, whose role already opens every tier). A role change away from MEMBER
deletes the grant.

### Accept or decline an invitation

```
POST /api/v1/invitations/accept    { token, email }   — signed in, browser session
POST /api/v1/invitations/decline   { token, email }   — public, token-gated
```

**Accept** is for an address that already has an account (#1199). The session
must be signed in as the invited address, verified. The membership follows the
new-account rule (the invitation's `orgRole`, default `MEMBER`, and `OWNER` for
the org's first non-staff member). Only that invitation is consumed.
**Response** (200): `{ message, membership: { orgId, role } }`.
**Errors**: `403 INVITATION_WRONG_ACCOUNT` (signed in as another address) ·
`403 EMAIL_NOT_VERIFIED` · `404` (no such invitation, or already used) ·
`409 ALREADY_MEMBER` (the moot invitation is deleted) ·
`409 INVITATION_NEEDS_NEW_ACCOUNT` (a platform invitation, which only creates
an account) · `410 INVITATION_EXPIRED` · `429` (accept-invite sub-cap).

**Decline** deletes only the invitation the token names, expired or not, and
needs no session. **Errors**: `404` · `429`.

### Change a member's role

```
PATCH /api/v1/orgs/[id]/members/[userId]
```

**Request Body** (`updateOrgMemberSchema`): `{ "role": "ADMIN" }`.

**Error Responses**: `403 OWNER_STANDING` (an ADMIN granting `OWNER` or
touching an OWNER) · `400 LAST_OWNER` (demoting the org's only OWNER — make
another member an owner first) · `400 INSTALL_ORG_MEMBERSHIP` (the install
org: change the user's platform role instead) · `404 NOT_A_MEMBER`.

### Remove a member

```
DELETE /api/v1/orgs/[id]/members/[userId]
```

Removes the membership and revokes that user's sessions acting in this org;
their sessions in other orgs are untouched. Removing an OWNER needs OWNER
standing, and an OWNER may remove themselves only while another OWNER stands.

**Response** (200 OK):

```json
{
  "success": true,
  "data": { "orgId": "cmorg…", "userId": "cm…", "removed": true, "revokedSessions": 1 }
}
```

**Error Responses**: `403 OWNER_STANDING` · `400 LAST_OWNER` ·
`400 INSTALL_ORG_MEMBERSHIP` (a user leaves the install org by having their
account deleted) · `404 NOT_A_MEMBER`.

### The org's admin history

```
GET /api/v1/orgs/[id]/audit-log?page=&limit=&userId=&entityType=
```

The admin audit rows belonging to this org, newest first (t-1005): its
members' actions, support's, and the vendor's changes to the org. `limit`
defaults to 50, max 100. `userId` narrows to one person; `entityType` is a
comma-separated list (at most 20) narrowing to those entity types. Which rows
belong to the org, what each holds, what it leaves out and why, is in
[the audit log guide](../admin/orchestration-audit-log.md#the-org-a-row-was-made-in).

**Response** (200 OK, paginated):

```json
{
  "success": true,
  "data": [
    {
      "id": "cm…",
      "action": "agent.update",
      "entityType": "agent",
      "entityId": "cm…",
      "entityName": "Support bot",
      "changes": { "name": { "from": "Old", "to": "New" } },
      "metadata": null,
      "createdAt": "…",
      "actor": { "id": "cm…", "name": "Jane" },
      "support": null
    }
  ],
  "meta": { "page": 1, "limit": 50, "total": 1, "totalPages": 1 }
}
```

`support` is `{ grantId }` on a row made in a support session (`grantId` is
null once the grant has gone), and `null` otherwise.

**Error Responses**: `403` for an API key, a MEMBER, a caller acting in another
org, or no such org.

### The org's problem log

```
GET /api/v1/orgs/[id]/problems?page=&limit=&area=&code=&userId=&reference=&from=&to=
```

What failed in the org, newest first (t-1269). Each entry has the `reference` the
person was shown, `area` (`{ key, label }`), `code`, `message`, `createdAt`,
`person` (`{ id, name }` or `null`) and `related` (`{ kind, id }` or `null`).
Never the request ID, which platform staff get from
`GET /api/v1/admin/problems?reference=…`. `limit` is 50 by default, 100 at most.
See [the problem log](../errors/problem-log.md).

## Platform view

### List every org

```
GET /api/v1/admin/orgs
```

**Response** (200 OK) — one enriched read; `ownerCount: 0` flags an org
nobody can administer (an OWNER erased their account, say):

```json
{
  "success": true,
  "data": {
    "orgs": [
      {
        "id": "install",
        "slug": "install",
        "name": "…",
        "status": "ACTIVE",
        "createdAt": "…",
        "updatedAt": "…",
        "memberCount": 12,
        "ownerCount": 2
      }
    ]
  }
}
```

### Create an org

```
POST /api/v1/admin/orgs
```

**Request Body** (`createOrgSchema`):

```json
{ "slug": "acme", "name": "Acme", "ownerUserId": "cm…" }
```

- `slug`: required, lowercase alphanumeric with hyphens, unique, ≤100.
- `name`: required, ≤200.
- `ownerUserId`: optional. Names the founding `OWNER` in the same write —
  prefer it; an org created without one is administered by platform admins
  until a member is made OWNER, and its first invitee or added member
  becomes OWNER by the bootstrap rule.

**Response** (201 Created): the org row.

**Error Responses**: `409 SLUG_TAKEN` · `404 USER_NOT_FOUND`.

### One org, with its roster

```
GET /api/v1/admin/orgs/[id]
```

The org row plus `members` in the roster shape above, and the whole `settings`
column — a fork's own keys included, which is the difference from the member
view. `404 ORG_NOT_FOUND`.

### Rename, re-slug, suspend, reinstate, set retention windows

```
PATCH /api/v1/admin/orgs/[id]
```

**Request Body** (`updateOrgSchema`, at least one key):

```json
{
  "name": "Acme Ltd",
  "slug": "acme-ltd",
  "status": "SUSPENDED",
  "settings": { "retention": { "executionRetentionDays": 365, "costLogRetentionDays": null } }
}
```

Suspension writes only the status: members are not signed out, the guard
refuses their next request into the org, and the switch is their way to
another org. Reinstating is `{ "status": "ACTIVE" }`.

`settings.retention` sets this org's own retention windows (§108 t-713).
`settings` and `retention` are both **strict**, so an unknown key inside either
is a 400 rather than a value written and silently ignored. The **top level** is
not: like every other body in this API it strips what it does not know, so a
misspelled `settngs` renames the org and drops the retention write without
saying so. The five keys are `webhookRetentionDays`,
`webhookDlqRetentionDays`, `costLogRetentionDays`, `executionRetentionDays` and
`evaluationRetentionDays`; a key omitted inherits the global window, and `null`
carries whatever `null` means for that column globally — keep forever for four
of them, and "use the webhook window" for `webhookDlqRetentionDays`, whose
fallback predates this. A slice is stored and returned in both tenancy modes
but **applied at `multi` only**. The write **replaces** the `retention`
slice and preserves every other key in `settings`;
`{ "settings": { "retention": null } }` removes the slice.
[Data Retention](../orchestration/retention.md#per-org-windows) has the
precedence rules and why `auditLogRetentionDays` is not among them. Platform
admin only for now — the org-admin console is §111.

**Error Responses**: `400 INSTALL_ORG_IMMUTABLE` (the install org can be
renamed but never suspended or re-slugged) · `400 VALIDATION_ERROR` (a
malformed slice, or a cost-log window shorter than the execution window the org
would be left with once the global row is inherited) · `409 SLUG_TAKEN` ·
`404 ORG_NOT_FOUND`.

### Export an org's data

```
GET /api/v1/admin/orgs/[id]/export
```

The bundle `exportOrgData()` builds — see
[Org Data Export](../privacy/org-export.md). Served as a download
(`Content-Disposition: attachment`), never cached, under the same per-admin
sub-cap as the subject export. `404` for a missing org.

### An org's approved providers

```
GET /api/v1/admin/orgs/[id]/providers
PUT /api/v1/admin/orgs/[id]/providers
```

Which AI providers the org may use at `TENANCY_MODE=multi` (§120 t-742). A
`PUT` replaces the whole policy, `{ approved: string[], jurisdictions: string[] | null }`
(`jurisdictions` is required: `null` lifts the restriction, and leaving it out is a 400),
and writes an `org.providers.replace` audit row. `[]` revokes every grant.
A `PUT` that changes the policy then reconciles the org's platform agents, so
a clean-up agent whose provider the platform picks moves at once to what the
new policy allows (t-798). That is a shortcut: the maintenance job re-picks
such a binding whenever it drifts, so a reconcile failure, or a suspended org,
is caught up there, and the `PUT` succeeds either way.
Both return `{ orgId, unrestricted, enforced, approved, jurisdictions }`, each
grant in `approved` as `{ id, slug }`: the grant is stored as the provider row's
id, so it survives a rename, and `slug` is `null` if the row was deleted. See
[LLM providers → Per-org approved providers](../orchestration/llm-providers.md#per-org-approved-providers-core-at-multi)
for what it governs.

**Error Responses**: `400 VALIDATION_ERROR` (an unknown provider slug, named
in `details.unknownProviders`, with the message also as
`details.errors: [{ path: 'approved', message }]` so a form reads it like any
validation error; or a malformed body) · `400 INSTALL_ORG_IMMUTABLE`
(a `PUT` naming the install org, which may use every provider) ·
`404 ORG_NOT_FOUND` · `409 CONFLICT` (another write to the org's settings
landed at the same time; nothing was written, so retry).

### An org's LLM privacy settings

```
GET /api/v1/admin/orgs/[id]/privacy
PUT /api/v1/admin/orgs/[id]/privacy
```

The org's privacy floor and the names it always protects (§127 t-1010). A
`PUT` replaces both: `{ minimumMode, protectedTerms }`, where `minimumMode` is
`detect`, `pseudonymise`, `redact`, `block` or `null` (none), and
`protectedTerms` is a list of `{ value, type }` with `type` `PERSON` or `ORG`
and `value` 3 to 200 characters, at most 500, the same name twice (ignoring
case) kept once. Both keys are required, so a replace cannot drop one by
leaving it out. It writes an `org.privacy.replace` audit row with the floor
and how many terms it replaced, never the names.

Both return `{ orgId, saved, unreadable, minimumMode, protectedTerms }`.
`saved` is false until the org first saves, which is when the org page
suggests its own name as a term. `unreadable` is true when the stored slice
does not parse: the privacy layer then refuses every AI call made for the
org until it is saved again. The floor only raises the mode a call runs
under, and both apply from the next chat turn or workflow step. See
[LLM privacy layer → What is built (t-1010)](../privacy/llm-privacy-layer.md#what-is-built-t-1010).

**Error Responses**: `400 VALIDATION_ERROR` (a missing key, `off` as the
floor, a term too short or of another type, an unknown key) ·
`404 ORG_NOT_FOUND` · `409 CONFLICT` (another write to the org's settings
landed at the same time; nothing was written, so retry).

### An org's entitlement switches

```
GET    /api/v1/admin/orgs/[id]/entitlements
PATCH  /api/v1/admin/orgs/[id]/entitlements
DELETE /api/v1/admin/orgs/[id]/entitlements
```

The switches the app registers and whether this org has each (§135 t-1033).
A `PATCH` takes `{ on: string[], off: string[] }`, both required: the
registered switches to set on and off. A switch named in neither is left as
it is, so a caller cannot turn off one it did not know about. A `DELETE` puts
every registered switch back to its default. Values stored for keys no app
registers are kept by both. Each write that changes something writes an
`org.entitlements.update` audit row with what it replaced. At `multi` the
writes, like a caps write, come
only from the install org or an unbound admin API key: a platform admin
acting in a customer's org (as a member, or under a support grant) may read
the switches as an org admin there but not change them.

All three return `{ orgId, nothingSet, unreadable, mayChange,
registrationFailed, switches, unregistered }`, where each switch is `{ key,
label, description, whenNothingSet, on, atDefault }`, `on` is what the org
has now and `atDefault` says nobody has set it on this org. `nothingSet` says
that is true of every switch. `unreadable` is true when the stored slice does
not parse, in which case the org has none on until it is saved again.
`mayChange` says whether this caller may write from where it is.
`registrationFailed` says the app's `initAppEntitlements()` threw, so there
are no switches and every org has none of them. See
[Entitlements](../tenancy/entitlements.md).

**Error Responses**: `400 VALIDATION_ERROR` (a missing list, a malformed key, a
key in both lists, or one no app registers, named in
`details.unknownSwitches`) · `403 FORBIDDEN` (a write from a customer's org
at `multi`, with `details.reason: shared_settings_install_org_only`) ·
`404 ORG_NOT_FOUND` · `409 CONFLICT` (no app registers a switch, or its
registration failed, so there is nothing to set; or another write to the
org's settings landed at the same time, nothing was written, so retry).

### An org's meters and limits

```
GET   /api/v1/admin/orgs/[id]/meters
PATCH /api/v1/admin/orgs/[id]/meters
```

Every meter (the platform's seats first, then the app's), how many the org
has within its window, and its limit (§135 t-1035). A `PATCH` takes
`{ limits: { [key]: number | null } }`: a whole number from 0 sets a limit,
`null` clears one, and a meter not named is left as it is. Limits stored for
keys nothing registers are kept, and only `null` may name one; when the app's
registration has failed, naming any key nothing registers is a `409`, to set
or to clear, since it may be one of the app's. Each write that changes something writes an `org.meters.update` audit row
with the limits before (as stored) and after. At `multi` the write comes only from the install org
or an unbound admin API key, as for the switches.

Both return `{ orgId, mayChange, registrationFailed, meters, unregistered }`,
where each meter is `{ key, label, description, period, core, limit, used,
window, countFailed }`. `period` is `'month'`, `'standing'` or `'custom'`;
`window` is `{ from, to }` (ISO, `to` exclusive; both `null` for a standing
count). `used` is counted whether or not a limit is set, and is `null` with
`countFailed: true` when the count failed. `unregistered` maps kept keys to
their limits. See [Entitlements](../tenancy/entitlements.md#meters-and-limits).

**Error Responses**: `400 VALIDATION_ERROR` (no key named, a malformed key, a
limit that is not a whole number from 0 to 1,000,000,000, or a limit for a key
nothing registers, named in `details.unknownMeters`) · `403 FORBIDDEN` (a
write from a customer's org at `multi`, with
`details.reason: shared_settings_install_org_only`) · `404 ORG_NOT_FOUND` ·
`409 CONFLICT` (another write to the org's settings landed at the same time;
nothing was written, so retry).

### An org's billing plan

```
GET   /api/v1/admin/orgs/[id]/plan
PATCH /api/v1/admin/orgs/[id]/plan
```

The plans the app registers in `lib/app/billing.ts`, and which one the org is
on (§139 t-1093, [Billing](../billing/billing.md#plans)). A `PATCH` takes
`{ planKey: string | null }`: a plan key puts the org on that plan and writes
what the plan decides to its switches, meter limits and AI budget; `null`
takes it off its hand-assigned plan and leaves those as they are. Assigning a
plan that is fully applied writes nothing. Each assignment that changes
something writes an `org.plan.assign` audit row with the plan before and
after, and each slice the plan changed (`switches`, `meterLimits`,
`monthlyBudgetUsd`) before and after. At `multi` the write comes only from the
install org or an unbound admin API key, as for the switches.

Both return `{ orgId, enabled, multiTenant, registrationFailed, mayChange,
plans, fallbackPlanKey, subscription }`. `enabled` is true at `multi` with at
least one plan registered. Each plan is `{ key, label, description, priced,
switches, meterLimits, aiBudgetUsd, decidesAiBudget }`. `subscription` is
`null` or `{ planKey, provider, providerManaged, status, periodStart,
periodEnd, planAppliedAt, updatedAt }`; `planAppliedAt` is `null` when the
plan's write did not finish, which assigning it again finishes.

**Error Responses**: `400 VALIDATION_ERROR` (a malformed body, or a plan key
nothing registers) · `403 FORBIDDEN` (a write from a customer's org at
`multi`, with `details.reason: shared_settings_install_org_only`) ·
`404 ORG_NOT_FOUND` · `409 CONFLICT` (`details.reason: billing_off` when plans
do not apply on this install; `provider_managed` when a provider subscription
that has not ended decides the org's plan; or, with no reason, another write
to the org's settings landed at the same time, so assign the plan again).

### An org's pricing terms for AI use

```
GET  /api/v1/admin/orgs/[id]/pricing-terms
POST /api/v1/admin/orgs/[id]/pricing-terms
```

The org's dated pricing terms (§144 t-1215, [Prepaid balances](../billing/prepaid-balances.md#an-orgs-terms)).
`GET` returns `{ orgId, terms, current, mayChange }`: every term, newest first
(`{ id, kind, versionId, tierKey, bps, effectiveFrom, reason, createdAt }`),
and what they resolve to now (`{ versionId, versionNumber, pinned,
lateVersion, tierKey, missingTierKey, markupBps, markupOverridden,
ownKeyFeeBps }`, or `null` while no version is published). `POST` adds one
term, never editing an old one: `{ kind: 'version_pin', versionId | null }`,
`{ kind: 'tier', tierKey | null }`, or `{ kind: 'markup_override' |
'own_key_fee', bps | null }`, each with a `reason` and an optional
`effectiveFrom` (now when left out; never before). A pin names a published
version already in force by then; a tier must be in the version the org is on
then. It answers `201 { term, current }` and writes an `org.pricing_term.add`
audit row. At `multi` the write comes only from the install org or an unbound
admin API key.

**Error Responses**: `400 VALIDATION_ERROR` (a malformed body, or a value the
term cannot take, naming the field) · `403 FORBIDDEN` (a write from a
customer's org, `details.reason: shared_settings_install_org_only`) ·
`404 NOT_FOUND` (no such org) · `409 CONFLICT` (`details.reason:
ai_charging_off` until the app chooses a way to charge).

### An org's prepaid balance, for staff

```
GET  /api/v1/admin/orgs/[id]/balance?limit=&cursor=
POST /api/v1/admin/orgs/[id]/balance/grants
POST /api/v1/admin/orgs/[id]/balance/adjustments
POST /api/v1/admin/orgs/[id]/balance/offline-purchases
POST /api/v1/admin/orgs/[id]/balance/refund-decisions
POST /api/v1/admin/orgs/[id]/balance/waiting-charges
POST /api/v1/admin/orgs/[id]/balance/waiting-charges/retry
```

The org's prepaid account (§144 t-1216, [Prepaid balances](../billing/prepaid-balances.md#grants-adjustments-and-offline-purchases)).
Every amount is a decimal string of micros (a millionth of the balance's
unit). `GET` returns `{ orgId, account, lots, entries, nextCursor, mayChange }`:
the account (`currency`, `balanceMicros`, `chargedThrough`), every lot (a
pack's with its payment), and a page of ledger entries newest first (`limit` 1–200, default 50; `cursor` an
entry id), each with how it was priced. It also carries `waitingCharges`,
the AI charges that failed and wait to be charged or written off (t-1233),
longest waiting first and at most 100 (`{ costLogId, operation, activityKey,
occurredAt, firstFailedAt, lastFailedAt, lastError, costRowMissing }`,
`lastError` a class or code, never a message; `costRowMissing` true when its
cost row has been pruned, so it can only be written off, t-1237),
`waitingChargesTotal`, and `waitingNotRetried` (`exempt`, `suspended` or
null: why the sweep does not retry them by itself, t-1237). And it carries
`refundRecords` (t-1239): the refunds and lost disputes waiting on staff,
oldest first and at most 100, each undecided record and each refund that
failed after credits were removed for it and is not yet settled (`{ id,
kind, amountMinor, currency, reason, note, learnedAt, failedAt,
removedMicros, payment: { id, packKey, topUp, currency, amountMinor },
credits: { packMicros, unusedMicros, usedMicros, expiredMicros,
removedMicros, removableMicros } | null }`). The writes take a `reason`,
bar the retry:

- **grants**: `{ amountMicros, reason, expiresAt? }`, a lot with no money value;
- **adjustments**: `{ amountMicros, reason }`, signed: up makes a lot, down
  draws from lots in debit order and cannot pass the balance;
- **refund-decisions** (t-1239,
  [Refunds and disputes](../billing/prepaid-balances.md#refunds-and-disputes)):
  one of `{ recordId, decision: "remove", amountMicros, reach, reason }`
  (remove that many credits, cut to what is removable: never credits that
  expired or were already removed for the payment; `reach` `pack`,
  `balance` (never below zero) or `below_zero`), `{ recordId, decision:
"keep", reason }` (remove nothing), or `{ recordId, decision:
"settle_failure", giveBackMicros, reason }` (a refund that failed after
  credits were removed for it: give back up to what was removed, `"0"` to
  leave the balance alone). Applied once by `decideRefund()` or
  `settleFailedRefund()`, which audit in the same transaction
  (`org.balance.refund_decided`, `org.balance.refund_failure_settled`).
  Answers `{ recordId, removedMicros | givenBackMicros, entryIds,
balanceAfterMicros }`. `404` for a record not this org's (or, settling,
  one with no failure waiting); `409 CONFLICT` with `details.reason:
already_decided` once decided, by anyone, the app's rule included; `400`
  for a refund that failed before it was decided;
- **waiting-charges**: `{ costLogIds, reason }` (t-1233), 1 to 100 waiting
  charges written off: each gets a USAGE entry of zero with `notCharged:
written_off` and the reason, and is never retried. `400` when any is no
  longer waiting, and none is written off. Answers `writtenOff` beside the
  usual fields. Audited as `org.balance.charges_written_off`;
- **waiting-charges/retry**: `{ costLogIds }` (t-1237), 1 to 100 waiting
  charges tried at once, whatever the org's status now (an exempt or
  suspended org's included: the use was made while it was charged). Answers
  `retried` beside the usual fields, one per charge in the order named:
  `{ costLogId, outcome }` with `outcome` `charged` (and `amountMicros`, what
  it took), `already_charged` (the sweep charged it first), `written_off`
  (staff wrote it off between the check and the charge), `not_charged`
  (it needed no charge), or `failed` (and `code`, the error's class or code,
  never its message; it keeps waiting with that as its last error). A charge
  that goes through leaves the list. `400` when any is no longer waiting, or
  its cost row is gone (`cost_row_missing`), and none is tried. A charge
  may take the balance below zero. Audited as `org.balance.charges_retried`,
  with the outcomes;
- **offline-purchases**: `{ amountMicros, moneyValueMinor, currency, reference,
reason?, expiresAt? }`; the currency must be the org's billing currency (an
  account with none takes this one).

Each answers `201 { lotId, entryIds, balanceAfterMicros }` and writes an audit
row (`org.balance.grant`, `org.balance.adjust`, `org.balance.offline_purchase`).
A new lot settles a negative balance first.

**Error Responses**: `400 VALIDATION_ERROR` · `403 FORBIDDEN` (a write from a
customer's org) · `404 NOT_FOUND` · `409 CONFLICT` (`details.reason:
ai_charging_off` until the app charges for AI use).

### An org's prepaid balance, for its own admins

```
GET /api/v1/orgs/[id]/billing/balance?limit=&cursor=
```

`{ unit, currency, balanceMicros, reserveMicros, lots, entries,
nextCursor }`: the app's unit and its names, the org's currency, the balance
and the reserve new work needs, the lots with something left (`kind`, `amountMicros`,
`remainingMicros`, `expiresAt`), and a page of entries (`kind`,
`amountMicros`, `balanceAfterMicros`, `label`, `reason`, `occurredAt`). The
label is the app's activity key, else the call's operation, else the kind;
`reason` is shown on an app's debit and its refund, and on a grant unless
the app turns that off. Also (t-1219): `belowReserve`, `lowBalanceMicros`
(null for never), `sections`, `worth` (`{ currency, unitValueMicros,
amountMinor }`, left out entirely when the app turns it off), `packs` (on
sale in the org's currency, with `expiresAfterDays`), each entry's `source`
(the lot it made or drew from: `lotKind`, `planKey`, `periodStart`,
`packKey`, `topUp`, `paidMinor`, `taxMinor`, `currency`), and `mayChange`.
**It never carries vendor cost, a markup, a tier's rate or `microsPerUsd`,
whatever the app's display settings.** Same errors as above, bar 403 for a
write.

### An org's billing, for its own admins

```
GET /api/v1/orgs/[id]/billing
```

What the console's billing page renders, in one call (§139 t-1095,
[Billing](../billing/billing.md#the-billing-page)):

```json
{
  "orgId": "…",
  "plan": { "key": "pro", "label": "Pro", "description": "…" },
  "subscription": {
    "status": "ACTIVE",
    "providerManaged": true,
    "elsewhere": false,
    "assignedByHand": false,
    "cancelAtPeriodEnd": false,
    "periodStart": "2026-11-01T00:00:00.000Z",
    "periodEnd": "2026-12-01T00:00:00.000Z"
  },
  "usage": [
    {
      "key": "seats",
      "label": "Seats",
      "description": "…",
      "period": "standing",
      "limit": 10,
      "used": 3,
      "countFailed": false
    }
  ],
  "plans": [{ "key": "pro", "label": "Pro", "description": "…", "current": true }],
  "signupPlan": null,
  "mayChange": true,
  "portalAvailable": true,
  "customerElsewhere": false,
  "installOrg": false
}
```

- `plan` is `null` with no plan; its `label` is `null` for a key the app no
  longer registers.
- `subscription` is `null` when there is none to show: no record, or one
  naming no plan that the provider never wrote to (a first checkout that was
  abandoned, or a plan staff removed). `elsewhere` means the live
  subscription is at a provider other than this install's, so neither the
  portal nor a checkout can reach it. `assignedByHand` means platform staff
  set the plan, with no provider subscription behind it.
- `usage` is every meter's count and limit (`limit: null` is no limit), or
  `null` when the counts could not be read. A failed usage read is logged and
  answers `usage: null`; the rest of the billing still reads.
- `customerElsewhere` means the org's customer is at a provider this install
  no longer uses, so its payments cannot be managed here, even after that
  subscription has ended.
- `plans` holds only plans with a price.
- `signupPlan` is the paid plan the org's signup chose, `{ key, label }`,
  while it waits for its checkout (§139 t-1096), else `null`; never while the
  org has a provider subscription.
- `mayChange` is true for the org's OWNER acting in it, in a browser session:
  the caller the checkout and portal routes accept.
- `portalAvailable` means the org has a customer at this install's provider
  and a subscription to show. A customer linked by a checkout that was never
  paid is not enough.

**Error Responses**: `403 FORBIDDEN` (not the org's OWNER or ADMIN acting in
it, or no such org) · `409 CONFLICT` with `details.reason: billing_off`.

### Pay for a plan: checkout and the portal

```
POST /api/v1/orgs/[id]/billing/checkout   { "planKey": "pro" }
POST /api/v1/orgs/[id]/billing/portal
```

Both answer `{ url }` on the payment provider's own pages, and the browser
goes there; the provider sends it back to `/admin/billing`, the billing page
(§139 t-1094, [Billing](../billing/billing.md#what-t-1094-built)). Checkout creates the
org's customer at the provider on first use. It does not put the org on the
plan: the webhook does, from the subscription the provider holds. Each
checkout started writes an `org.billing.checkout` audit row.

**Error Responses**: `400 VALIDATION_ERROR` (a malformed body, or a plan key
nothing registers) · `403 FORBIDDEN` (not the org's OWNER acting in it, an
API key, a support session) · `404 ORG_NOT_FOUND` · `409 CONFLICT` with
`details.reason`: `billing_off`; `not_purchasable` (the plan has no price);
`price_missing` (the provider has no active price with the plan's lookup
key); `already_subscribed` (the org has a live subscription: change plan in
the portal); `no_customer` (portal only: the org has never been through a
checkout); `install_org`.

### Buy a prepaid pack

```
POST /api/v1/orgs/[id]/billing/packs/checkout   { "packKey": "pack_10" }
```

A hosted checkout for one pack of the org's price list, in the org's
billing currency, paid once (§144 t-1217,
[Buying a pack](../billing/prepaid-balances.md#buying-a-pack)). Answers
`{ url, paymentId, currency, priceMinor }`, `priceMinor` a decimal string;
the browser goes to `url`. The balance gains the pack's lot from the
webhook once the provider says it is paid, never from this route. Each
checkout started writes an `org.billing.pack_checkout` audit row.

**Error Responses**: `400 VALIDATION_ERROR` (a malformed body, or a pack the
org's price list does not hold, on `packKey`) · `403 FORBIDDEN` (as for
checkout) · `404 NOT_FOUND` · `409 CONFLICT` with `details.reason` and a
sentence: `billing_off`; `ai_charging_off`; `not_prepaid` (AI billed after
the period); `provider_cannot` (the provider cannot take a one-off
payment); `not_purchasable` (no price list, or no price in the org's
currency); `price_missing`; `tax_unsupported`; `checkout_open` (a pack
checkout of the org's opened in the last 35 minutes is unpaid; its page at
the provider expires 31 minutes after it is made).

### Automatic top-up

```
GET    /api/v1/orgs/[id]/billing/top-up[?thresholdMicros=&packKey=&monthlyMaximumMinor=]
PUT    /api/v1/orgs/[id]/billing/top-up   { thresholdMicros, packKey, monthlyMaximumMinor, termsDigest }
DELETE /api/v1/orgs/[id]/billing/top-up
```

Charging the org's saved card for a pack when its balance falls below a
threshold (§144 t-1218,
[Automatic top-up](../billing/prepaid-balances.md#automatic-top-up)).
Amounts are decimal strings: the threshold in micros of the balance's unit,
money in minor units of the org's currency. Each answers the view:

| Field              | What                                                                                                                                                |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `available`        | Whether top-up can be set here; when not, `unavailable: { reason, message }` (`billing_off`, `ai_charging_off`, `not_prepaid`, `provider_cannot`)   |
| `state`            | `off`, `on`, `in_flight`, `needs_customer`, `card_needed`, `paused` or `at_maximum`                                                                 |
| `settings`         | `enabled`, `thresholdMicros`, `packKey`, `monthlyMaximumMinor`, `maximumIncludesTax`, `pausedAt`, `dueAt`                                           |
| `inFlight`         | The top-up the provider has not finished with: `paymentId`, `status` (`PENDING` or `NEEDS_CUSTOMER`), `createdAt`; else `null`                      |
| `month`            | This UTC month: `from`, `to`, `chargedMinor` (what counts toward the maximum), `maximumMinor`                                                       |
| `consent`          | The consent in force: `id`, `agreedAt`, `userId`, `text`, `locale`; else `null`                                                                     |
| `packs`            | The packs on sale in the org's currency: `key`, `label`, `currency`, `priceMinor`, `taxInclusive`, `micros`                                         |
| `terms`            | The text to agree to, for the query's settings (all three, or none for the settings in force): `text`, `locale`, `digest`, the pack and its price   |
| `termsUnavailable` | When the settings in force no longer fit the price list (a pack withdrawn, a price above the maximum): `{ reason, message }`, and `terms` is `null` |
| `mayChange`        | Whether this viewer may set top-up (t-1219): an ADMIN reads the view with `false`                                                                   |
| `agreedBy`         | The name of whoever agreed to the consent in force; `null` when none, or their account is gone                                                      |

`PUT` agrees to the terms whose `digest` `GET` gave for the same settings:
it writes a `TopUpConsent` with that exact text and ends the earlier one,
and answers `cardNeeded: true` when no card is saved for top-ups yet (top-up
then waits, paused, until a pack bought through
`POST …/billing/packs/checkout`, which saves the card while top-up is on, is
paid). `DELETE` ends the consent at once; a charge already sent is not
recalled. Each `PUT` and `DELETE` writes an `org.billing.top_up_settings`
audit row; each charge the job makes, an `org.billing.top_up` row.

**Error Responses**: `400 VALIDATION_ERROR` (a malformed query or body, a
pack the org's price list does not hold on `packKey`, a negative threshold
on `thresholdMicros`, a maximum below the pack's price on
`monthlyMaximumMinor`) · `403 FORBIDDEN` (as for checkout) · `404 NOT_FOUND`
· `409 CONFLICT` with `details.reason` and a sentence: `billing_off`;
`ai_charging_off`; `not_prepaid`; `provider_cannot` (the provider cannot
charge a saved card without the customer; `DELETE` is never refused for
it); `not_purchasable`; `terms_changed` (the terms for these settings
differ from those agreed to: a price changed; show them again).

### The plan chosen at signup

```
POST   /api/v1/orgs/[id]/billing/signup-plan
DELETE /api/v1/orgs/[id]/billing/signup-plan
```

The plan the org's signup link named, while it waits
(`Org.settings.signupPlan`, §139 t-1096,
[Billing](../billing/billing.md#choosing-a-plan-at-signup)). `POST` (no body)
takes it up:

| Answer                                  | When                                                                                                                    |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `{ outcome: 'checkout', planKey, url }` | A paid plan: the browser goes to `url`, as for checkout. The plan stays waiting until a subscription starts             |
| `{ outcome: 'applied', planKey }`       | A free plan, now applied (`org.plan.assign`), the org's setup being finished                                            |
| `{ outcome: 'dropped', planKey }`       | The app no longer registers it, or no longer offers it at signup                                                        |
| `{ outcome: 'none' }`                   | Nothing waiting, the org's setup not finished, or the org already has a subscription (one never paid leaves it waiting) |

`DELETE` removes it, when the owner chooses a different plan: `{ removed:
planKey | null }`, audited as `org.billing.signup_plan.dismiss`.

A signup that chose a paid plan goes on to `/admin/billing?signup=plan`, which
calls `POST`; while the plan waits, the billing read answers it as
`signupPlan` and the page offers both. A checkout started writes an
`org.billing.checkout` audit row with `metadata.source: 'signup'`.

**Error Responses**: as checkout: `403 FORBIDDEN` (not the org's OWNER acting
in it) · `409 CONFLICT` with `details.reason`: `billing_off`,
`price_missing`, `already_subscribed`, `install_org`.

### The billing webhook

```
POST /api/v1/billing/webhook/[provider]
```

Where the payment provider sends its events: `/api/v1/billing/webhook/stripe`.
No session or key; the signature over the raw body is checked before anything
is read. `404` while billing is off or for another provider, `400` on a bad
signature, `413` over 512 KB, `200` once handled (including a replay), `500`
on anything else, which the provider retries. See
[Webhooks](../billing/billing.md#webhooks).

### Erase an org

```
DELETE /api/v1/admin/orgs/[id]
```

Calls `eraseOrg()` — see [Org Erasure](../privacy/org-erasure.md). With
billing on, the org's live subscriptions are cancelled at the payment provider
first, and a refusal there erases nothing. The org,
its memberships, its credentials and its pending invitations go; its members'
accounts stay. After the transaction commits, the org's storage prefix
(`orgs/{id}/`) is deleted, best-effort: `storageSwept` is `true` when that
worked, `false` when the provider failed (the org is still erased), and `null`
when no storage is configured.

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "orgId": "cmorg…",
    "erasedAt": "…",
    "members": 3,
    "pendingInvitations": 0,
    "sessionsCleared": 2,
    "storageSwept": true,
    "subscriptionsCancelled": 0
  }
}
```

**Error Responses**: `400 INSTALL_ORG_IMMUTABLE` · `404 ORG_NOT_FOUND` ·
`409 BILLING_NOT_CANCELLED` (the org has a subscription that has not ended,
at a payment provider that is not switched on; switch billing back on and
erase again) · `500` when the provider refuses a cancellation (nothing was
erased; erase again).

## Related Documentation

- [Tenancy: Org Identity](../tenancy/identity.md) — the model, the install-org invariant, the lifecycle rules
- [Tenancy: Context](../tenancy/context.md) — which org a request acts in, and why "acting in it" is the precondition
- [Authorization](../auth/authorization.md#the-org-input) — the org arm these routes rely on
- [Org Data Export](../privacy/org-export.md) · [Org Erasure](../privacy/org-erasure.md)
- [Authentication Endpoints](./auth-endpoints.md) — invitations, which can name an org
