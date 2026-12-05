# Mocking Strategies

Mocking patterns for external dependencies in the Sunrise project. This guide covers when to mock, what to mock, and how to mock common dependencies.

## Mock Philosophy

**Mock at boundaries, not internals**:

- Mock external systems (database, APIs, file I/O)
- Mock framework modules (Next.js headers, cookies, navigation)
- Don't mock your own business logic

**When to mock**:

- Unit tests: Mock all external dependencies
- Integration tests: Mock external boundaries (APIs), use real implementations internally
- Component tests: Mock data fetching, use real UI components

**When NOT to mock**:

- Pure functions (validation schemas, utilities)
- Your own business logic
- Framework features you're specifically testing

**Shared Mock Types**: Use factories from `tests/types/mocks.ts`:

```typescript
import { createMockHeaders, createMockSession, delayed } from '@/tests/types/mocks';
```

---

## The network is closed

> **Two implementations, one contract.** What follows describes the happy-dom
> half. Since the suite defaults to `node` (see
> [`environments.md`](./environments.md)), most files get the same refusal from a
> `globalThis.fetch` patch installed in the same block of `tests/setup.ts`. Same
> `NetworkError`, same message, same `data:`/`blob:` and `AbortError` behaviour,
> same `vi.stubGlobal` escape hatch — so a test asserting on the error shape does
> not care which it got. The "why it hooks where it does" note below applies to
> the happy-dom half only: patching `globalThis.fetch` is useless there and is
> the whole guard on node.

`tests/setup.ts` installs a happy-dom fetch interceptor that **refuses every
real HTTP request** with the same error a genuine network failure produces — a
`DOMException` named `NetworkError`, matching `happy-dom/lib/fetch/Fetch.js`.
An **aborted** request is exempt and still rejects with `AbortError`: happy-dom
runs the interceptor before its own signal check, so without that exemption
every `if (err.name === 'AbortError') return` branch would quietly stop working
under test. A component that fetches on mount, in a test that has not stubbed
`fetch`, fails immediately with the URL named:

```
Blocked a real network request to http://localhost:3000/api/v1/... .
Tests must not reach the network: stub it with vi.stubGlobal('fetch', …),
or mock the module that issues it.
```

