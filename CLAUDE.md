# CLAUDE.md

Instructions for Claude Code when working in this repository.

## Project Overview

**Sunrise** is a production-ready Next.js 16 starter template with App Router, PostgreSQL/Prisma, better-auth, and Docker deployment. Optimized for AI-assisted development.

**Stack versions (breaking changes from prior versions — use MCP/Context7 for current docs):**

- **Next.js 16** — not 14/15 (new APIs, Cache Components)
- **React 19** — not 18 (new hooks, Server Components patterns)
- **Prisma 7** — not 5/6 (new client API)
- **Tailwind 4** — not 3 (completely different config, new syntax)

## Critical Rules

**These override defaults. Follow exactly.**

### Type Safety

- **Never use `as` on external data** (API responses, user input, env vars) — validate with Zod first
- **No `any` types** — use proper typing or `unknown` with type guards
- **Validate at boundaries** — all user input through Zod schemas

### Code Quality

- **Use `logger` not `console`** — structured logging from `@/lib/logging` for all production code
- **Search before creating** — check `lib/` for existing utilities before writing new ones
- **Keep it simple** — no features, refactoring, or "improvements" beyond what's requested

### Security

- **Rate limiting is automatic** — section caps are enforced by `proxy.ts` via the policy table at `lib/security/rate-limit-policy.ts`. New `/api/v1/**` routes inherit 100/min keyed on session-user with no handler work. Add per-flow sub-caps inside handlers only for expensive sub-flows (chat-stream, audio, image, upload, contact, etc.). Do not call section limiters (`adminLimiter`, `apiLimiter`, `authLimiter`) directly from route handlers — the middleware already did. See [`.context/security/rate-limiting.md`](./.context/security/rate-limiting.md).
- **Use auth guards** — `withAuth()`, `withAdminAuth()` from `lib/auth/guards.ts`
- **Run `/security-review`** before merging feature branches

### Architecture

- **API-first** — implement API endpoints before UI; every capability must be API-accessible
- **Server components by default** — add `'use client'` only when needed
- **No N+1 client-side fetches** — list/table pages get all data from a single enriched list endpoint; never fire per-row API calls in `useEffect`
- **Contextual help on form fields** — every non-trivial form field gets a `<FieldHelp>` ⓘ popover; see `.context/ui/contextual-help.md`
- **New `User` relations need an `onDelete` policy _and_ an export disposition** — any new model with a `userId`/`createdBy` FK must (1) declare `onDelete: Cascade` (personal data) or `onDelete: SetNull` (retained config/audit, FK nullable) — omitting it defaults to `Restrict` and silently breaks GDPR erasure, and `tests/unit/prisma/user-relation-on-delete.test.ts` fails on it; and (2) be added to `SUBJECT_DATA_SOURCES` in `lib/privacy/export-sources.ts`, which decides what a data subject receives from it. The second is enforced — `tests/unit/lib/privacy/export-sources.test.ts` parses the schema and fails until the model is listed. **Never delete a row from that manifest to make the test pass**; that ships a silently short answer to a data subject. A file that writes a column erasure scrubs in place must declare how it knows its copy is stale in `STALE_WRITERS` (`lib/privacy/stale-writers.ts`; forks use `registerStaleWriter()`, and declare columns their own erasure hook scrubs with `registerScrubbedColumns()`), enforced the same way by `tests/unit/lib/privacy/stale-writers.test.ts` — and the same never-delete rule applies. Never call `prisma.user.delete()` directly — route account deletion through `requestUserErasure()` (which records it, then runs `eraseUser()`), and subject access through `exportUserData()`. See `.context/privacy/data-erasure.md` and `.context/privacy/data-export.md`.
- **In a fork, every edit to a file an upstream tier owns (Sunrise, or a framework you build on) gets a divergence-ledger row in the same PR** — the ledger is `.context/app/platform-divergences.md` in a leaf fork, including a leaf on a framework, and `.context/framework/platform-divergences.md` in a framework-tier fork. A leaf on a framework never writes the framework's ledger, which arrives with the framework. Create yours on the first such edit if it does not exist, and read it before resolving any conflict in an upstream sync. The row shape and the sync steps that retire rows are in [`CUSTOMIZATION.md`](./CUSTOMIZATION.md#the-divergence-ledger). Filling a `lib/app/*` scaffold your upstream shipped empty, or your tier's back-relation zone at the end of `Org` or `User`, is not a divergence; on a leaf built on a framework, editing a scaffold the framework filled is. Sunrise itself has no upstream and creates neither file.
- **`CHANGELOG.md` follows the public surface** — when a PR adds, removes, or changes a named seam, a documented public API, or a published Prisma model interface (see [`VERSIONING.md`](./VERSIONING.md#public-surface-contract-tight-definition)), append a bullet to `CHANGELOG.md`'s `## [Unreleased]` section as part of the same PR using [Keep-a-Changelog](https://keepachangelog.com/en/1.1.0/) categories (Added / Changed / Deprecated / Removed / Fixed / Security). PRs that don't touch the public surface (internal refactors, tests, docs, chores) deliberately do **not** belong in the CHANGELOG — adding noise dilutes the signal forks rely on. `/pre-pr` step 5d flags public-surface diffs that omit a CHANGELOG entry.

## MCP Integration

### Next.js DevTools (Required)

**Always call `mcp__next-devtools__init` first** — do this without asking when starting work.

Use for: diagnostics, route inspection, runtime errors, browser automation, Next.js docs.

### Context7 (Library Docs)

Use for external library docs: `resolve-library-id` → `query-docs`. Essential for current Next.js/Prisma/Tailwind patterns.

## HCE Hub coordination (optional)

Some checkouts are coordinated through the HCE Hub over the `hce-hub` MCP
server. **This file deliberately carries no Hub project identity**: every fork
inherits it, and a block naming Sunrise's own project would point a fork's
agents at the wrong project and the platform maintainers' process.

- **No `hce-hub` tools in your tool list** — skip this section. Nothing else
  here depends on it; the workflow without the Hub is
  [`.context/workflow.md`](./.context/workflow.md).
- **`hce-hub` tools present** — the checkout's bootstrap (project identity,
  process tiers, gates) lives in `CLAUDE.local.md`, which is gitignored and
  loaded alongside this file. If it is missing, generate it with the Hub's
  `get_project_bootstrap` tool and save the block there before planning
  anything.

A Hub-coordinated fork may instead commit its own bootstrap to its copy of this
file. Sunrise no longer ships the `hce-hub:bootstrap` markers, so once a fork
has resolved the one sync that removed Sunrise's block (keep your own block
when it conflicts), later syncs leave it alone. See
[`CUSTOMIZATION.md`](./CUSTOMIZATION.md#1-first-steps).

## Gates before a PR

In this order. Read **exit codes**, not piped output — a pipeline that swallows
a failure reports success.

1. `/pre-pr` — the platform's own checklist (`npm run validate:changed` plus a
   scoped test run and the anti-pattern scans), including the public-surface checks.
