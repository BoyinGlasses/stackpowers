import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { executeDispatch, parseReviewVerdictFromText, recordDispatchEvent, resolveActor } from '../dispatch.mjs';
import { checkFreshness, resolveContractOwners, resolveGitHead, validateReceipt } from '../evidence.mjs';
import { checkPremiseLoop } from '../gate.mjs';
import { writeFileAtomicSync } from '../store-lock.mjs';
import { isNonEmptyString, buildNormalizedPremise } from './helpers.mjs';
import {
  claimBlocked, hasValidOwnerHistory, countTaskAttempts, countConsecutiveInfraFailures,
  extractTaskFailureHistory, resolveMaxProductAttempts,
} from './state.mjs';
import { ownsReviewerClaim, claimReviewer, releaseReviewerClaim, finishReviewer } from './claims.mjs';
import { buildReviewerBriefText } from './briefs.mjs';

export { parseReviewVerdictFromText };

export async function executeReviewerPath({
  absRepo, absGraph, ledgerPath, briefsDir, liveDir, graph, node, taskId, contract,
  profiles, effectiveTier, mockHandler, allowUnverifiedReadOnly, dryRun, capabilities,
}) {
    if (node.state !== 'VERIFYING') {
      return {
        ok: false,
        exitCode: 1,
        status: 'BLOCKED',
        task_id: taskId,
        error: `Reviewer requires task "${taskId}" in state VERIFYING (current: ${node.state})`,
      };
    }
    const wtPath = isNonEmptyString(node.worktree) ? path.resolve(absRepo, node.worktree.trim()) : null;
    if (!wtPath || !fs.existsSync(wtPath)) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', task_id: taskId, error: `Missing worktree for "${taskId}"` };
    }
    const receiptPath = node.evidence_ref ? path.resolve(wtPath, node.evidence_ref) : null;
    if (!receiptPath || !fs.existsSync(receiptPath)) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', task_id: taskId, error: `Missing T0 receipt for "${taskId}" before review` };
    }
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    const recVal = validateReceipt(receipt, { baseDir: wtPath });
    const fresh = checkFreshness({
      receipt,
      contract,
      repoDir: wtPath,
      owner: node.owner ?? null,
      ownerHistory: Array.isArray(node.owner_history) ? node.owner_history : [],
    });
    if (!recVal.valid || !fresh.fresh || receipt.verdict !== 'PASS') {
      return {
        ok: false,
        exitCode: 1,
        status: 'BLOCKED',
        code: 'E07_RECEIPT_INVALID',
        task_id: taskId,
        error: `Cannot run reviewer on "${taskId}" without fresh PASS T0 receipt`,
      };
    }

    const independentRequired = contract?.verification?.independent_required !== false;
    const malformedOwner = [contract?.owner, contract?.authority?.owner]
      .some((id) => id !== undefined && !isNonEmptyString(id));
    if (independentRequired && (!isNonEmptyString(node.owner) || malformedOwner || !hasValidOwnerHistory(node))) {
      return { ok: false, exitCode: 2, status: 'BLOCKED', task_id: taskId,
        code: 'E05_OWNER_UNKNOWN', error: 'Cannot establish independent review with missing or invalid owner records' };
    }
    const forbiddenReviewers = [
      node.owner,
      ...(Array.isArray(node.owner_history) ? node.owner_history : []),
      ...resolveContractOwners(contract),
      'orchestrator',
    ];
    const actorRes = resolveActor({
      profiles,
      role: 'reviewer',
      tier: effectiveTier,
      independentRequired,
      forbiddenActors: forbiddenReviewers,
      capabilities,
    });
    if (!actorRes.ok) return { ...actorRes, task_id: taskId };

    const attempt = countTaskAttempts(ledgerPath, taskId, 'reviewer') + 1;
    const reviewBrief = buildReviewerBriefText({ taskId, node, contract, wtPath, receipt });
    const briefPath = path.join(briefsDir, `${taskId}-review-a${attempt}.md`);
    const reviewClaim = {
      id: `dsp-${taskId}-rev-a${attempt}-${crypto.randomBytes(8).toString('hex')}`,
      graphPath: absGraph,
      graphId: graph.graph_id,
      repoDir: absRepo,
      taskId,
      actor: actorRes.actor_id,
      evidenceRef: node.evidence_ref,
    };
    const readReviewNode = () => JSON.parse(fs.readFileSync(absGraph, 'utf8')).nodes.find((n) => n.id === taskId);

    if (!dryRun) {
      const claimed = claimReviewer(reviewClaim);
      if (!claimed.ok) return claimed;
      try {
        writeFileAtomicSync(briefPath, reviewBrief);
      } catch (err) {
        releaseReviewerClaim(reviewClaim);
        return claimBlocked(taskId, err.message, { code: 'REVIEWER_CLAIM_BLOCKED' });
      }
    }

    let dispatchRes;
    try {
      dispatchRes = await executeDispatch({
        dispatchId: reviewClaim.id,
        graphId: graph.graph_id,
        taskId,
        role: 'reviewer',
        tier: effectiveTier,
        actorId: actorRes.actor_id,
        actor: actorRes.actor,
        cwd: wtPath,
        briefPath,
        briefText: reviewBrief,
        ledgerPath: dryRun ? null : ledgerPath,
        liveStatusPath: dryRun ? null : path.join(liveDir, `${taskId}.json`),
        attempt,
        attemptKind: attempt > 1 ? 'retry' : 'primary',
        mockHandler,
        allowUnverifiedReadOnly,
        dryRun,
        capabilities,
        shouldContinue: dryRun ? null : () => ownsReviewerClaim(readReviewNode(), reviewClaim),
      });
    } catch (err) {
      if (!dryRun) releaseReviewerClaim(reviewClaim);
      throw err;
    }

    if (dryRun) {
      return { ok: true, dry_run: true, task_id: taskId, role: 'reviewer', dispatch: dispatchRes };
    }

    if (!ownsReviewerClaim(readReviewNode(), reviewClaim)) {
      return claimBlocked(taskId, 'Reviewer result is stale; claim was canceled or superseded', {
        code: 'REVIEWER_CLAIM_BLOCKED',
        stale_result: true,
        dispatch: dispatchRes,
      });
    }

    // Bounded transport/infrastructure retry for reviewer (matching worker branch) before escalating to NEEDS_DECISION.
    if (!dispatchRes.ok && dispatchRes.status === 'infra_failed') {
      const consecutiveInfra = countConsecutiveInfraFailures(ledgerPath, taskId, 'reviewer');
      const maxInfraAttempts = Math.max(1, Number(profiles.defaults?.max_infra_retries ?? 3) + 1);
      const infraExhausted = consecutiveInfra >= maxInfraAttempts;
      const summaryText = dispatchRes.error || dispatchRes.stderr_excerpt || 'Reviewer transport/infrastructure failure';
      if (!infraExhausted) {
        releaseReviewerClaim(reviewClaim);
        return {
          ok: false,
          exitCode: 1,
          task_id: taskId,
          role: 'reviewer',
          state: 'VERIFYING',
          code: 'REVIEWER_INFRA_FAILED',
          transport_failure: true,
          consecutive_infra_failures: consecutiveInfra,
          max_infra_attempts: maxInfraAttempts,
          error: summaryText,
          dispatch: dispatchRes,
        };
      }
      const reasonText = `Reviewer transport retries exhausted (${consecutiveInfra}/${maxInfraAttempts}): ${summaryText}`;
      const done = finishReviewer(reviewClaim, {
        to: 'NEEDS_DECISION',
        wtPath,
        contract,
        receipt: null,
        reason: reasonText,
      });
      if (!done.ok) {
        if (!done.stale_result) releaseReviewerClaim(reviewClaim);
        return { ...done, dispatch: dispatchRes };
      }
      return {
        ok: false,
        exitCode: 2,
        task_id: taskId,
        role: 'reviewer',
        state: 'NEEDS_DECISION',
        code: 'REVIEWER_INFRA_RETRY_EXHAUSTED',
        transport_failure: true,
        consecutive_infra_failures: consecutiveInfra,
        max_infra_attempts: maxInfraAttempts,
        error: reasonText,
        dispatch: dispatchRes,
      };
    }

    const parsedVerdict = dispatchRes.ok
      ? parseReviewVerdictFromText(dispatchRes.raw_final_message || dispatchRes.final_message)
      : { verdict: 'BLOCKED', blockers: [], summary: dispatchRes.error || `Reviewer ${dispatchRes.status}` };

    const failurePremise =
      parsedVerdict.verdict === 'FAIL'
        ? buildNormalizedPremise('review', 'REVIEW_FAIL', parsedVerdict.blockers?.[0] || parsedVerdict.summary)
        : null;
    const formattedSummary =
      parsedVerdict.verdict === 'FAIL' && Array.isArray(parsedVerdict.blockers) && parsedVerdict.blockers.length > 0
        ? `${parsedVerdict.summary} | Blockers: ${parsedVerdict.blockers.join('; ')}`.slice(0, 600)
        : parsedVerdict.summary;
    const recordReviewVerdict = () => {
      recordDispatchEvent(ledgerPath, {
        kind: 'REVIEW_VERDICT',
        graph_id: graph.graph_id,
        task_id: taskId,
        dispatch_id: dispatchRes.dispatch_id,
        role: 'reviewer',
        tier: effectiveTier,
        actor: actorRes.actor_id,
        harness: actorRes.actor.harness,
        summary: formattedSummary,
        failure_premise: failurePremise,
        refs: { verdict: parsedVerdict.verdict, blockers: parsedVerdict.blockers },
      });
    };

    if (parsedVerdict.verdict === 'PASS') {
      const done = finishReviewer(reviewClaim, {
        to: 'ACCEPTED',
        wtPath,
        contract,
        receipt,
        reason: `Independent review PASS by ${actorRes.actor_id}`,
      });
      if (!done.ok) {
        if (!done.stale_result) releaseReviewerClaim(reviewClaim);
        return { ...done, dispatch: dispatchRes };
      }

      recordReviewVerdict();
      recordDispatchEvent(ledgerPath, {
        kind: 'TASK_ACCEPTED',
        graph_id: graph.graph_id,
        task_id: taskId,
        role: 'reviewer',
        actor: actorRes.actor_id,
        summary: `Task ${taskId} ACCEPTED after T0 + independent review`,
        refs: { head_sha: resolveGitHead(wtPath), receipt: node.evidence_ref },
      });

      return {
        ok: true,
        exitCode: 0,
        task_id: taskId,
        role: 'reviewer',
        state: 'ACCEPTED',
        verdict: 'PASS',
        actor_id: actorRes.actor_id,
        dispatch: dispatchRes,
      };
    }

    if (parsedVerdict.verdict === 'FAIL') {
      const candidateHistory = [
        ...extractTaskFailureHistory(ledgerPath, taskId),
        { gate: 'review', premise: failurePremise, verdict: 'FAIL' },
      ];
      const premiseRes = checkPremiseLoop(candidateHistory);
      const retryPolicy = resolveMaxProductAttempts(contract, node);
      const consumedAttempts = countTaskAttempts(ledgerPath, taskId, 'worker-owner', node);
      const retryExhausted = retryPolicy.maxAttempts !== null && consumedAttempts >= retryPolicy.maxAttempts;
      const targetState = premiseRes.blocked || retryExhausted ? 'NEEDS_DECISION' : 'NEEDS_FIX';
      const transitionReason = premiseRes.blocked
        ? premiseRes.message
        : retryExhausted
          ? `Retry budget exhausted after reviewer FAIL (${consumedAttempts}/${retryPolicy.maxAttempts} attempts consumed): ${parsedVerdict.summary}`
          : `Reviewer FAIL: ${parsedVerdict.summary}`;
      const done = finishReviewer(reviewClaim, {
        to: targetState,
        wtPath,
        contract,
        receipt: null,
        reason: transitionReason,
      });
      if (!done.ok) {
        if (!done.stale_result) releaseReviewerClaim(reviewClaim);
        return { ...done, dispatch: dispatchRes };
      }
      recordReviewVerdict();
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
            attempts_consumed: consumedAttempts,
            max_attempts: retryPolicy.maxAttempts,
            max_retries: retryPolicy.maxRetries,
          },
        });
      }
      return {
        ok: false,
        exitCode: 1,
        task_id: taskId,
        role: 'reviewer',
        state: targetState,
        verdict: 'FAIL',
        ...(retryExhausted ? { code: 'RETRY_BUDGET_EXHAUSTED', retry_budget_exhausted: true } : {}),
        attempts_consumed: consumedAttempts,
        max_attempts: retryPolicy.maxAttempts,
        max_retries: retryPolicy.maxRetries,
        premise_breaker: premiseRes,
        summary: formattedSummary,
        dispatch: dispatchRes,
      };
    }

    // INCONCLUSIVE or BLOCKED -> NEEDS_DECISION (never PASS!)
    const done = finishReviewer(reviewClaim, {
      to: 'NEEDS_DECISION',
      wtPath,
      contract,
      receipt: null,
      reason: `Reviewer returned ${parsedVerdict.verdict}: ${parsedVerdict.summary}`,
    });
    if (!done.ok) {
      if (!done.stale_result) releaseReviewerClaim(reviewClaim);
      return { ...done, dispatch: dispatchRes };
    }
    recordReviewVerdict();
    return {
      ok: false,
      exitCode: 2,
      task_id: taskId,
      role: 'reviewer',
      state: 'NEEDS_DECISION',
      verdict: parsedVerdict.verdict,
      summary: formattedSummary,
      dispatch: dispatchRes,
    };
}
