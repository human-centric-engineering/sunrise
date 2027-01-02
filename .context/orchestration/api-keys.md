# API Key Self-Service

Per-user API keys for programmatic access as an alternative to session-based authentication.

## Key Format

- Generated: `sk_<64 hex chars>` (e.g. `sk_a1b2c3d4...`)
- Stored: SHA-256 hash only — raw key returned exactly once at creation
- Display: First 8 chars stored as `keyPrefix` for identification

## Scopes

| Scope       | Grants Access To                         |
| ----------- | ---------------------------------------- |
| `chat`      | Consumer chat endpoints                  |
| `analytics` | Analytics API endpoints                  |
| `knowledge` | Knowledge base query endpoints           |
| `webhook`   | Webhook trigger endpoints                |
| `admin`     | All endpoints (implies all other scopes) |

The `admin` scope acts as a wildcard — `hasScope(scopes, anyScope)` returns true if `admin` is present.

### Fork-owned scopes (`lib/app/api-key-scopes.ts`)

The table above is the **core** list. A fork adds its own:

```ts
// lib/app/api-key-scopes.ts — ships empty
export const APP_API_KEY_SCOPES: readonly string[] = ['capture'];
```

`lib/auth/api-key-scopes.ts` unions core with these, and `createApiKeySchema` validates against the same union — so the name becomes mintable and checkable with no core edit (#542). Names are lower snake_case (`/^[a-z][a-z0-9_]{0,31}$/`) and must not collide with a core scope; a malformed or colliding entry is dropped with a logged error rather than widening the allowlist `POST /api/v1/user/api-keys` issues against.

The scope vocabulary lives in its own module, separate from `lib/auth/api-keys.ts`, because `api-keys.ts` imports Prisma and `createApiKeySchema` (in `lib/validations/orchestration.ts`) is imported by `'use client'` admin forms.

### Enforcing a scope

A route that declares no `scope` accepts a key holding any **core** scope, and refuses (403) a key holding only fork scopes: that key was minted for one narrow job, so it reaches only the routes that name it (#1255). A route meant for a fork-scoped key must declare the scope:

```ts
export const POST = withAuth(handler, { scope: 'capture' });
```

- Applies to **API-key callers only**. A browser session is the full user; gating it on a scope would lock a person out of their own page.
- `admin` satisfies any scope, per `hasScope`.
- The 403 names the scope the route wants and never the ones the key holds — a 403 should not be a scope-enumeration oracle.
- **Opt-in per route, and no core route sets it yet.** Adding a requirement to a shipped endpoint would revoke access from keys that work today. Set it on new routes and on your own.

A key that holds a core scope beside a fork one is as wide as the core scope makes it, and still reaches every route that declares none, as its owner. For a narrow key, mint it with the fork scope alone.

## User Endpoints

All endpoints require session auth (`withAuth`). Users can only manage their own keys.

### `GET /api/v1/user/api-keys`

List the current user's API keys (without raw key values), newest first: those bound to the org the request is acting in and, from a browser session acting in the default organisation, the caller's platform (`admin`) keys. Keys bound to another org are listed from that org, and any other caller (a session in a customer org, or an API key wherever it is bound) sees none of their platform keys, so a leaked key cannot list its owner's `admin` credentials.

Returns: `{ keys: [{ id, name, keyPrefix, scopes, orgId, lastUsedAt, expiresAt, revokedAt, createdAt }], availableScopes: string[] }`

`availableScopes` is core plus whatever `lib/app/api-key-scopes.ts` declared — sourced from the same function `POST` validates against, so a key UI cannot drift from what the API will accept. Sunrise ships no self-service key UI; this exists so a fork's does not have to restate the list.

### `POST /api/v1/user/api-keys`

Create a new API key. The raw key is returned in the response — store it securely, it cannot be retrieved again.

**Requires a browser session** — as does `DELETE /api/v1/user/api-keys/:keyId`. A caller who authenticated with an API key gets a 403 from both: minting a credential over a credential is privilege laundering — a key scoped to one narrow job could mint a `chat` key and reach every authenticated route as its owner, so the narrow scope it was issued with would bound nothing. Revocation is destructive rather than escalating, but `GET` returns every key's id, so a leaked `chat`-scoped key could otherwise enumerate its owner's keys and revoke all of them, `admin` included. Same refusal, and the same reasoning, as `PATCH /api/v1/users/me` (email) and `GET /api/v1/users/me/export`.

No legitimate flow loses anything: a headless rotate-and-revoke script needs `POST` too.

Body:

```json
{
  "name": "My CI Key",
  "scopes": ["chat", "analytics"],
  "expiresAt": "2026-12-31T23:59:59Z"
}
```

Returns (201):

```json
{
  "key": {
    "id": "...",
    "name": "My CI Key",
    "keyPrefix": "sk_a1b2c",
    "scopes": ["chat", "analytics"],
    "orgId": "install",
    "rawKey": "sk_a1b2c3d4e5f6..."
  }
}
```

### Org binding (§106)

A key is bound at mint to the org the request was acting in — the session's
active org, or the resolver header's — and never to one named in the body:
you cannot mint into an org you are not in. `orgId` is returned at creation
and in the list. On every later request the guards enter that org for the
key (`enterApiKeyOrg`, [`tenancy/context.md`](../tenancy/context.md)), and a
key cannot switch: `POST /api/v1/orgs/switch` refuses a key caller.

An `admin`-scoped key is the exception, in both directions. It is a platform
credential — it reaches every org's admin routes — so it is stored with
`orgId: null`, and asking for `admin` while acting in any org other than the
install org is a `400`: mint platform keys from the default organisation,
where the screen and the credential agree. A platform key lives in no org,
so at `TENANCY_MODE=multi` the `ai_api_key` isolation policy refuses it from
inside every org. The self-service routes therefore mint, list and revoke it
outside the org, under `runAsSystem`, narrowed by hand to the caller's own
row (`lib/auth/user-api-keys.ts`, #1132), and only from a browser session
acting in the default organisation, the same rule as minting one. The policy itself has no
platform-row arm: an org's own reads of `ai_api_key` never see a platform
key. Both guards refuse a key that
carries both `admin` and an org — `withAdminAuth` at its scope floor,
`withAuth` through `enterApiKeyOrg` (`bound-admin-key`) — so the rule holds
at the guard even for a row edited by hand, and such a row is admitted
nowhere rather than refused on the admin routes and admitted, unscoped, on
the rest.

**An `admin` key works only while its owner is a platform admin** (#746).
The guards read the owner's role on every request, so demoting the owner
stops their admin keys at once (`withAdminAuth` at its floor, `withAuth`
through `enterApiKeyOrg` as `admin-key-owner-not-admin`, and the default
policy's own check). Promoting them again makes the same keys work again.
Demotion does not revoke them. Revoke them from the owner's key list when
the person is leaving for good.

A key whose `orgId` is still `NULL` without being `admin` — minted between
the identity migration and the backfill that re-ran it — is read as the install org at
`single` and refused at `multi`; the backfill leaves none behind. Both migrations ship in 0.13.0, so an install upgrading
from a release applies them together and never holds such a key; only one
deployed from `main` between them could.

### `DELETE /api/v1/user/api-keys/:keyId`

Revoke one of your own keys by setting `revokedAt`: one bound to the org the request is acting in or, from a browser session in the default organisation, a platform key of yours. Soft-delete — record preserved for audit. Another user's key, or one bound to another org, answers `404`.

## Using API Keys

Send the key in the `Authorization` header:

```
Authorization: Bearer sk_a1b2c3d4e5f6...
```

The `resolveApiKey()` function in `lib/auth/api-keys.ts` handles:

1. Extract key from `Authorization: Bearer sk_...` header
2. Hash and look up in DB
3. Check not revoked and not expired
4. Update `lastUsedAt` (fire-and-forget)
5. Return a session-like object with the key owner's user data + scopes, plus
   the key's `orgId` (§106 — the org it was minted in, `null` for an `admin`
   key; the guards enter it, see [`tenancy/context.md`](../tenancy/context.md))

## Schema: `AiApiKey`

| Field          | Type        | Description                                         |
| -------------- | ----------- | --------------------------------------------------- |
| `userId`       | `String`    | Owner                                               |
| `name`         | `String`    | Admin-friendly label                                |
| `keyHash`      | `String`    | SHA-256 hash (unique)                               |
| `keyPrefix`    | `String`    | First 8 chars for display                           |
| `scopes`       | `String[]`  | Granted scopes                                      |
| `orgId`        | `String?`   | Org minted in (§106); `null` = platform (`admin`)   |
| `lastUsedAt`   | `DateTime?` | Last usage timestamp                                |
| `expiresAt`    | `DateTime?` | Expiry (null = never)                               |
| `revokedAt`    | `DateTime?` | Revocation (null = active)                          |
| `rateLimitRpm` | `Int?`      | Per-key rate limit (req/min); null = global default |

## Module Layout

```
lib/auth/api-keys.ts           # Key generation, hashing, resolution (imports Prisma)
lib/auth/api-key-scopes.ts     # Scope vocabulary + validation (Prisma-free, client-safe)
lib/auth/user-api-keys.ts      # A user's own keys: list, mint, revoke (platform keys outside the org)
lib/app/api-key-scopes.ts      # Fork seam — extra scope names
app/api/v1/user/api-keys/      # Self-service endpoints (list, create)
app/api/v1/user/api-keys/[keyId]/ # Revoke endpoint
```