2. `/security-review`
3. `/code-review`
4. `npm run format`

Fix review findings as new commits; never amend a reviewed commit.

## Essential Commands

```bash
# Development
npm run dev                    # Start dev server
npm run validate               # CHANGELOG + Node version + type-check + lint + format (Prettier + Prisma)
npm run validate:changed       # ...lint + Prettier on changed files only (what /pre-pr runs)

# Database
npm run db:migrate:dev         # Create and apply migration (dev only)
npm run db:migrate:deploy      # Apply pending migrations (prod / CI)
npm run db:migrate:status      # Show migration status
npm run db:seed                # Apply new/changed seed units
npm run db:reset               # Drop, re-migrate, re-seed from scratch
npm run db:studio              # Open Prisma Studio

# Testing
npm run test:changed           # Tests this branch affects + whole-tree guards (fast; what /pre-pr runs)
npm run test:changed:coverage  # ...and gate coverage per changed file (≥80% each)
npm run test                   # Full suite — for a merge from main, a release cut, or the whole picture
npm run test:watch             # Watch mode
npm run smoke:chat             # Smoke: streaming chat handler vs real dev DB

# Docker
docker-compose up              # Start dev environment
docker-compose down            # Stop services
```

Full command reference: `.context/commands.md`

## Project-Specific Patterns

### Route Groups

```
app/
├── (auth)/        # Auth pages (login, signup) — minimal layout
├── (protected)/   # Authenticated routes — requires session
├── (public)/      # Public routes — marketing, landing
├── admin/         # Admin dashboard — creates /admin/* URLs (not a route group)
└── api/v1/        # Versioned API endpoints
```

**Route groups** `(name)` organize code without affecting URLs. **Regular folders** like `admin/` create URL segments.

**Adding pages:** Same layout → add to existing group. Different layout → create new group or folder.

### Imports

Always use the `@/` path alias — never relative paths. Enforced by ESLint (`no-restricted-imports`).

```typescript
import { logger } from '@/lib/logging'; // ✅
import { Button } from '@/components/ui/button';
import { FormError } from '@/components/forms/form-error'; // ✅ even for sibling files
import { logger } from '../../lib/logging'; // ❌
import { FormError } from './form-error'; // ❌ no exception for siblings
```

