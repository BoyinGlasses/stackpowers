import fs from 'node:fs';
import path from 'node:path';
import { killProcessTree, recordDispatchEvent } from '../dispatch.mjs';
import { isProcessAlive, readNdjsonSafe, sanitizeSecrets, updateJsonAtomicSync, writeFileAtomicSync } from '../store-lock.mjs';
import { appendDecisionLog, transitionTask } from '../task-graph.mjs';
import { isNonEmptyString, validateTaskIdSlug } from './helpers.mjs';
import { resolveGraphAndLedgerPaths, claimBlocked, readLiveDocSafe, liveDocMatchesDispatch } from './state.mjs';
import { releaseRuntimeSlot } from './runtime-slots.mjs';

export function cancelSwarmTask({
  repoDir,
  graphPath = null,
  taskId,
  dispatchId = null,
  reason = 'Canceled by orchestrator',
  dryRun = false,
} = {}) {
  const idCheck = validateTaskIdSlug(taskId);
  if (!idCheck.ok) return { ok: false, exitCode: 2, error: idCheck.error };

  const { absRepo, absGraph, ledgerPath, liveDir } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }
  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const node = graph.nodes?.find((n) => n && n.id === taskId);
  if (!node) return { ok: false, exitCode: 2, error: `Task node "${taskId}" not found` };

  const livePath = path.join(liveDir, `${taskId}.json`);
  const liveDoc = readLiveDocSafe(liveDir, taskId);
  const initialActiveClaimId =
    node.state === 'VERIFYING'
      ? (node.reviewer_dispatch_id || null)
      : (node.worker_dispatch_id || null);

  if (isNonEmptyString(dispatchId) && initialActiveClaimId !== dispatchId.trim()) {
    return claimBlocked(taskId, `Active claim "${initialActiveClaimId || 'none'}" does not match expected dispatchId "${dispatchId.trim()}"`);
  }

  const resolveKillablePid = (targetClaimId, doc) => {
    if (
      !doc ||
      doc.status !== 'running' ||
      doc.finished_at ||
      !Number.isInteger(doc.pid) ||
      doc.pid <= 1 ||
      doc.pid === process.pid ||
      !isProcessAlive(doc.pid)
    ) {
      return null;
    }
    if (isNonEmptyString(targetClaimId) && !liveDocMatchesDispatch(doc, targetClaimId)) {
      return null;
    }
    const { records: ledgerRecs } = readNdjsonSafe(ledgerPath);
    const hasOpenDispatch =
      isNonEmptyString(doc.dispatch_id) &&
      ledgerRecs.some((r) => r && r.kind === 'DISPATCH_STARTED' && r.task_id === taskId && r.dispatch_id === doc.dispatch_id) &&
      !ledgerRecs.some((r) => r && r.kind === 'DISPATCH_RESULT' && r.task_id === taskId && r.dispatch_id === doc.dispatch_id);
    return hasOpenDispatch ? doc.pid : null;
  };

  const isInitialActiveState = ['RUNNING', 'VERIFYING'].includes(node.state);
  const previewDispatchId = initialActiveClaimId || (isInitialActiveState && isNonEmptyString(liveDoc?.dispatch_id) ? liveDoc.dispatch_id : null);
  const previewPid = isInitialActiveState ? resolveKillablePid(previewDispatchId, liveDoc) : null;
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      task_id: taskId,
      previous_state: node.state,
      target_state: ['RUNNING', 'VERIFYING', 'READY'].includes(node.state) ? 'NEEDS_FIX' : node.state,
      canceled_dispatch_id: previewDispatchId,
      would_kill_pid: previewPid,
      reason,
    };
  }

  // 1. Revoke claim ownership atomically in the task graph FIRST so in-flight workers cannot commit stale results.
  let previousState = node.state;
  let nextState = node.state;
  let canceledDispatchId = initialActiveClaimId;
  let transitionActor = node.owner || 'orchestrator';
  let didTransition = false;
  try {
    updateJsonAtomicSync(absGraph, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (latest.graph_id !== graph.graph_id || !current) {
        throw new Error(`Task node "${taskId}" not found during cancel`);
      }
      previousState = current.state;
      const currentClaimId =
        current.state === 'VERIFYING'
          ? (current.reviewer_dispatch_id || null)
          : (current.worker_dispatch_id || null);
      if (isNonEmptyString(dispatchId) && currentClaimId !== dispatchId.trim()) {
        throw new Error(`Active claim "${currentClaimId || 'none'}" does not match expected dispatchId "${dispatchId.trim()}"`);
      }
      canceledDispatchId = currentClaimId;
      transitionActor = current.owner || 'orchestrator';
      if (['RUNNING', 'VERIFYING', 'READY'].includes(current.state)) {
        const trans = transitionTask({
          graph: latest,
          dryRun: true,
          id: taskId,
          to: 'NEEDS_FIX',
          owner: current.owner,
          branch: current.branch,
          worktree: current.worktree,
          repoDir: absRepo,
          reason: `Canceled: ${reason}`,
        });
        if (!trans.ok) throw new Error(trans.error);
        delete trans.node.worker_dispatch_id;
        delete trans.node.worker_claim;
        delete trans.node.reviewer_dispatch_id;
        delete trans.node.reviewer_claim;
        nextState = 'NEEDS_FIX';
        didTransition = true;
        return trans.graph;
      }
      return latest;
    });
  } catch (err) {
    if (isNonEmptyString(dispatchId)) return claimBlocked(taskId, err.message);
    return { ok: false, exitCode: 1, task_id: taskId, error: err.message };
  }

  if (didTransition) {
    appendDecisionLog({
      repoDir: absRepo,
      graphPath: absGraph,
      graphId: graph.graph_id,
      taskId,
      actor: transitionActor,
      action: `TRANSITION_${previousState}_TO_${nextState}`,
      detail: `Canceled: ${reason}`,
    });
  }

  const latestLive = readLiveDocSafe(liveDir, taskId);
  const wasActiveState = ['RUNNING', 'VERIFYING'].includes(previousState);
  const matchesLiveForCancel = Boolean(
    latestLive &&
      (canceledDispatchId
        ? liveDocMatchesDispatch(latestLive, canceledDispatchId)
        : wasActiveState && isNonEmptyString(liveDoc?.dispatch_id) && latestLive.dispatch_id === liveDoc.dispatch_id),
  );
  const effectiveDispatchId = canceledDispatchId || (matchesLiveForCancel ? latestLive.dispatch_id : null);
  const pidKilled = matchesLiveForCancel
    ? resolveKillablePid(canceledDispatchId || liveDoc?.dispatch_id || null, latestLive)
    : null;

  // 2. Mark matching live file canceled and write WORKER_CANCELED before signaling the child process.
  if (matchesLiveForCancel) {
    try {
      const nowIso = new Date().toISOString();
      writeFileAtomicSync(
        livePath,
        `${JSON.stringify(
          {
            ...latestLive,
            pid: null,
            status: 'canceled',
            last_event: 'canceled',
            updated_at: nowIso,
            finished_at: nowIso,
          },
          null,
          2,
        )}\n`,
      );
    } catch {
      // non-fatal
    }
  }

  recordDispatchEvent(ledgerPath, {
    kind: 'WORKER_CANCELED',
    graph_id: graph.graph_id,
    task_id: taskId,
    role: 'orchestrator',
    tier: 'T3',
    actor: 'orchestrator',
    status: 'failed',
    summary: `Canceled task ${taskId}: ${reason}`,
    refs: {
      dispatch_id: effectiveDispatchId,
      killed_pid: pidKilled,
      previous_state: previousState,
      next_state: nextState,
    },
  });

  if (pidKilled) {
    killProcessTree(pidKilled);
  }
  releaseRuntimeSlot({ repoDir: absRepo, taskId });

  return {
    ok: true,
    exitCode: 0,
    task_id: taskId,
    canceled_dispatch_id: effectiveDispatchId,
    killed_pid: pidKilled,
    previous_state: previousState,
    state: nextState,
    reason,
  };
}

