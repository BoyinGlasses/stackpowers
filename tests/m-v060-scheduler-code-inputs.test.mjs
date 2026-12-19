import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { validateTaskGraph, computeReadyQueue, inspectBaseInputs } from '../tools/lib/task-graph.mjs';
import {
  DEFAULT_SHARED_CONFIG_GLOBS,
  findSharedConfigOverlap,
  runSwarm,
} from '../tools/lib/swarm-runner.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepoWithContract(dir, nodes, contractAllowed = ['src/**', 'package.json', 'verify.mjs']) {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'dev');
  git(dir, 'config', 'user.email', 'dev@example.com');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.1.0' }, null, 2));
  fs.writeFileSync(path.join(dir, 'src', 'base.js'), 'export const ok = true;\n');
  fs.writeFileSync(
    path.join(dir, 'verify.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n",
  );
  fs.writeFileSync(
    path.join(dir, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'c-v060',
      revision: 1,
      goal: 'WP-600-03 fixture',
      intent: 'Verify code_inputs and shared-config contention serialization',
      endpoint: 'merged',
      authority: { owner: 'owner-human', allow_merge: true },
      scope: { allowed_paths: contractAllowed },
      verification: { driver: 'verify.mjs', independent_required: false },
    }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, '.stackpowers', 'task-graph.json'),
    JSON.stringify({
      graph_id: 'g-v060',
      contract_ref: '.stackpowers/contract.json',
      integration_branch: 'main',
      nodes,
    }, null, 2),
  );
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'chore: init');
}

test('WP-600-03: 3-slice code_inputs holds C until A+B are integrated, then records verified code_input_shas', (t) => {
  const repoDir = makeTempDir('sp-v060-code-inputs-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  const nodes = [
    {
      id: 'slice-a', title: 'A', state: 'ACCEPTED', owner: 'w1', branch: 'sp/a', worktree: null,
      depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [],
    },
    {
      id: 'slice-b', title: 'B', state: 'ACCEPTED', owner: 'w1', branch: 'sp/b', worktree: null,
      depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [],
    },
    {
      id: 'slice-c', title: 'C', state: 'PENDING', owner: null, branch: 'sp/c', worktree: null,
      depends_on: ['slice-a', 'slice-b'], code_inputs: ['slice-a', 'slice-b'],
      contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [],
    },
  ];
  initRepoWithContract(repoDir, nodes);

  git(repoDir, 'checkout', '-q', '-b', 'sp/a');
  fs.writeFileSync(path.join(repoDir, 'src', 'a.js'), 'export const a = 1;\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'feat: a');
  const shaA = git(repoDir, 'rev-parse', 'HEAD');

  git(repoDir, 'checkout', '-q', 'main');
  git(repoDir, 'checkout', '-q', '-b', 'sp/b');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.js'), 'export const b = 2;\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'feat: b');
  const shaB = git(repoDir, 'rev-parse', 'HEAD');
  git(repoDir, 'checkout', '-q', 'main');

  const graph = JSON.parse(fs.readFileSync(path.join(repoDir, '.stackpowers', 'task-graph.json'), 'utf8'));
  const val = validateTaskGraph(graph, { repoDir });
  assert.equal(val.valid, true, JSON.stringify(val.errors));

  // Before integration onto main, C must stay blocked with MISSING_INTEGRATED_INPUTS.
  const qBefore = computeReadyQueue(graph, { repoDir, baseRef: 'main' });
  assert.deepEqual(qBefore.ready, []);
  const cBlock = qBefore.blocked.find((b) => b.id === 'slice-c');
  assert.equal(cBlock?.code, 'MISSING_INTEGRATED_INPUTS');
  assert.deepEqual(cBlock?.missing_inputs, ['slice-a', 'slice-b']);

  // Merge A and B into main.
  git(repoDir, 'merge', '--no-ff', '--no-edit', 'sp/a');
  git(repoDir, 'merge', '--no-ff', '--no-edit', 'sp/b');

  const qAfter = computeReadyQueue(graph, { repoDir, baseRef: 'main' });
  assert.deepEqual(qAfter.ready, ['slice-c']);

  const inspected = inspectBaseInputs(graph, graph.nodes[2], { repoDir, baseRef: 'main' });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.code_input_shas['slice-a'], shaA);
  assert.equal(inspected.code_input_shas['slice-b'], shaB);

  // Unknown code_inputs and cycles must be rejected cleanly.
  const badGraph = structuredClone(graph);
  badGraph.nodes[0].code_inputs = ['slice-c'];
  const badVal = validateTaskGraph(badGraph, { repoDir });
  assert.equal(badVal.valid, false);
  assert.ok(badVal.errors.some((e) => e.code === 'DEPENDENCY_CYCLE'));
});

test('WP-600-03: scheduler serializes concurrent tasks touching overlapping shared-config globs', async (t) => {
  const repoDir = makeTempDir('sp-v060-shared-cfg-');
  const wtRoot = makeTempDir('sp-v060-shared-wt-');
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  });

  const nodes = [
    {
      id: 'cfg-1', title: 'Config 1', state: 'READY', owner: null, branch: 'sp/cfg-1', worktree: null,
      depends_on: [], allowed_paths: ['package.json', 'src/c1.js'],
      contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [],
    },
    {
      id: 'cfg-2', title: 'Config 2', state: 'READY', owner: null, branch: 'sp/cfg-2', worktree: null,
      depends_on: [], allowed_paths: ['package.json', 'src/c2.js'],
      contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [],
    },
  ];
  assert.deepEqual(findSharedConfigOverlap(nodes[0], nodes[1], DEFAULT_SHARED_CONFIG_GLOBS), ['package.json']);
  initRepoWithContract(repoDir, nodes);

  const profilesPath = path.join(repoDir, 'profiles.json');
  fs.writeFileSync(
    profilesPath,
    JSON.stringify({
      schema_version: 1,
      defaults: { max_concurrency: 2, stagger_ms: 0, backoff_ms: 0 },
      actors: {
        w_mock: { harness: 'mock', read_only: false },
        r_mock: { harness: 'mock', read_only: true },
      },
      routes: {
        'worker-owner': { T1: 'w_mock', T2: 'w_mock', T3: 'w_mock' },
        reviewer: { T3: 'r_mock', T4: 'r_mock' },
      },
    }, null, 2),
  );

  let activeWorkers = 0;
  let maxConcurrentWorkers = 0;
  const runRes = await runSwarm({
    repoDir,
    profilePath: profilesPath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    staggerMs: 0,
    backoffMs: 0,
    mockHandler: async ({ actor, cwd }) => {
      if (actor.read_only) {
        return { status: 'ok', final_message: '```json\n{"verdict":"PASS","blockers":[],"summary":"ok"}\n```' };
      }
      activeWorkers++;
      maxConcurrentWorkers = Math.max(maxConcurrentWorkers, activeWorkers);
      await new Promise((r) => setTimeout(r, 80));
      const target = cwd.includes('cfg-1') ? 'src/c1.js' : 'src/c2.js';
      fs.writeFileSync(path.join(cwd, target), `export const v = ${Date.now()};\n`);
      git(cwd, 'add', target);
      git(cwd, 'commit', '-q', '-m', `feat: ${target}`);
      activeWorkers--;
      return { status: 'ok', final_message: 'done' };
    },
  });

  assert.equal(runRes.ok, true, JSON.stringify(runRes));
  assert.equal(maxConcurrentWorkers, 1, 'tasks sharing package.json must serialize');
});
