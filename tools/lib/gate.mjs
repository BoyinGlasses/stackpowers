import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkFreshness, probeRepoCleanliness, resolveContractOwners, validateReceipt } from './evidence.mjs';
import { detectSurfaceWeakening } from './diff-core.mjs';

export function detectTestWeakening(diffText = '', { repoDir = null, headRef = null } = {}) {
  return detectSurfaceWeakening(diffText, { repoDir, headRef });
}

export function checkPremiseLoop(history = []) {
  if (!Array.isArray(history) || history.length === 0) {
    return { blocked: false, code: null, action_required: null };
  }

  const streakByKey = new Map();
  let lastTrigger = null;
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    const gate = entry.gate || 'default';
    const premise = entry.premise || '';
    if (!premise) continue;
    const key = `${gate}::${premise}`;

    if (entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true) {
      if (entry.verdict === 'PASS' || entry.premise_holds === true) {
        streakByKey.set(key, 0);
        if (lastTrigger && lastTrigger.key === key) lastTrigger = null;
      } else if (entry.verdict === 'FAIL' || entry.premise_holds === false) {
        const failedAttempts = Math.max(streakByKey.get(key) || 0, 2);
        streakByKey.set(key, failedAttempts);
        lastTrigger = {
          key,
          gate,
          premise,
          failed_attempts: failedAttempts,
          action_required: 'discard-false-premise-and-replan',
          premise_falsified: true,
        };
      }
      continue;
    }

    if (entry.verdict === 'FAIL') {
      const next = (streakByKey.get(key) || 0) + 1;
      streakByKey.set(key, next);
      if (next >= 2) {
        const wasFalsified = Boolean(lastTrigger?.key === key && lastTrigger.premise_falsified);
        lastTrigger = {
          key,
          gate,
          premise,
          failed_attempts: next,
          action_required: wasFalsified ? 'discard-false-premise-and-replan' : 'attack-the-premise',
          premise_falsified: wasFalsified,
        };
      }
    } else if (entry.verdict === 'PASS') {
      streakByKey.set(key, 0);
      if (lastTrigger && lastTrigger.key === key) lastTrigger = null;
    }
  }

  if (lastTrigger) {
    return {
      blocked: true,
      code: 'E03',
      action_required: lastTrigger.action_required || 'attack-the-premise',
      gate: lastTrigger.gate,
      premise: lastTrigger.premise,
      failed_attempts: lastTrigger.failed_attempts,
      message: lastTrigger.premise_falsified
        ? `Premise "${lastTrigger.premise}" at gate "${lastTrigger.gate}" failed premise_test; discard false-premise edits and replan before another patch.`
        : `Blocked after ${lastTrigger.failed_attempts} failed attempts sharing premise "${lastTrigger.premise}" at gate "${lastTrigger.gate}"; run a discriminating premise test before another patch.`,
    };
  }

  return { blocked: false, code: null, action_required: null };
}

