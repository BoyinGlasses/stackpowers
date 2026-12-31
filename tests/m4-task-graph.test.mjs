import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  TASK_STATES,
  computeReadyQueue,
  detectWaitVsStall,
  getGraphStatus,
  invalidateDownstream,
  listTasks,
  reconcileGraph,
  transitionTask,
  validateTaskGraph,
} from '../tools/lib/task-graph.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const MULTI_TASK_FIXTURE = path.join(REPO_ROOT, 'fixtures', 'multi-task-repo');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: 0, stdout, stderr: '', json };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function makeTempDir(t, prefix = 'sp-m4-tg-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempGitRepo(t, setupFn, prefix = 'sp-m4-tg-git-') {
  const dir = makeTempDir(t, prefix);
  cloneCachedGitRepo(dir, {
    userName: 'Test Worker',
    userEmail: 'test@stackpowers.local',
    commitSeed: !setupFn,
    commitMessage: 'chore: init',
  });
  if (setupFn) {
    setupFn(dir);
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

function seedUnitVerifier(dir) {
  for (const folder of ['src', 'test']) {
    fs.cpSync(path.join(MULTI_TASK_FIXTURE, folder), path.join(dir, folder), { recursive: true });
  }
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

test('validateTaskGraph validates multi-task-repo positive fixture and rejects cycle, dup-branch, and ownerless variants (E09)', () => {
  assert.equal(TASK_STATES.length, 10);

  const validGraph = readJson(path.join(MULTI_TASK_FIXTURE, 'task-graph.json'));
  const okRes = validateTaskGraph(validGraph);
  assert.equal(okRes.valid, true);
  assert.equal(okRes.cycle_detected, false);
  assert.deepEqual(okRes.ownership_conflicts, []);

  const cycleGraph = readJson(path.join(MULTI_TASK_FIXTURE, 'variants', 'cycle-graph.json'));
  const cycleRes = validateTaskGraph(cycleGraph);
  assert.equal(cycleRes.valid, false);
  assert.equal(cycleRes.cycle_detected, true);
  assert.equal(cycleRes.exitCode, 1);

  const dupGraph = readJson(path.join(MULTI_TASK_FIXTURE, 'variants', 'dup-branch-graph.json'));
  const dupRes = validateTaskGraph(dupGraph);
  assert.equal(dupRes.valid, false);
  assert.ok(dupRes.ownership_conflicts.length >= 1);
  assert.equal(dupRes.exitCode, 1);

  const ownerlessGraph = readJson(path.join(MULTI_TASK_FIXTURE, 'variants', 'ownerless-graph.json'));
  const ownerRes = validateTaskGraph(ownerlessGraph);
  assert.equal(ownerRes.valid, false);
  assert.ok(ownerRes.errors.some((e) => /owner/i.test(e.message)));

  // Worktree conflict & self-dependency
  const wtGraph = {
    graph_id: 'wt-conflict',
    contract_ref: 'contract.json',
    nodes: [
      { ...validGraph.nodes[0], state: 'RUNNING', owner: 'w1', branch: 'feat/x', worktree: '/tmp/wt-1' },
      { ...validGraph.nodes[1], state: 'VERIFYING', owner: 'w2', branch: 'feat/y', worktree: '/tmp/wt-1', depends_on: [] },
    ],
  };
  const wtRes = validateTaskGraph(wtGraph);
  assert.equal(wtRes.valid, false);
  assert.ok(wtRes.ownership_conflicts.some((c) => c.type === 'worktree'));
});

test('computeReadyQueue and transitionTask enforce dependency gating, jumps, and full 4-node DAG lifecycle (E09)', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    seedUnitVerifier(dir);
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
    const contract = readJson(path.join(MULTI_TASK_FIXTURE, 'contract.json'));
    contract.endpoint = 'merged';
    contract.authority.allow_merge = true;
    fs.writeFileSync(path.join(dir, 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });
  for (const br of ['feat/base', 'feat/left', 'feat/right', 'feat/join']) {
    execFileSync('git', ['-C', repoDir, 'branch', br], { stdio: 'ignore' });
  }
  const receipt = createReceipt({
    contractId: 'multi-task-repo-fixture',
    contractRevision: 1,
    repoDir,
    verifierId: 'v-ind',
    verifierPath: path.join(repoDir, 'test', 'unit.test.mjs'),
    scenario: 'dag-lifecycle',
    properties: ['dag'],
    command: 'node --test test/unit.test.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs', 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
  const ciPath = path.join(repoDir, 'ci-pass.json');
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  fs.copyFileSync(path.join(MULTI_TASK_FIXTURE, 'task-graph.json'), graphPath);

  const q0 = computeReadyQueue(readJson(graphPath));
  assert.deepEqual(q0.ready, ['A']);

  // Reject premature D -> RUNNING and illegal PENDING -> MERGED
  const badD = transitionTask({ graphPath, id: 'D', to: 'RUNNING', owner: 'w-d' });
  assert.equal(badD.exitCode, 1);
  assert.match(badD.error, /depend/i);

  const badJump = transitionTask({ graphPath, id: 'A', to: 'MERGED', owner: 'w-a' });
  assert.equal(badJump.exitCode, 1);
  assert.equal(readJson(graphPath).nodes[0].state, 'READY');

  // Drive A -> ACCEPTED with valid PASS receipt
  for (const to of ['RUNNING', 'VERIFYING', 'ACCEPTED']) {
    const res = transitionTask({
      graphPath,
      id: 'A',
      to,
      owner: 'w-a',
      ...(to === 'ACCEPTED' ? { evidenceRef: '.stackpowers/runs/receipt.json', repoDir } : {}),
    });
    assert.equal(res.exitCode, 0, res.error);
  }

  const q1 = computeReadyQueue(readJson(graphPath));
  assert.deepEqual(q1.ready.sort(), ['B', 'C']);

  // Drive B & C directly from PENDING -> RUNNING -> VERIFYING -> ACCEPTED
  for (const id of ['B', 'C']) {
    for (const to of ['RUNNING', 'VERIFYING', 'ACCEPTED']) {
      const res = transitionTask({
        graphPath,
        id,
        to,
        owner: `w-${id.toLowerCase()}`,
        ...(to === 'ACCEPTED' ? { evidenceRef: '.stackpowers/runs/receipt.json', repoDir } : {}),
      });
      assert.equal(res.exitCode, 0, res.error);
    }
  }

  const q2 = computeReadyQueue(readJson(graphPath));
  assert.deepEqual(q2.ready, ['D']);

  for (const to of ['RUNNING', 'VERIFYING', 'ACCEPTED', 'MERGE_READY', 'MERGED']) {
    const res = transitionTask({
      graphPath,
      id: 'D',
      to,
      owner: 'w-d',
      ...(to === 'ACCEPTED' || to === 'MERGE_READY' || to === 'MERGED'
        ? { evidenceRef: '.stackpowers/runs/receipt.json', repoDir, ciPath, trunk: 'main' }
        : {}),
    });
    assert.equal(res.exitCode, 0, res.error);
  }
  assert.equal(readJson(graphPath).nodes.find((n) => n.id === 'D').state, 'MERGED');
});

test('invalidateDownstream propagates transitively, blocks MERGE_READY/MERGED, and clears upon fresh re-verification (E27)', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    seedUnitVerifier(dir);
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'b'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'b', 'verify.log'), 'PASS\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      fs.readFileSync(path.join(MULTI_TASK_FIXTURE, 'contract.json'), 'utf8'),
      'utf8',
    );
  });
  execFileSync('git', ['-C', repoDir, 'branch', 'feat/left'], { stdio: 'ignore' });

  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs', 'b', 'receipt.json');
  const receipt = createReceipt({
    contractId: 'multi-task-repo-fixture',
    contractRevision: 1,
    repoDir,
    verifierId: 'v-ind',
    verifierPath: path.join(repoDir, 'test', 'unit.test.mjs'),
    scenario: 'reverify-b',
    properties: ['left-transform'],
    command: 'node --test test/unit.test.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/b/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const seed = readJson(path.join(MULTI_TASK_FIXTURE, 'task-graph.json'));
  seed.nodes[0].state = 'ACCEPTED';
  seed.nodes[0].owner = 'w-a';
  seed.nodes[1].state = 'ACCEPTED';
  seed.nodes[1].owner = 'w-b';
  seed.nodes[1].evidence_ref = '.stackpowers/runs/b/receipt.json';
  seed.nodes[2].state = 'MERGE_READY';
  seed.nodes[2].owner = 'w-c';
  seed.nodes[3].state = 'VERIFYING';
  seed.nodes[3].owner = 'w-d';
  fs.writeFileSync(graphPath, JSON.stringify(seed, null, 2), 'utf8');

  const inv = invalidateDownstream({ graphPath, id: 'A', reason: 'contract-rev-2' });
  assert.equal(inv.exitCode, 0);
  assert.deepEqual(inv.invalidated.sort(), ['B', 'C', 'D']);

  const after = readJson(graphPath);
  for (const id of ['B', 'C', 'D']) {
    const n = after.nodes.find((x) => x.id === id);
    assert.equal(n.state, 'NEEDS_FIX');
    assert.ok(n.invalidated_by.includes('A'));
  }

  // Attempting to advance invalidated B to MERGE_READY must fail
  const blocked = transitionTask({ graphPath, id: 'B', to: 'MERGE_READY' });
  assert.equal(blocked.exitCode, 1);
  assert.match(blocked.error, /invalidat/i);

  // Re-run B -> RUNNING -> VERIFYING -> ACCEPTED with fresh PASS receipt clears invalidation
  assert.equal(transitionTask({ graphPath, id: 'B', to: 'RUNNING', owner: 'w-b' }).exitCode, 0);
  assert.equal(transitionTask({ graphPath, id: 'B', to: 'VERIFYING', owner: 'w-b' }).exitCode, 0);
  const reaccepted = transitionTask({ graphPath, id: 'B', to: 'ACCEPTED', owner: 'w-b', repoDir });
  assert.equal(reaccepted.exitCode, 0, reaccepted.error);
  assert.deepEqual(reaccepted.node.invalidated_by, []);
});

test('detectWaitVsStall distinguishes WAITING from STALLED tasks (E26)', () => {
  const now = '2026-12-04T21:10:00Z';
  const graph = {
    graph_id: 'stall-test',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'W',
        title: 'Waiting on CI',
        state: 'VERIFYING',
        owner: 'w-1',
        branch: 'feat/w',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
        waiting_on: 'ci',
        waiting_reason: 'GitHub Actions running',
      },
      {
        id: 'S',
        title: 'Stalled worker',
        state: 'RUNNING',
        owner: 'w-2',
        branch: 'feat/s',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
        last_heartbeat_at: '2026-12-04T20:50:00Z',
      },
      {
        id: 'A',
        title: 'Active worker',
        state: 'RUNNING',
        owner: 'w-3',
        branch: 'feat/a',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
        last_heartbeat_at: '2026-12-04T21:09:30Z',
      },
    ],
  };

  const res = detectWaitVsStall(graph, { stallThresholdMs: 300000, now });
  assert.equal(res.exitCode, 1);
  assert.deepEqual(res.waiting.map((w) => w.id), ['W']);
  assert.deepEqual(res.stalled.map((s) => s.id), ['S']);
  assert.deepEqual(res.active.map((a) => a.id), ['A']);
  assert.equal(res.stalled[0].action_required, 'recover-worker');
});