**Why no sibling-import exception:** Sunrise is a starter template. Downstream forks copy folders, rename modules, and split capsules — `@/` survives those moves; `./` breaks silently. A single mechanical rule is also grep-checkable by `/pre-pr` and `/code-review`, removes "is this local or cross-module?" judgment, and avoids the slow drift toward inconsistency that exception-laden rules invite. We accept the cost: cohesive capsules (`components/forms/`, `components/admin/orchestration/workflow-builder/`) read slightly more verbosely than they would with `./` siblings. That trade is intentional, not an oversight.

### API Response Format

```typescript
// Success
{ success: true, data: { ... }, meta?: { ... } }

// Error
{ success: false, error: { code: "ERROR_CODE", message: "...", details?: { ... } } }
```

### Key Utilities

| Need                  | Utility                                                              | Location                                |
| --------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| API responses         | `successResponse()`, `errorResponse()`                               | `lib/api/responses.ts`                  |
| Auth guards           | `withAuth()`, `withAdminAuth()`                                      | `lib/auth/guards.ts`                    |
| Rate-limit policy     | `RATE_LIMIT_POLICY`, `findRateLimitRule()`                           | `lib/security/rate-limit-policy.ts`     |
| Rate-limit dispatcher | `applyRateLimit()` (called from `proxy.ts`)                          | `lib/security/rate-limit-middleware.ts` |
| Rate-limit primitives | `authLimiter`, `apiLimiter`, `chatLimiter`, etc. (per-flow sub-caps) | `lib/security/rate-limit.ts`            |
| Client IP             | `getClientIP()`                                                      | `lib/security/ip.ts`                    |
| Sanitization          | `escapeHtml()`, `sanitizeUrl()`                                      | `lib/security/sanitize.ts`              |
| User erasure (GDPR)   | `requestUserErasure()` → `eraseUser()`                               | `lib/privacy/erasure-requests.ts`       |
| Subject access (GDPR) | `exportUserData()`                                                   | `lib/privacy/export-user.ts`            |
| Server fetch          | `serverFetch()`                                                      | `lib/api/server-fetch.ts`               |
| Logging               | `logger.info()`, `logger.error()`                                    | `lib/logging/index.ts`                  |
| Local storage         | `useLocalStorage()`                                                  | `lib/hooks/use-local-storage.ts`        |
| Wizard state          | `useWizard()`                                                        | `lib/hooks/use-wizard.ts`               |
| Unmount-safe timer    | `useTimeout()`                                                       | `lib/hooks/use-timeout.ts`              |
| ETag / 304            | `computeETag()`, `checkConditional()`                                | `lib/api/etag.ts`                       |

## Skills

Use these for implementation tasks:

| Skill                               | Use For                                                |
| ----------------------------------- | ------------------------------------------------------ |
| `/api-builder`                      | REST API endpoints                                     |
| `/form-builder`                     | Forms with Zod + react-hook-form                       |
| `/component-builder`                | Reusable React components                              |
| `/page-builder`                     | New pages with layouts/metadata                        |
| `/testing`                          | Quick test patterns reference                          |
| `/test-plan`                        | Analyze code and produce a test plan                   |
| `/test-write`                       | Execute test plan with test-engineer agents            |
| `/test-review`                      | Confidence-scored test quality report (≥80 filter)     |
| `/test-fix`                         | Apply findings from a `/test-review` report            |
| `/test-coverage`                    | Find coverage gaps and untested files                  |
| `/test-triage`                      | Ledger-driven triage for codebase-wide remediation     |
| `/email-designer`                   | React Email templates                                  |
| `/docs-writer`                      | Create/update .context/ docs                           |
| `/docs-audit`                       | Check documentation accuracy                           |
| `/orchestration-agent-architect`    | Agentic design patterns, orchestration architecture    |
| `/orchestration-capability-builder` | Custom agent capabilities (Zod, registry, DB, binding) |
| `/orchestration-workflow-builder`   | Workflow DAGs with 15 step types                       |
| `/orchestration-knowledge-builder`  | Knowledge base setup (upload, embed, scope)            |
| `/orchestration-solution-builder`   | End-to-end orchestration solutions                     |

## Test Engineering

Testing has a dedicated command workflow. The commands break down into three jobs — pick the one that matches the situation, don't loop them together reflexively.

### Three Jobs

| Job         | When                                         | Commands                                                                                     |
| ----------- | -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| **Floor**   | Ongoing — raise quality on legacy test files | `/test-triage scan` → `worklist` → `rescan` · optionally `/test-fix from-rescan`             |
| **Ceiling** | One-shot — build out a critical module       | `/test-coverage` → `/test-plan coverage` → `/test-write plan` → `/test-review` → `/test-fix` |
| **Gate**    | Every PR — catch regressions before merge    | `/test-review` (branch diff) or `/test-review pr [number]` (PR comment)                      |

