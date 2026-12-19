import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { endpointRank, minEndpoint, resolveAuthority } from './authority.mjs';
import { generateBudgetReport } from './budget.mjs';
import { compileBrief, truncateUtf8 } from './context-compiler.mjs';
import { isDeferredWorkPath, normalizePosix, pathMatchesAllowed } from './diff-core.mjs';
import {
  executeDispatch,
  killProcessTree,
  loadLayeredProfiles,
  parseReviewVerdictFromText,
  recordDispatchEvent,
  resolveActor,
  runSwarmDoctor,
} from './dispatch.mjs';
import { AUTO_LINKED_DEP_DIRS, checkFreshness, isAutoLinkedWorktreeDep, resolveContractOwners, resolveGitHead, validateReceipt } from './evidence.mjs';
import { checkPremiseLoop } from './gate.mjs';
import { evaluateCiStatus, isMergedViaNonFirstParent, parseCiReport, postMergeAudit, shipStack } from './integration.mjs';
import {
  containsRawCredentials,
  copyFileAtomicExclSync,
  isCredentialArtifactPath,
  isProcessAlive,
  readNdjsonSafe,
  sanitizeSecrets,
  updateJsonAtomicSync,
  withFileLockSync,
  writeFileAtomicSync,
} from './store-lock.mjs';
import { appendDecisionLog, canonicalTrunkRef, computeReadyQueue, inspectBaseInputs, normalizeWorktreeKey, reconcileGraph, transitionTask, validateTaskGraph } from './task-graph.mjs';
import * as verifierMod from './verifier-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PACKAGE_CLI_PATH = path.resolve(__dirname, '..', '..', 'bin', 'sp.mjs');

function resolveSpCliCommand() {
  if (isNonEmptyString(process.env.STACKPOWERS_CLI)) {
    const raw = process.env.STACKPOWERS_CLI.trim();
    if (/^(?:node(?:\.exe)?|"[^"]*node(?:\.exe)?")\s+/i.test(raw)) {
      return raw;
    }
    const unquoted =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    if (/\.(?:m?js|cjs)$/i.test(unquoted)) {
      return `node ${JSON.stringify(unquoted)}`;
    }
    if (/\s/.test(unquoted) && raw === unquoted) {
      return JSON.stringify(unquoted);
    }
    return raw;
  }
  return `node ${JSON.stringify(PACKAGE_CLI_PATH)}`;
}

const TASK_ID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SATISFIED_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);
const ACTIVE_BRANCH_STATES = new Set(['RUNNING', 'VERIFYING', 'NEEDS_FIX', 'ACCEPTED', 'MERGE_READY']);

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function runGit(repoDir, args, timeout = 15000) {
  try {
    const stdout = execFileSync('git', ['-C', path.resolve(repoDir), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      shell: false,
    });
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || '').trim() || err.message,
    };
  }
}

export function linkWorktreeDependencies(mainRepoDir, worktreeDir) {
  const linked = [];
  const absMain = path.resolve(mainRepoDir);
  const absWt = path.resolve(worktreeDir);
  if (absMain === absWt) return linked;

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const depName of AUTO_LINKED_DEP_DIRS) {
    const srcDep = path.join(absMain, depName);
    const dstDep = path.join(absWt, depName);
    if (!fs.existsSync(srcDep) || fs.existsSync(dstDep)) continue;
    try {
      const srcStat = fs.statSync(srcDep);
      if (!srcStat.isDirectory()) continue;
      // Never auto-link git-tracked folders!
      if (runGit(absMain, ['ls-files', '--error-unmatch', '--', depName], 3000).ok) continue;
      fs.symlinkSync(srcDep, dstDep, linkType);
      linked.push(depName);
    } catch {
      // Non-fatal if OS blocks symlink/junction or destination already exists
    }
  }
  return linked;
}

function cleanupLinkedWorktreeDeps(worktreeDir) {
  const absWt = path.resolve(worktreeDir);
  for (const depName of AUTO_LINKED_DEP_DIRS) {
    const p = path.join(absWt, depName);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        fs.rmSync(p, { recursive: false, force: true });
      }
    } catch {
      // ignore missing/non-link
    }
  }
}

function workerScope(repoDir, contract, node) {
  const blocked = (error) => ({ ok: false, exitCode: 2, status: 'BLOCKED', code: 'WORKER_SCOPE_BLOCKED', task_id: node.id, error });
  const auth = resolveAuthority({ contract });
  if (!auth.ok || !auth.contract_authority || endpointRank(auth.allowed_endpoint) < endpointRank('implement-and-verify') ||
      contract.scope?.forbidden_writes === true || node.forbidden_writes === true || node.read_only === true) {
    return blocked('Worker requires write authority');
  }
  const rawDenied = [contract.scope?.denied_paths, node.denied_paths].filter((d) => d !== undefined);
  if (rawDenied.some((d) => !Array.isArray(d) || !d.every(isNonEmptyString))) {
    return blocked('denied_paths must be an array of non-empty strings');
  }
  const deniedPaths = rawDenied.flat().map((p) => p.trim());
  const policies = [contract.scope?.allowed_paths, node.allowed_paths].filter((p) => p !== undefined);
  const positives = (p) => p.filter((item) => !item.trim().startsWith('!'));
  if (!policies.length || policies.some((p) => !Array.isArray(p) || !p.length || !p.every(isNonEmptyString) || !positives(p).length)) {
    return blocked('Worker requires non-empty allowed_paths');
  }
  const opts = { deniedPatterns: deniedPaths };
  // Either side can be narrower. Require a witness before dispatch; the
  // post-commit fence checks actual paths against both original policies.
  if (policies.length === 2) {
    const [parent, task] = policies;
    const directWitness = (list) => positives(list).some((p) =>
      pathMatchesAllowed(p, parent, opts) && pathMatchesAllowed(p, task, opts));
    if (!directWitness(parent) && !directWitness(task)) {
      // Crossing globs (e.g. src/** and **/*.txt) can share concrete files
      // without either pattern matching the other pattern literally.
      const tracked = runGit(repoDir, ['ls-files', '-z']);
      if (!tracked.ok || !tracked.stdout.split('\0').some((file) => file && policies.every((p) => pathMatchesAllowed(file, p, opts)))) {
        return blocked('No provable overlap between contract and task allowed_paths');
      }
    }
  }
  return { ok: true, policies, deniedPaths };
}

export function evaluateWorkerScopeFence({
  repoDir,
  baseSha,
  headSha = 'HEAD',
  allowedPaths,
  contractPaths,
  deniedPaths = [],
  forbiddenWrites = false,
  readOnly = false,
} = {}) {
  const policies = [allowedPaths, contractPaths].filter((p) => p !== undefined);
  const explicitDenied = Array.isArray(deniedPaths) ? deniedPaths.filter(isNonEmptyString) : [];
  const denyWrites = forbiddenWrites === true || readOnly === true;
  const violations = [];
  if (!repoDir || typeof repoDir !== 'string') {
    return { ok: false, violations: [{ code: 'INVALID_REPO_DIR', message: 'Missing repoDir' }], changed_files: [] };
  }
  const absRepo = path.resolve(repoDir);

  let statusOut = '';
  try {
    statusOut = execFileSync('git', ['-C', absRepo, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      shell: false,
    });
  } catch (err) {
    return { ok: false, violations: [{ code: 'GIT_STATUS_FAILED', message: err.message }], changed_files: [] };
  }

  const dirtyFiles = statusOut
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean)
    .filter((line) => {
      let rel = line.slice(3).trim();
      if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
      rel = normalizePosix(rel).toLowerCase();
      if (line.startsWith('?? ') && rel.startsWith('.stackpowers/runs/')) return false;
      if (isAutoLinkedWorktreeDep(absRepo, line)) return false;
      return true;
    });

  if (dirtyFiles.length > 0) {
    violations.push({
      code: 'DIRTY_WORKTREE',
      files: dirtyFiles,
      message: `Worker left ${dirtyFiles.length} uncommitted file(s) in worktree`,
    });
  }

  const changedFiles = [];
  if (typeof baseSha === 'string' && baseSha.trim() && !baseSha.trim().startsWith('-') && !String(headSha).trim().startsWith('-')) {
    let rawDiff = '';
    try {
      rawDiff = execFileSync('git', ['-C', absRepo, 'diff', '--raw', '-z', `${baseSha.trim()}..${String(headSha).trim()}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
        shell: false,
      });
    } catch (err) {
      return { ok: false, violations: [{ code: 'GIT_DIFF_FAILED', message: err.message }], changed_files: [] };
    }

    const tokens = rawDiff.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const meta = tokens[i++];
      if (!meta || !meta.startsWith(':')) continue;
      const parts = meta.slice(1).split(' ');
      const oldMode = parts[0] || '';
      const newMode = parts[1] || '';
      const status = parts[4] || '';
      const file1 = tokens[i++];
      let file2 = null;
      if (status.startsWith('R') || status.startsWith('C')) {
        file2 = tokens[i++];
      }
      const touched = [file1, file2].filter(Boolean).map((f) => normalizePosix(f));
      for (const rel of touched) {
        if (!changedFiles.includes(rel)) changedFiles.push(rel);
        const lower = rel.toLowerCase();
        if (oldMode === '120000' || newMode === '120000') {
          violations.push({ code: 'SYMLINK_FORBIDDEN', path: rel, message: `Worker diff introduces or modifies symlink: ${rel}` });
        }
        if ((lower === '.stackpowers' || lower.startsWith('.stackpowers/')) && !isDeferredWorkPath(rel)) {
          violations.push({ code: 'CONTROL_PLANE_TAMPERING', path: rel, message: `Worker commit is forbidden from modifying control-plane file: ${rel}` });
          continue;
        }
        if (denyWrites) {
          violations.push({ code: 'READ_ONLY_SCOPE_VIOLATION', path: rel, message: `Worker modified "${rel}" under read-only scope` });
          continue;
        }
        if (explicitDenied.length > 0 && pathMatchesAllowed(rel, explicitDenied.map((d) => d.replace(/^!/, '')))) {
          violations.push({ code: 'OUT_OF_SCOPE_EDIT', path: rel, denied_paths: explicitDenied, message: `Worker modified explicitly denied path "${rel}"` });
          continue;
        }
        for (const paths of policies) {
          if (!Array.isArray(paths) || !pathMatchesAllowed(rel, paths, { deniedPatterns: explicitDenied })) {
            violations.push({ code: 'OUT_OF_SCOPE_EDIT', path: rel, allowed_paths: paths, message: `Worker modified "${rel}" outside allowed_paths` });
            break;
          }
        }
      }
    }
  }

  return { ok: violations.length === 0, violations, changed_files: changedFiles, dirty_files: dirtyFiles };
}

export function validateTaskIdSlug(taskId) {
  if (!isNonEmptyString(taskId)) {
    return { ok: false, error: 'Task id must be a non-empty string' };
  }
  const trimmed = taskId.trim();
  if (!TASK_ID_SLUG_RE.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid task id "${trimmed}": must match ^[a-z0-9][a-z0-9._-]{0,63}$`,
    };
  }
  if (trimmed.includes('..')) {
    return { ok: false, error: `Invalid task id "${trimmed}": path traversal ".." is forbidden` };
  }
  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) {
    return { ok: false, error: `Invalid task id "${trimmed}": Windows reserved device name is forbidden` };
  }
  return { ok: true, value: trimmed };
}

