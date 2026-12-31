import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { checkVerifierDrift } from '../tools/lib/verifier/drift.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { checkStatechartPreservation } from '../tools/lib/statechart-check.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { computeFileSha256 } from '../tools/lib/evidence/git-digest.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { buildContractFixture, makeTempDir, makeTempGitRepo, runSp, seedGateVerifier, writeJson } from './e2e/_helpers.mjs';

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const CATCHING_DRIVER = [
  "const control = process.argv[2];",
  "if (control) { console.log(JSON.stringify({ verdict: 'FAIL' })); process.exit(1); }",
  "console.log(JSON.stringify({ verdict: 'PASS' }));",
].join('\n') + '\n';

function seedVerifierRepo(t, driverSource = CATCHING_DRIVER) {
  return makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'fixtures'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'verify', 'run-verify.mjs'), driverSource, 'utf8');
    fs.writeFileSync(path.join(dir, 'fixtures', 'bad-input.txt'), 'broken\n', 'utf8');
  }, { t });
}

function gate(contract, receipt, repo) {
  return evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo });
}

test('v0.3.12-F1: verify run records POSIX driver paths so gate evaluate matches the contract driver', (t) => {
  const repo = seedVerifierRepo(t);
  const contract = buildContractFixture();

  // Feature-map drivers were passed through path.normalize, which wrote "\" on Windows.
  const mapped = runVerifier({
    repoDir: repo,
    contract,
    featureMap: { features: [{ id: 'F1', driver: { command: 'verify/run-verify.mjs' } }] },
  });
  assert.equal(mapped.verdict, 'PASS', JSON.stringify(mapped));
  assert.equal(mapped.receipt.command, 'node verify/run-verify.mjs');
  const mappedGate = gate(contract, mapped.receipt, repo);
  assert.equal(mappedGate.verdict, 'PASS', JSON.stringify(mappedGate.violations));

  // A Windows user typing a backslash driver path must still bind to the POSIX contract driver.
  const typed = process.platform === 'win32' ? 'verify\\run-verify.mjs' : 'verify/run-verify.mjs';
  const explicit = runVerifier({ repoDir: repo, contract, driverPath: typed });
  assert.equal(explicit.verdict, 'PASS', JSON.stringify(explicit));
  assert.equal(explicit.receipt.command, 'node verify/run-verify.mjs');
  assert.equal(gate(contract, explicit.receipt, repo).verdict, 'PASS');

  // A contract declaring a Windows backslash driver command must also match the POSIX-normalized receipt.
  if (process.platform === 'win32') {
    const winContract = buildContractFixture({
      verification: { ...contract.verification, driver: 'node verify\\run-verify.mjs' },
    });
    const winGate = gate(winContract, explicit.receipt, repo);
    assert.equal(winGate.verdict, 'PASS', JSON.stringify(winGate.violations));

    const winOther = buildContractFixture({
      verification: { ...contract.verification, driver: 'node verify\\other.mjs' },
    });
    assert.notEqual(gate(winOther, explicit.receipt, repo).verdict, 'PASS');
  }

  // Negative control: a contract naming a different driver must still be rejected.
  const other = buildContractFixture({
    verification: { ...contract.verification, driver: 'node verify/other.mjs' },
  });
  const mismatch = gate(other, explicit.receipt, repo);
  assert.notEqual(mismatch.verdict, 'PASS');
});

test('v0.3.12-F2: --negative-control receipts satisfy gate freshness for the declared driver', (t) => {
  const repo = seedVerifierRepo(t);
  const contract = buildContractFixture();
  const res = runVerifier({
    repoDir: repo,
    contract,
    driverPath: 'verify/run-verify.mjs',
    negativeControlPath: 'fixtures/bad-input.txt',
  });
  assert.equal(res.verdict, 'PASS', JSON.stringify(res));
  assert.equal(res.negative_control_caught, true);
  assert.equal(res.receipt.scenario, 'positive-and-negative-control');
  assert.match(res.receipt.observed, /negative_control_caught=true/);
  const verdict = gate(contract, res.receipt, repo);
  assert.equal(verdict.verdict, 'PASS', JSON.stringify(verdict.violations));

  // Negative control: a driver that accepts the broken input never yields a passing gate.
  const lax = seedVerifierRepo(t, "console.log(JSON.stringify({ verdict: 'PASS' }));\n");
  const laxRes = runVerifier({
    repoDir: lax,
    contract,
    driverPath: 'verify/run-verify.mjs',
    negativeControlPath: 'fixtures/bad-input.txt',
  });
  assert.equal(laxRes.verdict, 'FAIL');
  assert.notEqual(gate(contract, laxRes.receipt, lax).verdict, 'PASS');
});

