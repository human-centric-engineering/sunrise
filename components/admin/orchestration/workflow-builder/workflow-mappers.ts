/**
 * Pure-TS mappers between the stored `WorkflowDefinition` DAG JSON and
 * the React Flow `nodes` / `edges` arrays the canvas consumes.
 *
 * These functions are intentionally free of React / React Flow imports
 * so they can be unit-tested without DOM or library setup.
 *
 * Layout persistence: x/y positions are stashed in `step.config._layout`.
 * The leading underscore signals "internal/UI metadata" — the validator
 * ignores unknown config keys, so this is schema-safe.
 */

import type { Edge, Node, XYPosition } from '@xyflow/react';

import { getStepOutputs } from '@/lib/orchestration/engine/step-registry';
import type {
  ConditionalEdge,
  WorkflowDefinition,
  WorkflowStep,
  WorkflowStepType,
} from '@/types/orchestration';

/** Data payload stored on each React Flow node used by the builder. */
export interface PatternNodeData extends Record<string, unknown> {
  label: string;
  /**
   * Mirrors `WorkflowStep.description`. Round-trips through the builder
   * so the textarea can read/write it without aliasing the config blob.
   * Empty string and `undefined` both serialise as "no description".
   */
  description?: string;
  type: WorkflowStepType;
  config: Record<string, unknown>;
  /**
   * Transient UI flag set by the live validator. Never persisted —
   * `flowToWorkflowDefinition` strips it before serialising.
   */
  hasError?: boolean;
  /**
   * Transient cost-cap band. 'warn' = step's own estimate exceeds a
   * meaningful share of the effective per-execution cap; 'over' = step
   * alone exceeds the whole cap. Painted by `PatternNode` as an amber
   * or red ring. Never persisted — set by the live cost-estimate hook
   * and dropped on serialise just like `hasError`.
   */
  costBand?: 'warn' | 'over';
}

export type PatternNode = Node<PatternNodeData, 'pattern'>;

const NODE_TYPE = 'pattern' as const;
const LAYOUT_KEY = '_layout';
const AUTO_LAYOUT_X_STEP = 220;
const AUTO_LAYOUT_Y_STEP = 150;
/** Alternate vertical offset per level to create a zigzag effect. */
const AUTO_LAYOUT_Y_STAGGER = 40;

interface StoredLayout {
  x: number;
  y: number;
}

/**
 * Read the persisted layout from a step's config, or return null if it
 * wasn't saved (first-time open).
 */
function readLayout(config: Record<string, unknown>): StoredLayout | null {
  const raw = config[LAYOUT_KEY];
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const x = obj.x;
  const y = obj.y;
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  return { x, y };
}

/**
 * Strip the internal `_layout` key from a config object so we don't
 * leak UI metadata into the round-trip before re-writing a fresh one.
 */
export function stripLayout(config: Record<string, unknown>): Record<string, unknown> {
  if (!(LAYOUT_KEY in config)) return config;
  const copy = { ...config };
  delete copy[LAYOUT_KEY];
  return copy;
}

/**
 * Simple BFS level assignment — nodes at level N are placed at
 * `x = N * AUTO_LAYOUT_X_STEP`, stacked vertically by visit order.
 *
 * Used when a step has no persisted layout. Unreachable steps get a
 * trailing column of their own.
 */
