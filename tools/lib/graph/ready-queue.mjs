import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateCiStatus } from '../integration/gh-probe.mjs';
import {
  TASK_STATES, ACTIVE_BRANCH_STATES, SATISFIED_DEP_STATES, isNonEmptyString,
  resolveBranchSha, normalizeWorktreeKey, getNodeRequiredCodeInputs,
} from './helpers.mjs';
import { validateTaskGraph, inspectBaseInputs } from './schema-ops.mjs';

export function computeReadyQueue(graph, { repoDir = null, baseDir = null, baseRef = null } = {}) {
  const validation = validateTaskGraph(graph, { repoDir, baseDir });
  if (!validation.valid) {
    return {
      ok: false,
      exitCode: 1,
      graph_id: validation.graph_id,
      valid: false,
      ready: [],
      ready_ids: [],
      ready_nodes: [],
      blocked: [],
      errors: validation.errors,
    };
  }

  const wtBase = baseDir ? path.resolve(baseDir) : repoDir ? path.resolve(repoDir) : null;
  if (graph.hold && graph.hold.active === true) {
    const holdBlocked = graph.nodes
      .filter((n) => n.state === 'PENDING' || n.state === 'READY')
      .map((n) => ({
        id: n.id,
        state: n.state,
        reasons: [`Andon hold active: ${graph.hold.reason || 'graph frozen'}`],
      }));
    return {
      ok: true,
      exitCode: 0,
      graph_id: graph.graph_id,
      hold: graph.hold,
      ready: [],
      ready_ids: [],
      ready_nodes: [],
      blocked: holdBlocked,
    };
  }

  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const lockedBranches = new Set();
  const lockedWorktrees = new Set();

  for (const n of graph.nodes) {
    if (ACTIVE_BRANCH_STATES.has(n.state)) {
      if (isNonEmptyString(n.branch)) lockedBranches.add(n.branch.trim());
      if (isNonEmptyString(n.worktree)) {
        const wkey = normalizeWorktreeKey(n.worktree, wtBase);
        if (wkey) lockedWorktrees.add(wkey);
      }
    }
  }

  const readyNodes = [];
  const blocked = [];

  for (const node of graph.nodes) {
    if (node.state !== 'PENDING' && node.state !== 'READY') {
      continue;
    }

    const reasons = [];
    if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) {
      reasons.push(`invalidated by [${node.invalidated_by.join(', ')}]`);
    }

    const reqInputs = getNodeRequiredCodeInputs(node);
    const unmetDeps = [...new Set([...(node.depends_on || []), ...reqInputs])].filter((depId) => {
      const depNode = nodeById.get(depId);
      return !depNode || !SATISFIED_DEP_STATES.has(depNode.state);
    });
    if (unmetDeps.length > 0) {
      reasons.push(`waiting on dependencies [${unmetDeps.join(', ')}]`);
    }

    let missingIntegratedInputs = null;
    if (unmetDeps.length === 0 && reqInputs.length > 0) {
      const baseCheck = inspectBaseInputs(graph, node, { repoDir, baseRef });
      if (!baseCheck.ok) {
        missingIntegratedInputs = baseCheck;
        reasons.push(
          `missing required integrated input(s) on base "${baseCheck.base_ref}": [${baseCheck.missing_required.join(', ')}]`,
        );
      }
    }

    if (isNonEmptyString(node.branch) && lockedBranches.has(node.branch.trim())) {
      reasons.push(`branch "${node.branch}" locked by active writer`);
    }
    const nodeWtKey = isNonEmptyString(node.worktree) ? normalizeWorktreeKey(node.worktree, wtBase) : null;
    if (nodeWtKey && lockedWorktrees.has(nodeWtKey)) {
      reasons.push(`worktree "${node.worktree}" locked by active writer`);
    }

    if (reasons.length === 0) {
      readyNodes.push(node);
    } else {
      blocked.push({
        id: node.id,
        state: node.state,
        reasons,
        ...(missingIntegratedInputs
          ? {
              code: 'MISSING_INTEGRATED_INPUTS',
              missing_inputs: missingIntegratedInputs.missing_required,
              base_ref: missingIntegratedInputs.base_ref,
              base_sha: missingIntegratedInputs.base_sha,
            }
          : {}),
      });
    }
  }

  const readyIds = readyNodes.map((n) => n.id);
  return {
    ok: true,
    exitCode: 0,
    graph_id: graph.graph_id,
    ready: readyIds,
    ready_ids: readyIds,
    ready_nodes: readyNodes,
    blocked,
  };
}

