import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readNdjsonSafe } from '../tools/lib/store-lock.mjs';
import { execSwarmTask, prepareSwarm, runSwarm } from '../tools/lib/swarm-runner.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function makeRetryFixture(t, {
  maxRetries = 0,
  nodeMaxRetries = undefined,
  fallbackModel = undefined,
  twoSlices = false,
  independentRequired = true,
} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v036-retry-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));

  const repoDir = path.join(base, 'repo');
  const worktreeRoot = path.join(base, 'worktrees');
  const userProfilePath = path.join(base, 'user.json');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });

  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'retry@local');
  git(repoDir, 'config', 'user.name', 'retry');

  fs.writeFileSync(path.join(repoDir, 'src', 'a.txt'), '0\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.txt'), '0\n');
  fs.writeFileSync(
    path.join(repoDir, 'verify.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "const target = process.argv[2] || 'a';",
      "if (readFileSync(`src/${target}.txt`, 'utf8').trim() !== 'ok') process.exit(1);",
      "console.log(JSON.stringify({ verdict: 'PASS' }));",
    ].join('\n'),
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-qm', 'init');

  const contractRef = '.stackpowers/contract.json';
  const contract = {
    id: 'retry-036',
    revision: 1,
    intent: 'Enforce bounded retries across restart',
    goal: 'Update a.txt cleanly within retry budget',
    non_goals: ['Unbounded retry loops'],
    invariants: ['Respect budget.max_retries'],
    acceptance: ['node verify.mjs a passes'],
    verification: { strategy: 'node', independent_required: independentRequired, require_ci: false },
    scope: { allowed_paths: ['src/a.txt', 'src/b.txt'] },
    endpoint: 'accepted',
    authority: { allow_write: true, allow_merge: false, owner: 'orchestrator' },
    budget: { max_retries: maxRetries, stop_on_blocked: true },
  };
  const nodes = [
    {
      id: 'slice-a',
      title: 'Slice A',
      state: 'READY',
      owner: null,
      branch: 'sp/slice-a',
      worktree: null,
      depends_on: [],
      contract_ref: contractRef,
      evidence_ref: null,
      invalidated_by: [],
      allowed_paths: ['src/a.txt'],
      ...(nodeMaxRetries !== undefined ? { max_retries: nodeMaxRetries } : {}),
      verify_spec: { command: 'node', args: ['verify.mjs', 'a'] },
    },
  ];
  if (twoSlices) {
    nodes.push({
      id: 'slice-b',
      title: 'Slice B',
      state: 'READY',
      owner: null,
      branch: 'sp/slice-b',
      worktree: null,
      depends_on: [],
      contract_ref: contractRef,
      evidence_ref: null,
      invalidated_by: [],
      allowed_paths: ['src/b.txt'],
      verify_spec: { command: 'node', args: ['verify.mjs', 'b'] },
    });
  }

  const graph = {
    graph_id: 'retry-dag',
    integration_branch: 'main',
    contract_ref: contractRef,
    nodes,
  };
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  fs.writeFileSync(path.join(repoDir, contractRef), JSON.stringify(contract, null, 2));
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2));
  fs.writeFileSync(
    userProfilePath,
    JSON.stringify({
      schema_version: 1,
      security_ceilings: { allowed_harnesses: ['mock'], enforce_read_only: true },
      actors: {
        writer: {
          harness: 'mock',
          model: 'primary-model',
          ...(fallbackModel ? { fallback_model: fallbackModel } : {}),
        },
        auditor: { harness: 'mock', model: 'review-model', read_only: true },
      },
      routes: {
        'worker-owner': { T2: 'writer' },
        reviewer: { T3: 'auditor' },
      },
    }),
  );

  const ledgerPath = path.join(repoDir, '.stackpowers', 'runs', 'dispatch-ledger.jsonl');
  const readGraph = () => JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  return {
    repoDir,
    graphPath,
    ledgerPath,
    readGraph,
    baseOpts: { repoDir, graphPath, userProfilePath, worktreeRoot, capabilities: {} },
  };
}

