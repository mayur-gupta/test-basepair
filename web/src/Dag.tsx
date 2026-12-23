// Draws a task graph left to right: tasks in the same column have no
// dependency on each other and can run at the same time.

import { useMemo } from 'react';
import { computeLevels } from '../../shared/dag.ts';
import type { TaskStatus } from '../../shared/types.ts';
import { statusGlyph, statusLabel } from './components.tsx';

export interface DagNode {
  id: string;
  /** Shown instead of the id when given (the builder uses internal keys as ids). */
  label?: string;
  dependsOn: string[];
  status?: TaskStatus;
}

const NODE_W = 172;
const NODE_H = 44;
const LANE_H = 10;
const GAP_X = 56;
const GAP_Y = 14;
const PAD = 8;

/** A place in a column: either a task box or a lane an edge passes through. */
interface Slot {
  key: string;
  node?: DagNode;
  /** Slots in the previous column this one connects to (used for ordering). */
  from: string[];
  height: number;
}

interface Edge {
  from: string;
  to: string;
  /** Lanes the edge passes through, one per column it skips. */
  via: string[];
}

interface Point {
  x: number;
  y: number;
}

function layout(nodes: DagNode[]) {
  const levels = computeLevels(nodes);
  // Dense on purpose: while a draft contains a cycle, some levels can be empty.
  const depth = Math.max(0, ...levels.values()) + 1;
  const columns: Slot[][] = Array.from({ length: depth }, () => []);
  const slots = new Map<string, Slot>();
  const edges: Edge[] = [];

  for (const node of nodes) {
    const slot: Slot = { key: node.id, node, from: [], height: NODE_H };
    slots.set(node.id, slot);
    columns[levels.get(node.id) ?? 0].push(slot);
  }

  for (const node of nodes) {
    for (const dep of new Set(node.dependsOn)) {
      if (dep === node.id || !slots.has(dep)) continue;
      const fromLevel = levels.get(dep)!;
      const toLevel = levels.get(node.id)!;
      // An edge that skips columns gets its own lane in each of them, so it
      // is routed around the boxes there instead of running behind them.
      const via: string[] = [];
      let previous = dep;
      for (let level = fromLevel + 1; level < toLevel; level++) {
        const key = `${dep}\u2192${node.id}@${level}`;
        columns[level].push({ key, from: [previous], height: LANE_H });
        via.push(key);
        previous = key;
      }
      // Only possible while editing a graph that still contains a cycle.
      if (fromLevel < toLevel) slots.get(node.id)!.from.push(previous);
      edges.push({ from: dep, to: node.id, via });
    }
  }

  // Order each column by the average row of what it connects to, which keeps
  // most edges from crossing.
  const row = new Map<string, number>();
  columns.forEach((column, level) => {
    if (level > 0) {
      const weights = new Map(
        column.map((slot) => {
          const rows = slot.from.map((k) => row.get(k)).filter((r): r is number => r !== undefined);
          return [slot.key, rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : 0];
        }),
      );
      column.sort((a, b) => weights.get(a.key)! - weights.get(b.key)!);
    }
    column.forEach((slot, i) => row.set(slot.key, i));
  });

  const columnHeight = (column: Slot[]) => column.reduce((sum, s) => sum + s.height, 0) + (column.length - 1) * GAP_Y;
  const height = Math.max(NODE_H, ...columns.map(columnHeight)) + PAD * 2;
  const width = PAD * 2 + columns.length * NODE_W + Math.max(0, columns.length - 1) * GAP_X;

  /** Left edge and vertical centre of every slot. */
  const at = new Map<string, Point>();
  columns.forEach((column, level) => {
    let y = (height - columnHeight(column)) / 2;
    for (const slot of column) {
      at.set(slot.key, { x: PAD + level * (NODE_W + GAP_X), y: y + slot.height / 2 });
      y += slot.height + GAP_Y;
    }
  });

  return { at, edges, width, height };
}

function edgePath(edge: Edge, at: Map<string, Point>): string {
  const start = at.get(edge.from)!;
  let x = start.x + NODE_W;
  let y = start.y;
  let d = `M${x},${y}`;
  const curveTo = (to: Point) => {
    const bend = Math.max(24, Math.abs(to.x - x) / 2);
    d += ` C${x + bend},${y} ${to.x - bend},${to.y} ${to.x},${to.y}`;
    x = to.x;
    y = to.y;
  };
  for (const key of edge.via) {
    curveTo(at.get(key)!);
    x += NODE_W;
    d += ` H${x}`;
  }
  curveTo(at.get(edge.to)!);
  return d;
}

export function Dag({
  nodes,
  selected,
  onSelect,
}: {
  nodes: DagNode[];
  selected?: string | null;
  onSelect?: (id: string) => void;
}) {
  const { at, edges, width, height } = useMemo(() => layout(nodes), [nodes]);
  const statusOf = new Map(nodes.map((n) => [n.id, n.status]));

  return (
    <div className="dag-scroll">
      <svg className="dag" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="group" aria-label="Task graph">
        <g>
          {edges.map((edge) => (
            <path
              key={`${edge.from}->${edge.to}`}
              className={`dag-edge ${statusOf.get(edge.from) ? `status-${statusOf.get(edge.from)}` : ''} ${statusOf.get(edge.to) === 'running' ? 'is-flowing' : ''}`}
              d={edgePath(edge, at)}
            />
          ))}
        </g>
        {nodes.map((node) => {
          const { x, y } = at.get(node.id)!;
          const status = node.status;
          const label = (node.label ?? node.id) || '(unnamed)';
          const max = status ? 15 : 17;
          return (
            <g
              key={node.id}
              className={`dag-node ${status ? `status-${status}` : ''} ${selected === node.id ? 'is-selected' : ''} ${onSelect ? 'is-clickable' : ''}`}
              transform={`translate(${x},${y - NODE_H / 2})`}
              onClick={onSelect ? () => onSelect(node.id) : undefined}
              onKeyDown={onSelect ? (e) => (e.key === 'Enter' || e.key === ' ') && onSelect(node.id) : undefined}
              tabIndex={onSelect ? 0 : undefined}
              role={onSelect ? 'button' : undefined}
              aria-label={status ? `${label}: ${statusLabel(status)}` : label}
            >
              <title>{status ? `${label}: ${statusLabel(status)}` : label}</title>
              <rect className="dag-node-box" width={NODE_W} height={NODE_H} rx={11} />
              {status ? (
                <>
                  {/* The lamp: colour plus a glyph, so state never depends on colour alone. */}
                  <circle className="dag-node-lamp" cx={22} cy={NODE_H / 2} r={11} />
                  <text className="dag-node-glyph" x={22} y={NODE_H / 2} dominantBaseline="central" textAnchor="middle">
                    {statusGlyph(status)}
                  </text>
                </>
              ) : (
                <circle className="dag-node-port" cx={14} cy={NODE_H / 2} r={3.5} />
              )}
              <text className="dag-node-label" x={status ? 42 : 26} y={NODE_H / 2} dominantBaseline="central">
                {label.length > max ? `${label.slice(0, max - 1)}…` : label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
