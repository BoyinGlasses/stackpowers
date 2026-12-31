import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { evaluateGateReceipts, loadReceiptSet } from '../tools/lib/gate/surfaces.mjs';
import { buildPrPacket, evaluateCiGate } from '../tools/lib/pr-packet.mjs';
import { runSurfaces } from '../tools/lib/verifier/surfaces.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function runSp(args, { cwd = REPO_ROOT, env = {} } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, json };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function makeStubBinDir(t, names = ['deno', 'python', 'python3', 'py', 'go', 'sh', 'pwsh']) {
  const dir = makeTempDir(t, 'sp-v113-stubs-');
  const scriptPath = path.join(dir, '_stub.mjs');
  fs.writeFileSync(
    scriptPath,
    'process.stdout.write(JSON.stringify({ verdict: "PASS", observed: "stub-ok", properties: ["p1", "p2"] }) + "\\n");\n',
    'utf8',
  );
  for (const name of names) {
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(dir, `${name}.cmd`),
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        'utf8',
      );
    } else {
      const bin = path.join(dir, name);
      fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
      fs.chmodSync(bin, 0o755);
    }
  }
  return dir;
}

function makeGitRepo(t, { files = {}, contract = null } = {}) {
  const repo = makeTempDir(t, 'sp-v113-repo-');
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (!files['src/app.mjs']) {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const head = git(repo, 'rev-parse', 'HEAD');
  const fullContract = {
    id: 'v113-fixture',
    revision: 1,
    base_sha: head,
    intent: 'Verify v1.1.3 driver parity, runtime equivalence, and ci-gate.',
    goal: 'Pass all v1.1.3 checks cleanly.',
    non_goals: ['unrelated refactors'],
    invariants: ['deterministic verification'],
    acceptance: ['driver runs cleanly'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    scope: { allowed_paths: ['src/**', 'verify/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'alice' },
    budget: { max_retries: 2 },
    ...(contract || {}),
  };
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, `${JSON.stringify(fullContract, null, 2)}\n`, 'utf8');
  return { repo, head, contract: fullContract, contractPath };
}

test('v1.1.3 CLI verify run parity: resolves omitted --driver from contract and command-form --driver strings', (t) => {
  const { repo, contractPath } = makeGitRepo(t, {
    files: {
      'verify/ok.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS" }) + "\\n");\n',
      'verify/ok.ps1': 'Write-Output \'{"verdict":"PASS"}\'\n',
      'verify/ok.sh': 'echo \'{"verdict":"PASS"}\'\n',
      'verify/run.py': 'print(\'{"verdict":"PASS"}\')\n',
      'verify/verify.go': 'package main\nfunc main() {}\n',
    },
  });
  const stubDir = makeStubBinDir(t);
  const stubEnv = {
    PATH: `${stubDir}${path.delimiter}${process.env.PATH || process.env.Path || ''}`,
    ...(process.platform === 'win32' ? { Path: `${stubDir}${path.delimiter}${process.env.Path || process.env.PATH || ''}` } : {}),
  };

  // 1. Omitted --driver resolves plain script driver from contract.verification.driver
  const outPlain = path.join(repo, '.stackpowers', 'plain.receipt.json');
  const plainRes = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', outPlain, '--json'],
    { cwd: repo },
  );
  assert.equal(plainRes.status, 0, plainRes.stdout + plainRes.stderr);
  assert.equal(plainRes.json.verdict, 'PASS');
  assert.equal(plainRes.json.receipt.command, 'node verify/ok.mjs');

  // 2. Command-form --driver strings resolve cleanly in CLI dry-run and respect explicit --runtime
  const cases = [
    { driver: 'pwsh verify/ok.ps1', expectedRuntime: 'pwsh', expectedDriver: 'verify/ok.ps1' },
    { driver: 'sh verify/ok.sh', expectedRuntime: 'sh', expectedDriver: 'verify/ok.sh' },
    { driver: 'python3 verify/run.py', expectedRuntime: 'python', expectedDriver: 'verify/run.py' },
    { driver: 'py verify/run.py', expectedRuntime: 'python', expectedDriver: 'verify/run.py' },
    { driver: 'go run verify/verify.go', expectedRuntime: 'go', expectedDriver: 'verify/verify.go' },
    { driver: 'deno test', expectedRuntime: 'deno', expectedDriver: 'deno', mustPass: true },
  ];

  for (const tc of cases) {
    const res = runSp(
      ['verify', 'run', '--driver', tc.driver, '--repo', repo, '--dry-run', '--json'],
      { cwd: repo, env: stubEnv },
    );
    assert.notEqual(res.json?.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `${tc.driver}: ${res.stdout}`);
    assert.notEqual(res.json?.code, 'E06_UNRESOLVED_DRIVER', `${tc.driver}: ${res.stdout}`);
    assert.equal(res.json?.runtime, tc.expectedRuntime, `${tc.driver}: ${res.stdout}`);
    assert.equal(res.json?.driver, tc.expectedDriver, `${tc.driver}: ${res.stdout}`);
    if (tc.mustPass) {
      assert.equal(res.status, 0, `${tc.driver}: ${res.stdout}${res.stderr}`);
      assert.equal(res.json?.verdict, 'PASS', `${tc.driver}: ${res.stdout}`);
    } else {
      assert.ok(
        res.json?.verdict === 'PASS' || res.json?.code === 'E10_RUNTIME_UNAVAILABLE',
        `${tc.driver} expected PASS or host E10_RUNTIME_UNAVAILABLE, got: ${res.stdout}`,
      );
    }
  }

  // 3. Explicit --runtime overrides resolved runtime when caller specifies it
  const overrideRes = runSp(
    ['verify', 'run', '--driver', 'python3 verify/run.py', '--runtime', 'node', '--repo', repo, '--dry-run', '--json'],
    { cwd: repo, env: stubEnv },
  );
  assert.equal(overrideRes.status, 0, overrideRes.stdout + overrideRes.stderr);
  assert.equal(overrideRes.json.runtime, 'node');

  // 4. Bare "deno" (without "test") is rejected as forbidden command-form verifier
  const bareDenoDirect = runVerifier({ driverPath: 'deno', repoDir: repo });
  assert.equal(bareDenoDirect.verdict, 'BLOCKED');
  assert.equal(bareDenoDirect.code, 'E15_SHELL_VERIFIER_FORBIDDEN');

  const bareDenoCli = runSp(['verify', 'run', '--driver', 'deno', '--repo', repo, '--json'], { cwd: repo });
  assert.equal(bareDenoCli.status, 2);
  assert.equal(bareDenoCli.json.code, 'E06_UNRESOLVED_DRIVER');
});

test('v1.1.3 runSurfaces resolves command-form surface drivers cleanly', (t) => {
  const { repo, contract } = makeGitRepo(t, {
    files: {
      'verify/a.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS", properties: ["p1"] }) + "\\n");\n',
      'verify/ok.ps1': 'Write-Output \'{"verdict":"PASS","properties":["p2"]}\'\n',
      'verify/run.py': 'print(\'{"verdict":"PASS","properties":["p2"]}\')\n',
    },
    contract: {
      verification: {
        strategy: 'surfaces',
        surfaces: [
          { id: 'node-surf', driver: 'node verify/a.mjs', properties: ['p1'] },
          { id: 'deno-surf', driver: 'deno test', properties: ['p2'] },
        ],
      },
    },
  });
  const stubDir = makeStubBinDir(t, ['deno']);
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  const stubbedPath = `${stubDir}${path.delimiter}${prevPath || prevPathWin || ''}`;
  process.env.PATH = stubbedPath;
  if (process.platform === 'win32') process.env.Path = stubbedPath;
  try {
    const res = runSurfaces({ contract, surface: 'all', repoDir: repo });
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.failed_surfaces, []);

    const loaded = loadReceiptSet(res.receipts_dir, repo);
    assert.equal(loaded.length, 2);
    const gate = evaluateGateReceipts({ contract, receipts: loaded, repoDir: repo, baseDir: repo });
    assert.equal(gate.verdict, 'PASS', JSON.stringify(gate));
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (process.platform === 'win32') {
      if (prevPathWin === undefined) delete process.env.Path;
      else process.env.Path = prevPathWin;
    }
  }

  // Dry-run pwsh / python3 command-form surfaces resolve without E15_SHELL_VERIFIER_FORBIDDEN
  const polyContract = {
    ...contract,
    verification: {
      strategy: 'surfaces',
      surfaces: [
        { id: 'ps-surf', driver: 'pwsh verify/ok.ps1', properties: ['p2'] },
        { id: 'py-surf', driver: 'python3 verify/run.py', properties: ['p2'] },
      ],
    },
  };
  const allStubs = makeStubBinDir(t);
  const prev2 = process.env.PATH;
  const prev2Win = process.env.Path;
  process.env.PATH = `${allStubs}${path.delimiter}${prev2 || prev2Win || ''}`;
  if (process.platform === 'win32') process.env.Path = process.env.PATH;
  try {
    const dryRes = runSurfaces({ contract: polyContract, surface: 'all', repoDir: repo, dryRun: true });
    for (const surf of dryRes.surfaces) {
      assert.notEqual(surf.code, 'E15_SHELL_VERIFIER_FORBIDDEN', JSON.stringify(surf));
      assert.notEqual(surf.code, 'E06_UNRESOLVED_DRIVER', JSON.stringify(surf));
      assert.ok(
        surf.verdict === 'PASS' || surf.code === 'E10_RUNTIME_UNAVAILABLE',
        `Expected PASS or host E10_RUNTIME_UNAVAILABLE for ${surf.surface_id}, got: ${JSON.stringify(surf)}`,
      );
    }
  } finally {
    if (prev2 === undefined) delete process.env.PATH;
    else process.env.PATH = prev2;
    if (process.platform === 'win32') {
      if (prev2Win === undefined) delete process.env.Path;
      else process.env.Path = prev2Win;
    }
  }

  // Invalid shell injection surface driver is blocked cleanly
  const badContract = {
    ...contract,
    verification: {
      strategy: 'surfaces',
      surfaces: [{ id: 'bad-surf', driver: 'sh -c "exit 0"', properties: ['p1'] }],
    },
  };
  const badRes = runSurfaces({ contract: badContract, surface: 'all', repoDir: repo });
  assert.equal(badRes.verdict, 'BLOCKED');
  assert.equal(badRes.surfaces[0].code, 'E06_UNRESOLVED_DRIVER');
});

test('v1.1.3 runtime equivalence in verifierMismatches: python3/py<->python, go run<->go, go test guard, bare deno', (t) => {
  const { repo, head, contract } = makeGitRepo(t, {
    files: {
      'verify/run.py': 'print("ok")\n',
      'verify/verify.go': 'package main\nfunc main() {}\n',
    },
  });
  const logPath = path.join(repo, '.stackpowers', 'verify.log');
  fs.writeFileSync(logPath, 'ok\n', 'utf8');

  const makeEquivReceipt = (verifierRelPath, command) =>
    createReceipt({
      contractId: contract.id,
      contractRevision: contract.revision,
      artifactKind: 'git-commit',
      artifactIdentity: head,
      repoDir: repo,
      verifierId: verifierRelPath ? path.basename(verifierRelPath) : 'verify-spec:poly',
      verifierPath: verifierRelPath ? path.join(repo, verifierRelPath) : null,
      scenario: 'equiv-check',
      properties: ['p1'],
      environment: 'test',
      command,
      exitStatus: 0,
      expected: 'exit 0',
      observed: 'ok',
      artifacts: [logPath],
      verdict: 'PASS',
      actor: 'verifier-runner',
    });

  // Equivalent script runtimes pass freshness
  for (const [declared, observedCmd, scriptRel] of [
    ['python3 verify/run.py', 'python verify/run.py', 'verify/run.py'],
    ['py verify/run.py --strict', 'python verify/run.py --strict', 'verify/run.py'],
    ['python verify/run.py', 'python3 verify/run.py', 'verify/run.py'],
    ['go run verify/verify.go', 'go verify/verify.go', 'verify/verify.go'],
    ['go run verify/verify.go -v', 'go verify/verify.go -v', 'verify/verify.go'],
  ]) {
    const c = { ...contract, verification: { strategy: 'driver', driver: declared } };
    const r = makeEquivReceipt(scriptRel, observedCmd);
    const fresh = checkFreshness({ receipt: r, contract: c, repoDir: repo });
    assert.equal(fresh.fresh, true, `${declared} vs ${observedCmd}: ${JSON.stringify(fresh)}`);
  }

  // Mismatched runtime still fails freshness
  const badRtContract = { ...contract, verification: { strategy: 'driver', driver: 'python3 verify/run.py' } };
  const badRtReceipt = makeEquivReceipt('verify/run.py', 'node verify/run.py');
  assert.equal(checkFreshness({ receipt: badRtReceipt, contract: badRtContract, repoDir: repo }).fresh, false);

  // Polyglot "go test ./..." is NOT misparsed as script file "test"
  const goTestContract = { ...contract, verification: { strategy: 'polyglot', driver: 'go test ./...' } };
  const goTestReceipt = makeEquivReceipt(null, 'go test ./...');
  const goTestFresh = checkFreshness({ receipt: goTestReceipt, contract: goTestContract, repoDir: repo });
  assert.equal(goTestFresh.fresh, true, `go test ./...: ${JSON.stringify(goTestFresh)}`);

  // Bare "deno" is recognized as bare polyglot command (does not fail looking for local file "./deno")
  const denoContract = { ...contract, verification: { strategy: 'polyglot', driver: 'deno' } };
  const denoReceipt = makeEquivReceipt(null, 'deno');
  const denoFresh = checkFreshness({ receipt: denoReceipt, contract: denoContract, repoDir: repo });
  assert.equal(denoFresh.fresh, true, `bare deno: ${JSON.stringify(denoFresh)}`);
});

test('v1.1.3 recursive loadReceiptSet resolves surfaces, direct, latest runs, .stackpowers, skips symlinks, handles empty dirs', (t) => {
  const root = makeTempDir(t, 'sp-v113-receipts-');
  const writeReceipt = (rel, id, mtimeOffsetSec = 0) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify({ surface_id: id, verdict: 'PASS' }), 'utf8');
    if (mtimeOffsetSec !== 0) {
      const ts = new Date(Date.now() + mtimeOffsetSec * 1000);
      fs.utimesSync(abs, ts, ts);
    }
    return abs;
  };

  // Empty directory returns [] and never throws
  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  assert.deepEqual(loadReceiptSet(emptyDir, root), []);

  // Step 1: <dir>/surfaces/*.receipt.json wins over <dir>/*.receipt.json
  const step1Dir = path.join(root, 'step1');
  writeReceipt('step1/surfaces/a.receipt.json', 'from-surfaces');
  writeReceipt('step1/other.receipt.json', 'from-root');
  const r1 = loadReceiptSet(step1Dir, root);
  assert.deepEqual(r1.map((e) => e.receipt.surface_id), ['from-surfaces']);

  // Step 2: <dir>/receipt.json and <dir>/*.receipt.json
  const step2Dir = path.join(root, 'step2');
  writeReceipt('step2/receipt.json', 'plain-receipt');
  const r2 = loadReceiptSet(step2Dir, root);
  assert.deepEqual(r2.map((e) => e.receipt.surface_id), ['plain-receipt']);

  // Step 3: <dir>/runs/<latest-run>/surfaces/*.receipt.json picks newest receipt mtime
  const step3Dir = path.join(root, 'step3');
  writeReceipt('step3/runs/run-old/surfaces/old.receipt.json', 'old-run', -60);
  writeReceipt('step3/runs/run-new/surfaces/new.receipt.json', 'new-run', +10);
  const r3 = loadReceiptSet(step3Dir, root);
  assert.deepEqual(r3.map((e) => e.receipt.surface_id), ['new-run']);

  // Also works when passing the runs/ directory directly (e.g. --receipts .stackpowers/runs)
  const r3DirectRuns = loadReceiptSet(path.join(step3Dir, 'runs'), root);
  assert.deepEqual(r3DirectRuns.map((e) => e.receipt.surface_id), ['new-run']);

  // Step 3 fallback: <dir>/runs/<latest-run>/*receipt*.json
  const step3PlainDir = path.join(root, 'step3-plain');
  writeReceipt('step3-plain/runs/verify-1/my-receipt.json', 'old-plain', -60);
  writeReceipt('step3-plain/runs/verify-2/ci.receipt.json', 'new-plain', +10);
  const r3Plain = loadReceiptSet(step3PlainDir, root);
  assert.deepEqual(r3Plain.map((e) => e.receipt.surface_id), ['new-plain']);

  // Step 4: <repo> recurses into <repo>/.stackpowers (steps 1-3)
  const step4Dir = path.join(root, 'step4-repo');
  writeReceipt('step4-repo/.stackpowers/runs/r-latest/surfaces/s1.receipt.json', 'nested-sp', +5);
  const r4 = loadReceiptSet(step4Dir, root);
  assert.deepEqual(r4.map((e) => e.receipt.surface_id), ['nested-sp']);

  // Symlinks inside directory are skipped safely
  const symDir = path.join(root, 'sym-dir');
  fs.mkdirSync(symDir, { recursive: true });
  const targetFile = writeReceipt('outside/target.receipt.json', 'sym-target');
  try {
    fs.symlinkSync(targetFile, path.join(symDir, 'linked.receipt.json'));
    const rSym = loadReceiptSet(symDir, root);
    assert.deepEqual(rSym, []);
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
});