function commitFile(cwd, rel, content) {
  fs.writeFileSync(path.join(cwd, rel), content);
  git(cwd, 'add', rel);
  git(cwd, 'commit', '-qm', `update ${rel}`);
}

test('O: max_retries=0 allows strictly one primary attempt across 3 rounds and across restart', async (t) => {
  const fx = makeRetryFixture(t, { maxRetries: 0 });
  let workerCalls = 0;

  const run1 = await runSwarm({
    ...fx.baseOpts,
    maxRounds: 3,
    noPilot: true,
    mockHandler: async ({ cwd }) => {
      workerCalls++;
      commitFile(cwd, 'src/a.txt', 'still-wrong\n');
      return { status: 'ok', final_message: 'tried fixing a' };
    },
  });

  assert.equal(run1.ok, false);
  assert.equal(workerCalls, 1);
  const nodeAfterRun1 = fx.readGraph().nodes[0];
  assert.equal(nodeAfterRun1.state, 'NEEDS_DECISION');
  assert.equal(nodeAfterRun1.product_attempts, 1);
  assert.equal(run1.results[0].result.code, 'RETRY_BUDGET_EXHAUSTED');

  // Even if state is manually reset to NEEDS_FIX and a new session resumes, consumed attempts cannot reset
  const resetGraph = fx.readGraph();
  resetGraph.nodes[0].state = 'NEEDS_FIX';
  fs.writeFileSync(fx.graphPath, JSON.stringify(resetGraph, null, 2));

  const prep = prepareSwarm({ ...fx.baseOpts, dryRun: true });
  assert.equal(prep.plans.length, 0);
  assert.equal(prep.exhausted[0].code, 'RETRY_BUDGET_EXHAUSTED');

  const run2 = await runSwarm({
    ...fx.baseOpts,
    maxRounds: 3,
    noPilot: true,
    mockHandler: async () => {
      workerCalls++;
      return { status: 'ok' };
    },
  });
  assert.equal(run2.ok, false);
  assert.equal(workerCalls, 1);
  assert.equal(fx.readGraph().nodes[0].state, 'NEEDS_DECISION');

  // Even if ledger is deleted before restarting, persisted node.product_attempts still blocks retry
  fs.rmSync(fx.ledgerPath, { force: true });
  const resetAgain = fx.readGraph();
  resetAgain.nodes[0].state = 'NEEDS_FIX';
  fs.writeFileSync(fx.graphPath, JSON.stringify(resetAgain, null, 2));

  const execAfterRestart = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async () => {
      workerCalls++;
      return { status: 'ok' };
    },
  });
  assert.equal(execAfterRestart.ok, false);
  assert.equal(execAfterRestart.code, 'RETRY_BUDGET_EXHAUSTED');
  assert.equal(workerCalls, 1);
});

test('O: reviewer FAIL under max_retries=0 stops immediately without a second worker attempt', async (t) => {
  const fx = makeRetryFixture(t, { maxRetries: 0 });
  let workerCalls = 0;
  let reviewerCalls = 0;

  const runRes = await runSwarm({
    ...fx.baseOpts,
    maxRounds: 3,
    noPilot: true,
    mockHandler: async ({ actor, cwd }) => {
      if (actor.read_only) {
        reviewerCalls++;
        return { status: 'ok', final_message: 'VERDICT: FAIL' };
      }
      workerCalls++;
      commitFile(cwd, 'src/a.txt', 'ok\n');
      return { status: 'ok', final_message: 'updated a' };
    },
  });

  assert.equal(runRes.ok, false);
  assert.equal(workerCalls, 1);
  assert.equal(reviewerCalls, 1);
  assert.equal(fx.readGraph().nodes[0].state, 'NEEDS_DECISION');
  assert.equal(runRes.results[0].result.code, 'RETRY_BUDGET_EXHAUSTED');
});

