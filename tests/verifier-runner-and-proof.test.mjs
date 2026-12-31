// Consolidated domain test suite: verifier-runner-and-proof.test.mjs
// Merged from: m2-verifier-runner.test.mjs, m-v032-proof.test.mjs, m-v034-driver.test.mjs, m-v0312-verifier-tools.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildContractFixture,
  copyRepoSubset,
  makeTempDir,
  makeTempGitRepo,
  readJson,
  runCmd,
  runSp,
  seedGateVerifier,
  writeJson,
} from './e2e/_helpers.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { computeFileSha256, isIgnorableUntrackedStateLine } from '../tools/lib/evidence/git-digest.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { checkVerifierDrift } from '../tools/lib/verifier/drift.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';

// ============================================================================
// Section: m2-verifier-runner.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

test('sp verify run executes isolated mini-app-csv driver with feature-map and writes schema-valid receipt', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-verify-csv-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.cpSync(path.join(REPO_ROOT, 'fixtures', 'mini-app-csv'), path.join(tmpDir, 'fixtures', 'mini-app-csv'), {
    recursive: true,
  });
  fs.cpSync(path.join(REPO_ROOT, 'tools'), path.join(tmpDir, 'tools'), { recursive: true });

  const driverPath = path.join(tmpDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
  const contractPath = path.join(tmpDir, 'fixtures', 'mini-app-csv', 'contract.json');
  const featureMapPath = path.join(tmpDir, 'fixtures', 'mini-app-csv', 'feature-map.json');
  const receiptPath = path.join(tmpDir, 'out', 'receipt.json');

  const res = runSp([
    'verify',
    'run',
    '--driver',
    driverPath,
    '--contract',
    contractPath,
    '--feature-map',
    featureMapPath,
    '--out',
    receiptPath,
    '--json',
  ]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.verdict, 'PASS');
  assert.equal(res.json.receipt_valid, true);
  assert.ok(fs.existsSync(receiptPath));
  assert.ok(fs.existsSync(res.json.log_path));
  assert.deepEqual(res.json.receipt.properties, ['csv-filter-export']);

  const valRes = runSp(['evidence', 'validate', '--receipt', receiptPath, '--base-dir', path.dirname(receiptPath), '--json']);
  assert.equal(valRes.status, 0, valRes.stdout);
  assert.equal(valRes.json.pass_eligible, true);
});

test('E06 & E19: negative control calibration passes when driver catches bad target and fails when uncaught', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-verify-neg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const good = path.join(tmpDir, 'good.mjs');
  const bad = path.join(tmpDir, 'bad.mjs');
  const hollowCtrl = path.join(tmpDir, 'hollow-ctrl.mjs');
  fs.writeFileSync(
    good,
    [
      "import assert from 'node:assert/strict';",
      'const target = process.argv[2];',
      'if (target) {',
      '  const mod = await import(new URL(target, import.meta.url).href);',
      '  assert.equal(mod.ok, true);',
      '}',
      'process.exit(0);',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(bad, 'export const ok = false;\n');
  fs.writeFileSync(hollowCtrl, 'export const ok = true;\n');

  const caughtRes = runSp([
    'verify',
    'run',
    '--driver',
    good,
    '--negative-control',
    bad,
    '--out',
    path.join(tmpDir, 'caught', 'receipt.json'),
    '--json',
  ]);
  assert.equal(caughtRes.status, 0, caughtRes.stdout);
  assert.equal(caughtRes.json.verdict, 'PASS');
  assert.equal(caughtRes.json.negative_control_caught, true);

  const uncaughtRes = runSp([
    'verify',
    'run',
    '--driver',
    good,
    '--negative-control',
    hollowCtrl,
    '--out',
    path.join(tmpDir, 'uncaught', 'receipt.json'),
    '--json',
  ]);
  assert.equal(uncaughtRes.status, 1, uncaughtRes.stdout);
  assert.equal(uncaughtRes.json.verdict, 'FAIL');
  assert.equal(uncaughtRes.json.negative_control_caught, false);

  // P0-3: Hollow always-PASS driver MUST fail calibration even when negative control exits 1 standalone
  const hollowDriver = path.join(tmpDir, 'hollow-driver.mjs');
  const standaloneFailNeg = path.join(tmpDir, 'standalone-fail-neg.mjs');
  fs.writeFileSync(hollowDriver, 'console.log(JSON.stringify({ verdict: "PASS" }));\n');
  fs.writeFileSync(standaloneFailNeg, 'process.exit(1);\n');
  const hollowRes = runSp([
    'verify',
    'run',
    '--driver',
    hollowDriver,
    '--negative-control',
    standaloneFailNeg,
    '--out',
    path.join(tmpDir, 'hollow', 'receipt.json'),
    '--json',
  ]);
  assert.equal(hollowRes.status, 1, hollowRes.stdout);
  assert.equal(hollowRes.json.verdict, 'FAIL');
  assert.equal(hollowRes.json.negative_control_caught, false);

  // Driver reading SP_NEGATIVE_CONTROL_PATH env var catches negative control via Mode A
  const envDriver = path.join(tmpDir, 'env-driver.mjs');
  fs.writeFileSync(
    envDriver,
    'if (process.env.SP_NEGATIVE_CONTROL_PATH) { console.log(JSON.stringify({ verdict: "FAIL" })); process.exit(1); }\nconsole.log(JSON.stringify({ verdict: "PASS" }));\n',
  );
  const envRes = runSp([
    'verify',
    'run',
    '--driver',
    envDriver,
    '--negative-control',
    standaloneFailNeg,
    '--out',
    path.join(tmpDir, 'env', 'receipt.json'),
    '--json',
  ]);
  assert.equal(envRes.status, 0, envRes.stdout);
  assert.equal(envRes.json.verdict, 'PASS');
  assert.equal(envRes.json.negative_control_caught, true);
});

test('E04: module-target driver using argv[2] + new URL(..., import.meta.url) catches known-bad module', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-verify-mod-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'src', 'parser.mjs'), 'export function parse(s) { return s.split(","); }\n');
  fs.writeFileSync(path.join(tmpDir, 'verify', 'known-bad.mjs'), 'export function parse() { return []; }\n');
  fs.writeFileSync(
    path.join(tmpDir, 'verify', 'driver.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "const target = process.argv[2] || '../src/parser.mjs';",
      "const mod = await import(new URL(target, import.meta.url).href);",
      "assert.deepEqual(mod.parse('a,b'), ['a', 'b']);",
      "console.log(JSON.stringify({ verdict: 'PASS' }));",
    ].join('\n'),
  );

  const res = runSp([
    'verify',
    'run',
    '--driver',
    'verify/driver.mjs',
    '--negative-control',
    'verify/known-bad.mjs',
    '--repo',
    tmpDir,
    '--json',
  ]);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.json.verdict, 'PASS');
  assert.equal(res.json.negative_control_caught, true);
});

