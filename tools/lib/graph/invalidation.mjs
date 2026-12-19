import fs from 'node:fs';
import path from 'node:path';
import { updateJsonAtomicSync } from '../store-lock.mjs';
import {
  isNonEmptyString, cloneGraph, appendDecisionLog, readJsonSafe, GraphMutationAbortError,
} from './helpers.mjs';
import { computeReadyQueue } from './ready-queue.mjs';

export function applyInvalidationInPlace(targetGraph, id, reason, ts) {
  if (!targetGraph || !Array.isArray(targetGraph.nodes)) {
    return {
      ok: false,
      result: { ok: false, exitCode: 2, error: 'Missing or invalid task graph', invalidated: [] },
    };
  }

  const targetNode = targetGraph.nodes.find((n) => n && n.id === id);
  if (!targetNode) {
    return {
      ok: false,
      result: {
        ok: false,
        exitCode: 1,
        error: `Task node "${id}" not found in graph "${targetGraph.graph_id || 'unknown'}"`,
        target_id: id,
        invalidated: [],
      },
    };
  }

  // Build reverse dependency map: upstream -> direct dependents
  const dependentsByUpstream = new Map();
  const nodeById = new Map();
  for (const n of targetGraph.nodes) {
    if (!n || !isNonEmptyString(n.id)) continue;
    nodeById.set(n.id, n);
    if (!dependentsByUpstream.has(n.id)) dependentsByUpstream.set(n.id, []);
  }
  for (const n of targetGraph.nodes) {
    if (!n || !isNonEmptyString(n.id)) continue;
    for (const dep of n.depends_on || []) {
      if (!dependentsByUpstream.has(dep)) dependentsByUpstream.set(dep, []);
      dependentsByUpstream.get(dep).push(n.id);
    }
  }

  // BFS over transitive downstream dependents
  const queue = [...(dependentsByUpstream.get(id) || [])];
  const visited = new Set([id]);
  const invalidatedIds = [];
  const resetToNeedsFix = [];

  while (queue.length > 0) {
    const curId = queue.shift();
    if (visited.has(curId)) continue;
    visited.add(curId);

    const depNode = nodeById.get(curId);
    if (!depNode) continue;

    if (depNode.state !== 'MERGED') {
      if (!Array.isArray(depNode.invalidated_by)) depNode.invalidated_by = [];
      if (!depNode.invalidated_by.includes(id)) {
        depNode.invalidated_by.push(id);
      }
      if (['VERIFYING', 'ACCEPTED', 'MERGE_READY'].includes(depNode.state)) {
        depNode.state = 'NEEDS_FIX';
        delete depNode.ready_into;
        delete depNode.ready_sha;
        delete depNode.reviewer_claim;
        delete depNode.reviewer_dispatch_id;
        resetToNeedsFix.push(depNode.id);
      }
      if (isNonEmptyString(reason)) {
        depNode.invalidation_reason = reason.trim();
      }
      depNode.updated_at = ts;
      invalidatedIds.push(depNode.id);
    }

    for (const nextId of dependentsByUpstream.get(curId) || []) {
      if (!visited.has(nextId)) queue.push(nextId);
    }
  }

  targetGraph.updated_at = ts;
  return { ok: true, invalidatedIds, resetToNeedsFix };
}

