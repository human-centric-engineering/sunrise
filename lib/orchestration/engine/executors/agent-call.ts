/**
 * `agent_call` — invoke a configured agent within a workflow.
 *
 * Unlike `llm_call` (which fires a raw prompt), `agent_call` loads the
 * full agent configuration — system instructions, model, temperature,
 * capabilities, knowledge categories — and runs a complete chat turn
 * with tool use loop.
 *
 * This enables supervisor/handoff/debate patterns: a workflow step can
 * delegate to a specialist agent that has its own system prompt, tools,
 * and knowledge scope.
 *
 * Config:
 *   - `agentSlug: string`          (required) — slug of the agent to call
 *   - `message: string`            (required) — user message (supports {{}} interpolation)
 *   - `maxToolIterations?: number`  (optional, default 5) — cap on tool use loops. Still calling tools at
 *     the cap fails the step with `agent_call_tool_loop_cap` (#957)
 */

import { prisma } from '@/lib/db/client';
import { logger } from '@/lib/logging';
import type {
  AgentCallTurn,
  LlmRequestParamsSnapshot,
  StepResult,
  WorkflowStep,
} from '@/types/orchestration';
import { CostOperation } from '@/types/orchestration';
import type {
  LlmMessage,
  LlmToolCall,
  LlmToolDefinition,
  ReasoningEffort,
} from '@/lib/orchestration/llm/types';
import type { LlmProvider } from '@/lib/orchestration/llm/provider';
import { getProviderWithFallbacks, usesOrgOwnKey } from '@/lib/orchestration/llm/provider-manager';
import {
  resolveAgentProviderAndModel,
  type ResolvedAgentBinding,
} from '@/lib/orchestration/llm/agent-resolver';
import { routeConfidentialTurn } from '@/lib/orchestration/llm/confidential-route';
import { calculateCost, logCost } from '@/lib/orchestration/llm/cost-tracker';
import { resolveMaxCostPerTurn } from '@/lib/orchestration/llm/cost-caps';
import { getOrchestrationSettings } from '@/lib/orchestration/settings';
import { capabilityDispatcher } from '@/lib/orchestration/capabilities/dispatcher';
import type { CapabilityResult } from '@/lib/orchestration/capabilities/types';
import { emitHookEvent } from '@/lib/orchestration/hooks/registry';
import {
  getCapabilityDefinitions,
  registerBuiltInCapabilities,
} from '@/lib/orchestration/capabilities/registry';
import { agentCallConfigSchema } from '@/lib/validations/orchestration';
import { agentPrivacyScope, runInPrivacyScope } from '@/lib/orchestration/privacy/scope';
import type { ExecutionContext } from '@/lib/orchestration/engine/context';
import { ExecutorError } from '@/lib/orchestration/engine/errors';
import { isRequestFault, ProviderError } from '@/lib/orchestration/llm/provider';
import { interpolatePrompt } from '@/lib/orchestration/engine/llm-runner';
import {
  composeSystemPromptString,
  resolveEffectivePrompt,
} from '@/lib/orchestration/agents/resolve-effective-prompt';
import { narrowReasoningEffort } from '@/lib/orchestration/llm/model-heuristics';
import { modelParamOptions, spendWebSearches } from '@/lib/orchestration/llm/model-params';
import { registerStepType } from '@/lib/orchestration/engine/executor-registry';
import { platformScope, hintScope } from '@/lib/orchestration/scope';
import {
  GEN_AI_OPERATION_NAME,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_REQUEST_TEMPERATURE,
  GEN_AI_RESPONSE_MODEL,
  GEN_AI_SYSTEM,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_USAGE_TOTAL_TOKENS,
  SPAN_AGENT_CALL_TURN,
  SUNRISE_AGENT_ID,
  SUNRISE_AGENT_SLUG,
  SUNRISE_COST_USD,
  SUNRISE_EXECUTION_ID,
  SUNRISE_STEP_ID,
  SUNRISE_TOOL_ITERATION,
  setSpanAttributes,
  withSpan,
} from '@/lib/orchestration/tracing';
import { platformSlugWhere } from '@/lib/orchestration/agents/platform-agent-guard';
import {
  narrowingPersonOf,
  narrowWorkflowStepTools,
} from '@/lib/orchestration/chat/tool-narrowing';

const DEFAULT_MAX_TOOL_ITERATIONS = 5;
const DEFAULT_MAX_TURNS = 3;
const MAX_AGENT_CALL_DEPTH = 3;

/**
 * Optional resume + recording params for `runSingleTurn`. Single-turn mode
 * passes them through (so a crash mid-step resumes at the next iteration);
 * multi-turn mode passes nothing — its outer-loop replay can't reuse
 * inner-iteration entries cleanly, so it falls back to a fresh start with
 * the dispatch cache providing tool-level dedup.
 */
