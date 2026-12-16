'use client';

/**
 * WorkflowBuilder — top-level client island rendered by the new/edit
 * admin pages.
 *
 * Owns the canvas state (nodes / edges / selection / name), the live
 * validation pipeline, and the save flow. Session 5.1b wiring:
 *
 *   - `capabilities` is fetched once for the Tool Call editor.
 *   - `validationErrors` is derived on every change from
 *     `validateWorkflow()` + `runExtraChecks()` (debounced 300 ms).
 *   - `errorByNodeId` marks each node with `data.hasError` so the
 *     `PatternNode` paints a red ring.
 *   - `handleSave` opens the `WorkflowDetailsDialog` the first time a
 *     create-mode save fires (we need slug + description before POST).
 *     On edit the details dialog is skipped and PATCH runs directly.
 *   - Save errors surface as an inline red alert above the canvas.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ReactFlowProvider,
  addEdge,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
} from '@xyflow/react';

import type { AiWorkflowWithVersion } from '@/types/orchestration';

import { apiClient, APIClientError } from '@/lib/api/client';
import { isStaleSave } from '@/lib/errors/save-error';
import { NO_SERVER_FIELDS, useSaveFailure } from '@/lib/hooks/use-save-failure';
import { SaveError } from '@/components/forms/form-error';
import { API } from '@/lib/api/endpoints';
import { logger } from '@/lib/logging';
import { getStepOutputs } from '@/lib/orchestration/engine/step-registry';
import { workflowDefinitionSchema } from '@/lib/validations/orchestration';
import { validateWorkflow } from '@/lib/orchestration/workflows/validator';
import { stepConfigErrors } from '@/lib/orchestration/workflows/step-config';
import { useTimeout } from '@/lib/hooks/use-timeout';

import { CliAuthoringHint } from '@/components/admin/orchestration/cli-authoring-hint';
import { WorkflowDefinitionHistoryPanel } from '@/components/admin/orchestration/workflow-definition-history-panel';
import { BlockConfigPanel } from '@/components/admin/orchestration/workflow-builder/block-config-panel';
import { BuilderToolbar } from '@/components/admin/orchestration/workflow-builder/builder-toolbar';
import { PublishDialog } from '@/components/admin/orchestration/workflow-builder/publish-dialog';
import { StaleSaveNotice } from '@/components/admin/orchestration/stale-save-notice';
import { ExecutionInputDialog } from '@/components/admin/orchestration/workflow-builder/execution-input-dialog';
import { ExecutionPanel } from '@/components/admin/orchestration/workflow-builder/execution-panel';
import { PatternPalette } from '@/components/admin/orchestration/workflow-builder/pattern-palette';
import { TemplateBanner } from '@/components/admin/orchestration/workflow-builder/template-banner';
import { TemplateDescriptionDialog } from '@/components/admin/orchestration/workflow-builder/template-description-dialog';
import {
  ValidationSummaryPanel,
  type CombinedError,
} from '@/components/admin/orchestration/workflow-builder/validation-summary-panel';
import { WorkflowCanvas } from '@/components/admin/orchestration/workflow-builder/workflow-canvas';
import { WorkflowDetailsDialog } from '@/components/admin/orchestration/workflow-builder/workflow-details-dialog';
import { WorkflowResourceSummary } from '@/components/admin/orchestration/workflow-builder/workflow-resource-summary';
import { runExtraChecks } from '@/components/admin/orchestration/workflow-builder/extra-checks';
import { useWorkflowCostEstimate } from '@/components/admin/orchestration/workflow-builder/use-workflow-cost-estimate';
import {
  saveWorkflow,
  type WorkflowDetails,
} from '@/components/admin/orchestration/workflow-builder/workflow-save';
import {
  flowToWorkflowDefinition,
  stripLayout,
  syncGuardRetryEdges,
  workflowDefinitionToFlow,
  type PatternNode,
} from '@/components/admin/orchestration/workflow-builder/workflow-mappers';
import type {
  AgentOption,
  CapabilityOption,
} from '@/components/admin/orchestration/workflow-builder/block-editors';
import type {
  TemplateCopySource,
  TemplateItem,
} from '@/components/admin/orchestration/workflow-builder/template-types';
import {
  templateMetadataSchema,
  toTemplateItem,
} from '@/components/admin/orchestration/workflow-builder/template-types';
import type { WorkflowDefinition, WorkflowTemplateMetadata } from '@/types/orchestration';
import {
  ModelOptionsProvider,
  toModelOptions,
  type CatalogueModelRow,
  type ModelOption,
} from '@/components/admin/orchestration/workflow-builder/block-editors/model-override-field';

export type WorkflowBuilderMode = 'create' | 'edit';

export interface WorkflowBuilderProps {
  mode: WorkflowBuilderMode;
  workflow?: AiWorkflowWithVersion | null;
  /** Pre-populate the canvas from a WorkflowDefinition (e.g. from advisor). */
  initialDefinition?: WorkflowDefinition;
  /** Server-prefetched capabilities for the Tool Call block editor. */
  initialCapabilities?: CapabilityOption[];
  /** Server-prefetched agents for the Orchestrator block editor. */
  initialAgents?: AgentOption[];
  /** Server-prefetched templates for the "Use template" dropdown. */
  initialTemplates?: Array<{
    slug: string;
    name: string;
    description: string;
    workflowDefinition: unknown;
    patternsUsed: number[];
    isTemplate: boolean;
    metadata: unknown;
    copySource?: TemplateCopySource;
  }>;
}

