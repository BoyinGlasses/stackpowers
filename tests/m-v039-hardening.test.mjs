import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { StackpowersPlugin } from '../.opencode/plugins/stackpowers.js';
import { checkEvidenceReuseEligibility } from '../tools/lib/budget.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { runGardenAudit } from '../tools/lib/garden.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { buildContractFixture, makeTempDir, makeTempGitRepo, runSp, writeJson } from './e2e/_helpers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function flipWinDriveCase(p) {
  if (process.platform !== 'win32' || !/^[A-Za-z]:/.test(p)) return p;
  const first = p[0];
  const toggled = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return `${toggled}${p.slice(1)}`;
}

function seedSimpleProject(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const value = 42;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify.mjs'),
    "import assert from 'node:assert/strict';\nimport { value } from './src/app.mjs';\nassert.equal(value, 42);\n",
    'utf8',
  );
}

test('HIGH-1: Stop hook at DAG wave boundary enforces freshness and independent E05 self-approval', async (t) => {
  const baseContract = buildContractFixture({
    id: 'dag-stop-fresh',
    revision: 1,
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
  });
  const repo = makeTempGitRepo((dir) => {
    seedSimpleProject(dir);
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), baseContract);
  }, { t });

  git(repo, ['checkout', '-b', 'slice/a']);
  fs.writeFileSync(path.join(repo, 'src', 'slice-a.mjs'), 'export const a = 1;\n', 'utf8');
  git(repo, ['add', 'src/slice-a.mjs']);
  git(repo, ['commit', '-m', 'feat(a): add slice a']);
  const sliceASha = git(repo, ['rev-parse', 'HEAD']);
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'slice-a', 'receipt.json');
  const verified = runVerifier({
    repoDir: repo,
    contract: baseContract,
    driverPath: 'verify.mjs',
    outPath: receiptPath,
    actor: 'reviewer-ind',
  });
  assert.equal(verified.verdict, 'PASS', verified.error);
  git(repo, ['checkout', 'main']);

  const graphPath = path.join(repo, '.stackpowers', 'task-graph.json');
  const writeGraph = (nodeOverrides = {}) => {
    writeJson(graphPath, {
      graph_id: 'dag-stop-test',
      contract_ref: '.stackpowers/contract.json',
      integration_branch: 'main',
      nodes: [
        {
          id: 'A',
          title: 'Slice A',
          state: 'ACCEPTED',
          owner: 'worker-a',
          owner_history: ['worker-prev'],
          branch: 'slice/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/slice-a/receipt.json',
          invalidated_by: [],
          ...nodeOverrides,
        },
        {
          id: 'B',
          title: 'Slice B',
          state: 'PENDING',
          owner: null,
          branch: 'slice/b',
          worktree: null,
          depends_on: ['A'],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    });
  };
  writeGraph();

  // Positive control: fresh receipt from independent actor allows wave-boundary Stop
  const okStop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(okStop.decision, 'allow', JSON.stringify(okStop));

  // Negative 1: bumped contract.revision must block Stop at wave boundary
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), { ...baseContract, revision: 2 });
  const bumpedRevStop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(bumpedRevStop.decision, 'continue', JSON.stringify(bumpedRevStop));

  // Negative 2: changed contract.id must block Stop
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), { ...baseContract, id: 'other-contract' });
  const changedIdStop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(changedIdStop.decision, 'continue', JSON.stringify(changedIdStop));
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), baseContract);

  // Negative 3: self-approval by node.owner (even when contract owner is orchestrator) must block Stop
  const selfReceipt = { ...verified.receipt, actor: 'worker-a' };
  writeJson(receiptPath, selfReceipt);
  const selfOwnerStop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(selfOwnerStop.decision, 'continue', JSON.stringify(selfOwnerStop));

  // Negative 4: self-approval by actor in node.owner_history must block Stop
  writeJson(receiptPath, { ...verified.receipt, actor: 'worker-prev' });
  const historyOwnerStop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(historyOwnerStop.decision, 'continue', JSON.stringify(historyOwnerStop));

  // Restore independent receipt, then tamper with declared verifier file on disk -> must block Stop
  writeJson(receiptPath, { ...verified.receipt, actor: 'reviewer-ind' });
  assert.equal((await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} })).decision, 'allow');
  fs.rmSync(path.join(repo, 'verify.mjs'));
  // Commit deletion on main so repo is clean while declared verifier is missing
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'chore: remove verifier']);
  assert.equal(sliceASha.length, 40);
  const missingVerifierStop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(missingVerifierStop.decision, 'continue', JSON.stringify(missingVerifierStop));
});