interface RunSingleTurnOptions {
  /** Tool-iteration index to start at; messages for prior iterations are pre-populated below. */
  startIteration?: number;
  /** Pre-built message array. When set, replaces the in-memory `[...initialMessages]` seed. */
  startMessages?: LlmMessage[];
  /** Pre-accumulated tokens/cost from prior iterations on the resumed step. */
  startTokens?: number;
  startCost?: number;
  /** Provider web searches the prior attempt's turns ran, against the agent's search limit. */
  startWebSearches?: number;
  /**
   * Per-iteration checkpoint hook. The executor calls this from inside the
   * span callback after each iteration's outcome is decided so a crash AFTER
   * a tool dispatch (but BEFORE the next iteration's LLM call) resumes at the
   * right point. Optional — multi-turn mode passes undefined.
   */
  recordTurn?: (turn: AgentCallTurn) => Promise<void>;
  /**
   * Resolved reasoning-effort to use for THIS step's LLM calls. Step
   * config (`agentCallConfigSchema.reasoningEffort`) beats the agent's
   * own `AiAgent.reasoningEffort`; the executor resolves the precedence
   * once at the entry point and passes the effective value here so the
   * inner loop doesn't have to repeat the resolution per turn.
   */
  effectiveReasoningEffort?: ReasoningEffort;
  /**
   * Effective per-turn cost cap in USD, resolved at the entry point via
   * `resolveMaxCostPerTurn({ agentDefault, settingsDefault })`. Mirrors
   * the chat streaming handler's per-turn guard so an `agent_call`
   * delegating to an agent with `maxCostPerTurnUsd` set enforces the
   * same cap. `undefined` = no cap. When the loop's accumulated cost
   * crosses the cap we abort with `agent_call_budget_exceeded_per_turn`,
   * carrying the partial token/cost usage so the trace and cost log
   * reflect what was actually spent.
   */
  turnCap?: number;
}

/**
 * Run a single-turn agent invocation: one prompt → one response (with
 * optional tool use loops).
 */
