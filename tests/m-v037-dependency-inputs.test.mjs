import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  execSwarmTask,
  mergeSwarm,
  prepareSwarm,
  runSwarm,
} from '../tools/lib/swarm-runner.mjs';
import {
  computeReadyQueue,
  inspectBaseInputs,
  reconcileGraph,
  transitionTask,
  validateTaskGraph,
} from '../tools/lib/task-graph.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function makeDepFixture(t, { requireIntegratedInputs = true } = {}) {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v037-q-'));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  const repoDir = path.join(baseTmp, 'repo');
  const wtRoot = path.join(baseTmp, 'worktrees');
  const userProfilePath = path.join(baseTmp, 'user-profiles.json');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });

  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'dev@local');
  git(repoDir, 'config', 'user.name', 'dev');
  git(repoDir, 'config', 'commit.gpgsign', 'false');

  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'q037-fixture', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(repoDir, 'src', 'a.mjs'), 'export const rate = 0;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.mjs'), 'export const tax = 0;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'c.mjs'), 'export const total = 0;\n');
  fs.writeFileSync(
    path.join(repoDir, 'test', 'check.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { rate } from '../src/a.mjs';",
      "import { tax } from '../src/b.mjs';",
      "import { total } from '../src/c.mjs';",
      'const mode = process.argv[2];',
      "if (mode === 'a') assert.equal(rate, 10);",
      "if (mode === 'b') assert.equal(tax, 2);",
      "if (mode === 'c-ordering') assert.equal(total, 12);",
      "if (mode === 'c-integrated') {",
      '  assert.equal(rate, 10);',
      '  assert.equal(tax, 2);',
      '  assert.equal(total, rate + tax);',
      '}',
      'console.log(JSON.stringify({ verdict: "PASS" }));',
      '',
    ].join('\n'),
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'init');

  const contract = {
    id: 'q037-dep-contract',
    revision: 1,
    intent: 'Update rate in A, tax in B, and combine both in C',
    goal: 'Compute total = rate + tax after A and B',
    non_goals: ['No auto branch composition'],
    invariants: ['Preserve clean exports'],
    acceptance: ['node test/check.mjs a|b|c exits 0'],
    verification: { strategy: 'real-node-check', independent_required: true, require_ci: false },
    scope: { allowed_paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] },
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, owner: 'orchestrator' },
    budget: { max_retries: 1, stop_on_blocked: true },
  };
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));

  const nodeC = {
    id: 'slice-c',
    title: 'Combine rate and tax in C',
    state: 'PENDING',
    owner: null,
    branch: 'sp/slice-c',
    worktree: null,
    depends_on: ['slice-a', 'slice-b'],
    ...(requireIntegratedInputs
      ? {
          input_dependencies: ['slice-a', 'slice-b'],
          input_paths: ['src/a.mjs', 'src/b.mjs'],
        }
      : {}),
    contract_ref: '.stackpowers/contract.json',
    evidence_ref: null,
    invalidated_by: [],
    allowed_paths: ['src/c.mjs'],
    verify_spec: { command: 'node', args: ['test/check.mjs', requireIntegratedInputs ? 'c-integrated' : 'c-ordering'] },
  };

  const graph = {
    graph_id: requireIntegratedInputs ? 'q037-integrated' : 'q037-ordering-only',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'slice-a',
        title: 'Set rate = 10',
        state: 'READY',
        owner: null,
        branch: 'sp/slice-a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/a.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', 'a'] },
      },
      {
        id: 'slice-b',
        title: 'Set tax = 2',
        state: 'READY',
        owner: null,
        branch: 'sp/slice-b',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/b.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', 'b'] },
      },
      nodeC,
    ],
  };
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2));

  fs.writeFileSync(
    userProfilePath,
    JSON.stringify({
      schema_version: 1,
      security_ceilings: { allowed_harnesses: ['mock'], max_turns_cap: 30, timeout_sec_cap: 120, enforce_read_only: true },
      actors: {
        worker_mock: { harness: 'mock', model: 'mock-w', read_only: false },
        reviewer_mock: { harness: 'mock', model: 'mock-r', read_only: true },
      },
      routes: {
        'worker-owner': { T1: 'worker_mock', T2: 'worker_mock' },
        reviewer: { T3: 'reviewer_mock', T4: 'reviewer_mock' },
      },
      fallback_chains: { worker_mock: [], reviewer_mock: [] },
    }),
  );

  const capturedBriefs = {};
  const mockHandler = async ({ actor, cwd, briefText }) => {
    if (actor.read_only) {
      return { status: 'ok', final_message: '```json\n{"verdict":"PASS","blockers":[],"summary":"Clean"}\n```' };
    }
    const name = path.basename(cwd);
    capturedBriefs[name] = briefText;
    if (name === 'slice-a') {
      fs.writeFileSync(path.join(cwd, 'src', 'a.mjs'), 'export const rate = 10;\n');
    } else if (name === 'slice-b') {
      fs.writeFileSync(path.join(cwd, 'src', 'b.mjs'), 'export const tax = 2;\n');
    } else if (name === 'slice-c') {
      if (requireIntegratedInputs) {
        fs.writeFileSync(
          path.join(cwd, 'src', 'c.mjs'),
          "import { rate } from './a.mjs';\nimport { tax } from './b.mjs';\nexport const total = rate + tax;\n",
        );
      } else {
        fs.writeFileSync(path.join(cwd, 'src', 'c.mjs'), 'export const total = 12;\n');
      }
    }
    git(cwd, 'add', 'src');
    git(cwd, 'commit', '-q', '-m', `feat: ${name}`);
    return { status: 'ok', final_message: `done ${name}` };
  };

  return { baseTmp, repoDir, wtRoot, graphPath, userProfilePath, mockHandler, capturedBriefs };
}

