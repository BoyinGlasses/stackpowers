import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closeContract } from '../tools/lib/contract/lifecycle.mjs';
import { inferAllowedPaths } from '../tools/lib/contract/repo-inspect.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v100-w2-cdx-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function makeGitRepo(t) {
  const dir = makeTempDir(t, 'sp-v100-w2-git-');
  cloneCachedGitRepo(dir, {
    commitSeed: true,
    commitMessage: 'init',
    userName: 'Tester',
    userEmail: 'tester@example.com',
    files: { 'server.mjs': 'export const ok = true;\n' },
  });
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json: JSON.parse(res.stdout) };
}

function writeReceipt(repo, contract, { verdict = 'PASS', identity = null, relPath = '.stackpowers/receipt.json' } = {}) {
  const head = identity || execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const logRel = '.stackpowers/runs/test.log';
  const logAbs = path.join(repo, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, `${verdict}\n`, 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'v-w2',
    scenario: 'close-gate',
    properties: ['correctness'],
    command: 'node --test',
    exitStatus: verdict === 'PASS' ? 0 : 2,
    expected: 'PASS',
    observed: verdict,
    artifacts: [logRel],
    verdict,
    actor: 'verifier-ind',
  });
  const abs = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return abs;
}

test('P1-8: explicit contract init flags persist route, endpoint, paths, driver, and rigor', (t) => {
  const repo = makeTempDir(t);
  const res = runSp([
    'contract', 'init',
    '--prompt', 'thanh tim kiem server.mjs',
    '--repo', repo,
    '--route', 'feature',
    '--endpoint', 'accepted',
    '--allow-paths', 'server.mjs,src/**',
    '--allow-paths', 'client.mjs',
    '--denied-paths', 'src/secret.mjs',
    '--denied-paths', '.env,config/keys.json',
    '--driver', 'node --test tests/search.test.mjs',
    '--rigor', 'engineered',
    '--json',
  ]);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.json.saved, true);
  assert.equal(res.json.route, 'feature');
  assert.equal(res.json.rigor, 'engineered');
  assert.equal(res.json.contract.endpoint, 'accepted');
  assert.equal(res.json.contract.authority.allow_write, true);
  assert.equal(res.json.contract.authority.allow_merge, false);
  assert.equal(res.json.contract.authority.allow_deploy, false);
  assert.deepEqual(res.json.contract.scope.allowed_paths, ['server.mjs', 'src/**', 'client.mjs']);
  assert.deepEqual(res.json.contract.scope.denied_paths, ['src/secret.mjs', '.env', 'config/keys.json']);
  assert.equal(res.json.contract.verification.driver, 'node --test tests/search.test.mjs');
  assert.equal(res.json.contract.verification.independent_required, true);
});