test('E31 & missing driver: failing driver exits 1, INCONCLUSIVE/BLOCKED exits 2, missing driver exits 2', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-verify-e31-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const failDriver = path.join(tmpDir, 'fail.mjs');
  const incDriver = path.join(tmpDir, 'inconclusive.mjs');
  const blkDriver = path.join(tmpDir, 'blocked.mjs');
  fs.writeFileSync(failDriver, 'process.exit(1);\n');
  fs.writeFileSync(incDriver, "console.log(JSON.stringify({ verdict: 'INCONCLUSIVE' })); process.exit(0);\n");
  fs.writeFileSync(blkDriver, "console.log(JSON.stringify({ verdict: 'BLOCKED' })); process.exit(0);\n");

  const failRes = runSp(['verify', 'run', '--driver', failDriver, '--out', path.join(tmpDir, 'f', 'r.json'), '--json']);
  assert.equal(failRes.status, 1);
  assert.equal(failRes.json.verdict, 'FAIL');

  const incRes = runSp(['verify', 'run', '--driver', incDriver, '--out', path.join(tmpDir, 'i', 'r.json'), '--json']);
  assert.equal(incRes.status, 2);
  assert.equal(incRes.json.verdict, 'INCONCLUSIVE');

  const blkRes = runSp(['verify', 'run', '--driver', blkDriver, '--out', path.join(tmpDir, 'b', 'r.json'), '--json']);
  assert.equal(blkRes.status, 2);
  assert.equal(blkRes.json.verdict, 'BLOCKED');

  const missingRes = runSp(['verify', 'run', '--driver', path.join(tmpDir, 'does-not-exist.mjs'), '--json']);
  assert.equal(missingRes.status, 2);
  assert.equal(missingRes.json.verdict, 'BLOCKED');
  assert.match(missingRes.json.error, /not found/i);
});

