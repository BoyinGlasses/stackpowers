import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  execSwarmTask,
  isStructuralOrDepShipBlocker,
  mergeSwarm,
  resolveShipStackFailure,
  runSwarm,
} from '../tools/lib/swarm-runner.mjs';
import { reconcileGraph, transitionTask } from '../tools/lib/task-graph.mjs';
import { isMergedViaNonFirstParent, postMergeAudit } from '../tools/lib/integration.mjs';
import { readNdjsonSafe } from '../tools/lib/store-lock.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function countMergeCommits(repoDir, branch = 'main') {
  const out = git(repoDir, 'rev-list', '--merges', '--count', branch);
  return Number.parseInt(out, 10);
}

function makeRecoveryFixture(t, { graphId = 'r037-recovery', withInputDepsOnC = false } = {}) {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v037-r-'));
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

  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'r037-fixture', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(repoDir, 'src', 'a.mjs'), 'export const rate = 0;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.mjs'), 'export const tax = 0;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'c.mjs'), 'export const total = 0;\n');
  fs.writeFileSync(
    path.join(repoDir, 'test', 'check.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { rate } from '../src/a.mjs';",
      "import { tax } from '../src/b.mjs';",
      "import { total } from '../src/c.mjs';",
      'const mode = process.argv[2];',
      "if (mode === 'a') assert.equal(rate, 10);",
      "if (mode === 'b') assert.equal(tax, 2);",
      "if (mode === 'c-flat') assert.equal(total, 12);",
      "if (mode === 'c-integrated') {",
      '  assert.equal(rate, 10);',
      '  assert.equal(tax, 2);',
      '  assert.equal(total, rate + tax);',
      '}',
      'const art = `.stackpowers/runs/reports/${mode}.txt`;',
      'fs.mkdirSync(path.dirname(art), { recursive: true });',
      'fs.writeFileSync(art, `ok:${mode}\\n`);',
      'console.log(JSON.stringify({ verdict: "PASS", artifacts: [art] }));',
      '',
    ].join('\n'),
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'init');

  const contract = {
    id: `${graphId}-contract`,
    revision: 1,
    intent: 'Implement a, b, c and recover cleanly across interrupted merges',
    goal: 'Merge slices safely without duplicate merge or lost proof',
    non_goals: ['No auto branch composition'],
    invariants: ['Keep target history truthful'],
    acceptance: ['node test/check.mjs a|b|c exits 0'],
    verification: { strategy: 'real-node-check', independent_required: true, require_ci: false },
    scope: { allowed_paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] },
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, owner: 'orchestrator' },
    budget: { max_retries: 1, stop_on_blocked: true },
  };
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));

  const graph = {
    graph_id: graphId,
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
      {
        id: 'slice-c',
        title: 'Set total',
        state: 'PENDING',
        owner: null,
        branch: 'sp/slice-c',
        worktree: null,
        depends_on: ['slice-a', 'slice-b'],
        ...(withInputDepsOnC
          ? {
              input_dependencies: ['slice-a', 'slice-b'],
              input_paths: ['src/a.mjs', 'src/b.mjs'],
            }
          : {}),
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/c.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', withInputDepsOnC ? 'c-integrated' : 'c-flat'] },
      },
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

  const mockHandler = async ({ actor, cwd }) => {
    if (actor.read_only) {
      return { status: 'ok', final_message: '```json\n{"verdict":"PASS","blockers":[],"summary":"Approved"}\n```' };
    }
    const name = path.basename(cwd);
    if (name === 'slice-a') fs.writeFileSync(path.join(cwd, 'src', 'a.mjs'), 'export const rate = 10;\n');
    if (name === 'slice-b') fs.writeFileSync(path.join(cwd, 'src', 'b.mjs'), 'export const tax = 2;\n');
    if (name === 'slice-c') {
      if (withInputDepsOnC) {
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

  return { baseTmp, repoDir, wtRoot, graphPath, userProfilePath, contract, mockHandler };
}

test('R (E08/E32): crash after first git merge before graph persistence (ACCEPTED) resumes without duplicate merge, overwritten evidence, or skipped tasks', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeRecoveryFixture(t, {
    graphId: 'r037-crash-accepted',
    withInputDepsOnC: false,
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

  const preGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeABefore = preGraph.nodes.find((n) => n.id === 'slice-a');
  const origReceiptA = fs.readFileSync(path.resolve(nodeABefore.worktree, nodeABefore.evidence_ref));

  // Simulate crash immediately after first git merge (slice-a) and BEFORE graph persistence!
  assert.throws(
    () =>
      mergeSwarm({
        repoDir,
        graphPath,
        authority: 'merged',
        userProfilePath,
        onAfterGitMerge: ({ taskId }) => {
          if (taskId === 'slice-a') {
            throw new Error('SIMULATED_CRASH_AFTER_FIRST_GIT_MERGE');
          }
        },
      }),
    /SIMULATED_CRASH_AFTER_FIRST_GIT_MERGE/,
  );

  // Git main advanced by 1 merge commit, while task-graph.json STILL has slice-a as ACCEPTED!
  assert.equal(countMergeCommits(repoDir, 'main'), 1);
  const crashedGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(crashedGraph.nodes.find((n) => n.id === 'slice-a').state, 'ACCEPTED');
  assert.equal(fs.existsSync(nodeABefore.worktree), true);

  // reconcileGraph MUST detect MERGE_STATE_DRIFT with certain_merge_parent=true
  const recCrashed = reconcileGraph(crashedGraph, { repoDir });
  assert.equal(recCrashed.reconciled, false);
  assert.ok(
    recCrashed.drifts.some(
      (d) => d.id === 'slice-a' && d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === true,
    ),
    JSON.stringify(recCrashed.drifts),
  );

  // Dry-run plan MUST agree with Git history: reconcile slice-a, merge slice-b and slice-c
  const dryResume = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(dryResume.ok, true, JSON.stringify(dryResume));
  assert.deepEqual(dryResume.reconcile_order.map((x) => x.id), ['slice-a']);
  assert.deepEqual(dryResume.merge_order.map((x) => x.id), ['slice-b', 'slice-c']);

  // Resume mergeSwarm: reconciles slice-a without re-merging, merges slice-b and slice-c
  const resumed = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.reconciled_count, 1);
  assert.deepEqual(resumed.reconciled.map((x) => x.id), ['slice-a']);
  assert.equal(resumed.merged_count, 2);
  assert.deepEqual(resumed.merged.map((x) => x.id), ['slice-b', 'slice-c']);
  assert.equal(resumed.stack_landed, true);

  // Exactly 3 merge commits total on main (zero duplicate merge for slice-a!)
  assert.equal(countMergeCommits(repoDir, 'main'), 3);
  assert.deepEqual(fs.readFileSync(path.resolve(repoDir, nodeABefore.evidence_ref)), origReceiptA);

  const finalGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(finalGraph.nodes.every((n) => n.state === 'MERGED' && n.worktree === null), true);
  assert.equal(reconcileGraph(finalGraph, { repoDir }).reconciled, true);

  // Idempotent ledger: exactly one MERGED event per slice, and slice-a records reconciled_after_crash
  const ledgerPath = path.join(repoDir, '.stackpowers', 'runs', 'dispatch-ledger.jsonl');
  const mergedEvents = readNdjsonSafe(ledgerPath).records.filter((r) => r.kind === 'MERGED');
  assert.deepEqual(mergedEvents.map((e) => e.task_id), ['slice-a', 'slice-b', 'slice-c']);
  assert.equal(mergedEvents[0].refs.reconciled_after_crash, true);
  assert.equal(mergedEvents[0].refs.duplicate_merge_avoided, true);
});

test('R (E08/E32): crash windows 2 (MERGE_READY before MERGED) and 3 (MERGED before worktree cleanup) recover cleanly', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeRecoveryFixture(t, {
    graphId: 'r037-crash-windows-2-3',
    withInputDepsOnC: false,
  });

  // Run only slice-a and slice-b
  const g0 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  g0.nodes = g0.nodes.slice(0, 2);
  fs.writeFileSync(graphPath, JSON.stringify(g0, null, 2));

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

  // Window 2: promote slice-a to MERGE_READY, then merge slice-a in git without transitioning to MERGED
  const pre = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeA = pre.nodes[0];
  const prom = transitionTask({
    graphPath,
    id: 'slice-a',
    to: 'MERGE_READY',
    owner: nodeA.owner,
    branch: nodeA.branch,
    worktree: nodeA.worktree,
    trunk: 'main',
    repoDir,
  });
  assert.equal(prom.ok, true, JSON.stringify(prom));

  git(repoDir, 'checkout', 'main');
  git(repoDir, 'merge', '--no-ff', '--no-edit', nodeA.branch);
  assert.equal(countMergeCommits(repoDir, 'main'), 1);

  const recW2 = reconcileGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir });
  assert.equal(recW2.reconciled, false);
  assert.ok(recW2.drifts.some((d) => d.id === 'slice-a' && d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === true));

  // Resume with cleanupWorktrees=false first to simulate Window 3 (MERGED with leftover worktree)
  const resW2 = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, cleanupWorktrees: false });
  assert.equal(resW2.ok, true, JSON.stringify(resW2));
  assert.equal(resW2.reconciled_count, 1);
  assert.equal(resW2.merged_count, 1);
  assert.equal(countMergeCommits(repoDir, 'main'), 2);
  const afterW2 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(afterW2.nodes.every((n) => n.state === 'MERGED' && n.worktree !== null), true);

  // Window 3: resume with cleanupWorktrees=true -> cleans leftover worktrees with zero new merges
  const dryW3 = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, cleanupWorktrees: true, dryRun: true });
  assert.equal(dryW3.ok, true, JSON.stringify(dryW3));
  assert.deepEqual(dryW3.cleanup_pending, ['slice-a', 'slice-b']);
  assert.deepEqual(dryW3.merge_order, []);

  const resW3 = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, cleanupWorktrees: true });
  assert.equal(resW3.ok, true, JSON.stringify(resW3));
  assert.equal(countMergeCommits(repoDir, 'main'), 2);
  assert.deepEqual(resW3.cleaned_worktrees, ['slice-a', 'slice-b']);
  const afterW3 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(afterW3.nodes.every((n) => n.state === 'MERGED' && n.worktree === null), true);
  assert.equal(reconcileGraph(afterW3, { repoDir }).reconciled, true);
});