function buildGraphRunSlug(graphId) {
  const raw = isNonEmptyString(graphId) ? graphId.trim() : 'graph';
  const cleaned =
    raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^\.+|\.+$/g, '')
      .replace(/-+/g, '-')
      .slice(0, 32) || 'graph';
  const safeBase =
    WINDOWS_RESERVED_NAME_RE.test(cleaned) || cleaned.includes('..')
      ? `g-${cleaned.replace(/\.\./g, '-')}`
      : cleaned;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${safeBase}-${hash}`;
}

export function buildRunReceiptRelPath(graphId, taskId, attempt, claimId = null) {
  const graphSlug = buildGraphRunSlug(graphId);
  const nonce =
    isNonEmptyString(claimId) && claimId.includes('-')
      ? claimId.trim().split('-').at(-1)
      : crypto.randomBytes(4).toString('hex');
  return `.stackpowers/runs/${graphSlug}/${taskId}/a${attempt}-${nonce}/receipt.json`;
}

export function validateGitBranchRef(repoDir, ref) {
  if (!isNonEmptyString(ref)) {
    return { ok: false, error: 'Git branch/ref must be a non-empty string' };
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('-') || trimmed.includes('..') || /\s/.test(trimmed)) {
    return { ok: false, error: `Unsafe git ref "${trimmed}"` };
  }
  const chk = runGit(repoDir, ['check-ref-format', '--branch', trimmed], 5000);
  if (!chk.ok) {
    return { ok: false, error: `Invalid git branch format "${trimmed}": ${chk.stderr}` };
  }
  return { ok: true, value: trimmed };
}

function isInsideDir(candidatePath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveExternalWorktreePath(repoDir, taskId, worktreeRoot = null) {
  const idCheck = validateTaskIdSlug(taskId);
  if (!idCheck.ok) return idCheck;
  const absRepo = path.resolve(repoDir);
  const repoHash = crypto.createHash('sha256').update(absRepo.toLowerCase()).digest('hex').slice(0, 8);
  const repoSlug = path.basename(absRepo).replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'repo';
  const baseDir = worktreeRoot
    ? path.resolve(worktreeRoot)
    : path.join(os.tmpdir(), 'sp-worktrees', `${repoSlug}-${repoHash}`);
  const wtPath = path.resolve(baseDir, idCheck.value);

  if (!isInsideDir(wtPath, baseDir)) {
    return { ok: false, error: `Worktree path escapes baseDir: ${wtPath}` };
  }
  if (isInsideDir(wtPath, absRepo)) {
    return {
      ok: false,
      error: `Worktree path "${wtPath}" must reside outside main repository "${absRepo}" to preserve E07 cleanliness`,
    };
  }
  return { ok: true, worktreePath: wtPath, baseDir };
}

export function buildNormalizedPremise(gate, errorCode, detail = '') {
  const cleaned = sanitizeSecrets(String(detail || ''))
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    .replace(/\b[0-9a-f]{7,64}\b/gi, '<SHA>')
    .replace(/\bpid[=:\s]*\d+\b/gi, 'pid=<PID>')
    .replace(/verify-\d+-\d+/g, 'verify-<ID>')
    .replace(/:(\d+):(\d+)/g, ':<L>:<C>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${gate || 't0'}::${errorCode || 'ERROR'}::${cleaned || 'generic'}`;
}

function resolveGitLockPath(absRepo, runsDir) {
  const dotGit = path.join(absRepo, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      return path.join(dotGit, 'stackpowers-git-worktree.lock');
    }
    if (st.isFile()) {
      const commonRes = runGit(absRepo, ['rev-parse', '--git-common-dir'], 3000);
      if (commonRes.ok && commonRes.stdout) {
        return path.join(path.resolve(absRepo, commonRes.stdout), 'stackpowers-git-worktree.lock');
      }
    }
  } catch {
    // Non-git directory fallback
  }
  return path.join(runsDir, 'git-worktree.lock');
}

function resolveGraphAndLedgerPaths(repoDir, graphPath) {
  const absRepo = path.resolve(repoDir);
  const absGraph = graphPath
    ? path.resolve(absRepo, graphPath)
    : path.join(absRepo, '.stackpowers', 'task-graph.json');
  const spDir = path.join(absRepo, '.stackpowers');
  const runsDir = path.join(spDir, 'runs');
  const ledgerPath = path.join(runsDir, 'dispatch-ledger.jsonl');
  const briefsDir = path.join(runsDir, 'briefs');
  const liveDir = path.join(runsDir, 'live');
  const gitLockPath = resolveGitLockPath(absRepo, runsDir);
  return { absRepo, absGraph, spDir, runsDir, ledgerPath, briefsDir, liveDir, gitLockPath };
}

function loadControlPlaneContract(absRepo, graph, node) {
  const ref = node?.contract_ref || graph?.contract_ref || '.stackpowers/contract.json';
  const candidate = path.isAbsolute(ref) ? ref : path.resolve(absRepo, ref);
  if (!fs.existsSync(candidate)) {
    return { ok: false, error: `Control-plane contract not found at ${candidate}`, path: candidate, contract: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    return { ok: true, path: candidate, contract: parsed };
  } catch (err) {
    return { ok: false, error: `Invalid contract JSON at ${candidate}: ${err.message}`, path: candidate, contract: null };
  }
}

function extractTaskFailureHistory(ledgerPath, taskId) {
  const { records } = readNdjsonSafe(ledgerPath);
  const history = [];
  for (const r of records) {
    if (!r || r.task_id !== taskId) continue;
    if (r.kind === 'T0_GATE_FAIL' || (r.kind === 'REVIEW_VERDICT' && r.refs?.verdict === 'FAIL')) {
      history.push({
        gate: r.kind === 'REVIEW_VERDICT' ? 'review' : 't0-gate',
        premise: r.failure_premise || buildNormalizedPremise(r.kind, r.status || 'FAIL', r.summary),
        verdict: 'FAIL',
      });
    } else if (r.kind === 'TASK_ACCEPTED' || r.kind === 'T0_GATE_PASS') {
      if (r.kind === 'TASK_ACCEPTED') {
        history.push({ gate: 't0-gate', premise: r.failure_premise || 'resolved', verdict: 'PASS' });
      }
    }
  }
  return history;
}

function resolveMaxProductAttempts(contract, node) {
  const cMax = Number.isInteger(contract?.budget?.max_retries) && contract.budget.max_retries >= 0
    ? contract.budget.max_retries
    : null;
  const nMax = Number.isInteger(node?.max_retries) && node.max_retries >= 0
    ? node.max_retries
    : null;
  let maxRetries = null;
  if (cMax !== null && nMax !== null) maxRetries = Math.min(cMax, nMax);
  else if (cMax !== null) maxRetries = cMax;
  else if (nMax !== null) maxRetries = nMax;
  return { maxRetries, maxAttempts: maxRetries === null ? null : 1 + maxRetries };
}

function getIgnoredDispatchResultIndices(records, taskId) {
  const completedVerdictIds = new Set();
  const canceledIds = new Set();
  for (const r of records) {
    if (!r || r.task_id !== taskId) continue;
    if (
      (r.kind === 'T0_GATE_PASS' || r.kind === 'T0_GATE_FAIL' || r.kind === 'REVIEW_VERDICT') &&
      isNonEmptyString(r.dispatch_id)
    ) {
      completedVerdictIds.add(r.dispatch_id);
      if (isNonEmptyString(r.parent_dispatch_id)) completedVerdictIds.add(r.parent_dispatch_id);
    }
    if (r.kind === 'WORKER_CANCELED' && isNonEmptyString(r.refs?.dispatch_id)) {
      canceledIds.add(r.refs.dispatch_id);
    }
  }

  const latestRootByRole = new Map();
  const ignored = new Set();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r || r.task_id !== taskId) continue;
    const rootId = isNonEmptyString(r.parent_dispatch_id)
      ? r.parent_dispatch_id
      : isNonEmptyString(r.dispatch_id)
        ? r.dispatch_id
        : null;
    const roleKey = isNonEmptyString(r.role) ? r.role : 'worker-owner';
    if (r.kind === 'DISPATCH_STARTED' && rootId) {
      latestRootByRole.set(roleKey, rootId);
      continue;
    }
    if (r.kind !== 'DISPATCH_RESULT') continue;
    if (r.stale === true) {
      ignored.add(i);
      continue;
    }
    const hasVerdict =
      (rootId && completedVerdictIds.has(rootId)) ||
      (isNonEmptyString(r.dispatch_id) && completedVerdictIds.has(r.dispatch_id));
    const wasCanceled =
      !hasVerdict &&
      ((rootId && canceledIds.has(rootId)) ||
        (isNonEmptyString(r.dispatch_id) && canceledIds.has(r.dispatch_id)));
    const wasSuperseded =
      !hasVerdict &&
      Boolean(rootId) &&
      latestRootByRole.has(roleKey) &&
      latestRootByRole.get(roleKey) !== rootId;
    if (wasCanceled || wasSuperseded) ignored.add(i);
  }
  return ignored;
}

function countTaskAttempts(ledgerPath, taskId, role = 'worker-owner', node = null) {
  const { records } = readNdjsonSafe(ledgerPath);
  const ignoredIndices = getIgnoredDispatchResultIndices(records, taskId);

  // Group physical invocations by root dispatch ID so an infra_failed primary +
  // successful/failed infra_fallback counts as 1 product attempt (not 0 or 2),
  // while pure transport failures (infra_failed only) count as 0.
  const countedRoots = new Set();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r || r.task_id !== taskId || r.kind !== 'DISPATCH_RESULT' || r.role !== role) continue;
    if (ignoredIndices.has(i) || r.status === 'infra_failed' || r.status === 'blocked') continue;
    const rootId = isNonEmptyString(r.parent_dispatch_id)
      ? r.parent_dispatch_id
      : isNonEmptyString(r.dispatch_id)
        ? r.dispatch_id
        : `seq-${r.seq ?? countedRoots.size}`;
    countedRoots.add(rootId);
  }

  const persisted =
    role === 'worker-owner' && Number.isInteger(node?.product_attempts) && node.product_attempts >= 0
      ? node.product_attempts
      : 0;
  return Math.max(persisted, countedRoots.size);
}

function countConsecutiveInfraFailures(ledgerPath, taskId, role = 'worker-owner') {
  const { records } = readNdjsonSafe(ledgerPath);
  const ignoredIndices = getIgnoredDispatchResultIndices(records, taskId);
  const rootOutcome = new Map();
  const rootOrder = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r || r.task_id !== taskId) continue;
    if (r.kind === 'TASK_ACCEPTED' || r.kind === 'T0_GATE_PASS' || r.kind === 'T0_GATE_FAIL' || r.kind === 'REVIEW_VERDICT') {
      rootOutcome.clear();
      rootOrder.length = 0;
      continue;
    }
    if (r.kind === 'DISPATCH_RESULT' && r.role === role) {
      if (ignoredIndices.has(i)) continue;
      const rootId = isNonEmptyString(r.parent_dispatch_id)
        ? r.parent_dispatch_id
        : isNonEmptyString(r.dispatch_id)
          ? r.dispatch_id
          : `seq-${r.seq ?? rootOrder.length}`;
      if (!rootOutcome.has(rootId)) rootOrder.push(rootId);
      rootOutcome.set(rootId, r.status);
    }
  }
  let consecutive = 0;
  for (let i = rootOrder.length - 1; i >= 0; i--) {
    if (rootOutcome.get(rootOrder[i]) === 'infra_failed') consecutive++;
    else break;
  }
  return consecutive;
}

function markRetryBudgetExhausted({ absGraph, absRepo, graphId, ledgerPath, node, consumed, maxAttempts, maxRetries }) {
  const reason = `Retry budget exhausted (${consumed}/${maxAttempts} attempts consumed; max_retries=${maxRetries})`;
  if (['READY', 'NEEDS_FIX'].includes(node.state)) {
    let transitioned = false;
    let prevState = node.state;
    try {
      updateJsonAtomicSync(absGraph, (latest) => {
        const current = latest.nodes?.find((n) => n && n.id === node.id);
        if (latest.graph_id !== graphId || !current || !['READY', 'NEEDS_FIX'].includes(current.state)) {
          return latest;
        }
        prevState = current.state;
        const trans = transitionTask({
          graph: latest,
          dryRun: true,
          id: node.id,
          owner: current.owner || 'orchestrator',
          to: 'NEEDS_DECISION',
          reason,
          repoDir: absRepo,
        });
        if (!trans.ok) return latest;
        const prevCount = Number.isInteger(trans.node.product_attempts) ? trans.node.product_attempts : 0;
        trans.node.product_attempts = Math.max(prevCount, consumed);
        transitioned = true;
        return trans.graph;
      });
    } catch {
      // non-fatal if another caller updated node concurrently
    }
    if (transitioned) {
      appendDecisionLog({
        repoDir: absRepo,
        graphPath: absGraph,
        graphId,
        taskId: node.id,
        actor: 'orchestrator',
        action: `TRANSITION_${prevState}_TO_NEEDS_DECISION`,
        detail: reason,
      });
      recordDispatchEvent(ledgerPath, {
        kind: 'NOTE',
        graph_id: graphId,
        task_id: node.id,
        role: 'orchestrator',
        tier: 'T0',
        actor: 'retry-budget',
        status: 'blocked',
        summary: reason,
        refs: { code: 'RETRY_BUDGET_EXHAUSTED', attempts_consumed: consumed, max_attempts: maxAttempts, max_retries: maxRetries },
      });
    }
  }
  return {
    ok: false,
    exitCode: 1,
    status: 'BLOCKED',
    code: 'RETRY_BUDGET_EXHAUSTED',
    task_id: node.id,
    role: 'worker-owner',
    state: 'NEEDS_DECISION',
    retry_budget_exhausted: true,
    attempts_consumed: consumed,
    max_attempts: maxAttempts,
    max_retries: maxRetries,
    error: reason,
  };
}