**Why it exists.** happy-dom's document URL is `http://localhost:3000`, so a
relative path resolves against it and the request actually went out — ~470
`ECONNREFUSED` lines per full run, each a socket opened during a test. Nothing
failed because of them, but one still in flight when Vitest tears the
environment down produces `EnvironmentTeardownError` (#597).

**Why it hooks where it does.** happy-dom ships its own fetch over `node:http`
(`happy-dom/lib/fetch/`) and binds its module references at import time, before
`tests/setup.ts` runs. Patching `globalThis.fetch` intercepts none of it, and
neither does patching `node:http`. Only `settings.fetch.interceptor` sees the
traffic — worth knowing before writing a global fetch stub and wondering why it
never fires.

To let a test make a request, stub it:

```ts
const fetchMock = vi
  .fn()
  .mockResolvedValue(new Response(JSON.stringify({ success: true, data: [] }), { status: 200 }));
vi.stubGlobal('fetch', fetchMock);
```

Note `vi.restoreAllMocks()` in the global `afterEach` does **not** undo
`vi.stubGlobal` — use `vi.unstubAllGlobals()` if a stub must not leak between
tests in the same file.

## Prisma (Database)

**When to use**: Unit tests requiring database operations WITHOUT real database.

**The database is closed too (#924).** `tests/setup.ts` replaces `@/lib/db/client` with a guard (`tests/helpers/db-guard.ts`). Importing it is fine — many modules import the client and never call it. Touching a model delegate (`prisma.user`) or a `$` method throws, and the setup's `afterEach` then fails the test, even if a helper's `catch` swallowed the throw. A per-file `vi.mock('@/lib/db/client', …)` replaces the guard; a test of the client module itself reads past it with `vi.doUnmock('@/lib/db/client')` (see `tests/unit/lib/db/client.test.ts`).

**For integration tests**: Same pattern — mock Prisma. There is no testcontainer setup in this repo today. Integration tests under `tests/integration/` invoke the route handler directly with a `NextRequest` and mock Prisma, auth, rate limit, IP, and logger — they exercise the full request → validation → auth wrapper → handler → response chain without going over HTTP or hitting a real database. Canonical example: `tests/integration/api/v1/admin/orchestration/executions.list.test.ts`. See `.context/testing/overview.md` § Integration Tests for the standard mock set, and § Testcontainers (Future) for the intended-but-not-yet-built real-DB path.

### Basic Setup

```typescript
import { vi } from 'vitest';

vi.mock('@/lib/db/client', () => ({
  prisma: {
    user: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    $transaction: vi.fn((callback) => callback(prisma)),
    $disconnect: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));
```

### Common Patterns

```typescript
import { prisma } from '@/lib/db/client';
import { delayed } from '@/tests/types/mocks';

// Mock successful query
vi.mocked(prisma.user.findUnique).mockResolvedValue({
  id: 'user-123',
  email: 'test@example.com',
  name: 'Test User',
  role: 'USER',
  createdAt: new Date(),
  updatedAt: new Date(),
});

// Mock not found
vi.mocked(prisma.user.findUnique).mockResolvedValue(null);

// Mock with timing (PrismaPromise compatibility)
vi.mocked(prisma.$queryRaw).mockImplementation(() => delayed([{ result: 1 }], 50) as any);

// Verify calls
expect(prisma.user.findUnique).toHaveBeenCalledWith({
  where: { id: 'user-123' },
});
```

### Error Mocking

**Reject with a real `Prisma.PrismaClientKnownRequestError`, not an object literal
that has a `code` on it.** The shared handler branches on the class, not the
field:

```typescript
// lib/api/errors.ts
if (error instanceof Prisma.PrismaClientKnownRequestError) {
  if (error.code === 'P2002') {
    /* 400 EMAIL_TAKEN on user_email_key, else 400 VALIDATION_ERROR */
  }
}
```

A literal fails that `instanceof`, falls through to the catch-all, and the route
answers **500 `INTERNAL_ERROR`** instead of the 400 you were trying to test.
Nothing warns you — `mockRejectedValue` takes anything, and a test asserting only
"it did not succeed" stays green while exercising the wrong branch entirely.

```typescript
import { Prisma } from '@prisma/client';

import { uniqueViolationError } from '@/tests/helpers/prisma-errors';

// Unique constraint violation (P2002), in the shape the driver adapter throws:
// it names the index and has no meta.target.
vi.mocked(prisma.user.create).mockRejectedValue(
  uniqueViolationError({ index: 'user_email_key', modelName: 'User' })
);

// Record not found (P2025)
vi.mocked(prisma.user.delete).mockRejectedValue(
  new Prisma.PrismaClientKnownRequestError('Record to delete does not exist.', {
    code: 'P2025',
    clientVersion: '7.0.0',
  })
);
```

`clientVersion` is required by the constructor and is not asserted on anywhere —
any string does.

**The narrow exception**, which is not worth taking: a handful of call sites
duck-type instead (`(err as { code?: unknown }).code === 'P2002'` in
`app/api/v1/admin/orchestration/triggers/route.ts`, and the idempotency check in
`lib/orchestration/capabilities/built-in/send-message-to-channel.ts`). A literal
does reach those branches. Use the real error anyway — it works against both
styles, and it does not bake in a shape Prisma never actually throws, which is
what makes the test survive the call site being switched to `handleAPIError`.

**See** `tests/types/mocks.ts` for `delayed()` helper and PrismaPromise compatibility.

---

## better-auth (Authentication)

**When to use**: Unit tests for auth utilities, protected routes, session management.

### Server-Side Session

```typescript
import { vi } from 'vitest';
import { createMockSession } from '@/tests/types/mocks';

vi.mock('@/lib/auth/config', () => ({
  auth: {
    api: {
      getSession: vi.fn(),
    },
  },
}));

import { auth } from '@/lib/auth/config';

// Mock authenticated user
vi.mocked(auth.api.getSession).mockResolvedValue(
  createMockSession({ userId: 'user-123', role: 'ADMIN' }) as any
);

// Mock unauthenticated
vi.mocked(auth.api.getSession).mockResolvedValue(null);
```

### Client-Side Auth

```typescript
vi.mock('@/lib/auth/client', () => ({
  authClient: {
    signIn: { email: vi.fn() },
    signUp: { email: vi.fn() },
    signOut: vi.fn(),
  },
}));

import { authClient } from '@/lib/auth/client';

// Mock successful sign-in
vi.mocked(authClient.signIn.email).mockResolvedValue({
  data: {
    user: { id: '1', email: 'test@example.com' },
    session: { id: 'session-1', token: 'token-123' },
  },
  error: null,
});

// Mock sign-in failure
vi.mocked(authClient.signIn.email).mockResolvedValue({
  data: null,
  error: { message: 'Invalid credentials' },
});
```

**See** `tests/types/mocks.ts` for `createMockSession()` factory with complete session structure.

---

## Next.js (Framework)

**When to use**: Tests using Next.js server/client APIs.

### Server Components

```typescript
import { vi } from 'vitest';
import { createMockHeaders } from '@/tests/types/mocks';

// Mock headers()
vi.mock('next/headers', () => ({
  headers: vi.fn(),
  cookies: vi.fn(),
}));

import { headers } from 'next/headers';

// Use shared mock factory
vi.mocked(headers).mockResolvedValue(createMockHeaders({ 'x-request-id': 'test-123' }) as any);

// Mock cookies
vi.mocked(cookies).mockReturnValue({
  get: vi.fn((name) => ({ name, value: 'test-value' })),
  set: vi.fn(),
  delete: vi.fn(),
});
```

### Redirects

```typescript
// redirect() throws a special error
vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT: ${url}`);
  }),
}));

