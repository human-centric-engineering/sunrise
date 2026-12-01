/**
 * Each step's settings, checked at publish against the schema its executor
 * parses them with when the step runs (Sunrise Issue #1133).
 *
 * The workflow schema accepts any `config` object, and the DAG and semantic
 * checks read only the fields they need. Without this check a setting the
 * executor refuses (an `agent_call` with `maxToolIterations: 22`, where the
 * cap is 20) published cleanly and failed only when the step ran.
 *
 * The map lists the schema each executor in `lib/orchestration/engine/executors/`
 * passes `step.config` to, imported from `lib/validations/orchestration.ts`
 * rather than from the executors so the version service does not load the
 * engine. `chain` and `parallel` are absent on purpose: their executors read
 * no settings, so refusing one here would refuse a workflow that runs.
 * `tests/unit/lib/orchestration/workflows/step-config.test.ts` pins the map to
 * the executors, so a new executor's schema cannot be left out silently.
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

/**
 * One message per setting a step's executor would refuse, naming the step
 * and the setting: `Step "Research" (agent_call) maxToolIterations: …`.
 * Empty when every step's settings parse.
 */
export function stepConfigErrors(definition: WorkflowDefinition): string[] {
  const schemas = stepConfigSchemas();
  const errors: string[] = [];
  for (const step of definition.steps) {
    const schema = schemas[step.type as KnownStepType];
    if (!schema) continue;
    const parsed = schema.safeParse(step.config);
    if (parsed.success) continue;
    for (const issue of parsed.error.issues) {
      const where = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      errors.push(`Step "${step.name}" (${step.type}) ${where}${issue.message}`);
    }
  }
  return errors;
}
