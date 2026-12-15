import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readNdjsonSafe, withFileLock } from '../tools/lib/store-lock.mjs';
import {
  cancelSwarmTask,
  execSwarmTask,
  prepareSwarm,
  recoverSwarmTask,
  runSwarm,
} from '../tools/lib/swarm-runner.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const SWARM_URL = pathToFileURL(path.join(REPO_ROOT, 'tools', 'lib', 'swarm-runner.mjs')).href;

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function makeSwarmFixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v036-own-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));

  const repoDir = path.join(base, 'repo');
  const worktreeRoot = path.join(base, 'worktrees');
  const userProfilePath = path.join(base, 'user.json');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });

  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'own@local');
  git(repoDir, 'config', 'user.name', 'own');

  fs.writeFileSync(path.join(repoDir, 'src', 'a.txt'), '0\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.txt'), '0\n');
  fs.writeFileSync(
    path.join(repoDir, 'verify.mjs'),
    [
      "import { readFileSync } from 'node:fs';",
      "const target = process.argv[2] || 'a';",
      "const expected = target === 'a' ? 'a-ok' : 'b-ok';",
      "if (readFileSync(`src/${target}.txt`, 'utf8').trim() !== expected) process.exit(1);",
      "console.log(JSON.stringify({ verdict: 'PASS' }));",
    ].join('\n'),
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-qm', 'init');

  const contractRef = '.stackpowers/contract.json';
  const contract = {
    id: 'own-036',
    revision: 1,
    intent: 'Enforce atomic task claims across concurrent callers',
    goal: 'Update a.txt and b.txt safely',
    non_goals: ['Unrelated changes'],
    invariants: ['Single writer per task'],
    acceptance: ['node verify.mjs a and b pass'],
    verification: { strategy: 'node', independent_required: true, require_ci: false },
    scope: { allowed_paths: ['src/a.txt', 'src/b.txt'] },
    endpoint: 'accepted',
    authority: { allow_write: true, allow_merge: false, owner: 'orchestrator' },
    budget: { max_retries: 2 },
  };
  const graph = {
    graph_id: 'own-dag',
    integration_branch: 'main',
    contract_ref: contractRef,
    nodes: [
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
        verify_spec: { command: 'node', args: ['verify.mjs', 'a'] },
      },
      {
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
      },
    ],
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
        writer: { harness: 'mock' },
        auditor: { harness: 'mock', read_only: true },
      },
      routes: {
        'worker-owner': { T2: 'writer' },
        reviewer: { T3: 'auditor' },
      },
    }),
  );

  const readGraph = () => JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const ledgerPath = path.join(repoDir, '.stackpowers', 'runs', 'dispatch-ledger.jsonl');
  const liveDir = path.join(repoDir, '.stackpowers', 'runs', 'live');
  return {
    base,
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot,
    ledgerPath,
    liveDir,
    readGraph,
    baseOpts: { repoDir, graphPath, userProfilePath, worktreeRoot, capabilities: {} },
  };
}

function commitFile(cwd, rel, content) {
  fs.writeFileSync(path.join(cwd, rel), content);
  git(cwd, 'add', rel);
  git(cwd, 'commit', '-qm', `update ${rel}`);
}

test('N: dead-PID file lock is reclaimed immediately before lease timeout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v036-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'graph.lock');

  // Spawn a real child process that exits immediately so its PID is genuinely dead
  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(deadChild.status, 0);
  const deadPid = deadChild.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);

  // Freshly acquired timestamp (age ~0ms << leaseMs=30000ms) with dead PID
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid, nonce: 'crashed-holder', acquired_at: Date.now() }),
    'utf8',
  );

  const t0 = Date.now();
  const res = await withFileLock(lockPath, async () => 'reclaimed', { leaseMs: 30_000, timeoutMs: 2_000 });
  assert.equal(res, 'reclaimed');
  assert.ok(Date.now() - t0 < 1500, 'Dead-PID lock should be reclaimed well before timeout');
  assert.equal(fs.existsSync(lockPath), false);
});

