/**
 * Each step's settings against its executor's schema (t-1166, Sunrise Issue
 * #1133).
 *
 * @see lib/orchestration/workflows/step-config.ts
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { stepConfigErrors, stepConfigSchemas } from '@/lib/orchestration/workflows/step-config';
import { BUILTIN_WORKFLOW_TEMPLATES } from '@/prisma/seeds/data/templates';
import * as validations from '@/lib/validations/orchestration';
import { PROVIDER_MODEL_AUDIT_TEMPLATE } from '@/prisma/seeds/data/templates/provider-model-audit';
import type { WorkflowDefinition } from '@/types/orchestration';

const EXECUTORS_DIR = path.join(process.cwd(), 'lib/orchestration/engine/executors');

function agentStep(config: Record<string, unknown>): WorkflowDefinition {
  return {
    entryStepId: 'a',
    errorStrategy: 'fail',
    steps: [{ id: 'a', name: 'Research', type: 'agent_call', config, nextSteps: [] }],
  };
}

describe('stepConfigErrors', () => {
  it("refuses a setting past the executor's limit, naming the step and the setting", () => {
    const errors = stepConfigErrors(agentStep({ agentSlug: 'researcher', maxToolIterations: 22 }));

    expect(errors).toEqual([
      {
        code: 'INVALID_STEP_CONFIG',
        stepId: 'a',
        message: expect.stringMatching(/^Step "Research" \(agent_call\) maxToolIterations: /),
      },
    ]);
  });

  it('accepts the same step within the limit', () => {
    expect(stepConfigErrors(agentStep({ agentSlug: 'researcher', maxToolIterations: 20 }))).toEqual(
      []
    );
  });

  it('holds a step type whose executor reads no settings to the error settings alone', () => {
    const fanOut = (config: Record<string, unknown>): WorkflowDefinition => ({
      entryStepId: 'p',
      errorStrategy: 'fail',
      steps: [{ id: 'p', name: 'Fan out', type: 'parallel', config, nextSteps: [] }],
    });

    expect(stepConfigErrors(fanOut({ anything: 1, retryCount: 2 }))).toEqual([]);
    // The engine parses every step's error settings before running it.
    expect(stepConfigErrors(fanOut({ retryCount: -1 })).map((e) => e.message)).toEqual([
      expect.stringMatching(/^Step "Fan out" \(parallel\) retryCount: /),
    ]);
  });

  /**
   * What a built-in template is known to fail, by slug; every other template
   * must pass. Each is a template a workflow made from it cannot publish
   * unchanged, and would fail on when the step ran:
   *
   * - `tpl-inbound-conversation-handler` leaves `agentSlug` blank for the
   *   author to choose an agent: a placeholder, refused until filled in.
   * - `tpl-autonomous-research` asks its guard for `failAction: 'retry'`,
   *   which the guard executor has never accepted (a template defect found
   *   by this check; retrying the orchestrator needs a back-edge instead).
   */
  const KNOWN_FAILURES: Record<string, string[]> = {
    'tpl-inbound-conversation-handler': [
      'Step "Respond with conversation memory" (chat_turn) agentSlug: Too small: expected string to have >=1 characters',
    ],
    'tpl-autonomous-research': [
      'Step "Validate output quality" (guard) failAction: Invalid option: expected one of "block"|"flag"',
    ],
  };

  it.each([...BUILTIN_WORKFLOW_TEMPLATES, PROVIDER_MODEL_AUDIT_TEMPLATE].map((t) => [t.slug, t]))(
    'checks the built-in template %s',
    (slug, template) => {
      expect(stepConfigErrors(template.workflowDefinition).map((e) => e.message)).toEqual(
        KNOWN_FAILURES[slug] ?? []
      );
    }
  );
});

describe(stepConfigSchemas, () => {
  // Each executor that parses `step.config` with a named schema, read from its
  // source: the map must hold a schema for the step type it registers.
  const executors = readdirSync(EXECUTORS_DIR)
    .filter((file) => file.endsWith('.ts') && file !== 'index.ts')
    .map((file) => {
      const source = readFileSync(path.join(EXECUTORS_DIR, file), 'utf8');
      const registers = /registerStepType\(\s*'([a-z_]+)'/.exec(source)?.[1];
      const parses = /(\w+)\.(?:safeP|p)arse\(step\.config\)/.exec(source)?.[1];
      return { file, registers, parses };
    });

  it('reads every executor', () => {
    expect(executors.length).toBeGreaterThan(15);
    for (const executor of executors) expect(executor.registers, executor.file).toBeDefined();
  });

  it('holds a schema for exactly the step types whose executor parses its settings', () => {
    const parsing = executors
      .filter((e) => e.parses)
      .map((e) => e.registers)
      .sort();

    expect(Object.keys(stepConfigSchemas()).sort()).toEqual(parsing);
  });

  it("uses the executor's own schema where it imports one", () => {
    for (const { registers, parses } of executors) {
      // send_notification parses a local copy; its shared twin is the map's.
      if (!parses || registers === 'send_notification') continue;
      const schema = stepConfigSchemas()[registers as keyof ReturnType<typeof stepConfigSchemas>];
      const shared: Record<string, unknown> = validations;
      expect(schema, registers).toBe(shared[parses]);
    }
  });
});
