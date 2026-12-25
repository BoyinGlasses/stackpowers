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
