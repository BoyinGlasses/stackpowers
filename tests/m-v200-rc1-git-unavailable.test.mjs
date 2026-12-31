import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  findGitMarker,
  probeRepoCleanliness,
  resolveGitHead,
} from '../tools/lib/evidence/git-digest.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { collectDiffViolations, resolveGateDiff } from '../tools/lib/gate/diff-checks.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { runDoctor } from '../tools/lib/mcp/repo-context.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const SP_BIN = path.join(ROOT, 'bin', 'sp.mjs');

function buildEnvWithoutGit(emptyDir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path') continue;
    env[k] = v;
  }
  env.PATH = emptyDir;
  env.SP_DISABLE_PROBE_CACHE = '1';
  return env;
}

async function withStrippedGitPath(emptyDir, fn) {
  const saved = [];
  for (const k of Object.keys(process.env)) {
    if (k.toLowerCase() === 'path') {
      saved.push([k, process.env[k]]);
      delete process.env[k];
    }
  }
  const prevCacheFlag = process.env.SP_DISABLE_PROBE_CACHE;
  process.env.PATH = emptyDir;
  process.env.SP_DISABLE_PROBE_CACHE = '1';
  try {
    return await fn();
  } finally {
    delete process.env.PATH;
    for (const [k, v] of saved) process.env[k] = v;
    if (prevCacheFlag === undefined) delete process.env.SP_DISABLE_PROBE_CACHE;
    else process.env.SP_DISABLE_PROBE_CACHE = prevCacheFlag;
  }
}

function runSp(args, { cwd = ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20000,
  });
  let json = null;
  try {
    json = JSON.parse(String(res.stdout || '').trim());
  } catch {
  }
  return { ...res, json };
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function writeOkDriver(dir) {
  const verifyDir = path.join(dir, 'verify');
  fs.mkdirSync(verifyDir, { recursive: true });
  const driverPath = path.join(verifyDir, 'ok.mjs');
  fs.writeFileSync(
    driverPath,
    'console.log(JSON.stringify({ verdict: "PASS", properties: ["f1"] }));\n',
    'utf8',
  );
  return driverPath;
}

function initContractInRepo(repoDir) {
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const init = runSp(
    [
      'contract',
      'init',
      '--prompt',
      'Implement src/app.mjs helper',
      '--repo',
      repoDir,
      '--endpoint',
      'implement-and-verify',
      '--allow-paths',
      'src/**',
      '--denied-paths',
      'secret/**',
      '--driver',
      'verify/ok.mjs',
      '--out',
      contractPath,
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(init.status, 0, `contract init failed: ${init.stdout} ${init.stderr}`);
  assert.equal(init.json?.saved, true, `contract init did not save: ${init.stdout}`);
  return {
    contractPath,
    contract: JSON.parse(fs.readFileSync(contractPath, 'utf8')),
  };
}

function createTempGitRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-git-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'rc1@example.com']);
  git(repo, ['config', 'user.name', 'RC1 Tester']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'packages', 'app', 'index.mjs'), 'export const sub = true;\n', 'utf8');
  writeOkDriver(repo);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore: initial commit']);
  return repo;
}

function createEmptyBinDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-nogit-bin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = spawnSync('git', ['--version'], {
    env: buildEnvWithoutGit(dir),
    encoding: 'utf8',
    shell: false,
  });
  assert.ok(probe.error && probe.error.code === 'ENOENT', 'stripped PATH must make git unavailable (ENOENT)');
  return dir;
}

