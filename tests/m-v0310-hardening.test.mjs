import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { StackpowersPlugin } from '../.opencode/plugins/stackpowers.js';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { execSwarmTask } from '../tools/lib/swarm-runner.mjs';
import { reconcileGraph } from '../tools/lib/task-graph.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { buildContractFixture, makeTempDir, makeTempGitRepo, writeJson } from './e2e/_helpers.mjs';

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

test('v0.3.10-1: unified diff parser blocks quoted b/ read-only bypass, ignores hunk --- lines, allows rename/binary patches, and supports OpenCode multiedit filePath', async (t) => {
  const root = makeTempDir('sp-v0310-patch-', { t });
  const prot = path.join(root, 'protected');
  const work = path.join(root, 'work');
  fs.mkdirSync(path.join(prot, '.stackpowers'), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  writeJson(
    path.join(prot, '.stackpowers', 'contract.json'),
    buildContractFixture({
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'rev' },
    }),
  );

  const plugin = await StackpowersPlugin({ directory: work });
  const before = plugin['tool.execute.before'];

  // 1A. Quoted git diff path with a/ and b/ prefix MUST resolve ../protected/secret.txt and block E15
  const quotedBypass = [
    '--- "a/../protected/secret.txt"',
    '+++ "b/../protected/secret.txt"',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  await assert.rejects(() => before({ tool: 'patch' }, { args: { patch: quotedBypass } }), /E15/);

  // 1B. Deleted "-- ../protected/secret.txt" inside a hunk MUST NOT be parsed as a file header
  const hunkDashDiff = [
    '--- a/notes.md',
    '+++ b/notes.md',
    '@@ -1,2 +1,2 @@',
    '--- ../protected/secret.txt',
    '+++ ../protected/also-not-a-header.txt',
    ' context',
  ].join('\n');
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: hunkDashDiff } }));

  // 1C. Pure-rename and binary git diffs MUST allow in clean dir and block under read-only contract
  const renamePatch = [
    'diff --git a/old.txt b/new.txt',
    'similarity index 100%',
    'rename from old.txt',
    'rename to new.txt',
  ].join('\n');
  const binaryPatch = [
    'diff --git a/img.png b/img.png',
    'index 1111111..2222222 100644',
    'Binary files a/img.png and b/img.png differ',
  ].join('\n');
  const emptyFilePatch = [
    'diff --git "a/dir with space/empty.txt" "b/dir with space/empty.txt"',
    'new file mode 100644',
  ].join('\n');
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: renamePatch } }));
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: binaryPatch } }));
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: emptyFilePatch } }));

  const protPlugin = await StackpowersPlugin({ directory: prot });
  const protBefore = protPlugin['tool.execute.before'];
  await assert.rejects(() => protBefore({ tool: 'patch' }, { args: { patch: renamePatch } }), /E15/);
  await assert.rejects(() => protBefore({ tool: 'patch' }, { args: { patch: binaryPatch } }), /E15/);
  await assert.rejects(() => protBefore({ tool: 'patch' }, { args: { patch: emptyFilePatch } }), /E15/);

  // 1D. OpenCode V2 multiedit with camelCase filePath + edits[{ oldString, newString }]
  const multiArgs = { filePath: 'src/app.js', edits: [{ oldString: 'a', newString: 'b' }] };
  await assert.doesNotReject(() => before({ tool: 'multiedit' }, { args: multiArgs }));
  await assert.rejects(() => protBefore({ tool: 'multiedit' }, { args: multiArgs }), /E15/);
});

