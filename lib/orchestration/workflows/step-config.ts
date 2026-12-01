/**
 * Each step's settings, checked at publish against what the engine parses
 * them with when the step runs (Sunrise Issue #1133).
 *
 * The workflow schema accepts any `config` object, and the DAG and semantic
 * checks read only the fields they need. Without this check a setting the
 * step refuses (an `agent_call` with `maxToolIterations: 22`, where the cap
 * is 20) published cleanly and failed only when the step ran.
 *
 * At run time a step's `config` is parsed twice: by the engine, with
 * `stepErrorConfigSchema` (error strategy, retries, timeout), for every step;
 * and by its executor, with the schema in the map below, for the step types
 * whose executor reads settings. The map's schemas each extend
 * `stepErrorConfigSchema`, so one parse covers both; a step type absent from
 * it (`chain`, `parallel`) is checked against `stepErrorConfigSchema` alone.
 * `send_notification`'s executor parses a private copy without the error
 * settings; the map's `sendNotificationConfigSchema` is that copy with them.
 *
 * Imported from `lib/validations/orchestration.ts` rather than from the
 * executors, so the version service does not load the engine.
 * `tests/unit/lib/orchestration/workflows/step-config.test.ts` pins the map
 * to the executors, so a new executor's schema cannot be left out silently.
 */

import type { z } from 'zod';
import {
  agentCallConfigSchema,
  chatTurnConfigSchema,
  evaluateConfigSchema,
  externalCallConfigSchema,
  guardConfigSchema,
  humanApprovalConfigSchema,
  judgeCallConfigSchema,
  llmCallConfigSchema,
  orchestratorConfigSchema,
  planConfigSchema,
  ragRetrieveConfigSchema,
  reflectConfigSchema,
  reportConfigSchema,
  routeConfigSchema,
  sendNotificationConfigSchema,
  stepErrorConfigSchema,
  supervisorConfigSchema,
  toolCallConfigSchema,
} from '@/lib/validations/orchestration';
import type { KNOWN_STEP_TYPES, WorkflowDefinition } from '@/types/orchestration';

type KnownStepType = (typeof KNOWN_STEP_TYPES)[number];

/**
 * The schema each step type's executor parses its settings with. Built when
 * called rather than at import, so a test that mocks part of
 * `lib/validations/orchestration` can still load a module that imports the
 * version service.
 */
export function stepConfigSchemas(): Partial<Record<KnownStepType, z.ZodType>> {
  return {
    agent_call: agentCallConfigSchema,
    chat_turn: chatTurnConfigSchema,
    evaluate: evaluateConfigSchema,
    external_call: externalCallConfigSchema,
    guard: guardConfigSchema,
    human_approval: humanApprovalConfigSchema,
    judge_call: judgeCallConfigSchema,
    llm_call: llmCallConfigSchema,
    orchestrator: orchestratorConfigSchema,
    plan: planConfigSchema,
    rag_retrieve: ragRetrieveConfigSchema,
    reflect: reflectConfigSchema,
    report: reportConfigSchema,
    route: routeConfigSchema,
    send_notification: sendNotificationConfigSchema,
    supervisor: supervisorConfigSchema,
    tool_call: toolCallConfigSchema,
  };
}

/** A setting a step would refuse when it ran, in the validator's error shape. */
export interface StepConfigError {
  code: 'INVALID_STEP_CONFIG';
  stepId: string;
  message: string;
}

/**
 * One error per setting a step would refuse when it ran, naming the step and
 * the setting: `Step "Research" (agent_call) maxToolIterations: …`. Empty
 * when every step's settings parse.
 */
export function stepConfigErrors(definition: WorkflowDefinition): StepConfigError[] {
  const schemas = stepConfigSchemas();
  const errors: StepConfigError[] = [];
  for (const step of definition.steps) {
    const schema = schemas[step.type as KnownStepType] ?? stepErrorConfigSchema;
    const parsed = schema.safeParse(step.config);
    if (parsed.success) continue;
    for (const issue of parsed.error.issues) {
      const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      errors.push({
        code: 'INVALID_STEP_CONFIG',
        stepId: step.id,
        message: `Step "${step.name}" (${step.type}) ${where}${issue.message}`,
      });
    }
  }
  return errors;
}