test('F3-P0: git-digest distinguishes .git dir, worktree file, subdir, and non-git dir when git is missing', async (t) => {
  const emptyBin = createEmptyBinDir(t);
  const repo = createTempGitRepo(t);
  const worktreeParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-wt-parent-'));
  t.after(() => fs.rmSync(worktreeParent, { recursive: true, force: true }));
  const worktree = path.join(worktreeParent, 'wt');
  git(repo, ['worktree', 'add', '-b', 'wt-branch', worktree]);

  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-nongit-'));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));

  const repoSubdir = path.join(repo, 'packages', 'app');
  const wtSubdir = path.join(worktree, 'packages', 'app');

  // With git available, baseline works.
  assert.match(resolveGitHead(repo) || '', /^[0-9a-f]{40,64}$/i);
  assert.equal(probeRepoCleanliness(repo).gitUnavailable, false);
  assert.equal(probeRepoCleanliness(worktree).isGitRepo, true);
  assert.equal(probeRepoCleanliness(worktree).gitUnavailable, false);

  await withStrippedGitPath(emptyBin, () => {
    assert.equal(findGitMarker(repo)?.kind, 'directory');
    assert.equal(findGitMarker(repoSubdir)?.kind, 'directory');
    assert.equal(findGitMarker(worktree)?.kind, 'worktree');
    assert.equal(findGitMarker(wtSubdir)?.kind, 'worktree');
    assert.equal(findGitMarker(nonGitDir), null);

    // Must NOT read .git/HEAD from disk when git binary is missing.
    assert.equal(resolveGitHead(repo), null);
    assert.equal(resolveGitHead(worktree), null);

    for (const target of [repo, repoSubdir, worktree, wtSubdir]) {
      const state = probeRepoCleanliness(target);
      assert.equal(state.isGitRepo, true, `expected isGitRepo=true for ${target}`);
      assert.equal(state.gitUnavailable, true, `expected gitUnavailable=true for ${target}`);
      assert.equal(state.code, 'E10_GIT_UNAVAILABLE');
      assert.equal(state.dirty, null);
      assert.match(String(state.error || ''), /E10_GIT_UNAVAILABLE/);
    }

    const nonGitState = probeRepoCleanliness(nonGitDir);
    assert.equal(nonGitState.isGitRepo, false);
    assert.equal(nonGitState.gitUnavailable, false);
    assert.equal(nonGitState.dirty, false);
  });
});