interface InitialState {
  nodes: PatternNode[];
  edges: Edge[];
  name: string;
  details: WorkflowDetails | null;
}

/**
 * Pick the definition to load onto the canvas.
 * Prefer the in-progress `draftDefinition`; fall back to the published version's
 * snapshot. Returns `unknown` so the caller can run its own Zod parse.
 */
function pickEditableDefinition(workflow: AiWorkflowWithVersion): unknown {
  if (workflow.draftDefinition !== null && workflow.draftDefinition !== undefined) {
    return workflow.draftDefinition;
  }
  return workflow.publishedVersion?.snapshot ?? null;
}

function initialState(
  workflow: AiWorkflowWithVersion | null | undefined,
  initialDefinition?: WorkflowDefinition
): InitialState {
  if (!workflow && initialDefinition && Array.isArray(initialDefinition.steps)) {
    const { nodes, edges } = workflowDefinitionToFlow(initialDefinition);
    return { nodes, edges, name: 'Imported workflow', details: null };
  }

  if (!workflow) {
    return { nodes: [], edges: [], name: 'Untitled workflow', details: null };
  }

  const defResult = workflowDefinitionSchema.safeParse(pickEditableDefinition(workflow));
  const def = defResult.success ? (defResult.data as WorkflowDefinition) : null;
  const baseDetails: WorkflowDetails = {
    slug: workflow.slug,
    description: workflow.description,
    errorStrategy: def?.errorStrategy ?? 'fail',
    isTemplate: workflow.isTemplate,
    maxCostPerExecutionUsd: workflow.maxCostPerExecutionUsd ?? null,
  };

  if (!def || !Array.isArray(def.steps)) {
    return { nodes: [], edges: [], name: workflow.name, details: baseDetails };
  }

  const { nodes, edges } = workflowDefinitionToFlow(def);
  return { nodes, edges, name: workflow.name, details: baseDetails };
}