function autoLayout(definition: WorkflowDefinition): Map<string, XYPosition> {
  const positions = new Map<string, XYPosition>();
  if (definition.steps.length === 0) return positions;

  const byId = new Map(definition.steps.map((s) => [s.id, s]));
  const levels = new Map<string, number>();
  const queue: string[] = [];

  if (byId.has(definition.entryStepId)) {
    levels.set(definition.entryStepId, 0);
    queue.push(definition.entryStepId);
  }

  while (queue.length > 0) {
    const id = queue.shift()!;
    const level = levels.get(id) ?? 0;
    const step = byId.get(id);
    if (!step) continue;
    for (const edge of step.nextSteps) {
      if (!byId.has(edge.targetStepId)) continue;
      if (levels.has(edge.targetStepId)) continue;
      levels.set(edge.targetStepId, level + 1);
      queue.push(edge.targetStepId);
    }
  }

  // Unreachable steps land in the next column after the deepest reachable one.
  const maxLevel = Math.max(0, ...Array.from(levels.values()));
  const orphanLevel = maxLevel + 1;
  for (const step of definition.steps) {
    if (!levels.has(step.id)) {
      levels.set(step.id, orphanLevel);
    }
  }

  // Stack vertically within each level using first-seen order.
  // Odd levels are offset vertically to create a zigzag/staggered effect.
  const indexInLevel = new Map<number, number>();
  for (const step of definition.steps) {
    const level = levels.get(step.id) ?? orphanLevel;
    const idx = indexInLevel.get(level) ?? 0;
    const stagger = level % 2 === 1 ? AUTO_LAYOUT_Y_STAGGER : 0;
    positions.set(step.id, {
      x: level * AUTO_LAYOUT_X_STEP,
      y: idx * AUTO_LAYOUT_Y_STEP + stagger,
    });
    indexInLevel.set(level, idx + 1);
  }

  return positions;
}

/**
 * A step's config for the canvas, without `_layout`. For a guard whose
 * retry edge carries its own `maxRetries`, the config's `maxRetries` is
 * set to that edge's count, which is what the engine runs: the guard
 * editor then shows the real retry count, and the save mapper writes the
 * editor's value back to the same edge.
 */
function guardConfigWithEdgeRetries(step: WorkflowStep): Record<string, unknown> {
  const config = stripLayout(step.config);
  if (step.type !== 'guard') return config;
  const retryEdge = step.nextSteps.find(
    (e) =>
      e.condition?.toLowerCase() === 'fail' && typeof e.maxRetries === 'number' && e.maxRetries > 0
  );
  return retryEdge ? { ...config, maxRetries: retryEdge.maxRetries } : config;
}

/**
 * Pick which of a guard's fail edges is its retry edge, so the guard's
 * `maxRetries` config lands on that one alone. In order: a fail edge that
 * already carries its own retry count; else one whose target leads back
 * to the guard (a back-edge, which is the only kind the engine retries);
 * else the first fail edge.
 */
function pickGuardRetryEdge(
  guardId: string,
  failEdges: readonly Edge[],
  allEdges: readonly Edge[]
): Edge | undefined {
  const withRetries = failEdges.find(
    (e) => typeof e.data?.maxRetries === 'number' && e.data.maxRetries > 0
  );
  if (withRetries) return withRetries;
  if (failEdges.length > 1) {
    const backEdge = failEdges.find((e) => reaches(e.target, guardId, allEdges));
    if (backEdge) return backEdge;
  }
  return failEdges[0];
}

/** One of a node's outgoing canvas edges, with what it saves as. */
export interface ResolvedEdge {
  edge: Edge;
  /** The stored condition: the label without its "(retry ×N)" suffix. */
  condition?: string;
  /** The retry count this edge saves with, if it is a bounded retry. */
  maxRetries?: number;
}

/**
 * Resolve `node`'s outgoing edges (from `candidates`) to the condition
 * and retry count each saves with. The save mapper, the canvas cycle
 * check and the canvas retry-edge sync all use this, so they agree.
 * `allEdges` is the whole graph, used to find a guard's back-edge.
 */
