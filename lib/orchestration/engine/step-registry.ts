/**
 * Workflow step registry
 *
 * Data-driven catalogue of pattern step types. Both the visual workflow
 * builder palette and (eventually, Session 5.2) the workflow engine read
 * from here rather than hardcoding the list of step kinds.
 *
 * **Adding a new step type:** append an entry below. The palette, the
 * `PatternNode` custom node, and any registry-driven consumer will pick
 * it up automatically. `KNOWN_STEP_TYPES` in `types/orchestration.ts`
 * should stay in sync for autocomplete; the validator still recognises
 * the open `WorkflowStepType` string type.
 *
 * **FE/BE split:** this module is FE-only for Session 5.1a. The backend
 * validator keeps its own `KNOWN_STEP_TYPES` array; Session 5.2 will
 * unify them.
 */

import {
  Bot,
  BrainCircuit,
  ClipboardCheck,
  Eye,
  FileText,
  GitBranch,
  GitFork,
  Globe,
  Link as LinkIcon,
  MessageSquareCode,
  Network,
  Search,
  ShieldCheck,
  Sparkles,
  UserCheck,
  Bell,
  Wrench,
  type LucideIcon,
} from 'lucide-react';

import type { WorkflowStepType } from '@/types/orchestration';

/** Visual category — drives node background colour in the canvas. */
export type StepCategory = 'agent' | 'decision' | 'output' | 'input' | 'orchestration';

export interface StepRegistryEntry {
  /** Matches a `WorkflowStepType` string. */
  type: WorkflowStepType;
  /** Human-readable label shown in the palette and on nodes. */
  label: string;
  /** One-line description shown in the palette tooltip. */
  description: string;
  /** Visual category used for colour coding. */
  category: StepCategory;
  /** Icon displayed in the palette and on the canvas node. */
  icon: LucideIcon;
  /** Number of input handles (target side). */
  inputs: number;
  /** Number of output handles (source side). */
  outputs: number;
  /** Human-readable labels for each output handle (when outputs > 1). */
  outputLabels?: string[];
  /**
   * Canonical patterns this step is most strongly associated with.
   *
   * Many-to-many: a step can relate to multiple patterns; an empty array
   * is the truthful answer for steps that don't map to any of the 21
   * (e.g. `external_call` is generic HTTP, `send_notification` is delivery).
   *
   * Validated against `KNOWN_PATTERNS` by
   * `tests/unit/types/orchestration-patterns.test.ts`.
   *
   * @see .context/orchestration/patterns-and-steps.md
   */
  relatedPatterns: readonly number[];
  /** Seed config applied when a new block is dropped on the canvas. */
  defaultConfig: Record<string, unknown>;
  /** Approximate execution time hint shown in the palette. */
  estimatedDuration: string;
}