test('reconcileGraph and CLI sp task/graph subcommands handle missing defaults, contract/evidence resolution, and human output', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    seedUnitVerifier(dir);
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
    const contract = readJson(path.join(MULTI_TASK_FIXTURE, 'contract.json'));
    contract.endpoint = 'merged';
    contract.authority.allow_merge = true;
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-fail.json'), JSON.stringify({ status: 'fail', checks: ['unit'] }), 'utf8');
  });

  // Missing default .stackpowers/task-graph.json returns clean JSON error exit 2
  const missingList = runSp(['task', 'list', '--repo', repoDir, '--json']);
  assert.equal(missingList.status, 2);
  assert.equal(missingList.json?.ok, false);
  assert.notEqual(missingList.json?.status, 'UNIMPLEMENTED');

  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/base'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'base.mjs'), 'export const b = 1;\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'feat: base'], { stdio: 'ignore' });

  const receipt = createReceipt({
    contractId: 'multi-task-repo-fixture',
    contractRevision: 1,
    repoDir,
    verifierId: 'v-ind',
    verifierPath: path.join(repoDir, 'test', 'unit.test.mjs'),
    scenario: 'merge-base',
    properties: ['base'],
    command: 'node --test test/unit.test.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/r1/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'runs', 'r1', 'receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');

  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  const graph = {
    graph_id: 'cli-test-graph',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Base',
        state: 'MERGE_READY',
        owner: 'w-a',
        branch: 'feat/base',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/r1/receipt.json',
        invalidated_by: [],
      },
    ],
  };
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2), 'utf8');

  const rec = reconcileGraph(graph, { repoDir });
  assert.equal(rec.reconciled, true);

  const statusHuman = runSp(['graph', 'status', '--repo', repoDir]);
  assert.equal(statusHuman.status, 0);
  assert.match(statusHuman.stdout, /graph status: graph=cli-test-graph valid=true/);

  const listJson = runSp(['task', 'list', '--repo', repoDir, '--json']);
  assert.equal(listJson.status, 0);
  assert.equal(listTasks(graph).node_count, 1);
  assert.equal(getGraphStatus(graph).counts.MERGE_READY, 1);

  // Failing CI blocks MERGED without mutating graph on disk
  const blockedMerge = runSp([
    'task',
    'transition',
    '--graph',
    graphPath,
    '--id',
    'A',
    '--to',
    'MERGED',
    '--ci',
    path.join(repoDir, '.stackpowers', 'ci-fail.json'),
    '--trunk',
    'main',
    '--repo',
    repoDir,
    '--json',
  ]);
  assert.equal(blockedMerge.status, 1);
  assert.equal(readJson(graphPath).nodes[0].state, 'MERGE_READY');

  // Green CI proves readiness, not that feat/base has landed.
  const recordMerge = () => runSp([
    'task',
    'transition',
    '--graph',
    graphPath,
    '--id',
    'A',
    '--to',
    'MERGED',
    '--ci',
    path.join(repoDir, '.stackpowers', 'ci-pass.json'),
    '--trunk',
    'main',
    '--repo',
    repoDir,
    '--json',
  ]);
  const premature = recordMerge();
  assert.equal(premature.status, 1, premature.stdout);
  assert.match(premature.json.error, /not included.*main/i);
  assert.equal(readJson(graphPath).nodes[0].state, 'MERGE_READY');

  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'merge', '--ff-only', 'feat/base'], { stdio: 'ignore' });
  const okMerge = recordMerge();
  assert.equal(okMerge.status, 0, okMerge.stdout);
  assert.equal(readJson(graphPath).nodes[0].state, 'MERGED');
});

