import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, { cwd, env = {} }) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try { json = JSON.parse(stdout); } catch { json = null; }
    return { status: err.status ?? 1, stdout: stdout + String(err.stderr || ''), json };
  }
}

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const CONTRACT = {
  id: 'multi-surface-fixture',
  revision: 1,
  intent: 'Export CSV from the CLI and serve the matching API contract.',
  goal: 'Prove both surfaces on one commit.',
  non_goals: ['new export formats'],
  invariants: ['CSV bytes follow RFC 4180'],
  acceptance: ['csv-cli exports quoted fields', 'api-contract returns the declared schema'],
  verification: {
    strategy: 'claim-indexed-surfaces',
    surfaces: [
      { id: 'csv-cli', driver: 'verify/csv.mjs', properties: ['csv-export'] },
      { id: 'api-contract', driver: 'verify/api.mjs', properties: ['api-schema'] },
    ],
  },
  scope: { allowed_paths: ['src/**', 'verify/**'] },
  endpoint: 'implement-and-verify',
  authority: { allow_write: true, owner: 'fixture-owner' },
  budget: { max_retries: 2 },
};

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-surfaces-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'verify'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, '.stackpowers'));
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const version = 1;\n');
  fs.writeFileSync(path.join(dir, 'verify', 'csv.mjs'),
    "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'a,\"b\"' }));\n");
  // The API surface depends on a live dependency outside the commit, so it can be
  // repaired and re-verified on the same SHA.
  fs.writeFileSync(path.join(dir, 'verify', 'api.mjs'), [
    "const ok = process.env.SP_FIXTURE_API_FIXED === '1';",
    "process.stdout.write(JSON.stringify({ verdict: ok ? 'PASS' : 'FAIL', observed: ok ? 'schema ok' : 'missing field id' }));",
    'process.exit(ok ? 0 : 1);',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), `${JSON.stringify(CONTRACT, null, 2)}\n`);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'fixture@example.com');
  git(dir, 'config', 'user.name', 'fixture');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'fixture');
  return dir;
}

function gate(dir, receipts) {
  return runSp(['gate', 'evaluate', '--contract', '.stackpowers/contract.json', '--receipts', receipts, '--repo', '.', '--json'], { cwd: dir });
}

test('verify run --surface all writes one standard receipt per declared surface', (t) => {
  const dir = makeRepo(t);
  const res = runSp(['verify', 'run', '--surface', 'all', '--contract', '.stackpowers/contract.json', '--repo', '.', '--json'], { cwd: dir });
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.json.verdict, 'FAIL');
  assert.deepEqual(res.json.failed_surfaces, ['api-contract']);
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.equal(res.json.run_id, `surfaces-${head.slice(0, 12)}-r1`);
  for (const id of ['csv-cli', 'api-contract']) {
    const file = path.join(dir, '.stackpowers', 'runs', res.json.run_id, 'surfaces', `${id}.receipt.json`);
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(receipt.surface_id, id);
    assert.equal(receipt.artifact.identity, head);
    assert.equal(receipt.contract_revision, 1);
    const check = runSp(['evidence', 'validate', '--receipt', file, '--base-dir', dir, '--json'], { cwd: dir });
    assert.equal(check.json.valid, true, check.stdout);
  }
  const csv = JSON.parse(fs.readFileSync(path.join(res.json.receipts_dir, 'csv-cli.receipt.json'), 'utf8'));
  assert.deepEqual(csv.properties, ['csv-export']);
  assert.equal(csv.verdict, 'PASS');
});

test('gate --receipts fails on the failing surface in any order, then passes after a single-surface rerun', (t) => {
  const dir = makeRepo(t);
  const first = runSp(['verify', 'run', '--surface', 'all', '--contract', '.stackpowers/contract.json', '--repo', '.', '--json'], { cwd: dir });
  const surfacesDir = first.json.receipts_dir;
  const csvPath = path.join(surfacesDir, 'csv-cli.receipt.json');
  const apiPath = path.join(surfacesDir, 'api-contract.receipt.json');

  for (const spec of [`${csvPath},${apiPath}`, `${apiPath},${csvPath}`, surfacesDir, path.dirname(surfacesDir)]) {
    const res = gate(dir, spec);
    assert.equal(res.status, 1, res.stdout);
    assert.equal(res.json.verdict, 'FAIL');
    assert.deepEqual(res.json.failed_surfaces, ['api-contract']);
    assert.deepEqual(res.json.uncovered_surfaces, []);
  }

  // Missing surface is named as uncovered.
  const partial = gate(dir, csvPath);
  assert.equal(partial.json.verdict, 'FAIL');
  assert.deepEqual(partial.json.uncovered_surfaces, ['api-contract']);
  assert.equal(partial.json.action_required, 'verify-uncovered-surfaces');

  const csvBefore = fs.readFileSync(csvPath, 'utf8');
  const rerun = runSp(['verify', 'run', '--surface', 'api-contract', '--contract', '.stackpowers/contract.json', '--repo', '.', '--json'],
    { cwd: dir, env: { SP_FIXTURE_API_FIXED: '1' } });
  assert.equal(rerun.status, 0, rerun.stdout);
  assert.deepEqual(rerun.json.surfaces.map((s) => s.surface_id), ['api-contract']);
  assert.equal(rerun.json.receipts_dir, surfacesDir);
  assert.equal(fs.readFileSync(csvPath, 'utf8'), csvBefore, 'csv-cli receipt was not rerun');

  for (const spec of [surfacesDir, `${apiPath},${csvPath}`]) {
    const res = gate(dir, spec);
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.json.verdict, 'PASS');
    assert.equal(res.json.artifact_identity, git(dir, 'rev-parse', 'HEAD'));
  }

  // A new commit invalidates every surface receipt (E07).
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const version = 2;\n');
  git(dir, 'commit', '-q', '-am', 'bump');
  const stale = gate(dir, surfacesDir);
  assert.equal(stale.status, 1, stale.stdout);
  assert.deepEqual(stale.json.failed_surfaces, ['api-contract', 'csv-cli']);
  assert.equal(stale.json.action_required, 'rerun-verification-on-current-head');
  for (const id of ['api-contract', 'csv-cli']) {
    assert.ok(stale.json.violations.some((v) => v.surface_id === id && v.code === 'E07_STALE_EVIDENCE'), id);
  }
});