// Test redirect
expect(() => redirect('/dashboard')).toThrow('NEXT_REDIRECT: /dashboard');
```

### Client Components

```typescript
const mockPush = vi.fn();

vi.mock('next/navigation', async () => {
  const { createMockRouter } = await import('@/tests/types/mocks');
  return {
    useRouter: () => createMockRouter({ push: mockPush }),
    usePathname: () => '/current-path',
    useSearchParams: () => new URLSearchParams('?page=1'),
  };
});

// Verify navigation
expect(mockPush).toHaveBeenCalledWith('/dashboard');
```

Where TypeScript checks the shape, the same factory goes straight in:

```typescript
import { createMockRouter } from '@/tests/types/mocks';

const push = vi.fn();
vi.mocked(useRouter).mockReturnValue(createMockRouter({ push }));
```

Pass only the members the test asserts on; the rest are `vi.fn()`.

**Build the router with `createMockRouter()` rather than writing it out.**

`AppRouterInstance` gains required members between Next minors — 16.3.0 added
`bfcacheId` — and every hand-rolled literal is wrong the moment it does. There
are two ways that goes unnoticed, and both have bitten:

- **A `as unknown as ReturnType<typeof useRouter>` cast.** This looks like it
  satisfies the compiler; what it actually does is switch the check off
  permanently. The literal keeps type-checking after the interface grows, and
  the component quietly receives a router missing the new member. A cast is
  not a lighter-weight alternative to the factory — it is strictly worse than
  the uncast literal, which at least fails loudly.
- **A `vi.mock('next/navigation', …)` factory.** Nothing type-checks a mock
  factory, so an incomplete literal there has the same silent outcome. The
  suite-wide default in `tests/setup.ts` therefore builds its router from
  `createMockRouter()`, and `tests/unit/types/mocks.test.ts` asserts it keeps
  doing so — that test is the only guard, since the compiler cannot be.

To use the factory inside a per-file mock, make the factory `async` and import
it there. `vi.mock` is hoisted above the import block, so a top-level import
risks a use-before-initialization error:

```typescript
vi.mock('next/navigation', async () => {
  const { createMockRouter } = await import('@/tests/types/mocks');
  return {
    useRouter: vi.fn(() => createMockRouter({ push: mockPush })),
    usePathname: vi.fn(() => '/current-path'),
  };
});
```

**What is and isn't converted.** Two invariants, both enforced by
`npm run check:router-mocks` (part of `npm run validate`, and its own CI step)
across every `.ts`/`.tsx` under `tests/`, with `setup.ts`, `helpers/` and
`mocks/` included, not only `*.test.ts`. No cast that switches off the type
check on a router, and no object literal that supplies all six router methods.
Minimal stubs supplying two or three members for a component that reads nothing
else are deliberately allowed. Convert one as soon as its component might read
more of the router than the stub provides. Run the check for the current state;
do not trust a count written down here, including this one.

A file about the **pages** router (`next/router` and not `next/navigation`) is
skipped: its mock has the same method names but is a different type, which
`createMockRouter()` does not build. For any other genuine false positive, such
as an `it.each` row keyed by method name, put
`// router-mocks-ignore: <why>` on the line above it. The reason is required;
the directive does nothing without one.