test('F3-P0: CLI scope review, verify run, gate evaluate, and doctor fail closed (exit 2 BLOCKED E10_GIT_UNAVAILABLE) with denied secret leak', (t) => {
  const emptyBin = createEmptyBinDir(t);
  const noGitEnv = buildEnvWithoutGit(emptyBin);
  const repo = createTempGitRepo(t);
  const { contractPath } = initContractInRepo(repo);

  // Produce a legitimate clean PASS receipt while git IS available.
  const preVerify = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(preVerify.status, 0, `baseline verify failed: ${preVerify.stdout} ${preVerify.stderr}`);
  assert.equal(preVerify.json?.verdict, 'PASS');
  assert.equal(preVerify.json?.receipt?.artifact?.kind, 'git-commit');

  // Now create an untracked/modified file violating denied_paths: ["secret/**"].
  fs.mkdirSync(path.join(repo, 'secret'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'secret', 'leak.txt'), 'TOP_SECRET=1\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');

  // 1. sp scope review -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE (NEVER exit 0 PASS).
  const scopeRes = runSp(
    ['scope', 'review', '--contract', contractPath, '--repo', repo, '--json'],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(scopeRes.status, 2, `scope review must exit 2: ${scopeRes.stdout} ${scopeRes.stderr}`);
  assert.equal(scopeRes.json?.ok, false);
  assert.equal(scopeRes.json?.verdict, 'BLOCKED');
  assert.equal(scopeRes.json?.exitCode, 2);
  assert.equal(scopeRes.json?.code, 'E10_GIT_UNAVAILABLE');

  // 2. sp verify run -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE; receipt must NOT be clean git-commit PASS.
  const verifyOut = path.join(repo, '.stackpowers', 'receipt-nogit.json');
  const verifyRes = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--out',
      verifyOut,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(verifyRes.status, 2, `verify run must exit 2: ${verifyRes.stdout} ${verifyRes.stderr}`);
  assert.equal(verifyRes.json?.ok, false);
  assert.equal(verifyRes.json?.verdict, 'BLOCKED');
  assert.equal(verifyRes.json?.exitCode, 2);
  assert.equal(verifyRes.json?.code, 'E10_GIT_UNAVAILABLE');
  const writtenReceipt = JSON.parse(fs.readFileSync(verifyOut, 'utf8'));
  assert.equal(writtenReceipt.verdict, 'BLOCKED');
  assert.equal(writtenReceipt.artifact.kind, 'working-tree');
  assert.match(writtenReceipt.observed, /E10_GIT_UNAVAILABLE/);

  // 3. sp gate evaluate on pre-existing PASS receipt -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE (NEVER PASS).
  const gatePassReceiptRes = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      '.stackpowers/receipt.json',
      '--repo',
      repo,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(gatePassReceiptRes.status, 2, `gate evaluate must exit 2: ${gatePassReceiptRes.stdout} ${gatePassReceiptRes.stderr}`);
  assert.equal(gatePassReceiptRes.json?.verdict, 'BLOCKED');
  assert.equal(gatePassReceiptRes.json?.exitCode, 2);
  assert.equal(gatePassReceiptRes.json?.code, 'E10_GIT_UNAVAILABLE');
  assert.ok(gatePassReceiptRes.json?.violations?.some((v) => v.code === 'E10_GIT_UNAVAILABLE'));

  // 4. sp gate evaluate on the BLOCKED receipt -> still exit 2, BLOCKED, E10_GIT_UNAVAILABLE.
  const gateBlockedReceiptRes = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      verifyOut,
      '--repo',
      repo,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(gateBlockedReceiptRes.status, 2);
  assert.equal(gateBlockedReceiptRes.json?.verdict, 'BLOCKED');
  assert.equal(gateBlockedReceiptRes.json?.code, 'E10_GIT_UNAVAILABLE');

  // 5. sp doctor -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE.
  const doctorRes = runSp(['doctor', '--repo', repo, '--json'], { cwd: ROOT, env: noGitEnv });
  assert.equal(doctorRes.status, 2, `doctor must exit 2: ${doctorRes.stdout} ${doctorRes.stderr}`);
  assert.equal(doctorRes.json?.ok, false);
  assert.equal(doctorRes.json?.verdict, 'BLOCKED');
  assert.equal(doctorRes.json?.code, 'E10_GIT_UNAVAILABLE');
});

test('F3-P0: git worktree (.git file) and nested subdirectory fail closed when git is missing', (t) => {
  const emptyBin = createEmptyBinDir(t);
  const noGitEnv = buildEnvWithoutGit(emptyBin);
  const repo = createTempGitRepo(t);
  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-wt-cli-'));
  t.after(() => fs.rmSync(wtParent, { recursive: true, force: true }));
  const worktree = path.join(wtParent, 'wt');
  git(repo, ['worktree', 'add', '-b', 'wt-check', worktree]);

  assert.equal(fs.lstatSync(path.join(worktree, '.git')).isFile(), true);
  const { contractPath } = initContractInRepo(worktree);

  const preVerify = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      worktree,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(preVerify.status, 0);

  fs.mkdirSync(path.join(worktree, 'secret'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'secret', 'leak.txt'), 'secret-in-worktree\n', 'utf8');

  const subdir = path.join(worktree, 'packages', 'app');

  for (const target of [worktree, subdir]) {
    const scopeRes = runSp(
      ['scope', 'review', '--contract', contractPath, '--repo', target, '--json'],
      { cwd: ROOT, env: noGitEnv },
    );
    assert.equal(scopeRes.status, 2, `worktree scope review failed closed for ${target}: ${scopeRes.stdout}`);
    assert.equal(scopeRes.json?.verdict, 'BLOCKED');
    assert.equal(scopeRes.json?.code, 'E10_GIT_UNAVAILABLE');

    const verifyRes = runSp(
      [
        'verify',
        'run',
        '--contract',
        contractPath,
        '--driver',
        path.join(worktree, 'verify', 'ok.mjs'),
        '--repo',
        target,
        '--json',
      ],
      { cwd: ROOT, env: noGitEnv },
    );
    assert.equal(verifyRes.status, 2, `worktree verify run failed closed for ${target}: ${verifyRes.stdout}`);
    assert.equal(verifyRes.json?.verdict, 'BLOCKED');
    assert.equal(verifyRes.json?.code, 'E10_GIT_UNAVAILABLE');

    const gateRes = runSp(
      [
        'gate',
        'evaluate',
        '--contract',
        contractPath,
        '--receipt',
        path.join(worktree, '.stackpowers', 'receipt.json'),
        '--repo',
        target,
        '--base-dir',
        worktree,
        '--json',
      ],
      { cwd: ROOT, env: noGitEnv },
    );
    assert.equal(gateRes.status, 2, `worktree gate evaluate failed closed for ${target}: ${gateRes.stdout}`);
    assert.equal(gateRes.json?.verdict, 'BLOCKED');
    assert.equal(gateRes.json?.code, 'E10_GIT_UNAVAILABLE');

    const docRes = runSp(['doctor', '--repo', target, '--json'], { cwd: ROOT, env: noGitEnv });
    assert.equal(docRes.status, 2, `worktree doctor failed closed for ${target}: ${docRes.stdout}`);
    assert.equal(docRes.json?.verdict, 'BLOCKED');
    assert.equal(docRes.json?.code, 'E10_GIT_UNAVAILABLE');
  }
});

test('F3-P0: direct library and MCP APIs propagate E10_GIT_UNAVAILABLE fail-closed', async (t) => {
  const emptyBin = createEmptyBinDir(t);
  const repo = createTempGitRepo(t);
  const { contractPath, contract } = initContractInRepo(repo);

  const preVerify = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(preVerify.status, 0);
  const receipt = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'receipt.json'), 'utf8'));

  await withStrippedGitPath(emptyBin, async () => {
    const scope = reviewScope({ contract, repoDir: repo });
    assert.equal(scope.ok, false);
    assert.equal(scope.verdict, 'BLOCKED');
    assert.equal(scope.exitCode, 2);
    assert.equal(scope.code, 'E10_GIT_UNAVAILABLE');

    const diffAuto = resolveGateDiff({ repoDir: repo, baseDir: repo, contract, receipt });
    assert.equal(diffAuto.ok, false);
    assert.equal(diffAuto.verdict, 'BLOCKED');
    assert.equal(diffAuto.exitCode, 2);
    assert.equal(diffAuto.code, 'E10_GIT_UNAVAILABLE');

    const diffExplicit = resolveGateDiff({ diffBase: 'HEAD~1', repoDir: repo, baseDir: repo, contract, receipt });
    assert.equal(diffExplicit.ok, false);
    assert.equal(diffExplicit.verdict, 'BLOCKED');
    assert.equal(diffExplicit.exitCode, 2);
    assert.equal(diffExplicit.code, 'E10_GIT_UNAVAILABLE');

    const collected = collectDiffViolations(diffAuto, {
      contract,
      receipt,
      gateChangeApprovedBy: null,
      contractOwners: new Set(),
      receiptActor: receipt.actor,
    });
    assert.ok(collected.some((v) => v.code === 'E10_GIT_UNAVAILABLE'));

    const fresh = checkFreshness({ receipt, contract, repoDir: repo });
    assert.equal(fresh.fresh, false);
    assert.equal(fresh.gitUnavailable, true);
    assert.equal(fresh.code, 'E10_GIT_UNAVAILABLE');

    const gate = evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo });
    assert.equal(gate.verdict, 'BLOCKED');
    assert.equal(gate.exitCode, 2);
    assert.equal(gate.code, 'E10_GIT_UNAVAILABLE');
    assert.ok(gate.violations.some((v) => v.code === 'E10_GIT_UNAVAILABLE'));

    const doctor = runDoctor({ repoDir: repo, pluginRoot: ROOT });
    assert.equal(doctor.ok, false);
    assert.equal(doctor.verdict, 'BLOCKED');
    assert.equal(doctor.exitCode, 2);
    assert.equal(doctor.code, 'E10_GIT_UNAVAILABLE');

    const mcpDoc = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sp_doctor', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    assert.equal(mcpDoc.result.isError, true);
    const mcpDocPayload = JSON.parse(mcpDoc.result.content[0].text);
    assert.equal(mcpDocPayload.verdict, 'BLOCKED');
    assert.equal(mcpDocPayload.code, 'E10_GIT_UNAVAILABLE');

    const mcpScope = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sp_scope_review', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    const mcpScopePayload = JSON.parse(mcpScope.result.content[0].text);
    assert.equal(mcpScopePayload.verdict, 'BLOCKED');
    assert.equal(mcpScopePayload.exitCode, 2);
    assert.equal(mcpScopePayload.code, 'E10_GIT_UNAVAILABLE');

    const mcpGate = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sp_gate_evaluate', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    const mcpGatePayload = JSON.parse(mcpGate.result.content[0].text);
    assert.equal(mcpGatePayload.verdict, 'BLOCKED');
    assert.equal(mcpGatePayload.exitCode, 2);
    assert.equal(mcpGatePayload.code, 'E10_GIT_UNAVAILABLE');

    const mcpVerify = await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sp_verify_run', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    const mcpVerifyPayload = JSON.parse(mcpVerify.result.content[0].text);
    assert.equal(mcpVerifyPayload.ok, false);
    assert.equal(mcpVerifyPayload.verdict, 'BLOCKED');
    assert.equal(mcpVerifyPayload.exitCode, 2);
    assert.equal(mcpVerifyPayload.code, 'E10_GIT_UNAVAILABLE');
  });
});

