import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