test('v0.3.12-F3: verify check-drift flags untracked files under watched_paths', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.gitignore'), 'src/*.tmp\n', 'utf8');
  }, { t });
  const featureMap = { features: [{ id: 'F1', surface: 'cli', watched_paths: ['src/**'] }] };

  // Positive control: untracked files outside watched paths and ignored files stay reusable.
  fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'docs', 'notes.md'), 'notes\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'scratch.tmp'), 'ignored\n', 'utf8');
  const clean = checkVerifierDrift({ featureMap, repoDir: repo, sinceSha: 'HEAD' });
  assert.equal(clean.verdict, 'PASS', JSON.stringify(clean));
  assert.equal(clean.status, 'clean_reusable');

  fs.writeFileSync(path.join(repo, 'src', 'new-feature.mjs'), 'export const b = 2;\n', 'utf8');
  const drift = checkVerifierDrift({ featureMap, repoDir: repo, sinceSha: 'HEAD' });
  assert.equal(drift.verdict, 'FAIL', JSON.stringify(drift));
  assert.equal(drift.status, 'reverify_required');
  assert.ok(drift.changed_files.includes('src/new-feature.mjs'));
  assert.deepEqual(drift.impacted_features[0].matched_paths, ['src/new-feature.mjs']);

  // Untracked .stackpowers/ control-plane data files must NOT cause false drift under watched_paths: ["**"],
  // while executable scripts under .stackpowers/ and real untracked product files STILL trigger drift.
  fs.rmSync(path.join(repo, 'src', 'new-feature.mjs'), { force: true });
  fs.rmSync(path.join(repo, 'docs', 'notes.md'), { force: true });
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), '{"verdict":"PASS"}\n', 'utf8');
  fs.writeFileSync(path.join(repo, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
  const wildMap = { features: [{ id: 'F-WILD', surface: 'cli', watched_paths: ['**'] }] };
  const wildClean = checkVerifierDrift({ featureMap: wildMap, repoDir: repo, sinceSha: 'HEAD' });
  assert.equal(wildClean.verdict, 'PASS', JSON.stringify(wildClean));
  assert.equal(wildClean.status, 'clean_reusable');

  fs.writeFileSync(path.join(repo, '.stackpowers', 'evil.mjs'), 'export const bad = 1;\n', 'utf8');
  const wildEvil = checkVerifierDrift({ featureMap: wildMap, repoDir: repo, sinceSha: 'HEAD' });
  assert.equal(wildEvil.verdict, 'FAIL', JSON.stringify(wildEvil));
  assert.ok(wildEvil.changed_files.includes('.stackpowers/evil.mjs'));
  fs.rmSync(path.join(repo, '.stackpowers', 'evil.mjs'), { force: true });

  fs.writeFileSync(path.join(repo, 'src', 'new.mjs'), 'export const c = 3;\n', 'utf8');
  const wildReal = checkVerifierDrift({ featureMap: wildMap, repoDir: repo, sinceSha: 'HEAD' });
  assert.equal(wildReal.verdict, 'FAIL', JSON.stringify(wildReal));
  assert.ok(wildReal.changed_files.includes('src/new.mjs'));
});

test('v0.3.12-F4: statechart-check marks reachable deadlocks UNSOUND (exit 1)', () => {
  const deadlocked = {
    initial: 'Idle',
    states: [
      { id: 'Idle', label: 'Idle' },
      { id: 'Stuck', label: 'Stuck' },
      { id: 'Done', label: 'Done', terminal: true },
    ],
    transitions: [
      { from: 'Idle', to: 'Stuck', event: 'drop' },
      { from: 'Idle', to: 'Done', event: 'finish' },
    ],
  };
  const res = checkStatechartPreservation({ model: deadlocked });
  assert.equal(res.verdict, 'FAIL', JSON.stringify(res.violations));
  assert.equal(res.exitCode, 1);
  assert.equal(res.soundness_verdict, 'UNSOUND');
  assert.ok(res.soundness_violations.some((v) => v.code === 'REACHABLE_DEADLOCK' && v.state === 'Stuck'));

  // Positive control: once the stuck state can recover, the model is sound.
  const recovered = {
    ...deadlocked,
    transitions: [...deadlocked.transitions, { from: 'Stuck', to: 'Done', event: 'retry' }],
  };
  const ok = checkStatechartPreservation({ model: recovered });
  assert.equal(ok.verdict, 'PASS', JSON.stringify(ok.violations));
  assert.equal(ok.exitCode, 0);
});

test('v0.3.12-F5: statechart --replay-driver runs with strict safe-env allowlist', (t) => {
  const dir = makeTempDir('sp-v0312-replay-', { t });
  const dumpPath = path.join(dir, 'env-dump.json');
  fs.writeFileSync(
    path.join(dir, 'replay.mjs'),
    [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(dumpPath)}, JSON.stringify({`,
      '  secret: process.env.SP_V0312_SECRET ?? null,',
      '  token: process.env.SP_V0312_TOKEN ?? null,',
      '  postgres: process.env.POSTGRES_URL ?? null,',
      '  pgpass: process.env.PGPASSWORD ?? null,',
      '  redis: process.env.REDIS_URL ?? null,',
      '  bareSecret: process.env.SECRET ?? null,',
      '  bareToken: process.env.TOKEN ?? null,',
      '  sshSock: process.env.SSH_AUTH_SOCK ?? null,',
      '  kubeconfig: process.env.KUBECONFIG ?? null,',
      '  nodeOptions: process.env.NODE_OPTIONS ?? null,',
      '  plain: process.env.SP_V0312_PLAIN ?? null,',
      '  tz: process.env.TZ ?? null,',
      '  nodeEnv: process.env.NODE_ENV ?? null,',
      '  hasPath: Boolean(process.env.PATH || process.env.Path),',
      '  counterexamples: process.env.SP_COUNTEREXAMPLES_JSON ?? null,',
      '}));',
    ].join('\n') + '\n',
    'utf8',
  );
  const model = {
    initial: 'Idle',
    states: [
      { id: 'Idle', label: 'Idle' },
      { id: 'Bad', label: 'Bad', invariant_violation: true },
      { id: 'Done', label: 'Done', terminal: true },
    ],
    transitions: [
      { from: 'Idle', to: 'Bad', event: 'race' },
      { from: 'Bad', to: 'Done', event: 'settle' },
      { from: 'Idle', to: 'Done', event: 'finish' },
    ],
  };
  const injected = {
    SP_V0312_SECRET: 'top-secret',
    SP_V0312_TOKEN: 'ghp-v0312',
    POSTGRES_URL: 'postgres://u:p@host/db',
    PGPASSWORD: 'pg-secret-password',
    REDIS_URL: 'redis://:pw@host:6379',
    SECRET: 'bare-secret',
    TOKEN: 'bare-token',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    KUBECONFIG: '/tmp/kubeconfig',
    SP_V0312_PLAIN: 'non-allowlisted',
    TZ: 'UTC',
    NODE_ENV: 'test',
  };
  const saved = Object.fromEntries(Object.keys(injected).map((k) => [k, process.env[k]]));
  Object.assign(process.env, injected);
  try {
    const res = checkStatechartPreservation({ model, replayDriverPath: 'replay.mjs', repoDir: dir });
    assert.equal(res.runtime_replayed, true, JSON.stringify(res.violations));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const dump = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
  assert.equal(dump.secret, null);
  assert.equal(dump.token, null);
  assert.equal(dump.postgres, null);
  assert.equal(dump.pgpass, null);
  assert.equal(dump.redis, null);
  assert.equal(dump.bareSecret, null);
  assert.equal(dump.bareToken, null);
  assert.equal(dump.sshSock, null);
  assert.equal(dump.kubeconfig, null);
  assert.equal(dump.nodeOptions, null);
  assert.equal(dump.plain, null);
  // Positive control: allowlisted runtime variables and the counterexample payload still reach the driver.
  assert.equal(dump.tz, 'UTC');
  assert.equal(dump.nodeEnv, 'test');
  assert.equal(dump.hasPath, true);
  assert.ok(JSON.parse(dump.counterexamples).length > 0);
});

test('v0.3.12-F6: checkpoint save -> reconcile --strict passes with glob allowed_paths', (t) => {
  const seed = (allowed) => makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const a = 1;\n', 'utf8');
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), buildContractFixture({
      scope: { rule: 'authorized files only', allowed_paths: allowed, forbidden_writes: false },
    }));
  }, { t });
  const saveAndReconcile = (repo) => {
    const save = runSp(['checkpoint', 'save', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], { cwd: repo });
    assert.equal(save.status, 0, save.stdout + save.stderr);
    return runSp(['checkpoint', 'reconcile', '--repo', repo, '--strict', '--json'], { cwd: repo });
  };

  for (const allowed of [['**'], ['src/**', 'docs/*.md', 'lib/[ab].mjs', 'src/?.mjs']]) {
    const repo = seed(allowed);
    const reconcile = saveAndReconcile(repo);
    assert.equal(reconcile.status, 0, `${JSON.stringify(allowed)}: ${reconcile.stdout}${reconcile.stderr}`);
    const saved = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'checkpoint.json'), 'utf8'));
    assert.ok(saved.files_to_read.every((f) => !/[*?[]/.test(f)), JSON.stringify(saved.files_to_read));
  }

  // Negative control: a literal allowed path that does not exist still fails strict reconcile.
  const missing = seed(['src/missing.mjs']);
  const failed = saveAndReconcile(missing);
  assert.notEqual(failed.status, 0, failed.stdout);
});

test('v0.3.12-F7: ketchup discovers evidence receipts from a subdirectory and a linked worktree', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'nested', 'a.mjs'), 'export {};\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\n', 'utf8');
    seedGateVerifier(dir);
  }, { t });
  const contract = buildContractFixture();
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), contract);
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verify.log'), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    repoDir: repo,
    verifierId: 'run-verify.mjs',
    verifierPath: 'verify/run-verify.mjs',
    scenario: 'driver-verification',
    properties: ['driver-exit-status'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-runner',
  });
  writeJson(path.join(repo, '.stackpowers', 'evidence.json'), receipt);
  // A non-receipt JSON in runs must never be mistaken for evidence.
  writeJson(path.join(repo, '.stackpowers', 'runs', 'r1', 'payload.json'), { verdict: 'PASS' });

  const fromSub = generateKetchupBrief({ repoDir: path.join(repo, 'src', 'nested') });
  assert.equal(fromSub.ok, true, JSON.stringify(fromSub));
  assert.equal(fromSub.receipt_path, '.stackpowers/evidence.json');
  assert.equal(fromSub.verdict, 'PASS', JSON.stringify(fromSub.receipt_issues));
  assert.equal(fromSub.receipt_fresh, true);

  const wt = path.join(makeTempDir('sp-v0312-wt-', { t }), 'wt');
  git(repo, ['worktree', 'add', '-q', '-b', 'feature-wt', wt]);
  t.after(() => {
    try { git(repo, ['worktree', 'remove', '--force', wt]); } catch { /* temp cleanup */ }
  });
  const fromWorktree = generateKetchupBrief({ repoDir: path.join(wt, 'src', 'nested') });
  assert.equal(fromWorktree.ok, true, JSON.stringify(fromWorktree));
  assert.equal(fromWorktree.receipt_path, '.stackpowers/evidence.json');
  assert.equal(fromWorktree.verdict, 'PASS', JSON.stringify(fromWorktree.receipt_issues));
  assert.equal(fromWorktree.receipt_fresh, true);

  // Linked worktree with a NEW commit must use the worktree's own HEAD and receipt, not the main checkout's.
  const mainHead = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(wt, 'src', 'nested', 'a.mjs'), 'export const wt = 2;\n', 'utf8');
  git(wt, ['add', 'src/nested/a.mjs']);
  git(wt, ['commit', '-q', '-m', 'feat: worktree commit']);
  const wtHead = git(wt, ['rev-parse', 'HEAD']);
  assert.notEqual(wtHead, mainHead);

  // Before creating a worktree receipt, main's inherited receipt is STALE against the worktree's new HEAD.
  const wtStale = generateKetchupBrief({ repoDir: path.join(wt, 'src', 'nested') });
  assert.equal(wtStale.ok, true, JSON.stringify(wtStale));
  assert.equal(wtStale.head_sha, wtHead);
  assert.equal(wtStale.verdict, 'STALE', JSON.stringify(wtStale));
  assert.equal(wtStale.receipt_fresh, false);

  // Once the worktree writes its own receipt for wtHead, ketchup prefers the worktree receipt over main's.
  fs.mkdirSync(path.join(wt, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.stackpowers', 'verify.log'), 'PASS\n', 'utf8');
  const wtReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    repoDir: wt,
    verifierId: 'run-verify.mjs',
    verifierPath: 'verify/run-verify.mjs',
    scenario: 'driver-verification',
    properties: ['driver-exit-status'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-runner',
  });
  writeJson(path.join(wt, '.stackpowers', 'receipt.json'), wtReceipt);
  const wtFresh = generateKetchupBrief({ repoDir: path.join(wt, 'src', 'nested') });
  assert.equal(wtFresh.ok, true, JSON.stringify(wtFresh));
  assert.equal(wtFresh.head_sha, wtHead);
  assert.equal(wtFresh.receipt_path, '.stackpowers/receipt.json');
  assert.equal(wtFresh.verdict, 'PASS', JSON.stringify(wtFresh.receipt_issues));
  assert.equal(wtFresh.receipt_fresh, true);

  // Negative control: an unrelated directory without a contract finds no receipt.
  const stray = makeTempDir('sp-v0312-stray-', { t });
  const none = generateKetchupBrief({ repoDir: stray });
  assert.equal(none.ok, true);
  assert.equal(none.receipt_path, null);
  assert.equal(none.verdict, 'UNVERIFIED');
});

