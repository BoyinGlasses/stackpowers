import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { readTraceEvents } from '../tools/lib/trace/ledger.mjs';
import {
  computeExecutionWitness,
  resolveWitnessKey,
  verifyExecutionWitness,
} from '../tools/lib/witness.mjs';
import {
  buildContractFixture,
  makeTempDir,
  makeTempGitRepo,
  runCmd,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';

function git(cwd, args) {
  const res = runCmd('git', args, { cwd });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function seedSimpleRepo(dir) {
  fs.mkdirSync(path.join(dir, 'src', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'db'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const calc = () => 4;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'ui', 'panel.mjs'), 'export const render = () => "ok";\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'db', 'client.mjs'), 'export const query = () => [];\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { calc } from './src/app.mjs';",
      "import { render } from './src/ui/panel.mjs';",
      'assert.equal(calc(), 4);',
      'assert.equal(render(), "ok");',
      'console.log(JSON.stringify({ verdict: "PASS" }));',
    ].join('\n') + '\n',
    'utf8',
  );
}

test('mandatory execution_witness: createReceipt emits valid witness; missing/empty fails validateReceipt, CLI & evaluateGate with E31_MISSING_EXECUTION_WITNESS', (t) => {
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-witness-req',
    base_sha: head,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const logRel = '.stackpowers/runs/manual.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');

  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'verify.mjs',
    verifierPath: 'verify.mjs',
    scenario: 'smoke',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });

  assert.match(receipt.execution_witness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(validateReceipt(receipt, { baseDir: repo }).valid, true);
  assert.equal(evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // Missing, null, and whitespace-only execution_witness all fail with E31_MISSING_EXECUTION_WITNESS
  const { execution_witness: _stripped, ...withoutWitness } = receipt;
  for (const variant of [withoutWitness, { ...withoutWitness, execution_witness: null }, { ...withoutWitness, execution_witness: '   ' }]) {
    const val = validateReceipt(variant, { baseDir: repo });
    assert.equal(val.valid, false);
    assert.equal(val.pass_eligible, false);
    assert.ok(
      val.errors.some((e) => e.code === 'E31_MISSING_EXECUTION_WITNESS' && e.field === 'execution_witness'),
      `Expected E31_MISSING_EXECUTION_WITNESS, got ${JSON.stringify(val.errors)}`,
    );

    const gate = evaluateGate({ contract, receipt: variant, repoDir: repo, baseDir: repo });
    assert.equal(gate.verdict, 'FAIL');
    assert.equal(gate.exitCode, 1);
    assert.ok(
      gate.violations.some((v) => v.code === 'E31_MISSING_EXECUTION_WITNESS'),
      `Expected E31_MISSING_EXECUTION_WITNESS from evaluateGate, got ${JSON.stringify(gate.violations)}`,
    );
  }

  // CLI sp evidence validate also rejects missing execution_witness
  const missingReceiptPath = path.join(repo, '.stackpowers', 'runs', 'missing-witness.json');
  writeJson(missingReceiptPath, withoutWitness);
  const cliVal = runSp(['evidence', 'validate', '--receipt', missingReceiptPath, '--base-dir', repo, '--json']);
  assert.equal(cliVal.status, 1, cliVal.stdout || cliVal.stderr);
  assert.equal(cliVal.json?.valid, false);
  assert.ok(cliVal.json?.errors?.some((e) => e.code === 'E31_MISSING_EXECUTION_WITNESS'));

  // Tampered canonical field fails with E31_EXECUTION_WITNESS_MISMATCH
  const tampered = { ...receipt, command: 'node other.mjs' };
  const tamperedVal = validateReceipt(tampered, { baseDir: repo });
  assert.equal(tamperedVal.valid, false);
  assert.ok(tamperedVal.errors.some((e) => e.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
  const tamperedGate = evaluateGate({ contract, receipt: tampered, repoDir: repo, baseDir: repo });
  assert.equal(tamperedGate.verdict, 'FAIL');
  assert.ok(tamperedGate.violations.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
});

test('HMAC execution witness: env key, out-of-repo key file, default home key file, downgrade/wrong-key/tamper rejection & CLI E2E', (t) => {
  const sample = {
    contract_id: 'c-hmac',
    contract_revision: 2,
    artifact: { kind: 'git-commit', identity: 'a'.repeat(40) },
    command: 'node verify.mjs',
    exit_status: 0,
    blob_sha256: 'b'.repeat(64),
  };

  // 1. Portable sha256 mode when no HMAC key is configured
  const noKeyEnv = { SP_WITNESS_HOME: makeTempDir('sp-empty-home-', { t }) };
  const shaWitness = computeExecutionWitness(sample, { env: noKeyEnv });
  assert.match(shaWitness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: noKeyEnv }).valid, true);

  // 2. SP_WITNESS_KEY env mode
  const keyAEnv = { SP_WITNESS_KEY: 'session-secret-alpha', SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  const keyBEnv = { SP_WITNESS_KEY: 'session-secret-beta', SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  const hmacA = computeExecutionWitness(sample, { env: keyAEnv });
  assert.match(hmacA, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacA }, { env: keyAEnv }).valid, true);

  // Wrong key rejected
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacA }, { env: keyBEnv }).valid, false);
  // Missing key cannot verify an HMAC witness
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacA }, { env: noKeyEnv }).valid, false);
  // Downgrade attack: valid unkeyed sha256 witness MUST be rejected under active HMAC mode
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: keyAEnv }).valid, false);
  // Tampered field rejected under HMAC mode
  assert.equal(
    verifyExecutionWitness({ ...sample, exit_status: 1, execution_witness: hmacA }, { env: keyAEnv }).valid,
    false,
  );
  assert.equal(
    verifyExecutionWitness({ ...sample, blob_sha256: 'c'.repeat(64), execution_witness: hmacA }, { env: keyAEnv }).valid,
    false,
  );

  // 3. Out-of-repo key file via SP_WITNESS_KEY_FILE
  const keyDir = makeTempDir('sp-keyfile-', { t });
  const keyFile = path.join(keyDir, 'witness.key');
  fs.writeFileSync(keyFile, 'out-of-repo-secret-123\n', 'utf8');
  const fileEnv = { SP_WITNESS_KEY_FILE: keyFile, SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  const resolvedFile = resolveWitnessKey({ env: fileEnv });
  assert.equal(resolvedFile.source, 'key-file');
  assert.equal(resolvedFile.key, 'out-of-repo-secret-123');
  const hmacFile = computeExecutionWitness(sample, { env: fileEnv });
  assert.match(hmacFile, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacFile }, { env: fileEnv }).valid, true);

  // Explicit SP_WITNESS_KEY_FILE pointing to missing file fails closed
  const missingFileEnv = { SP_WITNESS_KEY_FILE: path.join(keyDir, 'missing.key'), SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  assert.throws(() => computeExecutionWitness(sample, { env: missingFileEnv }), /does not exist/);
  const missingVerify = verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: missingFileEnv });
  assert.equal(missingVerify.valid, false);
  assert.match(missingVerify.error || '', /does not exist/);

  // 4. Default out-of-repo user key file (<home>/.stackpowers/witness.key)
  const fakeHome = makeTempDir('sp-home-key-', { t });
  fs.mkdirSync(path.join(fakeHome, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.stackpowers', 'witness.key'), 'home-dir-secret-xyz\n', 'utf8');
  const homeEnv = { SP_WITNESS_HOME: fakeHome };
  const hmacHome = computeExecutionWitness(sample, { env: homeEnv });
  assert.match(hmacHome, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacHome }, { env: homeEnv }).valid, true);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: homeEnv }).valid, false);

  // 5. Real CLI E2E with SP_WITNESS_KEY: sp verify run -> sp gate evaluate PASS with matching key, FAIL with wrong/no key
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-hmac-cli',
    base_sha: head,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'hmac-receipt.json');
  writeJson(contractPath, contract);

  const verifyRun = runSp(
    ['verify', 'run', '--repo', repo, '--contract', contractPath, '--driver', 'verify.mjs', '--out', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: 'cli-hmac-secret-01' } },
  );
  assert.equal(verifyRun.status, 0, verifyRun.stderr || verifyRun.stdout);
  const persisted = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.match(persisted.execution_witness, /^hmac-sha256:[a-f0-9]{64}$/);

  const gatePass = runSp(
    ['gate', 'evaluate', '--repo', repo, '--contract', contractPath, '--receipt', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: 'cli-hmac-secret-01' } },
  );
  assert.equal(gatePass.status, 0, gatePass.stderr || gatePass.stdout);
  assert.equal(gatePass.json?.verdict, 'PASS');

  const gateWrongKey = runSp(
    ['gate', 'evaluate', '--repo', repo, '--contract', contractPath, '--receipt', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: 'wrong-hmac-secret-99' } },
  );
  assert.equal(gateWrongKey.status, 1, gateWrongKey.stdout || gateWrongKey.stderr);
  assert.equal(gateWrongKey.json?.verdict, 'FAIL');
  assert.ok(gateWrongKey.json?.violations?.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));

  const gateNoKey = runSp(
    ['gate', 'evaluate', '--repo', repo, '--contract', contractPath, '--receipt', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: '', SP_WITNESS_KEY_FILE: '', SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME } },
  );
  assert.equal(gateNoKey.status, 1, gateNoKey.stdout || gateNoKey.stderr);
  assert.equal(gateNoKey.json?.verdict, 'FAIL');
  assert.ok(gateNoKey.json?.violations?.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
});

