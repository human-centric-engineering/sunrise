# API Client Examples

Patterns for consuming the Sunrise API from client components, server components, and external services.

## Client Components

Use `apiClient` for all API calls from client components. It handles JSON parsing, error handling, and type safety.

### Basic Usage

```typescript
// components/example.tsx
'use client';

import { useState } from 'react';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';
import type { PublicUser } from '@/types';

export function UserProfile() {
  const [user, setUser] = useState<PublicUser | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function fetchUser() {
    setLoading(true);
    setError(null);

    try {
      const data = await apiClient.get<PublicUser>(API.USERS.ME);
      setUser(data);
    } catch (err) {
      if (err instanceof APIClientError) {
        setError(err.message);
      }
    } finally {
      setLoading(false);
    }
  }

  // ...
}
```

### GET with Query Parameters

```typescript
const users = await apiClient.get<PublicUser[]>(API.USERS.LIST, {
  params: { page: 1, limit: 20, q: 'search term' },
});
```

### POST/PATCH/PUT Requests

```typescript
// Update profile — a delta, so PATCH
const updated = await apiClient.patch<PublicUser>(API.USERS.ME, {
  body: { name: 'New Name', bio: 'Updated bio' },
});

// Create invitation
await apiClient.post(API.USERS.INVITE, {
  body: { email: 'user@example.com', role: 'USER' },
});

// Replace a sub-resource collection — the body is the complete new set, so PUT
await apiClient.put('/api/v1/tasks/123/tags', {
  body: { tags: ['urgent', 'design'] },
});
```

Use `put` when the endpoint's contract is "this is the whole thing now" — tags,
members, assignees — and `patch` when the body is a partial update. Both take
the same options and share the same error handling.

### DELETE Requests

```typescript
await apiClient.delete(API.USERS.byId(userId));
```

### Error Handling

```typescript
try {
  await apiClient.patch(API.USERS.ME, { body: formData });
} catch (err) {
  if (err instanceof APIClientError) {
    // err.message - Human-readable error message
    // err.code - Error code (e.g., 'VALIDATION_ERROR', 'UNAUTHORIZED')
    // err.status - HTTP status code
    // err.details - Additional error details (e.g., field validation errors)

    if (err.code === 'VALIDATION_ERROR' && err.details) {
      // Handle field-specific errors
      setFieldErrors(err.details);
    } else if (err.status === 401) {
      // Redirect to login
      router.push('/login');
    } else {
      setError(err.message);
    }
  }
}
```

### Real Example: Profile Form

From `components/forms/profile-form.tsx`:

```typescript
'use client';

import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { apiClient, APIClientError } from '@/lib/api/client';
import { API } from '@/lib/api/endpoints';

export function ProfileForm({ user }) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { register, handleSubmit } = useForm({
    defaultValues: { name: user.name, bio: user.bio }
  });

  async function onSubmit(data) {
    setIsLoading(true);
    setError(null);

    try {
      await apiClient.patch(API.USERS.ME, { body: data });
      router.refresh();
    } catch (err) {
      if (err instanceof APIClientError) {
        setError(err.message);
      }
    } finally {
      setIsLoading(false);
    }
  }

  return <form method="post" onSubmit={handleSubmit(onSubmit)}>...</form>;
}
```

## Server Components