export const STEP_REGISTRY: readonly StepRegistryEntry[] = [
  {
    type: 'llm_call',
    label: 'LLM Call',
    description: 'A single model call — the basic unit of a workflow.',
    category: 'agent',
    icon: Sparkles,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [1],
    defaultConfig: { prompt: '', modelOverride: '', temperature: 0.7 },
    estimatedDuration: '~2-5s',
  },
  {
    type: 'chain',
    label: 'Chain Step',
    description: 'Sequential LLM call with a validation gate.',
    category: 'agent',
    icon: LinkIcon,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [1],
    defaultConfig: { steps: [] },
    estimatedDuration: '~5-15s',
  },
  {
    type: 'route',
    label: 'Route',
    description: 'Classify input and branch to different paths.',
    category: 'decision',
    icon: GitBranch,
    inputs: 1,
    outputs: 2,
    relatedPatterns: [2],
    defaultConfig: { classificationPrompt: '', routes: [] },
    estimatedDuration: '~1-3s',
  },
  {
    type: 'parallel',
    label: 'Parallel',
    description: 'Fan out to concurrent branches and join the results.',
    category: 'decision',
    icon: GitFork,
    inputs: 1,
    outputs: 3,
    relatedPatterns: [3],
    defaultConfig: { branches: [], timeoutMs: 60000, stragglerStrategy: 'wait-all' },
    estimatedDuration: 'varies',
  },
  {
    type: 'reflect',
    label: 'Reflect',
    description: 'Draft → critique → revise loop for higher quality output.',
    category: 'agent',
    icon: MessageSquareCode,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [4],
    defaultConfig: { critiquePrompt: '', maxIterations: 3 },
    estimatedDuration: '~10-30s',
  },
  {
    type: 'tool_call',
    label: 'Tool Call',
    description: 'Execute a registered capability.',
    category: 'input',
    icon: Wrench,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [5],
    defaultConfig: { capabilitySlug: '' },
    estimatedDuration: '~0.5-2s',
  },
  {
    type: 'plan',
    label: 'Plan',
    description: 'Agent generates its own sub-plan before executing.',
    category: 'agent',
    icon: BrainCircuit,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [6],
    defaultConfig: { objective: '', maxSubSteps: 5 },
    estimatedDuration: '~5-15s',
  },
  {
    type: 'human_approval',
    label: 'Human Approval',
    description: 'Pause the workflow and wait for human review.',
    category: 'decision',
    icon: UserCheck,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [13],
    defaultConfig: { prompt: '', timeoutMinutes: 60, notificationChannel: 'in-app' },
    estimatedDuration: 'manual',
  },
  {
    type: 'rag_retrieve',
    label: 'RAG Retrieve',
    description: 'Search the knowledge base for relevant context.',
    category: 'input',
    icon: Search,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [14],
    defaultConfig: { query: '', topK: 5, similarityThreshold: 0.7 },
    estimatedDuration: '~1-3s',
  },
  {
    type: 'guard',
    label: 'Guard',
    description: 'Validate input or output against safety rules. Pass or fail.',
    category: 'decision',
    icon: ShieldCheck,
    inputs: 1,
    outputs: 2,
    relatedPatterns: [18],
    defaultConfig: { rules: '', mode: 'llm', failAction: 'block', temperature: 0.1 },
    estimatedDuration: '~1-3s',
  },
  {
    type: 'evaluate',
    label: 'Evaluate',
    description: 'Score output quality against a rubric.',
    category: 'decision',
    icon: ClipboardCheck,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [19],
    defaultConfig: { rubric: '', scaleMin: 1, scaleMax: 5, threshold: 3 },
    estimatedDuration: '~2-5s',
  },
  {
    type: 'judge_call',
    label: 'Judge Call',
    description:
      'Score a prior step against an evaluation judge agent. Routes downstream branches on the score (QA gates, self-review loops, multi-judge approval).',
    category: 'decision',
    icon: ClipboardCheck,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [19],
    defaultConfig: {
      judgeAgentSlug: '',
      question: '{{input}}',
      answer: '{{previous.output}}',
      threshold: 0.7,
    },
    estimatedDuration: '~2-6s',
  },
  {
    type: 'external_call',
    label: 'External Call',
    description: 'Call an external HTTP endpoint or agent.',
    category: 'input',
    icon: Globe,
    inputs: 1,
    outputs: 1,
    // Generic outbound HTTP — not an agentic pattern. Calls Stripe, Postmark,
    // or another agent endpoint; the latter would be A2A (15) but this step
    // doesn't presume that. Keep empty.
    relatedPatterns: [],
    defaultConfig: { url: '', method: 'POST', timeoutMs: 30000, authType: 'none' },
    estimatedDuration: '~1-10s',
  },
  {
    type: 'agent_call',
    label: 'Agent Call',
    description: 'Invoke a configured agent with its full system prompt, model, and tools.',
    category: 'agent',
    icon: Bot,
    inputs: 1,
    outputs: 1,
    // Multi-Agent Collaboration when invoking same-system agents; A2A when
    // crossing systems. Both apply.
    relatedPatterns: [7, 15],
    defaultConfig: { agentSlug: '', message: '{{input}}', maxToolIterations: 5 },
    estimatedDuration: '~3-15s',
  },
  {
    type: 'chat_turn',
    label: 'Chat Turn',
    description:
      'Conversational analog of llm_call — loads prior AiMessage rows for the named conversation so the LLM sees the full multi-turn history. Persists the new user + assistant messages back so future runs inherit them.',
    category: 'agent',
    icon: MessageSquareCode,
    inputs: 1,
    outputs: 1,
    // Memory Management — this step IS the canonical workflow-side
    // implementation of the pattern: pulls long-term conversational
    // memory (prior AiMessage rows) into a single LLM call.
    relatedPatterns: [8],
    defaultConfig: {
      agentSlug: '',
      conversationId: '{{trigger.conversationId}}',
      message: '{{trigger.text}}',
      historyLimit: 20,
      persistMessages: true,
    },
    estimatedDuration: '~2-8s',
  },
  {
    type: 'send_notification',
    label: 'Send Notification',
    description: 'Send an email or webhook notification with templated content.',
    category: 'output',
    icon: Bell,
    inputs: 1,
    outputs: 1,
    // Delivery primitive — not an agentic pattern.
    relatedPatterns: [],
    defaultConfig: {
      channel: 'email',
      to: '',
      subject: '',
      bodyTemplate: '{{input}}',
    },
    estimatedDuration: '~1-3s',
  },
  {
    type: 'orchestrator',
    label: 'Orchestrator',
    description: 'AI planner dynamically delegates tasks to agents and synthesizes results.',
    category: 'orchestration',
    icon: Network,
    inputs: 1,
    outputs: 1,
    // Planning + Multi-Agent Collaboration — the orchestrator step plans a
    // strategy and coordinates multiple agents to execute it.
    relatedPatterns: [6, 7],
    defaultConfig: {
      plannerPrompt: '',
      availableAgentSlugs: [],
      selectionMode: 'auto',
      maxRounds: 3,
      maxDelegationsPerRound: 5,
      timeoutMs: 120000,
    },
    estimatedDuration: '~30-120s',
  },
  {
    type: 'supervisor',
    label: 'Supervisor',
    description:
      'Independent post-hoc audit of the execution. A judge model reads the trace and emits an evidence-cited verdict (pass / concerns / fail).',
    category: 'decision',
    icon: Eye,
    inputs: 1,
    outputs: 1,
    // Evaluation pattern. Same family as `evaluate`, but cross-step audit
    // rather than single-output scoring.
    relatedPatterns: [19],
    defaultConfig: {
      assessmentCriteria: '',
      requireEvidenceCitations: true,
      minWeaknesses: 1,
      useJudgeModel: true,
      temperature: 0.2,
      failOnVerdict: 'never',
      includeStepOutputs: 'auto',
      defaultEnabled: true,
      respectRuntimeOptOut: true,
    },
    estimatedDuration: '~5-15s',
  },
  {
    type: 'report',
    label: 'Report',
    description:
      'Deterministic Markdown render of the trace — no LLM. Output feeds into downstream notification or download.',
    category: 'output',
    icon: FileText,
    inputs: 1,
    outputs: 1,
    relatedPatterns: [],
    defaultConfig: {
      format: 'markdown',
      includeStepOutputs: 'auto',
      defaultEnabled: true,
      respectRuntimeOptOut: true,
    },
    estimatedDuration: '<1s',
  },
] as const;

