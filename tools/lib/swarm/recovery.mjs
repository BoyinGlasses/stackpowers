import fs from 'node:fs';
import path from 'node:path';
import { resolveGitHead } from '../evidence.mjs';
import { updateJsonAtomicSync, withFileLockSync, writeFileAtomicSync } from '../store-lock.mjs';
import { appendDecisionLog, inspectBaseInputs, transitionTask, validateTaskGraph } from '../task-graph.mjs';
import { recordDispatchEvent } from '../dispatch.mjs';
import { isNonEmptyString, runGit, validateGitBranchRef, validateTaskIdSlug } from './helpers.mjs';
import { cleanupLinkedWorktreeDeps, linkWorktreeDependencies, resolveExternalWorktreePath } from './scope-fence.mjs';
import { claimBlocked, inspectClaimLiveness, liveDocMatchesDispatch, ownsClaim, readLiveDocSafe, resolveGraphAndLedgerPaths } from './state.mjs';
import { reclaimDeadRuntimeSlots } from './runtime-slots.mjs';

export function recoverSwarmTask({
  repoDir,
  graphPath = null,
  taskId,
  role = 'auto',
  reason = 'Recovered stale claim after process death',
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

  const effectiveRole = role === 'auto'
    ? (node.state === 'VERIFYING' && (node.reviewer_dispatch_id || node.reviewer_claim) ? 'reviewer' : 'worker-owner')
    : (role === 'worker' ? 'worker-owner' : role);
  const liveDoc = readLiveDocSafe(liveDir, taskId);
  const liveness = inspectClaimLiveness(node, liveDoc, effectiveRole);

  if (liveness.unknown) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      code: 'STALE_OWNER_UNKNOWN',
      task_id: taskId,
      role: effectiveRole,
      state: node.state,
      error: `Cannot automatically recover "${taskId}": ${liveness.reason}; reconcile or cancel explicitly`,
    };
  }
  if (liveness.active) {
    return {
      ok: false,
      exitCode: 1,
      status: 'BLOCKED',
      code: 'WORKER_STILL_ALIVE',
      task_id: taskId,
      role: effectiveRole,
      state: node.state,
      dispatch_id: liveness.dispatch_id,
      owner_pid: liveness.owner_pid,
      child_pid: liveness.child_pid,
      error: `Active ${effectiveRole} claim "${liveness.dispatch_id}" is still alive`,
    };
  }
  if (!liveness.stale) {
    const { reclaimed } = dryRun ? { reclaimed: [] } : reclaimDeadRuntimeSlots({ repoDir: absRepo, taskId });
    return {
      ok: true,
      exitCode: 0,
      task_id: taskId,
      role: effectiveRole,
      recovered: false,
      state: node.state,
      ...(reclaimed.length > 0 ? { reclaimed_slots: reclaimed } : {}),
    };
  }

  const targetState = effectiveRole === 'reviewer' ? 'VERIFYING' : 'NEEDS_FIX';
  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      dry_run: true,
      task_id: taskId,
      role: effectiveRole,
      recovered: true,
      stale_dispatch_id: liveness.dispatch_id,
      dead_pid: liveness.owner_pid,
      previous_state: node.state,
      target_state: targetState,
    };
  }

  let recoveredFrom = node.state;
  try {
    updateJsonAtomicSync(absGraph, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      const latestLive = readLiveDocSafe(liveDir, taskId);
      const latestCheck = inspectClaimLiveness(current, latestLive, effectiveRole);
      if (latest.graph_id !== graph.graph_id || !latestCheck.stale || latestCheck.dispatch_id !== liveness.dispatch_id) {
        throw new Error('Claim state changed during stale recovery');
      }
      recoveredFrom = current.state;
      if (effectiveRole === 'reviewer') {
        delete current.reviewer_dispatch_id;
        delete current.reviewer_claim;
        current.updated_at = new Date().toISOString();
        latest.updated_at = current.updated_at;
        return latest;
      }
      const trans = transitionTask({
        graph: latest,
        dryRun: true,
        id: taskId,
        owner: current.owner,
        to: 'NEEDS_FIX',
        reason,
        repoDir: absRepo,
      });
      if (!trans.ok) throw new Error(trans.error);
      delete trans.node.worker_dispatch_id;
      delete trans.node.worker_claim;
      return trans.graph;
    });
  } catch (err) {
    return claimBlocked(taskId, err.message);
  }

  const postLive = readLiveDocSafe(liveDir, taskId);
  if (liveDocMatchesDispatch(postLive, liveness.dispatch_id)) {
    try {
      const nowIso = new Date().toISOString();
      writeFileAtomicSync(
        path.join(liveDir, `${taskId}.json`),
        `${JSON.stringify({ ...postLive, pid: null, status: 'crashed', last_event: 'stale_recovered', updated_at: nowIso, finished_at: nowIso }, null, 2)}\n`,
      );
    } catch {
      // non-fatal
    }
  }

  appendDecisionLog({
    repoDir: absRepo,
    graphPath: absGraph,
    graphId: graph.graph_id,
    taskId,
    actor: 'orchestrator',
    action: effectiveRole === 'reviewer' ? 'RECOVER_STALE_REVIEWER' : `TRANSITION_${recoveredFrom}_TO_NEEDS_FIX`,
    detail: `${reason} (dispatch=${liveness.dispatch_id}, dead_pid=${liveness.owner_pid})`,
  });
  recordDispatchEvent(ledgerPath, {
    kind: 'WORKER_CANCELED',
    graph_id: graph.graph_id,
    task_id: taskId,
    role: effectiveRole,
    tier: 'T0',
    actor: 'orchestrator',
    status: 'failed',
    summary: `Recovered stale ${effectiveRole} claim ${liveness.dispatch_id} (dead pid=${liveness.owner_pid}): ${reason}`,
    refs: {
      dispatch_id: liveness.dispatch_id,
      recovered_stale: true,
      dead_pid: liveness.owner_pid,
      role: effectiveRole,
      previous_state: recoveredFrom,
      next_state: targetState,
    },
  });

  const { reclaimed } = reclaimDeadRuntimeSlots({ repoDir: absRepo });

  return {
    ok: true,
    exitCode: 0,
    task_id: taskId,
    role: effectiveRole,
    recovered: true,
    stale_dispatch_id: liveness.dispatch_id,
    dead_pid: liveness.owner_pid,
    previous_state: recoveredFrom,
    state: targetState,
    ...(reclaimed.length > 0 ? { reclaimed_slots: reclaimed } : {}),
  };
}

