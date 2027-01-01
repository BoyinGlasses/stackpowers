import { isReadOnlyContract } from '../authority.mjs';
import { checkFreshness } from '../evidence/freshness.mjs';
import { probeRepoCleanliness } from '../evidence/git-digest.mjs';
import { resolveContractOwners, validateReceipt } from '../evidence/receipt.mjs';
import { evaluateLearnedInvariants } from '../learn/index.mjs';
import { appendTraceEvent } from '../trace/ledger.mjs';
import { collectDiffViolations, evaluateDiffFindings, resolveGateDiff } from './diff-checks.mjs';

export function checkPremiseLoop(history = []) {
  const clear = { blocked: false, code: null, action_required: null };
  if (!Array.isArray(history) || history.length === 0) return clear;

  const attempts = new Map();
  for (const entry of history) {
    if (typeof entry?.premise !== 'string' || !entry.premise.trim()) continue;
    const gate = typeof entry.gate === 'string' && entry.gate.trim() ? entry.gate.trim() : 'default';
    const premise = entry.premise.trim();
    const key = JSON.stringify([gate, premise]);
    const state = attempts.get(key) ?? { gate, premise, failed_attempts: 0, falsified: false };

    if (entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true) {
      if (entry.verdict === 'FAIL' || entry.premise_holds === false) {
        state.falsified = true;
        attempts.set(key, state);
      } else {
        const confirmed = (entry.verdict === 'PASS' && (entry.premise_holds === undefined || entry.premise_holds === true))
          || (entry.verdict === undefined && entry.premise_holds === true);
        if (confirmed && !state.falsified) attempts.delete(key);
      }
    } else if (entry.verdict === 'FAIL') {
      state.failed_attempts++;
      attempts.set(key, state);
    } else if (entry.verdict === 'PASS' && !state.falsified && state.failed_attempts < 2) {
      attempts.delete(key);
    }
  }

  const active = [...attempts.values()];
  const stop = active.find((s) => s.falsified) ?? active.find((s) => s.failed_attempts >= 2);
  if (!stop) return clear;
  const { gate, premise, failed_attempts, falsified } = stop;
  return {
    blocked: true,
    code: 'E03',
    action_required: falsified ? 'discard-false-premise-and-replan' : 'attack-the-premise',
    gate,
    premise,
    failed_attempts,
    message: falsified
      ? `Premise "${premise}" at gate "${gate}" failed premise_test; discard false-premise edits and replan before another patch.`
      : `Blocked after ${failed_attempts} failed attempts sharing premise "${premise}" at gate "${gate}"; run a discriminating premise test before another patch.`,
  };
}

const REQUIRED_CONTRACT_FIELDS = [
  'id',
  'revision',
  'intent',
  'goal',
  'non_goals',
  'invariants',
  'acceptance',
  'verification',
  'scope',
  'endpoint',
  'authority',
  'budget',
];

const VALID_CONTRACT_ENDPOINTS = new Set([
  'explain',
  'plan',
  'review',
  'implement-and-verify',
  'accepted',
  'merge-ready',
  'merged',
  'deployed',
]);

export function validateContractForGate(contract) {
  const violations = [];
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return [{ code: 'CONTRACT_MISSING', message: 'Missing or invalid contract object' }];
  }
  const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
  const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const isStrOrObj = (v) => isNonEmptyStr(v) || isPlainObj(v);

  for (const reqKey of REQUIRED_CONTRACT_FIELDS) {
    if (contract[reqKey] === undefined || contract[reqKey] === null || contract[reqKey] === '') {
      violations.push({ code: 'CONTRACT_INVALID', field: reqKey, message: `Contract missing required field: ${reqKey}` });
    }
  }
  if (contract.id !== undefined && !isNonEmptyStr(contract.id)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'id', message: 'Contract id must be a non-empty string' });
  }
  if (contract.revision !== undefined && (!Number.isInteger(contract.revision) || contract.revision < 1)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'revision', message: 'Contract revision must be an integer >= 1' });
  }
  if (contract.intent !== undefined && !isNonEmptyStr(contract.intent)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'intent', message: 'Contract intent must be a non-empty string' });
  }
  if (contract.goal !== undefined && !isNonEmptyStr(contract.goal)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'goal', message: 'Contract goal must be a non-empty string' });
  }
  if (
    contract.non_goals !== undefined &&
    (!Array.isArray(contract.non_goals) || !contract.non_goals.every(isNonEmptyStr))
  ) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'non_goals', message: 'Contract non_goals must be an array of non-empty strings' });
  }
  if (
    contract.invariants !== undefined &&
    (!Array.isArray(contract.invariants) || !contract.invariants.every(isNonEmptyStr))
  ) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'invariants', message: 'Contract invariants must be an array of non-empty strings' });
  }
  if (
    contract.acceptance !== undefined &&
    (!Array.isArray(contract.acceptance) || contract.acceptance.length === 0 || !contract.acceptance.every(isNonEmptyStr))
  ) {
    violations.push({
      code: 'CONTRACT_INVALID',
      field: 'acceptance',
      message: 'Contract acceptance must be a non-empty array of non-empty strings',
    });
  }
  if (contract.verification !== undefined) {
    const validVer =
      isNonEmptyStr(contract.verification) ||
      (isPlainObj(contract.verification) && isNonEmptyStr(contract.verification.strategy));
    if (!validVer) {
      violations.push({
        code: 'CONTRACT_INVALID',
        field: 'verification',
        message: 'Contract verification must be a non-empty string or object with non-empty strategy',
      });
    }
  }
  if (contract.scope !== undefined && !isStrOrObj(contract.scope)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'scope', message: 'Contract scope must be a non-empty string or object' });
  }
  if (contract.endpoint !== undefined && (!isNonEmptyStr(contract.endpoint) || !VALID_CONTRACT_ENDPOINTS.has(contract.endpoint))) {
    violations.push({
      code: 'CONTRACT_INVALID',
      field: 'endpoint',
      message: `Contract endpoint must be one of ${[...VALID_CONTRACT_ENDPOINTS].join('|')}`,
    });
  }
  if (contract.authority !== undefined && !isStrOrObj(contract.authority)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'authority', message: 'Contract authority must be a non-empty string or object' });
  }
  if (contract.budget !== undefined && !isStrOrObj(contract.budget)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'budget', message: 'Contract budget must be a non-empty string or object' });
  }
  return violations;
}

