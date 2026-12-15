# Database Models & Usage

## Prisma Client Usage

This document covers practical patterns for working with Prisma models in Sunrise, including CRUD operations, relations, validation, and performance optimization.

## Prisma Client Setup

### Client Singleton

```typescript
// lib/db/client.ts
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { env } from '@/lib/env';
import { withTenancy, type TenancyClient } from '@/lib/db/tenancy-extension';
import { readOwnerSchema, withOwnerChecks } from '@/lib/db/owner-extension';
import { enforcedModels } from '@/lib/db/owner-classification';
import { getSubjectReadScope, noteConfinedRead } from '@/lib/auth/subject-context';
import { getTenantContext, isMultiTenant } from '@/lib/tenancy/context';
import { INSTALL_ORG_ID } from '@/lib/tenancy/constants';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pool: Pool | undefined;
};

// Create connection pool (reuse across hot reloads in development)
const pool = globalForPrisma.pool ?? new Pool({ connectionString: env.DATABASE_URL });

if (env.NODE_ENV !== 'production') globalForPrisma.pool = pool;

// Create Prisma adapter
const adapter = new PrismaPg(pool);

// The base client is what survives a hot reload (it owns the pool)
const baseClient =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log: env.NODE_ENV === 'development' ? ['query', 'error', 'warn'] : ['error'],
  });

if (env.NODE_ENV !== 'production') globalForPrisma.prisma = baseClient;

// The tenancy chokepoint (§107) is applied fresh on every evaluation: it
// stamps `orgId` on every tenant-owned create and, at TENANCY_MODE=multi,
// scopes every operation to the org the request entered. It closes over the
// tenant context module, which a dev reload re-creates — so never retain the
// extended client. See .context/tenancy/context.md#the-data-layer--libdbtenancy-extensionts
//
// Over it, the owner chokepoint (§115): a caller the policy narrowed to their
// own rows is refused a read of another member's rows of an enforced personal
// model. See .context/auth/authorization.md#the-owner-chokepoint
export const prisma: TenancyClient = withOwnerChecks(
  withTenancy(baseClient, {
    isMultiTenant,
    getTenantContext,
    installOrgId: INSTALL_ORG_ID,
  }),
  {
    schema: readOwnerSchema(baseClient, enforcedModels()),
    getSubjectReadScope,
    onConfinedRead: noteConfinedRead,
  }
);
```

**Why Global**: Prevents creating multiple Prisma clients during Next.js hot-reloading in development.

**Prisma 7 Adapter**: Prisma 7 requires a database adapter. We use `@prisma/adapter-pg` with a `pg` connection pool for PostgreSQL.

## Database Utilities

Utility functions in `lib/db/utils.ts` for common database operations:

| Function                           | Purpose                      | Returns                            |
| ---------------------------------- | ---------------------------- | ---------------------------------- |
| `checkDatabaseConnection()`        | Verify database is reachable | `Promise<boolean>`                 |
| `disconnectDatabase()`             | Safe shutdown                | `Promise<void>`                    |
| `getDatabaseHealth()`              | Health check with latency    | `Promise<{ connected, latency? }>` |
| `executeTransaction(cb, options?)` | Typed transaction wrapper    | `Promise<T>`                       |

### Usage Examples

```typescript
import {
  checkDatabaseConnection,
  disconnectDatabase,
  getDatabaseHealth,
  executeTransaction,
} from '@/lib/db/utils';

// Health check endpoint
const health = await getDatabaseHealth();
// { connected: true, latency: 5 }

// Transaction with typed callback
const result = await executeTransaction(async (tx) => {
  const user = await tx.user.create({ data: { ... } });
  await tx.account.create({ data: { userId: user.id, ... } });
  return user;
});

// Raise the ceiling for a genuinely heavy callback. `options` mirrors
// Prisma's interactive-transaction options (timeout / maxWait / isolationLevel)
// and is optional — omit it to keep Prisma's defaults (5000 ms / 2000 ms).
// Prefer reducing round-trips (createMany / createManyAndReturn) before
// reaching for a higher timeout.
await executeTransaction(work, { timeout: 20_000, maxWait: 10_000 });

// Graceful shutdown
process.on('SIGTERM', async () => {
  await disconnectDatabase();
  process.exit(0);
});
```