test('HIGH-2 & MEDIUM-1: evaluateGate and DAG wave merge block node owner self-approval and resolve branch-added verifier from wtDir', async (t) => {
  const contract = buildContractFixture({
    id: 'dag-merge-e05-wt',
    endpoint: 'merged',
    scope: { rule: 'slice and verifier', allowed_paths: ['src/**', 'verify/**'], forbidden_writes: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
    verification: { strategy: 'cli', driver: 'node verify/slice.mjs', independent_required: true },
  });
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = true;\n', 'utf8');
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }, { t });

  const wtParent = makeTempDir('sp-v039-wt-', { t });
  const wtDir = path.join(wtParent, 'wt-a');
  t.after(() => {
    try {
      git(repo, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      // ignore cleanup race
    }
  });
  git(repo, ['worktree', 'add', wtDir, '-b', 'slice/wt-a', 'main']);

  // Add branch-only verifier inside worker worktree (does NOT exist on main!)
  fs.mkdirSync(path.join(wtDir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'src', 'slice.mjs'), 'export const slice = 7;\n', 'utf8');
  fs.writeFileSync(
    path.join(wtDir, 'verify', 'slice.mjs'),
    "import assert from 'node:assert/strict';\nimport { slice } from '../src/slice.mjs';\nassert.equal(slice, 7);\n",
    'utf8',
  );
  git(wtDir, ['add', 'src/slice.mjs', 'verify/slice.mjs']);
  git(wtDir, ['commit', '-m', 'feat(slice): add slice and branch verifier']);

  const receiptPath = path.join(wtDir, '.stackpowers', 'runs', 'wt-a', 'receipt.json');
  const verified = runVerifier({
    repoDir: wtDir,
    contract,
    driverPath: 'verify/slice.mjs',
    outPath: receiptPath,
    actor: 'worker-a',
  });
  assert.equal(verified.verdict, 'PASS', verified.error);

  writeJson(path.join(repo, '.stackpowers', 'task-graph.json'), {
    graph_id: 'dag-merge-test',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'A',
        title: 'Slice A',
        state: 'MERGE_READY',
        owner: 'worker-a',
        owner_history: ['worker-old'],
        branch: 'slice/wt-a',
        worktree: wtDir,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/wt-a/receipt.json',
        invalidated_by: [],
      },
    ],
  });

  // HIGH-2: evaluateGate rejects node.owner and node.owner_history self-approval
  const selfGate = evaluateGate({
    contract,
    receipt: verified.receipt,
    repoDir: wtDir,
    baseDir: wtDir,
    owner: 'worker-a',
  });
  assert.equal(selfGate.verdict, 'FAIL');
  assert.ok(selfGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL'));

  const histGate = evaluateGate({
    contract,
    receipt: { ...verified.receipt, actor: 'worker-old' },
    repoDir: wtDir,
    baseDir: wtDir,
    owner: 'worker-b',
    ownerHistory: ['worker-old'],
  });
  assert.equal(histGate.verdict, 'FAIL');
  assert.ok(histGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL'));

  // HIGH-2: PreToolUse git merge MUST deny when worker-a self-approved its own node receipt
  const selfMerge = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff slice/wt-a' } } },
    host: 'agy',
  });
  assert.equal(selfMerge.decision, 'deny', JSON.stringify(selfMerge));
  assert.match(selfMerge.reason || '', /E05_SELF_APPROVAL/);

  // MEDIUM-1: With independent actor, git merge MUST allow even though verify/slice.mjs only exists in wtDir (not main)
  assert.equal(fs.existsSync(path.join(repo, 'verify', 'slice.mjs')), false);
  writeJson(receiptPath, { ...verified.receipt, actor: 'reviewer-ind' });
  const indMerge = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff slice/wt-a' } } },
    host: 'agy',
  });
  assert.deepEqual(indMerge, { decision: 'allow' });

  // Negative control: mutating verify/slice.mjs inside wtDir invalidates merge with E07_STALE_EVIDENCE
  fs.appendFileSync(path.join(wtDir, 'verify', 'slice.mjs'), '// tampered\n');
  const tamperedMerge = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff slice/wt-a' } } },
    host: 'agy',
  });
  assert.equal(tamperedMerge.decision, 'deny', JSON.stringify(tamperedMerge));
  assert.match(tamperedMerge.reason || '', /E07_STALE_EVIDENCE/);
});