export function invalidateDownstream({ graph = null, graphPath = null, id, reason = null, dryRun = false } = {}) {
  let workingGraph = graph ? cloneGraph(graph) : null;
  const resolvedGraphPath = graphPath ? path.resolve(graphPath) : null;
  const ts = new Date().toISOString();

  if (resolvedGraphPath && !dryRun) {
    if (!fs.existsSync(resolvedGraphPath)) {
      return { ok: false, exitCode: 2, error: `File not found: ${graphPath}`, invalidated: [] };
    }
    let invalidatedIds = [];
    let resetToNeedsFix = [];
    try {
      workingGraph = updateJsonAtomicSync(resolvedGraphPath, (latest) => {
        const applied = applyInvalidationInPlace(latest, id, reason, ts);
        if (!applied.ok) {
          throw new GraphMutationAbortError(applied.result);
        }
        invalidatedIds = applied.invalidatedIds;
        resetToNeedsFix = applied.resetToNeedsFix;
        return latest;
      });
    } catch (err) {
      if (err instanceof GraphMutationAbortError) {
        return err.result;
      }
      return { ok: false, exitCode: 2, error: `Invalid JSON in ${graphPath}: ${err.message}`, invalidated: [] };
    }
    appendDecisionLog({
      graphPath: resolvedGraphPath,
      graphId: workingGraph.graph_id,
      taskId: id,
      action: 'INVALIDATE_DOWNSTREAM',
      detail: `invalidated=[${invalidatedIds.join(',')}] reason=${reason || '-'}`,
    });
    return {
      ok: true,
      exitCode: 0,
      graph_id: workingGraph.graph_id,
      target_id: id,
      reason: isNonEmptyString(reason) ? reason.trim() : null,
      invalidated: invalidatedIds,
      reset_to_needs_fix: resetToNeedsFix,
      graph_file: resolvedGraphPath,
      graph: workingGraph,
    };
  }

  if (!workingGraph && resolvedGraphPath) {
    const loaded = readJsonSafe(resolvedGraphPath);
    if (!loaded.ok) {
      return { ok: false, exitCode: 2, error: loaded.error, invalidated: [] };
    }
    workingGraph = loaded.data;
  }

  const applied = applyInvalidationInPlace(workingGraph, id, reason, ts);
  if (!applied.ok) {
    return applied.result;
  }

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true, would_write: resolvedGraphPath } : {}),
    graph_id: workingGraph.graph_id,
    target_id: id,
    reason: isNonEmptyString(reason) ? reason.trim() : null,
    invalidated: applied.invalidatedIds,
    reset_to_needs_fix: applied.resetToNeedsFix,
    graph_file: resolvedGraphPath,
    graph: workingGraph,
  };
}

export function holdGraph({
  graph = null,
  graphPath = null,
  reason = null,
  release = false,
  actor = 'orchestrator',
  repoDir = null,
  dryRun = false,
} = {}) {
  let workingGraph = graph ? cloneGraph(graph) : null;
  const resolvedGraphPath = graphPath ? path.resolve(graphPath) : null;

  if (!workingGraph && resolvedGraphPath) {
    const loaded = readJsonSafe(resolvedGraphPath);
    if (!loaded.ok) {
      return { ok: false, exitCode: 2, error: loaded.error };
    }
    workingGraph = loaded.data;
  }

  if (!workingGraph || !Array.isArray(workingGraph.nodes)) {
    return { ok: false, exitCode: 2, error: 'Missing or invalid task graph' };
  }

  const ts = new Date().toISOString();
  if (release) {
    workingGraph.hold = {
      active: false,
      released_at: ts,
      released_by: actor || 'orchestrator',
      reason: isNonEmptyString(reason) ? reason.trim() : 'Andon hold released',
    };
  } else {
    workingGraph.hold = {
      active: true,
      held_at: ts,
      actor: actor || 'orchestrator',
      reason: isNonEmptyString(reason) ? reason.trim() : 'Andon cord pulled: emergency DAG freeze',
    };
  }
  workingGraph.updated_at = ts;

  let decisionLogPath = null;
  if (resolvedGraphPath && !dryRun) {
    const nextHold = cloneGraph(workingGraph.hold);
    workingGraph = updateJsonAtomicSync(resolvedGraphPath, (latest) => {
      latest.hold = nextHold;
      latest.updated_at = ts;
      return latest;
    });
    decisionLogPath = appendDecisionLog({
      repoDir,
      graphPath: resolvedGraphPath,
      graphId: workingGraph.graph_id,
      taskId: '*',
      action: release ? 'ANDON_RELEASE' : 'ANDON_HOLD',
      actor: actor || 'orchestrator',
      detail: workingGraph.hold.reason,
    });
  }

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true, would_write: resolvedGraphPath } : {}),
    graph_id: workingGraph.graph_id ?? null,
    held: !release,
    hold: workingGraph.hold,
    ready: release ? computeReadyQueue(workingGraph, { repoDir }).ready : [],
    ...(decisionLogPath ? { decisions_log: decisionLogPath } : {}),
    graph_file: resolvedGraphPath,
    graph: workingGraph,
  };
}
