import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { copyRepoSubset, makeTempDir, runSp, writeJson } from './e2e/_helpers.mjs';
import { runVerifier } from '../tools/lib/verifier-runner.mjs';
import { checkFreshness, isIgnorableUntrackedStateLine } from '../tools/lib/evidence.mjs';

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
