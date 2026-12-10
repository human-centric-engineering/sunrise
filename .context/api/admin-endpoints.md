# Admin API Endpoints

Admin-only endpoints for system management, monitoring, and configuration.

All admin endpoints require authentication with the ADMIN role. Unauthorized or non-admin users receive appropriate error responses.

## Get System Statistics

✅ **Implemented in:** `app/api/v1/admin/stats/route.ts`

**Purpose**: Get system statistics for the admin dashboard including user counts and system health

```
GET /api/v1/admin/stats
```

**Authentication**: Required (ADMIN role)

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "users": {
      "total": 150,
      "verified": 142,
      "recentSignups": 5,
      "byRole": {
        "USER": 145,
        "ADMIN": 5
      }
    },
    "system": {
      "nodeVersion": "v24.9.0",
      "appVersion": "1.0.0",
      "environment": "production",
      "uptime": 86400,
      "databaseStatus": "connected"
    }
  }
}
```

**Response Fields**:

- `users.total`: Total number of users in the system
- `users.verified`: Users with verified email addresses
- `users.recentSignups`: Users created in the last 24 hours
- `users.byRole`: Breakdown of users by role (USER, ADMIN)
- `system.nodeVersion`: Node.js version running the server
- `system.appVersion`: Application version from package.json
- `system.environment`: Current environment (development/production)
- `system.uptime`: Server uptime in seconds
- `system.databaseStatus`: Database connection status (`connected`, `disconnected`, `error`)

**Error Responses**:

- **401 Unauthorized**: No valid session
- **403 Forbidden**: User does not have ADMIN role

## Get Config Health

✅ **Implemented in:** `app/api/v1/admin/config-health/route.ts`

**Purpose**: Say which optional settings that quietly switch a feature off are missing. Presence only: no value is ever returned. See [`.context/admin/config-health.md`](../admin/config-health.md).

```
GET /api/v1/admin/config-health
```

**Authentication**: Required (platform admin; no org tier)

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "environment": "production",
    "platform": "vercel",
    "checks": [
      {
        "key": "email",
        "label": "Transactional email",
        "severity": "warning",
        "description": "Email is not configured, so invitations, email verification, and report-ready notifications will not be sent.",
        "remediation": "Set RESEND_API_KEY and EMAIL_FROM.",
        "docsPath": ".context/email/overview.md",
        "present": false,
        "applicable": true
      }
    ],
    "summary": { "critical": 0, "warning": 1, "info": 0, "ok": 2 }
  }
}
```

## Get Application Logs

✅ **Implemented in:** `app/api/v1/admin/logs/route.ts`

**Purpose**: Get application logs with filtering and pagination for debugging and monitoring

```
GET /api/v1/admin/logs?level=error&search=database&page=1&limit=50
```

**Authentication**: Required (ADMIN role)

**Query Parameters** (all optional):

| Parameter | Type   | Default | Description                                           |
| --------- | ------ | ------- | ----------------------------------------------------- |
| `level`   | string | -       | Filter by log level: `debug`, `info`, `warn`, `error` |
| `search`  | string | -       | Search in message content (max 200 chars)             |
| `page`    | number | 1       | Page number (1-indexed)                               |
| `limit`   | number | 50      | Items per page (max: 100)                             |

**Validation**: Uses `logsQuerySchema` from `lib/validations/admin.ts`

**Response** (200 OK):

```json
{
  "success": true,
  "data": [
    {
      "id": "log_abc123",
      "timestamp": "2026-01-15T10:30:00.000Z",
      "level": "error",
      "message": "Database connection timeout",
      "context": {
        "requestId": "req_xyz789",
        "userId": "clxxxx"
      },
      "error": {
        "name": "TimeoutError",
        "message": "Connection timed out after 5000ms",
        "code": "ETIMEDOUT"
      }
    }
  ],
  "meta": {
    "page": 1,
    "limit": 50,
    "total": 1250,
    "totalPages": 25
  }
}
```

**Log Entry Fields**:

- `id`: Unique identifier for the log entry
- `timestamp`: ISO timestamp when the log was created
- `level`: Log level (`debug`, `info`, `warn`, `error`)
- `message`: Log message text
- `context`: Additional context (requestId, userId, etc.)
- `meta`: Additional metadata
- `error`: Error details if level is `error` (name, message, stack, code)

**Error Responses**:

- **401 Unauthorized**: No valid session
- **403 Forbidden**: User does not have ADMIN role
- **400 Validation Error**: Invalid query parameters

## Feature Flags

### List Feature Flags

✅ **Implemented in:** `app/api/v1/admin/feature-flags/route.ts` (GET handler)

**Purpose**: List all feature flags in the system

```
GET /api/v1/admin/feature-flags
```

**Authentication**: Required (ADMIN role)

**Response** (200 OK):

```json
{
  "success": true,
  "data": [
    {
      "id": "clxxxx",
      "name": "ENABLE_BETA_FEATURES",
      "description": "Enable beta features for all users",
      "enabled": true,
      "metadata": {
        "rolloutPercentage": 50
      },
      "createdBy": "clyyyy",
      "createdAt": "2026-01-01T08:00:00.000Z",
      "updatedAt": "2026-01-10T12:00:00.000Z"
    }
  ]
}
```

### Create Feature Flag

✅ **Implemented in:** `app/api/v1/admin/feature-flags/route.ts` (POST handler)

**Purpose**: Create a new feature flag

```
POST /api/v1/admin/feature-flags
```

**Authentication**: Required (ADMIN role)

**Request Body**:

```json
{
  "name": "NEW_DASHBOARD",
  "description": "Enable the new dashboard design",
  "enabled": false,
  "metadata": {
    "releaseDate": "2026-02-01"
  }
}
```

**Validation**: Uses `createFeatureFlagSchema` from `lib/validations/admin.ts`

- `name`: Required, must be SCREAMING_SNAKE_CASE (e.g., `ENABLE_FEATURE`, `NEW_DASHBOARD`)
- `description`: Optional, max 500 characters
- `enabled`: Optional, defaults to `false`
- `metadata`: Optional, JSON object for additional configuration

**Response** (201 Created):

```json
{
  "success": true,
  "data": {
    "id": "clxxxx",
    "name": "NEW_DASHBOARD",
    "description": "Enable the new dashboard design",
    "enabled": false,
    "metadata": {
      "releaseDate": "2026-02-01"
    },
    "createdBy": "clyyyy",
    "createdAt": "2026-01-15T14:30:00.000Z",
    "updatedAt": "2026-01-15T14:30:00.000Z"
  }
}
```

**Error Responses**:

- **400 Validation Error**: Name must be SCREAMING_SNAKE_CASE
- **409 Conflict**: Feature flag with same name already exists

### Get Feature Flag by ID

✅ **Implemented in:** `app/api/v1/admin/feature-flags/[id]/route.ts` (GET handler)

```
GET /api/v1/admin/feature-flags/:id
```

**Authentication**: Required (ADMIN role)

**Error Responses**:

- **404 Not Found**: Feature flag not found

### Update Feature Flag

✅ **Implemented in:** `app/api/v1/admin/feature-flags/[id]/route.ts` (PATCH handler)

```
PATCH /api/v1/admin/feature-flags/:id
```

**Authentication**: Required (ADMIN role)

**Request Body** (all fields optional):

```json
{
  "description": "Updated description",
  "enabled": true,
  "metadata": {
    "rolloutPercentage": 100
  }
}
```

**Note**: The `name` field cannot be updated after creation.

### Delete Feature Flag

✅ **Implemented in:** `app/api/v1/admin/feature-flags/[id]/route.ts` (DELETE handler)

```
DELETE /api/v1/admin/feature-flags/:id
```