test('N: barrier blocks duplicate caller for same task while disjoint task remains runnable', async (t) => {
  const fx = makeSwarmFixture(t);
  let releaseA;
  let enteredA;
  const barrierA = new Promise((r) => { releaseA = r; });
  const startedA = new Promise((r) => { enteredA = r; });
  let callsA = 0;

  const firstA = execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      callsA++;
      enteredA();
      await barrierA;
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok', final_message: 'done a' };
    },
  });

  await Promise.race([startedA, firstA.then((r) => assert.fail(JSON.stringify(r)))]);

  // Same task requested again at barrier -> BLOCKED, zero second dispatch
  const duplicateA = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: () => {
      callsA++;
      return { status: 'ok' };
    },
  });
  assert.equal(duplicateA.ok, false);
  assert.equal(duplicateA.status, 'BLOCKED');
  assert.equal(duplicateA.code, 'WORKER_CLAIM_BLOCKED');
  assert.equal(callsA, 1);

  // Disjoint sibling slice-b MUST still run and pass while slice-a is held at barrier!
  const siblingB = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-b',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/b.txt', 'b-ok\n');
      return { status: 'ok', final_message: 'done b' };
    },
  });
  assert.equal(siblingB.ok, true, JSON.stringify(siblingB));
  assert.equal(siblingB.state, 'VERIFYING');

  releaseA();
  const finalA = await firstA;
  assert.equal(finalA.ok, true, JSON.stringify(finalA));
  assert.equal(finalA.state, 'VERIFYING');
  assert.equal(callsA, 1);
});

test('N: stale recovery after real process death releases dead claim and rejects unknown legacy RUNNING claim', async (t) => {
  const fx = makeSwarmFixture(t);

  // Spawn a real child Node process that claims slice-a, signals READY, then dies abruptly via SIGKILL / process.exit(1)
  const readyFile = path.join(fx.base, 'claimed.flag');
  const scriptPath = path.join(fx.base, 'crash-worker.mjs');
  fs.writeFileSync(
    scriptPath,
    [
      `import fs from 'node:fs';`,
      `import { execSwarmTask } from ${JSON.stringify(SWARM_URL)};`,
      `await execSwarmTask({`,
      `  repoDir: ${JSON.stringify(fx.repoDir)},`,
      `  graphPath: ${JSON.stringify(fx.graphPath)},`,
      `  taskId: 'slice-a',`,
      `  userProfilePath: ${JSON.stringify(fx.userProfilePath)},`,
      `  worktreeRoot: ${JSON.stringify(fx.worktreeRoot)},`,
      `  capabilities: {},`,
      `  mockHandler: async () => {`,
      `    fs.writeFileSync(${JSON.stringify(readyFile)}, String(process.pid));`,
      `    process.exit(137);`,
      `  },`,
      `});`,
    ].join('\n'),
  );

  const child = spawn(process.execPath, [scriptPath], { stdio: 'ignore' });
  const exitCode = await new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  assert.equal(exitCode, 137);
  assert.equal(fs.existsSync(readyFile), true);
  const deadPid = Number(fs.readFileSync(readyFile, 'utf8'));
  assert.equal(deadPid, child.pid);

  // Node is stranded in RUNNING with dead owner_pid
  const stranded = fx.readGraph().nodes.find((n) => n.id === 'slice-a');
  assert.equal(stranded.state, 'RUNNING');
  assert.equal(stranded.worker_claim.owner_pid, deadPid);
  const deadDispatchId = stranded.worker_dispatch_id;
  assert.ok(deadDispatchId);

  // Dry-run CLI recover reports the dead claim without mutating
  const dryCli = spawnSync(
    process.execPath,
    [SP_BIN, 'swarm', 'recover', '--task', 'slice-a', '--graph', fx.graphPath, '--repo', fx.repoDir, '--dry-run', '--json'],
    { cwd: REPO_ROOT, encoding: 'utf8', shell: false },
  );
  assert.equal(dryCli.status, 0, dryCli.stderr);
  const dryJson = JSON.parse(dryCli.stdout);
  assert.equal(dryJson.recovered, true);
  assert.equal(dryJson.dead_pid, deadPid);
  assert.equal(dryJson.stale_dispatch_id, deadDispatchId);
  assert.equal(fx.readGraph().nodes.find((n) => n.id === 'slice-a').state, 'RUNNING');

  // Execute recovery -> transitions to NEEDS_FIX and clears claim fields
  const rec = recoverSwarmTask({ repoDir: fx.repoDir, graphPath: fx.graphPath, taskId: 'slice-a' });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.recovered, true);
  assert.equal(rec.state, 'NEEDS_FIX');
  assert.equal(rec.dead_pid, deadPid);
  const afterRec = fx.readGraph().nodes.find((n) => n.id === 'slice-a');
  assert.equal(afterRec.state, 'NEEDS_FIX');
  assert.equal(afterRec.worker_dispatch_id, undefined);
  assert.equal(afterRec.worker_claim, undefined);

  // New worker can now claim and complete cleanly
  const resumed = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok', final_message: 'recovered and fixed' };
    },
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.state, 'VERIFYING');

  // Legacy RUNNING node lacking worker_claim metadata refuses automatic recovery (STALE_OWNER_UNKNOWN)
  const g = fx.readGraph();
  const bNode = g.nodes.find((n) => n.id === 'slice-b');
  bNode.state = 'RUNNING';
  bNode.owner = 'legacy-worker';
  fs.writeFileSync(fx.graphPath, JSON.stringify(g, null, 2));
  const unknownRec = recoverSwarmTask({ repoDir: fx.repoDir, graphPath: fx.graphPath, taskId: 'slice-b' });
  assert.equal(unknownRec.ok, false);
  assert.equal(unknownRec.code, 'STALE_OWNER_UNKNOWN');
  assert.equal(fx.readGraph().nodes.find((n) => n.id === 'slice-b').state, 'RUNNING');
});