export function prepareWorktreeLocked({
  repoDir,
  graphPath,
  taskId,
  baseRef = null,
  worktreeRoot = null,
  reset = false,
  dryRun = false,
  autoLinkDeps = true,
  claim = null,
} = {}) {
  const { absRepo, absGraph, gitLockPath } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }

  return withFileLockSync(gitLockPath, () => {
    const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
    if (graph.hold?.active === true) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'ANDON_HOLD', error: `Graph is on Andon hold: ${graph.hold.reason || 'held'}` };
    }
    const validation = validateTaskGraph(graph, { repoDir: absRepo });
    if (!validation.valid) {
      return { ok: false, exitCode: 1, error: `Invalid task graph: ${validation.errors.map((e) => e.message).join('; ')}` };
    }

    const node = graph.nodes.find((n) => n && n.id === taskId);
    if (!node) return { ok: false, exitCode: 2, error: `Task node "${taskId}" not found` };
    if (claim ? !ownsClaim(node, claim) : node.state === 'RUNNING') return claimBlocked(taskId);

    const wtRes = resolveExternalWorktreePath(absRepo, taskId, worktreeRoot);
    if (!wtRes.ok) return { ok: false, exitCode: 2, error: wtRes.error };

    const branchCheck = validateGitBranchRef(absRepo, node.branch);
    if (!branchCheck.ok) return { ok: false, exitCode: 2, error: branchCheck.error };

    const effectiveBaseRef = isNonEmptyString(baseRef)
      ? baseRef.trim()
      : isNonEmptyString(graph.integration_branch)
        ? graph.integration_branch.trim()
        : 'HEAD';
    if (effectiveBaseRef.startsWith('-')) {
      return { ok: false, exitCode: 2, error: `Unsafe baseRef "${effectiveBaseRef}"` };
    }

    const baseShaRes = runGit(absRepo, ['rev-parse', '--verify', '--quiet', `${effectiveBaseRef}^{commit}`]);
    if (!baseShaRes.ok || !baseShaRes.stdout) {
      return { ok: false, exitCode: 2, error: `Cannot resolve base commit "${effectiveBaseRef}"` };
    }
    const resolvedBaseSha = baseShaRes.stdout;

    const wtExists = fs.existsSync(wtRes.worktreePath) && fs.existsSync(path.join(wtRes.worktreePath, '.git'));
    const branchHeadRes = runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${branchCheck.value}`]);
    const branchExists = branchHeadRes.ok && Boolean(branchHeadRes.stdout);
    const inspectedCandidateSha =
      !reset && wtExists
        ? (resolveGitHead(wtRes.worktreePath) || resolvedBaseSha)
        : !reset && branchExists
          ? branchHeadRes.stdout
          : resolvedBaseSha;
    const baseInputs = inspectBaseInputs(graph, node, {
      repoDir: absRepo,
      baseRef: effectiveBaseRef,
      candidateSha: inspectedCandidateSha,
    });
    if (!baseInputs.ok) {
      return {
        ok: false,
        exitCode: 2,
        status: 'BLOCKED',
        code: 'MISSING_INTEGRATED_INPUTS',
        task_id: taskId,
        base_ref: baseInputs.base_ref,
        base_sha: baseInputs.base_sha,
        missing_inputs: baseInputs.missing_required,
        base_inputs: baseInputs,
        error: `Task "${taskId}" requires integrated upstream input(s) [${baseInputs.missing_required.join(', ')}] on base "${baseInputs.base_ref}" (${(inspectedCandidateSha || '').slice(0, 8)})${!reset && (wtExists || branchExists) ? '; reset or rebase onto a verified integrated base' : ''}`,
      };
    }

    let effectiveBaseSha;
    if (reset) {
      effectiveBaseSha = resolvedBaseSha;
    } else if (isNonEmptyString(node.base_sha)) {
      effectiveBaseSha = node.base_sha.trim();
    } else if (wtExists || branchExists) {
      const mergeBaseRes = runGit(absRepo, ['merge-base', resolvedBaseSha, inspectedCandidateSha]);
      effectiveBaseSha = mergeBaseRes.ok && mergeBaseRes.stdout ? mergeBaseRes.stdout : resolvedBaseSha;
    } else {
      effectiveBaseSha = resolvedBaseSha;
    }
    const persistedBaseInputs = {
      base_ref: baseInputs.base_ref,
      base_sha: baseInputs.base_sha || inspectedCandidateSha,
      verified_integrated_base: baseInputs.verified_integrated_base,
      missing_from_base: baseInputs.missing_from_base,
      input_paths: baseInputs.input_paths,
      ...(baseInputs.code_input_shas ? { code_input_shas: baseInputs.code_input_shas } : {}),
      dependencies: baseInputs.dependencies,
    };

    if (dryRun) {
      return {
        ok: true,
        dry_run: true,
        task_id: taskId,
        worktree: wtRes.worktreePath,
        branch: branchCheck.value,
        base_sha: effectiveBaseSha,
        base_inputs: persistedBaseInputs,
      };
    }

    fs.mkdirSync(wtRes.baseDir, { recursive: true });
    runGit(absRepo, ['worktree', 'prune']);

    if (wtExists && reset) {
      cleanupLinkedWorktreeDeps(wtRes.worktreePath);
      runGit(absRepo, ['worktree', 'remove', '--force', '--', wtRes.worktreePath]);
      runGit(absRepo, ['worktree', 'prune']);
    }

    let createdNewWorktree = false;
    if (!wtExists || reset) {
      let addRes;
      if (branchExists && !reset) {
        addRes = runGit(absRepo, ['worktree', 'add', '--', wtRes.worktreePath, branchCheck.value]);
      } else {
        addRes = runGit(absRepo, ['worktree', 'add', '-B', branchCheck.value, '--', wtRes.worktreePath, resolvedBaseSha]);
      }
      if (!addRes.ok) {
        return { ok: false, exitCode: 1, error: `git worktree add failed for "${taskId}": ${addRes.stderr}` };
      }
      createdNewWorktree = true;
    }

    const cleanupOrphanedWorktree = () => {
      if (!createdNewWorktree) return;
      cleanupLinkedWorktreeDeps(wtRes.worktreePath);
      runGit(absRepo, ['worktree', 'remove', '--force', '--', wtRes.worktreePath]);
      runGit(absRepo, ['worktree', 'prune']);
    };

    let linkedDeps = [];
    let registered;
    try {
      linkedDeps = autoLinkDeps ? linkWorktreeDependencies(absRepo, wtRes.worktreePath) : [];
      registered = updateJsonAtomicSync(absGraph, (latest) => {
        const target = latest.nodes?.find((n) => n && n.id === taskId);
        if (claim && !ownsClaim(target, claim)) return latest;
        if (target) {
          target.worktree = wtRes.worktreePath;
          target.base_sha = effectiveBaseSha;
          target.base_inputs = persistedBaseInputs;
          target.updated_at = new Date().toISOString();
        }
        latest.updated_at = new Date().toISOString();
        return latest;
      });
    } catch (err) {
      cleanupOrphanedWorktree();
      throw err;
    }

    const registeredTarget = registered.nodes?.find((n) => n && n.id === taskId);
    if (claim && !ownsClaim(registeredTarget, claim)) {
      if (registeredTarget?.worktree !== wtRes.worktreePath) {
        cleanupOrphanedWorktree();
      }
      return claimBlocked(taskId);
    }

    return {
      ok: true,
      exitCode: 0,
      task_id: taskId,
      worktree: wtRes.worktreePath,
      branch: branchCheck.value,
      base_sha: effectiveBaseSha,
      base_inputs: persistedBaseInputs,
      linked_deps: linkedDeps,
      reused: wtExists && !reset,
    };
  });
}

export function removeWorktreeUnlocked(absRepo, wtPath) {
  if (!isNonEmptyString(wtPath)) return { ok: true };
  const absWt = path.resolve(absRepo, wtPath);
  if (fs.existsSync(absWt)) {
    cleanupLinkedWorktreeDeps(absWt);
    const rmRes = runGit(absRepo, ['worktree', 'remove', '--force', '--', absWt]);
    if (!rmRes.ok && fs.existsSync(absWt)) {
      // Git declining removal is not permission to delete an arbitrary directory.
      return { ok: false, error: rmRes.stderr };
    }
  }
  runGit(absRepo, ['worktree', 'prune']);
  return { ok: true };
}

export function removeWorktreeLocked(absRepo, gitLockPath, wtPath) {
  if (!isNonEmptyString(wtPath)) return { ok: true };
  return withFileLockSync(gitLockPath, () => removeWorktreeUnlocked(absRepo, wtPath));
}