test('P1-8: explicit flags validate strictly and reject authority-ceiling bypasses', (t) => {
  const repo = makeTempDir(t);
  const invalidCalls = [
    ['--route', 'nonexistent-route'],
    ['--endpoint', 'shipped'],
    ['--rigor', 'extreme'],
    ['--route', 'investigation', '--endpoint', 'implement-and-verify'],
    ['--route', 'feature', '--endpoint', 'explain'],
    ['--save-readonly'],
  ];
  for (const extra of invalidCalls) {
    const prompt = extra.includes('--save-readonly') ? 'Fix bug in server.mjs' : 'Add search in server.mjs';
    const res = runSp(['contract', 'init', '--prompt', prompt, '--repo', repo, ...extra, '--json']);
    assert.equal(res.status, 2, `${extra.join(' ')}: ${res.stdout}`);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.saved, false);
  }
  assert.equal(initContract({ prompt: 'Add search', repoDir: repo, allowPaths: [] }).exitCode, 2);
  assert.equal(initContract({ prompt: 'Add search', repoDir: repo, deniedPaths: ' , ' }).exitCode, 2);

  const ceilingBlocked = [
    ['Merge PR #12 after the owner approves', { route: 'pr-finishing', endpoint: 'merged' }],
    ['Merge PR #12 sau khi anh duyệt', { route: 'pr-finishing', endpoint: 'merged' }],
    ['Explain auth flow; do not edit files', { route: 'feature', endpoint: 'implement-and-verify' }],
    ['Chỉ phân tích cách thêm search, không sửa code', { route: 'feature' }],
    ['Only review this PR and fix the crash', { route: 'bug-fix' }],
    ['Đừng sửa code, hãy sửa lỗi ngay', { route: 'bug-fix' }],
    ['Only explain how auth works', { endpoint: 'implement-and-verify' }],
    ['Add search bar', { endpoint: 'merged' }],
    ['Merge this PR', { endpoint: 'deployed' }],
  ];
  for (const [prompt, opts] of ceilingBlocked) {
    const res = initContract({ prompt, repoDir: repo, ...opts });
    assert.equal(res.exitCode, 2, `${prompt} ${JSON.stringify(opts)}`);
    assert.equal(res.ok, false);
    assert.equal(res.saved, false);
  }
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('P1-8: Vietnamese and Vietlish coding verbs classify writable while questions and prohibitions stay read-only', () => {
  const writable = [
    ['lam chuc nang tim kiem trong server.mjs', 'feature'],
    ['viet ham kiem tra trong server.mjs', 'feature'],
    ['bo sung validation trong server.mjs', 'feature'],
    ['tach module auth trong src/auth.mjs', 'refactor'],
    ['doi ten bien userId trong src/auth.mjs', 'refactor'],
    ['cai tien giao dien trong client.mjs', 'feature'],
    ['nang cap parser trong src/parser.mjs', 'feature'],
    ['xu ly du lieu rong trong server.mjs', 'feature'],
    ['khac phuc loi timeout trong server.mjs', 'bug-fix'],
    ['khoi tao cau truc thu muc src/app.mjs', 'feature'],
    ['cau hinh lint trong eslint.config.mjs', 'feature'],
    ['ket noi co so du lieu trong src/db.mjs', 'feature'],
    ['tich hop webhook trong src/hook.mjs', 'feature'],
    ['dong bo du lieu trong src/sync.mjs', 'feature'],
    ['toi uu hoa truy van trong server.mjs', 'performance'],
    ['sua loi dinh dang trong server.mjs', 'bug-fix'],
    ['them chuc nang loc trong client.mjs', 'feature'],
  ];
  for (const [prompt, expectedRoute] of writable) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, prompt);
    assert.equal(pre.authority.allow_write, true, prompt);
    assert.equal(pre.authority.allow_merge, false, prompt);
    assert.equal(pre.route, expectedRoute, `${prompt} -> ${pre.route}`);
  }

  for (const prompt of [
    'lam sao de sua loi trong server.mjs?',
    'lam the nao de them search?',
    'lam gi bay gio?',
    'lam on xem giup file server.mjs',
    'viet ke hoach them search',
    'khong sua code, hay viet code trong server.mjs',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, prompt);
    assert.equal(pre.authority.allow_write, false, prompt);
  }
});

test('P1-8: --save-readonly and explicit read-only --endpoint persist enforceable read-only contracts', async (t) => {
  const repo1 = makeTempDir(t);
  const bare = runSp(['contract', 'init', '--prompt', 'Review auth flow', '--repo', repo1, '--json']);
  assert.equal(bare.status, 0);
  assert.equal(bare.json.saved, false);
  assert.deepEqual(fs.readdirSync(repo1), []);

  const savedRo = runSp(['contract', 'init', '--prompt', 'Review auth flow', '--repo', repo1, '--save-readonly', '--json']);
  assert.equal(savedRo.status, 0, savedRo.stderr || savedRo.stdout);
  assert.equal(savedRo.json.saved, true);
  assert.equal(savedRo.json.contract.authority.allow_write, false);
  assert.equal(savedRo.json.contract.scope.forbidden_writes, true);
  assert.deepEqual(savedRo.json.contract.scope.allowed_paths, []);

  const denied = await evaluateGateHook({
    cwd: repo1,
    eventName: 'PreToolUse',
    host: 'claude',
    input: { tool_name: 'Write', tool_input: { file_path: 'src/app.mjs', content: 'x' } },
    env: { SP_GATE_HOOK_MODE: 'block' },
  });
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput?.permissionDecisionReason || '', /E15/);

  const repo2 = makeTempDir(t);
  const epRo = runSp(['contract', 'init', '--prompt', 'Check parser behavior', '--repo', repo2, '--endpoint', 'plan', '--json']);
  assert.equal(epRo.status, 0, epRo.stderr || epRo.stdout);
  assert.equal(epRo.json.saved, true);
  assert.equal(epRo.json.contract.endpoint, 'plan');
  assert.equal(epRo.json.contract.scope.forbidden_writes, true);
  assert.deepEqual(epRo.json.contract.scope.allowed_paths, []);
});

