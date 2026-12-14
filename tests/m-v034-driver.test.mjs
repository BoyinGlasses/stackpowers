import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { copyRepoSubset, makeTempDir, readJson, runSp, writeJson } from './e2e/_helpers.mjs';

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
    const out = path.join(dir, id, 'receipt.json');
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
    const out = path.join(dir, 'combined.json');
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