test('R (E08/E32): uncertain reconciliation (ff without merge parent, conflicting proof, external trunk commit) preserves recoverable worktrees and never weakens E32', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeRecoveryFixture(t, {
    graphId: 'r037-uncertain',
    withInputDepsOnC: false,
  });
  const g0 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  g0.nodes = g0.nodes.slice(0, 2);
  fs.writeFileSync(graphPath, JSON.stringify(g0, null, 2));

  const runRes = await runSwarm({
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler,
  });
  assert.equal(runRes.ok, true);

  const snap = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeA = snap.nodes[0];
  const nodeB = snap.nodes[1];
  const mainStart = git(repoDir, 'rev-parse', 'main');

  // Case 1: fast-forward main to slice-a without a merge-commit parent -> uncertain! Worktree preserved!
  git(repoDir, 'checkout', 'main');
  git(repoDir, 'merge', '--ff-only', nodeA.branch);
  const recUncertain = reconcileGraph(snap, { repoDir });
  assert.equal(recUncertain.reconciled, false);
  assert.ok(recUncertain.drifts.some((d) => d.id === 'slice-a' && d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === false));

  const blockedUncertain = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(blockedUncertain.ok, false);
  assert.equal(blockedUncertain.code, 'MERGE_RECOVERY_UNCERTAIN');
  assert.equal(blockedUncertain.worktree_preserved, true);
  assert.equal(fs.existsSync(nodeA.worktree), true);
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes[0].state, 'ACCEPTED');

  // Reset disposable fixture branch back to mainStart and test Case 2 (external commit on main MUST still fail E32!)
  git(repoDir, 'reset', '--hard', mainStart);
  git(repoDir, 'merge', '--no-ff', '--no-edit', nodeA.branch);
  fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'external commit\n');
  git(repoDir, 'add', 'unrelated.txt');
  git(repoDir, 'commit', '-q', '-m', 'chore: external commit on main');

  const blockedExternal = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(blockedExternal.ok, false);
  assert.equal(blockedExternal.code, 'SHIP_STACK_BLOCKED');
  assert.equal(blockedExternal.ship_stack.blocked_at, 'slice-b');
  assert.equal(fs.existsSync(nodeA.worktree), true);
  assert.equal(fs.existsSync(nodeB.worktree), true);

  // Case 3: conflicting retained proof during crash recovery preserves worktree without overwriting either copy
  git(repoDir, 'reset', '--hard', 'HEAD~1'); // back to just A's merge commit
  const destReceipt = path.resolve(repoDir, nodeA.evidence_ref);
  fs.mkdirSync(path.dirname(destReceipt), { recursive: true });
  fs.writeFileSync(destReceipt, '{"tampered":true}\n');

  const blockedConflict = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(blockedConflict.ok, false);
  assert.equal(blockedConflict.code, 'EVIDENCE_RETENTION_FAILED');
  assert.equal(fs.readFileSync(destReceipt, 'utf8'), '{"tampered":true}\n');
  assert.equal(fs.existsSync(nodeA.worktree), true);
});