test('P1-8: stale active contract rejects non-dry-run init with exit 2 and close unlocks archival lifecycle', (t) => {
  // Read-only close + archive + already-closed rejection + re-init
  const roRepo = makeTempDir(t);
  const roInit = runSp(['contract', 'init', '--prompt', 'Review parser', '--repo', roRepo, '--save-readonly', '--json']);
  assert.equal(roInit.status, 0);
  const roBytes = fs.readFileSync(roInit.json.contract_file);

  const staleAttempt = runSp(['contract', 'init', '--prompt', 'Explain another file', '--repo', roRepo, '--json']);
  assert.equal(staleAttempt.status, 2);
  assert.equal(staleAttempt.json.ok, false);
  assert.equal(staleAttempt.json.saved, false);
  assert.deepEqual(fs.readFileSync(roInit.json.contract_file), roBytes);

  const dryClose = runSp(['contract', 'close', '--repo', roRepo, '--reason', 'preview', '--archive', '--dry-run', '--json']);
  assert.equal(dryClose.status, 0);
  assert.equal(dryClose.json.saved, false);
  assert.equal(JSON.parse(fs.readFileSync(roInit.json.contract_file, 'utf8')).active, undefined);

  const closedRo = runSp(['contract', 'close', '--repo', roRepo, '--reason', 'done reviewing', '--archive', '--json']);
  assert.equal(closedRo.status, 0, closedRo.stderr || closedRo.stdout);
  assert.equal(closedRo.json.contract.active, false);
  assert.equal(closedRo.json.contract.close_reason, 'done reviewing');
  assert.ok(closedRo.json.contract.closed_at);
  assert.ok(fs.existsSync(closedRo.json.archive_file));
  assert.match(path.basename(closedRo.json.archive_file), /-rev1-.*\.json$/);

  const reClose = runSp(['contract', 'close', '--repo', roRepo, '--reason', 'again', '--json']);
  assert.equal(reClose.status, 2);
  assert.equal(reClose.json.already_closed, true);

  // Writable close requires fresh PASS or valid bound BLOCKED receipt (unless --force)
  const wRepo = makeGitRepo(t);
  const wInit = runSp(['contract', 'init', '--prompt', 'Fix timeout in server.mjs', '--repo', wRepo, '--json']);
  assert.equal(wInit.status, 0);
  const wContract = wInit.json.contract;

  const noReceipt = closeContract({ repoDir: wRepo, reason: 'premature' });
  assert.equal(noReceipt.exitCode, 2);
  assert.equal(noReceipt.ok, false);

  const staleReceipt = writeReceipt(wRepo, wContract, { verdict: 'PASS', identity: '0'.repeat(40) });
  assert.equal(closeContract({ repoDir: wRepo, receiptPath: staleReceipt }).exitCode, 2);

  const blockedReceipt = writeReceipt(wRepo, wContract, { verdict: 'BLOCKED', relPath: '.stackpowers/runs/r1/blocked-receipt.json' });
  const closedBlocked = runSp(['contract', 'close', '--repo', wRepo, '--receipt', blockedReceipt, '--reason', 'external API down', '--dry-run', '--json']);
  assert.equal(closedBlocked.status, 0, closedBlocked.stderr || closedBlocked.stdout);
  assert.equal(closedBlocked.json.close_receipt.verdict, 'BLOCKED');

  const passReceipt = writeReceipt(wRepo, wContract, { verdict: 'PASS', relPath: '.stackpowers/runs/r2/pass-receipt.json' });
  const closedPass = runSp(['contract', 'close', '--repo', wRepo, '--receipt', passReceipt, '--reason', 'verified', '--archive', '--json']);
  assert.equal(closedPass.status, 0, closedPass.stderr || closedPass.stdout);
  assert.equal(closedPass.json.contract.active, false);
  assert.equal(closedPass.json.close_receipt.verdict, 'PASS');
  assert.ok(fs.existsSync(closedPass.json.archive_file));

  // Force close allowed for human override and records forced_close: true
  const fRepo = makeGitRepo(t);
  const fInit = runSp(['contract', 'init', '--prompt', 'Fix bug in server.mjs', '--repo', fRepo, '--out', path.join(fRepo, '.stackpowers', 'alt.json'), '--json']);
  assert.equal(fInit.status, 0);
  const forced = runSp(['contract', 'close', '--repo', fRepo, '--contract', '.stackpowers/alt.json', '--force', '--reason', 'abandoned', '--json']);
  assert.equal(forced.status, 0);
  assert.equal(forced.json.forced_close, true);
  assert.equal(forced.json.contract.forced_close, true);
});