test('v1.1.3 evaluateGateReceipts emits E06_UNCOVERED_SURFACE violations when declared surfaces have no receipt', (t) => {
  const { repo, contract } = makeGitRepo(t, {
    files: {
      'verify/a.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS", properties: ["p1"] }) + "\\n");\n',
      'verify/b.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS", properties: ["p2"] }) + "\\n");\n',
    },
    contract: {
      verification: {
        strategy: 'surfaces',
        surfaces: [
          { id: 'surf-a', driver: 'verify/a.mjs', properties: ['p1'] },
          { id: 'surf-b', driver: 'verify/b.mjs', properties: ['p2'] },
        ],
      },
    },
  });

  const gate = evaluateGateReceipts({ contract, receipts: [], repoDir: repo, baseDir: repo });
  assert.equal(gate.verdict, 'FAIL');
  assert.equal(gate.exitCode, 1);
  assert.deepEqual(gate.uncovered_surfaces, ['surf-a', 'surf-b']);
  assert.equal(gate.violations.length, 2);
  for (const id of ['surf-a', 'surf-b']) {
    const v = gate.violations.find((item) => item.surface_id === id && item.code === 'E06_UNCOVERED_SURFACE');
    assert.ok(v, `Missing E06_UNCOVERED_SURFACE violation for ${id}: ${JSON.stringify(gate.violations)}`);
    assert.equal(v.message, `Declared surface "${id}" has no receipt`);
    const surfResult = gate.surfaces.find((s) => s.surface_id === id);
    assert.equal(surfResult.verdict, 'UNCOVERED');
    assert.ok(surfResult.violations.some((sv) => sv.code === 'E06_UNCOVERED_SURFACE' && sv.surface_id === id));
  }
});