test('O: transport fallback is distinguished from a new product fix attempt', async (t) => {
  // 1. Primary hits 429 infra_failed -> fallback_model runs and fails product verifier -> counts as 1 product attempt (not 0, not 2)
  const fxFail = makeRetryFixture(t, { maxRetries: 0, fallbackModel: 'backup-model' });
  const modelsFail = [];
  const resFail = await runSwarm({
    ...fxFail.baseOpts,
    maxRounds: 3,
    noPilot: true,
    mockHandler: async ({ model, cwd }) => {
      modelsFail.push(model);
      if (model === 'primary-model') {
        return { status: 'infra_failed', error: '429 rate limit' };
      }
      commitFile(cwd, 'src/a.txt', 'wrong\n');
      return { status: 'ok', final_message: 'fallback wrote wrong value' };
    },
  });
  assert.equal(resFail.ok, false);
  assert.deepEqual(modelsFail, ['primary-model', 'backup-model']);
  assert.equal(fxFail.readGraph().nodes[0].state, 'NEEDS_DECISION');
  assert.equal(fxFail.readGraph().nodes[0].product_attempts, 1);

  // 2. Primary hits 429 infra_failed (no fallback) twice, then round 3 succeeds -> still only 1 product attempt under max_retries=0, zero E03 pollution
  const fxPureInfra = makeRetryFixture(t, { maxRetries: 0 });
  let calls = 0;
  const resPure = await runSwarm({
    ...fxPureInfra.baseOpts,
    maxRounds: 5,
    noPilot: true,
    mockHandler: async ({ actor, cwd }) => {
      if (actor.read_only) return { status: 'ok', final_message: 'VERDICT: PASS' };
      calls++;
      if (calls <= 2) {
        return { status: 'infra_failed', error: '503 upstream transport error' };
      }
      commitFile(cwd, 'src/a.txt', 'ok\n');
      return { status: 'ok', final_message: 'succeeded after transport retries' };
    },
  });
  assert.equal(resPure.ok, true, JSON.stringify(resPure));
  assert.equal(calls, 3);
  assert.equal(fxPureInfra.readGraph().nodes[0].state, 'ACCEPTED');
  assert.equal(fxPureInfra.readGraph().nodes[0].product_attempts, 1);
  const { records } = readNdjsonSafe(fxPureInfra.ledgerPath);
  assert.equal(records.some((r) => r.kind === 'T0_GATE_FAIL' || r.kind === 'PREMISE_BREAKER_TRIPPED'), false);
});

test('O: same-premise stop and retry budget cap apply independently; disjoint sibling stays runnable', async (t) => {
  // 1. High max_retries=5 still stops at attempt 2 when premise repeats (E03)
  const fxPremise = makeRetryFixture(t, { maxRetries: 5 });
  let pCalls = 0;
  const pRun = await runSwarm({
    ...fxPremise.baseOpts,
    maxRounds: 6,
    noPilot: true,
    mockHandler: async ({ cwd }) => {
      pCalls++;
      commitFile(cwd, 'src/a.txt', `bad-${pCalls}\n`);
      return { status: 'ok' };
    },
  });
  assert.equal(pRun.ok, false);
  assert.equal(pCalls, 2);
  assert.equal(pRun.results[1].result.code, 'E03_SAME_PREMISE_LOOP');
  assert.equal(fxPremise.readGraph().nodes[0].state, 'NEEDS_DECISION');

  // 2. Different premises still stop at max_retries=1 (2 total attempts) via RETRY_BUDGET_EXHAUSTED
  const fxBudget = makeRetryFixture(t, { maxRetries: 1 });
  let bCalls = 0;
  const bRun = await runSwarm({
    ...fxBudget.baseOpts,
    maxRounds: 5,
    noPilot: true,
    mockHandler: async ({ cwd }) => {
      bCalls++;
      if (bCalls === 1) {
        // Premise 1: OUT_OF_SCOPE_EDIT
        commitFile(cwd, 'src/b.txt', 'wrong-file\n');
      } else {
        // Revert out-of-scope file and fail T0 verifier instead (Premise 2: T0_VERIFIER_FAIL)
        commitFile(cwd, 'src/b.txt', '0\n');
        commitFile(cwd, 'src/a.txt', 'wrong-value\n');
      }
      return { status: 'ok' };
    },
  });
  assert.equal(bRun.ok, false);
  assert.equal(bCalls, 2);
  assert.equal(bRun.results[1].result.code, 'RETRY_BUDGET_EXHAUSTED');
  assert.equal(bRun.results[1].result.premise_breaker.blocked, false);
  assert.equal(fxBudget.readGraph().nodes[0].state, 'NEEDS_DECISION');

  // 3. Disjoint sibling slice-b stays runnable and reaches ACCEPTED when slice-a exhausts retries
  const fxSibling = makeRetryFixture(t, { maxRetries: 0, twoSlices: true });
  const sRun = await runSwarm({
    ...fxSibling.baseOpts,
    maxRounds: 5,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler: async ({ actor, cwd }) => {
      if (actor.read_only) return { status: 'ok', final_message: 'VERDICT: PASS' };
      const taskName = path.basename(cwd);
      if (taskName === 'slice-a') {
        commitFile(cwd, 'src/a.txt', 'fail\n');
      } else {
        commitFile(cwd, 'src/b.txt', 'ok\n');
      }
      return { status: 'ok' };
    },
  });
  assert.equal(sRun.ok, false);
  const states = Object.fromEntries(fxSibling.readGraph().nodes.map((n) => [n.id, n.state]));
  assert.equal(states['slice-a'], 'NEEDS_DECISION');
  assert.equal(states['slice-b'], 'ACCEPTED');
});