test('F3-P0: truly non-git directory without .git still succeeds when git is missing from PATH', (t) => {
  const emptyBin = createEmptyBinDir(t);
  const noGitEnv = buildEnvWithoutGit(emptyBin);
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-nongit-e2e-'));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(nonGitDir, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  writeOkDriver(nonGitDir);
  const { contractPath } = initContractInRepo(nonGitDir);

  const scopeRes = runSp(
    ['scope', 'review', '--contract', contractPath, '--repo', nonGitDir, '--json'],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(scopeRes.status, 0, `non-git scope review should PASS: ${scopeRes.stdout} ${scopeRes.stderr}`);
  assert.equal(scopeRes.json?.verdict, 'PASS');

  const verifyRes = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      nonGitDir,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(verifyRes.status, 0, `non-git verify run should PASS: ${verifyRes.stdout} ${verifyRes.stderr}`);
  assert.equal(verifyRes.json?.verdict, 'PASS');
  assert.equal(verifyRes.json?.receipt?.artifact?.kind, 'working-tree');

  const gateRes = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      '.stackpowers/receipt.json',
      '--repo',
      nonGitDir,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(gateRes.status, 0, `non-git gate evaluate should PASS: ${gateRes.stdout} ${gateRes.stderr}`);
  assert.equal(gateRes.json?.verdict, 'PASS');

  const doctorRes = runSp(['doctor', '--repo', nonGitDir, '--json'], { cwd: ROOT, env: noGitEnv });
  assert.equal(doctorRes.status, 0, `non-git doctor should remain ok=true: ${doctorRes.stdout} ${doctorRes.stderr}`);
  assert.equal(doctorRes.json?.ok, true);
  assert.equal(doctorRes.json?.repo?.has_git, false);
  assert.ok(doctorRes.json?.warnings?.some((w) => /git binary not available/i.test(w)));
});
