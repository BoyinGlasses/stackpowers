import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { executeDispatch, loadLayeredProfiles, recordDispatchEvent, resolveActor } from '../dispatch.mjs';
import { resolveGitHead } from '../evidence.mjs';
import { checkPremiseLoop } from '../gate.mjs';
import { readNdjsonSafe, writeFileAtomicSync } from '../store-lock.mjs';
import { inspectBaseInputs } from '../task-graph.mjs';
import { getNodeRequiredCodeInputs } from '../graph/helpers.mjs';
import * as verifierMod from '../verifier-runner.mjs';
import { isNonEmptyString, runGit, resolveSpCliCommand, validateTaskIdSlug, buildRunReceiptRelPath, buildNormalizedPremise } from './helpers.mjs';
import { workerScope, evaluateWorkerScopeFence, resolveExternalWorktreePath } from './scope-fence.mjs';
import {
  resolveGraphAndLedgerPaths, loadControlPlaneContract, extractTaskFailureHistory,
  resolveMaxProductAttempts, countTaskAttempts, countConsecutiveInfraFailures,
  markRetryBudgetExhausted, extractHandoffNotesFromText, getLastFailureSummary,
  claimBlocked, ownsClaim, readLiveDocSafe, inspectClaimLiveness,
} from './state.mjs';
import { moveWorker } from './claims.mjs';
import { recoverSwarmTask, prepareWorktreeLocked } from './recovery.mjs';
import { buildWorkerBriefText } from './briefs.mjs';
import { executeReviewerPath } from './review-parser.mjs';
import { allocateRuntimeSlot, releaseRuntimeSlot } from './runtime-slots.mjs';