function WorkflowBuilderInner({
  mode,
  workflow,
  initialDefinition,
  initialCapabilities,
  initialAgents,
  initialTemplates,
}: WorkflowBuilderProps) {
  const router = useRouter();
  const schedule = useTimeout();
  const seed = useMemo(
    () => initialState(workflow, initialDefinition),
    [workflow, initialDefinition]
  );

  const [nodes, setNodes, onNodesChange] = useNodesState<PatternNode>(seed.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(seed.edges);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [workflowName, setWorkflowName] = useState(seed.name);
  const [details, setDetails] = useState<WorkflowDetails | null>(seed.details);

  const nodeTypeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const node of nodes) {
      const t = node.data.type;
      counts[t] = (counts[t] ?? 0) + 1;
    }
    return counts;
  }, [nodes]);

  // Run-time toggle plumbing for the supervisor step. When the
  // workflow's DAG contains a `supervisor` step, the run dialog
  // surfaces a "Run neutral supervisor review" checkbox whose initial
  // state comes from that step's `defaultEnabled` config. The dialog
  // injects `__runSupervisor: <boolean>` into the resulting
  // `inputData`; the executor short-circuits to `expectedSkip` when
  // explicitly false.
  const supervisorInfo = useMemo(() => {
    const node = nodes.find((n) => n.data.type === 'supervisor');
    if (!node) return { hasSupervisorStep: false, supervisorDefaultEnabled: true };
    const config = node.data.config as Record<string, unknown> | undefined;
    const def = typeof config?.defaultEnabled === 'boolean' ? config.defaultEnabled : true;
    return { hasSupervisorStep: true, supervisorDefaultEnabled: def };
  }, [nodes]);

  // Parallel toggle plumbing for the `report` step.
  const reportInfo = useMemo(() => {
    const node = nodes.find((n) => n.data.type === 'report');
    if (!node) return { hasReportStep: false, reportDefaultEnabled: true };
    const config = node.data.config as Record<string, unknown> | undefined;
    const def = typeof config?.defaultEnabled === 'boolean' ? config.defaultEnabled : true;
    return { hasReportStep: true, reportDefaultEnabled: def };
  }, [nodes]);

  // Live validation state.
  const [validationErrors, setValidationErrors] = useState<CombinedError[]>([]);
  const summaryPanelRef = useRef<HTMLDivElement | null>(null);

  // Save flow state.
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // A refused save, save-as-template or discard: shown under the toolbar
  // holding those buttons (§124). A stale refusal goes to the notice instead.
  const save = useSaveFailure({
    fallback: 'Failed to save workflow. Try again in a moment.',
    fields: NO_SERVER_FIELDS,
  });
  // Save as template and discard report into the same box, naming the action.
  const { clear: clearSaveFailure, report: reportSaveFailure, show: showSaveFailure } = save;

  // Publish / draft state — populated from the workflow prop, kept in sync
  // by re-fetching on publish / discard.
  const [publishedVersion, setPublishedVersion] = useState<number | null>(
    workflow?.publishedVersion?.version ?? null
  );
  const [hasDraft, setHasDraft] = useState<boolean>(
    workflow?.draftDefinition !== null && workflow?.draftDefinition !== undefined
  );
  const [publishDialogOpen, setPublishDialogOpen] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);

  // The definition version this builder holds (§122 t-900): sent as If-Match
  // on save, publish and discard, and moved on by each of them and by a
  // rollback. `stale` is set when one is refused because the stored workflow
  // moved on; the canvas keeps the admin's edits until they reload.
  const [definitionVersion, setDefinitionVersion] = useState<string | undefined>(
    workflow?.definitionVersion
  );
  // Counts refusals, so each one remounts the notice and brings it into view (§124).
  const [stale, setStale] = useState(0);
  // The custom template the canvas was loaded from, until the next save: its
  // addresses are the template's, not typed here, so the save names it and
  // is refused if the template moved on (an erasure, say) since it loaded.
  const [copiedFrom, setCopiedFrom] = useState<TemplateCopySource | null>(null);

  // Capabilities for the Tool Call editor — server-prefetched via props,
  // with a client-side fallback if the page didn't provide them.
  const [capabilities, setCapabilities] = useState<readonly CapabilityOption[]>(
    initialCapabilities ?? []
  );

  // Agents for the Orchestrator editor — server-prefetched via props,
  // with a client-side fallback if the page didn't provide them.
  const [agents, setAgents] = useState<readonly AgentOption[]>(initialAgents ?? []);

  // Execution flow state.
  const [executionDialogOpen, setExecutionDialogOpen] = useState(false);
  const [executionPanelOpen, setExecutionPanelOpen] = useState(false);
  const [executionInput, setExecutionInput] = useState<{
    inputData: Record<string, unknown>;
    budgetLimitUsd?: number;
  } | null>(null);

  // Map server-prefetched templates to TemplateItem[].
  const templates = useMemo<readonly TemplateItem[]>(
    () => (initialTemplates ?? []).map(toTemplateItem),
    [initialTemplates]
  );

  // Template selection state. `pendingTemplate` drives the description
  // dialog — a null value hides it. The dialog confirms before the canvas
  // is actually replaced so we don't clobber in-progress work.
  const [pendingTemplate, setPendingTemplate] = useState<TemplateItem | null>(null);
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);

  // Fallback: fetch capabilities client-side only if not prefetched.
  useEffect(() => {
    if (initialCapabilities && initialCapabilities.length > 0) return;
    let cancelled = false;
    void apiClient
      .get<CapabilityOption[]>(API.ADMIN.ORCHESTRATION.CAPABILITIES, {
        params: { limit: 100 },
      })
      .then((result) => {
        if (!cancelled) setCapabilities(result);
      })
      .catch((err) => {
        logger.error('Failed to load capabilities for workflow builder', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [initialCapabilities]);

  // Fallback: fetch agents client-side only if not prefetched.
  useEffect(() => {
    if (initialAgents && initialAgents.length > 0) return;
    let cancelled = false;
    void apiClient
      .get<Array<{ slug: string; name: string; description: string | null }>>(
        API.ADMIN.ORCHESTRATION.AGENTS,
        { params: { limit: 100, isActive: true } }
      )
      .then((result) => {
        if (!cancelled) {
          setAgents(
            result.map((a) => ({ slug: a.slug, name: a.name, description: a.description }))
          );
        }
      })
      .catch((err) => {
        logger.error('Failed to load agents for workflow builder', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [initialAgents]);

  // The catalogue's active chat models on an active, set-up provider, for the
  // steps' model-override picker (§136 t-1068): one read for the whole
  // builder, scoped as the default-models form's options are (a model whose
  // provider is not set up would fail validation). A failed read leaves the
  // picker with only "the default" and whatever a step already holds.
  const [modelOptions, setModelOptions] = useState<readonly ModelOption[]>([]);
  useEffect(() => {
    let cancelled = false;
    void apiClient
      .get<CatalogueModelRow[]>(API.ADMIN.ORCHESTRATION.PROVIDER_MODELS, {
        params: { capability: 'chat', isActive: true, limit: 100 },
      })
      .then((rows) => {
        if (!cancelled) {
          setModelOptions(toModelOptions(rows));
        }
      })
      .catch((err) => {
        logger.error('Failed to load models for workflow builder', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Debounced live validation. Runs both the authoritative backend-aligned
  // validator and the FE-only extra checks, merges their errors, and
  // updates each node's `data.hasError` for the red ring.
  useEffect(() => {
    const handle = window.setTimeout(() => {
      if (nodes.length === 0) {
        setValidationErrors([]);
        return;
      }
      const definition = flowToWorkflowDefinition(nodes, edges);
      const coreErrors = validateWorkflow(definition).errors;
      const extraErrors = runExtraChecks(nodes, edges);
      // The step settings publish refuses (#1133), so the panel agrees with it.
      const settingErrors = stepConfigErrors(definition);
      const combined: CombinedError[] = [...coreErrors, ...settingErrors, ...extraErrors];
      setValidationErrors(combined);

      // Propagate per-node error flags.
      const errorIds = new Set(
        combined
          .map((e) => ('stepId' in e ? e.stepId : undefined))
          .filter((id): id is string => typeof id === 'string')
      );
      setNodes((prev) =>
        prev.map((node) => {
          const next = errorIds.has(node.id);
          if (Boolean(node.data.hasError) === next) return node;
          return { ...node, data: { ...node.data, hasError: next } };
        })
      );
    }, 300);

    return () => window.clearTimeout(handle);
    // We deliberately depend on nodes + edges (not setNodes) — every
    // change reschedules the debounce.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodes, edges]);

  // Live cost estimate against the draft definition. Hook is internally
  // debounced + keyed on a JSON snapshot so it survives the validator
  // re-rendering hasError back into node data without re-firing.
  // Extracted to a plain local so the memo's dependency is a simple
  // identifier — React Compiler can't preserve a manual memo whose dep is an
  // optional-member expression (`details?.errorStrategy`).
  const errorStrategy = details?.errorStrategy;
  const draftDefinitionForCost = useMemo<WorkflowDefinition | null>(() => {
    if (nodes.length === 0) return null;
    try {
      const raw = flowToWorkflowDefinition(nodes, edges, {
        errorStrategy,
      });
      // Only ask the estimator about *valid* drafts — a half-wired
      // canvas would just generate noise. Zod parse is cheap.
      const parsed = workflowDefinitionSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }, [nodes, edges, errorStrategy]);

  const { estimate: costEstimate, loading: costLoading } = useWorkflowCostEstimate(
    workflow?.id ?? null,
    draftDefinitionForCost
  );

  // Propagate per-node `costBand` from the estimate. Mirrors the
  // hasError pattern above: only writes when the band actually changes
  // so React Flow doesn't churn on every estimate refresh.
  useEffect(() => {
    const cap = costEstimate?.effectiveCapUsd ?? null;
    const bandByStepId = new Map<string, 'warn' | 'over'>();
    if (cap !== null && cap > 0 && costEstimate?.perStep) {
      // Per-step tinting tunables — slightly more sensitive than the
      // banner thresholds so individual steps light up before the whole
      // workflow does.
      const PER_STEP_WARN = 0.25;
      const PER_STEP_OVER = 1.0;
      for (const step of costEstimate.perStep) {
        const share = step.costUsd / cap;
        if (share >= PER_STEP_OVER) bandByStepId.set(step.stepId, 'over');
        else if (share >= PER_STEP_WARN) bandByStepId.set(step.stepId, 'warn');
      }
    }
    setNodes((prev) =>
      prev.map((node) => {
        const next = bandByStepId.get(node.id) ?? undefined;
        if (node.data.costBand === next) return node;
        return { ...node, data: { ...node.data, costBand: next } };
      })
    );
  }, [costEstimate, setNodes]);

  const onConnect = useCallback(
    (connection: Connection) => {
      let label: string | undefined;
      if (connection.sourceHandle) {
        const sourceNode = nodes.find((n) => n.id === connection.source);
        if (sourceNode) {
          const { outputLabels } = getStepOutputs(sourceNode.data.type, sourceNode.data.config);
          const idx = parseInt(connection.sourceHandle.replace('out-', ''), 10);
          if (outputLabels && !isNaN(idx) && idx < outputLabels.length) {
            label = outputLabels[idx].toLowerCase();
          }
        }
      }
      const sourceNode = nodes.find((n) => n.id === connection.source);
      setEdges((eds) => {
        const next = addEdge({ ...connection, type: 'default', label }, eds);
        // A fail edge drawn from a guard that already has a retry count
        // may be its retry edge: show it as one, as saving would.
        return sourceNode ? syncGuardRetryEdges(sourceNode, next) : next;
      });
    },
    [setEdges, nodes]
  );

  const handleNodeAdd = useCallback(
    (node: PatternNode) => {
      setNodes((prev) => [...prev, node]);
    },
    [setNodes]
  );

  const handleLabelChange = useCallback(
    (nodeId: string, label: string) => {
      setNodes((prev) =>
        prev.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, label } } : n))
      );
    },
    [setNodes]
  );

  const handleDescriptionChange = useCallback(
    (nodeId: string, description: string) => {
      setNodes((prev) =>
        prev.map((n) => (n.id === nodeId ? { ...n, data: { ...n.data, description } } : n))
      );
    },
    [setNodes]
  );

  const handleConfigChange = useCallback(
    (nodeId: string, partial: Record<string, unknown>) => {
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? { ...n, data: { ...n.data, config: { ...n.data.config, ...partial } } }
            : n
        )
      );
      // A guard's "Retry on failure" count lives on its retry edge too:
      // keep that edge's count, label and type in step with the editor.
      const node = nodes.find((n) => n.id === nodeId);
      if (node?.data.type === 'guard' && 'maxRetries' in partial) {
        const updated: PatternNode = {
          ...node,
          data: { ...node.data, config: { ...node.data.config, ...partial } },
        };
        setEdges((eds) => syncGuardRetryEdges(updated, eds));
      }
    },
    [setNodes, setEdges, nodes]
  );

  const handleNodeDelete = useCallback(
    (nodeId: string) => {
      setNodes((prev) => prev.filter((n) => n.id !== nodeId));
      setEdges((prev) => prev.filter((e) => e.source !== nodeId && e.target !== nodeId));
      setSelectedNodeId(null);
    },
    [setEdges, setNodes]
  );

  const { setCenter, getNode } = useReactFlow();

  const handleFocusNode = useCallback(
    (stepId: string) => {
      const node = getNode(stepId);
      if (!node) return;
      setSelectedNodeId(stepId);
      void setCenter(node.position.x + 100, node.position.y + 40, { zoom: 1.2, duration: 400 });
    },
    [getNode, setCenter]
  );

  const handleCopyJson = useCallback(() => {
    const def = flowToWorkflowDefinition(nodes, edges, {
      errorStrategy: details?.errorStrategy,
    });
    const cleaned = {
      ...def,
      steps: def.steps.map((s) => ({ ...s, config: stripLayout(s.config) })),
    };
    const json = JSON.stringify(cleaned, null, 2);
    // Returned, so the reload prompt can say whether the copy really landed.
    return navigator.clipboard.writeText(json);
  }, [nodes, edges, details?.errorStrategy]);

  const handleValidate = useCallback(() => {
    summaryPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, []);

  // ------------------------------------------------------------------
  // Template selection
  // ------------------------------------------------------------------

  const handleTemplateSelect = useCallback((template: TemplateItem) => {
    setPendingTemplate(template);
    setTemplateDialogOpen(true);
  }, []);

  const handleTemplateDialogOpenChange = useCallback((open: boolean) => {
    setTemplateDialogOpen(open);
    if (!open) setPendingTemplate(null);
  }, []);

  const handleTemplateConfirm = useCallback(() => {
    if (!pendingTemplate) return;
    const { nodes: templateNodes, edges: templateEdges } = workflowDefinitionToFlow(
      pendingTemplate.workflowDefinition
    );
    setNodes(templateNodes);
    setEdges(templateEdges);
    setCopiedFrom(pendingTemplate.copySource ?? null);
    setWorkflowName(pendingTemplate.name);
    setSelectedNodeId(null);
    clearSaveFailure();
    setTemplateDialogOpen(false);
    setPendingTemplate(null);
  }, [pendingTemplate, setEdges, setNodes, clearSaveFailure]);

  // ------------------------------------------------------------------
  // Save flow
  // ------------------------------------------------------------------

  // Extracted so the callback's dependency is a simple identifier — React
  // Compiler can't preserve a manual memo keyed on an optional-member
  // expression (`workflow?.id`).
  const editingWorkflowId = workflow?.id;
  const performSave = useCallback(
    async (resolvedDetails: WorkflowDetails) => {
      if (nodes.length === 0) {
        showSaveFailure('Add at least one step before saving.');
        return;
      }
      setSaving(true);
      clearSaveFailure();
      try {
        const savedWorkflow = await saveWorkflow({
          mode,
          workflowId: editingWorkflowId,
          definitionVersion,
          ...(copiedFrom ? { copiedFrom } : {}),
          name: workflowName.trim() || 'Untitled workflow',
          nodes,
          edges,
          details: resolvedDetails,
        });
        setDetails(resolvedDetails);
        if (mode === 'create') {
          router.push(`/admin/orchestration/workflows/${savedWorkflow.id}`);
        } else {
          // PATCH wrote the canvas to draftDefinition — surface that state so
          // the toolbar's status pill flips to "Editing draft" without a
          // round-trip refresh.
          setHasDraft(true);
          setDefinitionVersion(savedWorkflow.definitionVersion);
          // Saved: the draft is this workflow's own from here on.
          setCopiedFrom(null);
          setSaved(true);
          schedule(() => setSaved(false), 2500);
          router.refresh();
        }
      } catch (err) {
        if (isStaleSave(err)) {
          setStale((n) => n + 1);
          return;
        }
        const failure = reportSaveFailure(err);
        logger.error('Workflow save failed', { error: failure.message });
      } finally {
        setSaving(false);
      }
    },
    [
      edges,
      mode,
      nodes,
      router,
      editingWorkflowId,
      definitionVersion,
      copiedFrom,
      workflowName,
      schedule,
      clearSaveFailure,
      reportSaveFailure,
      showSaveFailure,
    ]
  );

  const handleSave = useCallback(() => {
    clearSaveFailure();
    if (details) {
      void performSave(details);
    } else {
      setSaveDialogOpen(true);
    }
  }, [details, performSave, clearSaveFailure]);

  // ------------------------------------------------------------------
  // Execution flow
  // ------------------------------------------------------------------

  // Save-as-template state.
  const [savingAsTemplate, setSavingAsTemplate] = useState(false);
  const [savedAsTemplate, setSavedAsTemplate] = useState(false);

  const handleSaveAsTemplate = useCallback(async () => {
    if (!workflow) return;

    if (
      !confirm(
        'Save this workflow as a reusable template? Other users will be able to create new workflows from it.'
      )
    )
      return;
    clearSaveFailure();
    setSavingAsTemplate(true);
    setSavedAsTemplate(false);
    try {
      await apiClient.post(API.ADMIN.ORCHESTRATION.workflowSaveAsTemplate(workflow.id), {});
      setSavedAsTemplate(true);
      schedule(() => setSavedAsTemplate(false), 2500);
    } catch (err) {
      reportSaveFailure(err, "Couldn't save as a template");
    } finally {
      setSavingAsTemplate(false);
    }
  }, [workflow, schedule, clearSaveFailure, reportSaveFailure]);

  const handleExecute = useCallback(() => {
    setExecutionDialogOpen(true);
  }, []);

  const handleExecutionConfirm = useCallback(
    (input: { inputData: Record<string, unknown>; budgetLimitUsd?: number }) => {
      setExecutionDialogOpen(false);
      setExecutionInput(input);
      setExecutionPanelOpen(true);
    },
    []
  );

  const handleExecutionPanelClose = useCallback(() => {
    setExecutionPanelOpen(false);
    setExecutionInput(null);
  }, []);

  const handleDialogConfirm = useCallback(
    (resolved: WorkflowDetails) => {
      setSaveDialogOpen(false);
      void performSave(resolved);
    },
    [performSave]
  );

  const handleHistoryRevert = useCallback(async () => {
    if (!workflow) return;
    try {
      const fresh = await apiClient.get<AiWorkflowWithVersion>(
        API.ADMIN.ORCHESTRATION.workflowById(workflow.id)
      );
      const parsed = workflowDefinitionSchema.safeParse(pickEditableDefinition(fresh));
      if (parsed.success) {
        const { nodes: revertedNodes, edges: revertedEdges } = workflowDefinitionToFlow(
          parsed.data
        );
        setNodes(revertedNodes);
        setEdges(revertedEdges);
        // Only with the canvas it describes: a version for content the canvas
        // does not hold would let the next save write that over it.
        setDefinitionVersion(fresh.definitionVersion);
        // The canvas is current again, so the reload prompt no longer applies.
        setStale(0);
      }
      // A rollback creates a new published version and clears the draft —
      // sync the toolbar pill to match.
      setPublishedVersion(fresh.publishedVersion?.version ?? null);
      setHasDraft(fresh.draftDefinition !== null && fresh.draftDefinition !== undefined);
    } catch (err) {
      logger.error('Failed to refresh canvas after revert', { err });
    }
  }, [workflow, setNodes, setEdges]);

  // ------------------------------------------------------------------
  // Publish / discard-draft flow
  // ------------------------------------------------------------------

  const handlePublishConfirm = useCallback(
    async (changeSummary: string | undefined) => {
      if (!workflow) return;
      setPublishing(true);
      setPublishError(null);
      try {
        const result = await apiClient.post<{
          version: { version: number };
          definitionVersion: string;
        }>(API.ADMIN.ORCHESTRATION.workflowPublish(workflow.id), {
          body: changeSummary ? { changeSummary } : {},
          options: { headers: { 'If-Match': definitionVersion ?? '' } },
        });
        setPublishedVersion(result.version.version);
        setDefinitionVersion(result.definitionVersion);
        setHasDraft(false);
        setPublishDialogOpen(false);
        setPublished(true);
        schedule(() => setPublished(false), 2500);
        router.refresh();
      } catch (err) {
        if (isStaleSave(err)) {
          setPublishDialogOpen(false);
          setStale((n) => n + 1);
          return;
        }
        const message =
          err instanceof APIClientError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Failed to publish';
        setPublishError(message);
        logger.error('Workflow publish failed', { error: message });
      } finally {
        setPublishing(false);
      }
    },
    [router, workflow, definitionVersion, schedule]
  );

  const handleDiscardDraft = useCallback(async () => {
    if (!workflow) return;
    if (!window.confirm('Discard the in-progress draft? The published version is unchanged.')) {
      return;
    }
    clearSaveFailure();
    try {
      await apiClient.post(API.ADMIN.ORCHESTRATION.workflowDiscardDraft(workflow.id), {
        options: { headers: { 'If-Match': definitionVersion ?? '' } },
      });
      // Reload the canvas from the published snapshot now that the draft is gone.
      const fresh = await apiClient.get<AiWorkflowWithVersion>(
        API.ADMIN.ORCHESTRATION.workflowById(workflow.id)
      );
      const parsed = workflowDefinitionSchema.safeParse(pickEditableDefinition(fresh));
      if (parsed.success) {
        const { nodes: revertedNodes, edges: revertedEdges } = workflowDefinitionToFlow(
          parsed.data
        );
        setNodes(revertedNodes);
        setEdges(revertedEdges);
        // As after a rollback: the version only with the canvas it describes.
        setDefinitionVersion(fresh.definitionVersion);
        // The canvas is current again, so the reload prompt no longer applies.
        setStale(0);
      }
      setHasDraft(false);
      router.refresh();
    } catch (err) {
      if (isStaleSave(err)) {
        setStale((n) => n + 1);
        return;
      }
      logger.error('Workflow discard-draft failed', { err });
      reportSaveFailure(err, "Couldn't discard the draft");
    }
  }, [
    router,
    setEdges,
    setNodes,
    workflow,
    definitionVersion,
    clearSaveFailure,
    reportSaveFailure,
  ]);

  const selectedNode = nodes.find((n) => n.id === selectedNodeId) ?? null;

  return (
    <div className="bg-card text-card-foreground flex h-[calc(100vh-4rem)] flex-col overflow-hidden rounded-xl border">
      <BuilderToolbar
        mode={mode}
        workflowName={workflowName}
        onNameChange={setWorkflowName}
        onCopyJson={handleCopyJson}
        onValidate={handleValidate}
        onSave={handleSave}
        onExecute={handleExecute}
        onSaveAsTemplate={() => void handleSaveAsTemplate()}
        savingAsTemplate={savingAsTemplate}
        savedAsTemplate={savedAsTemplate}
        onTemplateSelect={handleTemplateSelect}
        templates={templates}
        templatesDisabled={mode === 'edit'}
        saving={saving}
        saved={saved}
        hasErrors={validationErrors.length > 0}
        publishedVersion={publishedVersion}
        hasDraft={hasDraft}
        onPublish={() => {
          setPublishError(null);
          setPublishDialogOpen(true);
        }}
        onDiscardDraft={() => void handleDiscardDraft()}
        publishing={publishing}
        published={published}
      />

      <PublishDialog
        open={publishDialogOpen}
        onOpenChange={(open) => {
          setPublishDialogOpen(open);
          if (!open) setPublishError(null);
        }}
        onConfirm={handlePublishConfirm}
        publishing={publishing}
        errorMessage={publishError}
        nextVersion={publishedVersion === null ? 1 : publishedVersion + 1}
      />

      {mode === 'create' && (
        <div className="border-b px-4 py-3">
          <CliAuthoringHint resource="workflows" />
        </div>
      )}

      {workflow?.isTemplate ? (
        <TemplateBanner
          name={workflow.name}
          description={workflow.description}
          isTemplate={workflow.isTemplate}
          metadata={
            (templateMetadataSchema.safeParse(workflow.metadata).data as
              WorkflowTemplateMetadata | undefined) ?? null
          }
          workflowDefinition={
            workflowDefinitionSchema.safeParse(pickEditableDefinition(workflow)).data ?? null
          }
        />
      ) : workflow?.description ? (
        <div className="text-muted-foreground border-b px-4 py-2 text-sm">
          {workflow.description}
        </div>
      ) : null}

      <WorkflowResourceSummary
        nodes={nodes}
        capabilities={capabilities}
        agents={agents}
        onFocusNode={handleFocusNode}
        costEstimate={costEstimate}
        costLoading={costLoading}
      />

      <div ref={summaryPanelRef}>
        <ValidationSummaryPanel errors={validationErrors} onFocusNode={handleFocusNode} />
      </div>

      {mode === 'edit' && workflow && (
        <div className="border-b px-4 py-2">
          <WorkflowDefinitionHistoryPanel
            workflowId={workflow.id}
            onReverted={() => void handleHistoryRevert()}
          />
        </div>
      )}

      {stale > 0 && (
        <div className="border-b px-4 py-2">
          <StaleSaveNotice
            key={stale}
            what={
              copiedFrom ? 'This workflow, or the template it was started from,' : 'This workflow'
            }
            onCopyChanges={handleCopyJson}
          />
        </div>
      )}

      {save.failure && (
        <div className="border-b px-4 py-2">
          <SaveError failure={save.failure} />
        </div>
      )}

      <div className="flex flex-1 overflow-hidden">
        <PatternPalette typeCounts={nodeTypeCounts} />
        <WorkflowCanvas
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onNodeClick={setSelectedNodeId}
          onNodeAdd={handleNodeAdd}
        />
        {selectedNode && (
          <ModelOptionsProvider models={modelOptions}>
            <BlockConfigPanel
              node={selectedNode}
              onLabelChange={handleLabelChange}
              onDescriptionChange={handleDescriptionChange}
              onConfigChange={handleConfigChange}
              onDelete={handleNodeDelete}
              capabilities={capabilities}
              agents={agents}
            />
          </ModelOptionsProvider>
        )}
        {executionPanelOpen && executionInput && workflow && (
          <ExecutionPanel
            open={executionPanelOpen}
            workflowId={workflow.id}
            inputData={executionInput.inputData}
            budgetLimitUsd={executionInput.budgetLimitUsd}
            onClose={handleExecutionPanelClose}
          />
        )}
      </div>

      <ExecutionInputDialog
        open={executionDialogOpen}
        onOpenChange={setExecutionDialogOpen}
        onConfirm={handleExecutionConfirm}
        workflowId={workflow?.id ?? ''}
        hasSupervisorStep={supervisorInfo.hasSupervisorStep}
        supervisorDefaultEnabled={supervisorInfo.supervisorDefaultEnabled}
        hasReportStep={reportInfo.hasReportStep}
        reportDefaultEnabled={reportInfo.reportDefaultEnabled}
      />

      <WorkflowDetailsDialog
        open={saveDialogOpen}
        workflowName={workflowName}
        initial={details ?? undefined}
        onOpenChange={setSaveDialogOpen}
        onConfirm={handleDialogConfirm}
      />

      <TemplateDescriptionDialog
        open={templateDialogOpen}
        template={pendingTemplate}
        canvasHasContent={nodes.length > 0}
        onOpenChange={handleTemplateDialogOpenChange}
        onConfirm={handleTemplateConfirm}
      />
    </div>
  );
}

export function WorkflowBuilder(props: WorkflowBuilderProps) {
  // React Flow requires a provider wrapper for `useReactFlow` et al.
  return (
    <ReactFlowProvider>
      <WorkflowBuilderInner {...props} />
    </ReactFlowProvider>
  );
}