test('Combined P + Q + R: 3-slice fixture with input_dependencies, mid-merge crash, restart, worktree cleanup, and final reconciliation agree end-to-end', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, contract, mockHandler } = makeRecoveryFixture(t, {
    graphId: 'pqr-combined-037',
    withInputDepsOnC: true,
  });

  // 1. Wave 1: A and B run; C holds cleanly on unintegrated base (Q)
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
  assert.equal(wave1.code, 'MISSING_INTEGRATED_INPUTS');

  // 2. Wave 1 merge crashes after slice-a merges into main before graph persistence (R)
  assert.throws(
    () =>
      mergeSwarm({
        repoDir,
        graphPath,
        authority: 'merged',
        userProfilePath,
        onAfterGitMerge: ({ taskId }) => {
          if (taskId === 'slice-a') throw new Error('CRASH_AFTER_SLICE_A');
        },
      }),
    /CRASH_AFTER_SLICE_A/,
  );
  assert.equal(countMergeCommits(repoDir, 'main'), 1);

  // 3. Fresh-session inspection: reconcileGraph catches MERGE_STATE_DRIFT; dry-run matches Git history
  const midRec = reconcileGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir });
  assert.equal(midRec.reconciled, false);
  assert.ok(midRec.drifts.some((d) => d.id === 'slice-a' && d.code === 'MERGE_STATE_DRIFT'));

  const dryWave1Resume = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(dryWave1Resume.ok, true, JSON.stringify(dryWave1Resume));
  assert.deepEqual(dryWave1Resume.reconcile_order.map((x) => x.id), ['slice-a']);
  assert.deepEqual(dryWave1Resume.merge_order.map((x) => x.id), ['slice-b']);
  assert.deepEqual(dryWave1Resume.pending, ['slice-c']);

  // 4. Resume wave 1 merge: reconciles A (no duplicate merge), merges B, cleans A & B worktrees, defers C
  const wave1Merged = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(wave1Merged.ok, true, JSON.stringify(wave1Merged));
  assert.equal(wave1Merged.reconciled_count, 1);
  assert.equal(wave1Merged.merged_count, 1);
  assert.deepEqual(wave1Merged.pending, ['slice-c']);
  assert.equal(wave1Merged.stack_landed, false);
  assert.equal(countMergeCommits(repoDir, 'main'), 2);

  // 5. Wave 2: C now runs on verified integrated main containing both A (rate=10) & B (tax=2) (Q)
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

  // 6. Wave 2 merge lands C and cleans its worktree (P)
  const wave2Dry = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(wave2Dry.ok, true);
  assert.deepEqual(wave2Dry.reconcile_order, []);
  assert.deepEqual(wave2Dry.merge_order.map((x) => x.id), ['slice-c']);

  const wave2Merged = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(wave2Merged.ok, true, JSON.stringify(wave2Merged));
  assert.equal(wave2Merged.merged_count, 1);
  assert.equal(wave2Merged.stack_landed, true);
  assert.equal(countMergeCommits(repoDir, 'main'), 3);

  // 7. Wipe external worktrees completely and verify restart reconciliation + proof + postMergeAudit agree (P+Q+R)
  fs.rmSync(wtRoot, { recursive: true, force: true });
  const finalGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(finalGraph.nodes.every((n) => n.state === 'MERGED' && n.worktree === null), true);
  assert.equal(reconcileGraph(finalGraph, { repoDir }).reconciled, true);

  for (const node of finalGraph.nodes) {
    const receipt = JSON.parse(fs.readFileSync(path.resolve(repoDir, node.evidence_ref), 'utf8'));
    const audit = postMergeAudit({
      repoDir,
      trunk: 'main',
      mergeSha: node.merged_sha,
      receipt,
      contract,
      owner: node.owner,
      ownerHistory: node.owner_history,
    });
    assert.equal(audit.ok, true, JSON.stringify(audit));
  }

  // Verify deleting one required retained artifact blocks clean verification summary while keeping MERGED state
  const nodeC = finalGraph.nodes.find((n) => n.id === 'slice-c');
  const receiptC = JSON.parse(fs.readFileSync(path.resolve(repoDir, nodeC.evidence_ref), 'utf8'));
  fs.rmSync(path.resolve(repoDir, receiptC.artifacts[1]));
  const afterDeleteRec = reconcileGraph(finalGraph, { repoDir });
  assert.equal(afterDeleteRec.reconciled, false);
  assert.ok(afterDeleteRec.drifts.some((d) => d.id === 'slice-c' && d.code === 'EVIDENCE_INVALID'));
  assert.equal(mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true }).code, 'MERGED_EVIDENCE_INVALID');
});