test('gate --receipts rejects mixed SHAs, mixed revisions and duplicate surface receipts', (t) => {
  const dir = makeRepo(t);
  const run = runSp(['verify', 'run', '--surface', 'all', '--contract', '.stackpowers/contract.json', '--repo', '.', '--json'],
    { cwd: dir, env: { SP_FIXTURE_API_FIXED: '1' } });
  assert.equal(run.status, 0, run.stdout);
  const csvPath = path.join(run.json.receipts_dir, 'csv-cli.receipt.json');
  const apiPath = path.join(run.json.receipts_dir, 'api-contract.receipt.json');
  const api = JSON.parse(fs.readFileSync(apiPath, 'utf8'));
  const other = path.join(dir, 'other');
  fs.mkdirSync(other);

  const shaPath = path.join(other, 'api-sha.receipt.json');
  fs.writeFileSync(shaPath, JSON.stringify({ ...api, artifact: { ...api.artifact, identity: 'f'.repeat(40) } }));
  const mixedSha = gate(dir, `${csvPath},${shaPath}`);
  assert.equal(mixedSha.json.verdict, 'FAIL');
  assert.ok(mixedSha.json.violations.some((v) => v.code === 'E07_MIXED_ARTIFACT'));

  const revPath = path.join(other, 'api-rev.receipt.json');
  fs.writeFileSync(revPath, JSON.stringify({ ...api, contract_revision: 2 }));
  const mixedRev = gate(dir, `${revPath},${csvPath}`);
  assert.equal(mixedRev.json.verdict, 'FAIL');
  assert.ok(mixedRev.json.violations.some((v) => v.code === 'E07_MIXED_REVISION'));

  const dupPath = path.join(other, 'api-dup.receipt.json');
  fs.writeFileSync(dupPath, JSON.stringify(api));
  const dup = gate(dir, `${csvPath},${apiPath},${dupPath}`);
  assert.equal(dup.json.verdict, 'FAIL');
  assert.deepEqual(dup.json.uncovered_surfaces, ['api-contract']);
  assert.ok(dup.json.violations.some((v) => v.code === 'E06_SURFACE_CONFLICT'));
});

test('single --receipt and surface-less contracts keep their existing behavior', (t) => {
  const dir = makeRepo(t);
  const noSurfaces = { ...CONTRACT, verification: { strategy: 'single', driver: 'verify/csv.mjs' } };
  fs.writeFileSync(path.join(dir, '.stackpowers', 'plain.json'), JSON.stringify(noSurfaces));
  git(dir, 'add', '.stackpowers/plain.json');
  git(dir, 'commit', '-q', '-m', 'plain contract');
  const blocked = runSp(['verify', 'run', '--surface', 'all', '--contract', '.stackpowers/plain.json', '--repo', '.', '--json'], { cwd: dir });
  assert.equal(blocked.status, 2);
  assert.equal(blocked.json.code, 'E06_NO_SURFACES');

  const out = path.join(dir, '.stackpowers', 'single.receipt.json');
  const single = runSp(['verify', 'run', '--driver', 'verify/csv.mjs', '--contract', '.stackpowers/plain.json', '--repo', '.', '--out', out, '--json'], { cwd: dir });
  assert.equal(single.status, 0, single.stdout);
  assert.equal(single.json.receipt.surface_id, undefined);
  const res = runSp(['gate', 'evaluate', '--contract', '.stackpowers/plain.json', '--receipt', out, '--repo', '.', '--json'], { cwd: dir });
  assert.equal(res.status, 0, res.stdout);
  assert.equal(res.json.verdict, 'PASS');

  const unknown = runSp(['verify', 'run', '--surface', 'nope', '--contract', '.stackpowers/contract.json', '--repo', '.', '--json'], { cwd: dir });
  assert.equal(unknown.json.code, 'E06_UNKNOWN_SURFACE');
});