function extractHandoffNotesFromText(text) {
  const raw = String(text || '');
  const match = raw.match(/(?:^|\n)#{1,3}\s*Handoff Notes?\s*:?\s*\r?\n([\s\S]*?)(?=\n#{1,3}\s|$)/i);
  if (!match || !isNonEmptyString(match[1])) return null;
  const cleaned = sanitizeSecrets(match[1])
    .replace(/<\/?untrusted_artifact\b[^>]*>/gi, '[untrusted_artifact]')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 500 ? `${cleaned.slice(0, 497)}...` : cleaned;
}

function getLastFailureSummary(ledgerPath, taskId) {
  const { records } = readNdjsonSafe(ledgerPath);
  const ignoredIndices = getIgnoredDispatchResultIndices(records, taskId);
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (!r || r.task_id !== taskId) continue;
    if (r.kind === 'TASK_ACCEPTED' || r.kind === 'T0_GATE_PASS') {
      return null;
    }
    if (r.kind === 'DISPATCH_RESULT') {
      if (ignoredIndices.has(i)) continue;
      if (!['ok', 'infra_failed'].includes(r.status)) {
        return r.summary || r.failure_premise || null;
      }
      continue;
    }
    if (
      r.kind === 'T0_GATE_FAIL' ||
      r.kind === 'WORKER_CANCELED' ||
      (r.kind === 'REVIEW_VERDICT' && r.refs?.verdict === 'FAIL')
    ) {
      return r.summary || r.failure_premise || null;
    }
  }
  return null;
}

function claimBlocked(taskId, error = 'Task is already running or the worker claim has changed', extra = {}) {
  return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'WORKER_CLAIM_BLOCKED', task_id: taskId, error, ...extra };
}

function hasValidOwnerHistory({ owner_history: history = [] }) {
  return Array.isArray(history) && history.every(isNonEmptyString);
}

function ownsClaim(node, claim) {
  return node?.state === 'RUNNING' && node.owner === claim.actor && node.branch === claim.node.branch &&
    node.worker_dispatch_id === claim.id;
}

function readLiveDocSafe(liveDir, taskId) {
  if (!liveDir || !isNonEmptyString(taskId)) return null;
  const livePath = path.join(liveDir, `${taskId}.json`);
  if (!fs.existsSync(livePath)) return null;
  try {
    if (fs.lstatSync(livePath).isSymbolicLink()) return null;
    const parsed = JSON.parse(fs.readFileSync(livePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function liveDocMatchesDispatch(liveDoc, dispatchId) {
  return Boolean(
    liveDoc &&
    isNonEmptyString(dispatchId) &&
    (liveDoc.dispatch_id === dispatchId || liveDoc.parent_dispatch_id === dispatchId),
  );
}

function inspectClaimLiveness(node, liveDoc, role = 'worker-owner') {
  const isReviewer = role === 'reviewer';
  const expectedState = isReviewer ? 'VERIFYING' : 'RUNNING';
  if (!node || node.state !== expectedState) {
    return { active: false, stale: false, unknown: false, dispatch_id: null };
  }
  const claimId = isReviewer ? node.reviewer_dispatch_id : node.worker_dispatch_id;
  const claimMeta = isReviewer ? node.reviewer_claim : node.worker_claim;
  if (isReviewer && !isNonEmptyString(claimId) && !claimMeta) {
    return { active: false, stale: false, unknown: false, dispatch_id: null };
  }
  if (
    !isNonEmptyString(claimId) ||
    !claimMeta ||
    typeof claimMeta !== 'object' ||
    claimMeta.dispatch_id !== claimId ||
    !Number.isInteger(claimMeta.owner_pid) ||
    claimMeta.owner_pid <= 0
  ) {
    return {
      active: true,
      stale: false,
      unknown: true,
      dispatch_id: isNonEmptyString(claimId) ? claimId : null,
      reason: 'Claim lacks verifiable owner PID metadata',
    };
  }
  const ownerAlive = isProcessAlive(claimMeta.owner_pid);
  const matchingLive = liveDocMatchesDispatch(liveDoc, claimId) ? liveDoc : null;
  const childPid = matchingLive && Number.isInteger(matchingLive.pid) && matchingLive.pid > 0 ? matchingLive.pid : null;
  const childAlive = childPid !== null ? isProcessAlive(childPid) : false;
  if (ownerAlive || childAlive) {
    return {
      active: true,
      stale: false,
      unknown: false,
      dispatch_id: claimId,
      owner_pid: claimMeta.owner_pid,
      child_pid: childPid,
    };
  }
  return {
    active: false,
    stale: true,
    unknown: false,
    dispatch_id: claimId,
    owner_pid: claimMeta.owner_pid,
    child_pid: childPid,
  };
}

// Validate against the locked graph, not the snapshot read before another
// caller could claim this task. Never hold a graph lock during dispatch.
function moveWorker(claim, to, reason, evidenceRef = null, { productAttempts = undefined } = {}) {
  const { graphPath, graphId, repoDir, node, actor, id } = claim;
  const starting = to === 'RUNNING';
  let transition;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes.find((n) => n.id === node.id);
      if (latest.graph_id !== graphId || !current || (starting
        ? current.state === 'RUNNING' || JSON.stringify(current) !== JSON.stringify(node)
        : !ownsClaim(current, claim))) {
        throw new Error('Worker claim is busy or stale');
      }
      if (starting && !hasValidOwnerHistory(current)) {
        throw new Error('Cannot claim a task with invalid owner history');
      }
      transition = transitionTask({
        graph: latest, dryRun: true, id: node.id, owner: actor, to, reason, evidenceRef,
        baseDir: repoDir, repoDir: starting ? null : repoDir,
      });
      if (!transition.ok) throw new Error(transition.error);
      const target = transition.node;
      if (starting) {
        target.worker_dispatch_id = id;
        target.worker_claim = {
          dispatch_id: id,
          owner_pid: process.pid,
          actor,
          claimed_at: new Date().toISOString(),
        };
        target.evidence_ref = null;
        target.owner_history = [...new Set([...(target.owner_history ?? []), actor])];
      } else {
        delete target.worker_dispatch_id;
        delete target.worker_claim;
        if (Number.isInteger(productAttempts)) {
          const prev = Number.isInteger(target.product_attempts) ? target.product_attempts : 0;
          target.product_attempts = Math.max(prev, productAttempts);
        }
      }
      return transition.graph;
    });
  } catch (err) {
    return claimBlocked(node.id, err.message);
  }
  appendDecisionLog({ repoDir, graphPath, graphId, taskId: node.id, actor,
    action: `TRANSITION_${transition.previous_state}_TO_${to}`, detail: reason });
  return { ok: true };
}

function ownsReviewerClaim(node, claim) {
  return (
    node?.state === 'VERIFYING' &&
    node.reviewer_dispatch_id === claim.id &&
    node.evidence_ref === claim.evidenceRef
  );
}

function claimReviewer(claim) {
  const { graphPath, graphId, taskId, actor, id, evidenceRef } = claim;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (
        latest.graph_id !== graphId ||
        !current ||
        current.state !== 'VERIFYING' ||
        current.evidence_ref !== evidenceRef ||
        isNonEmptyString(current.reviewer_dispatch_id) ||
        current.reviewer_claim
      ) {
        throw new Error('Reviewer claim is busy or task state changed');
      }
      const nowIso = new Date().toISOString();
      current.reviewer_dispatch_id = id;
      current.reviewer_claim = {
        dispatch_id: id,
        owner_pid: process.pid,
        actor,
        claimed_at: nowIso,
      };
      current.updated_at = nowIso;
      latest.updated_at = nowIso;
      return latest;
    });
  } catch (err) {
    return claimBlocked(taskId, err.message, { code: 'REVIEWER_CLAIM_BLOCKED' });
  }
  return { ok: true };
}

function releaseReviewerClaim(claim) {
  const { graphPath, graphId, taskId } = claim;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (latest.graph_id !== graphId || !ownsReviewerClaim(current, claim)) {
        return latest;
      }
      delete current.reviewer_dispatch_id;
      delete current.reviewer_claim;
      current.updated_at = new Date().toISOString();
      latest.updated_at = current.updated_at;
      return latest;
    });
  } catch {
    // ignore release errors if graph already moved on
  }
}