**Authentication**: Required (ADMIN role)

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "id": "clxxxx",
    "deleted": true
  }
}
```

## Invitations Management

### List Pending Invitations

✅ **Implemented in:** `app/api/v1/admin/invitations/route.ts`

**Purpose**: List all pending user invitations with pagination, search, and sorting

```
GET /api/v1/admin/invitations?page=1&limit=20&search=john&sortBy=invitedAt&sortOrder=desc
```

**Authentication**: Required (ADMIN role)

**Query Parameters** (all optional):

| Parameter   | Type   | Default     | Description                                           |
| ----------- | ------ | ----------- | ----------------------------------------------------- |
| `page`      | number | 1           | Page number (1-indexed)                               |
| `limit`     | number | 20          | Items per page (max: 100)                             |
| `search`    | string | -           | Search in name or email (max 200 chars)               |
| `sortBy`    | string | `invitedAt` | Sort field: `name`, `email`, `invitedAt`, `expiresAt` |
| `sortOrder` | string | `desc`      | Sort order: `asc`, `desc`                             |

**Validation**: Uses `listInvitationsQuerySchema` from `lib/validations/admin.ts`

**Response** (200 OK):

```json
{
  "success": true,
  "data": [
    {
      "email": "jane@example.com",
      "orgId": "cmorg000000000000000acme1",
      "orgRole": null,
      "name": "Jane Doe",
      "role": "USER",
      "invitedAt": "2026-01-10T14:30:00.000Z",
      "expiresAt": "2026-01-17T14:30:00.000Z"
    }
  ],
  "meta": {
    "page": 1,
    "limit": 20,
    "total": 5,
    "totalPages": 1
  }
}
```

**Invitation Fields**:

- `email`: Invitee's email address
- `orgId`: The org it joins, `null` for the install org. An address can hold
  one pending invitation per org (#1199), so a row is `(email, orgId)`
- `orgRole`: The org role it grants, when it names one
- `name`: Invitee's name
- `role`: Role assigned to the invitation (`USER`, `ADMIN`)
- `invitedAt`: When the invitation was created
- `expiresAt`: When the invitation expires (7 days from creation)

### Cancel Invitation

✅ **Implemented in:** `app/api/v1/admin/invitations/[email]/route.ts`

**Purpose**: Cancel a pending user invitation by email address

```
DELETE /api/v1/admin/invitations/:email
```

**Authentication**: Required (ADMIN role)

**URL Parameter**: `email` - URL-encoded email address of the invitation to cancel

**Query Parameter** (optional): `orgId` - an org id, or `install` for the
install org. Cancels only that org's invitation for the address (#1199); the
admin table sends it, so revoking one row leaves the address's other orgs'
invitations. Without it, every invitation for the address is cancelled.

**Example**:

```
DELETE /api/v1/admin/invitations/jane%40example.com
```

**Response** (200 OK):

```json
{
  "success": true,
  "data": {
    "message": "Invitation for jane@example.com has been deleted"
  }
}
```

**Error Responses**:

- **400 Bad Request** (`VALIDATION_ERROR`): the segment has a malformed percent-escape or is not an email address (#954)
- **404 Not Found**: Invitation not found or already expired

**Note**: The email parameter must be URL-encoded when it contains special characters like `@`. It is trimmed and lowercased before the lookup, as every invitation's address is stored, so `Jane@Example.com` deletes the invitation for `jane@example.com`.

## Price Book (AI charging)

```
GET    /api/v1/admin/billing/price-book
POST   /api/v1/admin/billing/price-book
GET    /api/v1/admin/billing/price-book/[id]
PATCH  /api/v1/admin/billing/price-book/[id]
DELETE /api/v1/admin/billing/price-book/[id]
POST   /api/v1/admin/billing/price-book/[id]/publish
```

The price list AI use is charged by (§144 t-1215,
[Prepaid balances](../billing/prepaid-balances.md#the-price-book)). Platform
admins only; every route answers `409 CONFLICT` with `details.reason:
ai_charging_off` until the app calls `setAiCharging()`.

- **List** returns `{ versions, mayChange, charging }`: every version, the
  draft first, then newest first, without content. Beside each version (§144
  t-1223): `pinnedOrgs`, how many orgs a pin in force now holds on it (each
  org's latest `version_pin` term at or before now; a future-dated pin is
  not counted until it applies; 0 on the draft); `publishedByName`, null
  once that account is removed; and, on the draft, `startedByName`, read
  from the `billing.price_book.draft_create` audit row. `charging` is how
  the app charges (`way`, the unit's names, `currencies`, `rule`,
  `ownKeyFee`, and the plans it sells), so a page shows only the sections
  that apply. A fixed number of queries, whatever the number of versions.
- **Create** (`POST`, no body) starts the one draft as a copy of the latest
  version's content (an empty price list when none exists): `201`. A second
  draft is `409`, `details.reason: draft_exists`.
- **Read** returns one version with its `content`, every amount a decimal
  string (`"100000000"`): a JSON number loses precision past 2^53. On the
  draft it also answers (§144 t-1223) `publishProblems`, what publishing
  would refuse today, each naming its field (the shape, then the checks
  publishing runs; the date is not known yet, so not checked), and
  `modelsWithoutRate`: the models in use that the draft has no token rate
  for, or `null` unless the app prices by published token rates. A model is
  in use when an active agent in a charged org is set to it (not a
  dynamic agent, not one on a local provider), or a charged org's call on
  the platform's key used it in the last 30 days. Both are `null` on a
  published version.
- **Update** (`PATCH { content?, note? }`) replaces the draft's content
  (checked for shape only, by `lib/validations/price-book.ts`) or note.
- **Delete** removes the draft.
- **Publish** (`POST { note, effectiveFrom? }`) checks the draft against the
  app's registration (way, currencies, rule, plans, other versions' pack
  lookup keys), gives it the next number and dates it: now when left out,
  never before now, and after every published version's. `400