test('N: late worker result after cancel and replacement cannot corrupt state, live telemetry, or ledger', async (t) => {
  const fx = makeSwarmFixture(t);
  let releaseOld;
  let enteredOld;
  const barrierOld = new Promise((r) => { releaseOld = r; });
  const startedOld = new Promise((r) => { enteredOld = r; });

  const oldWorker = execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async () => {
      enteredOld();
      await barrierOld;
      // Late returning worker returns a failure to prove it cannot write T0_GATE_FAIL over newer attempt
      return { status: 'failed', error: 'late stale failure' };
    },
  });

  await Promise.race([startedOld, oldWorker.then((r) => assert.fail(JSON.stringify(r)))]);
  const oldDispatchId = fx.readGraph().nodes.find((n) => n.id === 'slice-a').worker_dispatch_id;
  assert.ok(oldDispatchId);

  // Cancel with wrong dispatchId is rejected
  const wrongCancel = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    dispatchId: 'dsp-nonexistent',
  });
  assert.equal(wrongCancel.ok, false);
  assert.equal(wrongCancel.code, 'WORKER_CLAIM_BLOCKED');

  // Cancel the active claim with matching dispatchId
  const canceled = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    dispatchId: oldDispatchId,
    reason: 'Superseded by fresh worker',
  });
  assert.equal(canceled.ok, true, JSON.stringify(canceled));
  assert.equal(canceled.state, 'NEEDS_FIX');
  assert.equal(canceled.canceled_dispatch_id, oldDispatchId);

  // Replacement worker runs and succeeds -> VERIFYING
  const freshWorker = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok', final_message: 'fresh succeeded' };
    },
  });
  assert.equal(freshWorker.ok, true, JSON.stringify(freshWorker));
  assert.equal(freshWorker.state, 'VERIFYING');
  const freshEvidenceRef = fx.readGraph().nodes.find((n) => n.id === 'slice-a').evidence_ref;
  const liveBeforeLate = JSON.parse(fs.readFileSync(path.join(fx.liveDir, 'slice-a.json'), 'utf8'));

  // Release old worker -> must be rejected cleanly without mutating graph, live file, or ledger T0_GATE_FAIL
  releaseOld();
  const lateRes = await oldWorker;
  assert.equal(lateRes.ok, false);
  assert.equal(lateRes.code, 'WORKER_CANCELED');
  assert.equal(lateRes.stale_result, true);

  const postNode = fx.readGraph().nodes.find((n) => n.id === 'slice-a');
  assert.equal(postNode.state, 'VERIFYING');
  assert.equal(postNode.evidence_ref, freshEvidenceRef);

  const liveAfterLate = JSON.parse(fs.readFileSync(path.join(fx.liveDir, 'slice-a.json'), 'utf8'));
  assert.equal(liveAfterLate.dispatch_id, liveBeforeLate.dispatch_id);
  assert.equal(liveAfterLate.status, 'ok');

  const { records } = readNdjsonSafe(fx.ledgerPath);
  assert.equal(records.some((r) => r.kind === 'T0_GATE_FAIL' && r.task_id === 'slice-a'), false);
});