export const getReadyQueue = computeReadyQueue;

function probePhysicalSideEffectMs(node, repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) return NaN;
  const absRepo = path.resolve(repoDir);
  let latestMs = NaN;
  const consider = (ms) => {
    if (Number.isFinite(ms) && (!Number.isFinite(latestMs) || ms > latestMs)) {
      latestMs = ms;
    }
  };

  if (isNonEmptyString(node.evidence_ref)) {
    const evPath = path.isAbsolute(node.evidence_ref) ? node.evidence_ref : path.join(absRepo, node.evidence_ref);
    if (fs.existsSync(evPath)) {
      try {
        consider(fs.statSync(evPath).mtimeMs);
      } catch {
        // ignore stat race
      }
    }
  }

  const targetDir =
    isNonEmptyString(node.worktree) && fs.existsSync(path.resolve(absRepo, node.worktree))
      ? path.resolve(absRepo, node.worktree)
      : absRepo;
  if (isNonEmptyString(node.branch)) {
    try {
      const iso = execFileSync('git', ['-C', targetDir, 'log', '-1', '--format=%cI', node.branch.trim()], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 2000,
        shell: false,
      }).trim();
      if (iso) consider(new Date(iso).getTime());
    } catch {
      // ignore missing branch during stall probe
    }
  }

  return latestMs;
}