VALIDATION_ERROR` names each field that does not fit.

A published version cannot be updated or deleted: `409 CONFLICT`,
`details.reason: not_a_draft`, and the database trigger refuses it whoever
asks. Writes come only from the install org or an unbound admin API key at
`multi` (`403`, `details.reason: shared_settings_install_org_only`), and each
is audited: `billing.price_book.draft_create`, `…draft_update` (which fields
changed), `…draft_delete`, `…publish` (number, date, note).

The staff page over these routes is `/admin/billing/price-book`, "Price
list" (§144 t-1223): it works out what differs between two versions from
their content (`lib/billing/price-book-diff.ts`), so no route serves a diff.

An org's own terms (its pin, tier and overrides) are
[`/api/v1/admin/orgs/[id]/pricing-terms`](./org-endpoints.md#an-orgs-pricing-terms-for-ai-use).

## Billing exports (AI charging)

```
GET    /api/v1/admin/billing/ledger/export?from=&to=[&orgId=]
GET    /api/v1/admin/billing/ai-charges/export?from=&to=[&orgId=]
```

**The ledger** (§144 t-1222): every prepaid ledger entry whose
`occurredAt` is in `[from, to)`, for every org (an erased org's included,
its id and name blank) or the one `orgId` names, as a streamed CSV, one row
per entry with the lot it drew from or made. `from` and `to` are a date
(midnight UTC) or a date and time with its zone; a time with no zone is
`400`. The columns and how an accountant reads amount owed, value used and
value lapsed from them are in
[Reading the ledger export](../billing/prepaid-balances.md#reading-the-ledger-export).

Platform admins only; `409 CONFLICT`, `details.reason: ai_charging_off`
until the app calls `setAiCharging()`. Each download is audited
(`billing.ledger.export`: who, the range, all orgs or which) and has its own
export sub-cap (`export:ledger:user:<id>`). A failure part-way breaks the
download off rather than ending it short.

**The AI charges** (§144 t-1221), under postpaid only: every
`ai_charge_minor` usage report whose period starts in `[from, to)`, for every
org or one, as a `report` row (what was counted, the excess reported, its
status, the entries' sum in micros) followed by an `entry` row for each
charge the count took, with how it was priced; `counted_late` marks one
written after its own period was counted, billed in the period it was
written in. Same guard, query and streaming as the ledger; audited as
`billing.ai_charges.export`; `409` with `details.reason: ai_charging_off`,
or `not_postpaid` under a prepaid way.

## Common Error Responses

All admin endpoints return these errors for authentication/authorization failures:

**401 Unauthorized** (No valid session):

```json
{
  "success": false,
  "error": {
    "message": "Authentication required",
    "code": "UNAUTHORIZED"
  }
}
```

**403 Forbidden** (Not admin):

```json
{
  "success": false,
  "error": {
    "message": "Admin access required",
    "code": "FORBIDDEN"
  }
}
```

## Agent Orchestration Admin API

The agent orchestration layer adds its own admin CRUD surface under `/api/v1/admin/orchestration/*` for managing `AiAgent`, `AiCapability`, and their pivot rows. It follows the same patterns documented above (`withAdminAuth`, `adminLimiter`, standard response envelope) but is documented separately because of the domain-specific concerns (systemInstructions audit trail, export/import bundles).

See **[`../orchestration/admin-api.md`](../orchestration/admin-api.md)** for full endpoint reference, request/response examples, and anti-patterns.

## Related Documentation

- [API Overview](./endpoints.md) - API design principles and common patterns
- [User Endpoints](./user-endpoints.md) - User management API
- [Auth Integration](../auth/integration.md) - Admin auth guards (`withAdminAuth`)
- [Orchestration Admin API](../orchestration/admin-api.md) - Agent & capability CRUD