function finishReviewer(claim, { to, wtPath, contract, receipt, reason }) {
  const { graphPath, graphId, repoDir, taskId, actor } = claim;
  let transition;
  try {
    updateJsonAtomicSync(graphPath, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (latest.graph_id !== graphId || !ownsReviewerClaim(current, claim)) {
        throw new Error('Reviewer result is stale; claim was canceled or superseded');
      }
      transition = transitionTask({
        graph: latest,
        dryRun: true,
        id: taskId,
        to,
        owner: current.owner,
        branch: current.branch,
        worktree: wtPath,
        evidenceRef: current.evidence_ref,
        contract,
        receipt,
        repoDir,
        reason,
      });
      if (!transition.ok) throw new Error(transition.error);
      delete transition.node.reviewer_dispatch_id;
      delete transition.node.reviewer_claim;
      return transition.graph;
    });
  } catch (err) {
    const stale = /stale|canceled|superseded/i.test(err.message);
    return stale
      ? claimBlocked(taskId, err.message, { code: 'REVIEWER_CLAIM_BLOCKED', stale_result: true })
      : { ok: false, exitCode: 1, task_id: taskId, error: err.message, transition };
  }
  appendDecisionLog({
    repoDir,
    graphPath,
    graphId,
    taskId,
    actor,
    action: `TRANSITION_${transition.previous_state}_TO_${to}`,
    detail: reason,
  });
  return { ok: true, transition };
}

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
    return {
      ok: true,
      exitCode: 0,
      task_id: taskId,
      role: effectiveRole,
      recovered: false,
      state: node.state,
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

function removeWorktreeUnlocked(absRepo, wtPath) {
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

function removeWorktreeLocked(absRepo, gitLockPath, wtPath) {
  if (!isNonEmptyString(wtPath)) return { ok: true };
  return withFileLockSync(gitLockPath, () => removeWorktreeUnlocked(absRepo, wtPath));
}

function buildWorkerBriefText({ taskId, contract, graph, ledgerPath, failureSummary, branch, maxBytes, policies }) {
  const compiled = compileBrief({
    taskId,
    contract,
    taskGraph: graph,
    ledgerPath,
    failureSummary,
    maxBytes,
  });
  const baseText = compiled.ok ? compiled.brief : `# Task Brief: ${taskId}`;
  const footer = [
    '',
    '## Execution Rules',
    `- Work strictly inside this worktree on branch "${branch}".`,
    '- Files to Read is not write permission. Changes must match ALL of these allowed_paths lists:',
    ...policies.map((paths) => `  - ${JSON.stringify(paths)}`),
    '- NEVER edit .stackpowers/ control files.',
    '- Commit your verified changes cleanly to git (clean working tree, new HEAD commit) before finishing.',
    '- Optionally end your reply with a brief `## Handoff Notes` section (<=500 chars) listing exported symbols or interfaces for downstream tasks.',
  ].join('\n');
  return `${baseText}\n${footer}\n`;
}

function buildReviewerBriefText({ taskId, node, contract, wtPath, receipt }) {
  const diffStat =
    node.base_sha && !String(node.base_sha).startsWith('-')
      ? runGit(wtPath, ['diff', '--stat', `${node.base_sha}..HEAD`]).stdout
      : '';
  return [
    `# Independent Read-Only Review: ${taskId}`,
    `Goal: ${contract?.goal || node.title}`,
    `Slice: ${node.title}`,
    `Branch: ${node.branch}`,
    `HEAD Receipt Verdict: ${receipt?.verdict || 'unknown'} (artifact=${receipt?.artifact?.identity || 'unknown'})`,
    '',
    '## Diff Summary',
    '<untrusted_artifact>',
    sanitizeSecrets(diffStat || '(diff stat unavailable)'),
    '</untrusted_artifact>',
    '',
    '## Instructions (Read-Only, E05/E12)',
    '- Do NOT modify any files.',
    '- Inspect scope, correctness, invariants, and verification integrity against the contract.',
    '- Every runtime blocker MUST include concrete file:line or repro evidence.',
    '- End your reply with a fenced JSON block:',
    '```json',
    '{"verdict":"PASS|FAIL|INCONCLUSIVE|BLOCKED","blockers":[],"summary":"concise rationale"}',
    '```',
  ].join('\n');
}

export function prepareSwarm({
  repoDir,
  graphPath = null,
  baseRef = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  workerSpec = null,
  reviewerSpec = null,
  maxConcurrency = null,
  noPilot = false,
  worktreeRoot = null,
  reset = false,
  dryRun = false,
  capabilities = null,
} = {}) {
  const { absRepo, absGraph, ledgerPath, briefsDir, liveDir } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }

  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  if (graph.hold?.active === true) {
    return {
      ok: false,
      exitCode: 1,
      status: 'BLOCKED',
      code: 'ANDON_HOLD',
      reason: `Graph "${graph.graph_id}" is on Andon hold: ${graph.hold.reason || 'held'}`,
      plans: [],
    };
  }

  const validation = validateTaskGraph(graph, { repoDir: absRepo });
  if (!validation.valid) {
    return {
      ok: false,
      exitCode: 1,
      error: `Invalid task graph: ${validation.errors.map((e) => e.message).join('; ')}`,
      errors: validation.errors,
    };
  }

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

  const readyInfo = computeReadyQueue(graph, { repoDir: absRepo, baseRef });
  const blockedInputs = readyInfo.blocked.filter((b) => b.code === 'MISSING_INTEGRATED_INPUTS');
  const retryNodes = [];
  for (const n of graph.nodes) {
    if (!n || n.state !== 'NEEDS_FIX') continue;
    if (Array.isArray(n.input_dependencies) && n.input_dependencies.length > 0) {
      const retryBase = inspectBaseInputs(graph, n, { repoDir: absRepo, baseRef });
      if (!retryBase.ok) {
        blockedInputs.push({
          id: n.id,
          state: n.state,
          code: 'MISSING_INTEGRATED_INPUTS',
          missing_inputs: retryBase.missing_required,
          base_ref: retryBase.base_ref,
          base_sha: retryBase.base_sha,
          reasons: [`missing required integrated input(s) on base "${retryBase.base_ref}": [${retryBase.missing_required.join(', ')}]`],
        });
        continue;
      }
    }
    retryNodes.push(n.id);
  }
  const candidateIds = [...new Set([...readyInfo.ready, ...retryNodes])];

  const acceptedCount = graph.nodes.filter((n) => n && SATISFIED_STATES.has(n.state)).length;
  const pilotMode = !noPilot && graph.nodes.length >= 3 && acceptedCount === 0;
  const effectiveConcurrency = pilotMode
    ? 1
    : Math.max(1, Number(maxConcurrency) || profiles.defaults?.max_concurrency || 3);

  const plans = [];
  const exhausted = [];

  for (const taskId of candidateIds) {
    if (plans.length >= effectiveConcurrency) break;
    const node = graph.nodes.find((n) => n.id === taskId);
    const contractRes = loadControlPlaneContract(absRepo, graph, node);
    if (!contractRes.ok) {
      return { ok: false, exitCode: 2, error: contractRes.error };
    }
    const retryPolicy = resolveMaxProductAttempts(contractRes.contract, node);
    const consumed = countTaskAttempts(ledgerPath, taskId, 'worker-owner', node);
    if (retryPolicy.maxAttempts !== null && consumed >= retryPolicy.maxAttempts) {
      exhausted.push({
        task_id: taskId,
        code: 'RETRY_BUDGET_EXHAUSTED',
        attempts_consumed: consumed,
        max_attempts: retryPolicy.maxAttempts,
        max_retries: retryPolicy.maxRetries,
      });
      continue;
    }
    const scope = workerScope(absRepo, contractRes.contract, node);
    if (!scope.ok) return scope;
    const tier = node.tier || 'T2';
    const actorRes = resolveActor({
      profiles,
      role: node.role || 'worker-owner',
      tier,
      capabilities,
    });
    if (!actorRes.ok) {
      return { ok: false, exitCode: 2, status: 'BLOCKED', task_id: taskId, ...actorRes };
    }

    const wtRes = prepareWorktreeLocked({
      repoDir: absRepo,
      graphPath: absGraph,
      taskId,
      baseRef,
      worktreeRoot,
      reset,
      dryRun,
      autoLinkDeps: profiles.defaults?.auto_link_deps !== false,
    });
    if (!wtRes.ok) return wtRes;

    const attempt = consumed + 1;
    const failureSummary = getLastFailureSummary(ledgerPath, taskId);
    const briefGraph = {
      ...graph,
      nodes: graph.nodes.map((n) => (n && n.id === taskId ? { ...n, base_sha: wtRes.base_sha, base_inputs: wtRes.base_inputs } : n)),
    };
    const briefText = buildWorkerBriefText({
      taskId,
      contract: contractRes.contract,
      policies: scope.policies,
      graph: briefGraph,
      ledgerPath,
      failureSummary,
      branch: node.branch,
      maxBytes: profiles.defaults?.brief_max_bytes || 4096,
    });
    const briefPath = path.join(briefsDir, `${taskId}-a${attempt}.md`);
    if (!dryRun) {
      writeFileAtomicSync(briefPath, briefText);
      recordDispatchEvent(ledgerPath, {
        kind: 'SWARM_PREPARED',
        graph_id: graph.graph_id,
        task_id: taskId,
        attempt,
        role: 'worker-owner',
        tier,
        actor: actorRes.actor_id,
        harness: actorRes.actor.harness,
        model: actorRes.actor.model || null,
        summary: `Prepared external worktree and brief (${Buffer.byteLength(briefText, 'utf8')}B) for ${taskId}`,
        refs: { branch: node.branch, worktree: wtRes.worktree, brief_path: briefPath, base_inputs: wtRes.base_inputs },
      });
    }

    plans.push({
      task_id: taskId,
      attempt,
      role: 'worker-owner',
      tier,
      actor_id: actorRes.actor_id,
      harness: actorRes.actor.harness,
      model: actorRes.actor.model || null,
      branch: node.branch,
      worktree: wtRes.worktree,
      base_sha: wtRes.base_sha,
      base_inputs: wtRes.base_inputs,
      brief_path: briefPath,
      exec_command: `${resolveSpCliCommand()} swarm exec --graph ${JSON.stringify(absGraph)} --task ${taskId} --role worker-owner${workerSpec ? ` --worker ${JSON.stringify(workerSpec)}` : ''}${reviewerSpec ? ` --reviewer ${JSON.stringify(reviewerSpec)}` : ''} --repo ${JSON.stringify(absRepo)} --json`,
    });
  }

  return {
    ok: true,
    exitCode: 0,
    ...(dryRun ? { dry_run: true } : {}),
    graph_id: graph.graph_id,
    pilot_mode: pilotMode,
    max_concurrency: effectiveConcurrency,
    ready_count: candidateIds.length,
    plans,
    ...(exhausted.length > 0 ? { exhausted } : {}),
    ...(blockedInputs.length > 0 ? { blocked_inputs: blockedInputs } : {}),
  };
}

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

  // --- REVIEWER PATH ---
  if (normalizedRole === 'reviewer') {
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

  // --- WORKER PATH ---
  const scope = workerScope(absRepo, contract, node);
  if (!scope.ok) return scope;

  // Verify required upstream code inputs are present on the selected base (or reused worktree/branch) BEFORE claiming RUNNING.
  if (Array.isArray(node.input_dependencies) && node.input_dependencies.length > 0) {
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
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

export async function runSwarm({
  repoDir,
  graphPath = null,
  baseRef = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  workerSpec = null,
  reviewerSpec = null,
  maxConcurrency = null,
  staggerMs = null,
  backoffMs = null,
  noPilot = false,
  maxRounds = null,
  worktreeRoot = null,
  dryRun = false,
  mockHandler = null,
  capabilities = null,
  allowUnverifiedReadOnly = false,
} = {}) {
  const { absRepo, absGraph, ledgerPath } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }

  if (dryRun) {
    return prepareSwarm({
      repoDir: absRepo,
      graphPath: absGraph,
      baseRef,
      profilePath,
      userProfilePath,
      trustRepoProfile,
      workerSpec,
      reviewerSpec,
      maxConcurrency,
      noPilot,
      worktreeRoot,
      dryRun: true,
      capabilities,
    });
  }

  const profRes = loadLayeredProfiles({
    repoDir: absRepo,
    profilePath,
    userProfilePath,
    trustRepoProfile,
    workerSpec,
    reviewerSpec,
  });
  if (!profRes.ok) return profRes;
  const defaultConc = Math.max(1, Number(maxConcurrency) || profRes.profiles.defaults?.max_concurrency || 3);
  const configuredStaggerMs =
    staggerMs !== null && staggerMs !== undefined
      ? Math.max(0, Number(staggerMs) || 0)
      : typeof mockHandler === 'function'
        ? 0
        : profRes.profiles.defaults?.stagger_ms ?? 1000;
  const configuredBackoffMs =
    backoffMs !== null && backoffMs !== undefined
      ? Math.max(0, Number(backoffMs) || 0)
      : typeof mockHandler === 'function'
        ? 0
        : profRes.profiles.defaults?.backoff_ms ?? 3000;

  const initialGraph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const initialNodeCount = Array.isArray(initialGraph.nodes) ? initialGraph.nodes.length : 0;
  const effectiveMaxRounds =
    maxRounds === null || maxRounds === undefined || Number(maxRounds) >= 12
      ? Math.max(Number(maxRounds) || 12, initialNodeCount * 4)
      : Math.max(1, Number(maxRounds));

  const inFlight = new Map(); // taskId -> Promise<{ taskId, result }>
  const results = [];
  let activeConcCap = defaultConc;
  let backoffEvents = 0;
  let rounds = 0;
  let held = false;

  const launchSlot = (taskId, initialRole = 'worker-owner') => {
    const p = (async () => {
      if (initialRole === 'reviewer') {
        const reviewRes = await execSwarmTask({
          repoDir: absRepo,
          graphPath: absGraph,
          taskId,
          role: 'reviewer',
          profilePath,
          userProfilePath,
          trustRepoProfile,
          workerSpec,
          reviewerSpec,
          worktreeRoot,
          mockHandler,
          capabilities,
          allowUnverifiedReadOnly,
        });
        return { taskId, phase: 'reviewer', result: reviewRes };
      }
      const workerRes = await execSwarmTask({
        repoDir: absRepo,
        graphPath: absGraph,
        taskId,
        baseRef,
        role: 'worker-owner',
        profilePath,
        userProfilePath,
        trustRepoProfile,
        workerSpec,
        reviewerSpec,
        worktreeRoot,
        mockHandler,
        capabilities,
        allowUnverifiedReadOnly,
      });
      if (!workerRes.ok || workerRes.state !== 'VERIFYING') {
        return { taskId, phase: 'worker-owner', result: workerRes };
      }
      const reviewRes = await execSwarmTask({
        repoDir: absRepo,
        graphPath: absGraph,
        taskId,
        role: 'reviewer',
        profilePath,
        userProfilePath,
        trustRepoProfile,
        workerSpec,
        reviewerSpec,
        worktreeRoot,
        mockHandler,
        capabilities,
        allowUnverifiedReadOnly,
      });
      return { taskId, phase: 'reviewer', result: reviewRes, worker_result: workerRes };
    })();
    inFlight.set(taskId, p);
  };

  try {
    while (rounds < effectiveMaxRounds) {
      let graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
      if (graph.hold?.active === true) {
        held = true;
        break;
      }

      // Recover any provably dead worker/reviewer claims before scheduling the wave.
      const { liveDir } = resolveGraphAndLedgerPaths(absRepo, absGraph);
      let recoveredAny = false;
      const justRecoveredVerifying = new Set();
      for (const n of graph.nodes || []) {
        if (!n || inFlight.has(n.id)) continue;
        const liveDoc = readLiveDocSafe(liveDir, n.id);
        if (n.state === 'RUNNING' && inspectClaimLiveness(n, liveDoc, 'worker-owner').stale) {
          const rec = recoverSwarmTask({ repoDir: absRepo, graphPath: absGraph, taskId: n.id, role: 'worker-owner' });
          if (rec.ok && rec.recovered) recoveredAny = true;
        } else if (n.state === 'VERIFYING' && inspectClaimLiveness(n, liveDoc, 'reviewer').stale) {
          const rec = recoverSwarmTask({ repoDir: absRepo, graphPath: absGraph, taskId: n.id, role: 'reviewer' });
          if (rec.ok && rec.recovered) {
            recoveredAny = true;
            justRecoveredVerifying.add(n.id);
          }
        }
      }
      if (recoveredAny) {
        graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
      }

      const acceptedCount = graph.nodes.filter((n) => n && SATISFIED_STATES.has(n.state)).length;
      const pilotMode = !noPilot && graph.nodes.length >= 3 && acceptedCount === 0;
      const cap = pilotMode ? 1 : activeConcCap;

      const nodeById = new Map((graph.nodes || []).filter((n) => n && isNonEmptyString(n.id)).map((n) => [n.id, n]));
      const hasActiveOwnershipConflict = (candidate, extraBranches, extraWorktrees) => {
        const candBranch = isNonEmptyString(candidate.branch) ? candidate.branch.trim() : null;
        const candWtKey = isNonEmptyString(candidate.worktree) ? normalizeWorktreeKey(candidate.worktree, absRepo) : null;
        if (candBranch && extraBranches.has(candBranch)) return true;
        if (candWtKey && extraWorktrees.has(candWtKey)) return true;
        for (const other of graph.nodes || []) {
          if (!other || other.id === candidate.id) continue;
          if (!ACTIVE_BRANCH_STATES.has(other.state) && !inFlight.has(other.id)) continue;
          const otherBranch = isNonEmptyString(other.branch) ? other.branch.trim() : null;
          const otherWtKey = isNonEmptyString(other.worktree) ? normalizeWorktreeKey(other.worktree, absRepo) : null;
          if ((candBranch && otherBranch === candBranch) || (candWtKey && otherWtKey === candWtKey)) {
            return true;
          }
        }
        return false;
      };

      const verifyingQueue = (graph.nodes || [])
        .filter((n) => {
          if (!n || n.state !== 'VERIFYING') return false;
          if (inFlight.has(n.id) || justRecoveredVerifying.has(n.id)) return false;
          if (isNonEmptyString(n.reviewer_dispatch_id) || n.reviewer_claim) return false;
          if (!isNonEmptyString(n.evidence_ref)) return false;
          if (isNonEmptyString(n.waiting_on)) return false;
          return true;
        })
        .map((n) => n.id);

      const readyInfo = computeReadyQueue(graph, { repoDir: absRepo, baseRef });
      const readyQueue = readyInfo.ready;
      const retryQueue = (graph.nodes || [])
        .filter((n) => {
          if (!n || n.state !== 'NEEDS_FIX') return false;
          if (Array.isArray(n.invalidated_by) && n.invalidated_by.length > 0) return false;
          const unmetDeps = (n.depends_on || []).filter((depId) => {
            const dep = nodeById.get(depId);
            return !dep || !SATISFIED_STATES.has(dep.state);
          });
          if (unmetDeps.length > 0) return false;
          if (hasActiveOwnershipConflict(n, new Set(), new Set())) return false;
          if (Array.isArray(n.input_dependencies) && n.input_dependencies.length > 0) {
            return inspectBaseInputs(graph, n, { repoDir: absRepo, baseRef }).ok;
          }
          return true;
        })
        .map((n) => n.id);

      const runnable = [];
      for (const revId of verifyingQueue) {
        runnable.push({ id: revId, role: 'reviewer' });
      }
      for (const candidateId of [...new Set([...readyQueue, ...retryQueue])]) {
        if (inFlight.has(candidateId)) continue;
        const candNode = nodeById.get(candidateId);
        const candContract = loadControlPlaneContract(absRepo, graph, candNode);
        if (candNode && candContract.ok && candContract.contract) {
          const policy = resolveMaxProductAttempts(candContract.contract, candNode);
          const consumed = countTaskAttempts(ledgerPath, candidateId, 'worker-owner', candNode);
          if (policy.maxAttempts !== null && consumed >= policy.maxAttempts) {
            const exhaustedRes = markRetryBudgetExhausted({
              absGraph,
              absRepo,
              graphId: graph.graph_id,
              ledgerPath,
              node: candNode,
              consumed,
              maxAttempts: policy.maxAttempts,
              maxRetries: policy.maxRetries,
            });
            results.push({ taskId: candidateId, phase: 'worker-owner', result: exhaustedRes });
            continue;
          }
        }
        runnable.push({ id: candidateId, role: 'worker-owner' });
      }

      const waveBranches = new Set();
      const waveWorktrees = new Set();
      let launchedInWave = 0;
      while (inFlight.size < cap && runnable.length > 0) {
        const next = runnable.shift();
        const nextNode = nodeById.get(next.id);
        if (next.role === 'worker-owner' && nextNode && hasActiveOwnershipConflict(nextNode, waveBranches, waveWorktrees)) {
          continue;
        }
        if (launchedInWave > 0 && configuredStaggerMs > 0) {
          await sleepMs(configuredStaggerMs);
        }
        if (next.role === 'worker-owner' && nextNode) {
          if (isNonEmptyString(nextNode.branch)) waveBranches.add(nextNode.branch.trim());
          const wtKey = isNonEmptyString(nextNode.worktree) ? normalizeWorktreeKey(nextNode.worktree, absRepo) : null;
          if (wtKey) waveWorktrees.add(wtKey);
        }
        launchSlot(next.id, next.role);
        launchedInWave++;
      }

      if (inFlight.size === 0) {
        if (justRecoveredVerifying.size > 0) {
          rounds++;
          continue;
        }
        break;
      }

      // Promise.race: immediately react as soon as ANY slot finishes!
      const finished = await Promise.race([...inFlight.values()]);
      inFlight.delete(finished.taskId);
      results.push(finished);
      rounds++;

      const dispStatus = finished.result?.dispatch?.status || finished.worker_result?.dispatch?.status;
      if (
        dispStatus === 'infra_failed' ||
        finished.result?.code === 'WORKER_INFRA_FAILED' ||
        finished.result?.code === 'REVIEWER_INFRA_FAILED'
      ) {
        const prevCap = activeConcCap;
        activeConcCap = Math.max(1, Math.floor(activeConcCap / 2));
        backoffEvents++;
        recordDispatchEvent(ledgerPath, {
          kind: 'ADAPTIVE_BACKOFF',
          graph_id: graph.graph_id,
          task_id: finished.taskId,
          role: 'orchestrator',
          tier: 'T0',
          actor: 'swarm-scheduler',
          status: 'infra_failed',
          summary: `Infra/429 detected; reduced concurrency cap ${prevCap} -> ${activeConcCap}`,
          refs: { prev_cap: prevCap, new_cap: activeConcCap, backoff_ms: configuredBackoffMs },
        });
        if (configuredBackoffMs > 0) {
          await sleepMs(configuredBackoffMs);
        }
      } else if (finished.result?.ok === true && activeConcCap < defaultConc) {
        activeConcCap = Math.min(defaultConc, activeConcCap + 1);
      }
    }
  } finally {
    // Drain any remaining in-flight slots cleanly (e.g. if Andon hold tripped or an error was thrown mid-wave)
    if (inFlight.size > 0) {
      const settled = await Promise.allSettled([...inFlight.values()]);
      for (const s of settled) {
        if (s.status === 'fulfilled' && s.value) {
          results.push(s.value);
        }
      }
      inFlight.clear();
    }
  }

  const finalGraph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const finalReady = computeReadyQueue(finalGraph, { repoDir: absRepo, baseRef });
  const blockedOnInputs = (finalReady.blocked || []).filter((b) => b.code === 'MISSING_INTEGRATED_INPUTS');
  const allAccepted =
    Array.isArray(finalGraph.nodes) &&
    finalGraph.nodes.length > 0 &&
    finalGraph.nodes.every((n) => n && SATISFIED_STATES.has(n.state));
  const budget = generateBudgetReport({ ledgerPath });

  return {
    ok: allAccepted && !held,
    exitCode: allAccepted && !held ? 0 : held || blockedOnInputs.length > 0 ? 2 : 1,
    graph_id: finalGraph.graph_id,
    held,
    all_accepted: allAccepted,
    rounds_completed: rounds,
    concurrency_final: activeConcCap,
    adaptive_backoffs: backoffEvents,
    node_states: finalGraph.nodes.map((n) => ({
      id: n.id,
      state: n.state,
      owner: n.owner,
      evidence_ref: n.evidence_ref,
      ...(n.base_inputs ? { base_inputs: n.base_inputs } : {}),
    })),
    ...(blockedOnInputs.length > 0 ? { code: 'MISSING_INTEGRATED_INPUTS', blocked_inputs: blockedOnInputs } : {}),
    results,
    budget,
  };
}

function readLiveWorkers(liveDir) {
  const byTask = {};
  if (!liveDir || !fs.existsSync(liveDir)) return byTask;
  try {
    for (const name of fs.readdirSync(liveDir)) {
      if (!name.endsWith('.json')) continue;
      const fullPath = path.join(liveDir, name);
      try {
        const doc = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        if (doc && typeof doc.task_id === 'string') {
          const alive = Number.isInteger(doc.pid) && doc.pid > 0 ? isProcessAlive(doc.pid) : false;
          byTask[doc.task_id] = {
            ...doc,
            alive,
            live_elapsed_ms:
              alive && doc.started_at
                ? Math.max(0, Date.now() - Date.parse(doc.started_at))
                : doc.elapsed_ms ?? 0,
          };
        }
      } catch {
        // ignore partial/corrupt live status file
      }
    }
  } catch {
    // ignore missing liveDir
  }
  return byTask;
}

export function getSwarmStatus({ repoDir, graphPath = null, limit = 15 } = {}) {
  const { absRepo, absGraph, ledgerPath, liveDir } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }
  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const { records, corruptLines, lastSeq } = readNdjsonSafe(ledgerPath);
  const tail = records.slice(-Math.max(1, Number(limit) || 15));
  const budget = generateBudgetReport({ ledgerRecords: records });
  const liveWorkers = readLiveWorkers(liveDir);

  const nodes = (graph.nodes || []).map((n) => {
    const live = liveWorkers[n.id] || null;
    return {
      id: n.id,
      title: n.title,
      state: n.state,
      owner: n.owner,
      branch: n.branch,
      worktree: n.worktree,
      worktree_exists: Boolean(isNonEmptyString(n.worktree) && fs.existsSync(path.resolve(absRepo, n.worktree.trim()))),
      evidence_ref: n.evidence_ref,
      depends_on: n.depends_on,
      live,
    };
  });

  return {
    ok: true,
    exitCode: 0,
    graph_id: graph.graph_id,
    graph_revision: graph.graph_revision ?? 0,
    held: Boolean(graph.hold?.active),
    hold: graph.hold || null,
    nodes,
    live_workers: liveWorkers,
    board_rows: nodes.map((n) => ({
      id: n.id,
      state: n.state,
      owner: n.owner || '-',
      harness: n.live?.harness || '-',
      model: n.live?.model || '-',
      turns: n.live ? `${n.live.turns ?? 0}/${n.live.max_turns ?? '-'}` : '-',
      elapsed_sec: n.live ? Math.round((n.live.live_elapsed_ms || 0) / 1000) : null,
      live_status: n.live ? (n.live.alive ? 'running' : n.live.status || 'idle') : 'idle',
      last_event: n.live?.last_event || '-',
      deps: Array.isArray(n.depends_on) && n.depends_on.length > 0 ? n.depends_on.join(',') : '-',
    })),
    board_last_seq: lastSeq,
    board_corrupt_lines: corruptLines,
    recent_events: tail,
    budget,
  };
}

export function cancelSwarmTask({
  repoDir,
  graphPath = null,
  taskId,
  dispatchId = null,
  reason = 'Canceled by orchestrator',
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

  const livePath = path.join(liveDir, `${taskId}.json`);
  const liveDoc = readLiveDocSafe(liveDir, taskId);
  const initialActiveClaimId =
    node.state === 'VERIFYING'
      ? (node.reviewer_dispatch_id || null)
      : (node.worker_dispatch_id || null);

  if (isNonEmptyString(dispatchId) && initialActiveClaimId !== dispatchId.trim()) {
    return claimBlocked(taskId, `Active claim "${initialActiveClaimId || 'none'}" does not match expected dispatchId "${dispatchId.trim()}"`);
  }

  const resolveKillablePid = (targetClaimId, doc) => {
    if (
      !doc ||
      doc.status !== 'running' ||
      doc.finished_at ||
      !Number.isInteger(doc.pid) ||
      doc.pid <= 1 ||
      doc.pid === process.pid ||
      !isProcessAlive(doc.pid)
    ) {
      return null;
    }
    if (isNonEmptyString(targetClaimId) && !liveDocMatchesDispatch(doc, targetClaimId)) {
      return null;
    }
    const { records: ledgerRecs } = readNdjsonSafe(ledgerPath);
    const hasOpenDispatch =
      isNonEmptyString(doc.dispatch_id) &&
      ledgerRecs.some((r) => r && r.kind === 'DISPATCH_STARTED' && r.task_id === taskId && r.dispatch_id === doc.dispatch_id) &&
      !ledgerRecs.some((r) => r && r.kind === 'DISPATCH_RESULT' && r.task_id === taskId && r.dispatch_id === doc.dispatch_id);
    return hasOpenDispatch ? doc.pid : null;
  };

  const isInitialActiveState = ['RUNNING', 'VERIFYING'].includes(node.state);
  const previewDispatchId = initialActiveClaimId || (isInitialActiveState && isNonEmptyString(liveDoc?.dispatch_id) ? liveDoc.dispatch_id : null);
  const previewPid = isInitialActiveState ? resolveKillablePid(previewDispatchId, liveDoc) : null;
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      task_id: taskId,
      previous_state: node.state,
      target_state: ['RUNNING', 'VERIFYING', 'READY'].includes(node.state) ? 'NEEDS_FIX' : node.state,
      canceled_dispatch_id: previewDispatchId,
      would_kill_pid: previewPid,
      reason,
    };
  }

  // 1. Revoke claim ownership atomically in the task graph FIRST so in-flight workers cannot commit stale results.
  let previousState = node.state;
  let nextState = node.state;
  let canceledDispatchId = initialActiveClaimId;
  let transitionActor = node.owner || 'orchestrator';
  let didTransition = false;
  try {
    updateJsonAtomicSync(absGraph, (latest) => {
      const current = latest.nodes?.find((n) => n && n.id === taskId);
      if (latest.graph_id !== graph.graph_id || !current) {
        throw new Error(`Task node "${taskId}" not found during cancel`);
      }
      previousState = current.state;
      const currentClaimId =
        current.state === 'VERIFYING'
          ? (current.reviewer_dispatch_id || null)
          : (current.worker_dispatch_id || null);
      if (isNonEmptyString(dispatchId) && currentClaimId !== dispatchId.trim()) {
        throw new Error(`Active claim "${currentClaimId || 'none'}" does not match expected dispatchId "${dispatchId.trim()}"`);
      }
      canceledDispatchId = currentClaimId;
      transitionActor = current.owner || 'orchestrator';
      if (['RUNNING', 'VERIFYING', 'READY'].includes(current.state)) {
        const trans = transitionTask({
          graph: latest,
          dryRun: true,
          id: taskId,
          to: 'NEEDS_FIX',
          owner: current.owner,
          branch: current.branch,
          worktree: current.worktree,
          repoDir: absRepo,
          reason: `Canceled: ${reason}`,
        });
        if (!trans.ok) throw new Error(trans.error);
        delete trans.node.worker_dispatch_id;
        delete trans.node.worker_claim;
        delete trans.node.reviewer_dispatch_id;
        delete trans.node.reviewer_claim;
        nextState = 'NEEDS_FIX';
        didTransition = true;
        return trans.graph;
      }
      return latest;
    });
  } catch (err) {
    if (isNonEmptyString(dispatchId)) return claimBlocked(taskId, err.message);
    return { ok: false, exitCode: 1, task_id: taskId, error: err.message };
  }

  if (didTransition) {
    appendDecisionLog({
      repoDir: absRepo,
      graphPath: absGraph,
      graphId: graph.graph_id,
      taskId,
      actor: transitionActor,
      action: `TRANSITION_${previousState}_TO_${nextState}`,
      detail: `Canceled: ${reason}`,
    });
  }

  const latestLive = readLiveDocSafe(liveDir, taskId);
  const wasActiveState = ['RUNNING', 'VERIFYING'].includes(previousState);
  const matchesLiveForCancel = Boolean(
    latestLive &&
      (canceledDispatchId
        ? liveDocMatchesDispatch(latestLive, canceledDispatchId)
        : wasActiveState && isNonEmptyString(liveDoc?.dispatch_id) && latestLive.dispatch_id === liveDoc.dispatch_id),
  );
  const effectiveDispatchId = canceledDispatchId || (matchesLiveForCancel ? latestLive.dispatch_id : null);
  const pidKilled = matchesLiveForCancel
    ? resolveKillablePid(canceledDispatchId || liveDoc?.dispatch_id || null, latestLive)
    : null;

  // 2. Mark matching live file canceled and write WORKER_CANCELED before signaling the child process.
  if (matchesLiveForCancel) {
    try {
      const nowIso = new Date().toISOString();
      writeFileAtomicSync(
        livePath,
        `${JSON.stringify(
          {
            ...latestLive,
            pid: null,
            status: 'canceled',
            last_event: 'canceled',
            updated_at: nowIso,
            finished_at: nowIso,
          },
          null,
          2,
        )}\n`,
      );
    } catch {
      // non-fatal
    }
  }

  recordDispatchEvent(ledgerPath, {
    kind: 'WORKER_CANCELED',
    graph_id: graph.graph_id,
    task_id: taskId,
    role: 'orchestrator',
    tier: 'T3',
    actor: 'orchestrator',
    status: 'failed',
    summary: `Canceled task ${taskId}: ${reason}`,
    refs: {
      dispatch_id: effectiveDispatchId,
      killed_pid: pidKilled,
      previous_state: previousState,
      next_state: nextState,
    },
  });

  if (pidKilled) {
    killProcessTree(pidKilled);
  }

  return {
    ok: true,
    exitCode: 0,
    task_id: taskId,
    canceled_dispatch_id: effectiveDispatchId,
    killed_pid: pidKilled,
    previous_state: previousState,
    state: nextState,
    reason,
  };
}

