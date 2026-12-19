import fs from 'node:fs';
import path from 'node:path';
import { generateBudgetReport } from '../budget.mjs';
import { loadLayeredProfiles, recordDispatchEvent } from '../dispatch.mjs';
import { isProcessAlive, readNdjsonSafe } from '../store-lock.mjs';
import { computeReadyQueue, inspectBaseInputs, normalizeWorktreeKey } from '../task-graph.mjs';
import { getNodeRequiredCodeInputs } from '../graph/helpers.mjs';
import { pathMatchesAllowed } from '../diff-core.mjs';
import { SATISFIED_STATES, ACTIVE_BRANCH_STATES, isNonEmptyString, sleepMs } from './helpers.mjs';
import {
  resolveGraphAndLedgerPaths, loadControlPlaneContract, resolveMaxProductAttempts,
  countTaskAttempts, markRetryBudgetExhausted, readLiveDocSafe, inspectClaimLiveness,
} from './state.mjs';
import { recoverSwarmTask } from './recovery.mjs';
import { prepareSwarm } from './briefs.mjs';
import { execSwarmTask } from './worker-exec.mjs';

export const DEFAULT_SHARED_CONFIG_GLOBS = [
  'package.json',
  '*-lock.*',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'Cargo.lock',
  'go.sum',
  'tsconfig*.json',
  'migrations/**',
];

function getDeclaredNodePaths(node) {
  const out = [];
  for (const field of ['allowed_paths', 'touch_paths']) {
    if (!Array.isArray(node?.[field])) continue;
    for (const p of node[field]) {
      if (isNonEmptyString(p)) out.push(p.trim());
    }
  }
  return out;
}

export function getSharedConfigPathsForNode(node, globs = DEFAULT_SHARED_CONFIG_GLOBS) {
  const patterns = Array.isArray(globs) && globs.length > 0 ? globs : DEFAULT_SHARED_CONFIG_GLOBS;
  const matched = new Set();
  for (const p of getDeclaredNodePaths(node)) {
    if (p.startsWith('!')) continue;
    if (pathMatchesAllowed(p, patterns)) matched.add(p);
  }
  return [...matched];
}

export function findSharedConfigOverlap(nodeA, nodeB, globs = DEFAULT_SHARED_CONFIG_GLOBS) {
  const aPaths = getSharedConfigPathsForNode(nodeA, globs);
  if (aPaths.length === 0) return [];
  const bSet = new Set(getSharedConfigPathsForNode(nodeB, globs));
  return aPaths.filter((p) => bSet.has(p));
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
  sharedConfigGlobs = null,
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
          if (getNodeRequiredCodeInputs(n).length > 0) {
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
      const effectiveSharedGlobs =
        Array.isArray(sharedConfigGlobs) && sharedConfigGlobs.length > 0
          ? sharedConfigGlobs
          : Array.isArray(graph.shared_config_globs) && graph.shared_config_globs.length > 0
            ? graph.shared_config_globs
            : Array.isArray(profRes.profiles.defaults?.shared_config_globs) && profRes.profiles.defaults.shared_config_globs.length > 0
              ? profRes.profiles.defaults.shared_config_globs
              : DEFAULT_SHARED_CONFIG_GLOBS;
      const heldSharedConfigs = new Set();
      for (const activeId of inFlight.keys()) {
        const activeNode = nodeById.get(activeId);
        for (const p of getSharedConfigPathsForNode(activeNode, effectiveSharedGlobs)) {
          heldSharedConfigs.add(p);
        }
      }
      let launchedInWave = 0;
      while (inFlight.size < cap && runnable.length > 0) {
        const next = runnable.shift();
        const nextNode = nodeById.get(next.id);
        if (next.role === 'worker-owner' && nextNode && hasActiveOwnershipConflict(nextNode, waveBranches, waveWorktrees)) {
          continue;
        }
        const nextSharedPaths =
          next.role === 'worker-owner' && nextNode
            ? getSharedConfigPathsForNode(nextNode, effectiveSharedGlobs)
            : [];
        if (nextSharedPaths.some((p) => heldSharedConfigs.has(p))) {
          continue;
        }
        if (launchedInWave > 0 && configuredStaggerMs > 0) {
          await sleepMs(configuredStaggerMs);
        }
        if (next.role === 'worker-owner' && nextNode) {
          if (isNonEmptyString(nextNode.branch)) waveBranches.add(nextNode.branch.trim());
          const wtKey = isNonEmptyString(nextNode.worktree) ? normalizeWorktreeKey(nextNode.worktree, absRepo) : null;
          if (wtKey) waveWorktrees.add(wtKey);
          for (const p of nextSharedPaths) heldSharedConfigs.add(p);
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

export function readLiveWorkers(liveDir) {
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