To **read** data in a server component, use the loaders in `lib/api/server-load.ts`. They call `serverFetch` (which forwards cookies, and the visitor's IP signed so the API rate-limits the visitor rather than the server: see [rate limiting](../security/rate-limiting.md#key-strategies)), parse the envelope, and log every failure. Never wrap a read in a try/catch that returns `[]` or `null`: a 500 then renders as "No users found", and a detail page's 500 as a 404 (#518).

### Loading a page's data

Pick by what the page needs if the load fails:

| The data is                                                                                                              | Use                                           | On failure                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| What the page exists to show or edit: a list page's rows, a detail page's record, the options a form cannot work without | `requireServerData(path)`                     | Throws to the route's error boundary, which logs it and offers **Try again** (a real re-fetch)                        |
| A detail page's record, by id                                                                                            | `requireServerData(path, { notFound: true })` | A 404, or a 400 whose validation error names only `id`, renders the not-found page; any other failure throws as above |
| One panel among several the page can live without: a dashboard tile, a summary strip                                     | `loadServerData(path)`                        | Returns `{ ok: false }`; render `<LoadFailedNotice what="…">` in that panel's place                                   |

```typescript
// A list page
const { data: agents, meta } = await requireServerData<AiAgentListItem[]>(
  `${API.ADMIN.ORCHESTRATION.AGENTS}?page=1&limit=25`
);

// A detail page
const { data: provider } = await requireServerData<ProviderRow>(
  API.ADMIN.ORCHESTRATION.providerById(id),
  { notFound: true }
);

// A panel on a dashboard
const alerts = await loadServerData<{ alerts: BudgetAlert[] }>(API.ADMIN.ORCHESTRATION.COSTS_ALERTS);
return alerts.ok ? <BudgetAlertsBanner alerts={alerts.data.alerts} /> : <LoadFailedNotice what="budget alerts" />;
```

A panel whose route refuses some viewers by design passes the refusal as expected, so it is returned but not logged: `loadServerData(path, { expected: [403] })` (the costs page's per-org table). A 404 that is a normal answer works the same way: `{ expected: [404] }` (the pattern-detail page).

For the options a form must offer in full (every agent, every workflow), use `requireAllServerData<T>(path)`: it reads every page at the routes' 100-row cap, de-duplicates by `id`, and throws if any page fails or carries no pagination meta. One page silently leaves out row 101 onward, including, on an edit form, the very row the record is set to.

Anything that goes into the path from the URL (a filter, a page size) must be something the route accepts. A required load answered 400 is an error page, and **Try again** repeats the same request: validate the search params on the page, drop what the route would reject, and say on the page that it was dropped, as `app/admin/orchestration/executions/page.tsx` does. List routes cap `limit` at 100.

A panel whose empty state is a signal — no budget banner, an empty quarantine list — must never be rendered from a failed load: the failure would read as the all-clear. A figure shown as "—" when unknown already reads as unknown and can stay.

`app/admin/orchestration/page.tsx` (panels), `app/admin/orchestration/agents/page.tsx` (list) and `app/admin/orchestration/providers/[id]/page.tsx` (detail) are the reference pages. Their tests fake only `serverFetch`, with real `Response`s from `apiSuccess()` / `apiFailure()` in `tests/helpers/api.ts`, so the real parser and loader run.

### Calling `serverFetch` directly

For a write from the server, or anything the loaders do not fit:

```typescript
const res = await serverFetch('/api/v1/users?limit=20&sortBy=createdAt');
const body = await parseApiResponse<User[]>(res);
```

### POST from Server

```typescript
const res = await serverFetch('/api/v1/users/invite', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'user@example.com', role: 'USER' }),
});
```

**On an org subdomain** (`ORG_SUBDOMAINS_PARENT`, §140), `serverFetch` sends the self-call for that host, so the API acts for the host's org rather than the session's: to the org host's own public address, or, through an internal address (loopback in development, `INTERNAL_API_URL`), with the org host's `Host`. That internal call goes through `node:http(s)` and returns a 3xx without following it. See `.context/tenancy/domains.md`, "Sign in once".

### Server Fetch Helpers

The `serverFetch` module provides helpers for internal API calls:

```typescript
import { serverFetch, parseApiResponse, getCookieHeader, getBaseUrl } from '@/lib/api/server-fetch';
```

**`getCookieHeader()`** - Serializes all cookies from the current request for forwarding:

```typescript
const cookieHeader = await getCookieHeader();
// Returns: "session_token=abc; other=xyz"
```

**`getBaseUrl()`** - Gets the base URL for the app's own API. This is the
**internal** address, which is not always the public one:

```typescript
const baseUrl = getBaseUrl();
// dev behind a proxy: "http://127.0.0.1:3010"
// production:         "https://app.example.com"
```

Resolution order:

1. `INTERNAL_API_URL` if set — explicit, wins everywhere
2. `http://127.0.0.1:$PORT` in development when the port is known (`npm run dev`
   sets it — see [`environment/services-env.md`](../environment/services-env.md#port))
3. `BETTER_AUTH_URL` — correct whenever the public URL is reachable from the
   server, which is the usual production case

**Why it is not simply the public URL.** Serving the app on a hostname whose TLS
the server itself cannot verify — a local reverse proxy using Herd, Valet or
mkcert — makes every self-call fail with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` while
the browser works perfectly. Pages then render with empty data and no visible
error. Routing self-calls over loopback avoids that, and skips a pointless round
trip out to the proxy and back. Set `INTERNAL_API_URL` for the same problem in
any other environment (a private network where the public hostname resolves
elsewhere).

**`getPublicUrl()`** - Gets the app's **public** base URL — the address other
people and systems reach it on:

```typescript
const url = `${getPublicUrl()}/api/v1/inbound/slack/${slug}`;
```

Use this for anything that leaves the server and must resolve elsewhere: a
webhook endpoint an operator pastes into Slack, a link in an email, a URL
rendered for a user to copy. `getBaseUrl()` is the wrong function for those — in
development it is loopback, so the result would be unreachable from anywhere but
the developer's own machine.

### Response Parsing

Use `parseApiResponse()` to validate API responses follow the expected discriminated union format:

```typescript
import { serverFetch, parseApiResponse } from '@/lib/api/server-fetch';

const res = await serverFetch('/api/v1/users/me');
const { data: user } = await parseApiResponse<User>(res);
```

**What it validates:**

- Response body is an object with boolean `success` field
- When `success: true`, `data` field is present
- When `success: false`, `error` object is present

**Error behavior:**

- Throws `Error` if body is not an object
- Throws `Error` if `success` field is missing or not boolean
- Throws `Error` if `success: true` but `data` is missing
- Throws `Error` if `success: false` but `error` is missing

**When to use:** Always pair with `serverFetch` in server components instead of unsafe `as` casts on JSON responses.

## API Route Implementation

Use auth guards (`withAuth`, `withAdminAuth`) for authenticated routes. They handle session retrieval, authorization, and error handling automatically.

### Basic Authenticated Route

```typescript
import { withAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';

export const GET = withAuth(
  async (_request, session) => {
    // session is guaranteed valid - no need for null checks or try/catch
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: { id: true, name: true, email: true, role: true },
    });

    return successResponse(user);
  },
  { ownership: { decidedBy: 'self', because: 'Keyed on session.user.id.' } }
);
```

### Admin-Only Route

```typescript
import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';

export const GET = withAdminAuth(async (_request, session) => {
  // session.user.role is guaranteed to be 'ADMIN'
  // Returns 401 if not authenticated, 403 if not admin
  const stats = await getSystemStats();
  return successResponse(stats);
});
```

### Route with Dynamic Params

```typescript
import { withAuth } from '@/lib/auth/guards';
import { prisma } from '@/lib/db/client';
import { successResponse } from '@/lib/api/responses';
import { NotFoundError } from '@/lib/api/errors';

export const GET = withAuth<{ id: string }>(async (_request, session, { params }) => {
  const { id } = await params;

  const resource = await prisma.resource.findUnique({
    where: { id, userId: session.user.id },
  });

  if (!resource) throw new NotFoundError('Resource not found');

  return successResponse(resource);
});
```

### With Validation

```typescript
import { withAuth } from '@/lib/auth/guards';
import {
  validateRequestBody,
  validateQueryParams,
  parsePaginationParams,
} from '@/lib/api/validation';
import { updateUserSchema } from '@/lib/validations/user';

export const PATCH = withAuth(
  async (request, session) => {
    // Validate request body with Zod schema
    const body = await validateRequestBody(request, updateUserSchema);

    const user = await prisma.user.update({
      where: { id: session.user.id },
      data: body,
    });

    return successResponse(user);
  },
  { ownership: { decidedBy: 'self', because: 'Keyed on session.user.id.' } }
);
```

**Note:** Prefer `parsePaginationParams()` over manual `parseInt` for pagination. It handles defaults, bounds checking, and skip calculation.

### Public Endpoints

Public endpoints don't use guards - use manual try/catch with rate limiting.

```typescript
import { NextRequest } from 'next/server';
import { successResponse } from '@/lib/api/responses';
import { handleAPIError } from '@/lib/api/errors';
import { validateRequestBody } from '@/lib/api/validation';
import { contactSchema } from '@/lib/validations/contact';
import {
  contactLimiter,
  createRateLimitResponse,
  getRateLimitHeaders,
} from '@/lib/security/rate-limit';
import { getClientIP } from '@/lib/security/ip';

export async function POST(request: NextRequest) {
  try {
    // 1. Check rate limit first
    const clientIP = getClientIP(request);
    const rateLimitResult = contactLimiter.check(clientIP);

    if (!rateLimitResult.success) {
      return createRateLimitResponse(rateLimitResult);
    }

    // 2. Validate request body
    const body = await validateRequestBody(request, contactSchema);

    // 3. Business logic
    await processContactForm(body);

    // 4. Return success with rate limit headers
    return successResponse({ message: 'Message sent successfully' }, undefined, {
      headers: getRateLimitHeaders(rateLimitResult),
    });
  } catch (error) {
    return handleAPIError(error);
  }
}
```

### Pagination

```typescript
import { withAuth } from '@/lib/auth/guards';
import { paginatedResponse } from '@/lib/api/responses';
import { parsePaginationParams } from '@/lib/api/validation';

export const GET = withAuth(
  async (request, session) => {
    const { searchParams } = request.nextUrl;
    const { page, limit, skip } = parsePaginationParams(searchParams);

    // The policy's answer for this caller: `{}` for someone who may see every
    // subject, `{ userId }` for someone who may not. Reading it is what
    // `decidedBy: 'policy'` promises, and the guard checks that you did.
    const filter = session.subjectFilter;
    const where = filter.userId ? { id: filter.userId } : {};

    const [users, total] = await Promise.all([
      // Same `where` on both. A count taken without it tells the caller how many
      // rows exist that they cannot see.
      prisma.user.findMany({ where, skip, take: limit }),
      prisma.user.count({ where }),
    ]);

    return paginatedResponse(users, { page, limit, total });
  },
  { ownership: { decidedBy: 'policy' } }
);
```

### Error Classes

```typescript
import {
  UnauthorizedError, // 401 - Not authenticated
  ForbiddenError, // 403 - Not authorized
  NotFoundError, // 404 - Resource not found
  ValidationError, // 400 - Invalid input
  ConflictError, // 409 - Resource conflict
} from '@/lib/api/errors';

// Usage
if (!session) throw new UnauthorizedError();
if (!isPlatformAdmin(session.user)) throw new ForbiddenError('Admin access required');
if (!user) throw new NotFoundError('User not found');
```

### Response Helpers

**`successResponse(data, meta?, options?)`** - Standard success response:

```typescript
// Simple success
return successResponse({ id: '123', name: 'John' });

// With pagination metadata
return successResponse(users, { page: 1, limit: 20, total: 150, totalPages: 8 });

// With custom status and headers (e.g., rate limit headers)
return successResponse({ message: 'Created' }, undefined, {
  status: 201,
  headers: {
    'X-RateLimit-Remaining': '99',
    Location: '/api/v1/users/123',
  },
});
```

### Query Parameter Validation

Use `validateQueryParams()` for type-safe query parameter validation:

```typescript
import { withAuth } from '@/lib/auth/guards';
import { validateQueryParams } from '@/lib/api/validation';
import { z } from 'zod';

const listUsersQuerySchema = z.object({
  role: z.enum(['USER', 'ADMIN']).optional(),
  search: z.string().optional(),
  sortBy: z.enum(['name', 'createdAt']).default('createdAt'),
});

export const GET = withAuth(
  async (request, session) => {
    const { searchParams } = request.nextUrl;
    const { role, search, sortBy } = validateQueryParams(searchParams, listUsersQuerySchema);

    const filter = session.subjectFilter;

    const users = await prisma.user.findMany({
      // AND, not spread. `{ ...ownerClause, ...queryFilters }` is last-wins, so
      // a key built from a query parameter can silently delete the boundary.
      where: {
        AND: [
          filter.userId ? { id: filter.userId } : {},
          {
            ...(role && { role }),
            ...(search && { name: { contains: search, mode: 'insensitive' } }),
          },
        ],
      },
      orderBy: { [sortBy]: 'desc' },
    });

    return successResponse(users);
  },
  { ownership: { decidedBy: 'policy' } }
);
```

## API Endpoint Constants

Use `API` constants instead of hardcoding paths:

```typescript
import { API } from '@/lib/api/endpoints';

// Available endpoints
API.AUTH.BASE; // /api/auth
API.AUTH.SIGN_OUT; // /api/auth/sign-out

API.USERS.ME; // /api/v1/users/me
API.USERS.ME_PREFERENCES; // /api/v1/users/me/preferences
API.USERS.ME_AVATAR; // /api/v1/users/me/avatar
API.USERS.LIST; // /api/v1/users
API.USERS.INVITE; // /api/v1/users/invite
API.USERS.byId(id); // /api/v1/users/{id}

API.ADMIN.STATS; // /api/v1/admin/stats
API.ADMIN.LOGS; // /api/v1/admin/logs
API.ADMIN.INVITATIONS; // /api/v1/admin/invitations
API.ADMIN.FEATURE_FLAGS; // /api/v1/admin/feature-flags

API.PUBLIC.HEALTH; // /api/health
API.PUBLIC.CONTACT; // /api/v1/contact
```

## External Consumers (cURL)

```bash
# Health check
curl https://your-domain.com/api/health

# Get current user (with session cookie)
curl -X GET https://your-domain.com/api/v1/users/me \
  -H "Content-Type: application/json" \
  --cookie "better-auth.session_token=YOUR_TOKEN"

# Update profile
curl -X PATCH https://your-domain.com/api/v1/users/me \
  -H "Content-Type: application/json" \
  --cookie "better-auth.session_token=YOUR_TOKEN" \
  -d '{"name": "New Name"}'

# List users (admin)
curl -X GET "https://your-domain.com/api/v1/users?page=1&limit=20" \
  -H "Content-Type: application/json" \
  --cookie "better-auth.session_token=YOUR_TOKEN"
```

## Related Documentation

- [API Endpoints](./endpoints.md) - Complete endpoint reference
- [API Headers](./headers.md) - CORS, security headers
- [Auth Integration](../auth/integration.md) - Authentication patterns
