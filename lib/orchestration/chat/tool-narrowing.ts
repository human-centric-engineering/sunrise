/**
 * Tool-narrowing seam
 *
 * Lets a fork choose, per chat turn, which of an agent's tools the person on
 * the other end is offered — without building one agent per role. A narrower
 * is handed the turn (agent, person, context, scope hint) and the names of the
 * tools the agent is bound to, and returns the names to keep.
 *
 * **A narrower only ever NARROWS.** A name it returns that the agent does not
 * already bind is dropped, so a narrower cannot grant a tool. When several are
 * registered the turn is offered what every one of them kept (their
 * intersection). An empty registry leaves the offered list byte-for-byte
 * unchanged.
 *
 * **It fails closed.** A narrower is an access policy: the fork registered it
 * because some people must not be offered some tools. Falling back to the full
 * list when it cannot run would widen access under a log line, so:
 *
 *  - a narrower that throws, rejects, has not settled within
 *    {@link TOOL_NARROWER_TIMEOUT_MS}, or returns something that is not an
 *    array of strings leaves the turn with **no tools** (logged as an error);
 *  - a fork init that throws leaves **every** turn with no tools until it is
 *    fixed (the registry is rolled back as for every fork seam, and the failure
 *    is remembered — see `.context/architecture/fork-init-seams.md`).
 *
 * The chat still answers; it just cannot call a tool. That is an outage of
 * tools, preferred to a quiet widening.
 *
 * The handler applies the narrowed list to both the tool definitions sent to the
 * model and the set dispatch accepts, so a narrowed-out name the model emits
 * anyway is refused. Each capability's own access check still runs at dispatch.
 *
 * **A workflow the chat starts is narrowed too** (t-1266). The chat turn hands
 * `run_workflow` the person it was for ({@link WorkflowToolNarrowing}); the run
 * saves it on `AiWorkflowExecution.toolNarrowing`, so it survives an approval
 * pause and a resume. Each `agent_call` step (and each `orchestrator`
 * delegation, which runs through it) then narrows its agent's tools for that
 * person, with `request.workflow` set; a fixed `tool_call` step whose tool the
 * narrowers drop is refused. A workflow started any other way (a schedule, a
 * webhook, an admin run or rerun) is not narrowed.
 *
 * Platform-agnostic: no Next.js imports.
 */

import { z } from 'zod';
import { logger } from '@/lib/logging';
import { createAppInitGate, restoreMap } from '@/lib/fork-init';
import { initAppToolNarrowers } from '@/lib/app/tool-narrowers';
import { withTimeout } from '@/lib/utils/with-timeout';

/**
 * How long a narrower may take before the turn gives up on it. It runs before
 * the first token, so a hung role lookup would otherwise stall every turn for
 * the agent with nothing logged. A timeout is treated like a throw: no tools.
 */
export const TOOL_NARROWER_TIMEOUT_MS = 5_000;

/** The turn a narrower decides on. */
export interface ToolNarrowingRequest {
  agentId: string;
  agentSlug: string;
  /**
   * The caller. For an anonymous embed widget visitor this is the synthetic
   * `embed_<hash>` visitor id, not a `User.id`: check {@link embedVisitorId}
   * before looking it up as a user.
   */
  userId: string;
  /** Set only when the caller is an anonymous embed widget visitor, to the same id as `userId`. */
  embedVisitorId?: string;
  conversationId: string;
  contextType?: string;
  contextId?: string;
  /**
   * `ChatRequest.scope`, as the consumer sent it. A **hint** from an untrusted
   * request body, never authority: do not widen anything on its say-so. It is
   * safe to narrow on, since narrowing can only take tools away.
   */
  scope?: Readonly<Record<string, string>>;
  /** The names of the tools the agent is bound to this turn, before any narrowing. */
  offered: readonly string[];
  /**
   * Set when the narrowing is for a step of a workflow the chat started with
   * `run_workflow`, not for the chat turn itself. The person fields above are
   * the chat turn's; `agentId` / `agentSlug` are the step's agent (for a
   * `tool_call` step, the agent whose `run_workflow` call started the run).
   * Absent on a chat turn.
   */
  workflow?: {
    /** The slug of the workflow `run_workflow` started. */
    slug: string;
    /** `AiWorkflowExecution.id`. */
    executionId: string;
    /** `WorkflowStep.id` (an `orchestrator` delegation's synthetic id included). */
    stepId: string;
  };
}