test('HIGH-3: OpenCode V1/V2 apply_patch, patch, and shell tools allow clean repos and enforce read-only/empty guards', async (t) => {
  const cleanDir = makeTempDir('sp-v039-oc-clean-', { t });
  const plugin = await StackpowersPlugin({ directory: cleanDir });
  const before = plugin['tool.execute.before'];

  const codexPatch = '*** Begin Patch\n*** Update File: src/app.mjs\n@@\n-old\n+new\n*** End Patch\n';
  const unifiedPatch = '--- a/src/app.mjs\n+++ b/src/app.mjs\n@@ -1 +1 @@\n-old\n+new\n';

  // Clean repo (no active contract): valid apply_patch, patch, and shell must NOT throw
  await assert.doesNotReject(() => before({ tool: 'apply_patch' }, { args: { patchText: codexPatch } }));
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: unifiedPatch } }));
  await assert.doesNotReject(() => before({ tool: 'shell' }, { args: { command: 'git status' } }));

  // Malformed/empty patch or empty shell command must still fail closed
  await assert.rejects(() => before({ tool: 'apply_patch' }, { args: { patchText: '' } }), /E15\/E31/);
  await assert.rejects(() => before({ tool: 'patch' }, { args: {} }), /E15\/E31/);
  await assert.rejects(() => before({ tool: 'shell' }, { args: {} }), /E15\/E31/);

  // Active read-only contract: apply_patch, patch, and mutating shell must block with E15
  writeJson(
    path.join(cleanDir, '.stackpowers', 'contract.json'),
    buildContractFixture({
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'rev' },
    }),
  );
  await assert.rejects(() => before({ tool: 'apply_patch' }, { args: { patchText: codexPatch } }), /E15/);
  await assert.rejects(() => before({ tool: 'patch' }, { args: { patch: unifiedPatch } }), /E15/);
  await assert.rejects(() => before({ tool: 'shell' }, { args: { command: 'git merge main' } }), /E15/);

  // Patch body containing deleted "-- foo" or shell-like text must never be misparsed as shell
  const writeDir = makeTempDir('sp-v039-oc-write-', { t });
  writeJson(
    path.join(writeDir, '.stackpowers', 'contract.json'),
    buildContractFixture({
      endpoint: 'implement-and-verify',
      authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
      scope: { rule: 'authorized files only', allowed_paths: ['src/csv.mjs', 'verify/run-verify.mjs', 'README.md'], forbidden_writes: false },
    }),
  );
  const patchWithShellText = '*** Begin Patch\n*** Update File: README.md\n@@\n-git merge main\n--- old divider\n+docs\n*** End Patch\n';
  const res = await evaluateGateHook({
    cwd: writeDir,
    eventName: 'PreToolUse',
    host: 'opencode',
    input: { tool: 'apply_patch', args: { patchText: patchWithShellText } },
  });
  assert.deepEqual(res, {});
});

