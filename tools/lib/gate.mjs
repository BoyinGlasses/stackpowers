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
  isDeferredWorkPath,
  isExemptStatePath,
  normalizePosix,
  parseUnifiedDiff,
  pathMatchesAllowed,
  resolveContractBaseSha,
  resolveGitWorktreeRoot,
} from './diff-core.mjs';
import { declaredSurfaces, surfaceContract } from './verifier-runner.mjs';
import { appendTraceEvent } from './trace-ledger.mjs';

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

const READ_ONLY_RECEIPT_RE = /^\.stackpowers\/(?:.+\/)?(?:receipt|evidence)[^/]*\.json$/i;
const READ_ONLY_ARTIFACT_DATA_RE = /^\.stackpowers\/.+\.(?:jsonl?|diff|patch|log|txt|md|ya?ml|tsv)$/i;
const READ_ONLY_DISALLOWED_ARTIFACT_RE = /^\.stackpowers\/(?:deferred-work\.md|checkpoint\.[^/]+|task-graph\.json)$/i;

function matchesSuppliedReceipt(filePath, receipt) {
  if (!receipt || typeof receipt !== 'object') return false;
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Boolean(
      parsed &&
      typeof parsed === 'object' &&
      parsed.contract_id === receipt.contract_id &&
      parsed.contract_revision === receipt.contract_revision &&
      parsed.verdict === receipt.verdict &&
      parsed.command === receipt.command &&
      parsed.actor === receipt.actor &&
      parsed.artifact?.identity === receipt.artifact?.identity,
    );
  } catch {
    return false;
  }
}

function isAllowedReadOnlyUntrackedFile(norm, resolvedRepo, receipt) {
  const lower = norm.toLowerCase();
  if (lower === '.stackpowers/contract.json') return true;
  if (isDeferredWorkPath(norm) || READ_ONLY_DISALLOWED_ARTIFACT_RE.test(lower)) return false;
  if (READ_ONLY_RECEIPT_RE.test(lower) && matchesSuppliedReceipt(path.join(resolvedRepo, norm), receipt)) {
    return true;
  }
  if (Array.isArray(receipt?.artifacts) && READ_ONLY_ARTIFACT_DATA_RE.test(lower)) {
    for (const art of receipt.artifacts) {
      if (typeof art !== 'string' || !art.trim()) continue;
      const normArt = normalizePosix(art.trim());
      if (process.platform === 'win32' ? normArt.toLowerCase() === lower : normArt === norm) {
        return true;
      }
    }
  }
  return false;
}

function appendUntrackedStateDiff(resolved, gitRoot, inSubdir, existingDiff, { readOnly = false, receipt = null } = {}) {
  const untrackedDiff = buildUntrackedDiffs(resolved, existingDiff);
  const ignorableUntracked = new Set();
  const readOnlyAllowedUntracked = new Set();
  if (!untrackedDiff) {
    return { diff: existingDiff, ignorableUntracked, readOnlyAllowedUntracked };
  }
  for (const f of parseUnifiedDiff(untrackedDiff)) {
    const norm = normalizePosix(f.file);
    if (!norm) continue;
    const relForGit =
      inSubdir && gitRoot ? normalizePosix(path.relative(gitRoot, path.join(resolved, norm))) : norm;
    if (isIgnorableUntrackedStateLine(`?? ${relForGit}`, resolved)) {
      ignorableUntracked.add(norm);
    }
    if (readOnly && isAllowedReadOnlyUntrackedFile(norm, resolved, receipt)) {
      readOnlyAllowedUntracked.add(norm);
    }
  }
  const diff = existingDiff
    ? `${existingDiff.endsWith('\n') ? existingDiff : `${existingDiff}\n`}${untrackedDiff}`
    : untrackedDiff;
  return { diff, ignorableUntracked, readOnlyAllowedUntracked };
}