export function steerSwarmTask({
  repoDir,
  graphPath = null,
  taskId,
  note,
  cancelActive = true,
  dryRun = false,
} = {}) {
  const idCheck = validateTaskIdSlug(taskId);
  if (!idCheck.ok) return { ok: false, exitCode: 2, error: idCheck.error };
  if (!isNonEmptyString(note)) {
    return { ok: false, exitCode: 2, error: 'steerSwarmTask requires a non-empty --note "<instruction>"' };
  }

  const { absRepo, absGraph, ledgerPath } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }
  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const node = graph.nodes?.find((n) => n && n.id === taskId);
  if (!node) return { ok: false, exitCode: 2, error: `Task node "${taskId}" not found` };

  const cleanNote = sanitizeSecrets(note.trim()).slice(0, 600);
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      task_id: taskId,
      state: node.state,
      cancel_active: Boolean(cancelActive),
      note: cleanNote,
    };
  }

  let cancelRes = null;
  if (cancelActive && ['RUNNING', 'VERIFYING'].includes(node.state)) {
    cancelRes = cancelSwarmTask({ repoDir: absRepo, graphPath: absGraph, taskId, reason: `Steered: ${cleanNote}` });
    if (!cancelRes.ok) return cancelRes;
  }

  const ev = recordDispatchEvent(ledgerPath, {
    kind: 'NOTE',
    graph_id: graph.graph_id,
    task_id: taskId,
    role: 'orchestrator',
    tier: 'T3',
    actor: 'orchestrator',
    summary: cleanNote,
    refs: { steer: true },
  });

  return {
    ok: true,
    exitCode: 0,
    task_id: taskId,
    state: cancelRes ? cancelRes.state : node.state,
    canceled: Boolean(cancelRes),
    killed_pid: cancelRes?.killed_pid || null,
    note: cleanNote,
    ledger_seq: ev?.seq || null,
  };
}