/**
 * The person a chat turn was for, carried into a workflow it starts so the
 * run's steps are narrowed for them. Set on `CapabilityContext.toolNarrowing`
 * by the chat handler (and by the `agent_call` / `tool_call` executors of a
 * narrowed run, so a nested `run_workflow` carries it on).
 */
export interface ToolNarrowingPerson {
  userId: string;
  embedVisitorId?: string;
  conversationId: string;
  contextType?: string;
  contextId?: string;
  /** The chat request's scope: a hint, never authority. */
  scope?: Readonly<Record<string, string>>;
  /**
   * The agent dispatching the call that carries this. A `run_workflow` it
   * starts narrows the run's `tool_call` steps as this agent's.
   */
  startedBy: { agentId: string; agentSlug: string };
}

/** What a narrowed run saves on `AiWorkflowExecution.toolNarrowing`. */
export interface WorkflowToolNarrowing extends ToolNarrowingPerson {
  /** The slug of the workflow this run is of. */
  workflowSlug: string;
}

const MAX_ID = 512;

/**
 * Reads `AiWorkflowExecution.toolNarrowing` back on resume. The column is
 * written only by the engine from `run_workflow`, but it is JSON, so it is
 * parsed rather than trusted: a value that fails this narrows to no tools.
 */
export const workflowToolNarrowingSchema = z
  .object({
    userId: z.string().min(1).max(MAX_ID),
    embedVisitorId: z.string().min(1).max(MAX_ID).optional(),
    conversationId: z.string().min(1).max(MAX_ID),
    contextType: z.string().max(MAX_ID).optional(),
    contextId: z.string().max(MAX_ID).optional(),
    scope: z.record(z.string(), z.string()).optional(),
    startedBy: z.object({
      agentId: z.string().min(1).max(MAX_ID),
      agentSlug: z.string().min(1).max(MAX_ID),
    }),
    workflowSlug: z.string().min(1).max(MAX_ID),
  })
  .strict();

/**
 * A run's narrowing as an executor sees it on `ExecutionContext.toolNarrowing`:
 * the saved person, or `'unreadable'` when the saved value failed
 * {@link workflowToolNarrowingSchema} — which narrows every step to no tools.
 */
export type RunToolNarrowing = WorkflowToolNarrowing | 'unreadable';

/**
 * The person a narrowed run is for, without the run's own workflow slug, for
 * an executor to hand on (with itself as `startedBy`) to a capability it
 * dispatches. A `run_workflow` dispatched that way narrows the run it starts.
 */
export function narrowingPersonOf(
  run: WorkflowToolNarrowing
): Omit<ToolNarrowingPerson, 'startedBy'> {
  const { workflowSlug: _slug, startedBy: _startedBy, ...person } = run;
  return person;
}

/**
 * Read `AiWorkflowExecution.toolNarrowing` back on resume. `null` → `undefined`
 * (the run was not started from chat). A value that fails
 * {@link workflowToolNarrowingSchema} → `'unreadable'` and an error log: the
 * run was narrowed, so treating it as un-narrowed would widen access.
 */
export function readPersistedToolNarrowing(
  value: unknown,
  executionId: string,
  log: Pick<typeof logger, 'error'> = logger
): RunToolNarrowing | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = workflowToolNarrowingSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  log.error('tool-narrowing: saved narrowing on the run is malformed — its steps get no tools', {
    executionId,
    issues: parsed.error.issues.length,
  });
  return 'unreadable';
}

/**
 * Narrow the tools a step of a narrowed run is offered. `run` is
 * `ExecutionContext.toolNarrowing`: absent → `definitions` unchanged (the run
 * was not started from chat); `'unreadable'` → none, logged as an error;
 * otherwise {@link narrowOfferedTools} for the saved person, with
 * `request.workflow` set. `agent` is the step's agent; omit it to narrow as the
 * agent that started the run (a `tool_call` step).
 */
export async function narrowWorkflowStepTools<T extends { name: string }>(
  definitions: readonly T[],
  run: RunToolNarrowing | undefined,
  step: { executionId: string; stepId: string; agent?: { id: string; slug: string } }
): Promise<readonly T[]> {
  if (run === undefined) return definitions;
  if (run === 'unreadable') {
    logger.error("tool-narrowing: the run's saved narrowing is unreadable — offering no tools", {
      executionId: step.executionId,
      stepId: step.stepId,
    });
    return [];
  }
  const agent = step.agent ?? { id: run.startedBy.agentId, slug: run.startedBy.agentSlug };
  return narrowOfferedTools(definitions, {
    agentId: agent.id,
    agentSlug: agent.slug,
    userId: run.userId,
    ...(run.embedVisitorId ? { embedVisitorId: run.embedVisitorId } : {}),
    conversationId: run.conversationId,
    ...(run.contextType !== undefined ? { contextType: run.contextType } : {}),
    ...(run.contextId !== undefined ? { contextId: run.contextId } : {}),
    ...(run.scope ? { scope: run.scope } : {}),
    workflow: { slug: run.workflowSlug, executionId: step.executionId, stepId: step.stepId },
  });
}

