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
 * Only chat turns are narrowed. A workflow the chat starts with `run_workflow`
 * runs its `agent_call` steps with the full bound list, so a narrower that
 * withholds a tool should also withhold `run_workflow` (see chat.md).
 *
 * Platform-agnostic: no Next.js imports.
 */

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
          });
          return null;
        }
        return new Set(names);
      } catch (err) {
        logger.error('tool-narrowing: narrower failed or timed out — offering no tools', {
          narrowerKey: key,
          agentId: request.agentId,
          conversationId: request.conversationId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    })
  );

  if (kept.some((set) => set === null)) return [];
  return definitions.filter((d) => kept.every((set) => set?.has(d.name)));
}