async function runSingleTurn(
  step: WorkflowStep,
  ctx: Readonly<ExecutionContext>,
  agent: Awaited<ReturnType<typeof prisma.aiAgent.findFirst>>,
  initialMessages: LlmMessage[],
  toolDefinitions: LlmToolDefinition[],
  provider: LlmProvider,
  usedSlug: string,
  model: string,
  maxIterations: number,
  options: RunSingleTurnOptions = {}
): Promise<StepResult> {
  const {
    startIteration = 0,
    startMessages,
    startTokens = 0,
    startCost = 0,
    startWebSearches = 0,
    recordTurn,
    effectiveReasoningEffort,
    turnCap,
  } = options;
  let totalTokensUsed = startTokens;
  let totalCostUsd = startCost;
  // The agent's search limit caps the step's reply, not each call of its loop.
  let searchesUsed = startWebSearches;
  let finalContent = '';
  // Set when a turn ends the step: an answer with no tool call, or a
  // capability that finishes it. Unset after the loop means every turn up to
  // the cap asked for another tool, so there is no answer to return (#957).
  let answered = false;
  let currentMessages = startMessages ? [...startMessages] : [...initialMessages];
  // Names already refused this turn, so the hook fires once per distinct name
  // rather than once per iteration — see the emission site for why.
  const refusedToolNames = new Set<string>();
  // The agent's stop sequences, top P and the rest — the same every turn.
  const modelParams = modelParamOptions(agent!);

  for (let iteration = startIteration; iteration < maxIterations; iteration++) {
    const turnOutcome = await withSpan(
      SPAN_AGENT_CALL_TURN,
      {
        [GEN_AI_OPERATION_NAME]: 'chat',
        [GEN_AI_REQUEST_MODEL]: model,
        [GEN_AI_SYSTEM]: usedSlug,
        [SUNRISE_AGENT_ID]: agent!.id,
        [SUNRISE_AGENT_SLUG]: agent!.slug,
        [SUNRISE_STEP_ID]: step.id,
        [SUNRISE_EXECUTION_ID]: ctx.executionId,
        [SUNRISE_TOOL_ITERATION]: iteration,
        ...(agent!.temperature !== null
          ? { [GEN_AI_REQUEST_TEMPERATURE]: agent!.temperature }
          : {}),
      },
      async (span) => {
        const turnStarted = Date.now();
        let response;
        try {
          response = await provider.chat(currentMessages, {
            model: model,
            ...(agent!.temperature !== null ? { temperature: agent!.temperature } : {}),
            ...(agent!.maxTokens !== null ? { maxTokens: agent!.maxTokens } : {}),
            ...(effectiveReasoningEffort !== undefined
              ? { reasoningEffort: effectiveReasoningEffort }
              : {}),
            ...spendWebSearches(modelParams, searchesUsed),
            ...(toolDefinitions.length > 0 ? { tools: toolDefinitions } : {}),
            signal: ctx.signal,
          });
        } catch (err) {
          const billedOnFailure = err instanceof ProviderError ? err.usage : undefined;
          // Carry partial cost from earlier successful turns through the error
          // so the engine's retry/fallback accumulator can surface it on the
          // trace entry. Without this, prior turns' tokens are billed via
          // AiCostLog but invisible in the row-level totals.
          throw new ExecutorError(
            step.id,
            'agent_call_failed',
            err instanceof Error ? err.message : 'Agent LLM call failed',
            err,
            !isRequestFault(err),
            // Prior turns' totals PLUS what the vendor billed for the attempt
            // that failed — see the note in `llm-runner.ts`.
            totalTokensUsed +
              (billedOnFailure ? billedOnFailure.inputTokens + billedOnFailure.outputTokens : 0),
            totalCostUsd +
              (billedOnFailure
                ? calculateCost(
                    model,
                    billedOnFailure.inputTokens,
                    billedOnFailure.outputTokens,
                    billedOnFailure
                  ).totalCostUsd
                : 0)
          );
        }
        const turnDurationMs = Date.now() - turnStarted;

        const requestParams: LlmRequestParamsSnapshot = {};
        if (agent!.maxTokens !== null) requestParams.maxTokens = agent!.maxTokens;
        if (agent!.temperature !== null) requestParams.temperature = agent!.temperature;
        if (effectiveReasoningEffort !== undefined) {
          requestParams.reasoningEffort = effectiveReasoningEffort;
        }
        if (toolDefinitions.length > 0) requestParams.toolCount = toolDefinitions.length;
        Object.assign(requestParams, modelParams);
        ctx.stepTelemetry?.push({
          model: model,
          provider: usedSlug,
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          durationMs: turnDurationMs,
          ...(Object.keys(requestParams).length > 0 ? { requestParams } : {}),
        });

        const turnTokens = response.usage.inputTokens + response.usage.outputTokens;
        const turnCost = calculateCost(
          model,
          response.usage.inputTokens,
          response.usage.outputTokens,
          response.usage
        );

        totalTokensUsed += turnTokens;
        totalCostUsd += turnCost.totalCostUsd;
        const turnSearches = response.usage.webSearchRequests ?? 0;
        searchesUsed += turnSearches;

        setSpanAttributes(span, {
          [GEN_AI_RESPONSE_MODEL]: model,
          [GEN_AI_USAGE_INPUT_TOKENS]: response.usage.inputTokens,
          [GEN_AI_USAGE_OUTPUT_TOKENS]: response.usage.outputTokens,
          [GEN_AI_USAGE_TOTAL_TOKENS]: turnTokens,
          [SUNRISE_COST_USD]: turnCost.totalCostUsd,
        });

        void logCost({
          agentId: agent!.id,
          workflowExecutionId: ctx.executionId,
          userId: ctx.userId,
          model: model,
          provider: usedSlug,
          ownKey: usesOrgOwnKey(provider),
          inputTokens: response.usage.inputTokens,
          outputTokens: response.usage.outputTokens,
          cacheReadTokens: response.usage.cacheReadTokens,
          cacheWriteTokens: response.usage.cacheWriteTokens,
          serviceTier: response.usage.serviceTier,
          webSearchRequests: response.usage.webSearchRequests,
          codeExecution: response.usage.codeExecution,
          operation: CostOperation.CHAT,
          isLocal: turnCost.isLocal,
          traceId: span.traceId(),
          spanId: span.spanId(),
          metadata: { ...(ctx.costLogMetadata ?? {}), stepId: step.id, iteration },
        }).catch((err: unknown) => {
          logger.warn('agent_call: logCost rejected', {
            executionId: ctx.executionId,
            stepId: step.id,
            error: err instanceof Error ? err.message : String(err),
          });
        });

        finalContent = response.content;

        // Per-turn cost cap (mirror of the chat streaming handler's
        // guard at `streaming-handler.ts:1386`). Once the accumulated
        // step cost crosses the agent's cap, abort with a typed
        // ExecutorError that carries the partial tokens/cost so the
        // trace + cost rollup reflect what was actually spent.
        //
        // `retriable: false` — re-running won't help: the next attempt
        // will hit the same cap with the same prompt. Surface as a hard
        // step failure; the workflow's error strategy (skip / continue
        // / failure-branch) decides downstream routing.
        if (turnCap !== undefined && totalCostUsd > turnCap) {
          if (recordTurn) {
            await recordTurn({
              kind: 'agent_call',
              phase: 'terminal',
              index: iteration,
              assistantContent: response.content,
              tokensUsed: turnTokens,
              costUsd: turnCost.totalCostUsd,
              ...(turnSearches > 0 ? { webSearchRequests: turnSearches } : {}),
            });
          }
          logger.warn('agent_call: per-turn cost cap exceeded — aborting tool loop', {
            executionId: ctx.executionId,
            stepId: step.id,
            agentSlug: usedSlug,
            iteration,
            usedUsd: totalCostUsd,
            limitUsd: turnCap,
          });
          throw new ExecutorError(
            step.id,
            'agent_call_budget_exceeded_per_turn',
            `Agent "${usedSlug}" exceeded its per-turn cost cap ($${turnCap.toFixed(4)}) after ${iteration + 1} iteration(s): $${totalCostUsd.toFixed(4)} used`,
            undefined,
            false,
            totalTokensUsed,
            totalCostUsd
          );
        }

        if (!response.toolCalls || response.toolCalls.length === 0) {
          // Final-answer turn — the assistant chose not to call a tool, so the
          // step terminates with this content. Recorded as `phase: 'terminal'`
          // so a re-drive's resume short-circuits via the discriminator check.
          if (recordTurn) {
            await recordTurn({
              kind: 'agent_call',
              phase: 'terminal',
              index: iteration,
              assistantContent: finalContent,
              tokensUsed: turnTokens,
              costUsd: turnCost.totalCostUsd,
              ...(turnSearches > 0 ? { webSearchRequests: turnSearches } : {}),
            });
          }
          return 'break' as const;
        }

        const toolCall: LlmToolCall = response.toolCalls[0];

        /**
         * The tools this agent is allowed to call — the same check the chat
         * handler makes, which this surface never had (#559).
         *
         * `toolDefinitions` is what was advertised to the model, built by
         * `getCapabilityDefinitions(agent.id)` from explicitly-enabled bindings.
         * Dispatch, though, took the emitted name straight through, and a
         * MISSING pivot row synthesizes a default-ALLOW binding — so a name the
         * agent was never granted still ran, unrestricted. The reachable route
         * is injected content rather than an admin: a knowledge document, a
         * tool result, or an upstream step's output naming a globally
         * registered slug.
         *
         * #476 closed this on chat and its dispatcher note claimed the path was
         * closed generally. It was closed on one of the two surfaces.
         *
         * Trace caveat: a refusal reaches the trace only when `recordTurn` was
         * passed down, and it often is not — multi-turn mode deliberately
         * omits it, and `orchestrator.ts` sets `recordTurn: undefined` on
         * every delegated context. Delegations run single-turn, so an earlier
         * version of this note claiming "single-turn mode records it" was
         * wrong about the highest-risk path of all: planner output choosing a
         * delegate whose injected content then names an un-granted tool.
         *
         * Where `recordTurn` IS present, the refusal is recorded as a
         * `continuing` turn carrying the `tool_not_advertised` result.
         * Everywhere else the durable evidence is this log line and the hook
         * below — so do not rely on the trace alone to spot injected tool
         * calls. Note also that a delegation's `stepId` is the synthetic
         * `${step.id}_delegate_${agentSlug}`, which matches no step in the
         * workflow definition; correlate on `executionId`.
         */
        const advertisedToolNames = new Set(toolDefinitions.map((t) => t.name));

        let capResult: CapabilityResult;
        if (!advertisedToolNames.has(toolCall.name)) {
          logger.warn('Refusing tool not advertised to this agent', {
            // Every other log line in this executor carries `executionId`, and
            // `step.id` is unique only within a workflow definition — so
            // without it an operator grepping for this security event cannot
            // tie a refusal to the run it came from.
            executionId: ctx.executionId,
            stepId: step.id,
            agentId: agent!.id,
            toolName: toolCall.name,
            advertised: [...advertisedToolNames],
          });
          // The chat handler emits this too, describing it as "a security
          // signal worth a subscribable event". A fork monitoring the hook
          // would otherwise see chat refusals and be blind to workflow ones.
          // Neither surface is the riskier one — both take a name from a
          // model, and both read content an attacker may have planted; chat
          // additionally takes end-user text directly. They need equal
          // coverage, which is the whole point of emitting from both. No
          // `conversationId` here: the workflow equivalents are the execution
          // and step, so they take its place.
          // Once per distinct name per turn. The model is free to re-emit a
          // refused name every iteration, and each emission creates an
          // `AiEventHookDelivery` row plus an outbound POST per subscription —
          // through an orchestrator (rounds x delegations x iterations) one
          // poisoned document could otherwise fan out to dozens of deliveries.
          // The security signal is "this name was attempted", which the first
          // emission carries; the per-iteration detail stays in the log above.
          if (!refusedToolNames.has(toolCall.name)) {
            refusedToolNames.add(toolCall.name);
            emitHookEvent('capability.refused_not_advertised', {
              executionId: ctx.executionId,
              stepId: step.id,
              agentId: agent!.id,
              agentSlug: agent!.slug,
              userId: ctx.userId,
              toolName: toolCall.name,
              advertised: [...advertisedToolNames],
            });
          }
          // Shaped like a dispatch result and fed back as one, so the loop
          // continues with the assistant+tool message pair intact — an
          // assistant toolCall with no matching tool result makes the NEXT
          // provider call 400. The model gets to answer without the tool.
          capResult = {
            success: false,
            error: {
              code: 'tool_not_advertised',
              message: `Tool '${toolCall.name}' is not available to this agent`,
            },
          };
        } else {
          capResult = await capabilityDispatcher.dispatch(toolCall.name, toolCall.arguments, {
            userId: ctx.userId,
            agentId: agent!.id,
            // Forward the run's scope so tools an agent_call turn dispatches are
            // scoped too — same as the tool_call executor. Without this an
            // agent_call (and orchestrator, which delegates here) would run its
            // capabilities unscoped, leaving a hole in the workflow scope path.
            ...(ctx.scopeIsAuthoritative ? platformScope(ctx.scope) : hintScope(ctx.scope)),
            // The execution link, missing until #600. The asymmetry was inside
            // this same file: this executor's own LLM `logCost` above sets
            // `workflowExecutionId`, and only the capability dispatch beside it
            // did not — so a tool an agent invoked mid-workflow recorded an
            // `agentId` and a null execution link, and never appeared against
            // the run. No FK hazard: unlike `tool_call`, this dispatches under
            // the real `agent.id`, and the execution row exists before any step.
            workflowExecutionId: ctx.executionId,
            // Which step, and which attempt of it, so a capability keeping
            // per-attempt state can tell a retry from the first try (#1143).
            stepId: step.id,
            stepAttempt: ctx.stepAttempt ?? 0,
            ...(ctx.stepAttemptId ? { stepAttemptId: ctx.stepAttemptId } : {}),
            costLogMetadata: { ...(ctx.costLogMetadata ?? {}), stepId: step.id },
            // A narrowed run hands its person on, with this agent as the one
            // dispatching, so a `run_workflow` it calls is narrowed too.
            ...(ctx.toolNarrowing && ctx.toolNarrowing !== 'unreadable'
              ? {
                  toolNarrowing: {
                    ...narrowingPersonOf(ctx.toolNarrowing),
                    startedBy: { agentId: agent!.id, agentSlug: agent!.slug },
                  },
                }
              : {}),
          });
        }

        if (capResult.skipFollowup) {
          finalContent = JSON.stringify(capResult.data ?? capResult);
          // Capability terminated the step (e.g. cost estimate that's the final
          // answer). Record as `phase: 'terminal'` — the assistantContent is
          // the synthesized result; on re-drive this short-circuits like the
          // no-tool-calls path above. We deliberately drop the toolCall info
          // from the entry to keep the resume short-circuit simple; the trace's
          // primary observability of the tool dispatch comes from the dispatcher
          // span and the cost log, both of which already fired.
          if (recordTurn) {
            await recordTurn({
              kind: 'agent_call',
              phase: 'terminal',
              index: iteration,
              assistantContent: finalContent,
              tokensUsed: turnTokens,
              costUsd: turnCost.totalCostUsd,
              ...(turnSearches > 0 ? { webSearchRequests: turnSearches } : {}),
            });
          }
          return 'break' as const;
        }

        // Continuing tool-iteration turn — record assistant content + the
        // chosen tool call + its dispatched result. Replay rebuilds
        // `currentMessages` by re-emitting the assistant + tool message pair
        // for each entry; resume reads the stored toolResult directly (no
        // re-dispatch), so replay doesn't refire the side effect.
        if (recordTurn) {
          await recordTurn({
            kind: 'agent_call',
            phase: 'continuing',
            index: iteration,
            assistantContent: response.content,
            toolCall: { id: toolCall.id, name: toolCall.name, arguments: toolCall.arguments },
            toolResult: capResult,
            ...(response.reasoning ? { reasoning: response.reasoning } : {}),
            tokensUsed: turnTokens,
            costUsd: turnCost.totalCostUsd,
            ...(turnSearches > 0 ? { webSearchRequests: turnSearches } : {}),
          });
        }

        currentMessages = [
          ...currentMessages,
          {
            role: 'assistant' as const,
            content: response.content,
            toolCalls: [toolCall],
            ...(response.reasoning ? { reasoning: response.reasoning } : {}),
          },
          { role: 'tool' as const, content: JSON.stringify(capResult), toolCallId: toolCall.id },
        ];
        return 'continue' as const;
      }
    );
    if (turnOutcome === 'break') {
      answered = true;
      break;
    }
  }

  // Out of tool calls with the model still asking for another. The last
  // turn's content is a tool request, not an answer, and passing it on lets
  // the next step run on an empty or partial output with nothing in the
  // trace to say why (#957). Fail instead, as chat does (`tool_loop_cap`),
  // and let the workflow's error strategy decide. Not retriable: the same
  // prompt hits the same cap. A resumed step whose prior attempt already
  // used every iteration lands here without running the loop at all.
  if (!answered) {
    // A resume can start past the cap when the step's limit was lowered
    // after the prior attempt, so count what actually ran.
    const iterationsRun = Math.max(maxIterations, startIteration);
    logger.warn('agent_call: tool-iteration cap reached without a final answer', {
      executionId: ctx.executionId,
      stepId: step.id,
      agentSlug: agent!.slug,
      provider: usedSlug,
      maxIterations,
      iterationsRun,
    });
    throw new ExecutorError(
      step.id,
      'agent_call_tool_loop_cap',
      iterationsRun === 0
        ? `Agent "${agent!.slug}" was not called: the step's maxToolIterations is 0. Set it to 1 or more.`
        : `Agent "${agent!.slug}" was still calling tools after ${iterationsRun} tool iteration(s) and gave no final answer. Raise maxToolIterations on the step, or narrow what the agent is asked to do.`,
      undefined,
      false,
      totalTokensUsed,
      totalCostUsd
    );
  }

  return { output: finalContent, tokensUsed: totalTokensUsed, costUsd: totalCostUsd };
}

