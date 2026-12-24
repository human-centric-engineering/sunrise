# API Endpoints Overview

## Endpoint Documentation

| Category        | File                                           | Description                                         |
| --------------- | ---------------------------------------------- | --------------------------------------------------- |
| User Management | [user-endpoints.md](./user-endpoints.md)       | Profile, preferences, avatar, admin user operations |
| Authentication  | [auth-endpoints.md](./auth-endpoints.md)       | Sign-in, sign-up, OAuth, invitations                |
| Organisations   | [org-endpoints.md](./org-endpoints.md)         | Memberships, the switch, org lifecycle (§106)       |
| Admin           | [admin-endpoints.md](./admin-endpoints.md)     | Stats, logs, feature flags, invitation management   |
| Utilities       | [utility-endpoints.md](./utility-endpoints.md) | Health check, CSP reports, contact form             |

## API Design Principles

Sunrise implements RESTful APIs through Next.js route handlers with the following principles:

- **Versioning**: All public APIs use `/api/v1/` prefix
- **Resource-Based**: URLs represent resources (nouns), not actions
- **HTTP Methods**: Standard methods (GET, POST, PUT, PATCH, DELETE)
- **Standard Responses**: Consistent `{ success, data, error }` format
- **Authentication**: Session-based using better-auth
- **Validation**: Zod schemas for all inputs

## Response Format

### Success Response

```typescript
{
  "success": true,
  "data": { /* response payload */ },
  "meta": { /* optional metadata (pagination, etc.) */ }
}
```

### Error Response

```typescript
{
  "success": false,
  "error": {
    "message": "Human-readable error message",
    "code": "ERROR_CODE",
    "details": { /* optional additional context */ },
    "reference": "K7QM-3XTP" // on a 5xx only
  }
}
```

`reference` is on every server failure and on nothing else. The same value is on
the failure's log line. See [Error References](../errors/error-references.md).

## Common Patterns

### Pagination

```typescript
// Standard pagination pattern
const page = parseInt(searchParams.get('page') || '1');
const limit = Math.min(parseInt(searchParams.get('limit') || '20'), 100);
const skip = (page - 1) * limit;

const [items, total] = await Promise.all([
  prisma.model.findMany({ skip, take: limit }),
  prisma.model.count(),
]);

return Response.json({
  success: true,
  data: items,
  meta: {
    page,
    limit,
    total,
    totalPages: Math.ceil(total / limit),
  },
});
```

### Search/Filtering

```typescript
// Case-insensitive search across multiple fields
const search = searchParams.get('search') || '';

const where = search
  ? {
      OR: [
        { name: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
      ],
    }
  : {};

const results = await prisma.user.findMany({ where });
```

### Sorting

```typescript
// Dynamic sorting
const sortBy = searchParams.get('sortBy') || 'createdAt';
const sortOrder = searchParams.get('sortOrder') || 'desc';

const validSortFields = ['name', 'email', 'createdAt'];
const orderBy = validSortFields.includes(sortBy) ? { [sortBy]: sortOrder } : { createdAt: 'desc' };

const results = await prisma.user.findMany({ orderBy });
```

### Reusable Validation Schemas

Common validation schemas are available in `lib/validations/common.ts`:

| Schema                  | Purpose                                       |
| ----------------------- | --------------------------------------------- |
| `paginationQuerySchema` | Validates `page` and `limit` query parameters |
| `sortingQuerySchema`    | Validates `sortBy` and `sortOrder` parameters |
| `searchQuerySchema`     | Validates search/filter `q` parameter         |
| `listQuerySchema`       | Combined pagination + sorting + search        |
| `cuidSchema`            | Validates CUID format (default Prisma ID)     |
| `uuidSchema`            | Validates UUID format                         |
| `paginationMetaSchema`  | Validates pagination response `meta` object   |

```typescript
import { paginationQuerySchema, cuidSchema } from '@/lib/validations/common';

// Validate query params
const { page, limit } = paginationQuerySchema.parse(searchParams);

// Validate ID parameter
const userId = cuidSchema.parse(params.id);
```

### Non-Blocking Async Side Effects

For operations like email notifications that must not fail the request but **must complete** before the function returns (e.g. on Vercel serverless), use `await` inside a dedicated `try-catch` — not fire-and-forget.

**Don't:**

