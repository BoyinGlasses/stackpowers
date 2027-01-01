import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempRepo(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(
      abs,
      typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
      'utf8',
    );
  }
}

function gitCommitAll(dir, msg) {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test('v2.0.0 E2E: consecutive 2-task PASS lifecycle (init1 -> verify1 -> close -> init2 -> verify2 -> close --archive -> init3 dedupe)', (t) => {
  const repo = makeTempRepo(t, 'sp-v200-e2e-lifecycle-');
  writeFiles(repo, {
    '.gitignore': '.stackpowers/\n',
    'package.json': { name: 'math-lib', version: '1.0.0', type: 'module' },
    'src/math.mjs': 'export function add(a, b) { return a + b; }\n',
    'verify/check.mjs': [
      'import assert from "node:assert/strict";',
      'import * as math from "../src/math.mjs";',
      'assert.equal(math.add(2, 3), 5);',
      'if (typeof math.multiply === "function") {',
      '  assert.equal(math.multiply(3, 4), 12);',
      '}',
      'console.log(JSON.stringify({ verdict: "PASS", properties: ["math-correctness"] }));',
    ].join('\n') + '\n',
  });
  const base1 = gitCommitAll(repo, 'chore: initial math module');
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');

  // Task 1: init1 -> edit1 -> verify1 -> gate1 -> close1 (without --archive)
  const init1 = runSp([
    'contract', 'init',
    '--prompt', 'Add subtract helper in src/math.mjs',
    '--driver', 'verify/check.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(init1.status, 0, init1.stderr || init1.stdout);
  assert.equal(init1.json?.saved, true);
  assert.equal(init1.json?.contract?.base_sha, base1);
  const id1 = init1.json.contract.id;

  writeFiles(repo, {
    'src/math.mjs': [
      'export function add(a, b) { return a + b; }',
      'export function subtract(a, b) { return a - b; }',
    ].join('\n') + '\n',
  });
  const head1 = gitCommitAll(repo, 'feat: add subtract helper');

  const receipt1Path = path.join(repo, '.stackpowers', 'runs', 'task1', 'receipt.json');
  const verify1 = runSp([
    'verify', 'run',
    '--driver', 'verify/check.mjs',
    '--contract', contractPath,
    '--out', receipt1Path,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(verify1.status, 0, verify1.stderr || verify1.stdout);
  assert.equal(verify1.json?.verdict, 'PASS');

  const gate1 = runSp([
    'gate', 'evaluate',
    '--contract', contractPath,
    '--receipt', receipt1Path,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(gate1.status, 0, gate1.stderr || gate1.stdout);
  assert.equal(gate1.json?.verdict, 'PASS');

  const close1 = runSp([
    'contract', 'close',
    '--repo', repo,
    '--receipt', receipt1Path,
    '--reason', 'Task 1 verified and complete',
    '--json',
  ], { cwd: repo });
  assert.equal(close1.status, 0, close1.stderr || close1.stdout);
  assert.equal(close1.json?.contract?.active, false);
  assert.equal(close1.json?.close_receipt?.verdict, 'PASS');
  assert.ok(close1.json?.closed_at);

  // Task 2: init2 must archive Task 1 closed contract and bind fresh base_sha = head1
  const init2 = runSp([
    'contract', 'init',
    '--prompt', 'Add multiply helper in src/math.mjs',
    '--driver', 'verify/check.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(init2.status, 0, init2.stderr || init2.stdout);
  assert.equal(init2.json?.saved, true);
  assert.notEqual(init2.json?.contract?.id, id1);
  assert.equal(init2.json?.contract?.base_sha, head1);
  assert.ok(init2.json?.archived_contract, 'init2 must report archived_contract path');
  assert.equal(fs.existsSync(init2.json.archived_contract), true);

  const archived1 = JSON.parse(fs.readFileSync(init2.json.archived_contract, 'utf8'));
  assert.equal(archived1.id, id1);
  assert.equal(archived1.active, false);
  assert.equal(archived1.closed_at, close1.json.closed_at);
  assert.equal(archived1.close_receipt?.verdict, 'PASS');

  writeFiles(repo, {
    'src/math.mjs': [
      'export function add(a, b) { return a + b; }',
      'export function subtract(a, b) { return a - b; }',
      'export function multiply(a, b) { return a * b; }',
    ].join('\n') + '\n',
  });
  const head2 = gitCommitAll(repo, 'feat: add multiply helper');

  const receipt2Path = path.join(repo, '.stackpowers', 'runs', 'task2', 'receipt.json');
  const verify2 = runSp([
    'verify', 'run',
    '--driver', 'verify/check.mjs',
    '--contract', contractPath,
    '--out', receipt2Path,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(verify2.status, 0, verify2.stderr || verify2.stdout);
  assert.equal(verify2.json?.verdict, 'PASS');

  const gate2 = runSp([
    'gate', 'evaluate',
    '--contract', contractPath,
    '--receipt', receipt2Path,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(gate2.status, 0, gate2.stderr || gate2.stdout);
  assert.equal(gate2.json?.verdict, 'PASS');
  assert.equal(gate2.json?.contract_id, init2.json.contract.id);
  assert.equal(gate2.json?.artifact_identity, head2);

  // Close Task 2 WITH --archive, then init3 must NOT create a duplicate archive file
  const close2 = runSp([
    'contract', 'close',
    '--repo', repo,
    '--receipt', receipt2Path,
    '--reason', 'Task 2 verified',
    '--archive',
    '--json',
  ], { cwd: repo });
  assert.equal(close2.status, 0, close2.stderr || close2.stdout);
  assert.ok(close2.json?.archive_file);
  assert.equal(fs.existsSync(close2.json.archive_file), true);
  const archived2 = JSON.parse(fs.readFileSync(close2.json.archive_file, 'utf8'));
  assert.equal(archived2.id, init2.json.contract.id);
  assert.equal(archived2.active, false);
  assert.equal(archived2.close_receipt?.verdict, 'PASS');

  const init3 = runSp([
    'contract', 'init',
    '--prompt', 'Add divide helper in src/math.mjs',
    '--driver', 'verify/check.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(init3.status, 0, init3.stderr || init3.stdout);
  assert.equal(init3.json?.saved, true);
  assert.equal(init3.json?.archived_contract, close2.json.archive_file);

  const archiveFiles = fs.readdirSync(path.join(repo, '.stackpowers', 'contracts')).filter((f) => f.endsWith('.json'));
  assert.equal(archiveFiles.length, 2, `Expected exactly 2 archives (no duplicate), got: ${JSON.stringify(archiveFiles)}`);
});

test('v2.0.0 E2E: BLOCKED close transition unlocks Task 2 init and PASS verification', (t) => {
  const repo = makeTempRepo(t, 'sp-v200-e2e-blocked-');
  writeFiles(repo, {
    '.gitignore': '.stackpowers/\n',
    'package.json': { name: 'svc-app', version: '1.0.0', type: 'module' },
    'src/client.mjs': 'export function ping() { return "pong"; }\n',
    'verify/blocked.mjs': [
      'console.log(JSON.stringify({ verdict: "BLOCKED", observed: "E10_RUNTIME_UNAVAILABLE: upstream staging broker offline" }));',
      'process.exit(2);',
    ].join('\n') + '\n',
    'verify/pass.mjs': [
      'import assert from "node:assert/strict";',
      'import { ping } from "../src/client.mjs";',
      'assert.equal(ping(), "pong");',
      'console.log(JSON.stringify({ verdict: "PASS", properties: ["client-ping"] }));',
    ].join('\n') + '\n',
  });
  gitCommitAll(repo, 'chore: seed service');
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');

  const init1 = runSp([
    'contract', 'init',
    '--prompt', 'Add staging probe in src/client.mjs',
    '--driver', 'verify/blocked.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(init1.status, 0, init1.stderr || init1.stdout);

  const blockedReceipt = path.join(repo, '.stackpowers', 'runs', 'blocked', 'receipt.json');
  const verifyBlocked = runSp([
    'verify', 'run',
    '--driver', 'verify/blocked.mjs',
    '--contract', contractPath,
    '--out', blockedReceipt,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(verifyBlocked.status, 2, verifyBlocked.stderr || verifyBlocked.stdout);
  assert.equal(verifyBlocked.json?.verdict, 'BLOCKED');

  const closeBlocked = runSp([
    'contract', 'close',
    '--repo', repo,
    '--receipt', blockedReceipt,
    '--reason', 'Staging broker unavailable',
    '--json',
  ], { cwd: repo });
  assert.equal(closeBlocked.status, 0, closeBlocked.stderr || closeBlocked.stdout);
  assert.equal(closeBlocked.json?.contract?.active, false);
  assert.equal(closeBlocked.json?.close_receipt?.verdict, 'BLOCKED');

  // Task 2 initializes cleanly and passes verification
  const init2 = runSp([
    'contract', 'init',
    '--prompt', 'Add health ping check in src/client.mjs',
    '--driver', 'verify/pass.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(init2.status, 0, init2.stderr || init2.stdout);
  assert.equal(init2.json?.saved, true);
  assert.ok(init2.json?.archived_contract && fs.existsSync(init2.json.archived_contract));

  const passReceipt = path.join(repo, '.stackpowers', 'runs', 'pass', 'receipt.json');
  const verifyPass = runSp([
    'verify', 'run',
    '--driver', 'verify/pass.mjs',
    '--contract', contractPath,
    '--out', passReceipt,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(verifyPass.status, 0, verifyPass.stderr || verifyPass.stdout);
  assert.equal(verifyPass.json?.verdict, 'PASS');
});

test('v2.0.0 E2E: contract init still refuses active contract, stub closed contract, and arbitrary existing files', (t) => {
  const repo = makeTempRepo(t, 'sp-v200-e2e-guards-');
  writeFiles(repo, {
    '.gitignore': '.stackpowers/\n',
    'package.json': { name: 'guard-app', version: '1.0.0', type: 'module' },
    'src/app.mjs': 'export const ok = true;\n',
  });
  gitCommitAll(repo, 'chore: init');
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');

  // 1. Arbitrary existing non-contract file via --out must NOT be overwritten
  const arbitraryFile = path.join(repo, '.stackpowers', 'notes.json');
  writeFiles(repo, { '.stackpowers/notes.json': { note: 'keep-me' } });
  const arbitraryBefore = fs.readFileSync(arbitraryFile, 'utf8');
  const overArbitrary = runSp([
    'contract', 'init',
    '--prompt', 'Fix bug in src/app.mjs',
    '--out', arbitraryFile,
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(overArbitrary.status, 2, overArbitrary.stdout);
  assert.equal(overArbitrary.json?.saved, false);
  assert.equal(fs.readFileSync(arbitraryFile, 'utf8'), arbitraryBefore);

  // 2. Stub/tampered closed contract must fail CLOSED
  writeFiles(repo, { '.stackpowers/contract.json': { active: false, id: 'stub-only' } });
  const stubBefore = fs.readFileSync(contractPath, 'utf8');
  const overStub = runSp([
    'contract', 'init',
    '--prompt', 'Fix bug in src/app.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(overStub.status, 2, overStub.stdout);
  assert.equal(overStub.json?.saved, false);
  assert.equal(fs.readFileSync(contractPath, 'utf8'), stubBefore);

  // 3. Active contract must NOT be overwritten
  fs.rmSync(contractPath, { force: true });
  const activeInit = runSp([
    'contract', 'init',
    '--prompt', 'Add helper in src/app.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(activeInit.status, 0, activeInit.stderr || activeInit.stdout);
  const activeBefore = fs.readFileSync(contractPath, 'utf8');

  const overActive = runSp([
    'contract', 'init',
    '--prompt', 'Replace active task in src/app.mjs',
    '--repo', repo,
    '--json',
  ], { cwd: repo });
  assert.equal(overActive.status, 2, overActive.stdout);
  assert.equal(overActive.json?.saved, false);
  assert.equal(fs.readFileSync(contractPath, 'utf8'), activeBefore);
});