## Type Imports

Import Prisma types from `@/types/prisma` instead of directly from `@prisma/client`:

```typescript
// ✅ Good - use centralized re-exports
import { User, Session, Account, Prisma } from '@/types/prisma';

// ❌ Avoid - direct imports scatter dependencies
import { User, Session } from '@prisma/client';
```

**Available Types:**

- **Models**: `User`, `Session`, `Account`, `Verification`, `ContactSubmission`, `FeatureFlag`
- **Agent Orchestration models**: `AiAgent`, `AiCapability`, `AiAgentCapability`, `AiWorkflow`, `AiWorkflowExecution`, `AiConversation`, `AiMessage`, `AiKnowledgeDocument`, `AiKnowledgeChunk`, `AiEvaluationSession`, `AiEvaluationLog`, `AiCostLog`, `AiProviderConfig` — also re-exported from `@/types/orchestration` alongside their string-enum constants (`WorkflowStatus`, `DocumentStatus`, etc.)
- **Namespace**: `Prisma` for utility types (`Prisma.UserSelect`, `Prisma.UserWhereInput`, `Prisma.UserCreateInput`, etc.)

**Benefits:**

- Improved IDE autocomplete and type hints
- Decouples application code from Prisma internals
- Easier to mock types in tests

### Import Pattern

```typescript
// Anywhere in the application
import { prisma } from '@/lib/db/client';

// Use directly
const users = await prisma.user.findMany();
```

## CRUD Operations

### Create

```typescript
// Simple create
const user = await prisma.user.create({
  data: {
    name: 'John Doe',
    email: 'john@example.com',
    password: hashedPassword,
    role: 'USER',
  },
});

// Create with relations
const user = await prisma.user.create({
  data: {
    name: 'John Doe',
    email: 'john@example.com',
    accounts: {
      create: {
        type: 'oauth',
        provider: 'google',
        providerAccountId: 'google-id-123',
      },
    },
  },
  include: {
    accounts: true, // Return created user with accounts
  },
});

// Create many (bulk insert)
const users = await prisma.user.createMany({
  data: [
    { name: 'User 1', email: 'user1@example.com' },
    { name: 'User 2', email: 'user2@example.com' },
  ],
  skipDuplicates: true, // Skip on unique constraint violations
});
```

### Read

```typescript
// Find unique
const user = await prisma.user.findUnique({
  where: { id: 'user-id' },
});

// Find unique or throw
const user = await prisma.user.findUniqueOrThrow({
  where: { email: 'john@example.com' },
});

// Find first matching
const user = await prisma.user.findFirst({
  where: { role: 'ADMIN' },
  orderBy: { createdAt: 'desc' },
});

// Find many with filtering
const users = await prisma.user.findMany({
  where: {
    role: 'USER',
    emailVerified: { not: null },
    createdAt: { gte: new Date('2025-01-01') },
  },
  orderBy: { createdAt: 'desc' },
  take: 20,
  skip: 0,
});

// Complex filtering with AND/OR
const users = await prisma.user.findMany({
  where: {
    OR: [{ email: { contains: 'gmail.com' } }, { email: { contains: 'yahoo.com' } }],
    AND: [{ role: 'USER' }, { emailVerified: { not: null } }],
  },
});
```

### Update

```typescript
// Update one
const user = await prisma.user.update({
  where: { id: 'user-id' },
  data: {
    name: 'Jane Doe',
    updatedAt: new Date(), // Automatic with @updatedAt
  },
});

// Update many
const result = await prisma.user.updateMany({
  where: { emailVerified: null },
  data: { role: 'USER' }, // Batch update
});

console.log(`Updated ${result.count} users`);

// Upsert (update or create)
const user = await prisma.user.upsert({
  where: { email: 'john@example.com' },
  update: { name: 'John Updated' },
  create: {
    email: 'john@example.com',
    name: 'John Doe',
  },
});

// Atomic increment
const user = await prisma.user.update({
  where: { id: 'user-id' },
  data: {
    loginCount: { increment: 1 },
  },
});
```

