import fs from 'node:fs';
import path from 'node:path';
import { isProcessAlive, readNdjsonSafe, sanitizeSecrets, updateJsonAtomicSync } from '../store-lock.mjs';
import { appendDecisionLog, transitionTask } from '../task-graph.mjs';
import { recordDispatchEvent } from '../dispatch.mjs';
import { isNonEmptyString, runGit, buildNormalizedPremise } from './helpers.mjs';

export function resolveGitLockPath(absRepo, runsDir) {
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

export function resolveGraphAndLedgerPaths(repoDir, graphPath) {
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

export function loadControlPlaneContract(absRepo, graph, node) {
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

export function extractTaskFailureHistory(ledgerPath, taskId) {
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

export function resolveMaxProductAttempts(contract, node) {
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

export function getIgnoredDispatchResultIndices(records, taskId) {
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

export function countTaskAttempts(ledgerPath, taskId, role = 'worker-owner', node = null) {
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

export function countConsecutiveInfraFailures(ledgerPath, taskId, role = 'worker-owner') {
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

export function markRetryBudgetExhausted({ absGraph, absRepo, graphId, ledgerPath, node, consumed, maxAttempts, maxRetries }) {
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

export function extractHandoffNotesFromText(text) {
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

export function getLastFailureSummary(ledgerPath, taskId) {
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

export function claimBlocked(taskId, error = 'Task is already running or the worker claim has changed', extra = {}) {
  return { ok: false, exitCode: 1, status: 'BLOCKED', code: 'WORKER_CLAIM_BLOCKED', task_id: taskId, error, ...extra };
}

export function hasValidOwnerHistory({ owner_history: history = [] }) {
  return Array.isArray(history) && history.every(isNonEmptyString);
}

export function ownsClaim(node, claim) {
  return node?.state === 'RUNNING' && node.owner === claim.actor && node.branch === claim.node.branch &&
    node.worker_dispatch_id === claim.id;
}

export function readLiveDocSafe(liveDir, taskId) {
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

export function liveDocMatchesDispatch(liveDoc, dispatchId) {
  return Boolean(
    liveDoc &&
    isNonEmptyString(dispatchId) &&
    (liveDoc.dispatch_id === dispatchId || liveDoc.parent_dispatch_id === dispatchId),
  );
}

export function inspectClaimLiveness(node, liveDoc, role = 'worker-owner') {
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