test('HIGH-4: scope-diff enforces contract.scope.denied_paths and explicit empty allowed_paths', () => {
  const diffSecret = [
    'diff --git a/src/secret.mjs b/src/secret.mjs',
    '--- a/src/secret.mjs',
    '+++ b/src/secret.mjs',
    '@@ -1 +1 @@',
    '-export const s = 1;',
    '+export const s = 2;',
  ].join('\n');
  const diffApp = [
    'diff --git a/src/app.mjs b/src/app.mjs',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -1 +1 @@',
    '-export const a = 1;',
    '+export const a = 2;',
  ].join('\n');
  const diffRenameFromDenied = [
    'diff --git a/secrets/key.txt b/src/moved.txt',
    'similarity index 100%',
    'rename from secrets/key.txt',
    'rename to src/moved.txt',
  ].join('\n');

  // 1. denied_paths alongside allowed_paths
  const withAllowed = buildContractFixture({
    scope: { rule: 'src except secret', allowed_paths: ['src/**'], denied_paths: ['src/secret.mjs'] },
  });
  const deniedHit = reviewScope({ contract: withAllowed, diffText: diffSecret });
  assert.equal(deniedHit.verdict, 'FAIL');
  assert.ok(deniedHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && /denied_paths/.test(e.detail)));
  assert.equal(reviewScope({ contract: withAllowed, diffText: diffApp }).verdict, 'PASS');

  // 2. denied_paths WITHOUT allowed_paths
  const deniedOnly = buildContractFixture({
    scope: { rule: 'no secrets', denied_paths: ['src/secret.mjs', 'secrets/**'] },
  });
  const deniedOnlyHit = reviewScope({ contract: deniedOnly, diffText: diffSecret });
  assert.equal(deniedOnlyHit.verdict, 'FAIL');
  assert.ok(deniedOnlyHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && /denied_paths/.test(e.detail)));
  assert.equal(reviewScope({ contract: deniedOnly, diffText: diffApp }).verdict, 'PASS');
  const renameHit = reviewScope({ contract: deniedOnly, diffText: diffRenameFromDenied });
  assert.equal(renameHit.verdict, 'FAIL');
  assert.ok(renameHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'secrets/key.txt'));

  // 3. Explicit empty allowed_paths: [] denies all non-exempt edits
  const emptyAllowed = buildContractFixture({
    scope: { rule: 'no files', allowed_paths: [] },
  });
  const emptyHit = reviewScope({ contract: emptyAllowed, diffText: diffApp });
  assert.equal(emptyHit.verdict, 'FAIL');
  assert.ok(emptyHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/app.mjs'));
});