test('v1.1.3 buildPrPacket / evaluateCiGate return E07_MISSING_RECEIPT on empty receipts dir and ci-gate.yml runs verification', (t) => {
  const { repo, head, contractPath } = makeGitRepo(t, {
    files: {
      'verify/ok.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS" }) + "\\n");\n',
    },
  });
  const emptyRuns = path.join(repo, '.stackpowers', 'runs');
  fs.mkdirSync(emptyRuns, { recursive: true });

  // Single-driver contract with empty receipts directory -> E07_MISSING_RECEIPT (NOT E31_INVALID_OBJECT)
  const pkt = buildPrPacket({
    contractPath,
    receiptsPath: emptyRuns,
    repoDir: repo,
    prHead: head,
    diffBase: head,
  });
  assert.equal(pkt.verdict, 'FAIL');
  assert.equal(pkt.exitCode, 1);
  assert.equal(pkt.gate_verdict, 'FAIL');
  assert.ok(pkt.violations.some((v) => v.code === 'E07_MISSING_RECEIPT'), JSON.stringify(pkt.violations));
  assert.equal(pkt.violations.some((v) => v.code === 'E31_INVALID_OBJECT'), false, JSON.stringify(pkt.violations));

  // After running CLI verify run into .stackpowers/runs/ci.receipt.json, evaluateCiGate with --receipts .stackpowers/runs passes!
  const verifyRes = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', path.join(emptyRuns, 'ci.receipt.json'), '--json'],
    { cwd: repo },
  );
  assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);

  const ciGate = evaluateCiGate({
    prHead: head,
    contractPath,
    receiptsPath: emptyRuns,
    repoDir: repo,
    diffBase: head,
  });
  assert.equal(ciGate.verdict, 'PASS', JSON.stringify(ciGate));
  assert.equal(ciGate.exitCode, 0);

  // templates/ci-gate.yml runs verification before invoking ci-gate
  const template = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'ci-gate.yml'), 'utf8');
  assert.match(template, /verify\s+run/);
  assert.match(template, /ci-gate/);
  assert.match(template, /--receipts\s+\.stackpowers\/runs/);
  assert.ok(template.indexOf('verify run') < template.indexOf('ci-gate'), 'verify run must precede ci-gate in template');
});

test('v1.1.3 ESM hygiene: zero import cycles across tools/lib/**', () => {
  const libDir = path.join(REPO_ROOT, 'tools', 'lib');
  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (ent.isFile() && ent.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };
  const files = walk(libDir);
  const graph = new Map();
  const re = /(?:^|[\r\n])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const deps = [];
    let m;
    while ((m = re.exec(src)) !== null) {
      deps.push(path.resolve(path.dirname(file), m[1]));
    }
    graph.set(file, deps);
  }
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const s = state.get(next) || 0;
      if (s === 1) {
        const start = stack.indexOf(next);
        assert.fail(`ESM cycle: ${[...stack.slice(start), next].map((p) => path.relative(REPO_ROOT, p)).join(' -> ')}`);
      }
      if (s === 0) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of files) {
    if ((state.get(file) || 0) === 0) visit(file);
  }
});