test('regression E07/E27/E09: missing evidence_ref/contract_ref, --clear-invalidation without receipt, padded worktree locks, and prototype counts', (t) => {
  const tmpDir = makeTempDir(t);
  const graphPath = path.join(tmpDir, 'task-graph.json');
  const seed = {
    graph_id: 'reg-tg-01',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Missing evidence node',
        state: 'VERIFYING',
        owner: 'w-a',
        branch: 'feat/a',
        worktree: 'C:\\wt\\1',
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'Invalidated node',
        state: 'VERIFYING',
        owner: 'w-b',
        branch: 'feat/b',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: ['A'],
      },
      {
        id: 'C',
        title: 'Padded worktree challenger',
        state: 'READY',
        owner: null,
        branch: 'feat/c',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  fs.writeFileSync(graphPath, JSON.stringify(seed, null, 2), 'utf8');

  // E07: explicit missing --evidence must fail without mutating task-graph.json
  const missingEv = transitionTask({
    graphPath,
    id: 'A',
    to: 'ACCEPTED',
    owner: 'w-a',
    evidenceRef: '.stackpowers/nonexistent-receipt.json',
  });
  assert.equal(missingEv.ok, false);
  assert.equal(missingEv.exitCode, 1);
  assert.equal(readJson(graphPath).nodes[0].state, 'VERIFYING');

  // E07: non-null missing node.evidence_ref must fail
  const brokenNodeGraphPath = path.join(tmpDir, 'broken-ev-graph.json');
  const brokenSeed = JSON.parse(JSON.stringify(seed));
  brokenSeed.nodes[0].evidence_ref = '.stackpowers/missing-on-disk.json';
  fs.writeFileSync(brokenNodeGraphPath, JSON.stringify(brokenSeed, null, 2), 'utf8');
  const brokenNodeEv = transitionTask({ graphPath: brokenNodeGraphPath, id: 'A', to: 'ACCEPTED', owner: 'w-a' });
  assert.equal(brokenNodeEv.ok, false);
  assert.equal(brokenNodeEv.exitCode, 1);
  assert.equal(readJson(brokenNodeGraphPath).nodes[0].state, 'VERIFYING');

  // E07: missing explicit --contract must fail cleanly
  const missingContract = transitionTask({
    graphPath,
    id: 'A',
    to: 'ACCEPTED',
    owner: 'w-a',
    contractPath: path.join(tmpDir, 'does-not-exist-contract.json'),
  });
  assert.equal(missingContract.ok, false);
  assert.equal(missingContract.exitCode, 2);

  // E27: --clear-invalidation alone without receipt MUST be rejected via CLI
  const cliClearNoReceipt = runSp([
    'task',
    'transition',
    '--graph',
    graphPath,
    '--id',
    'B',
    '--to',
    'ACCEPTED',
    '--owner',
    'w-b',
    '--clear-invalidation',
    '--json',
  ]);
  assert.equal(cliClearNoReceipt.status, 1);
  assert.equal(cliClearNoReceipt.json?.ok, false);
  assert.match(cliClearNoReceipt.json?.error || '', /receipt|invalidat/i);
  const afterClearAttempt = readJson(graphPath).nodes.find((n) => n.id === 'B');
  assert.equal(afterClearAttempt.state, 'VERIFYING');
  assert.deepEqual(afterClearAttempt.invalidated_by, ['A']);

  // E09: padded worktree matching active node must be rejected
  const paddedWt = transitionTask({
    graphPath,
    id: 'C',
    to: 'RUNNING',
    owner: 'w-c',
    worktree: 'C:\\wt\\1 ',
  });
  assert.equal(paddedWt.ok, false);
  assert.equal(paddedWt.exitCode, 1);
  assert.match(paddedWt.error, /conflict|worktree/i);
  assert.equal(readJson(graphPath).nodes.find((n) => n.id === 'C').state, 'READY');

  // E09-2: getGraphStatus must not corrupt Object.prototype properties on invalid state 'toString'
  const protoGraph = {
    graph_id: 'proto-safe',
    contract_ref: 'contract.json',
    nodes: [{ ...seed.nodes[0], state: 'toString' }],
  };
  const protoStatus = getGraphStatus(protoGraph);
  assert.equal(protoStatus.valid, false);
  assert.equal(typeof protoStatus.counts.toString, 'function');

  // E07/repoDir: missing node.contract_ref when repoDir is provided fails cleanly
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
  });
  execFileSync('git', ['-C', repoDir, 'branch', 'feat/b'], { stdio: 'ignore' });
  const receipt = createReceipt({
    contractId: 'reg-tg-01',
    contractRevision: 1,
    repoDir,
    verifierId: 'v1',
    verifierRevision: '1.0.0',
    scenario: 'clear-inv',
    properties: ['p1'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/r1/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-1',
  });
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs', 'r1', 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
  const repoGraphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  fs.writeFileSync(repoGraphPath, JSON.stringify(seed, null, 2), 'utf8');

  const missingRepoContract = transitionTask({
    graphPath: repoGraphPath,
    id: 'B',
    to: 'ACCEPTED',
    owner: 'w-b',
    evidenceRef: '.stackpowers/runs/r1/receipt.json',
    clearInvalidation: true,
    repoDir,
  });
  assert.equal(missingRepoContract.ok, false);
  assert.equal(missingRepoContract.exitCode, 1);

  // Add valid contract -> --clear-invalidation with valid fresh PASS receipt succeeds
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'reg-tg-01', revision: 1, endpoint: 'accepted', authority: { allow_write: true, allow_merge: false } }),
    'utf8',
  );
  const validClear = transitionTask({
    graphPath: repoGraphPath,
    id: 'B',
    to: 'ACCEPTED',
    owner: 'w-b',
    evidenceRef: '.stackpowers/runs/r1/receipt.json',
    clearInvalidation: true,
    repoDir,
  });
  assert.equal(validClear.ok, true, validClear.error);
  assert.equal(validClear.exitCode, 0);
  assert.deepEqual(validClear.node.invalidated_by, []);
});

