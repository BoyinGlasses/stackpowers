import { updateJsonAtomicSync } from '../store-lock.mjs';
import {
  ACTIVE_BRANCH_STATES, SATISFIED_DEP_STATES, ALLOWED_TRANSITIONS, isNonEmptyString,
  matchesReadyCandidate, cloneGraph, appendDecisionLog, normalizeWorktreeKey,
  GraphMutationAbortError,
} from './helpers.mjs';
import { validateTaskGraph } from './schema-ops.mjs';
import { prepareTransition } from './transition-checks.mjs';

export function transitionTask(opts = {}) {
  const prep = prepareTransition(opts);
  if (!prep.ok) return prep;
  const {
    id, from, to, node, resolvedGraphPath, wtValidationBase, nextOwner, nextBranch,
    nextWorktree, effectiveTrunk, trunkRef, branchSha, evidenceRef, resolvedReceipt,
    canClearInvalidationOnNonAccept, isAcceptOrShip, reason, repoDir, dryRun, now,
  } = prep;
  let workingGraph = prep.workingGraph;

  // All checks passed -> apply mutation and persist
  const ts = now || new Date().toISOString();
  const applyNodeTransition = (targetNode, currentFrom) => {
    const targetHasInvalidation = Array.isArray(targetNode.invalidated_by) && targetNode.invalidated_by.length > 0;
    if (isNonEmptyString(targetNode.owner) && targetNode.owner.trim() !== nextOwner) {
      const prevOwners = Array.isArray(targetNode.owner_history)
        ? targetNode.owner_history.filter(isNonEmptyString).map((o) => o.trim())
        : [];
      const oldOwner = targetNode.owner.trim();
      if (!prevOwners.includes(oldOwner)) {
        prevOwners.push(oldOwner);
      }
      targetNode.owner_history = prevOwners;
    }
    targetNode.state = to;
    targetNode.owner = nextOwner ?? null;
    targetNode.branch = nextBranch;
    targetNode.worktree = nextWorktree ?? null;
    if (to === 'MERGE_READY') {
      targetNode.ready_into = effectiveTrunk;
      targetNode.ready_sha = branchSha;
    } else if (to === 'MERGED') {
      targetNode.merged_into = effectiveTrunk;
      targetNode.merged_sha = branchSha;
    } else if (currentFrom === 'MERGE_READY') {
      delete targetNode.ready_into;
      delete targetNode.ready_sha;
    }
    if (isNonEmptyString(evidenceRef)) {
      targetNode.evidence_ref = evidenceRef.trim();
    }
    if (
      targetHasInvalidation &&
      ((currentFrom === 'VERIFYING' && to === 'ACCEPTED' && resolvedReceipt && resolvedReceipt.verdict === 'PASS') ||
        canClearInvalidationOnNonAccept)
    ) {
      targetNode.invalidated_by = [];
      delete targetNode.invalidation_reason;
    }
    if (to === 'RUNNING') {
      targetNode.last_heartbeat_at = ts;
    }
    if (isNonEmptyString(reason)) {
      targetNode.last_transition_reason = reason.trim();
    }
    targetNode.updated_at = ts;
  };

  if (resolvedGraphPath && !dryRun) {
    let persistedNode = null;
    try {
      workingGraph = updateJsonAtomicSync(resolvedGraphPath, (latest) => {
        if (!latest || !Array.isArray(latest.nodes)) {
          throw new GraphMutationAbortError({ ok: false, exitCode: 2, error: 'Missing or invalid task graph' });
        }
        const latestNode = latest.nodes.find((n) => n && n.id === id);
        if (!latestNode) {
          throw new GraphMutationAbortError({ ok: false, exitCode: 2, id, error: `Task node "${id}" not found in graph` });
        }
        const abortReject = (exitCode, errorMsg, extra = {}) => {
          throw new GraphMutationAbortError({
            ok: false,
            exitCode,
            id: latestNode.id,
            state: latestNode.state,
            previous_state: latestNode.state,
            attempted_to: to,
            error: errorMsg,
            ...extra,
          });
        };

        // Re-validate Andon hold inside the atomic lock
        if (latest.hold && latest.hold.active === true && to !== 'BLOCKED' && to !== 'NEEDS_DECISION') {
          abortReject(
            2,
            `ANDON_HOLD_ACTIVE: Task graph "${latest.graph_id || 'unknown'}" is frozen under Andon hold ("${latest.hold.reason || 'emergency freeze'}"); release via "sp graph hold --release" before transitioning "${id}" to ${to}.`,
            { hold: latest.hold },
          );
        }

        // Re-validate structural graph health inside the atomic lock
        const latestVal = validateTaskGraph(latest, { baseDir: wtValidationBase });
        if (!latestVal.valid) {
          abortReject(1, latestVal.errors.map((e) => e.message).join('; '), {
            violations: latestVal.errors,
          });
        }

        // Protect MERGED nodes and guard against concurrent state changes (TOCTOU)
        if (latestNode.state === 'MERGED') {
          abortReject(1, `Invalid state transition for "${id}": MERGED -> ${to} is not permitted.`);
        }
        if (latestNode.state !== from) {
          abortReject(
            1,
            `Concurrent state change for "${id}": expected ${from}, found ${latestNode.state} while transitioning to ${to}.`,
            { code: 'CONCURRENT_STATE_CHANGE', expected_state: from, actual_state: latestNode.state },
          );
        }
        const latestAllowed = ALLOWED_TRANSITIONS[latestNode.state];
        if (!latestAllowed || !latestAllowed.has(to)) {
          abortReject(1, `Invalid state transition for "${id}": ${latestNode.state} -> ${to} is not permitted.`);
        }

        const latestNodeById = new Map(latest.nodes.filter((n) => n && isNonEmptyString(n.id)).map((n) => [n.id, n]));

        // Re-validate invalidation state inside the atomic lock
        const latestHasInvalidation = Array.isArray(latestNode.invalidated_by) && latestNode.invalidated_by.length > 0;
        if (latestHasInvalidation && isAcceptOrShip) {
          const canClearNow = latestNode.state === 'VERIFYING' && to === 'ACCEPTED' && Boolean(resolvedReceipt) && resolvedReceipt.verdict === 'PASS';
          if (!canClearNow) {
            abortReject(
              1,
              `Blocked: task "${id}" is invalidated by [${latestNode.invalidated_by.join(', ')}] and must be re-verified before transitioning to ${to}.`,
              { invalidated_by: latestNode.invalidated_by },
            );
          }
        }
        if (latestHasInvalidation && canClearInvalidationOnNonAccept) {
          const unsatisfiedInv = latestNode.invalidated_by.filter((invId) => {
            const invNode = latestNodeById.get(invId);
            return Boolean(invNode && !SATISFIED_DEP_STATES.has(invNode.state));
          });
          if (unsatisfiedInv.length > 0) {
            abortReject(
              1,
              `Cannot clear invalidation on "${id}": invalidating upstream(s) [${unsatisfiedInv.join(', ')}] are not yet accepted/merged.`,
              { invalidated_by: latestNode.invalidated_by, unsatisfied_invalidators: unsatisfiedInv },
            );
          }
        }

        // Re-validate dependencies inside the atomic lock
        if (['READY', 'RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY', 'MERGED'].includes(to)) {
          const unmetLatest = (latestNode.depends_on || []).filter((depId) => {
            const dep = latestNodeById.get(depId);
            return !dep || !SATISFIED_DEP_STATES.has(dep.state);
          });
          if (unmetLatest.length > 0) {
            abortReject(
              1,
              `Cannot transition "${id}" to ${to}: blocked by unmet dependencies [${unmetLatest.join(', ')}] (must be ACCEPTED, MERGE_READY, or MERGED).`,
              { unmet_dependencies: unmetLatest },
            );
          }
        }

        // Re-validate E09 branch/worktree active-writer ownership locks inside the atomic lock
        if (ACTIVE_BRANCH_STATES.has(to)) {
          const nextWorktreeKey = normalizeWorktreeKey(nextWorktree, wtValidationBase);
          const conflictingLatest = latest.nodes.filter((other) => {
            if (!other || other.id === id || !ACTIVE_BRANCH_STATES.has(other.state)) return false;
            const otherBranch = isNonEmptyString(other.branch) ? other.branch.trim() : null;
            const otherWorktreeKey = normalizeWorktreeKey(other.worktree, wtValidationBase);
            return (
              (isNonEmptyString(nextBranch) && otherBranch === nextBranch) ||
              (nextWorktreeKey !== null && otherWorktreeKey === nextWorktreeKey)
            );
          });
          if (conflictingLatest.length > 0) {
            abortReject(
              1,
              `Ownership lock conflict (E09): branch/worktree for "${id}" conflicts with active task(s) [${conflictingLatest.map((c) => c.id).join(', ')}].`,
              { ownership_conflicts: conflictingLatest.map((c) => ({ id: c.id, branch: c.branch, worktree: c.worktree })) },
            );
          }
        }

        // Re-validate readiness pins before MERGED inside the atomic lock
        if (to === 'MERGED' && (nextBranch !== latestNode.branch.trim() || !matchesReadyCandidate(latestNode, branchSha, trunkRef))) {
          abortReject(1, `E32: Task "${id}" head or target changed after MERGE_READY; recheck readiness.`);
        }

        applyNodeTransition(latestNode, latestNode.state);
        latest.updated_at = ts;
        persistedNode = cloneGraph(latestNode);
        return latest;
      });
    } catch (err) {
      if (err instanceof GraphMutationAbortError) {
        return err.result;
      }
      throw err;
    }

    appendDecisionLog({
      repoDir,
      graphPath: resolvedGraphPath,
      graphId: workingGraph.graph_id,
      taskId: id,
      action: `TRANSITION_${from}_TO_${to}`,
      actor: nextOwner || 'orchestrator',
      detail: reason || `branch=${nextBranch || '-'}`,
    });

    return {
      ok: true,
      exitCode: 0,
      id: persistedNode.id,
      previous_state: from,
      state: persistedNode.state,
      node: persistedNode,
      graph_file: resolvedGraphPath,
      graph: workingGraph,
    };
  }

  applyNodeTransition(node, from);
  workingGraph.updated_at = ts;

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true, would_write: resolvedGraphPath } : {}),
    id: node.id,
    previous_state: from,
    state: node.state,
    node,
    graph_file: resolvedGraphPath,
    graph: workingGraph,
  };
}