export function resolveOutgoingEdges(
  node: PatternNode,
  candidates: readonly Edge[],
  allEdges: readonly Edge[]
): ResolvedEdge[] {
  const resolved = candidates
    .filter((e) => e.source === node.id)
    .map((e) => {
      let condition = typeof e.label === 'string' && e.label.length > 0 ? e.label : undefined;
      // Strip the " (retry ×N)" suffix that workflowDefinitionToFlow appends
      // so the stored condition is clean (e.g. "fail" not "fail (retry ×2)").
      if (condition) {
        condition = condition.replace(/\s*\(retry\s*[×x]\d+\)\s*$/i, '').trim() || undefined;
      }
      if (!condition && e.sourceHandle) {
        const { outputLabels } = getStepOutputs(node.data.type, node.data.config);
        const idx = parseInt(e.sourceHandle.replace('out-', ''), 10);
        if (outputLabels && !isNaN(idx) && idx < outputLabels.length) {
          condition = outputLabels[idx].toLowerCase();
        }
      }
      return { e, condition };
    });

  // A guard's "Retry on failure" setting belongs to exactly one fail
  // edge: its retry back-edge. Any other fail edge is the engine's
  // exhaustion handler (a sibling fail edge with no maxRetries), and
  // giving it the guard's count too would turn it into a second retry
  // edge, so the run halts silently once retries are spent.
  const guardRetryEdge =
    node.data.type === 'guard'
      ? pickGuardRetryEdge(
          node.id,
          resolved.filter((r) => r.condition?.toLowerCase() === 'fail').map((r) => r.e),
          allEdges
        )
      : undefined;
  const configRetries = node.data.config.maxRetries;

  return resolved.map(({ e, condition }) => {
    // maxRetries round-trips through the edge data. On a guard's retry
    // edge the guard's config wins when set: it is what the editor
    // shows (seeded from this edge on load) and what the author edits.
    let maxRetries =
      typeof e.data?.maxRetries === 'number' && e.data.maxRetries > 0
        ? e.data.maxRetries
        : undefined;
    if (e === guardRetryEdge && typeof configRetries === 'number') {
      maxRetries = configRetries > 0 ? configRetries : undefined;
    }
    return {
      edge: e,
      ...(condition ? { condition } : {}),
      ...(maxRetries ? { maxRetries } : {}),
    };
  });
}

/**
 * Bring a guard's outgoing canvas edges into line with its config after
 * the author edits "Retry on failure": each edge's `data.maxRetries`,
 * label and type then match what saving would write, so the canvas
 * shows the real count and the canvas checks see it. Other nodes'
 * edges, and edges already in line, are returned unchanged.
 */
export function syncGuardRetryEdges(guard: PatternNode, edges: readonly Edge[]): Edge[] {
  if (guard.data.type !== 'guard') return [...edges];
  const byEdge = new Map(resolveOutgoingEdges(guard, edges, edges).map((r) => [r.edge, r]));
  return edges.map((e) => {
    const r = byEdge.get(e);
    if (!r) return e;
    const current = typeof e.data?.maxRetries === 'number' ? e.data.maxRetries : undefined;
    const wasRetry = typeof current === 'number' && current > 0;
    if (current === r.maxRetries || (!wasRetry && !r.maxRetries)) return e;
    return {
      ...e,
      label: r.maxRetries ? `${r.condition ?? ''} (retry ×${r.maxRetries})`.trim() : r.condition,
      type: r.maxRetries ? 'retry' : 'default',
      data: { ...e.data, maxRetries: r.maxRetries },
    };
  });
}

/** Whether `to` can be reached from `from` along `edges`. */
function reaches(from: string, to: string, edges: readonly Edge[]): boolean {
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current === to) return true;
    for (const e of edges) {
      if (e.source === current && !seen.has(e.target)) {
        seen.add(e.target);
        queue.push(e.target);
      }
    }
  }
  return false;
}

/**
 * Convert a stored `WorkflowDefinition` into React Flow nodes + edges.
 * Uses persisted per-step `_layout` if present, otherwise auto-layouts
 * via BFS levelling from the entry step.
 */