function loadDefaultGitDiff(repoDir, contract = null, receipt = null) {
  const empty = { diff: '', headRef: null, ignorableUntracked: new Set(), readOnlyAllowedUntracked: new Set() };
  if (!repoDir) return empty;
  const gitState = probeRepoCleanliness(repoDir);
  if (!gitState.isGitRepo) return empty;
  const resolved = path.resolve(repoDir);
  const gitRoot = resolveGitWorktreeRoot(resolved);
  const inSubdir = isRepoSubdir(resolved, gitRoot);
  const relArgs = inSubdir ? ['--relative'] : [];
  const pathspecArgs = inSubdir ? ['--', '.'] : ['--'];
  const contractBaseSha = resolveContractBaseSha(resolved, contract?.base_sha);
  const readOnly = isReadOnlyContract(contract);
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
      const { diff, ignorableUntracked, readOnlyAllowedUntracked } = appendUntrackedStateDiff(
        resolved,
        gitRoot,
        inSubdir,
        trackedDiff,
        { readOnly, receipt },
      );
      return { diff, headRef: null, ignorableUntracked, readOnlyAllowedUntracked };
    } catch {
      return empty;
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

  if (readOnly || hasDeniedPaths) {
    const { diff, ignorableUntracked, readOnlyAllowedUntracked } = appendUntrackedStateDiff(
      resolved,
      gitRoot,
      inSubdir,
      commitDiff,
      { readOnly, receipt },
    );
    return { diff, headRef, ignorableUntracked, readOnlyAllowedUntracked };
  }
  return { diff: commitDiff, headRef, ignorableUntracked: new Set(), readOnlyAllowedUntracked: new Set() };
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

function evaluateReadOnlyViolations(diffText, contract, readOnlyAllowedUntracked = null) {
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
      if (readOnlyAllowedUntracked?.has(rel)) continue;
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
function resolveGateDiff({ diffText, diffBase, repoDir, baseDir, contract, receipt }) {
  if (diffText !== null && diffText !== undefined) {
    return {
      ok: true,
      diff: diffText,
      headRef: null,
      weakeningRepoDir: repoDir || null,
      ignorableUntracked: null,
      readOnlyAllowedUntracked: null,
    };
  }
  if (diffBase !== null && diffBase !== undefined) {
    const res = loadGitDiff(repoDir || baseDir, diffBase);
    if (!res.ok) return { ok: false, error: res.error };
    const rangeMatch = String(diffBase).trim().match(/\.\.\.?([^\s]*)$/);
    const headRef = rangeMatch ? (rangeMatch[1] ? rangeMatch[1].trim() : 'HEAD') : null;
    return {
      ok: true,
      diff: res.diff,
      headRef,
      weakeningRepoDir: repoDir || baseDir,
      ignorableUntracked: null,
      readOnlyAllowedUntracked: null,
    };
  }
  if (repoDir) {
    const auto = loadDefaultGitDiff(repoDir, contract, receipt);
    return {
      ok: true,
      diff: auto.diff,
      headRef: auto.headRef,
      weakeningRepoDir: repoDir,
      ignorableUntracked: auto.ignorableUntracked,
      readOnlyAllowedUntracked: auto.readOnlyAllowedUntracked,
    };
  }
  return {
    ok: true,
    diff: '',
    headRef: null,
    weakeningRepoDir: null,
    ignorableUntracked: null,
    readOnlyAllowedUntracked: null,
  };
}

// E15 read-only, E05 weakening (unless independently approved) and E09 scope findings for one resolved diff.
function evaluateDiffFindings(diffRes, { contract, receipt, gateChangeApprovedBy, contractOwners, receiptActor }) {
  const readOnlyViolations = evaluateReadOnlyViolations(diffRes.diff, contract, diffRes.readOnlyAllowedUntracked);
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
    if (repoDir && !isReadOnlyContract(contract)) {
      appendTraceEvent(repoDir, {
        event_type: 'gate_evaluate',
        decision: 'deny',
        reason_code: scopeViolations[0]?.code || 'E09',
        contract_id: contract.id || null,
        contract_rev: Number.isInteger(contract.revision) ? contract.revision : null,
      });
    }
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'revert-out-of-scope-changes-or-revise-contract',
      violations: scopeViolations,
    };
  }

  if (lock) {
    if (repoDir && !isReadOnlyContract(contract)) {
      appendTraceEvent(repoDir, {
        event_type: 'gate_evaluate',
        decision: 'block',
        reason_code: lock.code || 'E03',
        contract_id: contract.id || null,
        contract_rev: Number.isInteger(contract.revision) ? contract.revision : null,
      });
    }
    return { verdict: 'BLOCKED', exitCode: 2, action_required: premise.action_required, violations: [lock] };
  }

  if (repoDir && !isReadOnlyContract(contract)) {
    appendTraceEvent(repoDir, {
      event_type: 'gate_evaluate',
      decision: 'PASS',
      contract_id: contract.id || null,
      contract_rev: Number.isInteger(contract.revision) ? contract.revision : null,
      head_sha: receipt.artifact?.kind === 'git-commit' ? receipt.artifact.identity : null,
    });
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

function isRegularNonSymlinkDir(dirPath) {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
}

function listRegularReceiptFiles(dirPath, matcher) {
  if (!isRegularNonSymlinkDir(dirPath)) return [];
  const files = [];
  for (const name of fs.readdirSync(dirPath).sort()) {
    if (!matcher(name)) continue;
    const full = path.join(dirPath, name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      files.push({ path: full, mtimeMs: st.mtimeMs });
    }
  }
  return files;
}

function findLatestRunReceiptFiles(runsDir, { surfacesOnly = false } = {}) {
  if (!isRegularNonSymlinkDir(runsDir)) return [];
  let best = null;
  for (const name of fs.readdirSync(runsDir).sort()) {
    if (name === '.stackpowers') continue;
    const subDir = path.join(runsDir, name);
    if (!isRegularNonSymlinkDir(subDir)) continue;
    let entries = listRegularReceiptFiles(path.join(subDir, 'surfaces'), (f) => f.endsWith('.receipt.json'));
    if (!entries.length && !surfacesOnly) {
      entries = listRegularReceiptFiles(subDir, (f) => f.includes('receipt') && f.endsWith('.json'));
    }
    if (!entries.length) continue;
    const newestMtime = Math.max(...entries.map((e) => e.mtimeMs));
    if (!best || newestMtime > best.newestMtime || (newestMtime === best.newestMtime && name.localeCompare(best.name) > 0)) {
      best = { name, newestMtime, files: entries.map((e) => e.path) };
    }
  }
  return best ? best.files : [];
}

function discoverReceiptFilesInDir(dirPath, allowStackpowersRecurse = true) {
  if (!isRegularNonSymlinkDir(dirPath)) return [];
  // 1. <dir>/surfaces/*.receipt.json
  const fromSurfaces = listRegularReceiptFiles(path.join(dirPath, 'surfaces'), (f) => f.endsWith('.receipt.json'));
  if (fromSurfaces.length) return fromSurfaces.map((e) => e.path);
  // 2. <dir>/*.receipt.json (explicit named surface receipts)
  const fromNamedDirect = listRegularReceiptFiles(dirPath, (f) => f.endsWith('.receipt.json'));
  if (fromNamedDirect.length) return fromNamedDirect.map((e) => e.path);
  // 3. <dir>/runs/<latest-run>/surfaces/*.receipt.json wins over a bare <dir>/receipt.json
  //    so a stale single-driver receipt.json cannot shadow fresh multi-surface runs.
  const runsDir = path.join(dirPath, 'runs');
  const fromRunSurfaces = findLatestRunReceiptFiles(runsDir, { surfacesOnly: true });
  if (fromRunSurfaces.length) return fromRunSurfaces;
  // 4. <dir>/receipt.json or fallback <dir>/runs/<latest-run>/*receipt*.json
  const fromBare = listRegularReceiptFiles(dirPath, (f) => f === 'receipt.json');
  if (fromBare.length) return fromBare.map((e) => e.path);
  const fromRuns = findLatestRunReceiptFiles(runsDir);
  if (fromRuns.length) return fromRuns;
  // 5. <dir>/.stackpowers (recursing with steps 1-4 if present)
  if (allowStackpowersRecurse) {
    const spDir = path.join(dirPath, '.stackpowers');
    if (isRegularNonSymlinkDir(spDir)) {
      const fromSp = discoverReceiptFilesInDir(spDir, false);
      if (fromSp.length) return fromSp;
    }
  }
  // When caller passes a runs/ directory directly (e.g. --receipts .stackpowers/runs)
  if (path.basename(dirPath) === 'runs') {
    return findLatestRunReceiptFiles(dirPath);
  }
  return [];
}

// Load a claim-indexed receipt set from a directory (recursing across surfaces/,
// direct receipts, latest runs/<run>/, or .stackpowers/) or a comma-separated
// list of receipt files. Paths are sorted so input order never changes the result.
export function loadReceiptSet(spec, cwd = process.cwd()) {
  const raw = String(spec ?? '').trim();
  if (!raw) throw new Error('--receipts requires a directory or comma-separated receipt paths');
  const first = path.resolve(cwd, raw);
  let files;
  const firstStat = fs.lstatSync(first, { throwIfNoEntry: false });
  if (!raw.includes(',') && firstStat?.isDirectory() && !firstStat.isSymbolicLink()) {
    files = discoverReceiptFilesInDir(first, true);
  } else {
    files = raw.split(',').map((p) => p.trim()).filter(Boolean).map((p) => path.resolve(cwd, p));
  }
  return [...new Set(files)].sort().map((file) => {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) throw new Error(`Receipt file not found: ${file}`);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing non-regular or symlinked receipt path: ${file}`);
    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`Invalid JSON in receipt file: ${file}`);
    }
    return { path: file, receipt };
  });
}

// Gate a claim-indexed receipt set: every declared surface needs exactly one
// fresh, passing receipt, and all receipts must bind the same artifact and
// contract revision. Each receipt is still judged by evaluateGate on its own.
export function evaluateGateReceipts({ contract, receipts = [], baseDir = null, ...options } = {}) {
  const contractViolations = validateContractForGate(contract);
  if (contractViolations.length > 0) {
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: contractViolations };
  }
  const { surfaces, errors } = declaredSurfaces(contract);
  if (!surfaces.length || errors.length) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'declare-verification-surfaces',
      violations: [{
        code: surfaces.length ? 'E06_INVALID_SURFACES' : 'E06_NO_SURFACES',
        message: surfaces.length ? errors.join('; ') : '--receipts requires contract.verification.surfaces[]',
      }],
    };
  }
  const declared = new Map(surfaces.map((s) => [s.id, s]));
  const groups = new Map();
  const violations = [];
  for (const entry of receipts) {
    const id = entry?.receipt?.surface_id;
    if (!declared.has(id)) {
      violations.push({ code: 'E06_UNDECLARED_SURFACE', surface_id: id ?? null, receipt: entry?.path ?? null,
        message: `Receipt ${entry?.path ?? ''} does not name a declared surface` });
      continue;
    }
    groups.set(id, [...(groups.get(id) || []), entry]);
  }
  const bound = receipts.filter((e) => declared.has(e?.receipt?.surface_id));
  for (const [field, code, read] of [
    ['artifact.identity', 'E07_MIXED_ARTIFACT', (r) => r?.artifact?.identity],
    ['contract_revision', 'E07_MIXED_REVISION', (r) => r?.contract_revision],
  ]) {
    const values = [...new Set(bound.map((e) => JSON.stringify(read(e.receipt) ?? null)))].sort();
    if (values.length > 1) {
      violations.push({ code, field, values: values.map((v) => JSON.parse(v)), message: `Surface receipts disagree on ${field}` });
    }
  }
  const results = [...declared.keys()].sort().map((id) => {
    const entries = groups.get(id) || [];
    if (!entries.length) {
      return {
        surface_id: id,
        verdict: 'UNCOVERED',
        violations: [{ code: 'E06_UNCOVERED_SURFACE', surface_id: id, message: `Declared surface "${id}" has no receipt` }],
      };
    }
    if (entries.length > 1) {
      return { surface_id: id, verdict: 'CONFLICT', receipts: entries.map((e) => e.path).sort(),
        violations: [{ code: 'E06_SURFACE_CONFLICT', message: `Surface ${id} has ${entries.length} receipts; keep one` }] };
    }
    const [entry] = entries;
    const surface = declared.get(id);
    const shown = Array.isArray(entry.receipt?.properties) ? entry.receipt.properties : [];
    const missing = surface.properties.filter((p) => !shown.includes(p));
    const res = evaluateGate({
      ...options,
      contract: surfaceContract(contract, surface),
      receipt: entry.receipt,
      baseDir: baseDir || options.repoDir || path.dirname(path.resolve(entry.path || '.')),
    });
    const extra = missing.length ? [{ code: 'E06_UNCOVERED_PROPERTY', missing, message: `Receipt does not demonstrate ${missing.join(', ')}` }] : [];
    const verdict = res.verdict === 'PASS' && missing.length ? 'UNCOVERED' : res.verdict;
    return { surface_id: id, verdict, receipt: entry.path ?? null, violations: [...res.violations, ...extra] };
  });
  const uncovered = results.filter((r) => r.verdict === 'UNCOVERED' || r.verdict === 'CONFLICT').map((r) => r.surface_id);
  const failed = results.filter((r) => !['PASS', 'UNCOVERED', 'CONFLICT'].includes(r.verdict)).map((r) => r.surface_id);
  const all = [...violations, ...results.flatMap((r) => r.violations.map((v) => ({ surface_id: r.surface_id, ...v })))];
  const softOnly = !violations.length && !uncovered.length && results.every((r) => ['PASS', 'BLOCKED', 'INCONCLUSIVE'].includes(r.verdict));
  const verdict = !all.length && !uncovered.length && !failed.length
    ? 'PASS'
    : softOnly ? (results.some((r) => r.verdict === 'BLOCKED') ? 'BLOCKED' : 'INCONCLUSIVE') : 'FAIL';
  const stale = all.some((v) => String(v.code).startsWith('E07'));
  return {
    verdict,
    exitCode: verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2,
    action_required: verdict === 'PASS' ? null
      : stale ? 'rerun-verification-on-current-head'
        : uncovered.length ? 'verify-uncovered-surfaces' : 'repair-and-reverify-failed-surfaces',
    contract_id: contract.id,
    contract_revision: contract.revision,
    ...(verdict === 'PASS' ? { artifact_identity: bound[0]?.receipt?.artifact?.identity ?? null } : {}),
    uncovered_surfaces: uncovered,
    failed_surfaces: failed,
    surfaces: results,
    violations: all,
  };
}