test('B1: relative --driver and --negative-control resolve strictly against --repo without process.cwd() fallback', (t) => {
  const cwdWithDriver = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-b1-cwd-'));
  const repoWithoutDriver = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-b1-repo-'));
  t.after(() => {
    fs.rmSync(cwdWithDriver, { recursive: true, force: true });
    fs.rmSync(repoWithoutDriver, { recursive: true, force: true });
  });

  const markerPath = path.join(cwdWithDriver, 'executed.marker');
  fs.mkdirSync(path.join(cwdWithDriver, 'verify'), { recursive: true });
  fs.writeFileSync(
    path.join(cwdWithDriver, 'verify', 'run.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(markerPath)}, 'ran'); console.log(JSON.stringify({ verdict: 'PASS' }));\n`,
  );
  fs.writeFileSync(path.join(cwdWithDriver, 'verify', 'neg.mjs'), 'process.exit(1);\n');

  const driverRes = runSp(
    ['verify', 'run', '--driver', 'verify/run.mjs', '--repo', repoWithoutDriver, '--json'],
    cwdWithDriver,
  );
  assert.equal(driverRes.status, 2, driverRes.stdout);
  assert.equal(driverRes.json.verdict, 'BLOCKED');
  assert.match(driverRes.json.error, /Driver file not found/i);
  assert.equal(fs.existsSync(markerPath), false);

  fs.mkdirSync(path.join(repoWithoutDriver, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(repoWithoutDriver, 'verify', 'run.mjs'), 'process.exit(0);\n');
  const negRes = runSp(
    [
      'verify',
      'run',
      '--driver',
      'verify/run.mjs',
      '--negative-control',
      'verify/neg.mjs',
      '--repo',
      repoWithoutDriver,
      '--json',
    ],
    cwdWithDriver,
  );
  assert.equal(negRes.status, 2, negRes.stdout);
  assert.equal(negRes.json.verdict, 'BLOCKED');
  assert.match(negRes.json.error, /Negative control file not found/i);
});
}

// ============================================================================
// Section: m-v032-proof.test.mjs
// ============================================================================
{
test('E07: only the exact untracked swarm dispatch ledger is control-plane state', () => {
  const ledger = '.stackpowers/runs/dispatch-ledger.jsonl';
  assert.equal(isIgnorableUntrackedStateLine('?? ' + ledger), true);
  for (const line of [
    ' M ' + ledger, 'M  ' + ledger, 'A  ' + ledger, ' D ' + ledger,
    '?? .stackpowers/runs/unrelated.jsonl', '?? nested/' + ledger,
    '?? .stackpowers/runs/../runs/dispatch-ledger.jsonl',
    '?? .stackpowers/runs/Dispatch-Ledger.jsonl', '?? ' + ledger + '.jsonl',
  ]) {
    assert.equal(isIgnorableUntrackedStateLine(line), false, line);
  }
});

function feature(id, command, args = []) {
  return { id, driver: { command, runtime: 'node', args } };
}

function drivers(t) {
  const repoDir = makeTempDir('sp-proof-', { t });
  fs.writeFileSync(path.join(repoDir, 'csv.mjs'), 'console.log(JSON.stringify({verdict:"PASS",properties:["csv"]}));\n');
  fs.writeFileSync(path.join(repoDir, 'report.mjs'), 'console.log(JSON.stringify({verdict:"FAIL"})); process.exitCode = 1;\n');
  return repoDir;
}

for (const first of ['csv', 'report']) {
  test('E06: different feature drivers cannot produce one receipt, first=' + first, (t) => {
    const repoDir = drivers(t);
    const features = [feature('csv', 'csv.mjs'), feature('report', 'report.mjs')];
    if (first === 'report') features.reverse();
    const map = path.join(repoDir, 'feature-map.json');
    const out = path.join(repoDir, 'receipt.json');
    writeJson(map, { features });
    const res = runSp(['verify', 'run', '--repo', repoDir, '--feature-map', map, '--out', out, '--json']);
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.equal(res.json.verdict, 'BLOCKED');
    assert.deepEqual(res.json.uncovered_features.sort(), ['csv', 'report']);
    assert.equal(fs.existsSync(out), false);
  });
}

test('E06: real single drivers preserve their own positive and negative results', (t) => {
  const repoDir = drivers(t);
  const run = (id) => runVerifier({ repoDir, featureMap: { features: [feature(id, id + '.mjs')] } });
  const good = run('csv');
  assert.equal(good.verdict, 'PASS');
  assert.deepEqual(good.receipt.properties, ['csv']);
  assert.equal(run('report').verdict, 'FAIL');
});

test('E06: an override, a different invocation or a missing mapping cannot imply coverage', (t) => {
  const repoDir = drivers(t);
  const csv = feature('csv', 'csv.mjs');
  const report = feature('report', 'report.mjs');
  for (const [features, options] of [
    [[csv, report], { driverPath: 'csv.mjs' }],
    [[report], { driverPath: 'csv.mjs' }],
    [[csv, feature('report', 'csv.mjs', ['report'])], {}],
    [[csv, { id: 'report' }], {}],
    [[{ id: 'csv', verifier_recipe: 'node csv.mjs' }, { id: 'report', verifier_recipe: 'node report.mjs' }], {}],
  ]) {
    const res = runVerifier({ repoDir, featureMap: { features }, ...options });
    assert.equal(res.verdict, 'BLOCKED', JSON.stringify({ features, options }));
    assert.equal(res.receipt, undefined);
  }
});

test('E06: shared driver must observe every requested property before aggregate PASS', (t) => {
  const repoDir = drivers(t);
  const featureMap = { features: [feature('csv', 'csv.mjs'), feature('report', './csv.mjs')] };
  const partial = runVerifier({ repoDir, featureMap });
  assert.equal(partial.verdict, 'INCONCLUSIVE');
  assert.deepEqual(partial.uncovered_features, ['report']);
  assert.deepEqual(partial.receipt.properties, ['csv']);
  assert.equal(partial.receipt.verdict, 'INCONCLUSIVE');

  fs.writeFileSync(path.join(repoDir, 'csv.mjs'), 'console.log(JSON.stringify({verdict:"PASS",properties:["csv","report"]}));\n');
  const complete = runVerifier({ repoDir, featureMap });
  assert.equal(complete.verdict, 'PASS');
  assert.deepEqual(complete.receipt.properties, ['csv', 'report']);
});

test('E06: single recipe honors the requested CSV variant and fails on actual corrupted output', (t) => {
  const dir = makeTempDir('sp-proof-csv-', { t });
  copyRepoSubset(dir, ['fixtures/mini-app-csv', 'tools']);
  const repoDir = path.join(dir, 'fixtures', 'mini-app-csv');
  const features = [{ id: 'csv', verifier_recipe: 'node verify/run-verify.mjs --variant known-bad --json' }];
  const res = runVerifier({ repoDir, featureMap: { features } });
  assert.equal(res.verdict, 'FAIL');
  assert.equal(res.driver_exit_status, 1);
  assert.match(fs.readFileSync(res.log_path, 'utf8'), /CLI CSV mismatch/);
});

test('E07: a commit claim needs a candidate HEAD even with independent equivalence', (t) => {
  const repoDir = drivers(t);
  const receipt = runVerifier({ repoDir, driverPath: 'csv.mjs' }).receipt;
  assert.equal(receipt.artifact.kind, 'working-tree');
  assert.equal(checkFreshness({ receipt, repoDir }).fresh, true, 'non-Git proof');

  const headSha = 'a'.repeat(40);
  const bound = { ...receipt, artifact: { kind: 'git-commit', identity: headSha } };
  const current = { receipt: bound, headSha, verifierPath: path.join(repoDir, 'csv.mjs') };
  assert.equal(checkFreshness(current).fresh, true, 'independently supplied SHA and verifier');
  assert.equal(checkFreshness({ ...current, headSha: 'b'.repeat(40) }).fresh, false);

  const receiptPath = path.join(repoDir, 'receipt.json');
  for (const equivalence_justification of [undefined, { reason: 'Docs only', approved_by: 'reviewer' }]) {
    writeJson(receiptPath, { ...bound, equivalence_justification });
    const res = runSp(['evidence', 'check-freshness', '--repo', repoDir, '--receipt', receiptPath, '--json']);
    assert.equal(res.status, 1, res.stderr || res.stdout);
    assert.equal(res.json.fresh, false);
    assert.ok(res.json.mismatches.some((m) => m.field === 'artifact.head'));
  }
});

function committedProof(t) {
  // The verifier is deliberately ignored: a dirty-tree rejection must not mask driver drift.
  const repoDir = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '*.mjs\n');
    for (const name of ['verify.mjs', 'twin.mjs']) {
      fs.writeFileSync(path.join(dir, name), 'console.log(JSON.stringify({verdict:"PASS"}));\n');
    }
  }, { t });
  const contract = buildContractFixture({ verification: { strategy: 'cli', driver: 'verify.mjs' } });
  const result = runVerifier({ repoDir, contract, driverPath: 'verify.mjs' });
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.receipt.artifact.kind, 'git-commit');
  const proof = { repoDir, receipt: result.receipt, contract };
  assert.equal(checkFreshness(proof).fresh, true);
  return proof;
}

