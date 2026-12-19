import fs from 'node:fs';
import { recordDispatchEvent } from '../dispatch.mjs';
import { resolveGitHead } from '../evidence.mjs';
import { isMergedViaNonFirstParent, postMergeAudit } from '../integration.mjs';
import { updateJsonAtomicSync, withFileLockSync } from '../store-lock.mjs';
import { reconcileGraph, transitionTask } from '../task-graph.mjs';
import { isNonEmptyString, runGit } from './helpers.mjs';
import { removeWorktreeUnlocked } from './recovery.mjs';

export function executeMergePlan({
  absRepo, absGraph, ledgerPath, gitLockPath, graph, targetRef, branchCheck,
  plan, merge_order, reconcile_order, leftoverMergedWorktrees, historical,
  byId, candidates, pending, effectiveCleanupWorktrees, ciPath, effectiveCiData,
  onRetentionTempWritten, onAfterGitMerge, retainWorkerEvidence, hasRecordedMergedEvent,
}) {
  return withFileLockSync(gitLockPath, () => {
    if (merge_order.length) {
      const statusRes = runGit(absRepo, ['status', '--porcelain', '--untracked-files=normal']);
      if (!statusRes.ok) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'DIRTY_WORKTREE',
          error: `Unable to inspect working tree cleanliness before merge: ${statusRes.stderr}`,
        };
      }
      const dirtyLines = statusRes.stdout
        ? statusRes.stdout
            .split(/\r?\n/)
            .filter((line) => line.trim() && !/^\?\?\s+"?\.stackpowers(?:\/|$)/.test(line))
        : [];
      if (dirtyLines.length > 0) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'DIRTY_WORKTREE',
          dirty_files: dirtyLines,
          error: `Refusing to merge into "${branchCheck.value}": repository working tree has uncommitted changes (${dirtyLines.length} item(s))`,
        };
      }
      const checkoutRes = runGit(absRepo, ['checkout', branchCheck.value]);
      if (!checkoutRes.ok || runGit(absRepo, ['symbolic-ref', '-q', 'HEAD']).stdout !== targetRef) {
        return { ok: false, exitCode: 1, error: `Failed to checkout target branch "${branchCheck.value}": ${checkoutRes.stderr}` };
      }
    }

    const merged = [];
    const reconciled = [];
    const cleanedWorktrees = [];

  for (const item of plan) {
    const node = byId.get(item.id);
    const { contract, head, action } = candidates.get(item.id);
    const wtPath = node.worktree;
    const nodeBranchSha = runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${node.branch}`]).stdout;
    let receiptObj;
    try {
      if (nodeBranchSha !== head) throw new Error('Slice head changed after preflight');
      receiptObj = retainWorkerEvidence(absRepo, node, nodeBranchSha, { onTempWritten: onRetentionTempWritten });
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        status: 'BLOCKED',
        code: err?.code === 'EVIDENCE_CREDENTIAL_REJECTED' ? 'EVIDENCE_CREDENTIAL_REJECTED' : 'EVIDENCE_RETENTION_FAILED',
        blocked_task: node.id,
        merged,
        reconciled,
        worktrees_preserved: true,
        error: err.message,
      };
    }

    if (action === 'reconcile') {
      const liveTargetSha = runGit(absRepo, ['show-ref', '--verify', '--hash', targetRef]).stdout;
      if (!isMergedViaNonFirstParent(absRepo, nodeBranchSha, liveTargetSha)) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGE_RECOVERY_UNCERTAIN',
          blocked_task: node.id,
          merged,
          reconciled,
          worktree_preserved: Boolean(wtPath),
          error: `Cannot verify merge-commit inclusion of "${node.branch}" (${nodeBranchSha.slice(0, 8)}) in "${branchCheck.value}"; preserving worktree.`,
        };
      }
    } else {
      const mergeRes = runGit(absRepo, ['merge', '--no-ff', '--no-edit', nodeBranchSha]);
      if (!mergeRes.ok) {
        runGit(absRepo, ['merge', '--abort']);
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGE_CONFLICT',
          blocked_task: node.id,
          merged,
          reconciled,
          error: `Merge conflict merging "${node.branch}" into "${branchCheck.value}"; aborted cleanly`,
        };
      }
      if (typeof onAfterGitMerge === 'function') {
        onAfterGitMerge({ taskId: node.id, branch: node.branch, mergedSha: nodeBranchSha, targetBranch: branchCheck.value });
      }
    }

    // Run integration.mjs:postMergeAudit to verify trunk ancestry
    const auditRes = postMergeAudit({
      repoDir: absRepo,
      trunk: branchCheck.value,
      mergeSha: nodeBranchSha,
      receipt: receiptObj,
      contract,
      owner: node.owner,
      ownerHistory: node.owner_history,
    });
    if (!auditRes.ok || auditRes.target_sha !== nodeBranchSha) {
      return {
        ok: false,
        exitCode: 1,
        status: 'FAIL',
        code: 'POST_MERGE_AUDIT_FAILED',
        blocked_task: node.id,
        merged,
        reconciled,
        audit: auditRes,
      };
    }

    // Transition ACCEPTED -> MERGE_READY -> MERGED cleanly per ALLOWED_TRANSITIONS, then revalidate retained proof before cleanup
    if (node.state === 'ACCEPTED') {
      const promoteRes = transitionTask({
        graphPath: absGraph,
        id: node.id,
        to: 'MERGE_READY',
        owner: node.owner,
        branch: node.branch,
        worktree: wtPath,
        contract,
        receipt: receiptObj,
        ciPath,
        ciData: effectiveCiData,
        trunk: branchCheck.value,
        repoDir: absRepo,
        reason: action === 'reconcile'
          ? `Reconciled already-landed merge into ${branchCheck.value}`
          : `Promoted for topological merge into ${branchCheck.value}`,
      });
      if (!promoteRes.ok) {
        return {
          ok: false,
          exitCode: 1,
          status: 'FAIL',
          code: 'TRANSITION_MERGE_READY_FAILED',
          blocked_task: node.id,
          merged,
          reconciled,
          error: promoteRes.error,
        };
      }
    }
    const mergedTrans = transitionTask({
      graphPath: absGraph,
      id: node.id,
      to: 'MERGED',
      owner: node.owner,
      branch: node.branch,
      worktree: wtPath,
      contract,
      receipt: receiptObj,
      ciPath,
      ciData: effectiveCiData,
      trunk: branchCheck.value,
      repoDir: absRepo,
      reason: action === 'reconcile'
        ? `Reconciled already-merged ${node.branch} into ${branchCheck.value} without duplicate merge`
        : `Merged ${node.branch} into ${branchCheck.value}`,
    });
    if (!mergedTrans.ok) {
      return {
        ok: false,
        exitCode: 1,
        status: 'FAIL',
        code: 'TRANSITION_MERGED_FAILED',
        blocked_task: node.id,
        merged,
        reconciled,
        error: mergedTrans.error,
      };
    }

    if (effectiveCleanupWorktrees && wtPath) {
      // Revalidate retained repo-local proof before removing the source worktree.
      const preCleanupGraph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
      const preCleanupNode = preCleanupGraph.nodes?.find((n) => n && n.id === node.id);
      const preCleanupRec = preCleanupNode
        ? reconcileGraph({ ...preCleanupGraph, integration_branch: targetRef }, { repoDir: absRepo, nodeIds: [node.id] })
        : { reconciled: false, drifts: [{ id: node.id, code: 'NODE_MISSING', message: 'Node missing before cleanup' }] };
      if (!preCleanupRec.reconciled) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGE_RECOVERY_UNCERTAIN',
          blocked_task: node.id,
          merged,
          reconciled,
          worktree_preserved: true,
          drifts: preCleanupRec.drifts,
          error: `Retained proof verification failed before cleanup for "${node.id}"; worktree preserved.`,
        };
      }
      const removed = removeWorktreeUnlocked(absRepo, wtPath);
      if (!removed.ok) {
        return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'WORKTREE_CLEANUP_FAILED',
          blocked_task: node.id, merged, reconciled, error: removed.error };
      }
      updateJsonAtomicSync(absGraph, (latest) => {
        const target = latest.nodes?.find((n) => n && n.id === node.id);
        if (target?.state === 'MERGED' && target.worktree === wtPath && target.evidence_ref === node.evidence_ref) {
          target.worktree = null;
          target.updated_at = new Date().toISOString();
        }
        return latest;
      });
      cleanedWorktrees.push(node.id);
    }

    if (!hasRecordedMergedEvent(ledgerPath, graph.graph_id, node.id, nodeBranchSha)) {
      recordDispatchEvent(ledgerPath, {
        kind: 'MERGED',
        graph_id: graph.graph_id,
        task_id: node.id,
        role: 'integration',
        tier: 'T0',
        actor: 'swarm-merge',
        status: 'ok',
        summary: action === 'reconcile'
          ? `Reconciled already-merged ${node.branch} into ${branchCheck.value} without duplicate merge`
          : `Merged ${node.branch} into ${branchCheck.value} (head=${resolveGitHead(absRepo)})`,
        refs: {
          branch: node.branch,
          target_branch: branchCheck.value,
          merged_sha: nodeBranchSha,
          ...(action === 'reconcile' ? { reconciled_after_crash: true, duplicate_merge_avoided: true } : {}),
        },
      });
    }

    if (action === 'reconcile') {
      reconciled.push({ id: node.id, branch: node.branch, merged_sha: nodeBranchSha, reconciled_after_crash: true });
    } else {
      merged.push({ id: node.id, branch: node.branch, merged_sha: nodeBranchSha });
    }
  }

  // Crash window 3: clean up leftover worktrees on already-MERGED nodes ONLY when retained proof reconciles cleanly.
  if (effectiveCleanupWorktrees && leftoverMergedWorktrees.length > 0) {
    const snapGraph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
    for (const histNode of leftoverMergedWorktrees) {
      const latestHist = snapGraph.nodes?.find((n) => n && n.id === histNode.id);
      if (!latestHist || latestHist.state !== 'MERGED' || !isNonEmptyString(latestHist.worktree)) continue;
      const histRec = reconcileGraph(
        { ...snapGraph, integration_branch: targetRef },
        { repoDir: absRepo, nodeIds: [latestHist.id] },
      );
      if (!histRec.reconciled) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGE_RECOVERY_UNCERTAIN',
          blocked_task: latestHist.id,
          merged,
          reconciled,
          worktree_preserved: true,
          drifts: histRec.drifts,
          error: `Historical MERGED node "${latestHist.id}" failed reconciliation; preserving worktree.`,
        };
      }
      const removed = removeWorktreeUnlocked(absRepo, latestHist.worktree);
      if (!removed.ok) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'WORKTREE_CLEANUP_FAILED',
          blocked_task: latestHist.id,
          merged,
          reconciled,
          error: removed.error,
        };
      }
      updateJsonAtomicSync(absGraph, (latest) => {
        const target = latest.nodes?.find((n) => n && n.id === latestHist.id);
        if (target?.state === 'MERGED' && target.worktree === latestHist.worktree && target.evidence_ref === latestHist.evidence_ref) {
          target.worktree = null;
          target.updated_at = new Date().toISOString();
        }
        return latest;
      });
      cleanedWorktrees.push(latestHist.id);
    }
  }

  // A successful batch need not have landed the entire persisted stack.
  const latest = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const postDecisions = (latest.nodes || []).filter((n) => n && (n.state === 'MERGED' || n.state === 'MERGE_READY'));
  if (postDecisions.length > 0) {
    const postRec = reconcileGraph(
      { ...latest, integration_branch: targetRef },
      { repoDir: absRepo, nodeIds: postDecisions.map((n) => n.id) },
    );
    if (!postRec.reconciled) {
      return {
        ok: false,
        exitCode: 1,
        status: 'FAIL',
        code: 'POST_MERGE_RECONCILE_FAILED',
        graph_id: graph.graph_id,
        target_branch: branchCheck.value,
        merged_count: merged.length,
        merged,
        reconciled_count: reconciled.length,
        reconciled,
        pending,
        stack_landed: false,
        drifts: postRec.drifts,
        error: 'Post-merge reconciliation failed: retained proof or artifacts could not be verified',
      };
    }
  }
  const stackLanded = historical.length + merged.length + reconciled.length === byId.size &&
    latest.graph_id === graph.graph_id && latest.nodes.length === byId.size &&
    latest.nodes.every((n) => byId.has(n.id) && n.state === 'MERGED');
  return {
    ok: true,
    exitCode: 0,
    graph_id: graph.graph_id,
    target_branch: branchCheck.value,
    cleanup_worktrees: effectiveCleanupWorktrees,
    merged_count: merged.length,
    merged,
    reconciled_count: reconciled.length,
    reconciled,
    ...(cleanedWorktrees.length > 0 ? { cleaned_worktrees: cleanedWorktrees } : {}),
    pending,
    stack_landed: stackLanded,
    head: runGit(absRepo, ['show-ref', '--verify', '--hash', targetRef]).stdout,
  };
  });
}
