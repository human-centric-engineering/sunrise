# Capability Builder — Gotchas

## Slug Triple-Match

The `slug` must be identical in three places:

1. `BaseCapability.slug` property
2. `functionDefinition.name` field
3. `AiCapability.slug` in the database row

A mismatch causes **silent failures** — the dispatcher can't route to the handler, or the LLM sees a tool name that doesn't match any registered handler.

## Zod Schema vs JSON Schema Duality

The capability has TWO schemas that must be **semantically equivalent but are syntactically different**:

- `schema` (protected) — Zod schema, used by `validate()` to parse raw LLM args
- `functionDefinition.parameters` — OpenAI-compatible JSON Schema, shown to the LLM

If these diverge, the LLM will send args that pass the JSON Schema but fail Zod validation (or vice versa). Common mismatches:

- Zod has `.min(1)` but JSON Schema is missing `minLength`
- Zod field is `.optional()` but JSON Schema lists it in `required`
- Zod uses `.int()` but JSON Schema says `type: "number"` instead of `type: "integer"`

## executionHandler for Internal Type

For `executionType: "internal"`, the `executionHandler` field must match the **class name** exactly (e.g., `"LookupOrderCapability"`). This is how the dispatcher routes to the correct in-memory handler.

For `api` and `webhook` types, `executionHandler` must be a valid URL, validated by `checkSafeProviderUrl` on both client and server.

## Don't Catch CapabilityValidationError

`CapabilityValidationError` is thrown by `validate()` and **caught by the dispatcher**, which wraps it in `{ success: false, error: { code: 'invalid_args' } }`. Never catch it inside `execute()` — your `execute()` method receives pre-validated, typed args.

## customRateLimit Override

The `customRateLimit` on the `AiAgentCapability` pivot row **overrides** (not adds to) the base capability's `rateLimit` for that specific agent. Setting it to `null` falls through to the base rate limit.

## Default-Allow vs Default-Deny

- `dispatch()` is **default-allow** — no `AiAgentCapability` row means use base capability defaults. Backend/CLI callers can dispatch without admin wiring.
- `getCapabilityDefinitions()` is **default-deny** — only capabilities with an explicit `AiAgentCapability` row (`isEnabled: true`) AND active `AiCapability` AND registered handler are returned to the LLM.

This means: a capability can work when dispatched manually but be invisible to an agent if the binding row is missing.

## Built-in Capabilities Are isSystem: true

The built-in capabilities (`search_knowledge_base`, `get_pattern_detail`, `estimate_workflow_cost`, `read_user_memory`, `write_user_memory`, `escalate_to_human`, `call_external_api`, `run_workflow`, `upload_to_storage`, `apply_audit_changes`, `add_provider_models`, `deactivate_provider_models`) are seeded with `isSystem: true` and **cannot be deleted** via the API. To give an agent access, bind the existing capability — don't create a new one with the same slug.

**`isSystem` is reserved for Sunrise core — keep it `false` on app/fork rows.** It confers a protected lifecycle (undeletable, undeactivatable, excluded from backup/export), not a "built-in look" badge. The `POST /capabilities` API can't set it (`createCapabilitySchema` has no `isSystem` field), so the **seed path is the only way to reach it** — and a core seed copied as a template will silently elevate your app capability. The same applies to `AiAgent` and `AiAgentProfile`. See the app-agent seed scaffold and rationale in `/orchestration-solution-builder` (`templates/app-agent-seed.md`).

## No next/\* Imports

`lib/orchestration/` is platform-agnostic. Never import from `next/headers`, `next/server`, etc. in capability files. If you need request context, it should come through `CapabilityContext.entityContext`.

## Dispatcher Pipeline Order Matters for Debugging

The pipeline runs in sequence and returns on first failure. If you're seeing `capability_inactive` but the capability exists, check that `isActive: true` on the DB row. If you're seeing `unknown_capability`, the handler isn't registered in `registry.ts`. The error code tells you exactly which step failed.

## `isIdempotent` Default Is `false` — Leave It Alone Unless Provably Safe

The dispatch cache (`AiWorkflowStepDispatch`) deduplicates side effects on re-drive after crashes. Capabilities default to `isIdempotent: false`, meaning the cache is **active** — second invocations with the same `(executionId, stepId)` return the cached result instead of re-firing. Set `true` only when the capability is naturally rerun-safe (idempotent PUTs, vendors that handle `Idempotency-Key` themselves, pure reads). A `true` on a destructive capability silently doubles writes on retry — there is no second guard.

## `customConfig` Env-Var Templating Is Read-Time, Not Save-Time

Stringy `customConfig` fields (`forcedUrl`, `forcedHeaders` on `call_external_api`; `url`, `headers` on workflow `external_call`) accept the `${env:VAR}` template. The literal stays in the DB; resolution happens on every call. Goal of "secret never in DB" is only met by read-time resolution — rotation is `change one env var`, no binding edit needed. Missing env var at call time surfaces as `invalid_binding` (capability path) or `ExecutorError('missing_env_var')` (workflow step). Strict pattern `[A-Z][A-Z0-9_]*` — a typo can't accidentally match a real env var.

## `call_external_api` Is Multipart-Aware

For vendors that need `multipart/form-data` (Gotenberg HTML→PDF, file-upload APIs), pass `multipart: { files: [...], fields: {...} }` instead of `body`. The two are **mutually exclusive** (Zod refine). HMAC auth + multipart is rejected as `multipart_hmac_unsupported` — the boundary varies so signatures aren't deterministic.

## `processesPii = true` Requires `redactProvenance` — Enforced at Registration

Capabilities that handle customer PII (emails, phones, free-text memory values, transcripts, addresses, bearer tokens, secrets) MUST set `processesPii = true` AND override `redactProvenance()`. The dispatcher's registry runs `Object.prototype.hasOwnProperty.call(proto, 'redactProvenance')` at registration time — a capability that declares `processesPii = true` but inherits the default redactor throws on `registerBuiltInCapabilities()` (the error names the capability and the missing override). This is a one-way ratchet: opting in costs nothing if your data turns out to be safe, but inheriting the default redactor when you process PII leaks customer data into every conversation audit row (`AiMessage.provenance.capabilityCalls[]`). Use the helpers in `lib/security/redact.ts` (`maskEmail`, `maskPhone`, `maskBearerToken`, `redactedString`, `maskKeysInObject`) — see the SKILL.md "Provenance & PII" section for the `read_user_memory` worked example.

## Provenance redaction is for the audit row, not the LLM

`redactProvenance()` only shapes what gets persisted onto `AiMessage.provenance.capabilityCalls[]` for the durable audit bundle. The LLM still sees the un-redacted `CapabilityResult` envelope the dispatcher returns to it — that's the source of truth for the model's reasoning loop. A common mistake is to over-redact and break the LLM's ability to use the result; the redactor is only invoked on the audit-write path, not on the dispatcher's return.

It does not touch the saved conversation either: the tool message (`AiMessage.content`, `metadata.result`) and the evaluation log keep the full result unless the capability overrides `storedResult(args, result)`. Override it when a result carries other people's details the conversation should not keep. A later turn's model sees only that stored form, so keep what it needs (ids, statuses). See `.context/security/pii-redaction.md`.

## In-Chat Approvals Route Through `run_workflow`

The dispatcher's `requires_approval` failure code stays admin-only — chat clients render Approve / Reject cards by routing through workflow `human_approval` pauses via the `run_workflow` capability, not by extending the capability dispatcher. Capability-level (non-workflow) in-chat approvals are explicitly out of scope; if a partner needs one, author a one-step workflow with `human_approval` and bind `run_workflow` to the agent.
