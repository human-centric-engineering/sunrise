'use client';

/**
 * WorkflowCanvas — the React Flow surface where pattern nodes live.
 *
 * The canvas is purely presentational: it owns no state, it just wires
 * React Flow's callbacks back up to the parent `<WorkflowBuilder>`.
 *
 * Drop handling: the palette sets `application/reactflow` to the step
 * type on dragstart. `onDrop` reads it back, validates the string
 * against the registry (rejects unknown types), and computes the
 * canvas-space position via `screenToFlowPosition`.
 */

import { useCallback } from 'react';
import { useTheme } from '@/hooks/use-theme';
import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  useReactFlow,
  type Edge,
  type OnConnect,
  type OnEdgesChange,
  type OnNodesChange,
} from '@xyflow/react';

import '@xyflow/react/dist/style.css';

import { getStepMetadata } from '@/lib/orchestration/engine/step-registry';

import { addNode } from '@/components/admin/orchestration/workflow-builder/add-node';
import { edgeTypes } from '@/components/admin/orchestration/workflow-builder/edge-types';
import { nodeTypes } from '@/components/admin/orchestration/workflow-builder/node-types';
import type { PatternNode } from '@/components/admin/orchestration/workflow-builder/workflow-mappers';

export interface WorkflowCanvasProps {
  nodes: PatternNode[];
  edges: Edge[];
  onNodesChange: OnNodesChange<PatternNode>;
  onEdgesChange: OnEdgesChange;
  onConnect: OnConnect;
  onNodeClick: (nodeId: string | null) => void;
  /** Called with a freshly-built node when the user drops a palette block. */
  onNodeAdd: (node: PatternNode) => void;
}

export function WorkflowCanvas({
  nodes,
  edges,
  onNodesChange,
  onEdgesChange,
  onConnect,
  onNodeClick,
  onNodeAdd,
}: WorkflowCanvasProps) {
  const { screenToFlowPosition } = useReactFlow();
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  const handleDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const type = event.dataTransfer.getData('application/reactflow');
      // Hard-validate against the registry so we never materialise an
      // unknown node type from the drop payload.
      if (!type || !getStepMetadata(type)) return;

      const position = screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });
      const node = addNode(type, position);
      if (node) onNodeAdd(node);
    },
    [onNodeAdd, screenToFlowPosition]
  );

  return (
    <div
      data-testid="workflow-canvas"
      className="bg-muted/20 relative flex-1 overflow-hidden"
      onDragOver={handleDragOver}
      onDrop={handleDrop}
    >
      {nodes.length === 0 && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
          <p className="text-muted-foreground text-sm">
            Empty canvas &mdash; drag a block from the palette to get started
          </p>
        </div>
      )}
      <ReactFlow<PatternNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onNodeClick={(_, node) => onNodeClick(node.id)}
        onPaneClick={() => onNodeClick(null)}
        forceColorMode={isDark ? 'dark' : 'light'}
        snapToGrid
        snapGrid={[16, 16]}
        fitView
        // Hidden on purpose (Sunrise Issue #1078). React Flow asks anyone who
        // hides its credit link to subscribe to React Flow Pro, and in
        // development it logs a console warning when the link is hidden. That
        // warning is expected. Each app that deploys Sunrise holds its own
        // licence: subscribe to React Flow Pro, or remove this prop so the
        // link shows. See .context/admin/workflow-builder.md.
        proOptions={{ hideAttribution: true }}
        aria-label="Workflow canvas"
      >
        <Background gap={16} color="var(--color-border)" />
        <Controls className="!border-border !bg-card [&>button]:!border-border [&>button]:!bg-card [&>button]:!fill-foreground [&>button:hover]:!bg-accent !shadow-lg" />
        <MiniMap
          zoomable
          pannable
          className="!bg-card"
          maskColor="color-mix(in srgb, var(--color-foreground) 30%, transparent)"
          nodeColor="color-mix(in srgb, var(--color-muted-foreground) 60%, transparent)"
        />
      </ReactFlow>
    </div>
  );
}