/** Look up a registry entry by step type. Returns undefined for unknown types. */
export function getStepMetadata(type: WorkflowStepType): StepRegistryEntry | undefined {
  return STEP_REGISTRY.find((entry) => entry.type === type);
}

/**
 * Compute outputs and labels for a step, accounting for dynamic config.
 *
 * Guard steps always have 2 outputs (Pass / Fail). Route and parallel
 * steps derive their output count from `config.routes` / `config.branches`
 * respectively; all other types use the registry defaults.
 */
export function getStepOutputs(
  type: WorkflowStepType,
  config: Record<string, unknown>
): { outputs: number; outputLabels?: string[] } {
  if (type === 'guard') {
    return { outputs: 2, outputLabels: ['Pass', 'Fail'] };
  }

  if (type === 'route') {
    const routes = Array.isArray(config.routes) ? config.routes : [];
    if (routes.length > 0) {
      return {
        outputs: routes.length,
        outputLabels: routes.map((r: unknown, i: number) => {
          const obj = r && typeof r === 'object' ? (r as Record<string, unknown>) : null;
          const label = obj && typeof obj.label === 'string' ? obj.label : '';
          return label || `Branch ${i + 1}`;
        }),
      };
    }
  }

  if (type === 'parallel') {
    const branches = Array.isArray(config.branches) ? config.branches : [];
    if (branches.length > 0) {
      return {
        outputs: branches.length,
        outputLabels: branches.map((_: unknown, i: number) => `Branch ${i + 1}`),
      };
    }
  }

  const meta = getStepMetadata(type);
  return { outputs: meta?.outputs ?? 1, outputLabels: meta?.outputLabels };
}

/** Ordered list of categories for grouping in the palette. */
export const STEP_CATEGORY_ORDER: readonly StepCategory[] = [
  'orchestration',
  'agent',
  'decision',
  'input',
  'output',
] as const;

/** Human-readable category labels shown as section headers in the palette. */
export const STEP_CATEGORY_LABELS: Record<StepCategory, string> = {
  orchestration: 'Orchestration',
  agent: 'Agents',
  decision: 'Decisions',
  input: 'Inputs',
  output: 'Outputs',
};

/** Tailwind classes per category used by `PatternNode` and palette chips. */
export const STEP_CATEGORY_COLOURS: Record<
  StepCategory,
  { bg: string; border: string; text: string; iconBg: string }
> = {
  orchestration: {
    bg: 'bg-category-2/10',
    border: 'border-category-2/40',
    text: 'text-category-2',
    iconBg: 'bg-category-2/15',
  },
  agent: {
    bg: 'bg-category-1/10',
    border: 'border-category-1/40',
    text: 'text-category-1',
    iconBg: 'bg-category-1/15',
  },
  decision: {
    bg: 'bg-category-7/10',
    border: 'border-category-7/40',
    text: 'text-category-7',
    iconBg: 'bg-category-7/15',
  },
  output: {
    bg: 'bg-category-8/10',
    border: 'border-category-8/40',
    text: 'text-category-8',
    iconBg: 'bg-category-8/15',
  },
  input: {
    bg: 'bg-muted/50',
    border: 'border-border',
    text: 'text-foreground',
    iconBg: 'bg-muted',
  },
};