### Delete

```typescript
// Delete one
const user = await prisma.user.delete({
  where: { id: 'user-id' },
});

// Delete many
const result = await prisma.user.deleteMany({
  where: {
    emailVerified: null,
    createdAt: { lt: new Date('2025-01-01') },
  },
});

console.log(`Deleted ${result.count} unverified users`);
```

## Select & Include

### Select Specific Fields

```typescript
// Only select needed fields (better performance)
const user = await prisma.user.findUnique({
  where: { id: 'user-id' },
  select: {
    id: true,
    name: true,
    email: true,
    // password explicitly excluded
  },
});

// Type: { id: string; name: string | null; email: string }
```

### Include Relations

```typescript
// Include related data
const user = await prisma.user.findUnique({
  where: { id: 'user-id' },
  include: {
    accounts: true,
    sessions: true,
  },
});

// Nested includes
const user = await prisma.user.findUnique({
  where: { id: 'user-id' },
  include: {
    accounts: {
      select: {
        provider: true,
        providerAccountId: true,
      },
    },
  },
});

// Filtering included relations
const users = await prisma.user.findMany({
  include: {
    sessions: {
      where: {
        expires: { gt: new Date() }, // Only active sessions
      },
      orderBy: { createdAt: 'desc' },
      take: 5,
    },
  },
});
```

## Aggregation & Counting

```typescript
// Count records
const count = await prisma.user.count();

// Count with filter
const adminCount = await prisma.user.count({
  where: { role: 'ADMIN' },
});

// Aggregate functions
const stats = await prisma.user.aggregate({
  _count: true,
  _min: { createdAt: true },
  _max: { createdAt: true },
});

// Group by
const usersByRole = await prisma.user.groupBy({
  by: ['role'],
  _count: true,
  _sum: { loginCount: true },
});

// Result: [
//   { role: 'USER', _count: 150, _sum: { loginCount: 1500 } },
//   { role: 'ADMIN', _count: 5, _sum: { loginCount: 200 } },
// ]
```

## Transactions

### Sequential Transactions

```typescript
// All operations succeed or all fail
const [user, account] = await prisma.$transaction([
  prisma.user.create({
    data: { name: 'John', email: 'john@example.com' },
  }),
  prisma.account.create({
    data: {
      userId: 'user-id',
      provider: 'google',
      providerAccountId: 'google-123',
      type: 'oauth',
    },
  }),
]);
```

### Interactive Transactions

```typescript
// Complex transaction logic
const result = await prisma.$transaction(async (tx) => {
  // Check if email exists
  const existing = await tx.user.findUnique({
    where: { email: 'john@example.com' },
  });

  if (existing) {
    throw new Error('Email already exists');
  }

  // Create user
  const user = await tx.user.create({
    data: {
      name: 'John',
      email: 'john@example.com',
      password: hashedPassword,
    },
  });

  // Create account
  const account = await tx.account.create({
    data: {
      userId: user.id,
      provider: 'credentials',
      providerAccountId: user.id,
      type: 'credentials',
    },
  });

  return { user, account };
});
```

### Transaction Isolation

```typescript
// Set isolation level
await prisma.$transaction(
  async (tx) => {
    // Transaction logic
  },
  {
    isolationLevel: 'Serializable', // Highest isolation
    maxWait: 5000, // Max time to wait for transaction start
    timeout: 10000, // Max transaction duration
  }
);
```

## Raw Queries

### Raw SQL Queries

```typescript
// Raw query (use sparingly)
const users = await prisma.$queryRaw`
  SELECT id, name, email
  FROM users
  WHERE email LIKE ${`%${searchTerm}%`}
  ORDER BY created_at DESC
  LIMIT 10