test('O: prepareSwarm selects runnable disjoint sibling under maxConcurrency=1 when earlier candidate is exhausted', (t) => {
  const fx = makeRetryFixture(t, { maxRetries: 0, twoSlices: true });
  const graph = fx.readGraph();
  graph.nodes[0].product_attempts = 1; // slice-a exhausted under max_retries=0 (maxAttempts=1)
  fs.writeFileSync(fx.graphPath, JSON.stringify(graph, null, 2));

  const prep = prepareSwarm({
    ...fx.baseOpts,
    maxConcurrency: 1,
    noPilot: true,
    dryRun: true,
  });

  assert.equal(prep.ok, true, JSON.stringify(prep));
  assert.deepEqual(
    prep.exhausted.map((e) => ({ task_id: e.task_id, code: e.code })),
    [{ task_id: 'slice-a', code: 'RETRY_BUDGET_EXHAUSTED' }],
  );
  assert.deepEqual(
    prep.plans.map((p) => p.task_id),
    ['slice-b'],
  );
});

test('O: blocked worker dispatch (e.g. E10 missing binary) transitions to BLOCKED without burning product_attempts', async (t) => {
  const fx = makeRetryFixture(t, { maxRetries: 0 });
  const blockedRes = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async () => ({ status: 'blocked', error: 'E10_CLI_ABSENT: Harness binary missing' }),
  });

  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.state, 'BLOCKED');
  assert.equal(blockedRes.code, 'WORKER_BLOCKED');
  assert.equal(blockedRes.attempts_consumed, 0);

  const nodeAfterBlock = fx.readGraph().nodes[0];
  assert.equal(nodeAfterBlock.state, 'BLOCKED');
  assert.equal(nodeAfterBlock.product_attempts, undefined);
  assert.equal(nodeAfterBlock.worker_dispatch_id, undefined);
  assert.equal(nodeAfterBlock.worker_claim, undefined);

  const { records } = readNdjsonSafe(fx.ledgerPath);
  assert.equal(records.some((r) => r.kind === 'T0_GATE_FAIL' && r.task_id === 'slice-a'), false);

  // After operator restores binary and reopens BLOCKED -> READY, task still gets its primary attempt under max_retries=0
  const g = fx.readGraph();
  g.nodes[0].state = 'READY';
  fs.writeFileSync(fx.graphPath, JSON.stringify(g, null, 2));

  const resumed = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'ok\n');
      return { status: 'ok', final_message: 'completed after binary restored' };
    },
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.state, 'VERIFYING');
  assert.equal(fx.readGraph().nodes[0].product_attempts, 1);
});
