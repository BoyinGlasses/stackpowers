import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract, resolveAuthority } from './authority.mjs';
import {
  checkFreshness,
  isIgnorableUntrackedStateLine,
  probeRepoCleanliness,
  resolveContractOwners,
  validateReceipt,
} from './evidence.mjs';
import {
  buildUntrackedDiffs,
  detectSurfaceWeakening,
  isExemptStatePath,
  normalizePosix,
  parseUnifiedDiff,
  pathMatchesAllowed,
  resolveContractBaseSha,
  resolveGitWorktreeRoot,
} from './diff-core.mjs';

export function detectTestWeakening(diffText = '', { repoDir = null, headRef = null } = {}) {
  return detectSurfaceWeakening(diffText, { repoDir, headRef });
}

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
      // A successful retry can end a streak, but cannot substitute for a required premise test.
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

function canonicalRealPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function isRepoSubdir(resolvedRepo, gitRoot) {
  if (!gitRoot) return false;
  const a = canonicalRealPath(resolvedRepo);
  const b = canonicalRealPath(gitRoot);
  return process.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b;
}

function resolveValidCommitSha(repoDir, ref) {
  if (typeof ref !== 'string') return null;
  const clean = ref.trim();
  if (!clean || clean.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', '--quiet', `${clean}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function appendUntrackedStateDiff(resolved, gitRoot, inSubdir, existingDiff) {
  const untrackedDiff = buildUntrackedDiffs(resolved, existingDiff);
  const ignorableUntracked = new Set();
  if (!untrackedDiff) {
    return { diff: existingDiff, ignorableUntracked };
  }
  for (const f of parseUnifiedDiff(untrackedDiff)) {
    const norm = normalizePosix(f.file);
    if (!norm) continue;
    const relForGit =
      inSubdir && gitRoot ? normalizePosix(path.relative(gitRoot, path.join(resolved, norm))) : norm;
    if (isIgnorableUntrackedStateLine(`?? ${relForGit}`, resolved)) {
      ignorableUntracked.add(norm);
    }
  }
  const diff = existingDiff
    ? `${existingDiff.endsWith('\n') ? existingDiff : `${existingDiff}\n`}${untrackedDiff}`
    : untrackedDiff;
  return { diff, ignorableUntracked };
}

function loadDefaultGitDiff(repoDir, contract = null) {
  if (!repoDir) return { diff: '', headRef: null, ignorableUntracked: new Set() };
  const gitState = probeRepoCleanliness(repoDir);
  if (!gitState.isGitRepo) return { diff: '', headRef: null, ignorableUntracked: new Set() };
  const resolved = path.resolve(repoDir);
  const gitRoot = resolveGitWorktreeRoot(resolved);
  const inSubdir = isRepoSubdir(resolved, gitRoot);
  const relArgs = inSubdir ? ['--relative'] : [];
  const pathspecArgs = inSubdir ? ['--', '.'] : ['--'];
  const contractBaseSha = resolveContractBaseSha(resolved, contract?.base_sha);
  const hasDeniedPaths =
    Array.isArray(contract?.scope?.denied_paths) &&
    contract.scope.denied_paths.some((p) => typeof p === 'string' && p.trim());

  if (gitState.dirty) {
    const diffTarget = contractBaseSha || 'HEAD';
    try {
      const trackedDiff = execFileSync(
        'git',
        ['-C', resolved, '-c', 'core.quotePath=false', 'diff', '--find-renames', ...relArgs, diffTarget, ...pathspecArgs],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
      );
      const { diff, ignorableUntracked } = appendUntrackedStateDiff(resolved, gitRoot, inSubdir, trackedDiff);
      return { diff, headRef: null, ignorableUntracked };
    } catch {
      return { diff: '', headRef: null, ignorableUntracked: new Set() };
    }
  }

  let commitDiff = '';
  let headRef = null;
  if (contractBaseSha) {
    if (gitState.head && contractBaseSha.toLowerCase() === gitState.head.toLowerCase()) {
      headRef = 'HEAD';
    } else {
      try {
        commitDiff = execFileSync(
          'git',
          [
            '-C',
            resolved,
            '-c',
            'core.quotePath=false',
            'diff',
            '--find-renames',
            ...relArgs,
            `${contractBaseSha}..HEAD`,
            ...pathspecArgs,
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
        );
        headRef = 'HEAD';
      } catch {
        commitDiff = '';
        headRef = null;
      }
    }
  } else if (resolveValidCommitSha(resolved, 'HEAD~1')) {
    try {
      commitDiff = execFileSync(
        'git',
        ['-C', resolved, '-c', 'core.quotePath=false', 'diff', '--find-renames', ...relArgs, 'HEAD~1..HEAD', ...pathspecArgs],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
      );
      headRef = 'HEAD';
    } catch {
      commitDiff = '';
      headRef = null;
    }
  }

  if (hasDeniedPaths) {
    const { diff, ignorableUntracked } = appendUntrackedStateDiff(resolved, gitRoot, inSubdir, commitDiff);
    return { diff, headRef, ignorableUntracked };
  }
  return { diff: commitDiff, headRef, ignorableUntracked: new Set() };
}

function evaluateDiffScopeViolations(diffText, contract, ignorableUntracked = null) {
  const hasAllowedPaths = Array.isArray(contract?.scope?.allowed_paths);
  const deniedPaths = Array.isArray(contract?.scope?.denied_paths)
    ? contract.scope.denied_paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
    : [];
  if (!hasAllowedPaths && deniedPaths.length === 0) return [];
  if (!diffText || !diffText.trim()) return [];

  const allowedPaths = hasAllowedPaths ? contract.scope.allowed_paths : [];
  const normalizedDenied = deniedPaths.map((p) => p.replace(/^!/, '').trim()).filter(Boolean);
  const parsedFiles = parseUnifiedDiff(diffText);
  const violations = [];
  const seen = new Set();

  for (const f of parsedFiles) {
    const candidates = new Set();
    for (const raw of [f.file, f.oldFile, f.newFile, f.renameFrom, f.renameTo]) {
      const norm = normalizePosix(raw);
      if (norm && norm !== '/dev/null') candidates.add(norm);
    }
    for (const rel of candidates) {
      if (normalizedDenied.length > 0 && pathMatchesAllowed(rel, normalizedDenied)) {
        const key = `DENIED_PATH:${rel}`;
        if (!seen.has(key)) {
          seen.add(key);
          violations.push({
            code: 'E09_OUT_OF_SCOPE_PATH',
            type: 'DENIED_PATH',
            file: rel,
            message: `Changed file "${rel}" is denied by contract scope.denied_paths`,
          });
        }
        continue;
      }
      if (ignorableUntracked?.has(rel)) continue;
      if (isExemptStatePath(rel, contract)) continue;
      if (hasAllowedPaths && !pathMatchesAllowed(rel, allowedPaths, { deniedPatterns: deniedPaths })) {
        const key = `OUT_OF_SCOPE_PATH:${rel}`;
        if (!seen.has(key)) {
          seen.add(key);
          violations.push({
            code: 'E09_OUT_OF_SCOPE_PATH',
            type: 'OUT_OF_SCOPE_PATH',
            file: rel,
            message: `Changed file "${rel}" is outside contract scope.allowed_paths`,
          });
        }
      }
    }
  }
  return violations;
}

function evaluateReadOnlyViolations(diffText, contract, ignorableUntracked = null) {
  if (!isReadOnlyContract(contract)) return [];
  if (!diffText || !diffText.trim()) return [];
  const authRes = resolveAuthority({ contract });
  const authDesc =
    typeof contract?.authority === 'string'
      ? `"${contract.authority}"`
      : !authRes.ok
        ? `invalid (${authRes.error})`
        : JSON.stringify(contract?.authority ?? null);
  const parsedFiles = parseUnifiedDiff(diffText);
  const violations = [];
  const seen = new Set();

  for (const f of parsedFiles) {
    const candidates = new Set();
    for (const raw of [f.file, f.oldFile, f.newFile, f.renameFrom, f.renameTo]) {
      const norm = normalizePosix(raw);
      if (norm && norm !== '/dev/null') candidates.add(norm);
    }
    for (const rel of candidates) {
      if (ignorableUntracked?.has(rel)) continue;
      if (isExemptStatePath(rel, contract)) continue;
      if (seen.has(rel)) continue;
      seen.add(rel);
      violations.push({
        code: 'E15_READ_ONLY_WRITE',
        type: 'READ_ONLY_VIOLATION',
        file: rel,
        message: `Read-only contract (endpoint="${contract.endpoint}", authority=${authDesc}) forbids edits, but diff modifies "${rel}"`,
      });
    }
  }
  return violations;
}

// One diff source for every gate check: explicit text, an explicit base, or the contract default.
function resolveGateDiff({ diffText, diffBase, repoDir, baseDir, contract }) {
  if (diffText !== null && diffText !== undefined) {
    return { ok: true, diff: diffText, headRef: null, weakeningRepoDir: repoDir || null, ignorableUntracked: null };
  }
  if (diffBase !== null && diffBase !== undefined) {
    const res = loadGitDiff(repoDir || baseDir, diffBase);
    if (!res.ok) return { ok: false, error: res.error };
    const rangeMatch = String(diffBase).trim().match(/\.\.\.?([^\s]*)$/);
    const headRef = rangeMatch ? (rangeMatch[1] ? rangeMatch[1].trim() : 'HEAD') : null;
    return { ok: true, diff: res.diff, headRef, weakeningRepoDir: repoDir || baseDir, ignorableUntracked: null };
  }
  if (repoDir) {
    const auto = loadDefaultGitDiff(repoDir, contract);
    return {
      ok: true,
      diff: auto.diff,
      headRef: auto.headRef,
      weakeningRepoDir: repoDir,
      ignorableUntracked: auto.ignorableUntracked,
    };
  }
  return { ok: true, diff: '', headRef: null, weakeningRepoDir: null, ignorableUntracked: null };
}

// E15 read-only, E05 weakening (unless independently approved) and E09 scope findings for one resolved diff.
function evaluateDiffFindings(diffRes, { contract, receipt, gateChangeApprovedBy, contractOwners, receiptActor }) {
  const readOnlyViolations = evaluateReadOnlyViolations(diffRes.diff, contract, diffRes.ignorableUntracked);
  const weakening = detectTestWeakening(diffRes.diff, { repoDir: diffRes.weakeningRepoDir, headRef: diffRes.headRef });
  const scopeViolations = evaluateDiffScopeViolations(diffRes.diff, contract, diffRes.ignorableUntracked);
  let weakeningViolations = [];
  if (weakening.weakened) {
    const allowGateChange =
      typeof contract.authority === 'object' && contract.authority?.allow_gate_change === true;
    const rawApprover = gateChangeApprovedBy || receipt.gate_change_approved_by || null;
    const approver = typeof rawApprover === 'string' ? rawApprover.trim() : '';
    const hasIndependentApproval =
      allowGateChange && approver.length > 0 && !contractOwners.has(approver) && approver !== receiptActor;
    if (!hasIndependentApproval) {
      weakeningViolations = weakening.findings.map((f) => ({ code: 'E05_TEST_WEAKENING', ...f }));
    }
  }
  return { readOnlyViolations, weakeningViolations, scopeViolations };
}

function collectDiffViolations(diffRes, approval) {
  const { readOnlyViolations, weakeningViolations, scopeViolations } = evaluateDiffFindings(diffRes, approval);
  return [...readOnlyViolations, ...weakeningViolations, ...scopeViolations];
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
  const diffInputs = { diffText, diffBase, repoDir, baseDir, contract };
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
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'provide-valid-diff-base',
      violations: [{ code: 'GIT_DIFF_FAILED', diff_base: diffBase, message: diffRes.error }],
    };
  }
  const { readOnlyViolations, weakeningViolations, scopeViolations } = evaluateDiffFindings(diffRes, approval);
  if (readOnlyViolations.length > 0) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-unauthorized-writes-under-read-only-contract',
      violations: [...readOnlyViolations, ...weakeningViolations, ...scopeViolations],
    };
  }
  if (weakeningViolations.length > 0) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-test-weakening-or-get-authorized-review',
      violations: [...weakeningViolations, ...scopeViolations],
    };
  }

  if (scopeViolations.length > 0) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-out-of-scope-changes-or-revise-contract',
      violations: scopeViolations,
    };
  }

  if (lock) {
    return { verdict: 'BLOCKED', exitCode: 2, action_required: premise.action_required, violations: [lock] };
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