The cast rule is scoped to the router rather than to a spelling. It fires when
the thing being cast **is** `useRouter`, whatever the target type, and when the
target type names the router, whatever is being cast. That matters because the
first version grepped for the literal string
`as unknown as ReturnType<typeof useRouter>`, while every real offender in a
fork's suite wrote `as unknown as ReturnType<typeof vi.fn>` instead and went
unseen (#936).
`as unknown as ReturnType<typeof vi.fn>` on anything else (`apiClient.post`,
`useSearchParams`) is untouched by this rule.

**`bfcacheId` is a fixed string, not a spy.** Its real behaviour is to _change_
on a fresh push/replace navigation. A test asserting that a
`key={router.bfcacheId}` subtree remounts has to supply a different value
itself — with the constant, the remount never fires and the test will happily
assert that state was preserved when production resets it.

**See** `tests/types/mocks.ts` for `createMockHeaders()` factory with complete Headers interface.

---

## Logger (Structured Logging)

**When to use**: Unit tests that use structured logger.

### Basic Setup

```typescript
import { vi } from 'vitest';

vi.mock('@/lib/logging', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    withContext: vi.fn(() => ({
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
    })),
  },
}));
```

### Verification

```typescript
import { logger } from '@/lib/logging';

// Verify logging
expect(logger.info).toHaveBeenCalledWith('Operation completed', {
  userId: 'user-123',
  duration: 150,
});

// Verify error logging
expect(logger.error).toHaveBeenCalledWith(
  'Operation failed',
  error,
  expect.objectContaining({ userId: 'user-123' })
);

// Verify call count
expect(logger.debug).toHaveBeenCalledTimes(3);
```

### Context Logger

```typescript
const mockContextLogger = {
  info: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
};

vi.mocked(logger.withContext).mockReturnValue(mockContextLogger);

// Verify context usage
expect(logger.withContext).toHaveBeenCalledWith({ requestId: 'req-123' });
expect(mockContextLogger.info).toHaveBeenCalledWith('Request processed');
```

---

## Environment Variables

**When to use**: Tests that behave differently based on environment.

### Basic Setup

```typescript
import { vi } from 'vitest';

// Mock environment module
vi.mock('@/lib/env', () => ({
  env: {
    NODE_ENV: 'development', // Default value
  },
}));

import { env } from '@/lib/env';

// In test - change environment
it('should behave differently in production', () => {
  // Arrange: Set production environment
  (env as { NODE_ENV: string }).NODE_ENV = 'production';

  // Act
  const result = someFunction();

  // Assert: Production behavior
  expect(result).not.toHaveProperty('debugInfo');
});
```

### Environment-Aware Tests

```typescript
describe('environment-aware behavior', () => {
  beforeEach(() => {
    // Reset to default environment
    (env as { NODE_ENV: string }).NODE_ENV = 'development';
  });

  it('should include details in development', async () => {
    // Arrange: Development is default
    const error = new ValidationError('Test error');

    // Act
    const response = handleAPIError(error);
    const body = await response.json();

    // Assert
    expect(body.error.details).toBeDefined();
  });

  it('should exclude details in production', async () => {
    // Arrange: Set production for this test
    (env as { NODE_ENV: string }).NODE_ENV = 'production';
    const error = new ValidationError('Test error');

    // Act
    const response = handleAPIError(error);
    const body = await response.json();

    // Assert
    expect(body.error.details).toBeUndefined();
  });
});
```

---

## Next.js Request Mocking

**When to use**: API route tests that need to simulate HTTP requests.

### Basic NextRequest

```typescript
it('should handle POST request', async () => {
  // Arrange: Create mock NextRequest
  const mockRequest = new NextRequest('http://localhost:3000/api/v1/users', {
    method: 'POST',
    body: JSON.stringify({ name: 'John', email: 'john@example.com' }),
  });

  // Act
  const response = await POST(mockRequest);
  const data = await response.json();

  // Assert
  expect(response.status).toBe(201);
  expect(data.success).toBe(true);
});
```

### Request with Headers

```typescript
it('should read authorization header', async () => {
  // Arrange: Create request with headers
  const mockRequest = new NextRequest('http://localhost:3000/api/v1/protected', {
    method: 'GET',
    headers: {
      Authorization: 'Bearer token-123',
      'X-Request-ID': 'req-456',
    },
  });

  // Act
  const response = await GET(mockRequest);

  // Assert
  expect(response.status).toBe(200);
});
```

### Request with Query Parameters

```typescript
it('should parse query parameters', async () => {
  // Arrange: URL includes query params
  const mockRequest = new NextRequest('http://localhost:3000/api/v1/users?page=2&limit=10&q=john');

  // Act
  const response = await GET(mockRequest);
  const data = await response.json();

  // Assert
  expect(data.meta.page).toBe(2);
  expect(data.meta.limit).toBe(10);
});
```

### Request with Route Parameters

For dynamic routes like `[id]`, use context parameter:

```typescript
it('should handle route params', async () => {
  // Arrange
  const mockRequest = new NextRequest('http://localhost:3000/api/v1/users/user-123');
  const context = { params: Promise.resolve({ id: 'user-123' }) };

  // Act
  const response = await GET(mockRequest, context);
  const data = await response.json();

  // Assert
  expect(data.data.id).toBe('user-123');
});
```

---

## API Client Mocking

**When to use**: Component tests that make API calls.

### Basic Setup

```typescript
import { vi } from 'vitest';

vi.mock('@/lib/api/client', () => ({
  apiClient: {
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

import { apiClient } from '@/lib/api/client';
```

### Common Patterns

```typescript
// Mock successful GET
vi.mocked(apiClient.get).mockResolvedValue({
  success: true,
  data: { id: '123', name: 'John' },
});

// Mock successful POST
vi.mocked(apiClient.post).mockResolvedValue({
  success: true,
  data: { id: '456', name: 'New User' },
});

// Mock API error
vi.mocked(apiClient.patch).mockRejectedValue(
  new APIClientError('Validation failed', 400, 'VALIDATION_ERROR')
);

// Verify calls
expect(apiClient.get).toHaveBeenCalledWith('/api/v1/users/123');
expect(apiClient.post).toHaveBeenCalledWith('/api/v1/users', {
  body: { name: 'John', email: 'john@example.com' },
});
```

---

## Best Practices

1. **Use shared mock factories**: Import from `tests/types/mocks.ts` instead of inline mocks
2. **Mock at module level**: Use `vi.mock()` at top of test file before imports
3. **Reset mocks**: Use `beforeEach(() => vi.clearAllMocks())` for test isolation
4. **Verify calls**: Always verify mocks were called with correct arguments
5. **Type safety**: Use `vi.mocked()` helper for type-safe mock access
6. **Complete types**: Use factory functions to avoid incomplete type errors

## Quick Reference

**Shared mock factories**:

```typescript
import {
  createMockHeaders, // Complete Headers interface
  createMockSession, // Complete better-auth session
  createMockRouter, // Complete next/navigation App Router
  delayed, // PrismaPromise timing helper
} from '@/tests/types/mocks';
```

**Type-safe assertions**:

```typescript
import {
  assertDefined, // Type guard for optional properties
  assertHasProperty, // Type guard for property existence
  parseJSON, // Type-safe response parsing
} from '@/tests/helpers/assertions';
```

---

## Test Helpers Reference

The project provides several helper files for common testing scenarios. These complement the mock factories in `tests/types/mocks.ts`.

### API Helpers (`tests/helpers/api.ts`)

Utilities for testing API routes and making mock requests.

| Export                                           | Description                                                                    |
| ------------------------------------------------ | ------------------------------------------------------------------------------ |
| `createMockRequest(options)`                     | Create a mock NextRequest object with method, URL, body, headers, searchParams |
| `createAuthenticatedRequest(options)`            | Create mock request with session cookie for authenticated routes               |
| `parseJsonResponse(response)`                    | Extract JSON from Response object                                              |
| `assertSuccessResponse(response, expectedData?)` | Assert response matches standardized success format                            |
| `assertErrorResponse(response, code?, message?)` | Assert response matches standardized error format                              |
| `createMockSearchParams(params)`                 | Create URLSearchParams for query parameter testing                             |

```typescript
import { createMockRequest, assertSuccessResponse } from '@/tests/helpers/api';

it('should handle POST request', async () => {
  const request = createMockRequest({
    method: 'POST',
    url: 'http://localhost:3000/api/v1/users',
    body: { name: 'John Doe' },
  });

  const response = await POST(request);
  const json = await response.json();
  assertSuccessResponse(json, { name: 'John Doe' });
});
```

### Auth Helpers (`tests/helpers/auth.ts`)

Utilities for mocking authentication in tests.

| Export                              | Description                                                                         |
| ----------------------------------- | ----------------------------------------------------------------------------------- |
| `createMockAuthSession(overrides?)` | Create complete mock session object with user and session data                      |
| `mockGetSession(session)`           | Create mock function for `getSession()` that returns specified session              |
| `mockAuthenticatedUser(role?)`      | Create mock session for authenticated user with specified role                      |
| `mockUnauthenticatedUser()`         | Returns null to simulate no active session                                          |
| `mockAdminUser()`                   | Create mock session for admin user (shorthand for `mockAuthenticatedUser('ADMIN')`) |

```typescript
import { createMockAuthSession, mockGetSession } from '@/tests/helpers/auth';

vi.mock('@/lib/auth/server', () => ({
  getSession: mockGetSession(createMockAuthSession()),
}));
```

### Email Helpers (`tests/helpers/email.ts`)

Utilities for mocking email functionality in tests.

| Export                                  | Description                                 |
| --------------------------------------- | ------------------------------------------- |
| `mockEmailSuccess(mock, id?)`           | Configure sendEmail mock to return success  |
| `mockEmailFailure(mock, errorMessage?)` | Configure sendEmail mock to return failure  |
| `mockEmailError(mock, error)`           | Configure sendEmail mock to throw exception |
| `resetEmailMock(mock)`                  | Clear email mock history and configuration  |
| `createMockEmailResult(id?)`            | Create successful SendEmailResult object    |
| `createMockEmailFailure(errorMessage?)` | Create failed SendEmailResult object        |

```typescript
vi.mock('@/lib/email/send');
import { sendEmail } from '@/lib/email/send';
import { mockEmailSuccess } from '@/tests/helpers/email';

beforeEach(() => {
  mockEmailSuccess(vi.mocked(sendEmail));
});
```

### General Mock Utilities (`tests/helpers/mocks.ts`)

Common mocks and factories for general testing scenarios.

| Export                                   | Description                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------- |
| `mockLogger`                             | Pre-configured mock logger with all methods (debug, info, warn, error, withContext) |
| `mockConsole()`                          | Silence console output during tests (call in describe block)                        |
| `createMockDate(dateString?)`            | Create consistent Date for time-sensitive tests                                     |
| `mockEnv(env)`                           | Temporarily set environment variables for testing                                   |
| `waitFor(ms?)`                           | Helper for async code that needs to settle                                          |
| `createMockFormData(data)`               | Create FormData for form submission testing                                         |
| `createMockFetchResponse(data, status?)` | Create mock Response object for fetch testing                                       |
| `mockFetch(response, status?)`           | Create mock fetch function                                                          |

```typescript
import { mockLogger, createMockDate } from '@/tests/helpers/mocks';

vi.mock('@/lib/logging', () => ({ logger: mockLogger }));

it('should log with timestamp', () => {
  const date = createMockDate('2024-01-01T00:00:00Z');
  // ... test with consistent date
});
```

---

## Mock Factories Reference (`tests/types/mocks.ts`)

Complete list of available mock factories with their types.

| Export                          | Type     | Description                                                   |
| ------------------------------- | -------- | ------------------------------------------------------------- |
| `MockHeaders`                   | Type     | Complete Headers interface for testing                        |
| `createMockHeaders(headers?)`   | Function | Create mock Headers with specified values                     |
| `MockSession`                   | Type     | Complete better-auth session structure                        |
| `createMockSession(overrides?)` | Function | Create mock session with user and session data                |
| `MockUser`                      | Type     | Database user type for testing                                |
| `createMockUser(overrides?)`    | Function | Create mock user with all required fields                     |
| `MockPrismaClient`              | Type     | Type-safe Prisma mock client                                  |
| `createMockPrisma()`            | Function | Create properly typed Prisma mock with all methods            |
| `delayed(value, ms)`            | Function | PrismaPromise-compatible async helper for timing tests        |
| `MockLogger`                    | Type     | Logger interface for testing                                  |
| `createMockLogger()`            | Function | Create mock logger instance                                   |
| `MockRouter`                    | Type     | Complete `next/navigation` App Router interface               |
| `createMockRouter(overrides?)`  | Function | Create mock router; methods spied, `bfcacheId` a fixed string |

**Related Documentation**:

- [Testing Overview](./overview.md) - Testing philosophy
- [Testing Patterns](./patterns.md) - General patterns
- [Type Safety](./type-safety.md) - Type-safe testing
- [Async Testing](./async-testing.md) - Async patterns
- [Edge Cases](./edge-cases.md) - Error testing