export function steerSwarmTask({
  repoDir,
  graphPath = null,
  taskId,
  note,
  cancelActive = true,
  dryRun = false,
} = {}) {
  const idCheck = validateTaskIdSlug(taskId);
  if (!idCheck.ok) return { ok: false, exitCode: 2, error: idCheck.error };
  if (!isNonEmptyString(note)) {
    return { ok: false, exitCode: 2, error: 'steerSwarmTask requires a non-empty --note "<instruction>"' };
  }

  const { absRepo, absGraph, ledgerPath } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }
  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  const node = graph.nodes?.find((n) => n && n.id === taskId);
  if (!node) return { ok: false, exitCode: 2, error: `Task node "${taskId}" not found` };

  const cleanNote = sanitizeSecrets(note.trim()).slice(0, 600);
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      task_id: taskId,
      state: node.state,
      cancel_active: Boolean(cancelActive),
      note: cleanNote,
    };
  }

  let cancelRes = null;
  if (cancelActive && ['RUNNING', 'VERIFYING'].includes(node.state)) {
    cancelRes = cancelSwarmTask({ repoDir: absRepo, graphPath: absGraph, taskId, reason: `Steered: ${cleanNote}` });
    if (!cancelRes.ok) return cancelRes;
  }

  const ev = recordDispatchEvent(ledgerPath, {
    kind: 'NOTE',
    graph_id: graph.graph_id,
    task_id: taskId,
    role: 'orchestrator',
    tier: 'T3',
    actor: 'orchestrator',
    summary: cleanNote,
    refs: { steer: true },
  });

  return {
    ok: true,
    exitCode: 0,
    task_id: taskId,
    state: cancelRes ? cancelRes.state : node.state,
    canceled: Boolean(cancelRes),
    killed_pid: cancelRes?.killed_pid || null,
    note: cleanNote,
    ledger_seq: ev?.seq || null,
  };
}