export async function execSwarmTask({
  repoDir,
  graphPath = null,
  taskId,
  baseRef = null,
  role = 'worker-owner',
  tier = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  workerSpec = null,
  reviewerSpec = null,
  worktreeRoot = null,
  reset = false,
  dryRun = false,
  mockHandler = null,
  capabilities = null,
  allowUnverifiedReadOnly = false,
} = {}) {
  const idCheck = validateTaskIdSlug(taskId);
  if (!idCheck.ok) return { ok: false, exitCode: 2, error: idCheck.error };

  const { absRepo, absGraph, ledgerPath, briefsDir, liveDir } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }

  let graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  if (graph.hold?.active === true) {
    return {
      ok: false,
      exitCode: 1,
      status: 'BLOCKED',
      code: 'ANDON_HOLD',
      task_id: taskId,
      error: `Graph "${graph.graph_id}" is on Andon hold: ${graph.hold.reason || 'held'}`,
    };
  }

  let node = graph.nodes?.find((n) => n && n.id === taskId);
  if (!node) return { ok: false, exitCode: 2, error: `Task node "${taskId}" not found` };

  const normalizedRole = role === 'worker' ? 'worker-owner' : role;
  if (!dryRun) {
    const staleCheck = inspectClaimLiveness(node, readLiveDocSafe(liveDir, taskId), normalizedRole);
    if (staleCheck.stale) {
      const recovered = recoverSwarmTask({ repoDir: absRepo, graphPath: absGraph, taskId, role: normalizedRole });
      if (!recovered.ok) return recovered;
      graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
      node = graph.nodes?.find((n) => n && n.id === taskId);
      if (!node) return { ok: false, exitCode: 2, error: `Task node "${taskId}" not found` };
    }
  }

  const contractRes = loadControlPlaneContract(absRepo, graph, node);
  if (!contractRes.ok) return { ok: false, exitCode: 2, error: contractRes.error };
  const contract = contractRes.contract;

  const profRes = loadLayeredProfiles({
    repoDir: absRepo,
    profilePath,
    userProfilePath,
    trustRepoProfile,
    workerSpec,
    reviewerSpec,
  });
  if (!profRes.ok) return profRes;
  const profiles = profRes.profiles;

  const effectiveTier = tier || (normalizedRole === 'reviewer' ? 'T3' : node.tier || 'T2');

  if (normalizedRole === 'reviewer') {
    return executeReviewerPath({
      absRepo, absGraph, ledgerPath, briefsDir, liveDir, graph, node, taskId, contract,
      profiles, effectiveTier, mockHandler, allowUnverifiedReadOnly, dryRun, capabilities,
    });
  }

  // --- WORKER PATH ---
  const scope = workerScope(absRepo, contract, node);
  if (!scope.ok) return scope;

  // Verify required upstream code inputs are present on the selected base (or reused worktree/branch) BEFORE claiming RUNNING.
  if (getNodeRequiredCodeInputs(node).length > 0) {
    const wtProbe = resolveExternalWorktreePath(absRepo, taskId, worktreeRoot);
    const reusedWt =
      !reset && wtProbe.ok && fs.existsSync(wtProbe.worktreePath) && fs.existsSync(path.join(wtProbe.worktreePath, '.git'))
        ? wtProbe.worktreePath
        : null;
    const branchHead =
      !reset && !reusedWt && isNonEmptyString(node.branch) && !node.branch.trim().startsWith('-')
        ? runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${node.branch.trim()}`]).stdout || null
        : null;
    const preCandidateSha = reusedWt ? resolveGitHead(reusedWt) : branchHead;
    const preBaseCheck = inspectBaseInputs(graph, node, {
      repoDir: absRepo,
      baseRef,
      ...(preCandidateSha ? { candidateSha: preCandidateSha } : {}),
    });
    if (!preBaseCheck.ok) {
      return {
        ok: false,
        exitCode: 2,
        ...(dryRun ? { dry_run: true } : {}),
        status: 'BLOCKED',
        code: 'MISSING_INTEGRATED_INPUTS',
        task_id: taskId,
        role: 'worker-owner',
        state: node.state,
        base_ref: preBaseCheck.base_ref,
        base_sha: preBaseCheck.base_sha,
        missing_inputs: preBaseCheck.missing_required,
        base_inputs: preBaseCheck,
        error: `Task "${taskId}" requires integrated upstream input(s) [${preBaseCheck.missing_required.join(', ')}] on base "${preBaseCheck.base_ref}"${reusedWt || branchHead ? '; reset or rebase onto a verified integrated base' : ''}`,
      };
    }
  }

  const retryPolicy = resolveMaxProductAttempts(contract, node);
  const consumedBefore = countTaskAttempts(ledgerPath, taskId, 'worker-owner', node);
  if (retryPolicy.maxAttempts !== null && consumedBefore >= retryPolicy.maxAttempts) {
    if (dryRun) {
      return {
        ok: false,
        exitCode: 1,
        dry_run: true,
        status: 'BLOCKED',
        code: 'RETRY_BUDGET_EXHAUSTED',
        task_id: taskId,
        retry_budget_exhausted: true,
        attempts_consumed: consumedBefore,
        max_attempts: retryPolicy.maxAttempts,
        max_retries: retryPolicy.maxRetries,
        error: `Retry budget exhausted (${consumedBefore}/${retryPolicy.maxAttempts} attempts consumed; max_retries=${retryPolicy.maxRetries})`,
      };
    }
    return markRetryBudgetExhausted({
      absGraph,
      absRepo,
      graphId: graph.graph_id,
      ledgerPath,
      node,
      consumed: consumedBefore,
      maxAttempts: retryPolicy.maxAttempts,
      maxRetries: retryPolicy.maxRetries,
    });
  }

  const actorRes = resolveActor({
    profiles,
    role: 'worker-owner',
    tier: effectiveTier,
    capabilities,
  });
  if (!actorRes.ok) return { ...actorRes, task_id: taskId };

  const attempt = consumedBefore + 1;
  const claim = {
    id: `dsp-${taskId}-a${attempt}-${crypto.randomBytes(8).toString('hex')}`,
    graphPath: absGraph, graphId: graph.graph_id, repoDir: absRepo, node, actor: actorRes.actor_id,
  };
  if (!dryRun) {
    const started = moveWorker(claim, 'RUNNING', `Claimed by ${claim.actor} attempt=${attempt}`);
    if (!started.ok) return started;
  }
  const preparationFailed = (failure) => {
    if (dryRun) return failure;
    const released = moveWorker(claim, 'NEEDS_FIX', failure.error);
    return released.ok ? failure : released;
  };
  let wtRes;
  try {
    wtRes = prepareWorktreeLocked({
      repoDir: absRepo, graphPath: absGraph, taskId, baseRef, claim: dryRun ? null : claim,
      worktreeRoot, reset, dryRun, autoLinkDeps: profiles.defaults?.auto_link_deps !== false,
    });
  } catch (err) {
    return preparationFailed(claimBlocked(taskId, err.message));
  }
  if (!wtRes.ok) return preparationFailed(wtRes);
  const wtPath = wtRes.worktree;
  const baseSha = wtRes.base_sha;

  const failureSummary = getLastFailureSummary(ledgerPath, taskId);
  const briefGraph = {
    ...graph,
    nodes: graph.nodes.map((n) => (n && n.id === taskId ? { ...n, base_sha: baseSha, base_inputs: wtRes.base_inputs } : n)),
  };
  const briefText = buildWorkerBriefText({
    taskId,
    contract,
    policies: scope.policies,
    graph: briefGraph,
    ledgerPath,
    failureSummary,
    branch: node.branch,
    maxBytes: profiles.defaults?.brief_max_bytes || 4096,
  });
  const briefPath = path.join(briefsDir, `${taskId}-a${attempt}.md`);

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      task_id: taskId,
      role: 'worker-owner',
      actor_id: actorRes.actor_id,
      worktree: wtPath,
      branch: node.branch,
      base_sha: baseSha,
      base_inputs: wtRes.base_inputs,
      brief_path: briefPath,
    };
  }

  try {
    writeFileAtomicSync(briefPath, briefText);
  } catch (err) {
    return preparationFailed(claimBlocked(taskId, err.message));
  }
  const readClaim = () => JSON.parse(fs.readFileSync(absGraph, 'utf8')).nodes.find((n) => n.id === taskId);
  if (!ownsClaim(readClaim(), claim)) return claimBlocked(taskId);
  let runtimeSlot = null;
  try {
    runtimeSlot = allocateRuntimeSlot({ repoDir: absRepo, taskId, worktreePath: wtPath, pid: process.pid });
  } catch (err) {
    return preparationFailed(claimBlocked(taskId, err.message));
  }
  const slotEnv = runtimeSlot.env;
  try {
  let dispatchRes;
  try {
    dispatchRes = await executeDispatch({
      dispatchId: claim.id,
      graphId: graph.graph_id,
      taskId,
      role: 'worker-owner',
      tier: effectiveTier,
      actorId: actorRes.actor_id,
      actor: actorRes.actor,
      cwd: wtPath,
      briefPath,
      briefText,
      ledgerPath,
      liveStatusPath: path.join(liveDir, `${taskId}.json`),
      attempt,
      attemptKind: attempt > 1 ? 'retry' : 'primary',
      mockHandler,
      allowUnverifiedReadOnly,
      dryRun: false,
      capabilities,
      shouldContinue: () => ownsClaim(readClaim(), claim),
      extraEnv: slotEnv,
    });
  } catch (err) {
    moveWorker(claim, 'NEEDS_FIX', err?.message || 'Worker dispatch failed unexpectedly');
    throw err;
  }

  // If orchestrator canceled/steered this dispatch while in flight, abort cleanly without overwriting state or tripping E03!
  const { records: postRecords } = readNdjsonSafe(ledgerPath);
  const wasCanceled = postRecords.some(
    (r) =>
      r &&
      r.task_id === taskId &&
      r.kind === 'WORKER_CANCELED' &&
      (r.refs?.dispatch_id === claim.id ||
        r.refs?.dispatch_id === dispatchRes.dispatch_id ||
        (!r.refs?.dispatch_id && Number(r.seq || 0) > 0 && postRecords.findLastIndex((x) => x?.dispatch_id === claim.id && x?.kind === 'DISPATCH_STARTED') < postRecords.indexOf(r))),
  );
  const currentAfterDispatch = readClaim();
  if (wasCanceled) {
    return {
      ok: false,
      exitCode: 1,
      task_id: taskId,
      role: 'worker-owner',
      state: currentAfterDispatch?.state || 'NEEDS_FIX',
      code: 'WORKER_CANCELED',
      stale_result: !ownsClaim(currentAfterDispatch, claim),
      error: 'Worker dispatch was canceled or steered by orchestrator',
      dispatch: dispatchRes,
    };
  }

  if (!ownsClaim(currentAfterDispatch, claim)) {
    return claimBlocked(taskId, 'Worker result is stale; claim was superseded or recovered', {
      stale_result: true,
      dispatch: dispatchRes,
    });
  }

  // Fail helper routing through gate.mjs:checkPremiseLoop (E03) and persistent retry budget independently.
  // Commit the atomic graph transition BEFORE writing failure events so stale workers never pollute the ledger.
  const handleT0Failure = (errorCode, summaryText) => {
    const premise = buildNormalizedPremise('t0-gate', errorCode, summaryText);
    const candidateHistory = [
      ...extractTaskFailureHistory(ledgerPath, taskId),
      { gate: 't0-gate', premise, verdict: 'FAIL' },
    ];
    const premiseRes = checkPremiseLoop(candidateHistory);
    const updatedConsumed = Math.max(consumedBefore + 1, countTaskAttempts(ledgerPath, taskId, 'worker-owner', node));
    const retryExhausted = retryPolicy.maxAttempts !== null && updatedConsumed >= retryPolicy.maxAttempts;
    const nextState = premiseRes.blocked || retryExhausted ? 'NEEDS_DECISION' : 'NEEDS_FIX';
    const transitionReason = premiseRes.blocked
      ? premiseRes.message
      : retryExhausted
        ? `Retry budget exhausted (${updatedConsumed}/${retryPolicy.maxAttempts} attempts consumed; last=${errorCode}: ${summaryText})`
        : `${errorCode}: ${summaryText}`;

    const failed = moveWorker(claim, nextState, transitionReason, null, { productAttempts: updatedConsumed });
    if (!failed.ok) return { ...failed, stale_result: true, dispatch: dispatchRes };

    recordDispatchEvent(ledgerPath, {
      kind: 'T0_GATE_FAIL',
      graph_id: graph.graph_id,
      task_id: taskId,
      dispatch_id: dispatchRes.dispatch_id,
      role: 'verifier',
      tier: 'T0',
      actor: 't0-gate',
      status: 'failed',
      summary: summaryText,
      failure_premise: premise,
      refs: { code: errorCode },
    });

    if (premiseRes.blocked) {
      recordDispatchEvent(ledgerPath, {
        kind: 'PREMISE_BREAKER_TRIPPED',
        graph_id: graph.graph_id,
        task_id: taskId,
        role: 'verifier',
        tier: 'T0',
        actor: 'gate-e03',
        summary: premiseRes.message,
        failure_premise: premiseRes.premise,
      });
    }
    if (retryExhausted) {
      recordDispatchEvent(ledgerPath, {
        kind: 'NOTE',
        graph_id: graph.graph_id,
        task_id: taskId,
        role: 'orchestrator',
        tier: 'T0',
        actor: 'retry-budget',
        status: 'blocked',
        summary: transitionReason,
        refs: {
          code: 'RETRY_BUDGET_EXHAUSTED',
          attempts_consumed: updatedConsumed,
          max_attempts: retryPolicy.maxAttempts,
          max_retries: retryPolicy.maxRetries,
          underlying_code: errorCode,
        },
      });
    }

    return {
      ok: false,
      exitCode: 1,
      task_id: taskId,
      role: 'worker-owner',
      state: nextState,
      code: premiseRes.blocked ? 'E03_SAME_PREMISE_LOOP' : retryExhausted ? 'RETRY_BUDGET_EXHAUSTED' : errorCode,
      underlying_code: errorCode,
      retry_budget_exhausted: retryExhausted,
      attempts_consumed: updatedConsumed,
      max_attempts: retryPolicy.maxAttempts,
      max_retries: retryPolicy.maxRetries,
      error: summaryText,
      premise_breaker: premiseRes,
      dispatch: dispatchRes,
    };
  };

  // Distinguish transport/infrastructure failure from a product fix attempt:
  // pure infra_failed does NOT consume product retries or trip E03 same-premise loops.
  if (!dispatchRes.ok && dispatchRes.status === 'infra_failed') {
    const consecutiveInfra = countConsecutiveInfraFailures(ledgerPath, taskId, 'worker-owner');
    const maxInfraAttempts = Math.max(1, Number(profiles.defaults?.max_infra_retries ?? 3) + 1);
    const infraExhausted = consecutiveInfra >= maxInfraAttempts;
    const nextState = infraExhausted ? 'BLOCKED' : 'NEEDS_FIX';
    const summaryText = dispatchRes.error || dispatchRes.stderr_excerpt || 'Worker transport/infrastructure failure';
    const reasonText = infraExhausted
      ? `Transport retries exhausted (${consecutiveInfra}/${maxInfraAttempts}): ${summaryText}`
      : `Transport failure (${consecutiveInfra}/${maxInfraAttempts}): ${summaryText}`;
    const moved = moveWorker(claim, nextState, reasonText);
    if (!moved.ok) return { ...moved, stale_result: true, dispatch: dispatchRes };
    return {
      ok: false,
      exitCode: infraExhausted ? 2 : 1,
      task_id: taskId,
      role: 'worker-owner',
      state: nextState,
      code: infraExhausted ? 'INFRA_RETRY_EXHAUSTED' : 'WORKER_INFRA_FAILED',
      transport_failure: true,
      consecutive_infra_failures: consecutiveInfra,
      attempts_consumed: consumedBefore,
      max_attempts: retryPolicy.maxAttempts,
      max_retries: retryPolicy.maxRetries,
      error: summaryText,
      dispatch: dispatchRes,
    };
  }

  // Non-product dispatch block (e.g. E10 missing binary or unverified read-only):
  // transition to BLOCKED cleanly without calling handleT0Failure or incrementing product_attempts.
  if (!dispatchRes.ok && dispatchRes.status === 'blocked') {
    const summaryText = dispatchRes.error || dispatchRes.stderr_excerpt || 'Worker dispatch blocked';
    const moved = moveWorker(claim, 'BLOCKED', summaryText);
    if (!moved.ok) return { ...moved, stale_result: true, dispatch: dispatchRes };
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      task_id: taskId,
      role: 'worker-owner',
      state: 'BLOCKED',
      code: 'WORKER_BLOCKED',
      attempts_consumed: consumedBefore,
      max_attempts: retryPolicy.maxAttempts,
      max_retries: retryPolicy.maxRetries,
      error: summaryText,
      dispatch: dispatchRes,
    };
  }

  if (!dispatchRes.ok) {
    return handleT0Failure(
      `WORKER_${String(dispatchRes.status || 'FAILED').toUpperCase()}`,
      dispatchRes.error || dispatchRes.stderr_excerpt || `Worker exited with status=${dispatchRes.status}`,
    );
  }

  // T0 Gate 1: Strict Scope Fence (dirty tree, symlinks, .stackpowers tampering, allowed_paths)
  const fence = evaluateWorkerScopeFence({
    repoDir: wtPath,
    baseSha,
    headSha: 'HEAD',
    allowedPaths: node.allowed_paths,
    contractPaths: contract.scope?.allowed_paths,
    deniedPaths: scope.deniedPaths,
  });
  if (!fence.ok) {
    const first = fence.violations[0];
    return handleT0Failure(
      first?.code || 'SCOPE_FENCE_VIOLATION',
      fence.violations.map((v) => `${v.code}: ${v.message}`).join('; '),
    );
  }

  // T0 Gate 2: Commit-Bound Verifier writing receipt INSIDE wtPath/.stackpowers/runs/ (prevents E31!)
  const driverPath = node.verifier_driver || (typeof contract?.verification === 'object' ? contract.verification.driver : null) || null;
  const verifySpec = node.verify_spec || null;
  if (!driverPath && !verifySpec) {
    return handleT0Failure(
      'E06_MISSING_VERIFIER',
      `Task "${taskId}" has neither verifier_driver nor verify_spec configured for T0 verification`,
    );
  }

  if (!ownsClaim(readClaim(), claim)) {
    return claimBlocked(taskId, 'Worker claim changed before T0 verification', {
      stale_result: true,
      dispatch: dispatchRes,
    });
  }

  // runVerifier writes verify.log beside the receipt, so isolate both by graph, task, and attempt.
  const relReceipt = buildRunReceiptRelPath(graph.graph_id, taskId, attempt, claim.id);
  const absReceipt = path.join(wtPath, relReceipt);
  const verifyOpts = {
    driverPath,
    verifySpec,
    driverArgs: Array.isArray(node.verifier_args) ? node.verifier_args : [],
    contract,
    repoDir: wtPath,
    outPath: absReceipt,
    actor: 't0-verifier',
    scenario: `swarm-${taskId}`,
    scrubEnv: true,
    extraEnv: slotEnv,
  };
  const verifyRes =
    typeof verifierMod.runVerifierAsync === 'function'
      ? await verifierMod.runVerifierAsync(verifyOpts)
      : verifierMod.runVerifier(verifyOpts);

  if (!verifyRes.ok || verifyRes.verdict !== 'PASS') {
    return handleT0Failure(
      verifyRes.code || 'T0_VERIFIER_FAIL',
      verifyRes.error || `Verifier verdict=${verifyRes.verdict} (exit=${verifyRes.driver_exit_status ?? verifyRes.exitCode})`,
    );
  }

  // Publish the receipt and open review together, only for the same attempt.
  const persistedAttempts = Math.max(consumedBefore + 1, countTaskAttempts(ledgerPath, taskId, 'worker-owner', node));
  const verified = moveWorker(claim, 'VERIFYING', 'Worker passed T0; awaiting independent review', relReceipt, {
    productAttempts: persistedAttempts,
  });
  if (!verified.ok) return verified;

  recordDispatchEvent(ledgerPath, {
    kind: 'T0_GATE_PASS',
    graph_id: graph.graph_id,
    task_id: taskId,
    dispatch_id: dispatchRes.dispatch_id,
    role: 'verifier',
    tier: 'T0',
    actor: 't0-gate',
    status: 'ok',
    summary: `Scope fence clean (${fence.changed_files.length} file(s)); commit-bound receipt PASS`,
    refs: {
      head_sha: resolveGitHead(wtPath),
      changed_files: fence.changed_files,
      receipt: relReceipt,
      base_inputs: wtRes.base_inputs,
    },
  });

  const handoffNote = extractHandoffNotesFromText(dispatchRes.raw_final_message || dispatchRes.final_message);
  if (handoffNote) {
    recordDispatchEvent(ledgerPath, {
      kind: 'WORKER_NOTE',
      graph_id: graph.graph_id,
      task_id: taskId,
      dispatch_id: dispatchRes.dispatch_id,
      role: 'worker-owner',
      tier: effectiveTier,
      actor: actorRes.actor_id,
      harness: actorRes.actor.harness,
      model: actorRes.actor.model || null,
      status: 'ok',
      summary: handoffNote,
    });
  }

  return {
    ok: true,
    exitCode: 0,
    task_id: taskId,
    role: 'worker-owner',
    state: 'VERIFYING',
    t0_gate: 'PASS',
    evidence_ref: relReceipt,
    base_inputs: wtRes.base_inputs,
    changed_files: fence.changed_files,
    handoff_note: handoffNote,
    next_command: `${resolveSpCliCommand()} swarm exec --graph ${JSON.stringify(absGraph)} --task ${taskId} --role reviewer${reviewerSpec ? ` --reviewer ${JSON.stringify(reviewerSpec)}` : ''} --repo ${JSON.stringify(absRepo)} --json`,
    dispatch: dispatchRes,
  };
  } finally {
    if (runtimeSlot) {
      releaseRuntimeSlot({ repoDir: absRepo, taskId, slot: runtimeSlot.slot });
    }
  }
}
