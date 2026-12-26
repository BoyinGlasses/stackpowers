import path from 'node:path';
import { guardCliWritePath } from './verifier/out-path.mjs';
import { invalidateDownstream as _invalidateDownstream, holdGraph as _holdGraph } from './graph/invalidation.mjs';
import { transitionTask as _transitionTask } from './graph/transitions.mjs';

export { TASK_STATES, REQUIRED_NODE_FIELDS, canonicalTrunkRef, appendDecisionLog, normalizeWorktreeKey } from './graph/helpers.mjs';
export { validateTaskGraph, inspectBaseInputs } from './graph/schema-ops.mjs';
export { computeReadyQueue, getReadyQueue, detectWaitVsStall, checkStalls, getGraphStatus, listTasks } from './graph/ready-queue.mjs';
export { reconcileGraph } from './graph/reconcile.mjs';

export function transitionTask(opts = {}) {
  if (!opts.dryRun && opts.graphPath) {
    const guard = guardCliWritePath(path.resolve(opts.graphPath), {
      repoDir: opts.repoDir || null,
      toolName: 'sp task transition',
    });
    if (!guard.ok) return guard;
  }
  return _transitionTask(opts);
}

export function holdGraph(opts = {}) {
  if (!opts.dryRun && opts.graphPath) {
    const guard = guardCliWritePath(path.resolve(opts.graphPath), {
      repoDir: opts.repoDir || null,
      toolName: 'sp graph hold',
    });
    if (!guard.ok) return guard;
  }
  return _holdGraph(opts);
}

export function invalidateDownstream(opts = {}) {
  if (!opts.dryRun && opts.graphPath) {
    const guard = guardCliWritePath(path.resolve(opts.graphPath), {
      repoDir: opts.repoDir || null,
      toolName: 'sp graph invalidate',
    });
    if (!guard.ok) return { ...guard, invalidated: [] };
  }
  return _invalidateDownstream(opts);
}