`;

// Type-safe raw query
import { Prisma } from '@prisma/client';

const users = await prisma.$queryRaw<User[]>`
  SELECT * FROM users WHERE role = ${Prisma.sql`'ADMIN'`}
`;

// Execute raw SQL (DDL, no return value)
await prisma.$executeRaw`
  UPDATE users SET last_login_at = NOW() WHERE id = ${userId}
`;
```

**When to Use Raw SQL**:

- Complex queries Prisma doesn't support well
- Performance-critical queries needing specific SQL
- Database-specific features (CTEs, window functions)

**Caution**: Validate inputs carefully to prevent SQL injection

## Validation Patterns

### Input Validation with Zod

```typescript
// lib/validations/user.ts
import { z } from 'zod';

export const createUserSchema = z.object({
  name: z.string().min(1).max(100),
  email: z.string().email().max(255),
  password: z.string().min(8).max(100),
  role: z.enum(['USER', 'ADMIN']).optional(),
});

export type CreateUserInput = z.infer<typeof createUserSchema>;

// API route
export async function POST(request: Request) {
  const body = await request.json();

  // Validate input
  const validatedData = createUserSchema.parse(body);

  // Create user
  const user = await prisma.user.create({
    data: {
      ...validatedData,
      password: await hashPassword(validatedData.password),
    },
  });

  return Response.json({ success: true, data: user });
}
```

### Prisma Schema Constraints

```prisma
// Database-level constraints
model User {
  email String @unique  // Enforced by database

  @@index([email])
}
```

**Two-Layer Validation**:

1. **Zod (Application)**: Validate input format and business rules
2. **Prisma/PostgreSQL (Database)**: Enforce data integrity constraints

## Common Patterns

### Direct Prisma Access

API routes use direct Prisma client access rather than a repository abstraction layer. This keeps the codebase simple while Prisma provides full type safety.

```typescript
// app/api/v1/users/[id]/route.ts
import { prisma } from '@/lib/db/client';
import { withAdminAuth } from '@/lib/auth/guards';
import { successResponse } from '@/lib/api/responses';

export const GET = withAdminAuth(async (request, _session, { params }) => {
  const { id } = await params;

  const user = await prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      createdAt: true,
    },
  });

  return successResponse(user);
});
```

### Safe Field Selection

Use explicit `select` to avoid exposing sensitive fields. Define reusable selection objects for consistency:

```typescript
// Define once, use across routes
const USER_PUBLIC_FIELDS = {
  id: true,
  name: true,
  email: true,
  role: true,
  image: true,
  createdAt: true,
} as const;

// In API routes
const user = await prisma.user.findUnique({
  where: { id },
  select: USER_PUBLIC_FIELDS,
});

// For lists
const users = await prisma.user.findMany({
  select: USER_PUBLIC_FIELDS,
  take: limit,
  skip,
});
```

**Why not repositories?** For a starter template, repositories add abstraction without clear benefit. Prisma already provides a clean query API with full type safety. Direct access is simpler to understand and maintain.

### Writing typed objects to Json columns

Prisma types `Json` / `Json?` columns as `Prisma.InputJsonValue` on writes — a structural type whose index-signature requirement typed interfaces (e.g. `WorkflowDefinition`, an `ExecutionTraceEntry[]`) don't satisfy. Assigning a typed value directly fails type-check, so cast through `unknown` to the precise Prisma type:

```typescript
import { Prisma } from '@prisma/client';

await prisma.aiWorkflowExecution.update({
  where: { id },
  // executionTrace is a Json column; `trace` is ExecutionTraceEntry[]
  data: { executionTrace: trace as unknown as Prisma.InputJsonValue },
});
```

**Don't** reach for `as object` / `as unknown as object` — `@typescript-eslint/no-unnecessary-type-assertion` (enforced in lint) judges those redundant and auto-strips them on `eslint --fix`, which silently breaks the write. Casting to `Prisma.InputJsonValue` is a _necessary_ assertion, so the rule leaves it intact.