test('N: concurrent reviewer race allows single dispatch and rejects canceled stale review verdict', async (t) => {
  const fx = makeSwarmFixture(t);
  const w = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok' };
    },
  });
  assert.equal(w.ok, true, JSON.stringify(w));

  let releaseRev;
  let enteredRev;
  const barrierRev = new Promise((r) => { releaseRev = r; });
  const startedRev = new Promise((r) => { enteredRev = r; });
  let reviewCalls = 0;

  const rev1 = execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    role: 'reviewer',
    mockHandler: async () => {
      reviewCalls++;
      enteredRev();
      await barrierRev;
      return { status: 'ok', final_message: 'VERDICT: PASS' };
    },
  });

  await Promise.race([startedRev, rev1.then((r) => assert.fail(JSON.stringify(r)))]);

  // Second concurrent reviewer caller is rejected atomically
  const rev2 = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    role: 'reviewer',
    mockHandler: () => {
      reviewCalls++;
      return { status: 'ok', final_message: 'VERDICT: PASS' };
    },
  });
  assert.equal(rev2.ok, false);
  assert.equal(rev2.code, 'REVIEWER_CLAIM_BLOCKED');
  assert.equal(reviewCalls, 1);

  // Cancel VERIFYING task while rev1 is in flight, then release rev1 -> stale PASS must NOT accept or log REVIEW_VERDICT
  const canceled = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    reason: 'Invalidate review before completion',
  });
  assert.equal(canceled.ok, true);
  assert.equal(canceled.state, 'NEEDS_FIX');

  releaseRev();
  const lateRev = await rev1;
  assert.equal(lateRev.ok, false);
  assert.equal(lateRev.code, 'REVIEWER_CLAIM_BLOCKED');
  assert.equal(lateRev.stale_result, true);
  assert.equal(fx.readGraph().nodes.find((n) => n.id === 'slice-a').state, 'NEEDS_FIX');

  const { records } = readNdjsonSafe(fx.ledgerPath);
  assert.equal(records.some((r) => r.kind === 'REVIEW_VERDICT' && r.task_id === 'slice-a'), false);
  assert.equal(records.some((r) => r.kind === 'TASK_ACCEPTED' && r.task_id === 'slice-a'), false);
});

