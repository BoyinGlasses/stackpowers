import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildContractFixture, copyRepoSubset, makeTempDir, makeTempGitRepo, runCmd, runSp, writeJson } from './e2e/_helpers.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { isIgnorableUntrackedStateLine } from '../tools/lib/evidence/git-digest.mjs';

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