test('E07: gate and freshness check the declared verifier bytes, with no optional flags', (t) => {
  const proof = committedProof(t);
  const { repoDir, receipt, contract } = proof;
  const receiptPath = path.join(repoDir, '.stackpowers', 'receipt.json');
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  writeJson(receiptPath, receipt);
  writeJson(contractPath, contract);
  const gate = () => runSp(['gate', 'evaluate', '--contract', contractPath, '--repo', repoDir, '--receipt', receiptPath, '--json']);
  assert.equal(gate().json.verdict, 'PASS');
  const verifierPath = path.join(repoDir, 'verify.mjs');
  fs.appendFileSync(verifierPath, 'process.exitCode = 1;\n');
  assert.equal(checkFreshness({ ...proof, verifierPath }).fresh, false, 'explicit path control');
  const res = gate();
  assert.equal(res.status, 1, res.stderr || res.stdout);
  assert.ok(res.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE' && v.field === 'verifier.revision'));
  assert.equal(checkFreshness({ ...proof, verifierRevision: receipt.verifier.revision }).fresh, false);
});

test('E07: missing declared files cannot be justified, defaulted or overridden', (t) => {
  const proof = committedProof(t);
  const verifierPath = path.join(proof.repoDir, 'verify.mjs');
  fs.unlinkSync(verifierPath);
  proof.receipt.equivalence_justification = { reason: 'Docs only', approved_by: 'reviewer' };
  for (const opts of [{}, { verifierPath }, { verifierRevision: proof.receipt.verifier.revision }]) {
    const res = checkFreshness({ ...proof, ...opts });
    assert.equal(res.fresh, false, JSON.stringify(opts));
    assert.ok(res.mismatches.some((m) => m.field === 'verifier.path'));
  }
  fs.mkdirSync(verifierPath);
  assert.equal(checkFreshness({ ...proof, verifierPath }).fresh, false, 'directory is not a verifier');
});

test('E07: equal bytes from a different driver or contract are not the same proof', (t) => {
  const proof = committedProof(t);
  const { contract, repoDir } = proof;
  const declared = (driver) => ({ ...contract, verification: { strategy: 'cli', driver } });
  assert.equal(checkFreshness({ ...proof, contract: { ...contract, id: 'other' } }).fresh, false);
  assert.equal(checkFreshness({ ...proof, contract: declared('node ./verify.mjs') }).fresh, true);
  assert.equal(checkFreshness({ ...proof, contract: declared('twin.mjs') }).fresh, false);
  assert.equal(checkFreshness({ ...proof, verifierPath: path.join(repoDir, 'twin.mjs') }).fresh, false);
  assert.equal(checkFreshness({ ...proof, verifierPath: path.join(repoDir, 'missing.mjs') }).fresh, false);
});

test('E07: file command arguments must match in both directions, including no arguments', (t) => {
  const { repoDir, contract, receipt } = committedProof(t);
  const plain = { ...contract, verification: { strategy: 'cli', driver: 'node verify.mjs' } };
  const list = { ...plain, verification: { ...plain.verification, driver: 'node verify.mjs --list' } };
  const result = runVerifier({ repoDir, contract: list, driverPath: 'verify.mjs', driverArgs: ['--list'] });
  assert.equal(result.verdict, 'PASS');
  assert.deepEqual(result.receipt.verifier, receipt.verifier);
  assert.equal(result.receipt.command, receipt.command + ' --list');
  assert.equal(checkFreshness({ repoDir, contract: plain, receipt }).fresh, true);
  assert.equal(checkFreshness({ repoDir, contract: list, receipt: result.receipt }).fresh, true);
  assert.equal(checkFreshness({ repoDir, contract: list, receipt }).fresh, false, 'missing argument');

  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repoDir, '.stackpowers', 'receipt.json');
  writeJson(contractPath, plain);
  writeJson(receiptPath, result.receipt);
  const gate = runSp(['gate', 'evaluate', '--contract', contractPath, '--repo', repoDir, '--receipt', receiptPath, '--json']);
  assert.equal(gate.status, 1, gate.stderr || gate.stdout);
  assert.ok(gate.json.violations.some((v) => v.code === 'E07_STALE_EVIDENCE' && v.field === 'verifier.command'));
});

