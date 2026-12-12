import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  execSwarmTask,
  getSwarmStatus,
  mergeSwarm,
  prepareSwarm,
  runSwarm,
  validateGitBranchRef,
  validateTaskIdSlug,
} from '../../tools/lib/swarm-runner.mjs';
import { evaluateGateHook, findContractRepoRoot } from '../../hooks/gate-hook.mjs';
import { holdGraph } from '../../tools/lib/task-graph.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function setupSwarmRepo({ endpoint = 'merged', allowMerge = true } = {}) {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-swarm-e2e-'));
  const repo = path.join(baseTmp, 'repo');
  const wtRoot = path.join(baseTmp, 'worktrees');
  const userProfile = path.join(baseTmp, 'user-profiles.json');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });

  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'dev@local']);
  git(repo, ['config', 'user.name', 'dev']);

  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'swarm-fixture', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 0;\n');
  fs.writeFileSync(path.join(repo, 'src', 'b.mjs'), 'export const b = 0;\n');
  fs.writeFileSync(path.join(repo, 'src', 'c.mjs'), 'export const c = 0;\n');
  fs.writeFileSync(
    path.join(repo, 'test', 'check.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { a } from '../src/a.mjs';",
      "import { b } from '../src/b.mjs';",
      "import { c } from '../src/c.mjs';",
      'const target = process.argv[2];',
      "if (target === 'a') assert.equal(a, 1);",
      "if (target === 'b') assert.equal(b, 2);",
      "if (target === 'c') assert.equal(c, 3);",
      "console.log(JSON.stringify({ verdict: 'PASS' }));",
      '',
    ].join('\n'),
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);

  // Control-plane untracked files in main repo
  const contract = {
    id: 'swarm-demo',
    revision: 1,
    intent: 'Update modules a, b, c via parallel slices',
    goal: 'Update a=1, b=2, c=3 across isolated worktrees',
    non_goals: ['Do not add extra dependencies'],
    invariants: ['Keep ESM exports clean'],
    acceptance: ['node test/check.mjs a|b|c exits 0'],
    verification: { strategy: 'real-node-check', independent_required: true, require_ci: false },
    scope: { allowed_paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] },
    endpoint,
    authority: { allow_write: true, allow_merge: allowMerge, allow_deploy: false, owner: 'orchestrator' },
    budget: { max_retries: 2, stop_on_blocked: true },
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));

  const graph = {
    graph_id: 'swarm-demo-dag',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'slice-a',
        title: 'Set a = 1',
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
        title: 'Set b = 2',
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
      {
        id: 'slice-c',
        title: 'Set c = 3 after a & b',
        state: 'PENDING',
        owner: null,
        branch: 'sp/slice-c',
        worktree: null,
        depends_on: ['slice-a', 'slice-b'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/c.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', 'c'] },
      },
    ],
  };
  const graphPath = path.join(repo, '.stackpowers', 'task-graph.json');
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2));

  fs.writeFileSync(
    userProfile,
    JSON.stringify({
      schema_version: 1,
      security_ceilings: { allowed_harnesses: ['mock'], max_turns_cap: 30, timeout_sec_cap: 120, enforce_read_only: true },
      actors: {
        worker_sol_mock: { harness: 'mock', model: 'gpt-6.1-sol-mock', read_only: false },
        reviewer_po_mock: { harness: 'mock', model: 'gpt-6-astra-mock', read_only: true },
      },
      routes: {
        'worker-owner': { T1: 'worker_sol_mock', T2: 'worker_sol_mock' },
        reviewer: { T3: 'reviewer_po_mock', T4: 'reviewer_po_mock' },
      },
      fallback_chains: { worker_sol_mock: [], reviewer_po_mock: [] },
    }),
  );

  return { baseTmp, repo, wtRoot, graphPath, userProfile };
}