test('P1-9: inferAllowedPaths handles root filenames, excludes URLs/semver/prose, and appends TDD globs on product routes', () => {
  assert.deepEqual(
    inferAllowedPaths('Update server.mjs, client.mjs, Makefile, Dockerfile, and index.ts', null),
    ['server.mjs', 'client.mjs', 'Makefile', 'Dockerfile', 'index.ts'],
  );
  assert.deepEqual(
    inferAllowedPaths('See https://example.com/a/b.mjs and bump v1.0.0 in package.json for Node.js', null),
    ['package.json'],
  );
  assert.deepEqual(
    inferAllowedPaths('Fix src/app.mjs and app.py without duplicating basename', null),
    ['src/app.mjs', 'app.py'],
  );

  // Pilot protocol Turn 2 infers root filenames + TDD globs instead of ["**"]
  const protocol = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals', 'pilot-protocol.json'), 'utf8'));
  const turn2 = protocol.tasks.find((task) => task.id === 'search').turns[1];
  const expectedTurn2 = ['server.mjs', 'client.mjs', 'tests/**', 'test/**', '**/*.test.*', '**/*.spec.*'];
  assert.deepEqual(inferAllowedPaths(turn2, null, null, { route: 'feature' }), expectedTurn2);
  const initTurn2 = initContract({ prompt: turn2, dryRun: true });
  assert.equal(initTurn2.route, 'feature');
  assert.equal(initTurn2.contract.authority.allow_write, true);
  assert.deepEqual(initTurn2.contract.scope.allowed_paths, expectedTurn2);

  // verifier-maintenance (E04) and explicit --allow-paths do NOT append TDD globs
  const vmInit = initContract({ prompt: 'Repair broken verifier harness in verify/run.mjs', dryRun: true });
  assert.equal(vmInit.route, 'verifier-maintenance');
  assert.deepEqual(vmInit.contract.scope.allowed_paths, ['verify/run.mjs']);

  const explicitInit = initContract({ prompt: 'Fix bug in server.mjs', allowPaths: 'server.mjs', dryRun: true });
  assert.deepEqual(explicitInit.contract.scope.allowed_paths, ['server.mjs']);
});

test('v2.0.0 A1: initContract replaces closed contracts with archival deduplication and uses workload-agnostic E18 wording', (t) => {
  // 1. Workload-agnostic E18 acceptance phrasing (no hardcoded search wording)
  const perfInit = initContract({
    prompt: 'Add fast search filter for invoices in src/export.mjs',
    dryRun: true,
  });
  assert.equal(perfInit.ok, true);
  assert.ok(
    perfInit.contract.acceptance.includes(
      'Record the representative workload and measured baseline before claiming that the performance constraint is met (E18).',
    ),
    `Expected workload-agnostic E18 acceptance: ${JSON.stringify(perfInit.contract.acceptance)}`,
  );
  assert.doesNotMatch(perfInit.contract.acceptance.join(' '), /representative search workload/i);

  // 2. Closed contract replacement without --archive archives closed record automatically
  const repo = makeGitRepo(t);
  const first = initContract({ prompt: 'Fix timeout in server.mjs', repoDir: repo });
  assert.equal(first.ok, true);
  assert.equal(first.saved, true);

  const passReceipt = writeReceipt(repo, first.contract, { verdict: 'PASS', relPath: '.stackpowers/runs/t1/receipt.json' });
  const closed = closeContract({ repoDir: repo, receiptPath: passReceipt, reason: 'done' });
  assert.equal(closed.ok, true);

  const second = initContract({ prompt: 'Add retry helper in server.mjs', repoDir: repo });
  assert.equal(second.ok, true, second.error);
  assert.equal(second.saved, true);
  assert.ok(second.archived_contract && fs.existsSync(second.archived_contract));
  const archivedDoc = JSON.parse(fs.readFileSync(second.archived_contract, 'utf8'));
  assert.equal(archivedDoc.id, first.contract.id);
  assert.equal(archivedDoc.active, false);
  assert.equal(archivedDoc.close_receipt?.verdict, 'PASS');

  // 3. Closed contract with --archive is NOT duplicated on subsequent initContract
  const passReceipt2 = writeReceipt(repo, second.contract, { verdict: 'PASS', relPath: '.stackpowers/runs/t2/receipt.json' });
  const closed2 = closeContract({ repoDir: repo, receiptPath: passReceipt2, reason: 'done2', archive: true });
  assert.equal(closed2.ok, true);
  assert.ok(closed2.archive_file && fs.existsSync(closed2.archive_file));

  const third = initContract({ prompt: 'Add logging in server.mjs', repoDir: repo });
  assert.equal(third.ok, true, third.error);
  assert.equal(third.archived_contract, closed2.archive_file);
  const archives = fs.readdirSync(path.join(repo, '.stackpowers', 'contracts')).filter((f) => f.endsWith('.json'));
  assert.equal(archives.length, 2);

  // 4. Non-contract file at --out is never overwritten
  const arbitrary = path.join(repo, '.stackpowers', 'arbitrary.json');
  fs.writeFileSync(arbitrary, '{"keep":true}\n', 'utf8');
  const blockedArbitrary = initContract({ prompt: 'Add helper in server.mjs', repoDir: repo, outPath: arbitrary });
  assert.equal(blockedArbitrary.ok, false);
  assert.equal(blockedArbitrary.exitCode, 2);
  assert.equal(fs.readFileSync(arbitrary, 'utf8'), '{"keep":true}\n');
});
