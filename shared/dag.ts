// Graph helpers shared by the server (validation, scheduling) and the web
// client (live form validation, layout of the graph view).

export interface GraphNode {
  id: string;
  dependsOn: string[];
}

/**
 * Structural problems that make a task list unusable as a pipeline.
 * Returns human-readable messages; an empty array means the graph is valid.
 */
export function validateGraph(nodes: GraphNode[]): string[] {
  const errors: string[] = [];
  if (nodes.length === 0) return ['A pipeline needs at least one task.'];

  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) errors.push(`Task id "${node.id}" is used more than once.`);
    ids.add(node.id);
  }
  for (const node of nodes) {
    const seen = new Set<string>();
    for (const dep of node.dependsOn) {
      if (dep === node.id) errors.push(`Task "${node.id}" depends on itself.`);
      else if (!ids.has(dep)) errors.push(`Task "${node.id}" depends on unknown task "${dep}".`);
      else if (seen.has(dep)) errors.push(`Task "${node.id}" lists "${dep}" twice.`);
      seen.add(dep);
    }
  }
  if (errors.length > 0) return errors;

  const cycle = findCycle(nodes);
  if (cycle) errors.push(`Dependency cycle: ${cycle.join(' → ')}.`);
  return errors;
}

/** Returns one cycle as a path (first id repeated at the end), or null. */
export function findCycle(nodes: GraphNode[]): string[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const state = new Map<string, 'visiting' | 'done'>();
  const path: string[] = [];

  const visit = (id: string): string[] | null => {
    const s = state.get(id);
    if (s === 'done') return null;
    if (s === 'visiting') return [...path.slice(path.indexOf(id)), id];
    state.set(id, 'visiting');
    path.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    state.set(id, 'done');
    return null;
  };

  for (const node of nodes) {
    const found = visit(node.id);
    // The path follows "depends on" edges; reverse it to read in run order.
    if (found) return found.reverse();
  }
  return null;
}

/**
 * Level of each node = length of the longest dependency chain below it.
 * Nodes on the same level never depend on each other. Unknown dependencies
 * and cycles are tolerated (treated as absent) so the UI can draw drafts.
 */
export function computeLevels(nodes: GraphNode[]): Map<string, number> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const levels = new Map<string, number>();
  const visiting = new Set<string>();

  const level = (id: string): number => {
    const known = levels.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let max = -1;
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep) && dep !== id) max = Math.max(max, level(dep));
    }
    visiting.delete(id);
    levels.set(id, max + 1);
    return max + 1;
  };

  for (const node of nodes) level(node.id);
  return levels;
}