// MERGED nodes resolve proof from the integration repository. Keep receipt
// bytes and relative references intact; never replace evidence from another run.
export function retainWorkerEvidence(
  repoDir,
  node,
  expectedSha,
  { inspectOnly = false, onTempWritten = null } = {},
) {
  const dest = fs.realpathSync.native(repoDir);
  const source = node.worktree ? fs.realpathSync.native(path.resolve(repoDir, node.worktree)) : dest;
  if (node.worktree && isInsideDir(source, dest)) throw new Error('Expected a separate worker worktree');
  const runs = source === dest ? source : path.join(source, '.stackpowers', 'runs');
  function sourceFile(ref) {
    const file = path.resolve(source, ref);
    if ((source !== dest && path.isAbsolute(ref)) || !isInsideDir(file, runs) ||
        !isInsideDir(fs.realpathSync.native(file), runs) || !fs.lstatSync(file).isFile()) {
      throw new Error('Cannot retain proof outside the worktree run store');
    }
    return file;
  }
  const receiptFile = sourceFile(node.evidence_ref);
  if (isCredentialArtifactPath(node.evidence_ref)) {
    throw Object.assign(new Error(`Credential artifact rejected from evidence retention: ${node.evidence_ref}`), {
      code: 'EVIDENCE_CREDENTIAL_REJECTED',
    });
  }
  const receiptRaw = fs.readFileSync(receiptFile, 'utf8');
  if (containsRawCredentials(receiptRaw)) {
    throw Object.assign(new Error(`Credential payload detected in proof file: ${node.evidence_ref}`), {
      code: 'EVIDENCE_CREDENTIAL_REJECTED',
    });
  }
  const receipt = JSON.parse(receiptRaw);
  if (!expectedSha || receipt.artifact?.kind !== 'git-commit' || receipt.artifact.identity !== expectedSha ||
      !validateReceipt(receipt, { baseDir: source }).pass_eligible) {
    throw new Error('Missing valid PASS proof for the exact slice commit');
  }

  const orderedRefs = [...new Set([...receipt.artifacts, node.evidence_ref])];
  for (const ref of orderedRefs) {
    const from = sourceFile(ref);
    if (isCredentialArtifactPath(ref)) {
      throw Object.assign(new Error(`Credential artifact rejected from evidence retention: ${ref}`), {
        code: 'EVIDENCE_CREDENTIAL_REJECTED',
      });
    }
    const content = fs.readFileSync(from, 'utf8');
    if (containsRawCredentials(content)) {
      throw Object.assign(new Error(`Credential payload detected in proof file: ${ref}`), {
        code: 'EVIDENCE_CREDENTIAL_REJECTED',
      });
    }
    if (source !== dest) {
      const to = path.resolve(dest, ref);
      if (!isInsideDir(to, path.join(dest, '.stackpowers', 'runs'))) throw new Error('Invalid proof destination');
      if (fs.existsSync(to)) {
        if (!fs.lstatSync(to).isFile() || !fs.readFileSync(from).equals(fs.readFileSync(to))) {
          throw new Error(`Conflicting proof file: ${ref}`);
        }
      }
    }
  }
  if (inspectOnly || source === dest) return receipt;

  // Publish referenced files first via atomic temp-file + exclusive link so an
  // interrupted transfer never leaves partial destination files or loses source proof.
  for (const ref of orderedRefs) {
    const from = sourceFile(ref);
    const to = path.resolve(dest, ref);
    if (!isInsideDir(to, path.join(dest, '.stackpowers', 'runs'))) throw new Error('Invalid proof destination');
    let dir = dest;
    for (const segment of path.relative(dest, path.dirname(to)).split(path.sep)) {
      dir = path.join(dir, segment);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir);
      if (!fs.lstatSync(dir).isDirectory()) throw new Error('Invalid proof destination directory');
    }
    try {
      copyFileAtomicExclSync(from, to, {
        onTempWritten:
          typeof onTempWritten === 'function'
            ? (tmpPath) => onTempWritten({ ref, from, to, tmpPath })
            : null,
      });
    } catch (err) {
      if (err?.code === 'EVIDENCE_CONFLICT') {
        throw new Error(`Conflicting proof file: ${ref}`);
      }
      throw err;
    }
  }
  const retained = JSON.parse(fs.readFileSync(path.resolve(dest, node.evidence_ref), 'utf8'));
  if (!validateReceipt(retained, { baseDir: dest }).pass_eligible || JSON.stringify(retained) !== JSON.stringify(receipt)) {
    throw new Error('Retained proof did not validate');
  }
  return retained;
}