test('regression E26: detectWaitVsStall per-check pending CI, malformed timestamps/staleMs, missing heartbeats, and sp graph status flags', (t) => {
  const now = '2026-12-04T21:10:00Z';
  const verifyingGraph = {
    graph_id: 'g-26',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'V1',
        title: 'Verifying node',
        state: 'VERIFYING',
        owner: 'w1',
        branch: 'feat/v1',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
        last_heartbeat_at: '2026-12-04T20:00:00Z',
      },
    ],
  };

  // Per-check pending under top-level pass must classify VERIFYING as WAITING
  const perCheckWait = detectWaitVsStall(verifyingGraph, {
    ciData: { status: 'pass', checks: [{ name: 'e2e', status: 'pending' }] },
    stallThresholdMs: 300000,
    now,
  });
  assert.equal(perCheckWait.exitCode, 0);
  assert.deepEqual(perCheckWait.waiting.map((w) => w.id), ['V1']);
  assert.deepEqual(perCheckWait.stalled, []);

  // Array ciData with in_progress check must classify VERIFYING as WAITING
  const arrayCiWait = detectWaitVsStall(verifyingGraph, {
    ciData: [{ name: 'build', status: 'in_progress' }],
    stallThresholdMs: 300000,
    now,
  });
  assert.equal(arrayCiWait.exitCode, 0);
  assert.deepEqual(arrayCiWait.waiting.map((w) => w.id), ['V1']);

  // Malformed now and invalid stallThresholdMs must exit 2
  const badNow = detectWaitVsStall(verifyingGraph, { now: 'not-a-valid-iso-date', stallThresholdMs: 300000 });
  assert.equal(badNow.ok, false);
  assert.equal(badNow.exitCode, 2);

  const badStaleStr = detectWaitVsStall(verifyingGraph, { now, stallThresholdMs: 'abc' });
  assert.equal(badStaleStr.ok, false);
  assert.equal(badStaleStr.exitCode, 2);

  const negStale = detectWaitVsStall(verifyingGraph, { now, stallThresholdMs: -1 });
  assert.equal(negStale.ok, false);
  assert.equal(negStale.exitCode, 2);

  // Malformed or missing heartbeat on active RUNNING node must flag STALLED (exitCode 1), not ACTIVE
  const badHbGraph = {
    graph_id: 'g-26-hb',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'R1',
        title: 'Bad heartbeat',
        state: 'RUNNING',
        owner: 'w1',
        branch: 'feat/r1',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
        last_heartbeat_at: 'not-a-date',
      },
      {
        id: 'R2',
        title: 'Missing heartbeat',
        state: 'RUNNING',
        owner: 'w2',
        branch: 'feat/r2',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  const badHbRes = detectWaitVsStall(badHbGraph, { now, stallThresholdMs: 300000 });
  assert.equal(badHbRes.ok, false);
  assert.equal(badHbRes.exitCode, 1);
  assert.deepEqual(badHbRes.active, []);
  assert.deepEqual(badHbRes.stalled.map((s) => s.id), ['R1', 'R2']);

  // CLI sp graph status forwards --ci, --now, --stale-ms
  const tmpDir = makeTempDir(t);
  const gPath = path.join(tmpDir, 'graph.json');
  const ciPath = path.join(tmpDir, 'ci.json');
  fs.writeFileSync(gPath, JSON.stringify(verifyingGraph, null, 2), 'utf8');
  fs.writeFileSync(ciPath, JSON.stringify({ status: 'pass', checks: [{ name: 'e2e', status: 'queued' }] }), 'utf8');

  const statusRes = runSp([
    'graph',
    'status',
    '--graph',
    gPath,
    '--ci',
    ciPath,
    '--now',
    now,
    '--stale-ms',
    '300000',
    '--json',
  ]);
  assert.equal(statusRes.status, 0);
  assert.deepEqual(statusRes.json?.waiting?.map((w) => w.id), ['V1']);
  assert.deepEqual(statusRes.json?.stalled, []);

  const badStatusNow = runSp(['graph', 'status', '--graph', gPath, '--now', 'invalid-ts', '--json']);
  assert.equal(badStatusNow.status, 2);
});

