import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

// P0-5: a linked worktree that inherits the main checkout's contract must be
// gated against its own root and HEAD, never the main checkout's clean HEAD.

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const contract = {
  id: 'v0312-worktree-contract',
  revision: 1,
  intent: 'Gate linked worktrees against their own HEAD.',
  goal: 'Close the linked-worktree triple bypass.',
  non_goals: [],
  invariants: [],
  acceptance: ['Write, push, and Stop deny on unverified worktree HEAD'],
  verification: { strategy: 'cli', driver: 'node --test', independent_required: false },
  scope: { rule: 'src only', allowed_paths: ['src/**'], denied_paths: ['.env', 'secrets/**'] },
  endpoint: 'accepted',
  authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
  budget: { max_retries: 2 },
};

function writeReceipt(baseDir) {
  const logRel = '.stackpowers/runs/verify.log';
  fs.mkdirSync(path.join(baseDir, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(baseDir, logRel), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: git(baseDir, 'rev-parse', 'HEAD'),
    repoDir: baseDir,
    verifierId: 'v-worktree',
    verifierRevision: '1.0.0',
    scenario: 'v0312-worktree',
    properties: ['worktree-gate'],
    environment: 'node',
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  receipt.execution_witness = computeExecutionWitness(receipt);
  fs.writeFileSync(path.join(baseDir, '.stackpowers', 'receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
}

function setupLinkedWorktree(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v0312-wt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, 'main');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true });
  git(main, 'init', '-b', 'main');
  git(main, 'config', 'user.email', 'wt@stackpowers.local');
  git(main, 'config', 'user.name', 'Worktree Tester');
  fs.writeFileSync(path.join(main, '.gitignore'), '.stackpowers/\n', 'utf8');
  fs.writeFileSync(path.join(main, 'src', 'feature.mjs'), 'export const step = 1;\n', 'utf8');
  git(main, 'add', '-A');
  git(main, 'commit', '-m', 'chore: baseline');
  // The contract is untracked (ignored), so the worktree only sees it by inheritance.
  fs.mkdirSync(path.join(main, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(main, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  // Main checkout HEAD is verified and clean.
  writeReceipt(main);

  git(main, 'worktree', 'add', '-b', 'feat', wt);
  assert.equal(fs.existsSync(path.join(wt, '.stackpowers', 'contract.json')), false);
  fs.writeFileSync(path.join(wt, 'src', 'feature.mjs'), 'export const step = 2;\n', 'utf8');
  git(wt, 'add', 'src/feature.mjs');
  git(wt, 'commit', '-m', 'feat: unverified worktree change');
  return { main, wt };
}

const write = (cwd, file) =>
  evaluateGateHook({
    cwd,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_to_file', args: { TargetFile: path.join(cwd, file) } } },
    host: 'agy',
  });
const push = (cwd) =>
  evaluateGateHook({
    cwd,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin feat', Cwd: cwd } } },
    host: 'agy',
  });
const stop = (cwd) =>
  evaluateGateHook({ cwd, eventName: 'Stop', input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, host: 'agy' });

test('P0-5: linked worktree inheriting the main contract enforces denied_paths/allowed_paths relative to the worktree root', async (t) => {
  const { wt } = setupLinkedWorktree(t);
  const env = await write(wt, '.env');
  assert.equal(env.decision, 'deny', JSON.stringify(env));
  assert.match(env.reason, /E09 \(OUT_OF_SCOPE_PATH\).*"\.env".*denied_paths/);
  const secret = await write(wt, 'secrets/leak.js');
  assert.equal(secret.decision, 'deny', JSON.stringify(secret));
  const outside = await write(wt, 'docs/notes.md');
  assert.equal(outside.decision, 'deny', JSON.stringify(outside));
  assert.match(outside.reason, /"docs\/notes\.md".*allowed_paths/);
  // Positive control: in-scope write inside the worktree stays allowed.
  assert.deepEqual(await write(wt, 'src/feature.mjs'), { decision: 'allow' });
});

test('P0-5: PreToolUse git push and Stop in a linked worktree gate the worktree HEAD, not the main checkout', async (t) => {
  const { main, wt } = setupLinkedWorktree(t);
  // Main checkout itself is verified: push and Stop pass there (control).
  assert.deepEqual(await push(main), { decision: 'allow' });
  assert.deepEqual(await stop(main), { decision: 'allow' });

  const pushRes = await push(wt);
  assert.equal(pushRes.decision, 'deny', JSON.stringify(pushRes));
  assert.match(pushRes.reason, /E07/);
  const stopRes = await stop(wt);
  assert.equal(stopRes.decision, 'continue', JSON.stringify(stopRes));
  assert.match(stopRes.reason, /E07/);

  // git -C <worktree> from the main checkout also targets the worktree HEAD.
  const hopped = await evaluateGateHook({
    cwd: main,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: `git -C "${wt}" push origin feat`, Cwd: main } } },
    host: 'agy',
  });
  assert.equal(hopped.decision, 'deny', JSON.stringify(hopped));

  // Positive control: once the worktree HEAD is verified, push and Stop pass.
  writeReceipt(wt);
  assert.deepEqual(await push(wt), { decision: 'allow' });
  assert.deepEqual(await stop(wt), { decision: 'allow' });
});

test('P1: DAG wave merge in a linked worktree evaluates against the target worktree root', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v0312-wt-dag-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, 'main');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true });
  git(main, 'init', '-b', 'main');
  git(main, 'config', 'user.email', 'wt-dag@stackpowers.local');
  git(main, 'config', 'user.name', 'Worktree DAG Tester');
  fs.writeFileSync(path.join(main, '.gitignore'), '.stackpowers/\n', 'utf8');
  fs.writeFileSync(path.join(main, 'src', 'feature.mjs'), 'export const step = 1;\n', 'utf8');
  git(main, 'add', '-A');
  git(main, 'commit', '-m', 'chore: baseline');

  // Create a worker branch with an unverified change.
  git(main, 'checkout', '-b', 'worker-branch');
  fs.writeFileSync(path.join(main, 'src', 'feature.mjs'), 'export const step = 2;\n', 'utf8');
  git(main, 'commit', '-am', 'feat: worker change');
  git(main, 'checkout', 'main');

  // Main has merge-authorized contract, NO task-graph.json.
  const mergeContract = {
    ...contract,
    endpoint: 'merged',
    authority: { ...contract.authority, allow_merge: true },
  };
  fs.mkdirSync(path.join(main, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(main, '.stackpowers', 'contract.json'), JSON.stringify(mergeContract, null, 2), 'utf8');

  // Linked worktree has its own valid receipt for its HEAD AND its own DAG task-graph blocking worker-branch.
  git(main, 'worktree', 'add', '-b', 'integ', wt);
  writeReceipt(wt);
  fs.writeFileSync(
    path.join(wt, '.stackpowers', 'task-graph.json'),
    JSON.stringify({
      graph_id: 'wt-dag-1',
      nodes: [{ id: 'T1', branch: 'worker-branch', state: 'RUNNING' }],
    }),
    'utf8',
  );

  const mergeInWt = await evaluateGateHook({
    cwd: wt,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge worker-branch', Cwd: wt } } },
    host: 'agy',
  });
  assert.equal(mergeInWt.decision, 'deny', JSON.stringify(mergeInWt));
  assert.match(mergeInWt.reason, /DAG wave merge blocked/);

  // git -C <wt> merge from main also resolves the worktree root for DAG merge evaluation.
  const mergeHopped = await evaluateGateHook({
    cwd: main,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: `git -C "${wt}" merge worker-branch`, Cwd: main } } },
    host: 'agy',
  });
  assert.equal(mergeHopped.decision, 'deny', JSON.stringify(mergeHopped));
  assert.match(mergeHopped.reason, /DAG wave merge blocked/);
});
