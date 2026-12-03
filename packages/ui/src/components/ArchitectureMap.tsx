import '@xyflow/react/dist/style.css';
import React, { useMemo, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import dagre from '@dagrejs/dagre';
import type { ArchitectureMapGraph, WebviewIntent } from '@newview/engine/protocol';
import { useHostTransport } from '../transport.js';
import { useNvThemeType } from '../theme.js';

function layoutArchitecture(
  graph: ArchitectureMapGraph,
  direction: 'LR' | 'TB',
  sendIntent: (intent: WebviewIntent) => void,
): { nodes: Node[]; edges: Edge[] } {
  const g = new dagre.graphlib.Graph();
  g.setDefaultEdgeLabel(() => ({}));
  g.setGraph({
    rankdir: direction,
    nodesep: direction === 'LR' ? 85 : 110,
    ranksep: direction === 'LR' ? 185 : 115,
    marginx: 40,
    marginy: 40,
  });

  const nodeW = 220;
  const nodeH = 66;
  for (const n of graph.nodes) {
    g.setNode(n.id, { width: nodeW, height: nodeH });
  }
  for (const e of graph.edges) {
    g.setEdge(e.from, e.to);
  }
  dagre.layout(g);

  const isHorizontal = direction === 'LR';

  const nodes: Node[] = graph.nodes.map(n => {
    const pos = g.node(n.id);
    return {
      id: n.id,
      sourcePosition: isHorizontal ? Position.Right : Position.Bottom,
      targetPosition: isHorizontal ? Position.Left : Position.Top,
      position: { x: (pos?.x ?? 0) - nodeW / 2, y: (pos?.y ?? 0) - nodeH / 2 },
      data: {
        // R382: Render each node label inside an accessible native <button> so keyboard users can activate with Tab + Enter/Space!
        label: (
          <button
            type="button"
            onClick={ev => {
              ev.stopPropagation();
              sendIntent({
                type: 'openArchitectureTarget',
                repo: n.target.repo,
                guide: n.target.guide,
                step: n.target.step,
                ref: n.target.ref,
              });
            }}
            style={{
              width: '100%',
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
              textAlign: 'left',
              background: 'transparent',
              border: 'none',
              padding: 0,
              color: 'inherit',
              cursor: 'pointer',
            }}
            aria-label={`Open ${n.label} (${n.target.repo}, step ${n.target.step})`}
          >
            <div style={{ fontWeight: 700, fontSize: 12.5 }}>{n.label}</div>
            <div style={{ fontSize: 10.5, opacity: 0.72 }}>
              {n.target.repo} · {n.target.step}
            </div>
          </button>
        ),
        target: n.target,
      },
      style: {
        width: nodeW,
        minHeight: nodeH,
        background: 'var(--nv-map-node-bg)',
        color: 'var(--nv-map-node-fg)',
        border: '1px solid var(--nv-map-node-border)',
        borderRadius: 8,
        padding: '10px 14px',
        cursor: 'pointer',
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.22)',
      },
    };
  });

  const edges: Edge[] = graph.edges.map((e, i) => ({
    id: `${e.from}-${e.to}-${i}`,
    source: e.from,
    target: e.to,
    type: 'smoothstep',
    label: e.label,
    markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
    style: { stroke: 'var(--nv-map-edge-stroke)', strokeWidth: 1.8 },
    labelStyle: {
      fill: 'var(--nv-map-node-fg)',
      fontSize: 11,
      fontWeight: 500,
    },
    labelBgStyle: {
      fill: 'var(--nv-map-label-bg)',
      fillOpacity: 0.94,
      stroke: 'var(--nv-map-label-border)',
      strokeWidth: 1,
    },
    labelBgPadding: [8, 4],
    labelBgBorderRadius: 4,
  }));

  return { nodes, edges };
}

export function ArchitectureMap({
  graph,
  tall = false,
}: {
  graph: ArchitectureMapGraph;
  tall?: boolean;
}) {
  const transport = useHostTransport();
  const themeType = useNvThemeType();
  const [direction, setDirection] = useState<'LR' | 'TB'>('LR');
  const { nodes, edges } = useMemo(
    () => layoutArchitecture(graph, direction, intent => transport.sendIntent(intent)),
    [graph, direction, transport],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, color: 'var(--nv-muted)' }}>
        <span>Click any component node to jump directly to its code block. Drag or scroll to pan and zoom.</span>
        <div className="nv-actions">
          <button
            className={`nv-chip ${direction === 'LR' ? 'active' : ''}`}
            onClick={() => setDirection('LR')}
          >
            Left → Right
          </button>
          <button
            className={`nv-chip ${direction === 'TB' ? 'active' : ''}`}
            onClick={() => setDirection('TB')}
          >
            Top ↓ Bottom
          </button>
        </div>
      </div>

      <div
        style={{
          width: '100%',
          height: tall ? 'calc(100vh - 220px)' : 500,
          minHeight: 420,
          border: '1px solid var(--nv-border)',
          borderRadius: 8,
          overflow: 'hidden',
        }}
        role="region"
        aria-label="Architecture map"
      >
        <ReactFlow
          key={direction}
          forceColorMode={themeType}
          nodes={nodes}
          edges={edges}
          fitView
          fitViewOptions={{ padding: 0.28 }}
          minZoom={0.35}
          maxZoom={1.6}
          nodesDraggable={false}
          nodesConnectable={false}
          onNodeClick={(_ev, node) => {
            const target = node.data?.target as ArchitectureMapGraph['nodes'][number]['target'] | undefined;
            if (target) {
              transport.sendIntent({
                type: 'openArchitectureTarget',
                repo: target.repo,
                guide: target.guide,
                step: target.step,
                ref: target.ref,
              });
            }
          }}
        >
          <Background color="var(--nv-border)" gap={20} size={1} />
          <Controls showInteractive={false} />
          <MiniMap
            pannable
            zoomable
            style={{ background: 'var(--nv-surface)', border: '1px solid var(--nv-border)' }}
            nodeColor="var(--nv-accent)"
            maskColor={themeType === 'dark' ? 'rgba(0, 0, 0, 0.55)' : 'rgba(240, 244, 248, 0.65)'}
          />
        </ReactFlow>
      </div>
    </div>
  );
}