test('Q (DEP): validateTaskGraph rejects input_dependencies outside depends_on while keeping legacy graphs valid', (t) => {
  const { repoDir, graphPath } = makeDepFixture(t, { requireIntegratedInputs: true });
  const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(validateTaskGraph(graph, { repoDir }).valid, true);

  graph.nodes[2].input_dependencies = ['slice-a', 'not-a-dep'];
  const invalid = validateTaskGraph(graph, { repoDir });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.some((e) => e.code === 'INVALID_INPUT_DEPENDENCY' && e.dependency === 'not-a-dep'));
});

test('Q (DEP): ordering-only legacy graphs stay compatible and record honest base_inputs without claiming integration coverage', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler, capturedBriefs } = makeDepFixture(t, {
    requireIntegratedInputs: false,
  });

  const runRes = await runSwarm({
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler,
  });
  assert.equal(runRes.ok, true, JSON.stringify(runRes));
  assert.equal(runRes.all_accepted, true);

  const g = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeC = g.nodes.find((n) => n.id === 'slice-c');
  assert.equal(nodeC.state, 'ACCEPTED');
  assert.equal(nodeC.base_inputs.verified_integrated_base, false);
  assert.deepEqual(nodeC.base_inputs.missing_from_base, ['slice-a', 'slice-b']);
  assert.equal(nodeC.base_inputs.dependencies.every((d) => d.included_in_base === false && d.required_in_base === false), true);
  assert.match(capturedBriefs['slice-c'], /Missing From Base: \[slice-a, slice-b\]/);
});

test('Q (DEP/E27): C requiring A and B holds on unintegrated base, rejects stale reused worktree, runs after wave-1 integration, and reconciles cleanly', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler, capturedBriefs } = makeDepFixture(t, {
    requireIntegratedInputs: true,
  });
  const initSha = git(repoDir, 'rev-parse', 'main');

  // Wave 1: A and B run to ACCEPTED; C MUST hold with MISSING_INTEGRATED_INPUTS (no auto branch composition!)
  const wave1 = await runSwarm({
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler,
  });
  assert.equal(wave1.ok, false);
  assert.equal(wave1.exitCode, 2);
  assert.equal(wave1.code, 'MISSING_INTEGRATED_INPUTS');
  assert.equal(wave1.all_accepted, false);
  assert.equal(wave1.blocked_inputs.some((b) => b.id === 'slice-c' && b.missing_inputs.includes('slice-a') && b.missing_inputs.includes('slice-b')), true);
  assert.equal(git(repoDir, 'rev-parse', 'main'), initSha, 'No automatic branch merge may mutate main');

  const afterWave1 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(afterWave1.nodes.find((n) => n.id === 'slice-a').state, 'ACCEPTED');
  assert.equal(afterWave1.nodes.find((n) => n.id === 'slice-b').state, 'ACCEPTED');
  assert.equal(afterWave1.nodes.find((n) => n.id === 'slice-c').state, 'PENDING');
  assert.equal(afterWave1.nodes.find((n) => n.id === 'slice-c').worktree, null);

  // Direct calls to prepareSwarm, execSwarmTask, and transitionTask(->RUNNING) all refuse cleanly without mutating C
  const prepHeld = prepareSwarm({ repoDir, graphPath, userProfilePath, worktreeRoot: wtRoot, noPilot: true, dryRun: true });
  assert.equal(prepHeld.plans.length, 0);
  assert.equal(prepHeld.blocked_inputs[0].id, 'slice-c');

  const execHeld = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-c',
    role: 'worker-owner',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(execHeld.ok, false);
  assert.equal(execHeld.exitCode, 2);
  assert.equal(execHeld.code, 'MISSING_INTEGRATED_INPUTS');
  assert.deepEqual(execHeld.missing_inputs, ['slice-a', 'slice-b']);
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes.find((n) => n.id === 'slice-c').state, 'PENDING');

  const transHeld = transitionTask({
    graphPath,
    id: 'slice-c',
    to: 'RUNNING',
    owner: 'worker_mock',
    repoDir,
    dryRun: true,
  });
  assert.equal(transHeld.ok, false);
  assert.equal(transHeld.code, 'MISSING_INTEGRATED_INPUTS');

  // Wave 1 authorized merge: shipStack defers unstarted C waiting on input_dependencies and lands A & B cleanly
  const dryMerge1 = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(dryMerge1.ok, true, JSON.stringify(dryMerge1));
  assert.deepEqual(dryMerge1.merge_order.map((m) => m.id), ['slice-a', 'slice-b']);
  assert.deepEqual(dryMerge1.pending, ['slice-c']);

  const merge1 = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(merge1.ok, true, JSON.stringify(merge1));
  assert.equal(merge1.merged_count, 2);
  assert.deepEqual(merge1.pending, ['slice-c']);
  assert.equal(merge1.stack_landed, false);

  // Stale reused branch/worktree guard: if sp/slice-c already existed at old initSha, execSwarmTask blocks until reset
  git(repoDir, 'branch', 'sp/slice-c', initSha);
  const staleReuse = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-c',
    role: 'worker-owner',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(staleReuse.ok, false);
  assert.equal(staleReuse.code, 'MISSING_INTEGRATED_INPUTS');
  git(repoDir, 'branch', '-D', 'sp/slice-c');

  // Wave 2: main now contains verified A and B -> C runs on verified integrated base and consumes both inputs!
  const q2 = computeReadyQueue(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir });
  assert.deepEqual(q2.ready, ['slice-c']);

  const wave2 = await runSwarm({
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler,
  });
  assert.equal(wave2.ok, true, JSON.stringify(wave2));
  assert.equal(wave2.all_accepted, true);

  const afterWave2 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeC = afterWave2.nodes.find((n) => n.id === 'slice-c');
  assert.equal(nodeC.state, 'ACCEPTED');
  assert.equal(nodeC.base_inputs.verified_integrated_base, true);
  assert.deepEqual(nodeC.base_inputs.missing_from_base, []);
  assert.deepEqual(nodeC.base_inputs.input_paths, ['src/a.mjs', 'src/b.mjs']);
  assert.equal(nodeC.base_inputs.dependencies.every((d) => d.included_in_base === true && d.required_in_base === true), true);
  assert.match(capturedBriefs['slice-c'], /verified_integrated_base=true/);

  // Wave 2 merge lands C and final reconcileGraph confirms everything
  const merge2 = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(merge2.ok, true, JSON.stringify(merge2));
  assert.equal(merge2.merged_count, 1);
  assert.equal(merge2.stack_landed, true);
  assert.equal(reconcileGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir }).reconciled, true);
});