test('E07: file command binds executable and script while allowing a leading dot slash', (t) => {
  const { repoDir, contract, receipt } = committedProof(t);
  const fresh = (command) => checkFreshness({
    repoDir,
    contract: { ...contract, verification: { strategy: 'cli', driver: 'node verify.mjs' } },
    receipt: { ...receipt, command },
  }).fresh;
  assert.equal(fresh('node ./verify.mjs'), true);
  assert.equal(fresh('python verify.mjs'), false);
  assert.equal(fresh('node twin.mjs'), false);
  assert.equal(fresh('node --test verify.mjs'), false);
});

test('E07: node --test must recheck the exact declared test file even for older receipts', (t) => {
  const { repoDir, receipt, contract } = committedProof(t);
  const driver = 'node --test verify.mjs';
  const res = runCmd(process.execPath, ['--test', 'verify.mjs'], { cwd: repoDir });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  // Before path metadata was added a receipt could only bind a test by command + digest.
  const { id, revision } = receipt.verifier;
  const freshness = (command) => checkFreshness({
    repoDir,
    contract: { ...contract, verification: { strategy: 'cli', driver: command } },
    receipt: { ...receipt, command, verifier: { id, revision } },
  });
  assert.equal(freshness(driver).fresh, true);
  fs.appendFileSync(path.join(repoDir, 'verify.mjs'), 'process.exitCode = 1;\n');
  assert.equal(freshness(driver).fresh, false, 'matching command cannot excuse changed test bytes');
  fs.unlinkSync(path.join(repoDir, 'verify.mjs'));
  assert.equal(freshness(driver).fresh, false, 'missing test');
  assert.equal(freshness('node --test twin.mjs missing.mjs').fresh, false, 'one digest cannot cover two test files');
});
}