test('v0.3.12-F8: command-form "node --test" drivers bind the script digest and pass the gate', (t) => {
  const driver = 'node --test tests/unit.test.mjs';
  const contract = buildContractFixture({ verification: { strategy: 'node test runner', driver, independent_required: true } });
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tests', 'unit.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('adds', () => assert.equal(1 + 1, 2));\n",
      'utf8',
    );
    writeJson(path.join(dir, 'contract.json'), contract);
  }, { t });

  // MCP path: the server passes command-form drivers as a verifySpec.
  const viaSpec = runVerifier({ repoDir: repo, contract, verifySpec: { command: 'node', args: ['--test', 'tests/unit.test.mjs'] } });
  assert.equal(viaSpec.verdict, 'PASS', JSON.stringify(viaSpec));
  assert.equal(viaSpec.receipt.command, driver);
  assert.equal(viaSpec.receipt.verifier.path, 'tests/unit.test.mjs');
  assert.equal(viaSpec.receipt.verifier.revision, computeFileSha256(path.join(repo, 'tests', 'unit.test.mjs')));
  const specGate = gate(contract, viaSpec.receipt, repo);
  assert.equal(specGate.verdict, 'PASS', JSON.stringify(specGate.violations));

  // CLI path: with no --driver, verify run falls back to the contract's command-form driver.
  const out = path.join(repo, '.stackpowers', 'receipt.json');
  const cli = runSp(['verify', 'run', '--contract', 'contract.json', '--repo', repo, '--out', out, '--json'], { cwd: repo });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  const cliReceipt = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(cliReceipt.command, driver);
  const cliGate = gate(contract, cliReceipt, repo);
  assert.equal(cliGate.verdict, 'PASS', JSON.stringify(cliGate.violations));

  // Direct programmatic preArgs path also binds the script digest and passes the gate.
  const viaPreArgs = runVerifier({ repoDir: repo, contract, driverPath: 'tests/unit.test.mjs', runtime: 'node', preArgs: ['--test'] });
  assert.equal(viaPreArgs.verdict, 'PASS', JSON.stringify(viaPreArgs));
  assert.equal(viaPreArgs.receipt.command, driver);
  assert.equal(gate(contract, viaPreArgs.receipt, repo).verdict, 'PASS');

  if (process.platform === 'win32') {
    const winTestContract = buildContractFixture({
      verification: { ...contract.verification, driver: 'node --test tests\\unit.test.mjs' },
    });
    const winTestGate = gate(winTestContract, viaPreArgs.receipt, repo);
    assert.equal(winTestGate.verdict, 'PASS', JSON.stringify(winTestGate.violations));
  }

  // Negative control: editing the test script after the run makes the receipt stale (E07).
  fs.appendFileSync(path.join(repo, 'tests', 'unit.test.mjs'), "test('more', () => {});\n", 'utf8');
  const stale = gate(contract, cliReceipt, repo);
  assert.equal(stale.verdict, 'FAIL');
  assert.ok(stale.violations.some((v) => v.code === 'E07_STALE_EVIDENCE' && v.field === 'verifier.revision'), JSON.stringify(stale.violations));
});