test('P1-1: transitionTask requires PASS receipt for ACCEPTED+ and repo/CI integration context for MERGE_READY/MERGED', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify({ id: 'p1-1-tg', revision: 1, endpoint: 'merged', authority: { allow_write: true, allow_merge: true } }),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });
  execFileSync('git', ['-C', repoDir, 'branch', 'feat/a'], { stdio: 'ignore' });
  const receipt = createReceipt({
    contractId: 'p1-1-tg',
    contractRevision: 1,
    repoDir,
    verifierId: 'v-ind',
    verifierRevision: '1.0.0',
    scenario: 'p1-1',
    properties: ['p1'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs', 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const mkGraph = (state, evidenceRef = null) => ({
    graph_id: 'p1-1-graph',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Task A',
        state,
        owner: 'w-a',
        branch: 'feat/a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: evidenceRef,
        invalidated_by: [],
      },
    ],
  });

  // 1. ACCEPTED without receipt fails even with no --repo/--ci
  const noRcptAcc = transitionTask({ graph: mkGraph('VERIFYING'), id: 'A', to: 'ACCEPTED' });
  assert.equal(noRcptAcc.ok, false);
  assert.equal(noRcptAcc.exitCode, 1);
  assert.match(noRcptAcc.error, /missing evidence receipt/i);

  // 2. MERGE_READY / MERGED with receipt but WITHOUT --repo or --ci is blocked
  const detached = path.join(makeTempDir(t), 'graph.json');
  for (const [from, to, status] of [
    ['VERIFYING', 'ACCEPTED', 1],
    ['ACCEPTED', 'MERGE_READY', 2],
    ['MERGE_READY', 'MERGED', 2],
  ]) {
    const before = JSON.stringify(mkGraph(from, receiptPath));
    fs.writeFileSync(detached, before);
    const result = runSp([
      'task', 'transition', '--graph', detached, '--base-dir', repoDir, '--id', 'A', '--to', to, '--json',
    ]);
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.equal(result.json.ok, false);
    assert.deepEqual(result.json.violations.map((m) => m.field), ['artifact.head']);
    assert.equal(fs.readFileSync(detached, 'utf8'), before);
  }

  const staleReceipt = { ...receipt, contract_revision: 2 };
  staleReceipt.execution_witness = computeExecutionWitness(staleReceipt);
  const stale = transitionTask({
    graph: mkGraph('ACCEPTED', receiptPath), id: 'A', to: 'MERGE_READY', baseDir: repoDir,
    receipt: staleReceipt,
  });
  assert.equal(stale.exitCode, 1);
  assert.ok(stale.violations.some((m) => m.field === 'contract_revision'));

  const noCtxMr = transitionTask({
    graph: mkGraph('ACCEPTED', receiptPath),
    id: 'A',
    to: 'MERGE_READY',
    baseDir: repoDir,
  });
  assert.equal(noCtxMr.ok, false);
  assert.equal(noCtxMr.exitCode, 2);
  assert.match(noCtxMr.error, /integration gate blocked/i);

  const noCiMg = transitionTask({
    graph: mkGraph('MERGE_READY', '.stackpowers/runs/receipt.json'),
    id: 'A',
    to: 'MERGED',
    repoDir,
  });
  assert.equal(noCiMg.ok, false);
  assert.equal(noCiMg.exitCode, 2);
  assert.match(noCiMg.error, /ci|unavailable/i);

  // 3. Full repo + CI + fresh PASS receipt succeeds
  const okMg = transitionTask({
    graph: mkGraph('MERGE_READY', '.stackpowers/runs/receipt.json'),
    id: 'A',
    to: 'MERGED',
    repoDir,
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
    trunk: 'main',
  });
  assert.equal(okMg.ok, true, okMg.error);
  assert.equal(okMg.exitCode, 0);
  assert.equal(okMg.state, 'MERGED');
});