function loadGitDiff(repoDir, diffBase) {
  if (!diffBase || typeof diffBase !== 'string' || !diffBase.trim()) {
    return { ok: false, diff: '', error: 'Explicit --diff-base must be a non-empty git ref' };
  }
  const ref = diffBase.trim();
  if (ref.startsWith('-')) {
    return { ok: false, diff: '', error: `Invalid --diff-base ref "${ref}": must not start with "-"` };
  }
  if (!repoDir) {
    return { ok: false, diff: '', error: `Cannot run git diff ${ref}: missing repository directory` };
  }
  try {
    const diff = execFileSync('git', ['-C', path.resolve(repoDir), '-c', 'core.quotePath=false', 'diff', ref, '--'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return { ok: true, diff, error: null };
  } catch (err) {
    const detail = (err.stderr ? String(err.stderr).trim() : '') || err.message || 'git diff failed';
    return { ok: false, diff: '', error: `git diff ${ref} failed: ${detail}` };
  }
}

function loadDefaultGitDiff(repoDir) {
  if (!repoDir) return { diff: '', headRef: null };
  const gitState = probeRepoCleanliness(repoDir);
  if (!gitState.isGitRepo) return { diff: '', headRef: null };
  const resolved = path.resolve(repoDir);
  if (gitState.dirty) {
    try {
      const diff = execFileSync(
        'git',
        ['-C', resolved, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD', '--'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
      );
      return { diff, headRef: null };
    } catch {
      return { diff: '', headRef: null };
    }
  }
  try {
    execFileSync('git', ['-C', resolved, 'rev-parse', '--verify', '--quiet', 'HEAD~1'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
  } catch {
    return { diff: '', headRef: null };
  }
  try {
    const diff = execFileSync(
      'git',
      ['-C', resolved, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD~1..HEAD', '--'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
    );
    return { diff, headRef: 'HEAD' };
  } catch {
    return { diff: '', headRef: null };
  }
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

function validateContractForGate(contract) {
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
  verifierPath = null,
  verifierRevision = null,
  diffText = null,
  diffBase = null,
  history = null,
  baseDir = process.cwd(),
  gateChangeApprovedBy = null,
} = {}) {
  const contractViolations = validateContractForGate(contract);
  if (contractViolations.length > 0) {
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: contractViolations };
  }

  const receiptCheck = validateReceipt(receipt, { baseDir });
  if (!receiptCheck.valid) {
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: receiptCheck.errors };
  }

  if (receipt.verdict === 'INCONCLUSIVE' || receipt.verdict === 'BLOCKED') {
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

  if (receipt.verdict === 'FAIL') {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'repair-and-reverify',
      violations: [{ code: 'RECEIPT_FAIL', message: `Evidence receipt verdict is FAIL (${receipt.observed})` }],
    };
  }

  const freshness = checkFreshness({
    receipt,
    contract,
    repoDir,
    headSha,
    verifierPath,
    verifierRevision,
  });
  if (!freshness.fresh) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'rerun-verification-on-current-head',
      violations: freshness.mismatches.map((m) => ({ code: 'E07_STALE_EVIDENCE', ...m })),
    };
  }

  const contractOwners = new Set(resolveContractOwners(contract));
  const receiptActor = typeof receipt.actor === 'string' ? receipt.actor.trim() : '';
  const independentRequired =
    typeof contract.verification === 'object' && contract.verification?.independent_required === true;
  if (independentRequired && receiptActor && contractOwners.has(receiptActor)) {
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

  let resolvedDiff = '';
  let diffHeadRef = null;
  if (diffText !== null && diffText !== undefined) {
    resolvedDiff = diffText;
  } else if (diffBase !== null && diffBase !== undefined) {
    const diffRes = loadGitDiff(repoDir || baseDir, diffBase);
    if (!diffRes.ok) {
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'provide-valid-diff-base',
        violations: [{ code: 'GIT_DIFF_FAILED', diff_base: diffBase, message: diffRes.error }],
      };
    }
    resolvedDiff = diffRes.diff;
    const rangeMatch = String(diffBase).trim().match(/\.\.\.?([^\s]*)$/);
    if (rangeMatch) diffHeadRef = rangeMatch[1] ? rangeMatch[1].trim() : 'HEAD';
  } else if (repoDir) {
    const autoDiff = loadDefaultGitDiff(repoDir);
    resolvedDiff = autoDiff.diff;
    diffHeadRef = autoDiff.headRef;
  }

  const weakeningRepoDir = repoDir || (diffBase !== null && diffBase !== undefined ? baseDir : null);
  const weakening = detectTestWeakening(resolvedDiff, { repoDir: weakeningRepoDir, headRef: diffHeadRef });
  if (weakening.weakened) {
    const allowGateChange =
      typeof contract.authority === 'object' && contract.authority?.allow_gate_change === true;
    const rawApprover = gateChangeApprovedBy || receipt.gate_change_approved_by || null;
    const approver = typeof rawApprover === 'string' ? rawApprover.trim() : '';
    const hasIndependentApproval =
      allowGateChange && approver.length > 0 && !contractOwners.has(approver) && approver !== receiptActor;

    if (!hasIndependentApproval) {
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'revert-test-weakening-or-get-authorized-review',
        violations: weakening.findings.map((f) => ({ code: 'E05_TEST_WEAKENING', ...f })),
      };
    }
  }

  if (history) {
    const premiseCheck = checkPremiseLoop(history);
    if (premiseCheck.blocked) {
      return {
        verdict: 'BLOCKED',
        exitCode: 2,
        action_required: premiseCheck.action_required,
        violations: [
          {
            code: 'E03_SAME_PREMISE_LOOP',
            gate: premiseCheck.gate,
            premise: premiseCheck.premise,
            failed_attempts: premiseCheck.failed_attempts,
            message: premiseCheck.message,
          },
        ],
      };
    }
  }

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
