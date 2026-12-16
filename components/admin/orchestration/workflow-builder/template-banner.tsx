'use client';

/**
 * TemplateBanner — displayed at the top of the workflow builder when
 * the workflow being edited is a template row with template metadata.
 *
 * Reads that metadata (patterns, flow summary, use cases) from the
 * `AiWorkflow.metadata` JSON column.
 */

import { BookOpen, ChevronDown, ChevronUp, DollarSign } from 'lucide-react';
import { useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import type { WorkflowDefinition, WorkflowTemplateMetadata } from '@/types/orchestration';

export interface TemplateBannerProps {
  /** The name of the template workflow. */
  name: string;
  /** The description of the template workflow. */
  description: string;
  /** Whether the workflow is flagged as a template in the database. */
  isTemplate: boolean;
  /** Template metadata from the workflow's metadata JSON column. */
  metadata: WorkflowTemplateMetadata | null;
  /** The workflow definition — used to estimate cost per run. */
  workflowDefinition?: WorkflowDefinition | null;
}

/**
 * Step types that involve an LLM call and thus incur token costs.
 * Used to produce a rough cost-per-run estimate on the template banner.
 */
const LLM_STEP_TYPES = new Set([
  'llm_call',
  'chain',
  'reflect',
  'evaluate',
  'plan',
  'route',
  'agent_call',
]);

/**
 * Rough cost estimate per LLM step by tier assumption.
 * These are mid-range estimates assuming ~1,500 input + ~500 output tokens per step.
 */
const COST_PER_STEP_USD = {
  budget: 0.002,
  mid: 0.01,
  frontier: 0.05,
};

function estimateWorkflowCost(def: WorkflowDefinition | null | undefined): string | null {
  if (!def || !def.steps || def.steps.length === 0) return null;
  const llmSteps = def.steps.filter((s) => LLM_STEP_TYPES.has(s.type));
  if (llmSteps.length === 0) return null;

  const lowEnd = llmSteps.length * COST_PER_STEP_USD.budget;
  const highEnd = llmSteps.length * COST_PER_STEP_USD.frontier;

  const formatCost = (v: number) => {
    if (v < 0.01) return `$${v.toFixed(4)}`;
    if (v < 1) return `$${v.toFixed(3)}`;
    return `$${v.toFixed(2)}`;
  };

  return `${formatCost(lowEnd)}–${formatCost(highEnd)}`;
}

export function TemplateBanner({
  name,
  description,
  isTemplate,
  metadata,
  workflowDefinition,
}: TemplateBannerProps) {
  const [expanded, setExpanded] = useState(false);
  const costEstimate = estimateWorkflowCost(workflowDefinition);

  if (!isTemplate || !metadata) return null;

  return (
    <div
      data-testid="template-banner"
      className="border-tone-info-foreground/30 bg-tone-info border-b px-4 py-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <BookOpen className="text-tone-info-foreground mt-0.5 h-4 w-4 shrink-0" />
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-tone-info-foreground font-medium">{name}</span>
              <Badge
                variant="secondary"
                className="bg-tone-info text-tone-info-foreground px-1.5 py-0 text-[11px] leading-5"
              >
                Template
              </Badge>
              {costEstimate && (
                <Tip label="Estimated cost per run based on LLM step count. Range shows budget-tier to frontier-tier pricing. Actual cost depends on context length and model selection.">
                  <Badge
                    variant="outline"
                    className="text-tone-success-foreground gap-1 px-1.5 py-0 text-[11px] leading-5"
                  >
                    <DollarSign className="h-3 w-3" />
                    {costEstimate}/run
                  </Badge>
                </Tip>
              )}
            </div>
            <p className="text-tone-info-foreground/80 mt-0.5 text-sm">{description}</p>
          </div>
        </div>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setExpanded((prev) => !prev)}
          className="text-tone-info-foreground hover:bg-tone-info mt-0.5 h-7 shrink-0"
        >
          {expanded ? (
            <>
              Less <ChevronUp className="ml-1 h-3.5 w-3.5" />
            </>
          ) : (
            <>
              More <ChevronDown className="ml-1 h-3.5 w-3.5" />
            </>
          )}
        </Button>
      </div>

      {expanded && (
        <div className="text-tone-info-foreground mt-2.5 space-y-3 text-sm">
          <div className="flex flex-wrap gap-1.5">
            {metadata.patterns.map((pattern) => (
              <Badge
                key={pattern.number}
                variant="secondary"
                className="bg-tone-info text-tone-info-foreground"
              >
                #{pattern.number} {pattern.name}
              </Badge>
            ))}
          </div>

          <div>
            <p className="text-tone-info-foreground/70 mb-1 text-xs font-semibold tracking-wide uppercase">
              Flow
            </p>
            <p className="leading-relaxed">{metadata.flowSummary}</p>
          </div>

          {metadata.useCases.length > 0 && (
            <div>
              <p className="text-tone-info-foreground/70 mb-1 text-xs font-semibold tracking-wide uppercase">
                Use cases
              </p>
              <ul className="space-y-1">
                {metadata.useCases.map((uc) => (
                  <li key={uc.title}>
                    <span className="font-medium">{uc.title}</span>
                    <span className="text-tone-info-foreground"> &mdash; {uc.scenario}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