test('Q (DEP): explicit verified integrated baseRef allows C before main merges, and reconcileGraph flags INPUT_DEPENDENCY_DRIFT if upstream missing from C commit', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeDepFixture(t, {
    requireIntegratedInputs: true,
  });

  // Complete A and B (ACCEPTED, NOT merged to main)
  const wave1 = await runSwarm({
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler,
  });
  assert.equal(wave1.code, 'MISSING_INTEGRATED_INPUTS');

  // Create an explicit integrated staging branch containing both verified A & B commits
  git(repoDir, 'checkout', '-qb', 'staging/ab', 'main');
  git(repoDir, 'merge', '--no-ff', '--no-edit', 'sp/slice-a');
  git(repoDir, 'merge', '--no-ff', '--no-edit', 'sp/slice-b');
  git(repoDir, 'checkout', '-q', 'main');

  const g = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeC = g.nodes.find((n) => n.id === 'slice-c');
  assert.equal(inspectBaseInputs(g, nodeC, { repoDir, baseRef: 'main' }).ok, false);
  assert.equal(inspectBaseInputs(g, nodeC, { repoDir, baseRef: 'staging/ab' }).ok, true);

  // Running C with explicit verified integrated baseRef succeeds cleanly
  const wC = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-c',
    baseRef: 'staging/ab',
    role: 'worker-owner',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(wC.ok, true, JSON.stringify(wC));
  assert.equal(wC.base_inputs.base_ref, 'staging/ab');
  assert.equal(wC.base_inputs.verified_integrated_base, true);
  const rC = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-c',
    role: 'reviewer',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(rC.ok, true, JSON.stringify(rC));
  assert.equal(reconcileGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir }).reconciled, true);

  // Negative control: if A advances to a new commit NOT included in C's commit, reconcileGraph flags INPUT_DEPENDENCY_DRIFT
  const afterG = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const wtA = afterG.nodes.find((n) => n.id === 'slice-a').worktree;
  fs.writeFileSync(path.join(wtA, 'src', 'a.mjs'), 'export const rate = 11;\n');
  git(wtA, 'add', 'src/a.mjs');
  git(wtA, 'commit', '-q', '-m', 'advance slice-a');
  const driftRec = reconcileGraph(afterG, { repoDir });
  assert.equal(driftRec.reconciled, false);
  assert.ok(driftRec.drifts.some((d) => d.id === 'slice-c' && d.code === 'INPUT_DEPENDENCY_DRIFT'));
});
