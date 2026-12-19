import { updateJsonAtomicSync } from '../store-lock.mjs';
import { appendDecisionLog, transitionTask } from '../task-graph.mjs';
import { isNonEmptyString } from './helpers.mjs';
import { claimBlocked, hasValidOwnerHistory, ownsClaim } from './state.mjs';

export function moveWorker(claim, to, reason, evidenceRef = null, { productAttempts = undefined } = {}) {
  const { graphPath, graphId, repoDir, node, actor, id } = claim;
  const starting = to === 'RUNNING';
  let transition;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes.find((n) => n.id === node.id);
      if (latest.graph_id !== graphId || !current || (starting
        ? current.state === 'RUNNING' || JSON.stringify(current) !== JSON.stringify(node)
        : !ownsClaim(current, claim))) {
        throw new Error('Worker claim is busy or stale');
      }
      if (starting && !hasValidOwnerHistory(current)) {
        throw new Error('Cannot claim a task with invalid owner history');
      }
      transition = transitionTask({
        graph: latest, dryRun: true, id: node.id, owner: actor, to, reason, evidenceRef,
        baseDir: repoDir, repoDir: starting ? null : repoDir,
      });
      if (!transition.ok) throw new Error(transition.error);
      const target = transition.node;
      if (starting) {
        target.worker_dispatch_id = id;
        target.worker_claim = {
          dispatch_id: id,
          owner_pid: process.pid,
          actor,
          claimed_at: new Date().toISOString(),
        };
        target.evidence_ref = null;
        target.owner_history = [...new Set([...(target.owner_history ?? []), actor])];
      } else {
        delete target.worker_dispatch_id;
        delete target.worker_claim;
        if (Number.isInteger(productAttempts)) {
          const prev = Number.isInteger(target.product_attempts) ? target.product_attempts : 0;
          target.product_attempts = Math.max(prev, productAttempts);
        }
      }
      return transition.graph;
    });
  } catch (err) {
    return claimBlocked(node.id, err.message);
  }
  appendDecisionLog({ repoDir, graphPath, graphId, taskId: node.id, actor,
    action: `TRANSITION_${transition.previous_state}_TO_${to}`, detail: reason });
  return { ok: true };
}

export function ownsReviewerClaim(node, claim) {
  return (
    node?.state === 'VERIFYING' &&
    node.reviewer_dispatch_id === claim.id &&
    node.evidence_ref === claim.evidenceRef
  );
}

export function claimReviewer(claim) {
  const { graphPath, graphId, taskId, actor, id, evidenceRef } = claim;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (
        latest.graph_id !== graphId ||
        !current ||
        current.state !== 'VERIFYING' ||
        current.evidence_ref !== evidenceRef ||
        isNonEmptyString(current.reviewer_dispatch_id) ||
        current.reviewer_claim
      ) {
        throw new Error('Reviewer claim is busy or task state changed');
      }
      const nowIso = new Date().toISOString();
      current.reviewer_dispatch_id = id;
      current.reviewer_claim = {
        dispatch_id: id,
        owner_pid: process.pid,
        actor,
        claimed_at: nowIso,
      };
      current.updated_at = nowIso;
      latest.updated_at = nowIso;
      return latest;
    });
  } catch (err) {
    return claimBlocked(taskId, err.message, { code: 'REVIEWER_CLAIM_BLOCKED' });
  }
  return { ok: true };
}

export function releaseReviewerClaim(claim) {
  const { graphPath, graphId, taskId } = claim;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (latest.graph_id !== graphId || !ownsReviewerClaim(current, claim)) {
        return latest;
      }
      delete current.reviewer_dispatch_id;
      delete current.reviewer_claim;
      current.updated_at = new Date().toISOString();
      latest.updated_at = current.updated_at;
      return latest;
    });
  } catch {
    // ignore release errors if graph already moved on
  }
}

export function finishReviewer(claim, { to, wtPath, contract, receipt, reason }) {
  const { graphPath, graphId, repoDir, taskId, actor } = claim;
  let transition;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (latest.graph_id !== graphId || !ownsReviewerClaim(current, claim)) {
        throw new Error('Reviewer result is stale; claim was canceled or superseded');
      }
      transition = transitionTask({
        graph: latest,
        dryRun: true,
        id: taskId,
        to,
        owner: current.owner,
        branch: current.branch,
        worktree: wtPath,
        evidenceRef: current.evidence_ref,
        contract,
        receipt,
        repoDir,
        reason,
      });
      if (!transition.ok) throw new Error(transition.error);
      delete transition.node.reviewer_dispatch_id;
      delete transition.node.reviewer_claim;
      return transition.graph;
    });
  } catch (err) {
    const stale = /stale|canceled|superseded/i.test(err.message);
    return stale
      ? claimBlocked(taskId, err.message, { code: 'REVIEWER_CLAIM_BLOCKED', stale_result: true })
      : { ok: false, exitCode: 1, task_id: taskId, error: err.message, transition };
  }
  appendDecisionLog({
    repoDir,
    graphPath,
    graphId,
    taskId,
    actor,
    action: `TRANSITION_${transition.previous_state}_TO_${to}`,
    detail: reason,
  });
  return { ok: true, transition };
}