export function workflowDefinitionToFlow(definition: WorkflowDefinition): {
  nodes: PatternNode[];
  edges: Edge[];
} {
  const autoPositions = autoLayout(definition);

  const nodes: PatternNode[] = definition.steps.map((step) => {
    const stored = readLayout(step.config);
    const position = stored ?? autoPositions.get(step.id) ?? { x: 0, y: 0 };
    return {
      id: step.id,
      type: NODE_TYPE,
      position,
      data: {
        label: step.name,
        ...(step.description ? { description: step.description } : {}),
        type: step.type,
        config: guardConfigWithEdgeRetries(step),
        hasError: false,
      },
    };
  });

  const edges: Edge[] = [];
  for (const step of definition.steps) {
    const { outputLabels } = getStepOutputs(step.type, step.config);
    step.nextSteps.forEach((edge, i) => {
      let sourceHandle: string | undefined;
      if (edge.condition && outputLabels) {
        const handleIndex = outputLabels.findIndex(
          (label) => label.toLowerCase() === edge.condition!.toLowerCase()
        );
        if (handleIndex >= 0) {
          sourceHandle = `out-${handleIndex}`;
        }
      }
      const isRetry = edge.maxRetries && edge.maxRetries > 0;
      edges.push({
        id: `${step.id}-${edge.targetStepId}-${i}`,
        source: step.id,
        target: edge.targetStepId,
        label: isRetry
          ? `${edge.condition ?? ''} (retry \u00d7${edge.maxRetries})`.trim()
          : (edge.condition ?? undefined),
        sourceHandle,
        targetHandle: 'in-0',
        type: isRetry ? 'retry' : 'default',
        data: {
          maxRetries: edge.maxRetries,
          // Edge-layout round-trip: surface the persisted control-point
          // position to the custom edge component so it can render the
          // user's last drag exactly. Absent on first load \u2192 component
          // computes a sensible default.
          controlPoint: edge._layout
            ? { x: edge._layout.controlPointX, y: edge._layout.controlPointY }
            : undefined,
        },
      });
    });
  }

  return { nodes, edges };
}

/**
 * Convert React Flow nodes + edges back into a `WorkflowDefinition`.
 * Stashes each node's x/y into its step config under `_layout` so the
 * next open restores the layout exactly.
 *
 * `entryStepId` is chosen in priority order:
 *   1. The explicit `entryStepId` argument if it still resolves to a node.
 *   2. The first node with no incoming edge.
 *   3. The first node in the list.
 */
export function flowToWorkflowDefinition(
  nodes: readonly PatternNode[],
  edges: readonly Edge[],
  opts: {
    entryStepId?: string;
    errorStrategy?: WorkflowDefinition['errorStrategy'];
  } = {}
): WorkflowDefinition {
  const nodeIds = new Set(nodes.map((n) => n.id));
  const targetIds = new Set(edges.map((e) => e.target));

  const steps: WorkflowStep[] = nodes.map((node) => {
    const resolved = resolveOutgoingEdges(
      node,
      edges.filter((e) => nodeIds.has(e.target)),
      edges
    );

    const outgoing: ConditionalEdge[] = resolved.map(({ edge: e, condition, maxRetries }) => {
      const data = e.data;
      const cp = (data as { controlPoint?: { x: unknown; y: unknown } } | undefined)?.controlPoint;
      const controlPoint =
        cp && typeof cp.x === 'number' && typeof cp.y === 'number'
          ? { controlPointX: cp.x, controlPointY: cp.y }
          : undefined;

      return {
        targetStepId: e.target,
        ...(condition ? { condition } : {}),
        ...(maxRetries ? { maxRetries } : {}),
        ...(controlPoint ? { _layout: controlPoint } : {}),
      };
    });

    const baseConfig = stripLayout(node.data.config ?? {});
    const config: Record<string, unknown> = {
      ...baseConfig,
      [LAYOUT_KEY]: { x: node.position.x, y: node.position.y },
    };

    // `description` round-trip: only persist when there's actual text
    // after trim, so re-saving a workflow that never had a description
    // doesn't introduce empty-string churn in the JSON snapshot.
    const trimmedDescription = node.data.description?.trim();
    return {
      id: node.id,
      name: node.data.label,
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
      type: node.data.type,
      config,
      nextSteps: outgoing,
    };
  });

  let entryStepId = opts.entryStepId;
  if (!entryStepId || !nodeIds.has(entryStepId)) {
    const noIncoming = nodes.find((n) => !targetIds.has(n.id));
    entryStepId = noIncoming?.id ?? nodes[0]?.id ?? '';
  }

  return {
    steps,
    entryStepId,
    errorStrategy: opts.errorStrategy ?? 'fail',
  };
}