export function detectWaitVsStall(graph, { ciData = null, stallThresholdMs = 300000, now = null, repoDir = null } = {}) {
  if (!graph || !Array.isArray(graph.nodes)) {
    return { ok: false, exitCode: 2, error: 'Invalid graph object', waiting: [], stalled: [], active: [] };
  }

  let nowMs = Date.now();
  if (now !== null && now !== undefined) {
    if ((typeof now !== 'string' && typeof now !== 'number' && !(now instanceof Date)) || (typeof now === 'string' && !now.trim())) {
      return { ok: false, exitCode: 2, error: `Invalid --now timestamp: "${now}"`, waiting: [], stalled: [], active: [] };
    }
    nowMs = new Date(now).getTime();
    if (!Number.isFinite(nowMs)) {
      return { ok: false, exitCode: 2, error: `Invalid --now timestamp: "${now}"`, waiting: [], stalled: [], active: [] };
    }
  }

  let threshold = 300000;
  if (stallThresholdMs !== null && stallThresholdMs !== undefined) {
    const parsed = typeof stallThresholdMs === 'string' && stallThresholdMs.trim() === '' ? NaN : Number(stallThresholdMs);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return {
        ok: false,
        exitCode: 2,
        error: `Invalid --stale-ms threshold "${stallThresholdMs}": expected non-negative finite number`,
        waiting: [],
        stalled: [],
        active: [],
      };
    }
    threshold = parsed;
  }

  const ciEval = ciData !== null && ciData !== undefined ? evaluateCiStatus(ciData) : null;
  const ciPending = Boolean(ciEval && ciEval.ci_status === 'pending');

  const ciScope = { taskIds: new Set(), branches: new Set(), shas: new Set(), hasExplicitScope: false };
  if (ciPending && ciData && typeof ciData === 'object') {
    const collectScope = (obj) => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
      for (const tk of [obj.task_id, obj.taskId]) {
        if (isNonEmptyString(tk)) ciScope.taskIds.add(tk.trim());
      }
      for (const br of [obj.branch, obj.ref]) {
        if (isNonEmptyString(br)) ciScope.branches.add(br.trim().replace(/^refs\/heads\//, ''));
      }
      for (const sha of [obj.head_sha, obj.commit_sha, obj.sha, obj.commit?.oid]) {
        if (isNonEmptyString(sha)) ciScope.shas.add(sha.trim().toLowerCase());
      }
    };
    collectScope(ciData);
    if (isNonEmptyString(ciEval?.ci_sha)) ciScope.shas.add(ciEval.ci_sha.trim().toLowerCase());
    const rawChecks = Array.isArray(ciData) ? ciData : Array.isArray(ciData.checks) ? ciData.checks : [];
    for (const item of rawChecks) collectScope(item);
    ciScope.hasExplicitScope = ciScope.taskIds.size > 0 || ciScope.branches.size > 0 || ciScope.shas.size > 0;
  }

  const verifyingNodes = graph.nodes.filter((n) => n && n.state === 'VERIFYING');
  const hasExplicitWaitingVerifying = verifyingNodes.some((n) => isNonEmptyString(n.waiting_on));

  const ciPendingAppliesToNode = (node) => {
    if (!ciPending || node.state !== 'VERIFYING') return false;
    // Active local reviewer claim means this node is running local review, not waiting on remote CI.
    if (node.reviewer_claim || isNonEmptyString(node.reviewer_dispatch_id)) return false;
    if (ciScope.hasExplicitScope) {
      if (isNonEmptyString(node.id) && ciScope.taskIds.has(node.id.trim())) return true;
      if (isNonEmptyString(node.branch)) {
        const cleanBranch = node.branch.trim().replace(/^refs\/heads\//, '');
        if (ciScope.branches.has(cleanBranch)) return true;
      }
      const candidateShas = [node.ready_sha, node.merged_sha];
      if (repoDir && isNonEmptyString(node.branch) && !node.branch.trim().startsWith('-')) {
        candidateShas.push(resolveBranchSha(repoDir, `refs/heads/${node.branch.trim()}`));
      }
      if (candidateShas.some((s) => isNonEmptyString(s) && ciScope.shas.has(s.trim().toLowerCase()))) {
        return true;
      }
      return false;
    }
    return !hasExplicitWaitingVerifying && verifyingNodes.length === 1;
  };

  const waiting = [];
  const stalled = [];
  const active = [];

  for (const node of graph.nodes) {
    const waitingOnCi = ciPendingAppliesToNode(node);
    if (node.state === 'BLOCKED' || node.state === 'NEEDS_DECISION' || isNonEmptyString(node.waiting_on) || waitingOnCi) {
      waiting.push({
        id: node.id,
        state: node.state,
        classification: 'WAITING',
        stalled: false,
        waiting_on: node.waiting_on || (waitingOnCi ? 'ci' : node.state.toLowerCase()),
        reason: node.waiting_reason || (waitingOnCi ? (ciEval.blockers[0] || 'CI checks pending') : `Waiting in ${node.state}`),
      });
      continue;
    }

    if (node.state === 'RUNNING' || node.state === 'VERIFYING') {
      const hbRaw = node.last_heartbeat_at ?? node.last_heartbeat ?? node.updated_at ?? null;
      const hbMs = isNonEmptyString(hbRaw) || typeof hbRaw === 'number' ? new Date(hbRaw).getTime() : NaN;
      if (!Number.isFinite(hbMs)) {
        stalled.push({
          id: node.id,
          state: node.state,
          owner: node.owner,
          classification: 'STALLED',
          stalled: true,
          heartbeat_age_ms: null,
          stall_threshold_ms: threshold,
          invalid_heartbeat: hbRaw !== null,
          reason: hbRaw !== null ? `Invalid heartbeat timestamp "${hbRaw}"` : 'Missing heartbeat timestamp',
          action_required: 'recover-worker',
        });
        continue;
      }

      const ageMs = Math.max(0, nowMs - hbMs);
      const sideEffectMs = ageMs > threshold && repoDir ? probePhysicalSideEffectMs(node, repoDir) : NaN;
      const sideEffectAgeMs = Number.isFinite(sideEffectMs) ? Math.max(0, nowMs - sideEffectMs) : null;

      if (ageMs > threshold && (sideEffectAgeMs === null || sideEffectAgeMs > threshold)) {
        stalled.push({
          id: node.id,
          state: node.state,
          owner: node.owner,
          classification: 'STALLED',
          stalled: true,
          heartbeat_age_ms: ageMs,
          ...(sideEffectAgeMs !== null ? { side_effect_age_ms: sideEffectAgeMs } : {}),
          stall_threshold_ms: threshold,
          action_required: 'recover-worker',
        });
      } else {
        active.push({
          id: node.id,
          state: node.state,
          owner: node.owner,
          classification: 'ACTIVE',
          stalled: false,
          heartbeat_age_ms: ageMs,
          ...(sideEffectAgeMs !== null ? { side_effect_age_ms: sideEffectAgeMs, liveness_source: 'physical-side-effect' } : {}),
        });
      }
    }
  }

  return {
    ok: stalled.length === 0,
    exitCode: stalled.length > 0 ? 1 : 0,
    graph_id: graph.graph_id ?? null,
    stall_threshold_ms: threshold,
    waiting,
    stalled,
    active,
  };
}

export const checkStalls = detectWaitVsStall;

export function getGraphStatus(graph, { ciData = null, stallThresholdMs = 300000, now = null, repoDir = null, baseDir = null } = {}) {
  const validation = validateTaskGraph(graph, { repoDir, baseDir });
  const counts = {};
  for (const st of TASK_STATES) counts[st] = 0;
  for (const n of graph?.nodes || []) {
    if (n && typeof n.state === 'string' && Object.hasOwn(counts, n.state)) {
      counts[n.state]++;
    }
  }

  const readyRes = validation.valid ? computeReadyQueue(graph, { repoDir, baseDir }) : { ready: [], blocked: [] };
  const stallRes = detectWaitVsStall(graph, { ciData, stallThresholdMs, now, repoDir });
  const invalidatedNodes = (graph?.nodes || []).filter((n) => Array.isArray(n.invalidated_by) && n.invalidated_by.length > 0).map((n) => n.id);
  const ok = validation.valid && stallRes.exitCode !== 2;
  const exitCode = stallRes.exitCode === 2 ? 2 : validation.valid ? 0 : 1;

  return {
    ok,
    exitCode,
    ...(stallRes.error ? { error: stallRes.error } : {}),
    graph_id: graph?.graph_id ?? null,
    ...(graph?.hold?.active ? { hold: graph.hold } : {}),
    contract_ref: graph?.contract_ref ?? null,
    updated_at: graph?.updated_at ?? null,
    valid: validation.valid,
    cycle_detected: validation.cycle_detected,
    ownership_conflicts: validation.ownership_conflicts,
    errors: validation.errors,
    node_count: validation.node_count,
    counts,
    ready: readyRes.ready,
    blocked: readyRes.blocked,
    waiting: stallRes.waiting,
    stalled: stallRes.stalled,
    invalidated_nodes: invalidatedNodes,
    nodes: graph?.nodes || [],
  };
}

export function listTasks(graph, { repoDir = null, baseDir = null } = {}) {
  const status = getGraphStatus(graph, { repoDir, baseDir });
  return {
    ok: status.ok,
    exitCode: status.exitCode,
    graph_id: status.graph_id,
    valid: status.valid,
    node_count: status.node_count,
    counts: status.counts,
    ready: status.ready,
    tasks: (graph?.nodes || []).map((n) => ({
      id: n.id,
      title: n.title,
      state: n.state,
      owner: n.owner,
      branch: n.branch,
      depends_on: n.depends_on,
      invalidated_by: n.invalidated_by,
    })),
    errors: status.errors,
  };
}