/** A parsed `agent_call` step config. */
type AgentCallStepConfig = ReturnType<typeof agentCallConfigSchema.parse>;

/**
 * The active agent a step names, with its (optional) inheritance profile so
 * the system prompt resolves the same way as the chat handler.
 */
function loadAgent(agentSlug: string) {
  return prisma.aiAgent.findFirst({
    // A platform slug names the org's platform instance only (§116 t-725).
    where: { slug: agentSlug, isActive: true, ...platformSlugWhere(agentSlug) },
    include: { profile: true },
  });
}

export async function executeAgentCall(
  step: WorkflowStep,
  ctx: Readonly<ExecutionContext>
): Promise<StepResult> {
  const config = agentCallConfigSchema.parse(step.config);

  const agentSlug = config.agentSlug;
  if (typeof agentSlug !== 'string' || agentSlug.trim().length === 0) {
    throw new ExecutorError(
      step.id,
      'missing_agent_slug',
      'agent_call step is missing agentSlug',
      undefined,
      false
    );
  }

  const message = config.message;
  if (typeof message !== 'string' || message.trim().length === 0) {
    throw new ExecutorError(
      step.id,
      'missing_message',
      'agent_call step is missing message',
      undefined,
      false
    );
  }

  // Recursion guard — prevent infinite agent chains
  const depth = (ctx.variables.agentCallDepth as number) ?? 0;
  if (depth >= MAX_AGENT_CALL_DEPTH) {
    throw new ExecutorError(
      step.id,
      'agent_call_depth_exceeded',
      `Agent call depth ${depth} exceeds maximum of ${MAX_AGENT_CALL_DEPTH}`,
      undefined,
      false
    );
  }

  const agent = await loadAgent(agentSlug);
  if (!agent) {
    throw new ExecutorError(
      step.id,
      'agent_not_found',
      `Active agent "${agentSlug}" not found`,
      undefined,
      false
    );
  }

  // Every provider call this agent's run makes is for this agent, so its own
  // privacy mode applies (§127, t-1010). A scope of its own inside the step's:
  // an orchestrator runs several of these at once on one step's scope.
  return runInPrivacyScope(agentPrivacyScope(agent.id), () =>
    runAgentCall(step, ctx, config, agentSlug, message, agent)
  );
}