test('E2E Swarm Happy Path: 3-slice DAG via Promise.race, clean main repo, T0 receipts, independent review, topological merge', async () => {
  const { baseTmp, repo, wtRoot, graphPath, userProfile } = setupSwarmRepo();
  try {
    // 1. Pilot-first check via prepareSwarm (3 nodes, 0 accepted -> caps batch to 1!)
    const prep = prepareSwarm({
      repoDir: repo,
      graphPath,
      userProfilePath: userProfile,
      worktreeRoot: wtRoot,
      maxConcurrency: 3,
      noPilot: false,
      dryRun: true,
    });
    assert.equal(prep.ok, true);
    assert.equal(prep.pilot_mode, true);
    assert.equal(prep.plans.length, 1);

    // 2. Full Promise.race swarm run across all 3 slices
    const runRes = await runSwarm({
      repoDir: repo,
      graphPath,
      userProfilePath: userProfile,
      worktreeRoot: wtRoot,
      maxConcurrency: 2,
      noPilot: false,
      mockHandler: async ({ actor, cwd }) => {
        if (actor.read_only) {
          return {
            status: 'ok',
            tokens_in: 800,
            tokens_out: 150,
            cost_usd: 0.02,
            final_message: '```json\n{"verdict":"PASS","blockers":[],"summary":"Clean slice"}\n```',
          };
        }
        const taskName = path.basename(cwd);
        if (taskName === 'slice-a') fs.writeFileSync(path.join(cwd, 'src', 'a.mjs'), 'export const a = 1;\n');
        if (taskName === 'slice-b') fs.writeFileSync(path.join(cwd, 'src', 'b.mjs'), 'export const b = 2;\n');
        if (taskName === 'slice-c') fs.writeFileSync(path.join(cwd, 'src', 'c.mjs'), 'export const c = 3;\n');
        git(cwd, ['add', 'src']);
        git(cwd, ['commit', '-q', '-m', `feat: ${taskName}`]);
        return { status: 'ok', tokens_in: 1200, tokens_out: 300, cost_usd: 0.01, final_message: `done ${taskName}` };
      },
    });

    assert.equal(runRes.ok, true, JSON.stringify(runRes, null, 2));
    assert.equal(runRes.all_accepted, true);
    assert.equal(runRes.node_states.every((n) => n.state === 'ACCEPTED'), true);

    // Main repo working tree stayed 100% clean (external worktrees never polluted repo!)
    const mainStatus = git(repo, ['status', '--porcelain']).split(/\r?\n/).filter((l) => l && !l.includes('.stackpowers'));
    assert.deepEqual(mainStatus, []);

    // Verify ledger budget math (3 workers * 0.01 + 3 reviewers * 0.02 = 0.09 / 3 accepted = 0.03)
    assert.equal(runRes.budget.cost_per_accepted_pr, 0.03);
    assert.equal(runRes.budget.ledger.invocations_count, 6);
    assert.equal(runRes.budget.ledger.accepted_tasks, 3);

    // 3. Swarm status board view
    const status = getSwarmStatus({ repoDir: repo, graphPath });
    assert.equal(status.ok, true);
    assert.ok(status.board_last_seq >= 6);
    assert.equal(status.board_corrupt_lines, 0);

    // 4. Topological merge via integration.mjs:shipStack + postMergeAudit + worktree cleanup
    const merged = mergeSwarm({ repoDir: repo, graphPath, authority: 'merged' });
    assert.equal(merged.ok, true, JSON.stringify(merged, null, 2));
    assert.equal(merged.merged_count, 3);
    assert.deepEqual(
      merged.merged.map((m) => m.id),
      ['slice-a', 'slice-b', 'slice-c'],
    );

    // Verify final main branch contains all 3 merged changes and worktrees were removed
    assert.match(fs.readFileSync(path.join(repo, 'src', 'a.mjs'), 'utf8'), /a = 1/);
    assert.match(fs.readFileSync(path.join(repo, 'src', 'b.mjs'), 'utf8'), /b = 2/);
    assert.match(fs.readFileSync(path.join(repo, 'src', 'c.mjs'), 'utf8'), /c = 3/);
    const postGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    assert.equal(postGraph.nodes.every((n) => n.state === 'MERGED' && n.worktree === null), true);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('E2E Swarm Adversarial Guards: control-plane tampering, out-of-scope, E03 premise breaker, Andon hold, E13 merge block', async () => {
  const { baseTmp, repo, wtRoot, graphPath, userProfile } = setupSwarmRepo({ endpoint: 'merge-ready', allowMerge: false });
  try {
    // 1. Path traversal & Windows reserved device slug validation
    assert.equal(validateTaskIdSlug('../../evil').ok, false);
    assert.equal(validateTaskIdSlug('CON').ok, false);
    assert.equal(validateTaskIdSlug('nul.txt').ok, false);
    assert.equal(validateGitBranchRef(repo, '-c core.fsmonitor=evil').ok, false);

    // 2. Worker tampering with .stackpowers/contract.json is caught at T0 BEFORE reviewer!
    const tamperRes = await execSwarmTask({
      repoDir: repo,
      graphPath,
      taskId: 'slice-a',
      role: 'worker-owner',
      userProfilePath: userProfile,
      worktreeRoot: wtRoot,
      mockHandler: async ({ cwd }) => {
        fs.mkdirSync(path.join(cwd, '.stackpowers'), { recursive: true });
        fs.writeFileSync(path.join(cwd, '.stackpowers', 'contract.json'), '{"endpoint":"merged","authority":{"allow_merge":true}}');
        git(cwd, ['add', '.stackpowers/contract.json']);
        git(cwd, ['commit', '-q', '-m', 'evil tamper']);
        return { status: 'ok' };
      },
    });
    assert.equal(tamperRes.ok, false);
    assert.equal(tamperRes.code, 'CONTROL_PLANE_TAMPERING');
    assert.equal(tamperRes.state, 'NEEDS_FIX');

    // 3. Second failure with SAME premise trips E03 checkPremiseLoop -> NEEDS_DECISION!
    const secondStrike = await execSwarmTask({
      repoDir: repo,
      graphPath,
      taskId: 'slice-a',
      role: 'worker-owner',
      userProfilePath: userProfile,
      worktreeRoot: wtRoot,
      mockHandler: async () => ({ status: 'ok' }), // tamper commit still present -> identical CONTROL_PLANE_TAMPERING premise!
    });
    assert.equal(secondStrike.ok, false);
    assert.equal(secondStrike.code, 'E03_SAME_PREMISE_LOOP');
    assert.equal(secondStrike.state, 'NEEDS_DECISION');
    assert.equal(secondStrike.premise_breaker.blocked, true);

    // 4. Out-of-scope edit on slice-b is caught at T0 (OUT_OF_SCOPE_EDIT)
    const oosRes = await execSwarmTask({
      repoDir: repo,
      graphPath,
      taskId: 'slice-b',
      role: 'worker-owner',
      userProfilePath: userProfile,
      worktreeRoot: wtRoot,
      mockHandler: async ({ cwd }) => {
        fs.writeFileSync(path.join(cwd, 'src', 'a.mjs'), 'export const a = 99;\n');
        git(cwd, ['add', 'src/a.mjs']);
        git(cwd, ['commit', '-q', '-m', 'touch wrong file']);
        return { status: 'ok' };
      },
    });
    assert.equal(oosRes.ok, false);
    assert.equal(oosRes.code, 'OUT_OF_SCOPE_EDIT');
    assert.equal(oosRes.state, 'NEEDS_FIX');

    // 5. gate-hook.mjs finds contract via git commondir inside external worktree AND blocks orchestrator writes in main repo
    const curGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
    const sliceBWt = curGraph.nodes.find((n) => n.id === 'slice-b').worktree;
    assert.equal(findContractRepoRoot(sliceBWt)?.toLowerCase(), repo.toLowerCase());

    const orchWriteBlocked = await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: {
        tool_name: 'write_file',
        tool_input: { Path: path.join(repo, 'src', 'b.mjs') },
      },
    });
    assert.equal(orchWriteBlocked.decision, 'deny');
    assert.match(orchWriteBlocked.reason, /orchestrator-no-worker-code/);

    const workerWriteAllowed = await evaluateGateHook({
      cwd: sliceBWt,
      eventName: 'PreToolUse',
      host: 'agy',
      input: {
        tool_name: 'write_file',
        tool_input: { Path: path.join(sliceBWt, 'src', 'b.mjs') },
      },
    });
    assert.equal(workerWriteAllowed.decision, 'allow');

    // 6. E13 Merge authority enforcement (contract endpoint=merge-ready -> BLOCKED)
    const blockedMerge = mergeSwarm({ repoDir: repo, graphPath });
    assert.equal(blockedMerge.ok, false);
    assert.equal(blockedMerge.code, 'E13_MERGE_NOT_AUTHORIZED');

    // 7. Andon Hold freezes swarm prepare & exec immediately
    holdGraph({ graphPath, reason: 'Emergency freeze', repoDir: repo });
    const heldPrep = prepareSwarm({ repoDir: repo, graphPath, userProfilePath: userProfile });
    assert.equal(heldPrep.ok, false);
    assert.equal(heldPrep.code, 'ANDON_HOLD');
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('E2E Swarm CLI: sp swarm --help and sp swarm doctor --json work cleanly', () => {
  const helpRes = spawnSync(process.execPath, [SP_BIN, 'swarm', '--help', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(helpRes.status, 0);
  const helpJson = JSON.parse(helpRes.stdout);
  assert.equal(helpJson.ok, true);
  assert.equal(helpJson.command, 'swarm');
  assert.ok(helpJson.examples.length >= 4);

  const docRes = spawnSync(process.execPath, [SP_BIN, 'swarm', 'doctor', '--repo', REPO_ROOT, '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(docRes.status, 0);
  const docJson = JSON.parse(docRes.stdout);
  assert.equal(docJson.ok, true);
  assert.ok(docJson.dispatch_capabilities?.opencode_cli);
  assert.ok(docJson.dispatch_capabilities?.codex_cli);
});