test('R (B3 & octopus hardening): fast-forward + subsequent merge, unset base_sha fast-forward, and octopus merge with external parent all fail closed preserving worktrees', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeRecoveryFixture(t, {
    graphId: 'r037-b3-hardening',
    withInputDepsOnC: false,
  });
  const g0 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  g0.nodes = g0.nodes.slice(0, 2);
  fs.writeFileSync(graphPath, JSON.stringify(g0, null, 2));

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

  const snap = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const nodeA = snap.nodes[0];
  const nodeB = snap.nodes[1];
  const shaA = git(repoDir, 'rev-parse', nodeA.branch);
  const mainInit = git(repoDir, 'rev-parse', 'main');

  // Case B3(a): fast-forward main to A, then branch+merge side-off-a via --no-ff (P1=A, P2=side).
  // A is already on first-parent line -> isMergedViaNonFirstParent MUST be false!
  git(repoDir, 'checkout', 'main');
  git(repoDir, 'merge', '--ff-only', nodeA.branch);
  git(repoDir, 'checkout', '-qb', 'side-off-a', 'main');
  fs.writeFileSync(path.join(repoDir, 'side.txt'), 'side branch\n');
  git(repoDir, 'add', 'side.txt');
  git(repoDir, 'commit', '-q', '-m', 'chore: side branch');
  git(repoDir, 'checkout', 'main');
  git(repoDir, 'merge', '--no-ff', '--no-edit', 'side-off-a');
  const mainAfterSide = git(repoDir, 'rev-parse', 'main');

  assert.equal(isMergedViaNonFirstParent(repoDir, shaA, mainAfterSide), false);
  const recSide = reconcileGraph(snap, { repoDir });
  assert.equal(recSide.reconciled, false);
  assert.ok(recSide.drifts.some((d) => d.id === 'slice-a' && d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === false));

  const blockedSide = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(blockedSide.ok, false);
  assert.equal(blockedSide.code, 'MERGE_RECOVERY_UNCERTAIN');
  assert.equal(fs.existsSync(nodeA.worktree), true);

  // Case B3(b): omit optional node.base_sha and fast-forward main to A -> MUST NOT no-op merge or delete worktree!
  git(repoDir, 'reset', '--hard', mainInit);
  git(repoDir, 'merge', '--ff-only', nodeA.branch);
  const noBaseGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  delete noBaseGraph.nodes[0].base_sha;
  fs.writeFileSync(graphPath, JSON.stringify(noBaseGraph, null, 2));

  const recNoBase = reconcileGraph(noBaseGraph, { repoDir });
  assert.equal(recNoBase.reconciled, false);
  assert.ok(recNoBase.drifts.some((d) => d.id === 'slice-a' && d.code === 'MERGE_STATE_DRIFT' && d.certain_merge_parent === false));

  const blockedNoBase = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(blockedNoBase.ok, false);
  assert.equal(blockedNoBase.code, 'MERGE_RECOVERY_UNCERTAIN');
  assert.equal(blockedNoBase.worktree_preserved, true);
  assert.equal(fs.existsSync(nodeA.worktree), true, 'Worktree must be preserved when base_sha is omitted on ff');
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes[0].state, 'ACCEPTED');

  // Case B3 (octopus hardening): octopus merge combining slice-a + unverified ext-branch MUST NOT waive trunk drift for slice-b
  fs.writeFileSync(graphPath, JSON.stringify(snap, null, 2));
  git(repoDir, 'reset', '--hard', mainInit);
  git(repoDir, 'checkout', '-qb', 'ext-branch', mainInit);
  fs.writeFileSync(path.join(repoDir, 'external.txt'), 'external\n');
  git(repoDir, 'add', 'external.txt');
  git(repoDir, 'commit', '-q', '-m', 'chore: external branch');
  git(repoDir, 'checkout', 'main');
  git(repoDir, 'merge', '--no-ff', '--no-edit', nodeA.branch, 'ext-branch');

  const blockedOctopus = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(blockedOctopus.ok, false);
  assert.equal(blockedOctopus.code, 'SHIP_STACK_BLOCKED');
  assert.equal(blockedOctopus.ship_stack.blocked_at, 'slice-b');
  assert.equal(fs.existsSync(nodeB.worktree), true);
});

