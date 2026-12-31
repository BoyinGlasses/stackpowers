import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { checkPremiseLoop } from '../tools/lib/gate/evaluate.mjs';
import { verifyVariant } from '../fixtures/mini-app-csv/verify/run-verify.mjs';
import { filterAndExportCsv } from '../fixtures/mini-app-csv/variants/false-green/src/csv-export.mjs';
import { copyRepoSubset, makeTempDir, makeTempGitRepo, readJson, runSp, writeJson } from './e2e/_helpers.mjs';

const failed = { gate: 'csv-cli', premise: 'cli-uses-helper', verdict: 'FAIL' };
const twice = [{ ...failed, attempt: 1 }, { ...failed, attempt: 2 }];
const probe = { ...failed, type: 'premise_test' };

test('E03: two failed repairs stop a third patch even with a genuine CSV FAIL receipt', (t) => {
  const dir = makeTempDir('sp-premise-', { t });
  const run = verifyVariant({ variant: 'false-green', logDir: dir });
  assert.equal(run.unitTestPassed, true);
  assert.equal(run.cliPassed, false);
  assert.equal(run.receipt.verdict, 'FAIL');
  assert.match(run.receipt.observed, /CLI CSV mismatch/);
  const receipt = path.join(dir, 'receipt.json');
  const history = path.join(dir, 'history.json');
  writeJson(receipt, run.receipt);
  const before = fs.readFileSync(receipt);
  function evaluate(entries) {
    writeJson(history, entries);
    const result = runSp(['gate', 'evaluate', '--repo', 'fixtures/mini-app-csv',
      '--contract', 'fixtures/mini-app-csv/contract.json', '--receipt', receipt,
      '--base-dir', dir, '--history', history, '--json']);
    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.equal(result.json.verdict, 'FAIL');
    assert.equal(result.json.violations[0].code, 'RECEIPT_FAIL');
    assert.match(result.json.violations[0].message, /CLI CSV mismatch/);
    assert.deepEqual(fs.readFileSync(receipt), before);
    return result.json;
  }

  for (const entries of [[failed], [failed, { ...failed, gate: 'unit' }],
    [failed, { ...failed, premise: 'wrong-arguments' }], [...twice, { ...probe, verdict: 'PASS' }]]) {
    const ordinary = evaluate(entries);
    assert.equal(ordinary.action_required, 'repair-and-reverify');
    assert.equal(ordinary.violations.length, 1);
  }
  const stop = evaluate(twice);
  assert.equal(stop.action_required, 'attack-the-premise');
  const lock = stop.violations[1];
  assert.equal(lock.code, 'E03_SAME_PREMISE_LOOP');
  assert.equal(lock.gate, failed.gate);
  assert.equal(lock.premise, failed.premise);
  assert.equal(lock.failed_attempts, 2);

  // Same data and options, different output: test the helper rather than trusting its mocked unit.
  const rows = readJson(path.join(dir, 'rows.json'));
  const helper = filterAndExportCsv(rows, { where: 'team=core', columns: ['name', 'note', 'id'] });
  assert.equal(helper, 'name,note,id\n"Alice, Jr.","Says ""hi""\nline2",1\nCara,"comma,here",3\n');
  const cli = fs.readFileSync(path.join(dir, 'filtered.csv'), 'utf8');
  assert.match(cli, /2,Bob,plain,ops/);
  assert.notEqual(cli, helper);
  const replan = evaluate([...twice, probe]);
  assert.equal(replan.action_required, 'discard-false-premise-and-replan');
  assert.equal(replan.violations[1].code, 'E03_SAME_PREMISE_LOOP');
});

test('E03: only a matching, conclusive premise test clears a triggered lock', () => {
  const passed = { ...failed, verdict: 'PASS' };
  for (const entry of [passed, { ...passed, type: 'premise_test', gate: 'unit' },
    { ...probe, verdict: 'INCONCLUSIVE', premise_holds: true },
    { ...probe, verdict: 'BLOCKED', premise_holds: true }]) {
    assert.equal(checkPremiseLoop([...twice, entry]).action_required, 'attack-the-premise');
  }
  assert.equal(checkPremiseLoop([failed, passed, failed]).blocked, false);
  for (const entry of [{ ...passed, type: 'premise_test' }, { ...passed, attack_the_premise: true },
    { gate: failed.gate, premise: failed.premise, premise_tested: true, premise_holds: true }]) {
    assert.equal(checkPremiseLoop([...twice, entry]).blocked, false);
  }
});