When **reading** a Json column back, validate it with Zod rather than asserting — see the `toTemplateItem()` mapper in `.context/admin/workflow-builder.md` for the pattern.

### Pagination Utilities

Pagination is implemented through multiple utilities working together:

| Location                    | Utility                   | Purpose                                   |
| --------------------------- | ------------------------- | ----------------------------------------- |
| `lib/validations/common.ts` | `paginationQuerySchema`   | Zod schema for page/limit validation      |
| `lib/validations/common.ts` | `listQuerySchema`         | Combined pagination + sorting + search    |
| `lib/api/validation.ts`     | `parsePaginationParams()` | Extract page/limit/skip from query params |
| `lib/api/responses.ts`      | `paginatedResponse()`     | Create standardized paginated response    |

#### Validation Schemas

```typescript
// lib/validations/common.ts
export const paginationQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(10),
});

// Combined schema for list endpoints
export const listQuerySchema = z.object({
  ...paginationQuerySchema.shape,
  ...sortingQuerySchema.shape,
  ...searchQuerySchema.shape,
});
```

#### Pagination Parsing

```typescript
// lib/api/validation.ts
export function parsePaginationParams(searchParams: URLSearchParams): {
  page: number;
  limit: number;
  skip: number; // Calculated: (page - 1) * limit
};
```

#### Paginated Response

```typescript
// lib/api/responses.ts
export function paginatedResponse<T>(
  data: T[],
  pagination: { page: number; limit: number; total: number },
  options?: { status?: number; headers?: HeadersInit }
): Response;
```

#### Usage in API Routes

```typescript
// app/api/v1/users/route.ts
export const GET = withAdminAuth(async (request, _session) => {
  const { searchParams } = request.nextUrl;
  const query = validateQueryParams(searchParams, listUsersQuerySchema);
  const { page, limit, skip } = parsePaginationParams(searchParams);

  const [users, total] = await Promise.all([
    prisma.user.findMany({
      where,
      skip,
      take: limit,
      orderBy: { [query.sortBy]: query.sortOrder },
    }),
    prisma.user.count({ where }),
  ]);

  return paginatedResponse(users, { page, limit, total });
});
```

Used in: admin users (`/api/v1/users`), admin logs (`/api/v1/admin/logs`), invitations (`/api/v1/admin/invitations`).

## Performance Optimization

### N+1 Query Prevention

```typescript
// Bad: N+1 queries
const users = await prisma.user.findMany();
for (const user of users) {
  // Separate query for each user!
  const accounts = await prisma.account.findMany({
    where: { userId: user.id },
  });
}

// Good: Single query with include
const users = await prisma.user.findMany({
  include: { accounts: true },
});
```

### Field Selection

```typescript
// Bad: Fetch entire row (including large fields)
const users = await prisma.user.findMany();

// Good: Select only needed fields
const users = await prisma.user.findMany({
  select: { id: true, name: true, email: true },
});
```

### Query Optimization

```typescript
// Use indexes for filtering
const users = await prisma.user.findMany({
  where: {
    email: 'john@example.com', // Uses index on email
  },
});

// Avoid computed filtering (can't use index)
const users = await prisma.user.findMany();
const filtered = users.filter((u) => u.email.includes('@gmail.com'));
// Better: Use database filtering
const users = await prisma.user.findMany({
  where: { email: { contains: '@gmail.com' } },
});
```

## Error Handling

```typescript
import { Prisma } from '@prisma/client';

try {
  const user = await prisma.user.create({
    data: { email: 'duplicate@example.com', name: 'John' },
  });
} catch (error) {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // Unique constraint violation
    if (error.code === 'P2002') {
      console.error('Email already exists');
    }

    // Record not found
    if (error.code === 'P2025') {
      console.error('Record not found');
    }
  }

  throw error;
}
```

**Common Error Codes**:

- `P2002`: Unique constraint violation
- `P2025`: Record not found
- `P2003`: Foreign key constraint violation
- `P2034`: Transaction conflict

### `update` vs `updateMany` inside a batched `$transaction`

