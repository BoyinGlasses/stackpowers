import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract, resolveAuthority } from '../authority.mjs';
import {
  isGitUnavailableError,
  isIgnorableUntrackedStateLine,
  probeRepoCleanliness,
} from '../evidence/git-digest.mjs';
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
} from '../diff-core.mjs';

export function detectTestWeakening(diffText = '', { repoDir = null, headRef = null } = {}) {
  return detectSurfaceWeakening(diffText, { repoDir, headRef });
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
    if (isGitUnavailableError(err)) {
      return {
        ok: false,
        diff: '',
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_GIT_UNAVAILABLE',
        error: `E10_GIT_UNAVAILABLE: git diff ${ref} failed because git executable is unavailable on PATH (${detail})`,
      };
    }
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
  const empty = { ok: true, diff: '', headRef: null, ignorableUntracked: new Set(), readOnlyAllowedUntracked: new Set() };
  if (!repoDir) return empty;
  const gitState = probeRepoCleanliness(repoDir);
  if (gitState.gitUnavailable) {
    return {
      ...empty,
      ok: false,
      gitUnavailable: true,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E10_GIT_UNAVAILABLE',
      error: gitState.error,
    };
  }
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
      return { ok: true, diff, headRef: null, ignorableUntracked, readOnlyAllowedUntracked };
    } catch (err) {
      if (isGitUnavailableError(err)) {
        return {
          ...empty,
          ok: false,
          gitUnavailable: true,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E10_GIT_UNAVAILABLE',
          error: `E10_GIT_UNAVAILABLE: git diff failed because git executable is unavailable on PATH (${err.message || err})`,
        };
      }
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
      } catch (err) {
        if (isGitUnavailableError(err)) {
          return {
            ...empty,
            ok: false,
            gitUnavailable: true,
            verdict: 'BLOCKED',
            exitCode: 2,
            code: 'E10_GIT_UNAVAILABLE',
            error: `E10_GIT_UNAVAILABLE: git diff failed because git executable is unavailable on PATH (${err.message || err})`,
          };
        }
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
    } catch (err) {
      if (isGitUnavailableError(err)) {
        return {
          ...empty,
          ok: false,
          gitUnavailable: true,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E10_GIT_UNAVAILABLE',
          error: `E10_GIT_UNAVAILABLE: git diff failed because git executable is unavailable on PATH (${err.message || err})`,
        };
      }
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
    return { ok: true, diff, headRef, ignorableUntracked, readOnlyAllowedUntracked };
  }
  return { ok: true, diff: commitDiff, headRef, ignorableUntracked: new Set(), readOnlyAllowedUntracked: new Set() };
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

export function resolveGateDiff({ diffText, diffBase, repoDir, baseDir, contract, receipt }) {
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
    if (!res.ok) {
      return {
        ok: false,
        error: res.error,
        ...(res.code ? { code: res.code } : {}),
        ...(res.verdict ? { verdict: res.verdict } : {}),
        ...(res.exitCode !== undefined ? { exitCode: res.exitCode } : {}),
      };
    }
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
    if (auto.ok === false) {
      return {
        ok: false,
        verdict: auto.verdict || 'BLOCKED',
        exitCode: auto.exitCode ?? 2,
        code: auto.code || 'E10_GIT_UNAVAILABLE',
        error: auto.error,
      };
    }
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
export function evaluateDiffFindings(diffRes, { contract, receipt, gateChangeApprovedBy, contractOwners, receiptActor }) {
  if (diffRes && diffRes.ok === false && diffRes.code === 'E10_GIT_UNAVAILABLE') {
    return {
      readOnlyViolations: [],
      weakeningViolations: [],
      scopeViolations: [],
      gitUnavailableViolations: [
        {
          code: 'E10_GIT_UNAVAILABLE',
          message: diffRes.error || 'E10_GIT_UNAVAILABLE: git executable is unavailable on PATH',
        },
      ],
    };
  }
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
  return { readOnlyViolations, weakeningViolations, scopeViolations, gitUnavailableViolations: [] };
}

export function collectDiffViolations(diffRes, approval) {
  const { readOnlyViolations, weakeningViolations, scopeViolations, gitUnavailableViolations } =
    evaluateDiffFindings(diffRes, approval);
  return [...gitUnavailableViolations, ...readOnlyViolations, ...weakeningViolations, ...scopeViolations];
}