### Testing Commands

| Command          | Purpose                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `/test-plan`     | Analyze code and produce a phased, prioritized test plan                                                                               |
| `/test-write`    | Execute a plan by spawning test-engineer subagents                                                                                     |
| `/test-review`   | Confidence-scored quality report (filter ≥80). Writes `.reviews/tests-{slug}.md`. `pr` mode posts a GitHub PR comment.                 |
| `/test-fix`      | Apply findings from a `.reviews/tests-{slug}.md` report (`--all` or `--findings=N,N,N`). Second mode: `from-rescan <file>` for ledger. |
| `/test-coverage` | Find coverage gaps and untested files                                                                                                  |
| `/test-triage`   | Grade test files (Clean/Minor/Bad/Rotten) for codebase remediation                                                                     |

### Common Flows

**PR gate** (most common — every branch before merge):

```
/test-review pr            → review + post PR comment (silent if no findings ≥80)
/test-fix --all            → applies every finding ≥80 from the latest report
# OR: /test-fix --findings=1,3,5   → pick specific findings
# OR: /test-review                 → local-only branch diff → .reviews/tests-branch-{name}.md
```

`/test-review` is diagnostic, not a gate — it produces a confidence-scored report; the human (or PR reviewer) judges what to action. `/test-fix` does not re-audit after applying.

**Ceiling pass** (one-shot on a critical module):

```
/test-coverage lib/auth        → finds coverage gaps
/test-plan coverage lib/auth   → produces phased plan
/test-write plan               → executes (spawns test-engineer agents)
/test-review lib/auth          → audits quality
/test-fix --all                → applies findings
```

**Add tests for branch changes** (no existing tests yet):

```
/test-plan           → produces phased plan from branch diff
/test-write plan     → executes Sprint 1
/test-review         → audits what was written (writes .reviews/tests-branch-{name}.md)
/test-fix --all      → fixes findings
```

The chain stops at `/test-fix`. Re-run `/test-review` only if the source changed after fixes, or on the next PR — do not loop reflexively.

**Codebase-wide test remediation (Floor)** — legacy green-bar cleanup:

```
/test-triage scan <folder>       → grade files, write to ledger
/test-triage worklist            → see prioritised queue (Rotten first)
/test-triage fix <file>          → print both fix paths (A: rescan-driven fast path · B: full review)
/test-fix from-rescan <file>     → path A: apply ledger NOTES directly (Minor/Bad with specific findings)
/test-review <file> → /test-fix  → path B: full audit then apply (Rotten, or vague findings)
/test-triage rescan <file>       → re-grade after fix, update ledger
```

Use `/test-triage` for quality remediation across 360+ files — it grades cheaply via regex + narrow Sonnet pass and tracks progress across sessions. Use `/test-review` for branch-scoped audit (1–20 file pairs).

**Quick test for 1-2 files** (skips planning):

```
/test-write lib/auth/guards.ts    → inline plan + execute
```

### How It Works

`/test-review` writes a **confidence-scored report** to `.reviews/tests-{slug}.md`: 5 parallel Sonnet agents (assertion quality, coverage, mock realism, brittleness, alignment) score findings 0–100, and the report shows findings ≥80. There is no auto-loop — the user (or PR reviewer) reads the report and picks what to action. `/test-fix` consumes a report by slug or by most-recent mtime.

`/test-coverage` and `/test-plan` chain via structured output: `/test-plan` consumes coverage findings to build sprint-based plans; `/test-write` executes plans by spawning **test-engineer** subagents (defined in `.claude/agents/test-engineer.md`).

All commands default to branch diff mode but accept file/folder paths. The test-engineer agent reads `.context/testing/` for patterns and validates tests pass lint and type-check before completing.

### Agent vs Skill vs Commands

| Use                     | When                                                                |
| ----------------------- | ------------------------------------------------------------------- |
| **`/test-*` commands**  | Standard workflow — planning, writing, reviewing, coverage analysis |
| **test-engineer agent** | Spawned automatically by `/test-write` — don't invoke directly      |
| **`/testing` skill**    | Quick patterns reference, single test file guidance                 |

## Documentation

**Entry point:** `.context/substrate.md` — full navigation and AI usage patterns

