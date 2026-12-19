import fs from 'node:fs';
import path from 'node:path';
import { checkFreshness, resolveContractOwner, resolveGitHead, validateReceipt } from '../evidence.mjs';
import { ENDPOINT_ORDER, endpointRank, resolveAuthority } from '../authority.mjs';
import { RECEIPT_REQUIRED_ENDPOINTS, isNonEmptyString, runGit, shasMatch, loadOptionalJson } from './helpers.mjs';
import { evaluateCiStatus, parseCiReport, probeGithubPr } from './gh-probe.mjs';
import { checkTrunkDrift } from './rebase.mjs';

export function checkIntegration({
  repoDir = null,
  pr = null,
  ghBin = null,
  smartRebase = false,
  rebaseCount = 0,
  prHead = null,
  expectedHead = null,
  trunk = 'main',
  endpoint = null,
  authority = null,
  ciData = null,
  ciPath = null,
  contract = null,
  contractPath = null,
  receipt = null,
  receiptPath = null,
  baseDir = null,
  verifierBaseDir = null,
  verifierPath = null,
  verifierRevision = null,
  owner = null,
  ownerHistory = [],
  allowMergedAncestry = false,
  requireMergeParent = false,
  requireCi = true,
} = {}) {
  const absRepo = repoDir ? path.resolve(repoDir) : null;
  if (absRepo && (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory())) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
      blockers: [`Repository directory does not exist: ${repoDir}`],
    };
  }

  const effectiveBaseDir = baseDir ? path.resolve(baseDir) : absRepo || process.cwd();

  const contractLoaded = loadOptionalJson(contract, contractPath, effectiveBaseDir, 'Contract');
  if (!contractLoaded.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: contractLoaded.error,
      blockers: [contractLoaded.error],
    };
  }
  const resolvedContract = contractLoaded.data;

  const receiptLoaded = loadOptionalJson(receipt, receiptPath, effectiveBaseDir, 'Receipt');
  if (!receiptLoaded.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: receiptLoaded.error,
      blockers: [receiptLoaded.error],
    };
  }
  const resolvedReceipt = receiptLoaded.data;

  let livePrReport = null;
  let liveCiData = null;
  if (pr !== null && pr !== undefined && String(pr).trim() !== '') {
    const probed = probeGithubPr(pr, { repoDir: absRepo, ghBin });
    if (!probed.ok) {
      return {
        ok: false,
        status: 'BLOCKED',
        ready: false,
        blocked: true,
        exitCode: 2,
        error: probed.error,
        blockers: [probed.error],
      };
    }
    livePrReport = probed.pr;
    liveCiData = probed.ciData;
  }

  const ciLoaded = parseCiReport(ciData ?? ciPath, effectiveBaseDir);
  if (!ciLoaded.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: ciLoaded.error,
      blockers: [ciLoaded.error],
    };
  }

  const requestedEndpoint = isNonEmptyString(endpoint)
    ? endpoint.trim()
    : isNonEmptyString(resolvedContract?.endpoint)
      ? resolvedContract.endpoint.trim()
      : 'merge-ready';

  if (endpointRank(requestedEndpoint) < 0) {
    const msg = `Invalid --endpoint "${requestedEndpoint}": expected one of ${ENDPOINT_ORDER.join('|')}`;
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: msg,
      blockers: [msg],
    };
  }

  const authRes = resolveAuthority({ authority, contract: resolvedContract });
  if (!authRes.ok) {
    return {
      ok: false,
      status: 'BLOCKED',
      ready: false,
      blocked: true,
      exitCode: 2,
      error: authRes.error,
      blockers: [authRes.error],
    };
  }

  const allowedEndpoint = authRes.allowed_endpoint;
  const authorityOk = endpointRank(requestedEndpoint) <= endpointRank(allowedEndpoint);

  const blockers = [];
  const warnings = [];
  let hasHardFailure = false;
  let hasWaitOrBlock = false;

  if (!authorityOk) {
    hasHardFailure = true;
    blockers.push(
      `Authority boundary violation (E13): requested endpoint "${requestedEndpoint}" exceeds allowed endpoint "${allowedEndpoint}".`,
    );
  }

  // Git head & remote checks
  let repoHead = null;
  let hasRemote = false;
  let headFresh = true;
  let resolvedPrSha = prHead ? prHead.trim() : null;

  if (absRepo) {
    repoHead = resolveGitHead(absRepo);
    if (!repoHead) {
      hasWaitOrBlock = true;
      headFresh = false;
      blockers.push(`Repository "${absRepo}" is not a git repository with a valid HEAD commit.`);
    } else {
      const remotesRes = runGit(absRepo, ['remote']);
      hasRemote = remotesRes.ok && remotesRes.stdout.length > 0;

      let targetHead = repoHead;
      const hasExpectedHead = isNonEmptyString(expectedHead);
      if (hasExpectedHead) {
        const expResolve = runGit(absRepo, ['rev-parse', '--verify', '--quiet', expectedHead.trim()]);
        targetHead = expResolve.ok && expResolve.stdout ? expResolve.stdout : expectedHead.trim();
      }

      if (resolvedPrSha) {
        const prResolve = runGit(absRepo, ['rev-parse', '--verify', '--quiet', resolvedPrSha]);
        const canonicalPrSha = prResolve.ok && prResolve.stdout ? prResolve.stdout : resolvedPrSha;
        resolvedPrSha = canonicalPrSha;
        if (canonicalPrSha !== targetHead) {
          headFresh = false;
          hasHardFailure = true;
          blockers.push(
            `Stale PR head (E07): --pr-head (${canonicalPrSha.slice(0, 8)}) does not match ${hasExpectedHead ? 'expected branch HEAD' : 'current repo HEAD'} (${targetHead.slice(0, 8)}).`,
          );
        }
      } else {
        resolvedPrSha = targetHead;
      }
    }
  } else {
    headFresh = false;
    hasWaitOrBlock = true;
    blockers.push(
      resolvedPrSha
        ? 'No --repo provided to verify --pr-head freshness against repository HEAD.'
        : 'No --repo or --pr-head provided to verify head freshness.',
    );
  }

  // Receipt validation & freshness check (E07)
  let receiptValid = null;
  let receiptFresh = null;
  let selfApproval = false;
  const independentRequired =
    typeof resolvedContract?.verification === 'object' &&
    resolvedContract?.verification?.independent_required === true;
  if (resolvedReceipt) {
    const val = validateReceipt(resolvedReceipt, { baseDir: effectiveBaseDir });
    receiptValid = val.valid;
    if (!val.valid) {
      hasHardFailure = true;
      headFresh = false;
      for (const e of val.errors) {
        blockers.push(`Invalid evidence receipt [${e.code}]: ${e.message}`);
      }
    } else if (resolvedReceipt.verdict === 'FAIL') {
      hasHardFailure = true;
      blockers.push(`Evidence receipt verdict is FAIL (${resolvedReceipt.observed}).`);
    } else if (resolvedReceipt.verdict === 'INCONCLUSIVE' || resolvedReceipt.verdict === 'BLOCKED') {
      hasWaitOrBlock = true;
      blockers.push(`Evidence receipt verdict is ${resolvedReceipt.verdict}; cannot authorize integration.`);
    }

    if (independentRequired) {
      const receiptActor = isNonEmptyString(resolvedReceipt.actor) ? resolvedReceipt.actor.trim() : '';
      const contractOwners = new Set(
        [
          resolveContractOwner(resolvedContract),
          isNonEmptyString(resolvedContract?.authority?.owner) ? resolvedContract.authority.owner.trim() : null,
          isNonEmptyString(owner) ? owner.trim() : null,
          ...(Array.isArray(ownerHistory)
            ? ownerHistory.map((o) => (isNonEmptyString(o) ? o.trim() : null))
            : []),
        ].filter(Boolean),
      );
      if (receiptActor && contractOwners.has(receiptActor)) {
        selfApproval = true;
        hasHardFailure = true;
        blockers.push(
          `Self-approval forbidden (E05_SELF_APPROVAL): actor "${receiptActor}" cannot approve contract requiring independent verification.`,
        );
      }
    }

    const freshness = checkFreshness({
      receipt: resolvedReceipt,
      contract: resolvedContract,
      repoDir: absRepo,
      verifierBaseDir: verifierBaseDir || (absRepo ? null : effectiveBaseDir),
      headSha: resolvedPrSha || repoHead,
      verifierPath,
      verifierRevision,
      owner,
      ownerHistory,
    });
    const wrongKind = repoHead && RECEIPT_REQUIRED_ENDPOINTS.has(requestedEndpoint) &&
      resolvedReceipt.artifact?.kind !== 'git-commit';
    receiptFresh = freshness.fresh && !wrongKind;
    if (wrongKind) blockers.push('Git shipping requires a git-commit receipt (E07).');
    if (!receiptFresh) {
      headFresh = false;
      hasHardFailure = true;
      for (const m of freshness.mismatches) {
        blockers.push(`Stale evidence receipt (E07): ${m.message}`);
      }
    }
  } else if (independentRequired) {
    hasHardFailure = true;
    receiptValid = false;
    receiptFresh = false;
    blockers.push(
      'Missing required independent evidence receipt (E05 / E07): contract requires verification.independent_required = true.',
    );
  } else if (RECEIPT_REQUIRED_ENDPOINTS.has(requestedEndpoint)) {
    hasWaitOrBlock = true;
    receiptValid = false;
    receiptFresh = false;
    blockers.push(
      `Missing required evidence receipt (E07): endpoint "${requestedEndpoint}" requires a valid, fresh PASS evidence receipt (pass --receipt <path>).`,
    );
  }

  // Trunk drift check (E32) + Smart Rebase Impact
  const effectiveSmartRebase = Boolean(smartRebase || resolvedContract?.integration?.smart_rebase === true);
  const effectiveRebaseCount = Number(rebaseCount || resolvedContract?.integration?.rebase_count || 0);
  let trunkDrift = false;
  let mergedIntoTrunk = false;
  let trunkCommitsAhead = 0;
  let rebaseImpact = 'none';
  let overlappingFiles = [];
  let rebaseEscalation = false;
  if (absRepo && repoHead) {
    const driftRes = checkTrunkDrift(absRepo, resolvedPrSha || repoHead, trunk, {
      smartRebase: effectiveSmartRebase,
      rebaseCount: effectiveRebaseCount,
      allowMergedAncestry,
      requireMergeParent,
    });
    trunkDrift = driftRes.trunk_drift;
    mergedIntoTrunk = Boolean(driftRes.merged_into_trunk);
    trunkCommitsAhead = driftRes.trunk_commits_ahead;
    rebaseImpact = driftRes.rebase_impact || 'none';
    overlappingFiles = driftRes.overlapping_files || [];
    rebaseEscalation = Boolean(driftRes.rebase_escalation);
    if (driftRes.warning) {
      warnings.push(driftRes.warning);
    }
    if (!driftRes.ok) {
      hasHardFailure = true;
      blockers.push(...driftRes.blockers);
    } else if (trunkDrift) {
      hasHardFailure = true;
      blockers.push(...driftRes.blockers);
    }
  }

  // Live PR head SHA & review thread enforcement
  if (livePrReport) {
    if (livePrReport.head_ref_oid && resolvedPrSha && !shasMatch(livePrReport.head_ref_oid, resolvedPrSha)) {
      headFresh = false;
      hasHardFailure = true;
      blockers.push(
        `Stale remote PR head (E07): GitHub PR #${livePrReport.number || pr} headRefOid (${livePrReport.head_ref_oid.slice(0, 8)}) does not match local target (${resolvedPrSha.slice(0, 8)}).`,
      );
    }
    const base = livePrReport.base_ref_name;
    if (!isNonEmptyString(base)) {
      hasWaitOrBlock = true;
      blockers.push('GitHub PR baseRefName is unavailable (E10).');
    } else if (base !== String(trunk).replace(/^refs\/heads\//, '')) {
      hasHardFailure = true;
      blockers.push(`GitHub PR baseRefName "${base}" does not match requested trunk "${trunk}".`);
    }
    const state = String(livePrReport.state || 'UNKNOWN').toUpperCase();
    const mergeState = String(livePrReport.merge_state_status || 'UNKNOWN').toUpperCase();
    const review = String(livePrReport.review_decision || '').toUpperCase();
    if (state !== 'OPEN') {
      if (state === 'CLOSED' || state === 'MERGED') hasHardFailure = true;
      else hasWaitOrBlock = true;
      blockers.push(`GitHub PR state is ${state}; only OPEN pull requests can be ready.`);
    }
    if (livePrReport.is_draft || mergeState !== 'CLEAN') {
      if (mergeState === 'DIRTY') hasHardFailure = true;
      else hasWaitOrBlock = true;
      blockers.push(`GitHub PR is not mergeable: ${livePrReport.is_draft ? 'DRAFT' : mergeState}.`);
    }
    if (typeof livePrReport.unresolved_threads === 'number' && livePrReport.unresolved_threads > 0) {
      hasHardFailure = true;
      blockers.push(`Unresolved GitHub PR review thread(s): ${livePrReport.unresolved_threads} open thread(s) must be resolved or rebutted.`);
    } else if (livePrReport.unresolved_threads === 'unavailable') {
      hasWaitOrBlock = true;
      const message = 'REVIEW_THREADS_UNAVAILABLE: GitHub reviewThreads could not be verified (E10).';
      warnings.push(message);
      blockers.push(message);
    }
    if (review && review !== 'APPROVED') {
      if (review === 'CHANGES_REQUESTED') hasHardFailure = true;
      else hasWaitOrBlock = true;
      blockers.push(`GitHub PR reviewDecision is ${review}; resolve required reviews before shipping.`);
    }
    if (livePrReport.flaky_reruns.length > 0) {
      warnings.push(`CI_FLAKE_RERUN_DETECTED: failure followed by success for [${livePrReport.flaky_reruns.join(', ')}]; ambiguous attempts stay separate.`);
    }
  }

  // CI check & Forge availability honesty (E10, E26, E07/E32 SHA freshness)
  const requireChecks = resolvedContract?.verification?.require_ci === true;
  const effectiveRequireCi =
    Boolean(requireCi) ||
    ciLoaded.ciData !== null ||
    isNonEmptyString(ciPath) ||
    Boolean(pr !== null && pr !== undefined && String(pr).trim() !== '') ||
    requireChecks;
  // A file may supplement a live probe, never replace or certify it.
  const reports = livePrReport ? [liveCiData] : [];
  if (!livePrReport || ciData != null || isNonEmptyString(ciPath)) reports.push(ciLoaded.ciData);
  const evaluations = reports.map((data) => evaluateCiStatus(data, { expectedSha: resolvedPrSha, requireChecks }));
  const ciEval = evaluations.find((e) => e.ci_status === 'fail')
    ?? evaluations.find((e) => e.ci_status === 'unavailable')
    ?? evaluations.find((e) => e.ci_status === 'pending')
    ?? evaluations[0];
  let ciStatus = ciEval.ci_status;
  const ciPassed = ciEval.ci_passed;
  if (ciStatus === 'fail') {
    hasHardFailure = true;
    blockers.push(...ciEval.blockers);
  } else if (ciStatus === 'pending') {
    hasWaitOrBlock = true;
    blockers.push(...ciEval.blockers);
  } else if (ciStatus === 'unavailable') {
    if (effectiveRequireCi) {
      hasWaitOrBlock = true;
      blockers.push(
        ...(ciEval.blockers.length > 0
          ? ciEval.blockers
          : [
              hasRemote
                ? 'Blocked (E10): no --ci report provided and live forge CI polling is unavailable in offline mode.'
                : 'Blocked (E10): no git remote/forge configured and no --ci report provided; CI status is unavailable.',
            ]),
      );
    } else {
      ciStatus = 'skipped-local';
    }
  }

  let exitCode = 0;
  let status = 'READY';
  let ready = true;
  let blocked = false;

  if (hasHardFailure) {
    exitCode = 1;
    status = 'FAILED';
    ready = false;
    blocked = false;
  } else if (hasWaitOrBlock) {
    exitCode = 2;
    status = 'BLOCKED';
    ready = false;
    blocked = true;
  }

  return {
    ok: ready,
    status,
    ready,
    blocked,
    waiting: ciStatus === 'pending',
    exitCode,
    requested_endpoint: requestedEndpoint,
    allowed_endpoint: allowedEndpoint,
    authority_ok: authorityOk,
    head_fresh: headFresh,
    trunk_drift: trunkDrift,
    ...(mergedIntoTrunk ? { merged_into_trunk: true } : {}),
    trunk_commits_ahead: trunkCommitsAhead,
    rebase_impact: rebaseImpact,
    overlapping_files: overlappingFiles,
    rebase_escalation: rebaseEscalation,
    ...(livePrReport ? { live_pr: livePrReport } : {}),
    trunk,
    pr_head: resolvedPrSha,
    repo_head: repoHead,
    has_remote: hasRemote,
    ci_passed: ciPassed,
    ci_status: ciStatus,
    ci_checks: evaluations.flatMap((e) => e.checks),
    ...(evaluations.some((e) => e.ci_sha_fresh !== undefined)
      ? { ci_sha_fresh: !evaluations.some((e) => e.ci_sha_fresh === false) } : {}),
    receipt_valid: receiptValid,
    receipt_fresh: receiptFresh,
    self_approval: selfApproval,
    blockers,
    warnings,
  };
}

export function babysitPR(options = {}) {
  const integration = checkIntegration(options);
  let action = 'ready-to-proceed';
  if (!integration.authority_ok) {
    action = 'stop-at-authority';
  } else if (integration.self_approval) {
    action = 'independent-verification-required';
  } else if (integration.ci_status === 'fail') {
    action = 'fix-ci';
  } else if (integration.trunk_drift || !integration.head_fresh) {
    action = 'rebase-and-reverify';
  } else if (integration.ci_status === 'pending') {
    action = 'wait-for-ci';
  } else if (integration.blocked || !integration.ready) {
    action = 'resolve-blocker';
  }

  return {
    ...integration,
    action,
    integration,
  };
}

export function shipPR(options = {}) {
  const endpoint = options.endpoint || 'merged';
  const res = babysitPR({ ...options, endpoint });
  return {
    ...res,
    shipped: false,
    ship_ready: res.ready,
  };
}