test('E03: a false premise requires a new plan, not another retry or a contradictory PASS', () => {
  const yes = { ...probe, verdict: 'PASS' };
  for (const events of [[{ ...yes, premise_holds: false }], [{ ...probe, premise_holds: true }],
    [probe, failed], [probe, { ...failed, verdict: 'PASS' }], [probe, yes]]) {
    assert.equal(checkPremiseLoop([...twice, ...events]).action_required, 'discard-false-premise-and-replan');
  }
});

test('E03: gate and premise are separate keys, and resolving one pair cannot erase another', () => {
  const other = { ...failed, premise: 'wrong-arguments' };
  const resolved = { ...other, type: 'premise_test', verdict: 'PASS' };
  const remaining = checkPremiseLoop([...twice, other, other, resolved]);
  assert.equal(remaining.premise, failed.premise);
  assert.equal(remaining.failed_attempts, 2);
  assert.equal(checkPremiseLoop([...twice, probe, other, other]).action_required, 'discard-false-premise-and-replan');
  const distinct = [{ ...failed, gate: 'csv::cli' }, { ...failed, gate: 'csv', premise: 'cli::cli-uses-helper' }];
  assert.equal(checkPremiseLoop(distinct).blocked, false);
});

test('E03: explicit malformed --history is not a clean history for a fresh CSV PASS', (t) => {
  const root = makeTempGitRepo((dir) => copyRepoSubset(dir, ['.gitignore', 'fixtures/mini-app-csv', 'tools']), { t });
  const cwd = path.join(root, 'fixtures/mini-app-csv');
  const receipt = '.stackpowers/runs/positive/receipt.json';
  const history = '.stackpowers/runs/positive/history.json';
  const sp = (args) => runSp([...args, '--repo', '.', '--contract', 'contract.json', '--json'], { cwd });
  const run = sp(['verify', 'run', '--driver', 'verify/run-verify.mjs', '--out', receipt]);
  assert.equal(run.status, 0, run.stdout);
  assert.equal(run.json.verdict, 'PASS');
  const gate = ['gate', 'evaluate', '--receipt', receipt];
  assert.equal(sp(gate).json.verdict, 'PASS');
  function evaluate(entries) {
    writeJson(path.join(cwd, history), entries);
    return sp([...gate, '--history', history]);
  }

  assert.equal(evaluate([]).json.verdict, 'PASS');
  assert.equal(evaluate(twice).json.verdict, 'BLOCKED');
  assert.equal(evaluate([...twice, { ...failed, verdict: 'PASS' }]).json.verdict, 'BLOCKED');
  assert.equal(evaluate([...twice, probe]).json.action_required, 'discard-false-premise-and-replan');
  const defaults = twice.map(({ premise, verdict }) => ({ premise, verdict }));
  assert.equal(evaluate(defaults).json.verdict, 'BLOCKED');
  const confirmed = { premise: failed.premise, attack_the_premise: true, premise_holds: true };
  assert.equal(evaluate([...defaults, confirmed]).json.verdict, 'PASS');

  const marker = { premise: failed.premise, type: 'premise_test' };
  assert.equal(evaluate([...defaults, { ...marker, premise_holds: false }]).json.action_required, 'discard-false-premise-and-replan');
  assert.equal(evaluate([...defaults, { ...marker, verdict: 'PASS', premise_holds: true }]).json.verdict, 'PASS');
  const legacy = { premise: failed.premise, premise_tested: true, premise_holds: true };
  assert.equal(evaluate([...defaults, legacy]).json.verdict, 'PASS');
  assert.equal(evaluate([...defaults, { ...marker, verdict: 'INCONCLUSIVE' }]).json.verdict, 'BLOCKED');

  for (const bad of [
    { history: twice }, null, [null], [failed, { verdict: 'FAIL' }], [failed, { ...failed, verdict: 'fail' }],
    [marker], [{ ...marker, premise_holds: 'false' }], [{ ...probe, premise_holds: 'false' }],
    [{ ...marker, verdict: 'PASS', premise_holds: false }], [{ ...probe, premise_holds: true }],
    [{ ...legacy, premise_holds: null }], [{ premise: failed.premise, attack_the_premise: true }],
  ]) {
    const invalid = evaluate(bad);
    assert.equal(invalid.status, 2, invalid.stdout);
    assert.equal(invalid.json.ok, false);
    assert.match(invalid.json.error, /--history/);
  }
});
