import { isNonEmptyString } from './helpers.mjs';

export function detectCyclesAndWaves(slices, sliceById, errors) {
  const color = new Map();
  const stack = [];
  const reported = new Set();

  for (const s of slices) {
    if (s && isNonEmptyString(s.id) && sliceById.get(s.id) === s) color.set(s.id, 0);
  }

  function dfs(id) {
    color.set(id, 1);
    stack.push(id);
    const slice = sliceById.get(id);
    const deps = Array.isArray(slice?.depends_on) ? slice.depends_on : [];
    for (const dep of deps) {
      if (!sliceById.has(dep) || dep === id) continue;
      const state = color.get(dep);
      if (state === 1) {
        const idx = stack.indexOf(dep);
        const cycle = [...stack.slice(idx), dep];
        const key = cycle.join('->');
        if (!reported.has(key)) {
          reported.add(key);
          errors.push({
            code: 'DEPENDENCY_CYCLE',
            cycle,
            message: `Dependency cycle detected: ${cycle.join(' -> ')}`,
          });
        }
      } else if (state === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    color.set(id, 2);
  }

  for (const id of color.keys()) {
    if (color.get(id) === 0) dfs(id);
  }

  if (reported.size > 0) return { waves: [], hasCycle: true };

  const inDegree = new Map();
  const dependents = new Map();
  const orderedIds = [...color.keys()];
  for (const id of orderedIds) {
    inDegree.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of orderedIds) {
    const slice = sliceById.get(id);
    const uniqueDeps = [
      ...new Set((Array.isArray(slice?.depends_on) ? slice.depends_on : []).filter((d) => sliceById.has(d) && d !== id)),
    ];
    inDegree.set(id, uniqueDeps.length);
    for (const dep of uniqueDeps) {
      dependents.get(dep).push(id);
    }
  }

  const waves = [];
  let frontier = orderedIds.filter((id) => inDegree.get(id) === 0);
  let visited = 0;

  while (frontier.length > 0) {
    waves.push([...frontier]);
    visited += frontier.length;
    const next = [];
    for (const id of frontier) {
      for (const child of dependents.get(id)) {
        const rem = inDegree.get(child) - 1;
        inDegree.set(child, rem);
        if (rem === 0) next.push(child);
      }
    }
    frontier = next;
  }

  if (visited !== orderedIds.length) {
    return { waves: [], hasCycle: true };
  }
  return { waves, hasCycle: false };
}

export function buildAncestorSets(orderedIds, sliceById) {
  const ancestors = new Map();
  for (const id of orderedIds) {
    const seen = new Set();
    const queue = [...(Array.isArray(sliceById.get(id)?.depends_on) ? sliceById.get(id).depends_on : [])];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (!sliceById.has(cur) || cur === id || seen.has(cur)) continue;
      seen.add(cur);
      const parents = Array.isArray(sliceById.get(cur)?.depends_on) ? sliceById.get(cur).depends_on : [];
      for (const p of parents) {
        if (!seen.has(p)) queue.push(p);
      }
    }
    ancestors.set(id, seen);
  }
  return ancestors;
}