test('N: stale canceled worker tags DISPATCH_RESULT stale:true without poisoning failure summary or infra counter', async (t) => {
  const fx = makeSwarmFixture(t);
  // Configure max_infra_retries=1 (maxInfraAttempts=2) so a stale infra_failed would falsely trip BLOCKED if counted
  const prof = JSON.parse(fs.readFileSync(fx.userProfilePath, 'utf8'));
  prof.defaults = { ...(prof.defaults || {}), max_infra_retries: 1 };
  fs.writeFileSync(fx.userProfilePath, JSON.stringify(prof, null, 2));

  // Part 1: Late canceled worker returning status='failed' cannot poison Last Failure summary (getLastFailureSummary)
  let releaseOldA;
  let enteredOldA;
  const barrierOldA = new Promise((r) => { releaseOldA = r; });
  const startedOldA = new Promise((r) => { enteredOldA = r; });

  const oldWorkerA = execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async () => {
      enteredOldA();
      await barrierOldA;
      return {
        status: 'failed',
        error: 'STALE_POLLUTION_FROM_CANCELED_WORKER',
        tokens_in: 120,
        tokens_out: 45,
        cost_usd: 0.42,
      };
    },
  });
  await Promise.race([startedOldA, oldWorkerA.then((r) => assert.fail(JSON.stringify(r)))]);
  const oldDispatchIdA = fx.readGraph().nodes.find((n) => n.id === 'slice-a').worker_dispatch_id;

  const cancelA = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    dispatchId: oldDispatchIdA,
    reason: 'Superseded by replacement worker',
  });
  assert.equal(cancelA.ok, true, JSON.stringify(cancelA));

  // Fresh worker fails T0 verifier (real failure summary), leaving node in NEEDS_FIX
  const freshFailA = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'wrong-value\n');
      return { status: 'ok', final_message: 'wrote wrong value' };
    },
  });
  assert.equal(freshFailA.ok, false);
  assert.equal(freshFailA.state, 'NEEDS_FIX');

  // Release canceled worker AFTER fresh worker wrote T0_GATE_FAIL
  releaseOldA();
  const lateResA = await oldWorkerA;
  assert.equal(lateResA.ok, false);
  assert.equal(lateResA.code, 'WORKER_CANCELED');

  // Physical DISPATCH_RESULT row is preserved with stale: true and honest cost_usd for E11 accounting
  const { records: recsA } = readNdjsonSafe(fx.ledgerPath);
  const staleRowA = recsA.find((r) => r.kind === 'DISPATCH_RESULT' && r.dispatch_id === oldDispatchIdA);
  assert.ok(staleRowA, 'stale DISPATCH_RESULT row must remain in ledger for cost accounting');
  assert.equal(staleRowA.stale, true);
  assert.equal(staleRowA.cost_usd, 0.42);

  // Next worker brief must use fresh worker's real T0 failure, NOT the canceled worker's stale error
  let seenBriefA = '';
  const nextA = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd, briefText }) => {
      seenBriefA = briefText;
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok', final_message: 'fixed a' };
    },
  });
  assert.equal(nextA.ok, true, JSON.stringify(nextA));
  const lastFailureLine = seenBriefA.split(/\r?\n/).find((l) => l.startsWith('Last Failure:')) || '';
  assert.doesNotMatch(lastFailureLine, /STALE_POLLUTION_FROM_CANCELED_WORKER/);
  assert.match(lastFailureLine, /Verifier verdict=FAIL/i);

  // Part 2: Late canceled worker returning status='infra_failed' cannot poison countConsecutiveInfraFailures
  let releaseOldB;
  let enteredOldB;
  const barrierOldB = new Promise((r) => { releaseOldB = r; });
  const startedOldB = new Promise((r) => { enteredOldB = r; });

  const oldWorkerB = execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-b',
    mockHandler: async () => {
      enteredOldB();
      await barrierOldB;
      return { status: 'infra_failed', error: 'STALE_INFRA_503' };
    },
  });
  await Promise.race([startedOldB, oldWorkerB.then((r) => assert.fail(JSON.stringify(r)))]);
  const oldDispatchIdB = fx.readGraph().nodes.find((n) => n.id === 'slice-b').worker_dispatch_id;

  const cancelB = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-b',
    dispatchId: oldDispatchIdB,
    reason: 'Cancel stuck infra worker',
  });
  assert.equal(cancelB.ok, true, JSON.stringify(cancelB));

  releaseOldB();
  const lateResB = await oldWorkerB;
  assert.equal(lateResB.code, 'WORKER_CANCELED');

  // Fresh worker hits 1 real infra_failed -> consecutive count MUST be 1 (NEEDS_FIX), NOT 2 (BLOCKED)
  const freshInfraB = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-b',
    mockHandler: async () => ({ status: 'infra_failed', error: 'REAL_INFRA_1' }),
  });
  assert.equal(freshInfraB.ok, false);
  assert.equal(freshInfraB.code, 'WORKER_INFRA_FAILED');
  assert.equal(freshInfraB.state, 'NEEDS_FIX');
  assert.equal(freshInfraB.consecutive_infra_failures, 1);

  // Also verify prepareSwarm does not pick up stale failure after T0_GATE_PASS if slice-a were reopened
  const prep = prepareSwarm({ ...fx.baseOpts, dryRun: true });
  assert.equal(prep.ok, true);
});

