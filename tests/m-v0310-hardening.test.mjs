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

test('v0.3.10-4: symlink/junction/8.3 alias paths stay consistent across verifier-runner and checkFreshness', async (t) => {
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
});