/**
 * Returns the names of the tools to keep for this turn. May be async (e.g. a
 * role lookup). Return `request.offered` to keep everything; an empty array
 * offers nothing. Names the agent does not bind are ignored.
 */
export type ToolNarrower = (
  request: ToolNarrowingRequest
) => readonly string[] | Promise<readonly string[]>;

const narrowers = new Map<string, ToolNarrower>();

/** Set when the fork's init threw: every turn is offered no tools until a restart. */
let appInitFailed = false;

/**
 * Register a tool narrower. Idempotent by key: re-registering the same key
 * replaces the prior narrower (mirrors `registerGuardFloorContributor`). A
 * narrower can only take tools away. Call from `lib/app/tool-narrowers.ts`.
 *
 * @see .context/orchestration/chat.md — the app-author guide
 */
export function registerToolNarrower(key: string, narrower: ToolNarrower): void {
  narrowers.set(key, narrower);
}

/**
 * Run the fork's auto-wired init exactly once, lazily, before the first turn,
 * rolling a partial init back — see `lib/fork-init.ts`. Unlike the guard
 * seams, a rollback here is not a safe default: the empty registry offers every
 * bound tool, which is the widening the fork registered a narrower to prevent.
 * So the failure is remembered and every turn fails closed.
 */
const appInit = createAppInitGate({
  label: 'tool-narrowing: initAppToolNarrowers',
  subject: 'app tool narrowers',
  init: initAppToolNarrowers,
  snapshot: () => new Map(narrowers),
  restore: (before) => restoreMap(narrowers, before),
  onFailure: () => {
    appInitFailed = true;
  },
});

/**
 * Test-only: drop all registered narrowers, clear the remembered failure and
 * re-arm the one-shot app init. Not exported from the barrel.
 */
export function __resetToolNarrowersForTests(): void {
  narrowers.clear();
  appInitFailed = false;
  appInit.reset();
}

/** A workflow step's execution and step ids, for the error logs. */
function workflowLogFields(request: Pick<ToolNarrowingRequest, 'workflow'>) {
  return request.workflow
    ? { executionId: request.workflow.executionId, stepId: request.workflow.stepId }
    : {};
}

function isNameList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((name) => typeof name === 'string');
}

/**
 * Narrow the agent's tool definitions for one turn. Returns `definitions`
 * itself when nothing is registered, else the subset every narrower kept, in
 * the original order. Never throws: any failure yields `[]` and an error log.
 */
export async function narrowOfferedTools<T extends { name: string }>(
  definitions: readonly T[],
  request: Omit<ToolNarrowingRequest, 'offered'>
): Promise<readonly T[]> {
  appInit.ensure();
  if (appInitFailed) {
    logger.error('tool-narrowing: app init failed earlier — offering no tools', {
      agentId: request.agentId,
      conversationId: request.conversationId,
      ...workflowLogFields(request),
    });
    return [];
  }
  if (narrowers.size === 0 || definitions.length === 0) return definitions;

  const offered = definitions.map((d) => d.name);
  const turn: ToolNarrowingRequest = { ...request, offered };

  const kept = await Promise.all(
    Array.from(narrowers.entries()).map(async ([key, narrower]): Promise<Set<string> | null> => {
      try {
        const names: unknown = await withTimeout(
          TOOL_NARROWER_TIMEOUT_MS,
          `tool narrower '${key}'`,
          async () => narrower(turn)
        );
        if (!isNameList(names)) {
          logger.error('tool-narrowing: narrower returned something other than a name list', {
            narrowerKey: key,
            agentId: request.agentId,
            conversationId: request.conversationId,
            ...workflowLogFields(request),
          });
          return null;
        }
        return new Set(names);
      } catch (err) {
        logger.error('tool-narrowing: narrower failed or timed out — offering no tools', {
          narrowerKey: key,
          agentId: request.agentId,
          conversationId: request.conversationId,
          ...workflowLogFields(request),
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    })
  );

  if (kept.some((set) => set === null)) return [];
  return definitions.filter((d) => kept.every((set) => set?.has(d.name)));
}