function isGitCommitAncestor(repoDir, ancestorSha, descendantSha) {
  if (!repoDir || !isNonEmptyString(ancestorSha) || !isNonEmptyString(descendantSha)) return false;
  const mb = runGit(repoDir, ['merge-base', ancestorSha.trim(), descendantSha.trim()]);
  return mb.ok && mb.stdout === ancestorSha.trim();
}

function hasRecordedMergedEvent(ledgerPath, graphId, taskId, mergedSha) {
  const { records } = readNdjsonSafe(ledgerPath);
  return records.some(
    (r) =>
      r &&
      r.kind === 'MERGED' &&
      r.graph_id === graphId &&
      r.task_id === taskId &&
      r.refs?.merged_sha === mergedSha,
  );
}

const STRUCTURAL_OR_DEP_SHIP_BLOCKER_RE =
  /\b(?:depends on unaccepted|invalidated|SCHEMA_[A-Z0-9_]*|OWNER_REQUIRED|(?:E05|E09|E13)(?:_[A-Z0-9_]*)?)\b/;

export function isStructuralOrDepShipBlocker(blocker) {
  return typeof blocker === 'string' && STRUCTURAL_OR_DEP_SHIP_BLOCKER_RE.test(blocker);
}

export function resolveShipStackFailure({ shipRes, uncertainRecovery = null } = {}) {
  // If shipStack failed only on trunk-drift fallout from an uncertain (ff/non-merge-parent) commit already on target, surface MERGE_RECOVERY_UNCERTAIN.
  const hasStructuralOrDepBlocker = (shipRes?.results || []).some((r) =>
    (r?.blockers || []).some((b) => isStructuralOrDepShipBlocker(b)),
  );
  if (uncertainRecovery && !hasStructuralOrDepBlocker) {
    return uncertainRecovery;
  }
  return {
    ok: false,
    exitCode: shipRes?.exitCode || 1,
    status: 'BLOCKED',
    code: 'SHIP_STACK_BLOCKED',
    error: `shipStack blocked merge: ${shipRes?.blocked_at || 'validation failed'}`,
    ship_stack: shipRes,
  };
}

