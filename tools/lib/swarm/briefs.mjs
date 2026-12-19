import fs from 'node:fs';
import path from 'node:path';
import { compileBrief } from '../context-compiler.mjs';
import { loadLayeredProfiles, recordDispatchEvent, resolveActor } from '../dispatch.mjs';
import { sanitizeSecrets, writeFileAtomicSync } from '../store-lock.mjs';
import { computeReadyQueue, inspectBaseInputs, validateTaskGraph } from '../task-graph.mjs';
import { getNodeRequiredCodeInputs } from '../graph/helpers.mjs';
import { SATISFIED_STATES, resolveSpCliCommand, runGit } from './helpers.mjs';
import { workerScope } from './scope-fence.mjs';
import {
  resolveGraphAndLedgerPaths, loadControlPlaneContract, resolveMaxProductAttempts,
  countTaskAttempts, getLastFailureSummary,
} from './state.mjs';
import { prepareWorktreeLocked } from './recovery.mjs';

export function buildWorkerBriefText({ taskId, contract, graph, ledgerPath, failureSummary, branch, maxBytes, policies }) {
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

export function buildReviewerBriefText({ taskId, node, contract, wtPath, receipt }) {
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
    if (getNodeRequiredCodeInputs(n).length > 0) {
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