`P2025 → NOT_FOUND → 404` (see `lib/api/errors.ts`) is exactly right for a
**single** scoped write: `prisma.task.update({ where: { id, userId } })` throwing
when the row is not the caller's is a clean 404, and it makes an owner-scoped
`update` double as an authorisation check.

**Inside `$transaction([...])` the same throw stops being an authorisation
signal and becomes a rollback trigger for unrelated work.**

```ts
// ✗ One row deleted by its owner between the read and the write → P2025 →
//   the ENTIRE batch rolls back, including every other row's update.
await prisma.$transaction(
  rows.map(({ id, hash }) =>
    prisma.thing.update({ where: { id, ...ownerWhere(scope) }, data: { indexedHash: hash } })
  )
);

// ✓ A miss is `count: 0`, not a throw — which is the right semantics anyway:
//   the row is gone, so it no longer needs stamping.
await prisma.$transaction(
  rows.map(({ id, hash }) =>
    prisma.thing.updateMany({ where: { id, ...ownerWhere(scope) }, data: { indexedHash: hash } })
  )
);
```

The trap is easy to miss because **there is no in-repo example to pattern-match
against**: all 26 `$transaction` call sites in core use the callback form
(`$transaction(async (tx) => …)`) and **none** use the array form. Two of them
read array-shaped at a glance and are not —
`lib/orchestration/capabilities/built-in/apply-audit-changes.ts` wraps its
callback across lines, and `lib/db/utils.ts` passes one through as a variable. A fork writing
its first batched write is therefore writing it from the Prisma docs, where the
array form is presented without this caveat.

Rule of thumb: in the array form, prefer `updateMany`/`deleteMany` for any write
whose `where` includes an ownership or scope predicate. Reach for `update` there
only when a missing row genuinely _should_ abort the batch — and say so in a
comment, because the next reader will assume it was an oversight.

## Agent Orchestration Models

The Agent Orchestration Layer adds 13 Prisma models under the `ai_*` table prefix. They support configurable AI agents, workflow execution, chat conversations, a vector-backed knowledge base, evaluation sessions, cost tracking, and provider configuration.

**Cross-cutting conventions:**

- Status/role/type fields are `String` columns, not Prisma enums. Valid values live in `types/orchestration.ts` and should be referenced via the exported constants (`WorkflowStatus.RUNNING`, `MessageRole.ASSISTANT`, etc.) rather than string literals.
- Table names are snake_case (`ai_knowledge_chunk`), but column names stay camelCase — quote them in raw SQL: `"fileHash"`, `"chunkKey"`.
- Every user-owned model has a `User` reverse relation for audit trails. `AiCostLog` uses `onDelete: SetNull` on all four of its FKs — `agentId`, `conversationId`, `workflowExecutionId` and `userId` — so cost history survives deletion of the agent or conversation, and erasure of the user. A cost row is a billing record: erasing a subject must detach it, never delete it. `userId` is nullable and NULL is correct for work no person requested (ingestion, scheduled runs) and for embed traffic, whose visitor id is a synthetic `embed_<hash>` with no `User` behind it — see `isEmbedUserId` in `lib/embed/auth.ts`.

### AiAgent, AiCapability, AiAgentCapability

**Purpose:** Define configurable agent personas and the capabilities (tools/functions) they can invoke.