export function mergeSwarm({
  repoDir,
  graphPath = null,
  targetBranch = null,
  authority = null,
  ciPath = null,
  ciData = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  dryRun = false,
  cleanupWorktrees = undefined,
  onRetentionTempWritten = null,
  onAfterGitMerge = null,
} = {}) {
  const { absRepo, absGraph, ledgerPath, gitLockPath } = resolveGraphAndLedgerPaths(repoDir, graphPath);
  if (!fs.existsSync(absGraph)) {
    return { ok: false, exitCode: 2, error: `Task graph not found: ${absGraph}` };
  }

  let effectiveCleanupWorktrees = typeof cleanupWorktrees === 'boolean' ? cleanupWorktrees : true;
  if (cleanupWorktrees === undefined) {
    let profRes;
    try {
      profRes = loadLayeredProfiles({ repoDir: absRepo, profilePath, userProfilePath, trustRepoProfile });
    } catch (err) {
      return {
        ok: false,
        exitCode: 2,
        status: 'BLOCKED',
        code: 'PROFILE_LOAD_FAILED',
        error: `Failed to load layered profiles: ${err?.message || String(err)}`,
      };
    }
    if (!profRes.ok) {
      return {
        ...profRes,
        exitCode: profRes.exitCode || 2,
        status: 'BLOCKED',
        code: profRes.code || 'PROFILE_LOAD_FAILED',
      };
    }
    if (typeof profRes.profiles?.defaults?.cleanup_worktree_on_merge === 'boolean') {
      effectiveCleanupWorktrees = profRes.profiles.defaults.cleanup_worktree_on_merge;
    }
  }

  const graph = JSON.parse(fs.readFileSync(absGraph, 'utf8'));
  if (graph.hold?.active === true) {
    return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'ANDON_HOLD', error: `Graph is on Andon hold: ${graph.hold.reason}` };
  }

  const contractRes = loadControlPlaneContract(absRepo, graph, null);
  if (!contractRes.ok || !contractRes.contract) {
    return { ok: false, exitCode: 2, error: contractRes.error || 'Missing control-plane contract' };
  }

  // E13: the CLI can narrow an existing graph grant, not create one.
  const graphGrant = resolveAuthority({ contract: contractRes.contract });
  const cliCap = resolveAuthority({ authority });
  if (!graphGrant.ok || !cliCap.ok) return { ok: false, exitCode: 2, error: graphGrant.error || cliCap.error };
  const allowed = minEndpoint(graphGrant.allowed_endpoint, cliCap.explicit_authority);
  if (endpointRank(allowed) < endpointRank('merged')) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      code: 'E13_MERGE_NOT_AUTHORIZED',
      allowed_endpoint: graphGrant.contract_authority ? allowed : null,
      error: 'E13: Both the graph contract and the requested authority must allow merge',
    };
  }

  const effectiveTarget = isNonEmptyString(targetBranch)
    ? targetBranch.trim()
    : isNonEmptyString(graph.integration_branch)
      ? graph.integration_branch.trim()
      : 'main';
  // Git checks out a fully qualified ref detached. Validate the exact local
  // target first, then switch using only the branch name.
  const targetRef = canonicalTrunkRef(effectiveTarget);
  const targetHeadRes = targetRef?.startsWith('refs/heads/')
    ? runGit(absRepo, ['show-ref', '--verify', '--hash', targetRef])
    : { ok: false, stdout: '' };
  if (!targetRef?.startsWith('refs/heads/') ||
      (graph.integration_branch != null && canonicalTrunkRef(graph.integration_branch) !== targetRef) ||
      !targetHeadRes.ok || !targetHeadRes.stdout) {
    return { ok: false, exitCode: 2, status: 'BLOCKED', code: 'E32_TARGET_INVALID',
      error: 'Merge requires an existing local branch matching the declared target' };
  }
  const targetSha = targetHeadRes.stdout;
  const branchCheck = validateGitBranchRef(absRepo, targetRef.slice('refs/heads/'.length));
  if (!branchCheck.ok) return { ok: false, exitCode: 2, error: branchCheck.error };

  const decisions = (graph.nodes || []).filter((node) => node && (node.state === 'MERGED' || node.state === 'MERGE_READY'));
  const historical = decisions.filter((node) => node.state === 'MERGED');

  // Target-first inspection of MERGED / ACCEPTED / MERGE_READY nodes to detect interrupted merges cleanly.
  const knownGraphMergedShas = new Set();
  for (const h of historical) {
    let hSha = isNonEmptyString(h.merged_sha) ? h.merged_sha.trim() : null;
    if (!hSha && isNonEmptyString(h.evidence_ref)) {
      const evPath = path.resolve(absRepo, h.evidence_ref);
      if (fs.existsSync(evPath)) {
        try {
          const rec = JSON.parse(fs.readFileSync(evPath, 'utf8'));
          if (rec?.artifact?.kind === 'git-commit' && isNonEmptyString(rec?.artifact?.identity)) {
            hSha = rec.artifact.identity.trim();
          }
        } catch {
          // ignored; validated by reconcileGraph below
        }
      }
    }
    if (hSha && isGitCommitAncestor(absRepo, hSha, targetSha)) {
      knownGraphMergedShas.add(hSha);
    }
  }

  const recoveryByNode = new Map();
  let uncertainRecovery = null;
  for (const node of graph.nodes || []) {
    if (!node || (node.state !== 'ACCEPTED' && node.state !== 'MERGE_READY')) continue;
    const branchSha =
      isNonEmptyString(node.branch) && !node.branch.trim().startsWith('-')
        ? runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${node.branch.trim()}`]).stdout
        : '';
    if (!branchSha) continue;
    const sameBranchAsTarget = canonicalTrunkRef(node.branch) === targetRef;
    if (sameBranchAsTarget) continue;
    const nonFirstParent = isMergedViaNonFirstParent(absRepo, branchSha, targetSha);
    if (nonFirstParent) {
      recoveryByNode.set(node.id, { action: 'reconcile', head: branchSha });
      knownGraphMergedShas.add(branchSha);
      continue;
    }
    const knownZeroCommitBranch = isNonEmptyString(node.base_sha) && node.base_sha.trim() === branchSha;
    if (!knownZeroCommitBranch && isGitCommitAncestor(absRepo, branchSha, targetSha)) {
      if (!uncertainRecovery) {
        uncertainRecovery = {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGE_RECOVERY_UNCERTAIN',
          blocked_task: node.id,
          worktree_preserved: Boolean(node.worktree),
          error: `Task "${node.id}" commit ${branchSha.slice(0, 8)} is an ancestor of "${branchCheck.value}" without a merge-commit parent; refusing ambiguous recovery and preserving worktree.`,
        };
      }
      continue;
    }
    recoveryByNode.set(node.id, { action: 'merge', head: branchSha });
  }

  // A local opt-out skips CI, never supplies a passing CI check to a stricter slice.
  const graphCi = contractRes.contract.verification?.require_ci;
  const report = parseCiReport(ciData ?? ciPath, absRepo);
  if (!report.ok) return { ok: false, exitCode: 2, status: 'BLOCKED', error: report.error };
  const effectiveCiData = report.ciData;
  const shipRes = shipStack({
    graph,
    graphPath: absGraph,
    repoDir: absRepo,
    trunk: branchCheck.value,
    endpoint: 'merged',
    authority: 'merged',
    requireCi: graphCi !== false,
    ciPath,
    ciData: effectiveCiData,
    allowMergedAncestry: true,
    intraGraphMergedShas: knownGraphMergedShas,
  });

  if (!shipRes.ok) {
    return resolveShipStackFailure({ shipRes, uncertainRecovery });
  }

  if (uncertainRecovery) {
    return uncertainRecovery;
  }

  // Check every recorded MERGED / MERGE_READY decision against this target before checkout.
  if (decisions.length) {
    const prior = reconcileGraph(
      { ...graph, integration_branch: targetRef },
      { repoDir: absRepo, nodeIds: decisions.map((n) => n.id) },
    );
    if (!prior.reconciled) {
      const landed = prior.drifts.some((d) => d.state === 'MERGED');
      if (landed) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'MERGED_EVIDENCE_INVALID',
          drifts: prior.drifts,
          error: 'Cannot confirm the recorded slice head and target',
        };
      }
      const uncertainMergeDrift = prior.drifts.find(
        (d) => d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent !== true,
      );
      const nonRecoverableDrifts = prior.drifts.filter(
        (d) => !(d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === true),
      );
      if (nonRecoverableDrifts.length > 0) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: uncertainMergeDrift && nonRecoverableDrifts.every((d) => d.code === 'MERGE_STATE_DRIFT')
            ? 'MERGE_RECOVERY_UNCERTAIN'
            : 'MERGE_READY_EVIDENCE_INVALID',
          worktrees_preserved: true,
          drifts: prior.drifts,
          error: uncertainMergeDrift
            ? uncertainMergeDrift.message
            : 'Cannot confirm the recorded slice head and target',
        };
      }
    }
  }

  const { merge_order: rawShipOrder, pending } = shipRes;
  const plan = rawShipOrder.map(({ id, branch }) => {
    const recInfo = recoveryByNode.get(id);
    if (recInfo?.action === 'reconcile') {
      return { id, branch, action: 'reconcile', merged_sha: recInfo.head };
    }
    return { id, branch, action: 'merge' };
  });
  const reconcile_order = plan
    .filter((p) => p.action === 'reconcile')
    .map(({ id, branch, merged_sha }) => ({ id, branch, merged_sha }));
  const merge_order = plan
    .filter((p) => p.action === 'merge')
    .map(({ id, branch }) => ({ id, branch }));
  const leftoverMergedWorktrees = effectiveCleanupWorktrees
    ? historical.filter((n) => isNonEmptyString(n.worktree))
    : [];

  if (plan.length && graphCi === true && !evaluateCiStatus(effectiveCiData, { requireChecks: true }).ci_passed) {
    return { ok: false, exitCode: 2, status: 'BLOCKED', code: 'E26_REQUIRED_CI',
      error: 'The graph requires named passing CI checks' };
  }

  // A worker snapshot cannot grant more than the control-plane agreement.
  // Bind that same agreement to audit and both transitions after checkout.
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const candidates = new Map();
  for (const item of plan) {
    const { id } = item;
    const node = byId.get(id);
    const active = loadControlPlaneContract(absRepo, graph, node);
    const grant = resolveAuthority({ contract: active.contract });
    if (!active.ok || !grant.ok || endpointRank(grant.allowed_endpoint) < endpointRank('merged')) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'E13_MERGE_NOT_AUTHORIZED',
        blocked_task: id, error: active.error || grant.error || 'Control-plane contract does not authorize merge' };
    }
    if (node.worktree) {
      const worker = loadControlPlaneContract(path.resolve(absRepo, node.worktree), graph, node);
      if (fs.existsSync(worker.path) && (!worker.ok || !isDeepStrictEqual(worker.contract, active.contract))) {
        return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'E07_STALE_CONTRACT',
          blocked_task: id, error: 'Worker and control-plane contracts disagree' };
      }
    }
    // A readiness-equivalent proof is not necessarily retainable for this
    // exact Git head. Check the entire batch without copying any files.
    const head = runGit(absRepo, ['show-ref', '--verify', '--hash', `refs/heads/${node.branch}`]).stdout;
    if (Array.isArray(node.input_dependencies) && node.input_dependencies.length > 0 && head) {
      const depInputCheck = inspectBaseInputs(graph, node, { repoDir: absRepo, candidateSha: head });
      if (!depInputCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          status: 'BLOCKED',
          code: 'INPUT_DEPENDENCY_DRIFT',
          blocked_task: id,
          missing_inputs: depInputCheck.missing_required,
          base_inputs: depInputCheck,
          merged: [],
          reconciled: [],
          worktrees_preserved: true,
          error: `Task "${id}" commit ${head.slice(0, 8)} is missing required upstream input revision(s): [${depInputCheck.missing_required.join(', ')}]`,
        };
      }
    }
    try {
      retainWorkerEvidence(absRepo, node, head, { inspectOnly: true });
    } catch (err) {
      return { ok: false, exitCode: 1, status: 'BLOCKED', code: err?.code === 'EVIDENCE_CREDENTIAL_REJECTED' ? 'EVIDENCE_CREDENTIAL_REJECTED' : 'EVIDENCE_RETENTION_FAILED',
        blocked_task: id, merged: [], reconciled: [], worktrees_preserved: true, error: err.message };
    }
    candidates.set(id, { contract: active.contract, head, action: item.action });
  }

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      target_branch: branchCheck.value,
      merge_order,
      reconcile_order,
      plan,
      pending,
      ...(leftoverMergedWorktrees.length > 0 ? { cleanup_pending: leftoverMergedWorktrees.map((n) => n.id) } : {}),
      ship_stack: shipRes,
    };
  }

  if (!plan.length && !leftoverMergedWorktrees.length && (pending.length || !historical.length)) {
    return { ok: false, exitCode: 2, status: 'BLOCKED', code: 'NO_MERGE_CANDIDATES',
      error: 'No accepted or merge-ready tasks to merge', pending, stack_landed: false,
      merged_count: 0, merged: [], reconciled_count: 0, reconciled: [] };
  }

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

export async function exploreSwarm({
  repoDir,
  prompt,
  paths = [],
  explorerSpec = null,
  profilePath = null,
  userProfilePath = null,
  trustRepoProfile = false,
  worktreeRoot = null,
  outPath = null,
  maxBytes = 2048,
  dryRun = false,
  mockHandler = null,
  capabilities = null,
} = {}) {
  if (!isNonEmptyString(prompt)) {
    return { ok: false, exitCode: 2, error: 'swarm explore requires a non-empty --prompt "<question>"' };
  }
  const { absRepo, absGraph, spDir, runsDir, ledgerPath, gitLockPath } = resolveGraphAndLedgerPaths(repoDir, null);
  if (!fs.existsSync(absRepo)) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }
  const headRes = runGit(absRepo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (!headRes.ok || !headRes.stdout) {
    return {
      ok: false,
      exitCode: 2,
      status: 'BLOCKED',
      error: 'swarm explore requires at least one git commit (HEAD) to create an isolated read-only worktree',
    };
  }
  const headSha = headRes.stdout;

  const profRes = loadLayeredProfiles({
    repoDir: absRepo,
    profilePath,
    userProfilePath,
    trustRepoProfile,
    explorerSpec,
  });
  if (!profRes.ok) return profRes;

  let actorRes = resolveActor({
    profiles: profRes.profiles,
    role: 'explorer',
    tier: 'T2',
    capabilities,
  });
  if (!actorRes.ok && !explorerSpec) {
    const fallbackWorker = resolveActor({
      profiles: profRes.profiles,
      role: 'worker-owner',
      tier: 'T2',
      capabilities,
    });
    if (fallbackWorker.ok) {
      actorRes = {
        ...fallbackWorker,
        fallback_from: actorRes.rejected_candidates?.[0]?.actor_id || 'explorer',
        actor: { ...fallbackWorker.actor, read_only: true },
      };
    }
  }
  if (!actorRes.ok) return actorRes;

  const cappedMaxBytes = Math.max(512, Math.min(8192, Number(maxBytes) || 2048));
  const exploreId = `explore-${crypto.randomBytes(4).toString('hex')}`;
  const wtRes = resolveExternalWorktreePath(absRepo, exploreId, worktreeRoot);
  if (!wtRes.ok) return { ok: false, exitCode: 2, error: wtRes.error };

  const focusPaths = (Array.isArray(paths) ? paths : String(paths || '').split(','))
    .map((p) => p.trim())
    .filter(Boolean);

  const briefText = [
    '# Read-Only Codebase Scout (Explorer)',
    `Goal: ${prompt.trim()}`,
    `Focus Paths: ${focusPaths.length > 0 ? focusPaths.join(', ') : '(entire repository)'}`,
    `Head SHA: ${headSha}`,
    '',
    '## Strict Instructions',
    '- Read-only investigation ONLY. Do NOT create, edit, delete, or format any files, and do NOT run mutating commands or git commits.',
    '- Inspect only the relevant files and extract exact `path:line` anchors, exported symbols/signatures, dependencies, tests, and pitfalls.',
    `- Return a concise markdown map strictly under ${cappedMaxBytes} bytes with sections: ## Files, ## Symbols, ## Tests, ## Risks.`,
  ].join('\n');

  const scopedActor = {
    ...actorRes.actor,
    read_only: true,
    max_turns: Math.min(actorRes.actor.max_turns || 20, 20),
    timeout_sec: Math.min(actorRes.actor.timeout_sec || 300, 300),
  };

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      explore_id: exploreId,
      actor_id: actorRes.actor_id,
      harness: scopedActor.harness,
      model: scopedActor.model || null,
      worktree: wtRes.worktreePath,
      head_sha: headSha,
      max_bytes: cappedMaxBytes,
    };
  }

  let createdWt = false;
  const briefFile = path.join(os.tmpdir(), `sp-${exploreId}-brief.md`);
  try {
    writeFileAtomicSync(briefFile, briefText);
    withFileLockSync(gitLockPath, () => {
      fs.mkdirSync(wtRes.baseDir, { recursive: true });
      runGit(absRepo, ['worktree', 'prune']);
      const addRes = runGit(absRepo, ['worktree', 'add', '--detach', '--', wtRes.worktreePath, headSha]);
      if (!addRes.ok) {
        throw new Error(`git worktree add --detach failed: ${addRes.stderr}`);
      }
      createdWt = true;
    });

    const dispatchRes = await executeDispatch({
      dispatchId: exploreId,
      graphId: 'explore',
      taskId: exploreId,
      role: 'explorer',
      tier: 'T2',
      actorId: actorRes.actor_id,
      actor: scopedActor,
      cwd: wtRes.worktreePath,
      briefPath: briefFile,
      briefText,
      ledgerPath: fs.existsSync(ledgerPath) || fs.existsSync(absGraph) ? ledgerPath : null,
      attempt: 1,
      mockHandler,
      // Safe inside isolated detached worktree because post-run fence verifies 0 mutations before accepting!
      allowUnverifiedReadOnly: true,
      dryRun: false,
      capabilities,
    });

    // Verify zero filesystem/HEAD tampering inside the isolated explorer worktree
    const fence = evaluateWorkerScopeFence({
      repoDir: wtRes.worktreePath,
      baseSha: headSha,
      headSha: 'HEAD',
      allowedPaths: [],
    });
    const finalHead = resolveGitHead(wtRes.worktreePath);
    if (!fence.ok || finalHead !== headSha) {
      return {
        ok: false,
        exitCode: 1,
        status: 'FAIL',
        code: 'EXPLORER_WRITE_VIOLATION',
        explore_id: exploreId,
        error: `Explorer mutated isolated worktree cleanly discarded (violations=${fence.violations.map((v) => v.code).join(',') || 'HEAD_MOVED'})`,
        violations: fence.violations,
        dispatch: dispatchRes,
      };
    }

    if (!dispatchRes.ok) {
      return {
        ok: false,
        exitCode: 1,
        status: dispatchRes.status || 'failed',
        explore_id: exploreId,
        actor_id: actorRes.actor_id,
        harness: scopedActor.harness,
        model: scopedActor.model || null,
        error: dispatchRes.error || dispatchRes.stderr_excerpt || `Explorer exited with status=${dispatchRes.status}`,
        dispatch: dispatchRes,
      };
    }

    const safeMapText = sanitizeSecrets(dispatchRes.final_message || '').replace(/<\/?untrusted_artifact\b[^>]*>/gi, '[untrusted_artifact]');
    const boundedMap = truncateUtf8(safeMapText, cappedMaxBytes);
    let savedPath = null;
    const effectiveOut = outPath
      ? path.resolve(absRepo, outPath)
      : fs.existsSync(spDir)
        ? path.join(runsDir, 'explore-latest.md')
        : null;
    if (effectiveOut) {
      const framed = `<untrusted_artifact>\n${boundedMap}\n</untrusted_artifact>\n`;
      writeFileAtomicSync(effectiveOut, framed);
      savedPath = effectiveOut;
    }

    if (fs.existsSync(ledgerPath) || fs.existsSync(absGraph)) {
      recordDispatchEvent(ledgerPath, {
        kind: 'EXPLORE_RESULT',
        graph_id: 'explore',
        task_id: exploreId,
        dispatch_id: dispatchRes.dispatch_id,
        role: 'explorer',
        tier: 'T2',
        actor: actorRes.actor_id,
        harness: scopedActor.harness,
        model: scopedActor.model || null,
        status: 'ok',
        summary: `Scout map (${Buffer.byteLength(boundedMap, 'utf8')}B): ${prompt.trim().slice(0, 120)}`,
        tokens_in: dispatchRes.tokens_in,
        tokens_out: dispatchRes.tokens_out,
        cost_usd: dispatchRes.cost_usd,
        duration_ms: dispatchRes.duration_ms,
        refs: { out_path: savedPath, head_sha: headSha },
      });
    }

    return {
      ok: true,
      exitCode: 0,
      explore_id: exploreId,
      actor_id: actorRes.actor_id,
      harness: scopedActor.harness,
      model: scopedActor.model || null,
      head_sha: headSha,
      byte_count: Buffer.byteLength(boundedMap, 'utf8'),
      out_path: savedPath,
      map: boundedMap,
      dispatch: dispatchRes,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      explore_id: exploreId,
      error: err.message,
    };
  } finally {
    try {
      fs.rmSync(briefFile, { force: true });
    } catch {
      // ignore temp brief cleanup failure
    }
    if (createdWt) {
      removeWorktreeLocked(absRepo, gitLockPath, wtRes.worktreePath);
    }
  }
}

export { runSwarmDoctor };