// ============================================================================
// Section: m-v034-driver.test.mjs
// ============================================================================
{
test('E06: real CSV drivers prove only their own invocation in either map order', (t) => {
  const dir = makeTempDir('sp-csv-coverage-', { t });
  copyRepoSubset(dir, ['fixtures/mini-app-csv', 'tools']);
  const contract = readJson(path.join(dir, 'fixtures/mini-app-csv/contract.json'));
  const map = path.join(dir, 'map.json');
  const features = ['positive', 'false-green'].map((variant) => ({
    id: 'csv-' + variant, driver: { command: variant + '.mjs', runtime: 'node' },
  }));

  for (const { id, driver } of features) {
    const variant = path.basename(driver.command, '.mjs');
    fs.writeFileSync(path.join(dir, driver.command), [
      "import { verifyVariant } from './fixtures/mini-app-csv/verify/run-verify.mjs';",
      'const result = verifyVariant({ variant: ' + JSON.stringify(variant) + ' });',
      'console.log(JSON.stringify(result));',
      'process.exitCode = result.exitCode;',
    ].join('\n'));
    writeJson(map, { features: [{ id, driver }] });
    const spec = path.join(dir, id + '.json');
    writeJson(spec, { ...contract, id, verification: { ...contract.verification, driver: driver.command } });
    const out = path.join(dir, '.stackpowers', id, 'receipt.json');
    const context = ['--repo', dir, '--contract', spec, '--json'];
    const res = runSp(['verify', 'run', '--feature-map', map, '--out', out, ...context]);
    const good = variant === 'positive';
    assert.equal(res.status, good ? 0 : 1, res.stderr || res.stdout);
    assert.equal(res.json.driver_exit_status, res.status);
    const receipt = readJson(out);
    assert.deepEqual(receipt.properties, [id]);
    assert.equal(receipt.verifier.id, driver.command);
    assert.equal(receipt.verdict, good ? 'PASS' : 'FAIL');
    const actual = path.join(dir, '.stackpowers/runs/mini-app-csv-' + variant);
    const bytes = fs.readFileSync(path.join(actual, 'filtered.csv'), 'utf8');
    const empty = fs.readFileSync(path.join(actual, 'empty.csv'), 'utf8');
    if (good) {
      assert.equal(bytes, 'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\nCara,"comma,here",3\n');
      assert.equal(empty, 'id,name\n');
    } else {
      const log = fs.readFileSync(path.join(actual, 'verify.log'), 'utf8');
      assert.match(log, /unitTestPassed=true\ncliPassed=false\nscopeClean=true/);
      assert.match(log, /cliDetail=CLI CSV mismatch/);
      assert.match(bytes, /1,Alice, Jr\.,Says "hi"\nline2,core/);
      assert.match(bytes, /2,Bob,plain,ops/);
      assert.equal(empty, bytes);
    }
    const gate = runSp(['gate', 'evaluate', '--receipt', out, ...context]);
    assert.equal(gate.status, res.status, gate.stderr || gate.stdout);
    assert.equal(gate.json.verdict, receipt.verdict);
    if (!good) assert.equal(gate.json.violations[0].code, 'RECEIPT_FAIL');
  }

  for (const order of [features, [...features].reverse()]) {
    writeJson(map, { features: order });
    const out = path.join(dir, '.stackpowers', 'combined.json');
    const res = runSp(['verify', 'run', '--repo', dir, '--feature-map', map, '--out', out, '--json']);
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.equal(res.json.verdict, 'BLOCKED');
    assert.equal(res.json.code, 'E06_UNRESOLVED_DRIVER');
    assert.deepEqual(res.json.uncovered_features, order.map(({ id }) => id));
    assert.equal(res.json.receipt, undefined);
    assert.equal(fs.existsSync(out), false);
  }
});

for (const [reason, negative] of [
  ['setup error', 'throw new Error("cannot load CSV fixture");'],
  ['unexplained exit', 'process.exit(1);'],
  ['conflicting PASS', 'console.log(JSON.stringify({ verdict: "PASS" })); process.exit(1);'],
  ['blocked setup', 'console.log(JSON.stringify({ verdict: "BLOCKED" })); process.exit(2);'],
]) {
  test('E19/E31: a negative control cannot calibrate on ' + reason, (t) => {
    const dir = makeTempDir('sp-csv-calibration-', { t });
    fs.writeFileSync(path.join(dir, 'bad.csv'), 'name,id\nAlice, Jr.,1\n');
    fs.writeFileSync(path.join(dir, 'driver.mjs'), [
      'if (process.env.SP_NEGATIVE_CONTROL_PATH) { ' + negative + ' }',
      'console.log(JSON.stringify({ verdict: "PASS" }));',
    ].join('\n'));
    const res = runSp(['verify', 'run', '--repo', dir, '--driver', 'driver.mjs',
      '--negative-control', 'bad.csv', '--json']);
    assert.equal(res.json.driver_exit_status, 0);
    assert.equal(res.json.negative_control_caught, false);
    assert.equal(res.status, 2);
    assert.equal(res.json.verdict, reason === 'blocked setup' ? 'BLOCKED' : 'INCONCLUSIVE');
    assert.equal(res.json.receipt.verdict, res.json.verdict);
  });
}

test('E19: retain the real negative observation, not just the exit code', (t) => {
  const dir = makeTempDir('sp-csv-rejection-', { t });
  copyRepoSubset(dir, ['fixtures/mini-app-csv', 'tools']);
  fs.writeFileSync(path.join(dir, 'driver.mjs'), [
    "import { verifyVariant } from './fixtures/mini-app-csv/verify/run-verify.mjs';",
    "const variant = process.env.SP_NEGATIVE_CONTROL_PATH ? 'false-green' : 'positive';",
    'const result = verifyVariant({ variant });',
    'console.log(JSON.stringify(result));',
    'process.exitCode = result.exitCode;',
  ].join('\n'));
  const res = runSp(['verify', 'run', '--repo', dir, '--driver', 'driver.mjs',
    '--negative-control', 'fixtures/mini-app-csv/variants/false-green/bin/csv-export.mjs', '--json']);
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(res.json.negative_control_caught, true);
  assert.match(fs.readFileSync(res.json.log_path, 'utf8'), /negative_observed=unit=true, cli=false, scopeClean=true .*CLI CSV mismatch/);
});

test('E06: malformed arguments must not silently run the positive CSV variant', (t) => {
  const dir = makeTempDir('sp-csv-args-', { t });
  copyRepoSubset(dir, ['fixtures/mini-app-csv', 'tools']);
  const command = 'fixtures/mini-app-csv/verify/run-verify.mjs';
  const map = path.join(dir, 'map.json');
  writeJson(map, { features: [{ id: 'csv', driver: { command, args: '--variant false-green' } }] });
  const res = runSp(['verify', 'run', '--repo', dir, '--feature-map', map, '--json']);
  assert.equal(res.status, 2);
  assert.equal(res.json.verdict, 'BLOCKED');
  assert.equal(res.json.code, 'E06_UNRESOLVED_DRIVER');
  assert.equal(res.json.receipt, undefined);
  assert.equal(fs.existsSync(path.join(dir, '.stackpowers/runs/mini-app-csv-positive')), false);
});

test('E06: keep reported properties and do not manufacture a real-product claim', (t) => {
  const dir = makeTempDir('sp-driver-claims-', { t });
  const driver = path.join(dir, 'driver.mjs');
  const map = path.join(dir, 'map.json');
  writeJson(map, { features: [{ id: 'csv', driver: { command: 'driver.mjs' } }] });
  const run = (...args) => runSp(['verify', 'run', '--repo', dir, '--driver', driver, '--json', ...args]);
  fs.writeFileSync(driver, 'console.log(JSON.stringify({verdict:"PASS", properties:["column-order"]}));');
  assert.deepEqual(run().json.receipt.properties, ['column-order']);
  const partial = run('--feature-map', map);
  assert.equal(partial.status, 2);
  assert.deepEqual(partial.json.uncovered_features, ['csv']);
  assert.ok(!partial.json.receipt.properties.includes('real-product-path'));
  fs.writeFileSync(driver, 'console.log(JSON.stringify({verdict:"BLOCKED"})); process.exitCode=2;');
  const blocked = run('--feature-map', map);
  assert.equal(blocked.status, 2);
  assert.deepEqual(blocked.json.uncovered_features, ['csv']);
  assert.ok(!blocked.json.receipt.properties.includes('csv'));
});

test('E06: empty or duplicate map entries cannot imply complete coverage', (t) => {
  const dir = makeTempDir('sp-empty-map-', { t });
  const map = path.join(dir, 'map.json');
  const csv = { id: 'csv', verifier_recipe: 'node driver.mjs' };
  fs.writeFileSync(path.join(dir, 'driver.mjs'), 'console.log(JSON.stringify({verdict:"PASS", properties:["csv"]}));');
  for (const features of [[], [csv, csv], [{ ...csv, id: ' ' }]]) {
    writeJson(map, { features });
    const res = runSp(['verify', 'run', '--repo', dir, '--driver', 'driver.mjs', '--feature-map', map, '--json']);
    assert.equal(res.status, 2, res.stderr || res.stdout);
    assert.equal(res.json.code, 'E06_UNRESOLVED_DRIVER');
    assert.equal(res.json.receipt, undefined);
  }
});

test('E06: an out-of-tree driver with the same suffix cannot replace the mapped file', (t) => {
  const dir = makeTempDir('sp-driver-path-', { t });
  const expected = path.join(dir, 'project/verify/driver.mjs');
  const other = path.join(dir, 'other/verify/driver.mjs');
  const marker = path.join(dir, 'other-ran');
  for (const file of [expected, other]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(expected, 'console.log(JSON.stringify({verdict:"PASS"}));');
  fs.writeFileSync(other, 'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "ran");');
  for (const location of ['project', 'project/.stackpowers']) {
    const map = path.join(dir, location, 'feature-map.json');
    writeJson(map, { features: [{ id: 'csv', verifier_recipe: 'node verify/driver.mjs' }] });
    const run = (...args) => runSp(['verify', 'run', '--feature-map', map, '--out',
      path.join(dir, 'run', 'receipt.json'), '--json', ...args], { cwd: path.join(dir, 'other') });
    const replaced = run('--driver', other);
    assert.equal(replaced.status, 2);
    assert.equal(replaced.json.code, 'E06_UNRESOLVED_DRIVER');
    assert.equal(fs.existsSync(marker), false);
    for (const res of [run('--driver', expected), run()]) {
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.deepEqual(res.json.receipt.properties, ['csv']);
      assert.equal(fs.existsSync(marker), false);
    }
  }
});

test('E06: a joined CSV argument cannot satisfy the split variant command at the gate', (t) => {
  const dir = makeTempDir('sp-csv-argv-', { t });
  copyRepoSubset(dir, ['fixtures/mini-app-csv', 'tools']);
  // Contracts and receipts spell driver paths with POSIX separators on every platform.
  const command = 'fixtures/mini-app-csv/verify/run-verify.mjs';
  const spec = readJson(path.join(dir, 'fixtures/mini-app-csv/contract.json'));
  const contract = path.join(dir, 'contract.json');
  const map = path.join(dir, 'map.json');
  const context = ['--repo', dir, '--contract', contract, '--json'];
  const run = (variant, args) => {
    const out = path.join(dir, '.stackpowers', variant, 'receipt.json');
    writeJson(map, { features: [{ id: 'csv', driver: { command, args } }] });
    const result = runSp(['verify', 'run', '--feature-map', map, '--out', out, ...context]);
    const gate = runSp(['gate', 'evaluate', '--receipt', out, ...context]);
    return { result, gate, receipt: readJson(out) };
  };

  spec.verification.driver = 'node ' + command + ' --json --variant false-green';
  writeJson(contract, spec);
  const split = run('split', ['--json', '--variant', 'false-green']);
  assert.equal(split.result.status, 1);
  assert.equal(split.receipt.command, spec.verification.driver);
  assert.equal(split.gate.json.violations[0].code, 'RECEIPT_FAIL');
  assert.match(fs.readFileSync(split.result.json.log_path, 'utf8'), /CLI CSV mismatch/);

  const joined = run('joined', ['--json', '--variant false-green']);
  assert.equal(joined.result.json.driver_exit_status, 0);
  assert.equal(joined.gate.status, 1, 'different argv must not authorize the failing variant');
  assert.ok(joined.gate.json.violations.some((v) => v.field === 'verifier.command'));
  assert.notEqual(joined.receipt.command, split.receipt.command);

  spec.verification.driver = 'node ' + command + ' --json --variant positive --log-dir "CSV mẫu"';
  writeJson(contract, spec);
  const quoted = run('quoted', ['--json', '--variant', 'positive', '--log-dir', 'CSV mẫu']);
  assert.equal(quoted.result.status, 0, quoted.result.stderr || quoted.result.stdout);
  assert.equal(quoted.receipt.command, spec.verification.driver);
  assert.equal(quoted.gate.status, 0, quoted.gate.stderr || quoted.gate.stdout);
  assert.equal(fs.readFileSync(path.join(dir, 'CSV mẫu', 'empty.csv'), 'utf8'), 'id,name\n');
});

test('E06: structured map arguments must be strings, never coerced', (t) => {
  const dir = makeTempDir('sp-mapped-argv-', { t });
  const map = path.join(dir, 'map.json');
  fs.writeFileSync(path.join(dir, 'check.mjs'), 'console.log(JSON.stringify({verdict:"PASS"}));');
  for (const arg of [['--variant', 'false-green'], { variant: 'false-green' }, 1, false, null]) {
    writeJson(map, { features: [{ id: 'csv', driver: { command: 'check.mjs', args: ['--json', arg] } }] });
    const res = runSp(['verify', 'run', '--repo', dir, '--feature-map', map, '--json']);
    assert.equal(res.status, 2, JSON.stringify(arg));
    assert.equal(res.json.code, 'E06_UNRESOLVED_DRIVER');
    assert.equal(res.json.receipt, undefined);
  }
});

test('E19: nested drivers read the same CSV control via argv and environment', (t) => {
  const dir = makeTempDir('sp-control-argv-', { t });
  fs.mkdirSync(path.join(dir, 'verify'));
  fs.mkdirSync(path.join(dir, 'fixtures'));
  fs.writeFileSync(path.join(dir, 'fixtures/good.csv'), 'id,name\n1,Alice\n');
  fs.writeFileSync(path.join(dir, 'fixtures/bad.csv'), 'id,name\n1,Alice, Jr.\n');
  fs.writeFileSync(path.join(dir, 'verify/check.mjs'), [
    "import fs from 'node:fs';",
    "import assert from 'node:assert/strict';",
    "const target = process.argv[2] || 'fixtures/good.csv';",
    "assert.ok(fs.existsSync(target), 'missing fixture');",
    "const data = fs.readFileSync(target, 'utf8');",
    "fs.writeFileSync('actual.json', JSON.stringify({ target, env: process.env.SP_NEGATIVE_CONTROL_PATH, data }));",
    "assert.equal(data, 'id,name\\n1,Alice\\n', 'CSV mismatch');",
    "console.log(JSON.stringify({verdict:'PASS'}));",
  ].join('\n'));
  const verify = (target) => runSp(['verify', 'run', '--repo', dir, '--driver', 'verify/check.mjs',
    '--negative-control', target, '--json']);
  for (const [name, caught] of [['good.csv', false], ['bad.csv', true]]) {
    const res = verify('fixtures/' + name);
    assert.equal(res.json.negative_control_caught, caught, name);
    assert.equal(res.status, caught ? 0 : 1);
    const target = fs.realpathSync(path.join(dir, 'fixtures', name));
    assert.deepEqual(readJson(path.join(dir, 'actual.json')), { target, env: target, data: fs.readFileSync(target, 'utf8') });
  }
  const outside = path.join(makeTempDir('sp-other-project-', { t }), 'other.csv');
  fs.writeFileSync(outside, 'id,name\n1,Other\n');
  for (const target of ['fixtures/missing.csv', 'fixtures', outside]) {
    const res = verify(target);
    assert.equal(res.status, 2);
    assert.equal(res.json.negative_control_caught, false);
  }
});

test('E19: a generic prerequisite assertion is not a measured discrepancy', (t) => {
  const dir = makeTempDir('sp-control-prerequisite-', { t });
  fs.writeFileSync(path.join(dir, 'data.csv'), 'id,name\n');
  fs.writeFileSync(path.join(dir, 'check.mjs'), [
    "import assert from 'node:assert/strict';",
    "if (process.argv[2]) assert.ok(false, 'fixture setup failed');",
    "console.log(JSON.stringify({verdict:'PASS'}));",
  ].join('\n'));
  const res = runSp(['verify', 'run', '--repo', dir, '--driver', 'check.mjs', '--negative-control', 'data.csv', '--json']);
  assert.equal(res.json.negative_control_caught, false);
  assert.equal(res.json.verdict, 'INCONCLUSIVE');
});

test('E19: a control no longer present after the positive run blocks calibration', (t) => {
  const dir = makeTempDir('sp-control-removed-', { t });
  fs.writeFileSync(path.join(dir, 'input.csv'), 'id,name\n');
  fs.writeFileSync(path.join(dir, 'check.mjs'), [
    "import fs from 'node:fs';",
    "if (process.argv[2]) throw new Error('must not execute');",
    "fs.renameSync('input.csv', 'moved.csv');",
    "console.log(JSON.stringify({verdict:'PASS'}));",
  ].join('\n'));
  const res = runSp(['verify', 'run', '--repo', dir, '--driver', 'check.mjs', '--negative-control', 'input.csv', '--json']);
  assert.equal(res.status, 2);
  assert.equal(res.json.negative_control_caught, false);
  assert.equal(res.json.verdict, 'BLOCKED');
});
}

// ============================================================================
// Section: m-v0312-verifier-tools.test.mjs
// ============================================================================
{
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
}