test('v0.3.10-2A: Wave 2 Stop and reconcileGraph succeed when Wave 1 is MERGED and Wave 2 updated shared verify.mjs', async (t) => {
  const contract = buildContractFixture({
    id: 'dag-multi-wave',
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orch' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { a } from './src/a.mjs';\nassert.equal(a, 1);\n",
      'utf8',
    );
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }, { t });

  // Wave 1: slice/a verified with verify.mjs v1 and merged
  git(repo, ['checkout', '-b', 'slice/a']);
  fs.writeFileSync(path.join(repo, 'src', 'a2.mjs'), 'export const a2 = 2;\n', 'utf8');
  git(repo, ['add', 'src/a2.mjs']);
  git(repo, ['commit', '-m', 'feat(a): add a2']);
  const shaA = git(repo, ['rev-parse', 'HEAD']);
  const rA = runVerifier({
    repoDir: repo,
    contract,
    driverPath: 'verify.mjs',
    outPath: path.join(repo, '.stackpowers', 'runs', 'a', 'receipt.json'),
    actor: 'rev',
  });
  assert.equal(rA.verdict, 'PASS', rA.error);
  git(repo, ['checkout', 'main']);
  git(repo, ['merge', '--no-ff', 'slice/a', '-m', 'merge a']);

  // Wave 2: slice/b improves shared verify.mjs (v2) and merges
  git(repo, ['checkout', '-b', 'slice/b']);
  fs.writeFileSync(
    path.join(repo, 'verify.mjs'),
    "import assert from 'node:assert/strict';\nimport { a } from './src/a.mjs';\nimport { a2 } from './src/a2.mjs';\nassert.equal(a + a2, 3);\n",
    'utf8',
  );
  git(repo, ['add', 'verify.mjs']);
  git(repo, ['commit', '-m', 'test(b): extend shared verifier']);
  const shaB = git(repo, ['rev-parse', 'HEAD']);
  const rB = runVerifier({
    repoDir: repo,
    contract,
    driverPath: 'verify.mjs',
    outPath: path.join(repo, '.stackpowers', 'runs', 'b', 'receipt.json'),
    actor: 'rev',
  });
  assert.equal(rB.verdict, 'PASS', rB.error);
  git(repo, ['checkout', 'main']);
  git(repo, ['merge', '--no-ff', 'slice/b', '-m', 'merge b']);

  const graph = {
    graph_id: 'dag-multi-wave',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'A',
        title: 'Slice A',
        state: 'MERGED',
        owner: 'w1',
        branch: 'slice/a',
        worktree: null,
        merged_sha: shaA,
        merged_into: 'main',
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/a/receipt.json',
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'Slice B',
        state: 'MERGED',
        owner: 'w2',
        branch: 'slice/b',
        worktree: null,
        merged_sha: shaB,
        merged_into: 'main',
        depends_on: ['A'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/b/receipt.json',
        invalidated_by: [],
      },
      {
        id: 'C',
        title: 'Slice C',
        state: 'PENDING',
        owner: null,
        branch: 'slice/c',
        worktree: null,
        depends_on: ['B'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  writeJson(path.join(repo, '.stackpowers', 'task-graph.json'), graph);

  const stopRes = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopRes.decision, 'allow', JSON.stringify(stopRes));

  const rec = reconcileGraph(graph, { repoDir: repo });
  assert.equal(rec.reconciled, true, JSON.stringify(rec.drifts));
});

test('v0.3.10-2B & 2C: DAG merge and Stop allow branch-added verifier when wtDir=null and block spoofed main digest against branch-weakened verifier', async (t) => {
  // 2B: branch-added verifier with wtDir=null
  const contractB = buildContractFixture({
    id: 'dag-2b',
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orch' },
    verification: { strategy: 'cli', driver: 'node verify/slice.mjs', independent_required: false },
    scope: { rule: 'authorized files only', allowed_paths: ['src/**', 'verify/**'], forbidden_writes: false },
  });
  const repoB = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = 1;\n', 'utf8');
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contractB);
  }, { t });
  git(repoB, ['checkout', '-b', 'slice/a']);
  fs.mkdirSync(path.join(repoB, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(repoB, 'verify', 'slice.mjs'), 'process.exit(0);\n', 'utf8');
  git(repoB, ['add', 'verify/slice.mjs']);
  git(repoB, ['commit', '-m', 'feat: add branch verifier']);
  const vB = runVerifier({
    repoDir: repoB,
    contract: contractB,
    driverPath: 'verify/slice.mjs',
    outPath: path.join(repoB, '.stackpowers', 'runs', 'a', 'receipt.json'),
    actor: 'rev',
  });
  assert.equal(vB.verdict, 'PASS', vB.error);
  git(repoB, ['checkout', 'main']);
  assert.equal(fs.existsSync(path.join(repoB, 'verify', 'slice.mjs')), false);
  writeJson(path.join(repoB, '.stackpowers', 'task-graph.json'), {
    graph_id: 'g2b',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'A',
        title: 'A',
        state: 'MERGE_READY',
        owner: 'w1',
        branch: 'slice/a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/a/receipt.json',
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'B',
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
  const mergeOk = await evaluateGateHook({
    cwd: repoB,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff slice/a' } } },
  });
  assert.equal(mergeOk.decision, 'allow', JSON.stringify(mergeOk));
  const stopOk = await evaluateGateHook({ cwd: repoB, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopOk.decision, 'allow', JSON.stringify(stopOk));

  // 2C: spoofed receipt carrying main's D1 verifier digest while branch weakened verify.mjs to D2 (wtDir=null)
  const contractC = buildContractFixture({
    id: 'dag-2c',
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orch' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  const repoC = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { a } from './src/a.mjs';\nassert.equal(a, 1);\n",
      'utf8',
    );
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contractC);
  }, { t });
  git(repoC, ['checkout', '-b', 'slice/a']);
  fs.writeFileSync(path.join(repoC, 'verify.mjs'), "import assert from 'node:assert/strict';\nassert.equal(1, 1);\n", 'utf8');
  git(repoC, ['add', 'verify.mjs']);
  git(repoC, ['commit', '-m', 'chore: weaken verifier']);
  const shaC = git(repoC, ['rev-parse', 'HEAD']);
  git(repoC, ['checkout', 'main']);
  const mainRun = runVerifier({
    repoDir: repoC,
    contract: contractC,
    driverPath: 'verify.mjs',
    outPath: path.join(repoC, '.stackpowers', 'runs', 'a', 'receipt.json'),
    actor: 'rev',
  });
  const spoofedReceipt = {
    ...mainRun.receipt,
    artifact: { kind: 'git-commit', identity: shaC },
  };
  spoofedReceipt.execution_witness = computeExecutionWitness(spoofedReceipt);
  writeJson(path.join(repoC, '.stackpowers', 'runs', 'a', 'receipt.json'), spoofedReceipt);
  writeJson(path.join(repoC, '.stackpowers', 'task-graph.json'), {
    graph_id: 'g2c',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'A',
        title: 'A',
        state: 'MERGE_READY',
        owner: 'w1',
        branch: 'slice/a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/a/receipt.json',
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'B',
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
  const mergeSpoof = await evaluateGateHook({
    cwd: repoC,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff slice/a' } } },
  });
  assert.equal(mergeSpoof.decision, 'deny', JSON.stringify(mergeSpoof));
  assert.match(mergeSpoof.reason || '', /E07_STALE_EVIDENCE/);
  const stopSpoof = await evaluateGateHook({ cwd: repoC, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopSpoof.decision, 'continue', JSON.stringify(stopSpoof));
});

test('v0.3.10-3: fault-probe supports leading runtime flags (node --test) and quoted paths with spaces, while rejecting inline eval flags', (t) => {
  const repo = makeTempGitRepo((root) => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'my verify'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'add.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'verify.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src/add.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'my verify', 'run check.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\nassert.equal(add(2, 3), 5);\n",
      'utf8',
    );
  }, { t });

  fs.writeFileSync(path.join(repo, 'src', 'add.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  git(repo, ['add', 'src/add.mjs']);
  git(repo, ['commit', '-m', 'fix: add instead of subtract']);

  const flagProbe = runFaultProbe({
    repoDir: repo,
    contract: buildContractFixture({
      verification: { strategy: 'cli', driver: 'node --test verify.test.mjs', independent_required: false },
    }),
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(flagProbe.verdict, 'PASS', JSON.stringify(flagProbe));
  assert.equal(flagProbe.red_on_base, true);

  const quotedProbe = runFaultProbe({
    repoDir: repo,
    contract: buildContractFixture({
      verification: { strategy: 'cli', driver: 'node "my verify/run check.mjs"', independent_required: false },
    }),
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(quotedProbe.verdict, 'PASS', JSON.stringify(quotedProbe));
  assert.equal(quotedProbe.red_on_base, true);

  // Security negative control: inline eval flag must be rejected
  const evalProbe = runFaultProbe({
    repoDir: repo,
    contract: buildContractFixture({
      verification: { strategy: 'cli', driver: 'node -e "process.exit(0)" verify.test.mjs', independent_required: false },
    }),
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(evalProbe.verdict, 'BLOCKED');
  assert.equal(evalProbe.code, 'DRIVER_NOT_FOUND');
});

test('v0.3.10-4: symlink/junction/8.3 alias paths stay consistent across verifier-runner and checkFreshness, and reviewer rejects owner-history equivalence', async (t) => {
  const root = makeTempDir('sp-v0310-alias-', { t });
  const realDir = path.join(root, 'real-repo');
  const linkDir = path.join(root, 'link-repo');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'verify.mjs'), 'process.exit(0);\n', 'utf8');
  fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  const contract = buildContractFixture({
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  const fm = {
    schema_version: '1.0',
    features: [{ id: 'f1', driver: { command: 'verify.mjs', runtime: 'node', args: [] } }],
  };
  const fmPath = path.join(realDir, 'feature-map.json');
  writeJson(fmPath, fm);

  const v1 = runVerifier({
    repoDir: linkDir,
    driverPath: path.join(realDir, 'verify.mjs'),
    featureMap: fm,
    featureMapPath: fmPath,
    contract,
    outPath: path.join(realDir, '.stackpowers', 'runs', 'alias', 'receipt.json'),
  });
  assert.equal(v1.verdict, 'PASS', JSON.stringify(v1));
  assert.equal(v1.receipt.artifacts[0], '.stackpowers/runs/alias/verify.log');
  assert.equal(v1.receipt.verifier.path, 'verify.mjs');

  const v2 = runVerifier({
    repoDir: linkDir,
    driverPath: 'verify.mjs',
    contract,
    outPath: path.join(realDir, '.stackpowers', 'runs', 'alias2', 'receipt.json'),
  });
  assert.equal(v2.verdict, 'PASS', JSON.stringify(v2));
  assert.equal(v2.receipt.artifacts[0], '.stackpowers/runs/alias2/verify.log');

  const fresh = checkFreshness({
    receipt: v2.receipt,
    contract,
    repoDir: linkDir,
    verifierPath: path.join(realDir, 'verify.mjs'),
  });
  assert.equal(fresh.fresh, true, JSON.stringify(fresh.mismatches));

  // Out-of-repo runVerifier on an alias path (mirrors Windows RUNNER~1 vs runneradmin) must validate cleanly
  const outNoRepo = path.join(linkDir, 'out-norepo', 'receipt.json');
  const vNoRepo = runVerifier({
    driverPath: path.join(linkDir, 'verify.mjs'),
    contract,
    outPath: outNoRepo,
  });
  assert.equal(vNoRepo.verdict, 'PASS', JSON.stringify(vNoRepo));
  assert.equal(vNoRepo.receipt_valid, true);
  assert.equal(validateReceipt(vNoRepo.receipt, { baseDir: path.join(linkDir, 'out-norepo') }).valid, true);
  assert.equal(validateReceipt(vNoRepo.receipt, { baseDir: path.join(realDir, 'out-norepo') }).valid, true);
  assert.equal(validateReceipt({ ...vNoRepo.receipt, artifacts: ['../verify.mjs'] }, { baseDir: path.join(linkDir, 'out-norepo') }).valid, false);

  // Swarm reviewer path must reject stale receipt whose equivalence_justification was approved by node.owner_history
  const swRepo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'verify.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src.txt'), 'v1\n', 'utf8');
  }, { t });
  const swContract = buildContractFixture({
    id: 'sw-eq-hist',
    endpoint: 'accepted',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
  });
  const contractPath = path.join(swRepo, '.stackpowers', 'contract.json');
  writeJson(contractPath, swContract);
  const receiptPath = path.join(swRepo, '.stackpowers', 'runs', 't1', 'receipt.json');
  const firstRun = runVerifier({ repoDir: swRepo, contract: swContract, driverPath: 'verify.mjs', outPath: receiptPath, actor: 'verifier-runner' });
  assert.equal(firstRun.verdict, 'PASS');

  // Advance HEAD so receipt is stale, then add equivalence_justification approved by node.owner_history ('worker-old')
  fs.writeFileSync(path.join(swRepo, 'src.txt'), 'v2\n', 'utf8');
  git(swRepo, ['add', 'src.txt']);
  git(swRepo, ['commit', '-m', 'advance head']);
  writeJson(receiptPath, {
    ...firstRun.receipt,
    equivalence_justification: { reason: 'docs only', approved_by: 'worker-old' },
  });
  const graphPath = path.join(swRepo, '.stackpowers', 'task-graph.json');
  writeJson(graphPath, {
    graph_id: 'sw-eq-g',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 't1',
        title: 'Task 1',
        state: 'VERIFYING',
        owner: 'worker-cur',
        owner_history: ['worker-old'],
        branch: 'main',
        worktree: swRepo,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t1/receipt.json',
        invalidated_by: [],
      },
    ],
  });
  const revRes = await execSwarmTask({
    graphPath,
    taskId: 't1',
    role: 'reviewer',
    repoDir: swRepo,
    dryRun: true,
  });
  assert.equal(revRes.ok, false, JSON.stringify(revRes));
  assert.equal(revRes.code, 'E07_RECEIPT_INVALID', JSON.stringify(revRes));

  // Control: with an independent equivalence approver, freshness passes (no E07_RECEIPT_INVALID)
  writeJson(receiptPath, {
    ...firstRun.receipt,
    equivalence_justification: { reason: 'docs only', approved_by: 'ind-approver' },
  });
  const revIndRes = await execSwarmTask({
    graphPath,
    taskId: 't1',
    role: 'reviewer',
    repoDir: swRepo,
    dryRun: true,
  });
  assert.notEqual(revIndRes.code, 'E07_RECEIPT_INVALID', JSON.stringify(revIndRes));
});