> **Two namespace tiers are reserved for downstream forks — Sunrise core must
> never create files or tables under either.** `/app` is the **leaf-fork** tier
> (`.context/app/`, `lib/app/**` fork-owned scaffold, `components/app/**`, and
> `prisma/schema/app.prisma` — which ships empty; the platform's own app-domain
> models live in `prisma/schema/platform.prisma`). `/framework` is the
> **framework-layer** tier for forks that sit _between_ Sunrise and their own
> leaf forks (e.g. Daybreak): `lib/framework/`, `components/framework/`,
> `.context/framework/`, `prisma/schema/framework-*.prisma`, and the
> `framework_` table prefix. Keeping
> both empty upstream is what lets a fork's files there merge cleanly. Sunrise
> platform docs go under a named domain folder (below); the app boot seam is
> `lib/app/bootstrap.ts` (empty `initApp()`). See
> [`CUSTOMIZATION.md`](./CUSTOMIZATION.md#the-appplatform-model).

| Domain                   | Path                                                      | Key Content                                                                                                                                      |
| ------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Architecture             | `.context/architecture/`                                  | System design, deployment                                                                                                                        |
| CI Pipeline              | `.context/architecture/ci.md`                             | GitHub Actions pipeline; public/private-fork adaptation, `CI_TEST_SCOPE` knob, GHAS-skip, sharding, the two forker gotchas                       |
| Checks & Gates           | `.context/architecture/checks.md`                         | "I found nothing" vs "I could not look" — the six channels, with the defect each one caused                                                      |
| Fork Init Seams          | `.context/architecture/fork-init-seams.md`                | The eleven `lib/app/*` seams; the rollback guarantee, the roster (derived, not written), and what per-registration isolation still needs         |
| Multi-Tenancy            | `.context/architecture/multi-tenancy.md`                  | Enabling the opt-in capability: `TENANCY_MODE=multi`, the role split, `db:tenancy:enable`; what a fork adds for its models; what the tests catch |
| Multi-Tenancy Design     | `.context/architecture/multi-tenancy-design.md`           | Binding design for the opt-in tenancy capability: the 2026-08-27 decisions, design principles, target architecture, assurance, spikes            |
| Multi-Tenancy Research   | `.context/architecture/multi-tenancy-research.md`         | Gap analysis: five isolation planes, control/commercial planes, ownership matrix, fork merge surface, provisions for forks                       |
| Authentication           | `.context/auth/`                                          | better-auth, sessions, guards                                                                                                                    |
| Authorization            | `.context/auth/authorization.md`                          | The policy seam and its four chokepoints; tier/ownership/org inputs; the owner-scoped list recipe; what is **not** behind the seam yet           |
| Access Explainer         | `.context/auth/access-explainer.md`                       | Roles and access (RBAC) at `/admin/access`: the role tables, each viewer's slice derived from the registrations; the audiences; the seam         |
| API                      | `.context/api/`                                           | Endpoints, responses, client                                                                                                                     |
| Database                 | `.context/database/`                                      | Prisma schema, migrations, seeding                                                                                                               |
| Security                 | `.context/security/`                                      | Rate limiting, headers, CORS                                                                                                                     |
| Privacy                  | `.context/privacy/`                                       | Consent, erasure (Art. 17), subject access (Art. 15) and its source manifest; org export / erasure and the org manifest (§106)                   |
| LLM Privacy Layer        | `.context/privacy/llm-privacy-layer.md`                   | Masking personal data before external LLM calls: modes, the adapter seam, why a failed app init refuses, embeddings                              |
| Tenancy: Org Identity    | `.context/tenancy/identity.md`                            | `Org` / `OrgMembership`, the install-org invariant and its role rule, the lifecycle API and its rules, credential `orgId`, what a fork may add   |
| Tenancy: Support Access  | `.context/tenancy/support-access.md`                      | An org's consent for vendor support to enter it: `OrgSupportGrant`, who may grant and revoke, levels, bounds, privacy                            |
| Tenancy: Entitlements    | `.context/tenancy/entitlements.md`                        | Switches an app registers and platform staff set per org; nothing set vs set to none, `whenNothingSet`, why the read fails closed                |
| Billing                  | `.context/billing/billing.md`                             | Plans, the provider adapter, `BILLING_PROVIDER=stripe`; webhook replay and reorder, lapsed subscriptions, one usage report per period            |
| Prepaid Balances         | `.context/billing/prepaid-balances.md`                    | Spec (§144): charging for AI use in prepaid credits only; pricing rules, the price book, lots, the reserve check, top-up                         |
| Tenancy: Client Domains  | `.context/tenancy/domains.md`                             | Spec (§140): host → org in the proxy, subdomain names and the 90-day hold, sign-in once, admin on install host, custom domains                   |
| Tenancy: Context         | `.context/tenancy/context.md`                             | `getTenantContext` / `runAsOrg` / `runAsSystem` / `forEachOrg`, the guards' read rule, the `x-sunrise-org` resolver seam, the data layer         |
| Tenancy: Row Isolation   | `.context/tenancy/isolation.md`                           | The `org_isolation` policy, `db:tenancy:enable\|disable`, the required role split + `MIGRATE_DATABASE_URL`, the derived T-series drift probes    |
| Problem Log              | `.context/errors/problem-log.md`                          | What failed in each org, for its admins: `recordFailure()`, the codes seam, what is and is not kept, the staff lookup by reference               |
| Logging                  | `.context/logging/`                                       | Structured logging, request ctx                                                                                                                  |
| Testing                  | `.context/testing/`                                       | Patterns, mocking, async                                                                                                                         |
| Email                    | `.context/email/`                                         | Templates, sending                                                                                                                               |
| Workflow                 | `.context/workflow.md`                                    | Git, commits, PR process                                                                                                                         |
| AI Orchestration         | `.claude/docs/agent-orchestration.md`                     | Architectural rules for Claude Code sessions (platform-agnostic core, file paths)                                                                |
| Orchestration Spec       | `.context/orchestration/meta/functional-specification.md` | **Canonical** — what the system does (every step type, capability, route, schema model)                                                          |
| Orchestration Decisions  | `.context/orchestration/meta/architectural-decisions.md`  | Why each choice was made; alternatives rejected and the reasons                                                                                  |
| Orchestration Roadmap    | `.context/orchestration/meta/improvement-priorities.md`   | Prioritised improvements against actual deployment profile                                                                                       |
| Orchestration Hosting    | `.context/orchestration/meta/hosting-requirements.md`     | What it takes to run in production; platform comparison                                                                                          |
| Orchestration Meta Index | `.context/orchestration/meta/README.md`                   | Index for the 8 meta docs (spec, decisions, roadmap, commercial, QA)                                                                             |
| Orchestration Overview   | `.context/admin/orchestration.md`                         | Admin operator landing — quick start and pointers to admin sub-pages                                                                             |
| Solution Builder         | `.context/admin/orchestration-solution-builder.md`        | Problem-to-solution guide, 5 worked examples                                                                                                     |
| Capabilities Guide       | `.context/admin/orchestration-capabilities-guide.md`      | How to create capabilities, BaseCapability ref                                                                                                   |
| Workflows Guide          | `.context/admin/orchestration-workflows-guide.md`         | Step types, error strategies, templates, extending                                                                                               |
| LLM Providers            | `.context/orchestration/llm-providers.md`                 | Provider abstraction, cost tracking                                                                                                              |
| Capabilities             | `.context/orchestration/capabilities.md`                  | Tool dispatcher, built-ins, rate limits                                                                                                          |
| Streaming Chat           | `.context/orchestration/chat.md`                          | Chat handler, tool loop, context builder                                                                                                         |
| Knowledge Base           | `.context/orchestration/knowledge.md`                     | Document ingestion, chunking, vector search                                                                                                      |
| Workflows                | `.context/orchestration/workflows.md`                     | DAG validator, step types, error codes                                                                                                           |
| Workflow Versioning      | `.context/orchestration/workflow-versioning.md`           | Publish/draft/rollback model, execution pinning, audit events                                                                                    |
| Cost Estimation          | `.context/orchestration/cost-estimation.md`               | Generic pre-run USD estimate service; empirical/heuristic modes; trigger-UI recipe                                                               |
| Step Provenance          | `.context/orchestration/provenance.md`                    | `output.sources` contract, engine capture, approval/trace UI pills, opt-in guard rule                                                            |
| Agent Field Registry     | `.context/orchestration/agent-fields.md`                  | Single source of truth for `AiAgent` config fields; how to add a field, derived vs parity-tested surfaces, fork seam                             |
| Platform Agents          | `.context/orchestration/platform-agents.md`               | Sunrise's own agents as code definitions, one instance per org; who owns which field; the reconcile, its five callers and its fork seam          |
| Patterns & Steps         | `.context/orchestration/patterns-and-steps.md`            | The 21 canonical patterns, step→pattern relationships, author guidance                                                                           |
| Orchestration Engine     | `.context/orchestration/engine.md`                        | Runtime executor, registry, events, strategies                                                                                                   |
| Tracing (OTEL plug-in)   | `.context/orchestration/tracing.md`                       | Tracer interface, no-op default, OTEL adapter, span tree, attributes                                                                             |
| External Calls           | `.context/orchestration/external-calls.md`                | HTTP executor, outbound rate limits, auth, response caps                                                                                         |
| Resilience & Errors      | `.context/orchestration/resilience.md`                    | Circuit breaker, fallback, budget UX, input guard                                                                                                |
| Output Guard             | `.context/orchestration/output-guard.md`                  | Topic boundaries, PII detection, brand voice                                                                                                     |
| Agent Visibility         | `.context/orchestration/agent-visibility.md`              | Visibility modes, invite tokens, access control                                                                                                  |
| API Keys                 | `.context/orchestration/api-keys.md`                      | Self-service API keys, scopes, key resolution                                                                                                    |
| MCP Server               | `.context/orchestration/mcp.md`                           | MCP protocol, tools, resources, keys, audit                                                                                                      |
| Orchestration Admin API  | `.context/orchestration/admin-api.md`                     | Agents, capabilities, chat, knowledge, executions                                                                                                |
| Orchestration Endpoints  | `.context/api/orchestration-endpoints.md`                 | Admin HTTP reference — full table of every admin route                                                                                           |
| Provider Selection       | `.context/orchestration/provider-selection-matrix.md`     | Tier classification, decision heuristic, model audit workflow                                                                                    |
| Consumer Chat API        | `.context/api/consumer-chat.md`                           | End-user chat endpoints, agent visibility, rate limits                                                                                           |
| Document Ingestion       | `.context/orchestration/document-ingestion.md`            | Multi-format parsing, PDF preview flow, parser arch                                                                                              |
| Scheduling & Webhooks    | `.context/orchestration/scheduling.md`                    | Cron schedules, webhook triggers, scheduler tick                                                                                                 |
| Data Retention & Pruning | `.context/orchestration/retention.md`                     | Scheduled purge of aged conversations/executions/evals/logs; terminal-only, coherent windows                                                     |
| Inbound Triggers         | `.context/orchestration/inbound-triggers.md`              | Slack / Postmark / generic-HMAC adapters, replay protection, per-channel payload tables                                                          |
| Event Hooks              | `.context/orchestration/hooks.md`                         | In-process dispatch, outbound webhooks vs internal handlers                                                                                      |
| Client Analytics         | `.context/orchestration/analytics.md`                     | Popular topics, unanswered questions, engagement, gaps                                                                                           |
| Autonomous Orchestration | `.context/orchestration/autonomous-orchestration.md`      | Orchestrator step, workflows vs autonomous, when to use each                                                                                     |
| Backup & Restore         | `.context/orchestration/backup.md`                        | Export/import config, schema versioning, ImportResult                                                                                            |
| Experiments (A/B)        | `.context/orchestration/experiments.md`                   | Variants, lifecycle (draft→running→completed), run API                                                                                           |
| Embed Widget             | `.context/orchestration/embed.md`                         | Token auth, CORS, widget.js loader, Shadow DOM chat                                                                                              |
| SSE Bridge               | `.context/api/sse.md`                                     | `sseResponse` helper, framing, sanitization                                                                                                      |
| Orchestration Dashboard  | `.context/admin/orchestration-dashboard.md`               | Admin landing page, data sources, layout                                                                                                         |
| Agents List / Pages      | `.context/admin/orchestration-agents.md`                  | List, create, edit shells; table, bulk export                                                                                                    |
| Agent Form               | `.context/admin/agent-form.md`                            | 6-tab create/edit form, FieldHelp reference                                                                                                      |
| Agent Profiles (admin)   | `.context/admin/orchestration-agent-profiles.md`          | Shared persona / voice / guardrails library, attached-agent counts                                                                               |
| Agent Profiles (runtime) | `.context/orchestration/agent-profiles.md`                | Inheritance resolver, override/append modes, composition order                                                                                   |
| Capabilities List        | `.context/admin/orchestration-capabilities.md`            | Table, category filter, agents-using count                                                                                                       |
| Capability Form          | `.context/admin/capability-form.md`                       | 4 tabs, visual builder ↔ JSON editor, safety                                                                                                     |
| Providers List           | `.context/admin/orchestration-providers.md`               | Card grid, status dots, env-var-only security                                                                                                    |
| Provider Form            | `.context/admin/provider-form.md`                         | 4-flavor selector, reverse-mapping on edit                                                                                                       |
| Provider Models (admin)  | `.context/admin/orchestration-provider-models.md`         | Matrix view, decision heuristic, model form                                                                                                      |
| Provider Audit Guide     | `.context/admin/orchestration-provider-audit-guide.md`    | Walkthrough: run the built-in audit workflow, tamper test                                                                                        |
| Costs & Budget           | `.context/admin/orchestration-costs.md`                   | Summary, trend, savings, settings singleton                                                                                                      |
| Workflow Builder         | `.context/admin/workflow-builder.md`                      | React Flow canvas, palette, step registry                                                                                                        |
| Learning UI              | `.context/admin/orchestration-learn.md`                   | Pattern explorer, advisor chatbot, quiz, tabbed hub                                                                                              |
| Knowledge Base UI        | `.context/admin/orchestration-knowledge-ui.md`            | Document management, upload, search test                                                                                                         |
| Chat Interface           | `.context/admin/orchestration-chat-interface.md`          | Reusable SSE chat component, embedded mode                                                                                                       |
| Conversations (admin)    | `.context/admin/orchestration-conversations.md`           | Conversation list, trace viewer, tagging, export                                                                                                 |
| Evaluations UI           | `.context/admin/orchestration-evaluations.md`             | Evaluation runner, annotations, completion flow                                                                                                  |
| Evaluation Metrics       | `.context/orchestration/evaluation-metrics.md`            | Named-metric scoring (faithfulness, groundedness, relevance), rescore                                                                            |
| Dataset-driven Evals     | `.context/orchestration/evaluations.md`                   | Phase 1 batch runs: datasets, grader registry, worker, polymorphic subject                                                                       |
| Observability Dashboard  | `.context/admin/orchestration-observability.md`           | Dashboard metrics, trace viewers, logging audit                                                                                                  |
| Live Engine (admin)      | `.context/admin/orchestration-executions-live-engine.md`  | Stuck-execution dashboard (embedded above the executions list), force-fail action, lease inspector, stuck-threshold setting                      |
| Analytics (admin)        | `.context/admin/orchestration-analytics.md`               | Usage, popular topics, unanswered, feedback, gaps                                                                                                |
| Audit Log (admin)        | `.context/admin/orchestration-audit-log.md`               | Immutable config change log, entity filters                                                                                                      |
| Approval Queue (admin)   | `.context/admin/orchestration-approvals.md`               | Pending approvals list, approve/reject, sidebar badge                                                                                            |
| Setup Wizard             | `.context/admin/setup-wizard.md`                          | 5-step guided setup flow, resume behavior                                                                                                        |
| Config Health            | `.context/admin/config-health.md`                         | Missing optional config surfaced to admins: the checks, presence-only rule, `lib/app/config-health.ts` seam                                      |
| Waitlist                 | `.context/waitlist/overview.md`                           | Pre-launch waitlist: the config seam (the on switch), join rules, tenancy, privacy (§125)                                                        |
| Contextual Help          | `.context/ui/contextual-help.md`                          | `<FieldHelp>` directive for form fields                                                                                                          |
| Admin Page Parts         | `.context/ui/admin-page-parts.md`                         | Page header, section card, table card, settings row, note: no page title of its own, nothing on the canvas but cards, ⓘ only for help            |
| Form Save Errors         | `.context/ui/form-errors.md`                              | `<SaveError>` + `useSaveFailure()`: one way every form shows a failed save, beside Save; `check:save-errors` fails a hand-drawn box              |
| UI Hooks                 | `.context/ui/hooks.md`                                    | `useLocalStorage`, `useWizard`, `useTimeout`                                                                                                     |
| Per-Surface Theming      | `.context/ui/surface-theming.md`                          | `data-surface` seam: proxy classification, `<SurfaceSync>`, fork-owned `brand-theme.css`, the six design constraints                             |
| Interface Languages      | `.context/ui/i18n.md`                                     | next-intl without routing; the catalogue, the locale resolution order, `User.locale` / org default / cookie, named formats, the pseudo-locale    |

## Troubleshooting

**Database connection fails:**

- Check `DATABASE_URL` in `.env.local`
- In Docker: use `db` not `localhost`

**Build fails:**

- Run `npm run type-check` for errors
- Run `npx prisma generate` after schema changes

**Lint dies with ENOENT before reading any source file:**

- Stale paths in the ESLint cache (see the `coverage/**` note in `eslint.config.mjs`)
- Run `npm run clean:cache` — the toolchain caches are `.eslintcache` and
  `.prettiercache` at the repo root, so `rm -rf .next` no longer clears them (#677)

**Auth not working:**

- Verify `BETTER_AUTH_SECRET` is set
- Check `BETTER_AUTH_URL` matches app URL

**Peer dependency warnings (better-auth/Prisma):**

- Expected — `.npmrc` has `legacy-peer-deps=true`
- No action required

## Next.js agent rules

`next dev` (16.4+) keeps a version-matched agent-rules block in `AGENTS.md` and
no longer writes one here. Commit that file when it changes; this import is how
Claude Code reads it.

@AGENTS.md