```typescript
// Fire-and-forget — killed mid-flight on Vercel before Resend receives the request
sendEmail({ to, subject, react }).catch((error) => {
  log.error('Failed to send email', error);
});
```

**Do:**

```typescript
// Awaited but non-fatal — function stays alive until the network call completes
try {
  const result = await sendEmail({ to, subject, react });
  if (result.success) {
    log.info('Email sent', { id: result.id });
  } else {
    log.warn('Email failed', { error: result.error });
  }
} catch (error) {
  log.error('Email error', error);
}
// Handler continues to return 200 — email failure is never surfaced to the caller
```

The outer route `try-catch` is reserved for fatal errors that return 4xx/5xx. The inner `try-catch` isolates the side effect so its failure is swallowed after logging. See `app/api/v1/contact/route.ts` for the canonical example.

## Error Codes

| Code                     | HTTP Status | Meaning                                                                               |
| ------------------------ | ----------- | ------------------------------------------------------------------------------------- |
| `UNAUTHORIZED`           | 401         | No valid session                                                                      |
| `FORBIDDEN`              | 403         | Authenticated but lacks permissions                                                   |
| `NOT_FOUND`              | 404         | Resource doesn't exist                                                                |
| `VALIDATION_ERROR`       | 400         | Input validation failed                                                               |
| `EMAIL_TAKEN`            | 400         | Email already registered                                                              |
| `INVITATION_EXPIRED`     | 400         | Invitation token has expired                                                          |
| `CONFLICT`               | 409         | Resource already exists                                                               |
| `STALE_RECORD`           | 412         | The record changed since it was loaded; nothing written (`lib/api/record-version.ts`) |
| `PRECONDITION_REQUIRED`  | 428         | A versioned save sent no `If-Match`                                                   |
| `FILE_TOO_LARGE`         | 400         | File exceeds max upload size                                                          |
| `INVALID_FILE_TYPE`      | 400         | Unsupported file format                                                               |
| `STORAGE_NOT_CONFIGURED` | 503         | File storage backend not available                                                    |
| `RATE_LIMIT_EXCEEDED`    | 429         | Too many requests                                                                     |
| `INTERNAL_ERROR`         | 500         | Server error                                                                          |

## Decision History & Trade-offs

### Versioned API Path

**Decision**: `/api/v1/` prefix for all public APIs

**Rationale**:

- Allows breaking changes in v2 without affecting v1 clients
- Clear separation from internal APIs (`/api/auth/`, `/api/health/`)
- Industry standard practice

**Trade-offs**: Slightly longer URLs

### Standard Response Format

**Decision**: `{ success, data, error }` over varying formats

**Rationale**:

- Client code can always check `success` field
- TypeScript type safety for responses
- Easy to add metadata without breaking changes

**Trade-offs**: Slightly verbose for simple responses

### Pagination Defaults

**Decision**: Default 20 items, max 100 per page

**Rationale**:

- 20 items: Good balance of data transfer and UX
- Max 100: Prevents excessive database load
- Standard across industry

**Trade-offs**: Some use cases may need larger limits (use cursor pagination instead)

## Performance Considerations

### Database Query Optimization

```typescript
// Good: Select only needed fields
const user = await prisma.user.findUnique({
  where: { id },
  select: { id: true, name: true, email: true },
});

// Bad: Fetch entire user object including password hash
const user = await prisma.user.findUnique({ where: { id } });
```

### Parallel Queries

```typescript
// Good: Parallel execution
const [users, total] = await Promise.all([prisma.user.findMany(), prisma.user.count()]);

// Bad: Sequential execution
const users = await prisma.user.findMany();
const total = await prisma.user.count(); // Waits for first query
```

### Response Caching

API responses are `private, no-cache` by default, and making one publicly
cacheable is not supported (#751). A shared cache could replay the proxy's
per-visitor cookie, and the 304 path reverts the directive. Use the ETag helpers
in `lib/api/etag.ts` so a client can revalidate cheaply. Serve data that is the
same for every caller from a page or a static asset. See
[API Headers → Caching Guidelines](./headers.md#caching-guidelines).

## Related Documentation

- [API Headers](./headers.md) - HTTP headers, CORS, and middleware
- [API Examples](./examples.md) - Client implementation examples
- [Auth Integration](../auth/integration.md) - Authentication patterns
- [Database Models](../database/models.md) - Prisma schema and queries