test('MEDIUM-2: detached non-Git --base-dir forwards verifierBaseDir across check-freshness, gate, budget, and integration', (t) => {
  const dir = makeTempDir('sp-v039-detached-', { t });
  const otherCwd = makeTempDir('sp-v039-othercwd-', { t });
  seedSimpleProject(dir);
  const contract = buildContractFixture({
    endpoint: 'accepted',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  const contractPath = path.join(dir, '.stackpowers', 'contract.json');
  const receiptPath = path.join(dir, '.stackpowers', 'runs', 'r1', 'receipt.json');
  writeJson(contractPath, contract);
  const verified = runVerifier({ repoDir: dir, contract, driverPath: 'verify.mjs', outPath: receiptPath });
  assert.equal(verified.verdict, 'PASS', verified.error);

  // Run all checks from a completely unrelated cwd using --base-dir (no --repo)
  const freshOk = runSp(
    ['evidence', 'check-freshness', '--receipt', receiptPath, '--contract', contractPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(freshOk.status, 0, freshOk.stdout + freshOk.stderr);
  assert.equal(freshOk.json?.fresh, true);

  const gateOk = runSp(
    ['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(gateOk.status, 0, gateOk.stdout + gateOk.stderr);
  assert.equal(gateOk.json?.verdict, 'PASS');

  const reuseOk = checkEvidenceReuseEligibility({ receipt: verified.receipt, contract, baseDir: dir });
  assert.equal(reuseOk.reusable, true, JSON.stringify(reuseOk));

  const intOk = checkIntegration({
    contract,
    receipt: verified.receipt,
    baseDir: dir,
    endpoint: 'accepted',
    authority: 'accepted',
    requireCi: false,
  });
  assert.equal(intOk.receipt_fresh, true, JSON.stringify(intOk));

  // Tamper verify.mjs -> every path detects verifier.revision mismatch
  fs.appendFileSync(path.join(dir, 'verify.mjs'), '// modified\n');
  const freshStale = runSp(
    ['evidence', 'check-freshness', '--receipt', receiptPath, '--contract', contractPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(freshStale.status, 1);
  assert.ok(freshStale.json?.mismatches?.some((m) => m.field === 'verifier.revision'));

  const gateStale = runSp(
    ['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(gateStale.status, 1);
  assert.equal(checkEvidenceReuseEligibility({ receipt: verified.receipt, contract, baseDir: dir }).reusable, false);
  const intStale = checkIntegration({
    contract,
    receipt: verified.receipt,
    baseDir: dir,
    endpoint: 'accepted',
    authority: 'accepted',
    requireCi: false,
  });
  assert.equal(intStale.receipt_fresh, false);
});

test('MEDIUM-3: verifier-runner handles mixed Windows drive-letter casing for featureMap and receipt.artifacts', (t) => {
  const dir = makeTempDir('sp-v039-wincase-', { t });
  seedSimpleProject(dir);
  const featureMap = {
    schema_version: '1.0',
    features: [{ id: 'app-val', driver: { command: 'verify.mjs', runtime: 'node', args: [] } }],
  };
  const fmPath = path.join(dir, 'feature-map.json');
  writeJson(fmPath, featureMap);
  const contract = buildContractFixture({
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });

  const altRepo = flipWinDriveCase(dir);
  const outPath = path.join(dir, '.stackpowers', 'runs', 'case', 'receipt.json');
  const res = runVerifier({
    repoDir: altRepo,
    driverPath: path.join(dir, 'verify.mjs'),
    featureMap,
    featureMapPath: fmPath,
    contract,
    outPath,
  });
  assert.equal(res.verdict, 'PASS', res.error);
  assert.ok(Array.isArray(res.receipt?.artifacts) && res.receipt.artifacts.length > 0);
  assert.equal(path.isAbsolute(res.receipt.artifacts[0]), false, `Expected relative artifact path, got: ${res.receipt.artifacts[0]}`);
  assert.equal(res.receipt.artifacts[0], '.stackpowers/runs/case/verify.log');
});

test('MEDIUM-4: check-freshness without --contract passes for receipts carrying contract_intent_digest', (t) => {
  const repo = makeTempGitRepo(seedSimpleProject, { t });
  const initRes = runSp(
    ['contract', 'init', '--id', 'custom-explicit-id', '--prompt', 'Implement value check in app.mjs', '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const contractPath = initRes.json.contract_file;
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  assert.match(contract.intent_digest || '', /^sha256:[a-f0-9]{64}$/);
  writeJson(contractPath, { ...contract, verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false } });
  const updatedContract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'exp', 'receipt.json');
  const verified = runVerifier({ repoDir: repo, contract: updatedContract, driverPath: 'verify.mjs', outPath: receiptPath });
  assert.equal(verified.verdict, 'PASS', verified.error);
  assert.equal(verified.receipt.contract_intent_digest, updatedContract.intent_digest);

  // Without --contract: must pass freshness instead of failing expected:null vs actual:sha256:...
  const noContractRes = runSp(['evidence', 'check-freshness', '--receipt', receiptPath, '--repo', repo, '--json'], { cwd: repo });
  assert.equal(noContractRes.status, 0, noContractRes.stdout + noContractRes.stderr);
  assert.equal(noContractRes.json?.fresh, true);

  // Negative control: WITH a mismatched contract, contract_intent_digest still fails
  const wrongContractPath = path.join(repo, '.stackpowers', 'other-contract.json');
  writeJson(wrongContractPath, { ...updatedContract, intent: 'Different intent entirely', intent_digest: undefined });
  const mismatchRes = runSp(
    ['evidence', 'check-freshness', '--receipt', receiptPath, '--contract', wrongContractPath, '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(mismatchRes.status, 1);
  assert.ok(mismatchRes.json?.mismatches?.some((m) => m.field === 'contract_intent_digest'));
});

test('MEDIUM-5: fault-probe supports command-form contract.verification.driver and subdirectory repoDir', (t) => {
  const outerRepo = makeTempGitRepo((root) => {
    const sub = path.join(root, 'packages', 'calc');
    fs.mkdirSync(path.join(sub, 'src'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'src', 'add.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(sub, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './src/add.mjs';\nassert.equal(add(2, 3), 5);\n",
      'utf8',
    );
  }, { t });

  const subDir = path.join(outerRepo, 'packages', 'calc');
  fs.writeFileSync(path.join(subDir, 'src', 'add.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  git(outerRepo, ['add', 'packages/calc/src/add.mjs']);
  git(outerRepo, ['commit', '-m', 'fix(calc): add instead of subtract']);

  const contract = buildContractFixture({
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });

  const baseRed = runFaultProbe({ repoDir: subDir, contract, mode: 'base-red', base: 'HEAD~1' });
  assert.equal(baseRed.verdict, 'PASS', JSON.stringify(baseRed));
  assert.equal(baseRed.red_on_base, true);
  assert.equal(baseRed.crash_rejected, false);

  const hunkRevert = runFaultProbe({ repoDir: subDir, contract, mode: 'hunk-revert', base: 'HEAD~1' });
  assert.equal(hunkRevert.verdict, 'PASS', JSON.stringify(hunkRevert));
  assert.equal(hunkRevert.fault_caught, true);
});

test('LOW-1, LOW-2, LOW-7, LOW-9: ketchup goal/authority, garden --since validation, schema fields, and ablate-prose=0', (t) => {
  // LOW-1: ketchup reads checkpoint.goal_intent.goal and uses isMergeAuthorized
  const dir = makeTempDir('sp-v039-ketchup-', { t });
  writeJson(path.join(dir, '.stackpowers', 'checkpoint.json'), {
    goal_intent: { goal: 'Ship clean CSV parser' },
    open_blockers: { blockers: [] },
  });
  const cpBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(cpBrief.ok, true);
  assert.match(cpBrief.brief, /Ship clean CSV parser/);

  // String authority "merged" with endpoint "merged" IS merge-authorized (no false merge sign-off door)
  fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'verify.mjs'), 'process.exit(0);\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
  const strMergeContract = buildContractFixture({
    id: 'str-merge',
    endpoint: 'merged',
    authority: 'merged',
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  writeJson(path.join(dir, '.stackpowers', 'contract.json'), strMergeContract);
  const rcpt = createReceipt({
    contractId: 'str-merge',
    contractRevision: 1,
    contractIntentDigest: strMergeContract.intent_digest,
    artifactKind: 'working-tree',
    artifactIdentity: 'working-tree',
    repoDir: dir,
    verifierId: 'verify.mjs',
    verifierPath: path.join(dir, 'verify.mjs'),
    scenario: 'ok',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'rev',
  });
  writeJson(path.join(dir, '.stackpowers', 'receipt.json'), rcpt);
  const strMergeBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(strMergeBrief.verdict, 'PASS');
  assert.equal(strMergeBrief.one_way_doors.length, 0, JSON.stringify(strMergeBrief.one_way_doors));

  // Object authority with allow_merge:true but endpoint:'merge-ready' is NOT merge-authorized -> must flag sign-off once receipt matches
  const capMergeContract = buildContractFixture({
    id: 'cap-merge',
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  writeJson(path.join(dir, '.stackpowers', 'contract.json'), capMergeContract);
  // Stale receipt for str-merge must report STALE and NEVER claim merge sign-off
  const staleCapBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(staleCapBrief.verdict, 'STALE');
  assert.equal(staleCapBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);

  const capRcpt = createReceipt({
    contractId: 'cap-merge',
    contractRevision: 1,
    contractIntentDigest: capMergeContract.intent_digest,
    artifactKind: 'working-tree',
    artifactIdentity: 'working-tree',
    repoDir: dir,
    verifierId: 'verify.mjs',
    verifierPath: path.join(dir, 'verify.mjs'),
    scenario: 'ok',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'rev',
  });
  writeJson(path.join(dir, '.stackpowers', 'receipt.json'), capRcpt);
  const cappedBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(cappedBrief.verdict, 'PASS');
  assert.ok(cappedBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), JSON.stringify(cappedBrief.one_way_doors));

  // LOW-2: garden rejects dash-prefixed --since refs
  const gardenBad = runGardenAudit({ repoDir: dir, diffOnly: true, sinceRef: '--output=/tmp/pwn' });
  assert.equal(gardenBad.ok, false);
  assert.equal(gardenBad.exitCode, 2);
  assert.match(gardenBad.error || '', /must not start with "-"/);

  // LOW-7: schemas declare 0.3.5-0.3.7 runtime fields
  const contractSchema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'contract.schema.json'), 'utf8'));
  const scopeProps = contractSchema.properties.scope.oneOf[1].properties;
  assert.ok(scopeProps.denied_paths && scopeProps.forbidden_abstractions && contractSchema.properties.task_id);
  const graphSchema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'task-graph.schema.json'), 'utf8'));
  const nodeProps = graphSchema.properties.nodes.items.properties;
  for (const field of [
    'denied_paths',
    'forbidden_writes',
    'read_only',
    'max_retries',
    'product_attempts',
    'owner_history',
    'ready_sha',
    'ready_into',
    'merged_sha',
    'merged_into',
    'worker_claim',
    'reviewer_claim',
  ]) {
    assert.ok(nodeProps[field], `task-graph.schema.json missing node property: ${field}`);
  }

  // LOW-9: ablate-prose scans all 7 knowledge dirs (real repo is now clean after WP-500-02,
  // and oversized temp fixtures are flagged honestly)
  const ablate = runSp(['eval', 'ablate-prose', '--json'], { cwd: REPO_ROOT });
  assert.equal(ablate.status, 0);
  assert.deepEqual(ablate.json?.scanned_directories, [
    'rules',
    'skills',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'integrations',
  ]);
  assert.equal(ablate.json?.ablation_candidates_count, 0);
  const bloatedDir = makeTempDir('sp-low9-prose-', { t });
  fs.mkdirSync(path.join(bloatedDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(bloatedDir, 'rules', 'packed.md'), `${'word '.repeat(70)}\n`, 'utf8');
  const ablateBad = runSp(['eval', 'ablate-prose', '--root', bloatedDir, '--json'], { cwd: REPO_ROOT });
  assert.equal(ablateBad.status, 0);
  assert.ok(ablateBad.json?.ablation_candidates_count > 0);
  assert.ok(
    ablateBad.json?.ablation_candidates.every(
      (c) =>
        c.lines > 75 ||
        c.estimated_tokens > 1200 ||
        c.bytes > 4800 ||
        c.max_line_length > 300 ||
        (c.t0_overlaps || []).length >= 3,
    ),
  );
});