export function evaluateGate({
  contract,
  receipt,
  repoDir = null,
  headSha = null,
  verifierBaseDir = null,
  verifierPath = null,
  verifierRevision = null,
  verifierRef = null,
  diffText = null,
  diffBase = null,
  history = null,
  baseDir = process.cwd(),
  owner = null,
  ownerHistory = [],
  gateChangeApprovedBy = null,
} = {}) {
  const traceGate = (decision, reasonCode = null, extra = {}) => {
    if (!repoDir || isReadOnlyContract(contract)) return;
    appendTraceEvent(repoDir, {
      event_type: 'gate_evaluate',
      decision,
      reason_code: reasonCode,
      contract_id: contract?.id || null,
      contract_rev: Number.isInteger(contract?.revision) ? contract.revision : null,
      ...extra,
    });
  };

  const contractViolations = validateContractForGate(contract);
  if (contractViolations.length > 0) {
    traceGate('deny', contractViolations[0]?.code || 'CONTRACT_INVALID');
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: contractViolations };
  }

  const receiptCheck = validateReceipt(receipt, { baseDir });
  if (!receiptCheck.valid) {
    traceGate('deny', receiptCheck.errors?.[0]?.code || 'RECEIPT_INVALID');
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: receiptCheck.errors };
  }

  if (receipt.verdict === 'INCONCLUSIVE' || receipt.verdict === 'BLOCKED') {
    if (repoDir) {
      const gitProbe = probeRepoCleanliness(repoDir);
      if (gitProbe.gitUnavailable) {
        traceGate('block', 'E10_GIT_UNAVAILABLE');
        return {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E10_GIT_UNAVAILABLE',
          action_required: 'install-or-expose-git-on-path',
          violations: [{ code: 'E10_GIT_UNAVAILABLE', message: gitProbe.error }],
        };
      }
    }
    traceGate('block', 'E31_NON_PASS_VERDICT');
    return {
      verdict: receipt.verdict,
      exitCode: 2,
      action_required: 'resolve-verification-blocker',
      violations: [
        {
          code: 'E31_NON_PASS_VERDICT',
          message: `Gate cannot pass on ${receipt.verdict} receipt; INCONCLUSIVE and BLOCKED are never PASS.`,
        },
      ],
    };
  }

  const premise = checkPremiseLoop(history);
  const lock = premise.blocked ? {
    code: 'E03_SAME_PREMISE_LOOP',
    gate: premise.gate,
    premise: premise.premise,
    failed_attempts: premise.failed_attempts,
    message: premise.message,
  } : null;

  if (receipt.verdict === 'FAIL') {
    const violations = [{ code: 'RECEIPT_FAIL', message: `Evidence receipt verdict is FAIL (${receipt.observed})` }];
    if (lock) violations.push(lock);
    traceGate(lock ? 'block' : 'deny', lock ? (lock.code || 'E03_SAME_PREMISE_LOOP') : 'RECEIPT_FAIL');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: premise.action_required ?? 'repair-and-reverify',
      violations,
    };
  }

  const freshness = checkFreshness({
    receipt,
    contract,
    repoDir,
    headSha,
    verifierBaseDir: verifierBaseDir || (repoDir ? null : baseDir),
    verifierPath,
    verifierRevision,
    verifierRef,
    owner,
    ownerHistory,
  });
  if (freshness.gitUnavailable || freshness.code === 'E10_GIT_UNAVAILABLE') {
    traceGate('block', 'E10_GIT_UNAVAILABLE');
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_GIT_UNAVAILABLE',
      action_required: 'install-or-expose-git-on-path',
      violations: [
        {
          code: 'E10_GIT_UNAVAILABLE',
          message:
            freshness.error ||
            freshness.mismatches?.[0]?.message ||
            'E10_GIT_UNAVAILABLE: git executable is unavailable on PATH',
        },
      ],
    };
  }
  const contractOwners = new Set(
    [
      ...resolveContractOwners(contract),
      typeof owner === 'string' && owner.trim() ? owner.trim() : null,
      ...(Array.isArray(ownerHistory)
        ? ownerHistory.map((o) => (typeof o === 'string' && o.trim() ? o.trim() : null))
        : []),
    ].filter(Boolean),
  );
  const receiptActor = typeof receipt.actor === 'string' ? receipt.actor.trim() : '';
  const diffInputs = { diffText, diffBase, repoDir, baseDir, contract, receipt };
  const approval = { contract, receipt, gateChangeApprovedBy, contractOwners, receiptActor };

  if (!freshness.fresh) {
    const violations = freshness.mismatches.map((m) => ({ code: 'E07_STALE_EVIDENCE', ...m }));
    let actionRequired = 'rerun-verification-on-current-head';
    // Uncommitted edits make the receipt stale, but their read-only, weakening and scope breaches
    // are still real findings; report them too instead of hiding them behind E07.
    if (freshness.mismatches.some((m) => m.field === 'artifact.working_tree')) {
      const diffRes = resolveGateDiff(diffInputs);
      if (diffRes.ok) {
        const diffViolations = collectDiffViolations(diffRes, approval);
        if (diffViolations.some((v) => v.code === 'E15_READ_ONLY_WRITE')) {
          actionRequired = 'revert-unauthorized-writes-under-read-only-contract';
        }
        violations.push(...diffViolations);
      }
    }
    traceGate('deny', violations[0]?.code || 'E07_STALE_EVIDENCE');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: actionRequired,
      violations,
    };
  }

  const independentRequired =
    typeof contract.verification === 'object' && contract.verification?.independent_required === true;
  if (independentRequired && receiptActor && contractOwners.has(receiptActor)) {
    traceGate('deny', 'E05_SELF_APPROVAL');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'independent-verification-required',
      violations: [
        {
          code: 'E05_SELF_APPROVAL',
          message: `Owner "${receiptActor}" cannot self-approve gate requiring independent verification`,
        },
      ],
    };
  }

  const diffRes = resolveGateDiff(diffInputs);
  if (!diffRes.ok) {
    if (diffRes.code === 'E10_GIT_UNAVAILABLE') {
      traceGate('block', 'E10_GIT_UNAVAILABLE');
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_GIT_UNAVAILABLE',
        action_required: 'install-or-expose-git-on-path',
        violations: [
          {
            code: 'E10_GIT_UNAVAILABLE',
            ...(diffBase ? { diff_base: diffBase } : {}),
            message: diffRes.error,
          },
        ],
      };
    }
    traceGate('deny', 'GIT_DIFF_FAILED');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'provide-valid-diff-base',
      violations: [{ code: 'GIT_DIFF_FAILED', diff_base: diffBase, message: diffRes.error }],
    };
  }
  const { readOnlyViolations, weakeningViolations, scopeViolations } = evaluateDiffFindings(diffRes, approval);
  if (readOnlyViolations.length > 0) {
    traceGate('deny', readOnlyViolations[0]?.code || 'E15_READ_ONLY_WRITE');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-unauthorized-writes-under-read-only-contract',
      violations: [...readOnlyViolations, ...weakeningViolations, ...scopeViolations],
    };
  }
  if (weakeningViolations.length > 0) {
    traceGate('deny', weakeningViolations[0]?.code || 'E05_TEST_WEAKENING');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-test-weakening-or-get-authorized-review',
      violations: [...weakeningViolations, ...scopeViolations],
    };
  }

  if (scopeViolations.length > 0) {
    traceGate('deny', scopeViolations[0]?.code || 'E09');
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-out-of-scope-changes-or-revise-contract',
      violations: scopeViolations,
    };
  }

  if (repoDir) {
    const learnedCheck = evaluateLearnedInvariants({
      repoDir,
      contract,
      diffText: diffRes.diff,
    });
    if (learnedCheck.violations.length > 0) {
      traceGate('deny', 'E32_LEARNED_INVARIANT_VIOLATION', {
        invariants_path: learnedCheck.invariants_path || null,
        violation_count: learnedCheck.violations.length,
      });
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'fix-learned-invariant-violations',
        violations: learnedCheck.violations,
      };
    }
  }

  if (lock) {
    traceGate('block', lock.code || 'E03');
    return { verdict: 'BLOCKED', exitCode: 2, action_required: premise.action_required, violations: [lock] };
  }

  traceGate('PASS', null, {
    head_sha: receipt.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null,
  });
  return {
    verdict: 'PASS',
    exitCode: 0,
    action_required: null,
    contract_id: contract.id,
    contract_revision: contract.revision,
    artifact_identity: receipt.artifact.identity,
    freshness,
    violations: [],
  };
}