- **`AiAgent`** — a configured persona. Key fields: `slug` (unique), `systemInstructions` (long text), `systemInstructionsHistory` (JSON array of `{instructions, changedAt, changedBy}` entries — see `SystemInstructionsHistoryEntry`), `model`, `provider` (**no default** — see the create-agent section of [`.context/orchestration/admin-api.md`](../orchestration/admin-api.md#create-agent); empty string means dynamic resolution, same as `model`), `temperature`, `maxTokens`, `monthlyBudgetUsd`.
- **`AiCapability`** — a discrete tool. `functionDefinition` is an OpenAI-compatible function schema. `executionType` is one of `"internal" | "api" | "webhook"` (see `ExecutionType`). `requiresApproval` gates capability calls behind human approval.
- **`AiAgentCapability`** — pivot table. Composite unique on `(agentId, capabilityId)`. Allows per-agent overrides via `customConfig` and `customRateLimit`.

Use the `AgentWithCapabilities` type from `@/types/orchestration` to load an agent with its enabled capabilities.

### AiWorkflow, AiWorkflowExecution

**Purpose:** Reusable workflow definitions (DAGs of pattern steps) and their runtime instances.

- **`AiWorkflow`** — stores the DAG in `workflowDefinition` (JSON matching `WorkflowDefinition` from `@/types/orchestration`). `patternsUsed` is an `Int[]` of pattern numbers referenced by the workflow. `isTemplate` marks workflows that seed user-created copies.
- **`AiWorkflowExecution`** — a single run. `status` follows `WorkflowStatus` (`pending`, `running`, `paused_for_approval`, `completed`, `failed`, `cancelled`). `executionTrace` is a JSON array of per-step logs. `totalTokensUsed` and `totalCostUsd` are rolled up from cost logs; `budgetLimitUsd` enforces spending caps. Cascade deletes when the parent workflow is removed.

### AiConversation, AiMessage

**Purpose:** Chat sessions between a user and an agent.

- **`AiConversation`** — scoped to a single `userId` + `agentId`. Optional `contextType`/`contextId` (indexed as a pair) let conversations attach to arbitrary host entities (e.g. a project, a document). `isActive` soft-archives conversations without deleting them.
- **`AiMessage`** — one entry per turn. `role` follows `MessageRole` (`user`, `assistant`, `system`, `tool`). `metadata` stores a `MessageMetadata` JSON blob (`tokenUsage`, `modelUsed`, `latencyMs`, `costUsd`). `capabilitySlug` and `toolCallId` link tool-call messages back to the capability that produced them. Cascade deletes with the parent conversation.

### AiKnowledgeDocument, AiKnowledgeChunk

**Purpose:** Source documents and their vector embeddings for retrieval-augmented generation.

- **`AiKnowledgeDocument`** — tracks uploaded source files. `fileHash` is a SHA-256 used for deduplication. `status` follows `DocumentStatus` (`processing`, `ready`, `failed`). A **partial unique index** (`idx_knowledge_doc_file_hash_ready`, on `(orgId, fileHash)`) prevents two `ready` documents in one org from sharing a hash; failed uploads are intentionally excluded so callers can retry. `slug` is unique per org (`@@unique([orgId, slug])`, §107 t-708), as on `AiAgent` and `AiKnowledgeBase`.
- **`AiKnowledgeChunk`** — vector store row. **Non-obvious:**
  - `embedding` is `Unsupported("vector")?`, a vector of any width (§132 t-1251) — it is **not selectable through the Prisma client**. All reads/writes must use `prisma.$queryRaw` with pgvector operators (`<=>` for cosine distance), and a write records `embeddingDimension` (a CHECK requires it to equal the vector's width).
  - One partial HNSW index per width (`idx_knowledge_embedding_768`, `_1024`, `_1536`; `vector_cosine_ops`, m=16, ef_construction=64) on `embedding::vector(N)` where `"embeddingDimension" = N`. See [Knowledge Base — Embedding widths](../orchestration/knowledge.md#embedding-widths-and-their-indexes).
  - `searchVector` is `Unsupported("tsvector")?`, declared as a `GENERATED ALWAYS AS (to_tsvector('english', content || keywords)) STORED` column at the database layer — Postgres auto-populates it on `INSERT`/`UPDATE`, so application code never writes to it. A GIN index supports `ts_rank_cd` ranking when hybrid search is enabled (see `searchConfig.hybridEnabled` in [Knowledge Base — Search](../orchestration/knowledge.md#search)).
  - `chunkKey` is a business key (distinct from `id`) used by the application to stably address chunks across re-ingest. It is unique **per org** (`@@unique([orgId, chunkKey])`, §116 t-726): any org that loads the seeded patterns knowledge holds its fixed keys.
  - `chunkType`, `patternNumber`, `patternName`, `category`, `section` are indexed for filtering; these carry forward metadata from the source document structure.
  - Cascade deletes with the parent document.

#### Vector search pattern

Because the `embedding` column is `Unsupported`, semantic search uses raw SQL:

```typescript
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db/client';

const results = await prisma.$queryRaw<Array<{ id: string; content: string; similarity: number }>>`
  SELECT id, content, 1 - (embedding <=> ${queryEmbedding}::vector) AS similarity
  FROM ai_knowledge_chunk
  WHERE "documentId" = ${documentId}
  ORDER BY embedding <=> ${queryEmbedding}::vector
  LIMIT ${limit}
`;
```

Note the quoted `"documentId"` — columns are camelCase even though the table name is snake_case.

### AiEvaluationSession, AiEvaluationLog

**Purpose:** Structured test sessions for evaluating an agent's behaviour turn-by-turn.

- **`AiEvaluationSession`** — a single evaluation run against a specific agent. `status` follows `EvaluationStatus` (`draft`, `in_progress`, `completed`, `archived`). `improvementSuggestions` is a free-form JSON blob for reviewer notes. Cascade deletes with the parent agent.
- **`AiEvaluationLog`** — one entry per evaluated event. `eventType` follows `EventType` (`user_input`, `ai_response`, `capability_call`, `capability_result`, `error`). Optional `messageId` links logs back to the `AiMessage` they describe, using `onDelete: SetNull` so messages can be hard-deleted without losing evaluation history. `sequenceNumber` orders events within a session.

### AiCostLog

**Purpose:** Per-operation cost tracking for budgets, dashboards, and chargeback.

- All foreign keys (`agentId`, `conversationId`, `workflowExecutionId`) are **optional** and use `onDelete: SetNull` — cost logs outlive their parents for historical reporting.
- `operation` follows `CostOperation` (`chat`, `tool_call`, `embedding`, `evaluation`).
- `isLocal` flags local-model runs (e.g. Ollama) where `totalCostUsd` will be zero.
- `ownKey` marks a call made on the org's own vendor key (§137 t-1046): billed to the org by the vendor, so left out of the org's and the global monthly caps, and shown apart in the cost reports. An agent's own budget still counts it. Passed to `logCost` by its caller as `usesOrgOwnKey(provider)` for the provider it called; `false` when omitted. See `.context/orchestration/llm-providers.md`.
- Indexes on `provider`, `operation`, and `createdAt` support the time-series aggregations used by cost dashboards.

Use the `CostSummary` type from `@/types/orchestration` for roll-ups by provider/model/operation.

### AiProviderConfig

**Purpose:** Admin-configured LLM providers — lets operators add new models without code changes.

- `providerType` follows `ProviderType` (`anthropic`, `openai-compatible`). `openai-compatible` requires `baseUrl`.
- `apiKeyEnvVar` stores the **name** of the env var holding the key (e.g. `"ANTHROPIC_API_KEY"`), not the key itself — secrets stay in the environment.
- `isLocal` flags local providers (Ollama, LM Studio) so cost logs can zero out spend.
- `slug` and `name` are both unique.

## Decision History & Trade-offs

### Repository Pattern vs. Direct Prisma

**Decision**: Provide both patterns, repositories optional
**Rationale**:

- Repositories: Encapsulate complex queries, provide abstraction
- Direct Prisma: Simpler for straightforward CRUD
- Team flexibility

**Trade-offs**: Inconsistent patterns if not disciplined

### Select vs. Include Default

**Decision**: Explicit select for user-facing queries
**Rationale**:

- Security (never accidentally return passwords)
- Performance (only fetch needed fields)
- Clear intent in code

**Trade-offs**: More verbose queries

## Related Documentation

- [Database Schema](./schema.md) - Prisma schema design
- [Database Migrations](./migrations.md) - Migration workflow
- [API Endpoints](../api/endpoints.md) - Using models in API routes
- [Architecture Patterns](../architecture/patterns.md) - Error handling