test('N: cancelSwarmTask rejects --dispatch-id on claimless dry-run and never clobbers live file or PID when canceling READY', async (t) => {
  const fx = makeSwarmFixture(t);

  // 1. Dry-run and real cancel MUST both reject --dispatch-id when active claim is null (READY)
  const dryWrong = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    dispatchId: 'dsp-nonexistent',
    dryRun: true,
  });
  assert.equal(dryWrong.ok, false);
  assert.equal(dryWrong.code, 'WORKER_CLAIM_BLOCKED');

  const realWrong = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    dispatchId: 'dsp-nonexistent',
  });
  assert.equal(realWrong.ok, false);
  assert.equal(realWrong.code, 'WORKER_CLAIM_BLOCKED');
  assert.equal(fx.readGraph().nodes.find((n) => n.id === 'slice-a').state, 'READY');

  // 2. Canceling a READY node (canceledDispatchId === null) must NOT touch live/<task>.json or kill any live PID
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    try { sleeper.kill(); } catch {}
  });
  assert.ok(Number.isInteger(sleeper.pid) && sleeper.pid > 1);

  fs.mkdirSync(fx.liveDir, { recursive: true });
  const livePath = path.join(fx.liveDir, 'slice-a.json');
  const livePayload = {
    task_id: 'slice-a',
    dispatch_id: 'dsp-unrelated-live',
    status: 'running',
    pid: sleeper.pid,
    last_event: 'running',
  };
  fs.writeFileSync(livePath, `${JSON.stringify(livePayload, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.dirname(fx.ledgerPath), { recursive: true });
  fs.appendFileSync(
    fx.ledgerPath,
    `${JSON.stringify({ seq: 1, kind: 'DISPATCH_STARTED', task_id: 'slice-a', dispatch_id: 'dsp-unrelated-live' })}\n`,
    'utf8',
  );

  const dryReady = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    dryRun: true,
  });
  assert.equal(dryReady.ok, true);
  assert.equal(dryReady.canceled_dispatch_id, null);
  assert.equal(dryReady.would_kill_pid, null);

  const cancelReady = cancelSwarmTask({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 'slice-a',
    reason: 'Cancel READY node without clobbering live telemetry',
  });
  assert.equal(cancelReady.ok, true, JSON.stringify(cancelReady));
  assert.equal(cancelReady.state, 'NEEDS_FIX');
  assert.equal(cancelReady.canceled_dispatch_id, null);
  assert.equal(cancelReady.killed_pid, null);

  const liveAfter = JSON.parse(fs.readFileSync(livePath, 'utf8'));
  assert.equal(liveAfter.dispatch_id, 'dsp-unrelated-live');
  assert.equal(liveAfter.status, 'running');
  assert.equal(liveAfter.pid, sleeper.pid);
  // Process must still be alive (signal 0 succeeds)
  assert.doesNotThrow(() => process.kill(sleeper.pid, 0));
});

test('N: runSwarm wave stale recovery clears dead VERIFYING reviewer claim so fresh review can proceed', async (t) => {
  const fx = makeSwarmFixture(t);
  const w = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok', final_message: 'worker ready for review' };
    },
  });
  assert.equal(w.ok, true, JSON.stringify(w));
  assert.equal(w.state, 'VERIFYING');

  // Obtain a genuinely dead PID via an immediately exiting child process
  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(deadChild.status, 0);
  const deadPid = deadChild.pid;

  // Simulate a reviewer that crashed mid-VERIFYING leaving reviewer_dispatch_id + reviewer_claim with dead owner_pid
  const deadRevId = 'dsp-slice-a-rev-dead';
  const g = fx.readGraph();
  const aNode = g.nodes.find((n) => n.id === 'slice-a');
  aNode.reviewer_dispatch_id = deadRevId;
  aNode.reviewer_claim = {
    dispatch_id: deadRevId,
    owner_pid: deadPid,
    actor: 'auditor',
    claimed_at: new Date().toISOString(),
  };
  // Mark slice-b BLOCKED so runSwarm exits cleanly after wave recovery without launching unrelated work
  g.nodes.find((n) => n.id === 'slice-b').state = 'BLOCKED';
  fs.writeFileSync(fx.graphPath, JSON.stringify(g, null, 2));
  fs.mkdirSync(fx.liveDir, { recursive: true });
  fs.writeFileSync(
    path.join(fx.liveDir, 'slice-a.json'),
    `${JSON.stringify({ task_id: 'slice-a', dispatch_id: deadRevId, status: 'running', pid: deadPid }, null, 2)}\n`,
    'utf8',
  );

  // Run swarm wave -> must detect and recover the dead VERIFYING reviewer claim
  await runSwarm({
    ...fx.baseOpts,
    maxRounds: 1,
    noPilot: true,
    mockHandler: async () => ({ status: 'ok' }),
  });

  const recoveredNode = fx.readGraph().nodes.find((n) => n.id === 'slice-a');
  assert.equal(recoveredNode.state, 'VERIFYING');
  assert.equal(recoveredNode.reviewer_dispatch_id, undefined);
  assert.equal(recoveredNode.reviewer_claim, undefined);

  const liveAfter = JSON.parse(fs.readFileSync(path.join(fx.liveDir, 'slice-a.json'), 'utf8'));
  assert.equal(liveAfter.status, 'crashed');
  assert.equal(liveAfter.last_event, 'stale_recovered');

  // Fresh reviewer can now claim and accept slice-a cleanly
  const revOk = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    role: 'reviewer',
    mockHandler: async () => ({ status: 'ok', final_message: 'VERDICT: PASS' }),
  });
  assert.equal(revOk.ok, true, JSON.stringify(revOk));
  assert.equal(revOk.state, 'ACCEPTED');
});

test('N: unexpected throw in worker executeDispatch releases claim to NEEDS_FIX before rethrowing', async (t) => {
  const fx = makeSwarmFixture(t);

  await assert.rejects(
    () =>
      execSwarmTask({
        ...fx.baseOpts,
        taskId: 'slice-a',
        mockHandler: async () => {
          throw new Error('BOOM_UNEXPECTED_WORKER_THROW');
        },
      }),
    /BOOM_UNEXPECTED_WORKER_THROW/,
  );

  const afterThrow = fx.readGraph().nodes.find((n) => n.id === 'slice-a');
  assert.equal(afterThrow.state, 'NEEDS_FIX');
  assert.equal(afterThrow.worker_dispatch_id, undefined);
  assert.equal(afterThrow.worker_claim, undefined);
  assert.equal(afterThrow.product_attempts, undefined);

  // Subsequent worker can claim and complete without manual recovery
  const retryOk = await execSwarmTask({
    ...fx.baseOpts,
    taskId: 'slice-a',
    mockHandler: async ({ cwd }) => {
      commitFile(cwd, 'src/a.txt', 'a-ok\n');
      return { status: 'ok', final_message: 'recovered after throw' };
    },
  });
  assert.equal(retryOk.ok, true, JSON.stringify(retryOk));
  assert.equal(retryOk.state, 'VERIFYING');
});