test('E2E learned-invariant gate loop: sp learn add -> commit violating code -> sp verify run -> sp gate evaluate FAIL (E32_LEARNED_INVARIANT_VIOLATION + trace) -> fix -> re-verify -> PASS', (t) => {
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-learn-gate-e2e',
    base_sha: baseSha,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'receipt.json');
  writeJson(contractPath, contract);

  // 1. Add learned invariants via `sp learn add`
  const addPattern = runSp([
    'learn', 'add',
    '--repo', repo,
    '--kind', 'forbidden-pattern',
    '--id', 'no-eval',
    '--glob', 'src/**/*.mjs',
    '--pattern', '\\beval\\s*\\(',
    '--message', 'Forbid eval() in application source',
    '--positive-sample', 'const x = eval("2+2");',
    '--negative-sample', 'const x = evaluate("2+2");',
    '--json',
  ]);
  assert.equal(addPattern.status, 0, addPattern.stderr || addPattern.stdout);
  assert.equal(addPattern.json?.ok, true);

  const addLayer = runSp([
    'learn', 'add',
    '--repo', repo,
    '--kind', 'layer-boundary',
    '--id', 'ui-no-db',
    '--from-glob', 'src/ui/**',
    '--forbid-import', '../db/',
    '--message', 'UI layer must not import db directly',
    '--json',
  ]);
  assert.equal(addLayer.status, 0, addLayer.stderr || addLayer.stdout);
  assert.equal(addLayer.json?.ok, true);

  // 2. Commit code that passes verify.mjs yet violates both learned invariants
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const calc = () => eval("2+2");\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'src', 'ui', 'panel.mjs'),
    "import { query } from '../db/client.mjs';\nexport const render = () => (query() ? 'ok' : 'no');\n",
    'utf8',
  );
  git(repo, ['add', 'src/app.mjs', 'src/ui/panel.mjs']);
  git(repo, ['commit', '-m', 'feat: introduce violating code']);

  // 3. Run sp verify run -> produces fresh attested PASS receipt
  const verifyBad = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', contractPath,
    '--driver', 'verify.mjs',
    '--out', receiptPath,
    '--json',
  ]);
  assert.equal(verifyBad.status, 0, verifyBad.stderr || verifyBad.stdout);
  assert.equal(verifyBad.json?.verdict, 'PASS');

  // 4. sp gate evaluate MUST FAIL with E32_LEARNED_INVARIANT_VIOLATION + trace event
  const gateFail = runSp([
    'gate', 'evaluate',
    '--repo', repo,
    '--contract', contractPath,
    '--receipt', receiptPath,
    '--json',
  ]);
  assert.equal(gateFail.status, 1, gateFail.stdout || gateFail.stderr);
  assert.equal(gateFail.json?.verdict, 'FAIL');
  assert.equal(gateFail.json?.action_required, 'fix-learned-invariant-violations');
  assert.ok(
    gateFail.json?.violations?.some((v) => v.code === 'E32_LEARNED_INVARIANT_VIOLATION' && v.id === 'no-eval'),
    `Expected no-eval E32 violation: ${JSON.stringify(gateFail.json)}`,
  );
  assert.ok(
    gateFail.json?.violations?.some((v) => v.code === 'E32_LEARNED_INVARIANT_VIOLATION' && v.id === 'ui-no-db'),
    `Expected ui-no-db E32 violation: ${JSON.stringify(gateFail.json)}`,
  );

  const traces = readTraceEvents(repo);
  assert.ok(
    traces.some((e) => e.event_type === 'gate_evaluate' && e.decision === 'deny' && e.reason_code === 'E32_LEARNED_INVARIANT_VIOLATION'),
    `Expected E32_LEARNED_INVARIANT_VIOLATION trace event, got ${JSON.stringify(traces)}`,
  );

  // 5. Fix both violations, commit, re-verify, and confirm sp gate evaluate PASSES
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const calc = () => 2 + 2;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'ui', 'panel.mjs'), 'export const render = () => "ok";\n', 'utf8');
  git(repo, ['add', 'src/app.mjs', 'src/ui/panel.mjs']);
  git(repo, ['commit', '-m', 'fix: remove eval and ui->db import']);

  const verifyFixed = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', contractPath,
    '--driver', 'verify.mjs',
    '--out', receiptPath,
    '--json',
  ]);
  assert.equal(verifyFixed.status, 0, verifyFixed.stderr || verifyFixed.stdout);
  assert.equal(verifyFixed.json?.verdict, 'PASS');

  const gatePass = runSp([
    'gate', 'evaluate',
    '--repo', repo,
    '--contract', contractPath,
    '--receipt', receiptPath,
    '--json',
  ]);
  assert.equal(gatePass.status, 0, gatePass.stderr || gatePass.stdout);
  assert.equal(gatePass.json?.verdict, 'PASS');
  assert.deepEqual(gatePass.json?.violations, []);
});

test('malformed .stackpowers/invariants.json fails evaluateGate closed with E32_LEARNED_INVARIANT_VIOLATION', (t) => {
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-bad-invariants-json',
    base_sha: head,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const logRel = '.stackpowers/runs/ok.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'verify.mjs',
    verifierPath: 'verify.mjs',
    scenario: 'smoke',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });

  // Absent invariants.json -> PASS
  assert.equal(evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // Corrupted invariants.json -> FAIL closed with E32_LEARNED_INVARIANT_VIOLATION
  fs.writeFileSync(path.join(repo, '.stackpowers', 'invariants.json'), '{not-valid-json', 'utf8');
  const badGate = evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo });
  assert.equal(badGate.verdict, 'FAIL');
  assert.equal(badGate.exitCode, 1);
  assert.ok(
    badGate.violations.some((v) => v.code === 'E32_LEARNED_INVARIANT_VIOLATION' && v.rule_code === 'INVARIANT_INVALID_CONFIG'),
    JSON.stringify(badGate.violations),
  );
});
