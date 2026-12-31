import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function makeGitFixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-pr-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'verify', 'ok.mjs'), 'process.exitCode = 0;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const contract = {
    id: 'pr-proof-test',
    revision: 1,
    base_sha: baseSha,
    intent: 'add export helper',
    goal: 'add export helper',
    non_goals: ['No database changes'],
    invariants: ['Public contract preserved'],
    acceptance: ['Helper passes verifier'],
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'alice' },
    scope: { allowed_paths: ['src/**'], denied_paths: [], forbidden_writes: false },
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', independent_required: false },
    budget: { max_retries: 2 },
  };
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const logPath = path.join(repo, '.stackpowers', 'runs', 'ok.log');
  fs.writeFileSync(logPath, 'ok\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    artifactKind: 'git-commit',
    artifactIdentity: headSha,
    verifierId: 'ok-verifier',
    verifierPath: path.join(repo, 'verify', 'ok.mjs'),
    scenario: 'ok-check',
    properties: ['helper-ok'],
    environment: 'test',
    command: 'verify/ok.mjs',
    exitStatus: 0,
    expected: 'exit 0',
    observed: 'exit 0',
    artifacts: [logPath],
    verdict: 'PASS',
    actor: 'verifier-bot',
  });
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'ok.receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
  return { repo, contractPath, receiptPath, headSha, baseSha };
}

test('sp pr-packet and sp ci-gate pass on fresh valid proof and reject stale HEAD / out-of-scope edits', (t) => {
  const { repo, contractPath, receiptPath, headSha, baseSha } = makeGitFixture(t);

  // Missing inputs -> exit 2
  const missing = spawnSync(process.execPath, [SP_BIN, 'ci-gate', '--json'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);

  // Valid proof -> exit 0 + markdown proof table
  const pkt = spawnSync(process.execPath, [SP_BIN, 'pr-packet', '--contract', contractPath, '--receipt', receiptPath, '--repo', repo, '--pr-head', headSha, '--diff-base', baseSha, '--json'], { encoding: 'utf8' });
  assert.equal(pkt.status, 0, pkt.stdout + pkt.stderr);
  const pktJson = JSON.parse(pkt.stdout);
  assert.equal(pktJson.verdict, 'PASS');
  assert.match(pktJson.markdown, /## Proof Packet: `pr-proof-test`/);
  assert.match(pktJson.markdown, /No database changes/);

  const gateOk = spawnSync(process.execPath, [SP_BIN, 'ci-gate', '--pr-head', headSha, '--contract', contractPath, '--receipts', receiptPath, '--repo', repo, '--diff-base', baseSha, '--json'], { encoding: 'utf8' });
  assert.equal(gateOk.status, 0, gateOk.stdout + gateOk.stderr);
  assert.equal(JSON.parse(gateOk.stdout).verdict, 'PASS');

  // Out-of-scope edit committed after verify -> FAIL (E07 + E09/E02)
  fs.writeFileSync(path.join(repo, 'README.md'), 'sneaky out of scope\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'post-verify commit'], { cwd: repo, stdio: 'pipe' });
  const newHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const gateStale = spawnSync(process.execPath, [SP_BIN, 'ci-gate', '--pr-head', newHead, '--contract', contractPath, '--receipts', receiptPath, '--repo', repo, '--diff-base', baseSha, '--json'], { encoding: 'utf8' });
  assert.equal(gateStale.status, 1, gateStale.stdout + gateStale.stderr);
  const codes = JSON.parse(gateStale.stdout).violations.map((v) => v.code);
  assert.ok(codes.some((c) => /E07/.test(c)), JSON.stringify(codes));
  assert.ok(codes.some((c) => /E09|OUT_OF_SCOPE/.test(c)), JSON.stringify(codes));
});