test('P0-1 regression: trunk-drift hex SHAs with e05/e13 stay MERGE_RECOVERY_UNCERTAIN while real structural/policy codes escalate to SHIP_STACK_BLOCKED', () => {
  const uncertainRecovery = {
    ok: false,
    exitCode: 1,
    status: 'BLOCKED',
    code: 'MERGE_RECOVERY_UNCERTAIN',
    blocked_task: 'slice-a',
    worktree_preserved: true,
    error: 'Task "slice-a" commit 3e05a1bc is an ancestor of "main" without a merge-commit parent; refusing ambiguous recovery and preserving worktree.',
  };

  // Build >=50 synthetic trunk-drift strings matching tools/lib/integration.mjs:741
  const hexPad = (n, len) => n.toString(16).padStart(len, '0').slice(0, len);
  const driftMessages = [];
  for (let i = 0; i < 25; i += 1) {
    const pos = i % 6;
    const prefix = hexPad(0xa100 + i * 17, pos);
    const suffix = hexPad(0x9b20 + i * 31, 5 - pos);
    const sha8 = `${prefix}e05${suffix}`;
    const overlap = i % 4 === 0 ? ` (overlapping files: src/e05_mod${i}.mjs, src/schema_v${i}.mjs)` : '';
    driftMessages.push(
      `Trunk drift detected: "main" is ${(i % 5) + 1} commit(s) ahead of ${sha8}${overlap}; rebase or merge "main" and re-verify.`,
    );
  }
  for (let i = 0; i < 25; i += 1) {
    const pos = i % 6;
    const prefix = hexPad(0xc200 + i * 19, pos);
    const suffix = hexPad(0x7d40 + i * 29, 5 - pos);
    const sha8 = `${prefix}e13${suffix}`;
    const overlap = i % 4 === 0 ? ` (overlapping files: src/e13_mod${i}.mjs, src/e09_util.mjs)` : '';
    driftMessages.push(
      `Trunk drift detected: "main" is ${(i % 5) + 1} commit(s) ahead of ${sha8}${overlap}; rebase or merge "main" and re-verify.`,
    );
  }
  // Defensive cases: lowercase e09, bare lowercase e05/e13, and embedded uppercase hex SHAs without word boundaries
  for (const extraSha of [
    'e09a1b2c',
    '1234e09f',
    'E051234A',
    '1234E05F',
    '00000E05',
    'E13F0099',
    'CAFE1300',
    '99999E13',
    'E09AB12C',
    'e05',
    'e13',
    'e09',
  ]) {
    driftMessages.push(
      `Trunk drift detected: "main" is 2 commit(s) ahead of ${extraSha}; rebase or merge "main" and re-verify.`,
    );
  }

  assert.ok(driftMessages.length >= 50, `Expected >=50 synthetic trunk-drift cases, got ${driftMessages.length}`);

  for (const msg of driftMessages) {
    assert.equal(
      isStructuralOrDepShipBlocker(msg),
      false,
      `Trunk-drift message must not be treated as structural blocker: ${msg}`,
    );
    const resolved = resolveShipStackFailure({
      shipRes: {
        ok: false,
        exitCode: 1,
        blocked_at: 'slice-b',
        results: [{ id: 'slice-b', ready: false, exitCode: 1, blockers: [msg] }],
      },
      uncertainRecovery,
    });
    assert.equal(resolved.code, 'MERGE_RECOVERY_UNCERTAIN', `Expected MERGE_RECOVERY_UNCERTAIN for: ${msg}`);
    assert.equal(resolved, uncertainRecovery);
  }

  // Without uncertainRecovery, trunk-drift still surfaces SHIP_STACK_BLOCKED
  const plainDriftBlocked = resolveShipStackFailure({
    shipRes: {
      ok: false,
      exitCode: 1,
      blocked_at: 'slice-b',
      results: [{ id: 'slice-b', ready: false, exitCode: 1, blockers: [driftMessages[0]] }],
    },
    uncertainRecovery: null,
  });
  assert.equal(plainDriftBlocked.code, 'SHIP_STACK_BLOCKED');

  // Real structural, dependency, and policy error codes MUST escalate to SHIP_STACK_BLOCKED
  const realEscalationBlockers = [
    'Self-approval forbidden (E05_SELF_APPROVAL): actor "dev" cannot approve contract requiring independent verification.',
    'E05_TEST_WEAKENING: assertion weakened in verifier',
    'Missing required independent evidence receipt (E05 / E07): contract requires verification.independent_required = true.',
    'Authority boundary violation (E13): requested endpoint "merged" exceeds allowed endpoint "merge-ready".',
    'E13_MERGE_NOT_AUTHORIZED: Both the graph contract and the requested authority must allow merge',
    'E09_BRANCH_CONFLICT: Branch "sp/slice-a" has competing non-MERGED tasks [slice-a, slice-b].',
    'E09_WORKTREE_CONFLICT: Worktree "/tmp/wt" has competing non-MERGED tasks [slice-a, slice-b].',
    'Ownership lock conflict (E09): branch/worktree for "slice-a" conflicts with active task(s) [slice-b].',
    'SCHEMA_BAD_STATE: Task "slice-a" has unknown state "BOGUS".',
    'SCHEMA_MISSING_BRANCH: Task "slice-a" in state ACCEPTED requires a non-empty branch.',
    'OWNER_REQUIRED: Task "slice-a" in state ACCEPTED requires a non-empty owner.',
    'Task "slice-c" depends on unaccepted task(s): slice-a',
    'Task "slice-c" is invalidated by [slice-a].',
  ];

  for (const blocker of realEscalationBlockers) {
    assert.equal(
      isStructuralOrDepShipBlocker(blocker),
      true,
      `Real structural/policy blocker must match: ${blocker}`,
    );
    const resolved = resolveShipStackFailure({
      shipRes: {
        ok: false,
        exitCode: 1,
        blocked_at: 'slice-b',
        results: [
          { id: 'slice-b', ready: false, exitCode: 1, blockers: [driftMessages[0], blocker] },
        ],
      },
      uncertainRecovery,
    });
    assert.equal(resolved.code, 'SHIP_STACK_BLOCKED', `Expected SHIP_STACK_BLOCKED for: ${blocker}`);
    assert.equal(resolved.ok, false);
  }
});