/** The rest of {@link executeAgentCall}, once the agent is loaded, in its privacy scope. */
async function runAgentCall(
  step: WorkflowStep,
  ctx: Readonly<ExecutionContext>,
  config: AgentCallStepConfig,
  agentSlug: string,
  message: string,
  agent: NonNullable<Awaited<ReturnType<typeof loadAgent>>>
): Promise<StepResult> {
  // Resolve reasoning-effort precedence ONCE — step config beats the
  // agent's own `reasoningEffort` column. When both are null/unset, the
  // effective value is undefined and the provider sends nothing.
  //
  // Both sources are runtime-narrowed via `narrowReasoningEffort`: the
  // step config is plain JSON on the workflow definition, and the agent
  // column is plain TEXT in Postgres. Either could carry a value outside
  // the enum if it bypassed the form / Zod (raw SQL, hand-edited
  // workflow JSON, backup bundle from a fork). The narrow drops unknown
  // strings to `undefined` so the runtime falls back to "no effort sent"
  // instead of letting a phantom enum member 400 the provider call.
  const stepEffort = narrowReasoningEffort(config.reasoningEffort);
  const agentEffort = narrowReasoningEffort(agent.reasoningEffort);
  const effectiveReasoningEffort: ReasoningEffort | undefined = stepEffort ?? agentEffort;

  // Interpolate the message template
  const interpolatedMessage = interpolatePrompt(message, ctx);

  // Build the initial message array using the same persona/voice/guardrails
  // composition the chat streaming handler performs. Profile inheritance is
  // resolved here so a single agent produces byte-identical system prompts
  // whether invoked via chat or via a workflow agent_call step.
  const resolvedPrompt = resolveEffectivePrompt(
    {
      systemInstructions: agent.systemInstructions,
      persona: agent.persona,
      brandVoiceInstructions: agent.brandVoiceInstructions,
      guardrails: agent.guardrails,
      personaMode: agent.personaMode as 'override' | 'append',
      voiceMode: agent.voiceMode as 'override' | 'append',
      guardrailsMode: agent.guardrailsMode as 'override' | 'append',
    },
    agent.profile
  );
  const systemPrompt = composeSystemPromptString(resolvedPrompt);

  const initialMessages: LlmMessage[] = [];
  if (systemPrompt) {
    initialMessages.push({ role: 'system', content: systemPrompt });
  }
  initialMessages.push({ role: 'user', content: interpolatedMessage });

  // Resolve agent capabilities as tool definitions
  registerBuiltInCapabilities();
  // In a run `run_workflow` started from chat, the fork's tool narrowers take
  // away the tools the person who started it was not to be offered (t-1266).
  // The narrowed list is both what the model is offered and what dispatch
  // accepts (`advertisedToolNames`), as on a chat turn. Any other run: the
  // agent's bound list, unchanged.
  const capabilityDefinitions = await narrowWorkflowStepTools(
    await getCapabilityDefinitions(agent.id),
    ctx.toolNarrowing,
    { executionId: ctx.executionId, stepId: step.id, agent: { id: agent.id, slug: agent.slug } }
  );
  const toolDefinitions: LlmToolDefinition[] = capabilityDefinitions.map((def) => ({
    name: def.name,
    description: def.description,
    parameters: def.parameters,
  }));

  // Resolve provider + model: system-seeded agents (e.g. provider-model-auditor,
  // audit-report-writer) ship with empty provider/model strings that need to
  // be filled in from `AiOrchestrationSettings` + the first reachable provider
  // before we touch the provider manager. Chat/evaluation paths already do this
  // via `resolveAgentProviderAndModel` — workflow `agent_call` steps must too,
  // otherwise the empty slug propagates into `getProviderWithFallbacks` and
  // throws `provider_unavailable` with a `""` slug.
  let resolvedBinding: ResolvedAgentBinding;
  try {
    resolvedBinding = await resolveAgentProviderAndModel(agent, 'chat');
  } catch (err) {
    throw new ExecutorError(
      step.id,
      'provider_unavailable',
      // Forward the message for errors this call path DEFINES — the three
      // `ProviderError` subclasses — and only those. Widened from the two
      // resolver classes so `NoDefaultModelConfiguredError` from
      // `getDefaultModelForTask` keeps its remedy ("Save one in Admin →
      // Settings → Default models") instead of being replaced by a message
      // that sends the operator nowhere. `chat-turn.ts` makes the same call
      // and must give the same answer; they disagreed for one commit.
      // "No provider configured" is actively wrong for
      // NoEligibleProviderError — providers ARE configured, the rule permits
      // none. Forwarding every error would be wider than intended: this catch
      // also wraps a Prisma failure in `pickActiveProviderCandidates` and a
      // throw from `getDefaultModelForTask`, whose messages can carry env var
      // names and base URLs (`streaming-handler.ts` scrubs exactly those).
      // Prefixed, not replaced: forwarding alone dropped the agent slug, and in
      // a multi-step workflow that left an operator mapping step.id back to an
      // agent by hand. The slug is already in the fallback message below, so it
      // is not newly disclosed.
      err instanceof ProviderError
        ? `Agent "${agentSlug}": ${err.message}`
        : `No provider configured for agent "${agentSlug}"`,
      err
    );
  }
  // A message holding confidential content its agent's provider may not be
  // sent is answered on the model for confidential messages (§130 t-1038).
  // Already in the agent's privacy scope, so its own policy decides. A step
  // has no conversation, so nothing is kept for later steps: each decides
  // from what it sends.
  resolvedBinding = (
    await routeConfidentialTurn({
      binding: resolvedBinding,
      messages: initialMessages,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
  ).binding;
  const resolvedModel = resolvedBinding.model;

  // Resolve provider with fallbacks
  let provider;
  let usedSlug: string;
  try {
    const result = await getProviderWithFallbacks(
      resolvedBinding.providerSlug,
      resolvedBinding.fallbacks,
      resolvedBinding.provenance
    );
    provider = result.provider;
    usedSlug = result.usedSlug;
  } catch (err) {
    throw new ExecutorError(
      step.id,
      'provider_unavailable',
      `Provider "${resolvedBinding.providerSlug}" unavailable for agent "${agentSlug}"`,
      err
    );
  }

  const maxIterations = config.maxToolIterations ?? DEFAULT_MAX_TOOL_ITERATIONS;
  const mode = config.mode ?? 'single-turn';

  // Resolve the per-turn cost cap (agent > org settings > undefined).
  // Mirrors the chat streaming handler's resolution at
  // `streaming-handler.ts:421-451` so a per-turn cap set on the agent
  // protects workflow `agent_call` paths the same way it protects
  // chat. Settings lookup is best-effort: a transient DB hiccup
  // shouldn't kill the workflow when the agent itself sets a cap
  // (resolution short-circuits) and shouldn't fail-closed when it
  // doesn't (treat as "no org cap").
  let turnCap: number | undefined;
  if (agent.maxCostPerTurnUsd !== null && agent.maxCostPerTurnUsd !== undefined) {
    turnCap = resolveMaxCostPerTurn({
      agentDefault: agent.maxCostPerTurnUsd,
      settingsDefault: null,
    });
  } else {
    try {
      const settings = await getOrchestrationSettings();
      turnCap = resolveMaxCostPerTurn({
        agentDefault: null,
        settingsDefault: settings.defaultMaxCostPerTurnUsd,
      });
    } catch (err) {
      logger.warn(
        'agent_call: failed to load orchestration settings for per-turn cost cap; proceeding uncapped',
        {
          executionId: ctx.executionId,
          stepId: step.id,
          agentSlug,
          error: err instanceof Error ? err.message : String(err),
        }
      );
      turnCap = undefined;
    }
  }

  if (mode === 'single-turn') {
    // Resume restoration for single-turn mode. Multi-turn entries (those
    // carrying `outerTurn`) belong to a different execution shape and are
    // ignored — single-turn resume only reads single-turn entries.
    const priorIterTurns: AgentCallTurn[] = (ctx.resumeTurns ?? []).flatMap((t) =>
      t.kind === 'agent_call' && t.outerTurn === undefined ? [t] : []
    );

    if (priorIterTurns.length > 0) {
      const lastPrior = priorIterTurns[priorIterTurns.length - 1];
      const resumeTokens = priorIterTurns.reduce((s, t) => s + t.tokensUsed, 0);
      const resumeCost = priorIterTurns.reduce((s, t) => s + t.costUsd, 0);
      const resumeSearches = priorIterTurns.reduce((s, t) => s + (t.webSearchRequests ?? 0), 0);

      // Terminal-phase last entry → the prior attempt already produced a final
      // answer (either via the LLM emitting no tool calls or a `skipFollowup`
      // capability). Short-circuit: return the cached result without firing
      // another LLM call. Same pattern as `reflect`'s converged check.
      if (lastPrior.phase === 'terminal') {
        logger.info('agent_call: resume short-circuit — prior attempt already finalized', {
          stepId: step.id,
          priorTurns: priorIterTurns.length,
        });
        return {
          output: lastPrior.assistantContent,
          tokensUsed: resumeTokens,
          costUsd: resumeCost,
        };
      }

      // Rebuild `currentMessages` by walking the prior entries — each replays
      // as an assistant-with-toolCall message followed by the tool result.
      // Resume reads the stored toolResult directly from the checkpoint (no
      // dispatcher re-call), so replay doesn't refire the side effect. The
      // `phase === 'continuing'` narrowing makes toolCall + toolResult
      // statically required — no `if (turn.toolCall)` workaround.
      const restoredMessages: LlmMessage[] = [...initialMessages];
      for (const turn of priorIterTurns) {
        if (turn.phase === 'continuing') {
          restoredMessages.push({
            role: 'assistant',
            content: turn.assistantContent,
            toolCalls: [turn.toolCall],
            ...(turn.reasoning ? { reasoning: turn.reasoning } : {}),
          });
          restoredMessages.push({
            role: 'tool',
            content: JSON.stringify(turn.toolResult),
            toolCallId: turn.toolCall.id,
          });
        }
      }

      logger.info('agent_call: resuming single-turn from prior iterations', {
        stepId: step.id,
        priorIterations: priorIterTurns.length,
        maxIterations,
      });

      return runSingleTurn(
        step,
        ctx,
        agent,
        initialMessages,
        toolDefinitions,
        provider,
        usedSlug,
        resolvedModel,
        maxIterations,
        {
          startIteration: priorIterTurns.length,
          startMessages: restoredMessages,
          startTokens: resumeTokens,
          startCost: resumeCost,
          startWebSearches: resumeSearches,
          // If the prior attempt already used every iteration, the loop
          // runs no turn and the step fails with `agent_call_tool_loop_cap`.
          recordTurn: ctx.recordTurn,
          effectiveReasoningEffort,
          turnCap,
        }
      );
    }

    return runSingleTurn(
      step,
      ctx,
      agent,
      initialMessages,
      toolDefinitions,
      provider,
      usedSlug,
      resolvedModel,
      maxIterations,
      {
        ...(ctx.recordTurn ? { recordTurn: ctx.recordTurn } : {}),
        effectiveReasoningEffort,
        turnCap,
      }
    );
  }

  // Multi-turn mode: no resume support in this commit. Inner tool calls are
  // dedup'd by the dispatch cache (commit 2 of PR 2), so a crashed re-drive
  // re-runs outer turns from 0 but doesn't double-fire side effects. The
  // executor deliberately does NOT pass `recordTurn` down to runSingleTurn —
  // tracking inner-iteration entries in multi-turn mode would need an outer-
  // turn boundary marker (not part of `AgentCallTurn`'s shape) to replay
  // correctly, which we defer.

  // ── Multi-turn mode ──────────────────────────────────────────────────
  // The called agent responds, and if it appears to ask a question or
  // request more info, we feed the calling workflow's accumulated context
  // back as the next user message, up to maxTurns.

  const maxTurns = config.maxTurns ?? DEFAULT_MAX_TURNS;
  let totalTokensUsed = 0;
  let totalCostUsd = 0;
  let currentMessages = [...initialMessages];
  const conversationHistory: Array<{ role: string; content: string }> = [
    { role: 'user', content: interpolatedMessage },
  ];

  for (let turn = 0; turn < maxTurns; turn++) {
    // Run one turn (with tool loops). On failure, propagate the
    // outer-loop's accumulated cost so far PLUS any partial cost the
    // failing turn carries on its ExecutorError. Without this wrap,
    // outer turn 1's billed cost is lost when outer turn 2 throws.
    let turnResult;
    try {
      turnResult = await runSingleTurn(
        step,
        ctx,
        agent,
        currentMessages,
        toolDefinitions,
        provider,
        usedSlug,
        resolvedModel,
        maxIterations,
        { effectiveReasoningEffort, turnCap }
      );
    } catch (err) {
      if (err instanceof ExecutorError) {
        throw new ExecutorError(
          err.stepId,
          err.code,
          err.message,
          err.cause,
          err.retriable,
          totalTokensUsed + err.tokensUsed,
          totalCostUsd + err.costUsd
        );
      }
      throw err;
    }

    totalTokensUsed += turnResult.tokensUsed;
    totalCostUsd += turnResult.costUsd;

    const assistantResponse =
      typeof turnResult.output === 'string' ? turnResult.output : JSON.stringify(turnResult.output);

    conversationHistory.push({ role: 'assistant', content: assistantResponse });

    // Check if this is the last turn or the response doesn't end with a question
    if (turn === maxTurns - 1) break;

    const looksLikeQuestion =
      assistantResponse.trim().endsWith('?') ||
      /\b(please provide|could you|can you|what is|need more|clarify)\b/i.test(assistantResponse);

    if (!looksLikeQuestion) break;

    // Generate a follow-up from the calling context. Use the workflow's
    // accumulated step outputs as additional context.
    const stepOutputSummary = Object.entries(ctx.stepOutputs)
      .map(
        ([k, v]) =>
          `[${k}]: ${typeof v === 'string' ? v.slice(0, 500) : JSON.stringify(v).slice(0, 500)}`
      )
      .join('\n');

    const followUp = `Based on the available context:\n${stepOutputSummary}\n\nPlease continue with the analysis.`;

    conversationHistory.push({ role: 'user', content: followUp });

    // Rebuild messages for next turn
    currentMessages = [
      ...initialMessages.filter((m) => m.role === 'system'),
      ...conversationHistory.map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      })),
    ];

    logger.info('agent_call: multi-turn continuation', {
      stepId: step.id,
      agentSlug,
      turn: turn + 1,
      maxTurns,
    });
  }

  const lastResponse = conversationHistory[conversationHistory.length - 1]?.content ?? '';

  return {
    output: {
      response: lastResponse,
      turns: conversationHistory.length,
      history: conversationHistory,
    },
    tokensUsed: totalTokensUsed,
    costUsd: totalCostUsd,
  };
}

registerStepType('agent_call', executeAgentCall);
