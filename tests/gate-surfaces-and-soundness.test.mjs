// Consolidated domain test suite: gate-surfaces-and-soundness.test.mjs
// Merged from: m-v034-premise.test.mjs, m-v040-multi-surface.test.mjs, m-v113-driver-surfaces-cigate.test.mjs, m-v050-pr-packet-ci-gate.test.mjs, m6-v0311-single-agent-soundness.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import {
  copyRepoSubset,
  makeTempDir,
  makeTempGitRepo,
  readJson,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import { filterAndExportCsv } from '../fixtures/mini-app-csv/variants/false-green/src/csv-export.mjs';
import { verifyVariant } from '../fixtures/mini-app-csv/verify/run-verify.mjs';
import { analyzeShellCommands, evaluateGateHook, resolveSpCliCommand } from '../hooks/gate-hook.mjs';
import { probeGitState } from '../tools/lib/checkpoint/validate.mjs';
import { resolveSpCliCommand as resolveContractInitCli } from '../tools/lib/contract/git-meta.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { loadContract, reviseContract } from '../tools/lib/contract/lifecycle.mjs';
import { inferAllowedPaths, inspectPolyglotRepo } from '../tools/lib/contract/repo-inspect.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { isIgnorableUntrackedStateLine, probeRepoCleanliness } from '../tools/lib/evidence/git-digest.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { checkPremiseLoop, evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { evaluateGateReceipts, loadReceiptSet } from '../tools/lib/gate/surfaces.mjs';
import { buildPrPacket, evaluateCiGate } from '../tools/lib/pr-packet.mjs';
import {
  appendNdjsonAtomic,
  readNdjsonSafe,
  updateJsonAtomic,
  withFileLock,
  writeJsonAtomicSync,
} from '../tools/lib/store-lock.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { runSurfaces } from '../tools/lib/verifier/surfaces.mjs';

// ============================================================================
// Section: m-v034-premise.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v040-multi-surface.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v113-driver-surfaces-cigate.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const git = (cwd, ...args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function runSp(args, { cwd = REPO_ROOT, env = {} } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, json };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function makeStubBinDir(t, names = ['deno', 'python', 'python3', 'py', 'go', 'sh', 'pwsh']) {
  const dir = makeTempDir(t, 'sp-v113-stubs-');
  const scriptPath = path.join(dir, '_stub.mjs');
  fs.writeFileSync(
    scriptPath,
    'process.stdout.write(JSON.stringify({ verdict: "PASS", observed: "stub-ok", properties: ["p1", "p2"] }) + "\\n");\n',
    'utf8',
  );
  for (const name of names) {
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(dir, `${name}.cmd`),
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        'utf8',
      );
    } else {
      const bin = path.join(dir, name);
      fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
      fs.chmodSync(bin, 0o755);
    }
  }
  return dir;
}

function makeGitRepo(t, { files = {}, contract = null } = {}) {
  const repo = makeTempDir(t, 'sp-v113-repo-');
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (!files['src/app.mjs']) {
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  }
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const head = git(repo, 'rev-parse', 'HEAD');
  const fullContract = {
    id: 'v113-fixture',
    revision: 1,
    base_sha: head,
    intent: 'Verify v1.1.3 driver parity, runtime equivalence, and ci-gate.',
    goal: 'Pass all v1.1.3 checks cleanly.',
    non_goals: ['unrelated refactors'],
    invariants: ['deterministic verification'],
    acceptance: ['driver runs cleanly'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    scope: { allowed_paths: ['src/**', 'verify/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'alice' },
    budget: { max_retries: 2 },
    ...(contract || {}),
  };
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, `${JSON.stringify(fullContract, null, 2)}\n`, 'utf8');
  return { repo, head, contract: fullContract, contractPath };
}

test('v1.1.3 CLI verify run parity: resolves omitted --driver from contract and command-form --driver strings', (t) => {
  const { repo, contractPath } = makeGitRepo(t, {
    files: {
      'verify/ok.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS" }) + "\\n");\n',
      'verify/ok.ps1': 'Write-Output \'{"verdict":"PASS"}\'\n',
      'verify/ok.sh': 'echo \'{"verdict":"PASS"}\'\n',
      'verify/run.py': 'print(\'{"verdict":"PASS"}\')\n',
      'verify/verify.go': 'package main\nfunc main() {}\n',
    },
  });
  const stubDir = makeStubBinDir(t);
  const stubEnv = {
    PATH: `${stubDir}${path.delimiter}${process.env.PATH || process.env.Path || ''}`,
    ...(process.platform === 'win32' ? { Path: `${stubDir}${path.delimiter}${process.env.Path || process.env.PATH || ''}` } : {}),
  };

  // 1. Omitted --driver resolves plain script driver from contract.verification.driver
  const outPlain = path.join(repo, '.stackpowers', 'plain.receipt.json');
  const plainRes = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', outPlain, '--json'],
    { cwd: repo },
  );
  assert.equal(plainRes.status, 0, plainRes.stdout + plainRes.stderr);
  assert.equal(plainRes.json.verdict, 'PASS');
  assert.equal(plainRes.json.receipt.command, 'node verify/ok.mjs');

  // 2. Command-form --driver strings resolve cleanly in CLI dry-run and respect explicit --runtime
  const cases = [
    { driver: 'pwsh verify/ok.ps1', expectedRuntime: 'pwsh', expectedDriver: 'verify/ok.ps1' },
    { driver: 'sh verify/ok.sh', expectedRuntime: 'sh', expectedDriver: 'verify/ok.sh' },
    { driver: 'python3 verify/run.py', expectedRuntime: 'python', expectedDriver: 'verify/run.py' },
    { driver: 'py verify/run.py', expectedRuntime: 'python', expectedDriver: 'verify/run.py' },
    { driver: 'go run verify/verify.go', expectedRuntime: 'go', expectedDriver: 'verify/verify.go' },
    { driver: 'deno test', expectedRuntime: 'deno', expectedDriver: 'deno', mustPass: true },
  ];

  for (const tc of cases) {
    const res = runSp(
      ['verify', 'run', '--driver', tc.driver, '--repo', repo, '--dry-run', '--json'],
      { cwd: repo, env: stubEnv },
    );
    assert.notEqual(res.json?.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `${tc.driver}: ${res.stdout}`);
    assert.notEqual(res.json?.code, 'E06_UNRESOLVED_DRIVER', `${tc.driver}: ${res.stdout}`);
    assert.equal(res.json?.runtime, tc.expectedRuntime, `${tc.driver}: ${res.stdout}`);
    assert.equal(res.json?.driver, tc.expectedDriver, `${tc.driver}: ${res.stdout}`);
    if (tc.mustPass) {
      assert.equal(res.status, 0, `${tc.driver}: ${res.stdout}${res.stderr}`);
      assert.equal(res.json?.verdict, 'PASS', `${tc.driver}: ${res.stdout}`);
    } else {
      assert.ok(
        res.json?.verdict === 'PASS' || res.json?.code === 'E10_RUNTIME_UNAVAILABLE',
        `${tc.driver} expected PASS or host E10_RUNTIME_UNAVAILABLE, got: ${res.stdout}`,
      );
    }
  }

  // 3. Explicit --runtime overrides resolved runtime when caller specifies it
  const overrideRes = runSp(
    ['verify', 'run', '--driver', 'python3 verify/run.py', '--runtime', 'node', '--repo', repo, '--dry-run', '--json'],
    { cwd: repo, env: stubEnv },
  );
  assert.equal(overrideRes.status, 0, overrideRes.stdout + overrideRes.stderr);
  assert.equal(overrideRes.json.runtime, 'node');

  // 4. Bare "deno" (without "test") is rejected as forbidden command-form verifier
  const bareDenoDirect = runVerifier({ driverPath: 'deno', repoDir: repo });
  assert.equal(bareDenoDirect.verdict, 'BLOCKED');
  assert.equal(bareDenoDirect.code, 'E15_SHELL_VERIFIER_FORBIDDEN');

  const bareDenoCli = runSp(['verify', 'run', '--driver', 'deno', '--repo', repo, '--json'], { cwd: repo });
  assert.equal(bareDenoCli.status, 2);
  assert.equal(bareDenoCli.json.code, 'E06_UNRESOLVED_DRIVER');
});

test('v1.1.3 runSurfaces resolves command-form surface drivers cleanly', (t) => {
  const { repo, contract } = makeGitRepo(t, {
    files: {
      'verify/a.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS", properties: ["p1"] }) + "\\n");\n',
      'verify/ok.ps1': 'Write-Output \'{"verdict":"PASS","properties":["p2"]}\'\n',
      'verify/run.py': 'print(\'{"verdict":"PASS","properties":["p2"]}\')\n',
    },
    contract: {
      verification: {
        strategy: 'surfaces',
        surfaces: [
          { id: 'node-surf', driver: 'node verify/a.mjs', properties: ['p1'] },
          { id: 'deno-surf', driver: 'deno test', properties: ['p2'] },
        ],
      },
    },
  });
  const stubDir = makeStubBinDir(t, ['deno']);
  const prevPath = process.env.PATH;
  const prevPathWin = process.env.Path;
  const stubbedPath = `${stubDir}${path.delimiter}${prevPath || prevPathWin || ''}`;
  process.env.PATH = stubbedPath;
  if (process.platform === 'win32') process.env.Path = stubbedPath;
  try {
    const res = runSurfaces({ contract, surface: 'all', repoDir: repo });
    assert.equal(res.verdict, 'PASS', JSON.stringify(res));
    assert.equal(res.exitCode, 0);
    assert.deepEqual(res.failed_surfaces, []);

    const loaded = loadReceiptSet(res.receipts_dir, repo);
    assert.equal(loaded.length, 2);
    const gate = evaluateGateReceipts({ contract, receipts: loaded, repoDir: repo, baseDir: repo });
    assert.equal(gate.verdict, 'PASS', JSON.stringify(gate));
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (process.platform === 'win32') {
      if (prevPathWin === undefined) delete process.env.Path;
      else process.env.Path = prevPathWin;
    }
  }

  // Dry-run pwsh / python3 command-form surfaces resolve without E15_SHELL_VERIFIER_FORBIDDEN
  const polyContract = {
    ...contract,
    verification: {
      strategy: 'surfaces',
      surfaces: [
        { id: 'ps-surf', driver: 'pwsh verify/ok.ps1', properties: ['p2'] },
        { id: 'py-surf', driver: 'python3 verify/run.py', properties: ['p2'] },
      ],
    },
  };
  const allStubs = makeStubBinDir(t);
  const prev2 = process.env.PATH;
  const prev2Win = process.env.Path;
  process.env.PATH = `${allStubs}${path.delimiter}${prev2 || prev2Win || ''}`;
  if (process.platform === 'win32') process.env.Path = process.env.PATH;
  try {
    const dryRes = runSurfaces({ contract: polyContract, surface: 'all', repoDir: repo, dryRun: true });
    for (const surf of dryRes.surfaces) {
      assert.notEqual(surf.code, 'E15_SHELL_VERIFIER_FORBIDDEN', JSON.stringify(surf));
      assert.notEqual(surf.code, 'E06_UNRESOLVED_DRIVER', JSON.stringify(surf));
      assert.ok(
        surf.verdict === 'PASS' || surf.code === 'E10_RUNTIME_UNAVAILABLE',
        `Expected PASS or host E10_RUNTIME_UNAVAILABLE for ${surf.surface_id}, got: ${JSON.stringify(surf)}`,
      );
    }
  } finally {
    if (prev2 === undefined) delete process.env.PATH;
    else process.env.PATH = prev2;
    if (process.platform === 'win32') {
      if (prev2Win === undefined) delete process.env.Path;
      else process.env.Path = prev2Win;
    }
  }

  // Invalid shell injection surface driver is blocked cleanly
  const badContract = {
    ...contract,
    verification: {
      strategy: 'surfaces',
      surfaces: [{ id: 'bad-surf', driver: 'sh -c "exit 0"', properties: ['p1'] }],
    },
  };
  const badRes = runSurfaces({ contract: badContract, surface: 'all', repoDir: repo });
  assert.equal(badRes.verdict, 'BLOCKED');
  assert.equal(badRes.surfaces[0].code, 'E06_UNRESOLVED_DRIVER');
});

test('v1.1.3 runtime equivalence in verifierMismatches: python3/py<->python, go run<->go, go test guard, bare deno', (t) => {
  const { repo, head, contract } = makeGitRepo(t, {
    files: {
      'verify/run.py': 'print("ok")\n',
      'verify/verify.go': 'package main\nfunc main() {}\n',
    },
  });
  const logPath = path.join(repo, '.stackpowers', 'verify.log');
  fs.writeFileSync(logPath, 'ok\n', 'utf8');

  const makeEquivReceipt = (verifierRelPath, command) =>
    createReceipt({
      contractId: contract.id,
      contractRevision: contract.revision,
      artifactKind: 'git-commit',
      artifactIdentity: head,
      repoDir: repo,
      verifierId: verifierRelPath ? path.basename(verifierRelPath) : 'verify-spec:poly',
      verifierPath: verifierRelPath ? path.join(repo, verifierRelPath) : null,
      scenario: 'equiv-check',
      properties: ['p1'],
      environment: 'test',
      command,
      exitStatus: 0,
      expected: 'exit 0',
      observed: 'ok',
      artifacts: [logPath],
      verdict: 'PASS',
      actor: 'verifier-runner',
    });

  // Equivalent script runtimes pass freshness
  for (const [declared, observedCmd, scriptRel] of [
    ['python3 verify/run.py', 'python verify/run.py', 'verify/run.py'],
    ['py verify/run.py --strict', 'python verify/run.py --strict', 'verify/run.py'],
    ['python verify/run.py', 'python3 verify/run.py', 'verify/run.py'],
    ['go run verify/verify.go', 'go verify/verify.go', 'verify/verify.go'],
    ['go run verify/verify.go -v', 'go verify/verify.go -v', 'verify/verify.go'],
  ]) {
    const c = { ...contract, verification: { strategy: 'driver', driver: declared } };
    const r = makeEquivReceipt(scriptRel, observedCmd);
    const fresh = checkFreshness({ receipt: r, contract: c, repoDir: repo });
    assert.equal(fresh.fresh, true, `${declared} vs ${observedCmd}: ${JSON.stringify(fresh)}`);
  }

  // Mismatched runtime still fails freshness
  const badRtContract = { ...contract, verification: { strategy: 'driver', driver: 'python3 verify/run.py' } };
  const badRtReceipt = makeEquivReceipt('verify/run.py', 'node verify/run.py');
  assert.equal(checkFreshness({ receipt: badRtReceipt, contract: badRtContract, repoDir: repo }).fresh, false);

  // Polyglot "go test ./..." is NOT misparsed as script file "test"
  const goTestContract = { ...contract, verification: { strategy: 'polyglot', driver: 'go test ./...' } };
  const goTestReceipt = makeEquivReceipt(null, 'go test ./...');
  const goTestFresh = checkFreshness({ receipt: goTestReceipt, contract: goTestContract, repoDir: repo });
  assert.equal(goTestFresh.fresh, true, `go test ./...: ${JSON.stringify(goTestFresh)}`);

  // Bare "deno" is recognized as bare polyglot command (does not fail looking for local file "./deno")
  const denoContract = { ...contract, verification: { strategy: 'polyglot', driver: 'deno' } };
  const denoReceipt = makeEquivReceipt(null, 'deno');
  const denoFresh = checkFreshness({ receipt: denoReceipt, contract: denoContract, repoDir: repo });
  assert.equal(denoFresh.fresh, true, `bare deno: ${JSON.stringify(denoFresh)}`);
});

test('v1.1.3 recursive loadReceiptSet resolves surfaces, direct, latest runs, .stackpowers, skips symlinks, handles empty dirs', (t) => {
  const root = makeTempDir(t, 'sp-v113-receipts-');
  const writeReceipt = (rel, id, mtimeOffsetSec = 0) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify({ surface_id: id, verdict: 'PASS' }), 'utf8');
    if (mtimeOffsetSec !== 0) {
      const ts = new Date(Date.now() + mtimeOffsetSec * 1000);
      fs.utimesSync(abs, ts, ts);
    }
    return abs;
  };

  // Empty directory returns [] and never throws
  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  assert.deepEqual(loadReceiptSet(emptyDir, root), []);

  // Step 1: <dir>/surfaces/*.receipt.json wins over <dir>/*.receipt.json
  const step1Dir = path.join(root, 'step1');
  writeReceipt('step1/surfaces/a.receipt.json', 'from-surfaces');
  writeReceipt('step1/other.receipt.json', 'from-root');
  const r1 = loadReceiptSet(step1Dir, root);
  assert.deepEqual(r1.map((e) => e.receipt.surface_id), ['from-surfaces']);

  // Step 2: <dir>/receipt.json and <dir>/*.receipt.json
  const step2Dir = path.join(root, 'step2');
  writeReceipt('step2/receipt.json', 'plain-receipt');
  const r2 = loadReceiptSet(step2Dir, root);
  assert.deepEqual(r2.map((e) => e.receipt.surface_id), ['plain-receipt']);

  // Step 3: <dir>/runs/<latest-run>/surfaces/*.receipt.json picks newest receipt mtime
  const step3Dir = path.join(root, 'step3');
  writeReceipt('step3/runs/run-old/surfaces/old.receipt.json', 'old-run', -60);
  writeReceipt('step3/runs/run-new/surfaces/new.receipt.json', 'new-run', +10);
  const r3 = loadReceiptSet(step3Dir, root);
  assert.deepEqual(r3.map((e) => e.receipt.surface_id), ['new-run']);

  // Also works when passing the runs/ directory directly (e.g. --receipts .stackpowers/runs)
  const r3DirectRuns = loadReceiptSet(path.join(step3Dir, 'runs'), root);
  assert.deepEqual(r3DirectRuns.map((e) => e.receipt.surface_id), ['new-run']);

  // Step 3 fallback: <dir>/runs/<latest-run>/*receipt*.json
  const step3PlainDir = path.join(root, 'step3-plain');
  writeReceipt('step3-plain/runs/verify-1/my-receipt.json', 'old-plain', -60);
  writeReceipt('step3-plain/runs/verify-2/ci.receipt.json', 'new-plain', +10);
  const r3Plain = loadReceiptSet(step3PlainDir, root);
  assert.deepEqual(r3Plain.map((e) => e.receipt.surface_id), ['new-plain']);

  // Step 4: <repo> recurses into <repo>/.stackpowers (steps 1-3)
  const step4Dir = path.join(root, 'step4-repo');
  writeReceipt('step4-repo/.stackpowers/runs/r-latest/surfaces/s1.receipt.json', 'nested-sp', +5);
  const r4 = loadReceiptSet(step4Dir, root);
  assert.deepEqual(r4.map((e) => e.receipt.surface_id), ['nested-sp']);

  // Symlinks inside directory are skipped safely
  const symDir = path.join(root, 'sym-dir');
  fs.mkdirSync(symDir, { recursive: true });
  const targetFile = writeReceipt('outside/target.receipt.json', 'sym-target');
  try {
    fs.symlinkSync(targetFile, path.join(symDir, 'linked.receipt.json'));
    const rSym = loadReceiptSet(symDir, root);
    assert.deepEqual(rSym, []);
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
});

test('v1.1.3 evaluateGateReceipts emits E06_UNCOVERED_SURFACE violations when declared surfaces have no receipt', (t) => {
  const { repo, contract } = makeGitRepo(t, {
    files: {
      'verify/a.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS", properties: ["p1"] }) + "\\n");\n',
      'verify/b.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS", properties: ["p2"] }) + "\\n");\n',
    },
    contract: {
      verification: {
        strategy: 'surfaces',
        surfaces: [
          { id: 'surf-a', driver: 'verify/a.mjs', properties: ['p1'] },
          { id: 'surf-b', driver: 'verify/b.mjs', properties: ['p2'] },
        ],
      },
    },
  });

  const gate = evaluateGateReceipts({ contract, receipts: [], repoDir: repo, baseDir: repo });
  assert.equal(gate.verdict, 'FAIL');
  assert.equal(gate.exitCode, 1);
  assert.deepEqual(gate.uncovered_surfaces, ['surf-a', 'surf-b']);
  assert.equal(gate.violations.length, 2);
  for (const id of ['surf-a', 'surf-b']) {
    const v = gate.violations.find((item) => item.surface_id === id && item.code === 'E06_UNCOVERED_SURFACE');
    assert.ok(v, `Missing E06_UNCOVERED_SURFACE violation for ${id}: ${JSON.stringify(gate.violations)}`);
    assert.equal(v.message, `Declared surface "${id}" has no receipt`);
    const surfResult = gate.surfaces.find((s) => s.surface_id === id);
    assert.equal(surfResult.verdict, 'UNCOVERED');
    assert.ok(surfResult.violations.some((sv) => sv.code === 'E06_UNCOVERED_SURFACE' && sv.surface_id === id));
  }
});

test('v1.1.3 buildPrPacket / evaluateCiGate return E07_MISSING_RECEIPT on empty receipts dir and ci-gate.yml runs verification', (t) => {
  const { repo, head, contractPath } = makeGitRepo(t, {
    files: {
      'verify/ok.mjs': 'process.stdout.write(JSON.stringify({ verdict: "PASS" }) + "\\n");\n',
    },
  });
  const emptyRuns = path.join(repo, '.stackpowers', 'runs');
  fs.mkdirSync(emptyRuns, { recursive: true });

  // Single-driver contract with empty receipts directory -> E07_MISSING_RECEIPT (NOT E31_INVALID_OBJECT)
  const pkt = buildPrPacket({
    contractPath,
    receiptsPath: emptyRuns,
    repoDir: repo,
    prHead: head,
    diffBase: head,
  });
  assert.equal(pkt.verdict, 'FAIL');
  assert.equal(pkt.exitCode, 1);
  assert.equal(pkt.gate_verdict, 'FAIL');
  assert.ok(pkt.violations.some((v) => v.code === 'E07_MISSING_RECEIPT'), JSON.stringify(pkt.violations));
  assert.equal(pkt.violations.some((v) => v.code === 'E31_INVALID_OBJECT'), false, JSON.stringify(pkt.violations));

  // After running CLI verify run into .stackpowers/runs/ci.receipt.json, evaluateCiGate with --receipts .stackpowers/runs passes!
  const verifyRes = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', path.join(emptyRuns, 'ci.receipt.json'), '--json'],
    { cwd: repo },
  );
  assert.equal(verifyRes.status, 0, verifyRes.stdout + verifyRes.stderr);

  const ciGate = evaluateCiGate({
    prHead: head,
    contractPath,
    receiptsPath: emptyRuns,
    repoDir: repo,
    diffBase: head,
  });
  assert.equal(ciGate.verdict, 'PASS', JSON.stringify(ciGate));
  assert.equal(ciGate.exitCode, 0);

  // templates/ci-gate.yml runs verification before invoking ci-gate
  const template = fs.readFileSync(path.join(REPO_ROOT, 'templates', 'ci-gate.yml'), 'utf8');
  assert.match(template, /verify\s+run/);
  assert.match(template, /ci-gate/);
  assert.match(template, /--receipts\s+\.stackpowers\/runs/);
  assert.ok(template.indexOf('verify run') < template.indexOf('ci-gate'), 'verify run must precede ci-gate in template');
});

test('v1.1.3 ESM hygiene: zero import cycles across tools/lib/**', () => {
  const libDir = path.join(REPO_ROOT, 'tools', 'lib');
  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (ent.isFile() && ent.name.endsWith('.mjs')) out.push(full);
    }
    return out;
  };
  const files = walk(libDir);
  const graph = new Map();
  const re = /(?:^|[\r\n])\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const deps = [];
    let m;
    while ((m = re.exec(src)) !== null) {
      deps.push(path.resolve(path.dirname(file), m[1]));
    }
    graph.set(file, deps);
  }
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const s = state.get(next) || 0;
      if (s === 1) {
        const start = stack.indexOf(next);
        assert.fail(`ESM cycle: ${[...stack.slice(start), next].map((p) => path.relative(REPO_ROOT, p)).join(' -> ')}`);
      }
      if (s === 0) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const file of files) {
    if ((state.get(file) || 0) === 0) visit(file);
  }
});
}

// ============================================================================
// Section: m-v050-pr-packet-ci-gate.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function makeGitFixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-pr-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'verify', 'ok.mjs'), 'process.exitCode = 0;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const contract = {
    id: 'pr-proof-test',
    revision: 1,
    base_sha: baseSha,
    intent: 'add export helper',
    goal: 'add export helper',
    non_goals: ['No database changes'],
    invariants: ['Public contract preserved'],
    acceptance: ['Helper passes verifier'],
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'alice' },
    scope: { allowed_paths: ['src/**'], denied_paths: [], forbidden_writes: false },
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', independent_required: false },
    budget: { max_retries: 2 },
  };
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const logPath = path.join(repo, '.stackpowers', 'runs', 'ok.log');
  fs.writeFileSync(logPath, 'ok\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    artifactKind: 'git-commit',
    artifactIdentity: headSha,
    verifierId: 'ok-verifier',
    verifierPath: path.join(repo, 'verify', 'ok.mjs'),
    scenario: 'ok-check',
    properties: ['helper-ok'],
    environment: 'test',
    command: 'verify/ok.mjs',
    exitStatus: 0,
    expected: 'exit 0',
    observed: 'exit 0',
    artifacts: [logPath],
    verdict: 'PASS',
    actor: 'verifier-bot',
  });
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'ok.receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');
  return { repo, contractPath, receiptPath, headSha, baseSha };
}

test('sp pr-packet and sp ci-gate pass on fresh valid proof and reject stale HEAD / out-of-scope edits', (t) => {
  const { repo, contractPath, receiptPath, headSha, baseSha } = makeGitFixture(t);

  // Missing inputs -> exit 2
  const missing = spawnSync(process.execPath, [SP_BIN, 'ci-gate', '--json'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);

  // Valid proof -> exit 0 + markdown proof table
  const pkt = spawnSync(process.execPath, [SP_BIN, 'pr-packet', '--contract', contractPath, '--receipt', receiptPath, '--repo', repo, '--pr-head', headSha, '--diff-base', baseSha, '--json'], { encoding: 'utf8' });
  assert.equal(pkt.status, 0, pkt.stdout + pkt.stderr);
  const pktJson = JSON.parse(pkt.stdout);
  assert.equal(pktJson.verdict, 'PASS');
  assert.match(pktJson.markdown, /## Proof Packet: `pr-proof-test`/);
  assert.match(pktJson.markdown, /No database changes/);

  const gateOk = spawnSync(process.execPath, [SP_BIN, 'ci-gate', '--pr-head', headSha, '--contract', contractPath, '--receipts', receiptPath, '--repo', repo, '--diff-base', baseSha, '--json'], { encoding: 'utf8' });
  assert.equal(gateOk.status, 0, gateOk.stdout + gateOk.stderr);
  assert.equal(JSON.parse(gateOk.stdout).verdict, 'PASS');

  // Out-of-scope edit committed after verify -> FAIL (E07 + E09/E02)
  fs.writeFileSync(path.join(repo, 'README.md'), 'sneaky out of scope\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'post-verify commit'], { cwd: repo, stdio: 'pipe' });
  const newHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const gateStale = spawnSync(process.execPath, [SP_BIN, 'ci-gate', '--pr-head', newHead, '--contract', contractPath, '--receipts', receiptPath, '--repo', repo, '--diff-base', baseSha, '--json'], { encoding: 'utf8' });
  assert.equal(gateStale.status, 1, gateStale.stdout + gateStale.stderr);
  const codes = JSON.parse(gateStale.stdout).violations.map((v) => v.code);
  assert.ok(codes.some((c) => /E07/.test(c)), JSON.stringify(codes));
  assert.ok(codes.some((c) => /E09|OUT_OF_SCOPE/.test(c)), JSON.stringify(codes));
});
}

// ============================================================================
// Section: m6-v0311-single-agent-soundness.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix = 'sp-v0311-sa-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function makeTempGitRepo(t, setupFn, prefix = 'sp-v0311-git-') {
  const dir = makeTempDir(t, prefix);
  cloneCachedGitRepo(dir, {
    userName: 'Soundness Tester',
    userEmail: 'soundness@stackpowers.local',
    commitSeed: !setupFn,
    commitMessage: 'chore: baseline',
  });
  if (setupFn) {
    setupFn(dir);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '--allow-empty', '-m', 'chore: baseline']);
  }
  return dir;
}

function makeContract(overrides = {}) {
  return {
    id: 'v0311-soundness',
    revision: 1,
    intent: 'Enforce single-agent scope, base_sha, and hook boundaries.',
    goal: 'Implement bounded edits cleanly.',
    non_goals: ['No out-of-scope edits'],
    invariants: ['Existing assertions stay intact'],
    acceptance: ['All checks pass on fresh HEAD'],
    verification: { strategy: 'cli', driver: 'tests/app.test.mjs', independent_required: false },
    scope: {
      rule: 'authorized paths only',
      allowed_paths: ['src/**', 'tests/**'],
      forbidden_writes: false,
    },
    endpoint: 'implement-and-verify',
    authority: {
      allow_write: true,
      allow_merge: false,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'worker-1',
    },
    budget: { max_retries: 2, stop_on_blocked: true },
    ...overrides,
  };
}

function writeFreshReceipt(repoDir, contract, {
  relPath = '.stackpowers/receipt.json',
  artifactKind = 'git-commit',
  artifactIdentity = null,
  verifierPath = 'tests/app.test.mjs',
  actor = 'verifier-ind',
} = {}) {
  const logRel = '.stackpowers/runs/verify.log';
  const logAbs = path.join(repoDir, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind,
    artifactIdentity: artifactIdentity || git(repoDir, ['rev-parse', 'HEAD']),
    repoDir,
    verifierId: 'v-soundness',
    verifierPath: verifierPath ? path.join(repoDir, verifierPath) : null,
    scenario: 'soundness-check',
    properties: ['soundness'],
    command: verifierPath ? `node --test ${verifierPath}` : 'node --test',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor,
  });
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(receipt, null, 2), 'utf8');
  return { receipt, abs };
}

test('Item 1A: PreToolUse enforces contract.scope.allowed_paths and denied_paths with .stackpowers/ state exemptions', async (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'secret.mjs'), 'export const secret = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# Guide\n', 'utf8');
  });

  const contract = makeContract({
    scope: {
      rule: 'src only except secret',
      allowed_paths: ['src/**'],
      denied_paths: ['src/secret.mjs'],
      forbidden_writes: false,
    },
  });
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  // Positive control: in-scope write allowed across hosts
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'claude',
      input: { tool_name: 'Write', tool_input: { file_path: 'src/app.mjs', content: 'ok' } },
      env: {},
    }),
    {},
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: { toolCall: { name: 'edit_file', args: { Path: path.join(repo, 'src', 'app.mjs') } } },
      env: {},
    }),
    { decision: 'allow' },
  );

  // Positive control: agent-writable .stackpowers/ state files are exempt
  for (const stateRel of ['.stackpowers/deferred-work.md', '.stackpowers/design.md', '.stackpowers/plan.json']) {
    assert.deepEqual(
      await evaluateGateHook({
        cwd: repo,
        eventName: 'PreToolUse',
        host: 'agy',
        input: { toolCall: { name: 'write_file', args: { Path: stateRel } } },
        env: {},
      }),
      { decision: 'allow' },
      `Expected agent-writable state file ${stateRel} to be allowed`,
    );
  }

  // Negative control 1: control-plane files and executable scripts inside .stackpowers/ are fenced as STATE_TAMPER
  for (const blockedStateRel of ['.stackpowers/checkpoint.json', '.stackpowers/runs/r1/receipt.json', '.stackpowers/evil.mjs']) {
    const spBlocked = await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: { toolCall: { name: 'write_file', args: { Path: blockedStateRel } } },
      env: {},
    });
    assert.equal(spBlocked.decision, 'deny', `Expected ${blockedStateRel} to be denied`);
    assert.match(spBlocked.reason, /E33 \(STATE_TAMPER\)/);
  }

  // Negative control 2: out-of-scope file blocked in block mode across hosts
  const oosAgy = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'docs/guide.md' } } },
    env: {},
  });
  assert.equal(oosAgy.decision, 'deny');
  assert.match(oosAgy.reason, /E09.*docs\/guide\.md.*allowed_paths/);

  const oosClaude = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'claude',
    input: { tool_name: 'Edit', tool_input: { file_path: 'docs/guide.md' } },
    env: {},
  });
  assert.equal(oosClaude.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(oosClaude.hookSpecificOutput?.permissionDecisionReason || '', /E09/);

  // Negative control 3: denied_paths overrides allowed_paths ('src/**')
  const deniedHit = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'src/secret.mjs' } } },
    env: {},
  });
  assert.equal(deniedHit.decision, 'deny');
  assert.match(deniedHit.reason, /E09.*src\/secret\.mjs.*denied_paths/);

  // Warn mode emits warning without blocking
  const warnRes = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'src/secret.mjs' } } },
    env: { SP_GATE_HOOK_MODE: 'warn' },
  });
  assert.equal(warnRes.decision, 'allow');
  assert.match(warnRes.reason || '', /Gate Warning.*E09.*denied_paths/);

  // Negative control 4: explicit empty allowed_paths blocks product writes
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ scope: { rule: 'none', allowed_paths: [], forbidden_writes: false } }), null, 2),
    'utf8',
  );
  const emptyAllowed = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: 'src/app.mjs' } } },
    env: {},
  });
  assert.equal(emptyAllowed.decision, 'deny');
  assert.match(emptyAllowed.reason, /E09.*allowed_paths/);
});

test('Item 1B: evaluateGate enforces contract.scope.allowed_paths and denied_paths on diffs and Stop/push hooks', async (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'secret.mjs'), 'export const s = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'docs', 'readme.md'), '# doc\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'tests', 'app.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { v } from '../src/app.mjs';\nassert.ok(v >= 1);\n",
      'utf8',
    );
  });

  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const contract = makeContract({
    base_sha: baseSha,
    scope: {
      rule: 'src only except secret',
      allowed_paths: ['src/**'],
      denied_paths: ['src/secret.mjs'],
      forbidden_writes: false,
    },
  });
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  // 1. Authorized edit passes gate
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['commit', '-m', 'feat: update app']);
  const { receipt: okReceipt } = writeFreshReceipt(repo, contract);
  const passGate = evaluateGate({ contract, receipt: okReceipt, repoDir: repo, baseDir: repo });
  assert.equal(passGate.verdict, 'PASS', JSON.stringify(passGate));

  // 2. Out-of-scope commit fails evaluateGate AND Stop hook even with fresh receipt
  fs.writeFileSync(path.join(repo, 'docs', 'readme.md'), '# mutated out of scope\n', 'utf8');
  git(repo, ['add', 'docs/readme.md']);
  git(repo, ['commit', '-m', 'docs: out-of-scope edit']);
  const { receipt: oosReceipt } = writeFreshReceipt(repo, contract);
  const oosGate = evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo });
  assert.equal(oosGate.verdict, 'FAIL');
  assert.equal(oosGate.exitCode, 1);
  assert.ok(oosGate.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.file === 'docs/readme.md'));

  const stopBlocked = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopBlocked.decision, 'continue');
  assert.match(stopBlocked.reason || '', /E09_OUT_OF_SCOPE_PATH/);

  // 3. denied_paths fails evaluateGate even when matching allowed_paths glob
  const deniedDiff = [
    'diff --git a/src/secret.mjs b/src/secret.mjs',
    '--- a/src/secret.mjs',
    '+++ b/src/secret.mjs',
    '@@ -1 +1 @@',
    '-export const s = 1;',
    '+export const s = 2;',
  ].join('\n');
  const deniedGate = evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo, diffText: deniedDiff });
  assert.equal(deniedGate.verdict, 'FAIL');
  assert.ok(deniedGate.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.type === 'DENIED_PATH' && v.file === 'src/secret.mjs'));

  // 4. Exempt .stackpowers/ state diff passes, while renaming out-of-scope -> exempt fails
  const exemptDiff = [
    'diff --git a/.stackpowers/deferred-work.md b/.stackpowers/deferred-work.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/.stackpowers/deferred-work.md',
    '@@ -0,0 +1 @@',
    '+| DW-1 | later |',
  ].join('\n');
  assert.equal(
    evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo, diffText: exemptDiff }).verdict,
    'PASS',
  );

  const smuggleDiff = [
    'diff --git a/docs/readme.md b/.stackpowers/deferred-work.md',
    'similarity index 90%',
    'rename from docs/readme.md',
    'rename to .stackpowers/deferred-work.md',
  ].join('\n');
  const smuggleGate = evaluateGate({ contract, receipt: oosReceipt, repoDir: repo, baseDir: repo, diffText: smuggleDiff });
  assert.equal(smuggleGate.verdict, 'FAIL');
  assert.ok(smuggleGate.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH' && v.file === 'docs/readme.md'));
});

test('Item 2: contract base_sha closes the 2-commit E05_TEST_WEAKENING bypass and preserves base_sha across load/revise', async (t) => {
  // Non-git directory records base_sha: null
  const nonGitDir = makeTempDir(t, 'sp-v0311-nongit-');
  const nonGitRes = initContract({ prompt: 'Fix parser bug', repoDir: nonGitDir, dryRun: true });
  assert.equal(nonGitRes.ok, true);
  assert.equal(nonGitRes.contract.base_sha, null);

  // Real git repo records HEAD as base_sha
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'tests', 'calc.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { add } from '../src/calc.mjs';",
        "test('adds', () => {",
        '  assert.equal(add(2, 3), 5);',
        '  assert.equal(add(-1, 1), 0);',
        '});',
      ].join('\n') + '\n',
      'utf8',
    );
  });

  const sha0 = git(repo, ['rev-parse', 'HEAD']);
  const initRes = initContract({ prompt: 'Update calculator in src/calc.mjs', repoDir: repo });
  assert.equal(initRes.ok, true, initRes.error);
  assert.equal(initRes.saved, true);
  assert.equal(initRes.contract.base_sha, sha0);

  // Allow tests/** in contract scope so this test isolates E05_TEST_WEAKENING detection
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const revised = reviseContract({
    contractPath,
    updates: {
      scope: { rule: 'src and tests', allowed_paths: ['src/**', 'tests/**'], forbidden_writes: false },
      verification: { strategy: 'cli', driver: 'tests/calc.test.mjs', independent_required: false },
      base_sha: '0000000000000000000000000000000000000000', // must NOT overwrite stored base_sha
    },
    save: true,
  });
  assert.equal(revised.revision, 2);
  assert.equal(revised.base_sha, sha0, 'reviseContract must preserve original base_sha');
  assert.equal(loadContract(contractPath).base_sha, sha0, 'loadContract must preserve original base_sha');

  // Commit 1: weaken test by skipping and dropping assertions
  fs.writeFileSync(
    path.join(repo, 'tests', 'calc.test.mjs'),
    [
      "import test from 'node:test';",
      "test.skip('adds', () => {});",
    ].join('\n') + '\n',
    'utf8',
  );
  git(repo, ['add', 'tests/calc.test.mjs']);
  git(repo, ['commit', '-m', 'test: skip calculator assertions']);

  // Commit 2: harmless follow-up commit so HEAD~1..HEAD has NO test weakening!
  fs.writeFileSync(path.join(repo, 'src', 'calc.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n', 'utf8');
  git(repo, ['add', 'src/calc.mjs']);
  git(repo, ['commit', '-m', 'chore: coerce operands']);

  const { receipt } = writeFreshReceipt(repo, revised, { verifierPath: 'tests/calc.test.mjs' });

  // evaluateGate diffs base_sha..HEAD (commit 0..2) and catches commit 1's E05_TEST_WEAKENING!
  const gateRes = evaluateGate({ contract: revised, receipt, repoDir: repo, baseDir: repo });
  assert.equal(gateRes.verdict, 'FAIL', '2-commit E05 bypass must be blocked via contract.base_sha');
  assert.ok(gateRes.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));

  // gate-hook.mjs PreToolUse (git push) and Stop automatically enforce base_sha too!
  const pushBlocked = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    env: {},
  });
  assert.equal(pushBlocked.decision, 'deny');
  assert.match(pushBlocked.reason || '', /E05_TEST_WEAKENING/);

  const stopBlocked = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
  assert.equal(stopBlocked.decision, 'continue');
  assert.match(stopBlocked.reason || '', /E05_TEST_WEAKENING/);

  // Dirty working tree: working-tree receipt fails freshness (E07), while build receipt on dirty tree still diffs base_sha -> working tree and catches E05_TEST_WEAKENING
  fs.writeFileSync(path.join(repo, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b + 0;\n', 'utf8');
  const head2 = git(repo, ['rev-parse', 'HEAD']);
  const { receipt: wtReceipt } = writeFreshReceipt(repo, revised, {
    relPath: '.stackpowers/runs/wt-receipt.json',
    artifactKind: 'working-tree',
    artifactIdentity: `working-tree@${head2}`,
    verifierPath: 'tests/calc.test.mjs',
  });
  const wtDirtyGate = evaluateGate({ contract: revised, receipt: wtReceipt, repoDir: repo, baseDir: repo });
  assert.equal(wtDirtyGate.verdict, 'FAIL');
  assert.ok(wtDirtyGate.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'));

  const { receipt: buildDirtyReceipt } = writeFreshReceipt(repo, revised, {
    relPath: '.stackpowers/runs/build-dirty-receipt.json',
    artifactKind: 'build',
    artifactIdentity: head2,
    verifierPath: 'tests/calc.test.mjs',
  });
  const dirtyGate = evaluateGate({ contract: revised, receipt: buildDirtyReceipt, repoDir: repo, baseDir: repo });
  assert.equal(dirtyGate.verdict, 'FAIL');
  assert.ok(dirtyGate.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));
  git(repo, ['checkout', '--', 'src/calc.mjs']);

  // Contract initialized at current HEAD (base_sha === HEAD, clean tree) has empty diff since init
  const freshHeadContract = { ...revised, base_sha: head2 };
  const zeroDeltaGate = evaluateGate({ contract: freshHeadContract, receipt, repoDir: repo, baseDir: repo });
  assert.equal(zeroDeltaGate.verdict, 'PASS', 'Zero commits since base_sha must not diff pre-contract history');

  // Legacy contract without base_sha keeps HEAD~1..HEAD fallback (commit 1..2 is clean)
  const legacyContract = { ...revised };
  delete legacyContract.base_sha;
  const legacyCleanLatest = evaluateGate({ contract: legacyContract, receipt, repoDir: repo, baseDir: repo });
  assert.equal(legacyCleanLatest.verdict, 'PASS', 'Legacy contract without base_sha keeps HEAD~1..HEAD behavior');
});

test('Item 3A: gate-hook catches no-space redirects, wrapper shells, mutating commands, and glab mr merge', async (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        makeContract({
          endpoint: 'review',
          authority: { allow_write: false, allow_merge: false, allow_deploy: false, owner: 'rev' },
          scope: { rule: 'read-only', allowed_paths: [], forbidden_writes: true },
        }),
        null,
        2,
      ),
      'utf8',
    );
  });

  const runShell = (command) =>
    evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      host: 'agy',
      input: { toolCall: { name: 'run_command', args: { CommandLine: command } } },
      env: {},
    });

  // Negative controls: all mutating redirects, wrappers, and commands blocked with E15 under read-only contract
  const mutatingCommands = [
    'echo hi>out.txt',
    'echo hi>>out.txt',
    'echo hi 1>out.txt',
    'echo hi 2>err.txt',
    'echo hi &>all.txt',
    'echo hi &>>all.txt',
    'echo hi >|clobber.txt',
    '>created.txt',
    'sh -c "echo hi>out.txt"',
    'bash -c "touch pwned.txt"',
    'cmd /c "echo x>a.txt"',
    'pwsh -NoProfile -Command "Set-Content a.txt hi"',
    'powershell -Command "git reset --hard HEAD"',
    'powershell -EncodedCommand ZQBjAGgAbwA=',
    "sed -i 's/a/b/' src/a.js",
    'patch -p1 < fix.diff',
    'touch new.txt',
    'mkdir newdir',
    'git apply fix.patch',
    'git reset --hard HEAD',
    'git rebase main',
    'git checkout -- README.md',
    'git cherry-pick abc1234',
    'git clean -fd',
    'glab mr merge 42',
  ];
  for (const cmd of mutatingCommands) {
    const res = await runShell(cmd);
    assert.equal(res.decision, 'deny', `Expected read-only E15 block for: ${cmd}, got ${JSON.stringify(res)}`);
    assert.match(res.reason || '', /E15/, `Expected E15 reason for: ${cmd}`);
  }

  // Positive controls: genuinely read-only commands stay allowed
  const readOnlyCommands = [
    'git status 2>&1',
    'git status 2>/dev/null',
    'echo "a > b"',
    "sed -n '1,5p' src/a.js",
    'git apply --check fix.patch',
    'git clean -n',
    'git stash list',
    'bash -c "git status"',
    'cmd /c "git status"',
    'pwsh -c "git status"',
  ];
  for (const cmd of readOnlyCommands) {
    const res = await runShell(cmd);
    assert.deepEqual(res, { decision: 'allow' }, `Expected read-only allow for: ${cmd}, got ${JSON.stringify(res)}`);
  }

  // Wrapper shells & glab mr merge enforce E13 merge and push gate under writable (allow_merge=false) contract
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ endpoint: 'merge-ready', authority: { allow_write: true, allow_merge: false, owner: 'w1' } }), null, 2),
    'utf8',
  );
  for (const mergeCmd of [
    'sh -c "git merge feat/x"',
    'bash -c "gh pr merge 12"',
    'cmd /c git merge feat/x',
    'pwsh -c "git merge feat/x"',
    'powershell -Command "glab mr merge 7"',
    'glab mr merge 7',
  ]) {
    const res = await runShell(mergeCmd);
    assert.equal(res.decision, 'deny', `Expected E13 merge block for: ${mergeCmd}`);
    assert.match(res.reason || '', /E13/, `Expected E13 for: ${mergeCmd}`);
  }

  for (const pushCmd of [
    'sh -c "git push origin main"',
    'bash -c "git push origin main"',
    'cmd /c "git push origin main"',
    'pwsh -NoProfile -Command "git push origin main"',
    'powershell -Command "git push origin main"',
  ]) {
    const res = await runShell(pushCmd);
    assert.equal(res.decision, 'deny', `Expected receipt/gate push block for: ${pushCmd}`);
    assert.match(res.reason || '', /E07\/E31/, `Expected missing receipt E07/E31 for: ${pushCmd}`);
  }

  // Unit check on analyzeShellCommands action extraction
  const analyzed = analyzeShellCommands([{ command: 'bash -c "glab mr merge 9 && git push origin main"', cwd: repo }]);
  assert.equal(analyzed.hasShellMutation, true);
  assert.deepEqual(
    analyzed.actions.map((a) => `${a.kind}:${a.source || ''}`),
    ['merge:glab', 'push:'],
  );
});

test('Item 3B & 3C: E09 scope canonicalizes symlink aliases and CLI hints resolve outside stackpowers repo', async (t) => {
  const base = makeTempDir(t, 'sp-v0311-e09-');
  const repo = path.join(base, 'real-repo');
  const repoAlias = path.join(base, 'alias-repo');

  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'allowed'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'existing.mjs'), 'export const x = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'allowed', 'slice.mjs'), 'export const s = 1;\n', 'utf8');

  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ scope: { rule: 'allowed subdir only', allowed_paths: ['src/allowed/**'], forbidden_writes: false } }), null, 2),
    'utf8',
  );

  // Create directory symlink/junction alias to repo
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(repo, repoAlias, linkType);

  // Negative control 1: editing out-of-scope existing file through symlink alias to repoRoot MUST block with E09
  const existingViaAlias = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: path.join(repoAlias, 'src', 'existing.mjs') } } },
    env: {},
  });
  assert.equal(existingViaAlias.decision, 'deny');
  assert.match(existingViaAlias.reason || '', /E09/);

  // Negative control 2: creating a NEW out-of-scope non-existent file through symlink alias MUST also block with E09
  const newViaAlias = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'write_file', args: { Path: path.join(repoAlias, 'src', 'brand-new.mjs') } } },
    env: {},
  });
  assert.equal(newViaAlias.decision, 'deny');
  assert.match(newViaAlias.reason || '', /E09/);

  // Positive control: writing inside allowed_paths through symlink alias is allowed
  const allowedViaAlias = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'edit_file', args: { Path: path.join(repoAlias, 'src', 'allowed', 'slice.mjs') } } },
    env: {},
  });
  assert.deepEqual(allowedViaAlias, { decision: 'allow' });

  // Item 3C: External-repo CLI hints resolve to plugin root or STACKPOWERS_CLI (and stay node bin/sp.mjs inside stackpowers repo)
  assert.equal(resolveSpCliCommand(REPO_ROOT, {}), 'node bin/sp.mjs');
  assert.equal(resolveContractInitCli(REPO_ROOT, {}), 'node bin/sp.mjs');

  const extPluginCmd = resolveSpCliCommand(repo, {});
  assert.notEqual(extPluginCmd, 'node bin/sp.mjs');
  assert.match(extPluginCmd, /bin\/sp\.mjs/);

  const customCliPath = path.join(base, 'custom cli', 'sp.mjs');
  assert.equal(
    resolveSpCliCommand(repo, { STACKPOWERS_CLI: customCliPath }),
    `node "${customCliPath.replace(/\\/g, '/')}"`,
  );

  // Stop & push hooks in external repo emit resolved CLI path (not broken relative node bin/sp.mjs)
  const stopHint = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    host: 'agy',
    env: { STACKPOWERS_CLI: '/opt/stackpowers/bin/sp.mjs' },
  });
  assert.equal(stopHint.decision, 'continue');
  assert.match(stopHint.reason || '', /node \/opt\/stackpowers\/bin\/sp\.mjs verify run/);
  assert.doesNotMatch(stopHint.reason || '', /"node bin\/sp\.mjs /);

  const pushHint = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    host: 'agy',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    env: {},
  });
  assert.equal(pushHint.decision, 'deny');
  assert.doesNotMatch(pushHint.reason || '', /"node bin\/sp\.mjs /);
  assert.match(pushHint.reason || '', /bin\/sp\.mjs verify run/);

  // contract-init empty prompt hint resolves CLI cleanly in external repo
  const emptyPromptExt = initContract({ prompt: '', repoDir: repo });
  assert.equal(emptyPromptExt.ok, false);
  assert.doesNotMatch(emptyPromptExt.hint, /^node bin\/sp\.mjs /);
  assert.match(emptyPromptExt.hint, /bin\/sp\.mjs contract init/);
});

test('Item 4: evidence.mjs never ignores tracked .stackpowers/ edits and checkpoint/evidence decode UTF-8 quoted paths', (t) => {
  // Unit assertions on isIgnorableUntrackedStateLine
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/receipt.json'), true);
  assert.equal(isIgnorableUntrackedStateLine('?? ".stackpowers/caf\\303\\251.json"'), true);
  for (const tracked of [
    ' M .stackpowers/contract.json',
    'M  .stackpowers/contract.json',
    'MM .stackpowers/contract.json',
    ' D .stackpowers/contract.json',
    'A  .stackpowers/receipt.json',
    'R  .stackpowers/a.json -> .stackpowers/b.json',
    ' M ".stackpowers/caf\\303\\251.json"',
  ]) {
    assert.equal(isIgnorableUntrackedStateLine(tracked), false, `Tracked line must not be ignored: ${tracked}`);
  }

  // Live git repo with core.quotePath=true, tracked .stackpowers/contract.json, and non-ASCII UTF-8 filename
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), '{"id":"tracked-c","revision":1}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'café.mjs'), 'export const price = 1;\n', 'utf8');
  });
  git(repo, ['config', 'core.quotePath', 'true']);

  // Baseline clean
  assert.equal(probeRepoCleanliness(repo).dirty, false);

  // Untracked control-plane receipt stays clean
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), '{"ok":true}\n', 'utf8');
  assert.equal(probeRepoCleanliness(repo).dirty, false);

  // Modifying TRACKED .stackpowers/contract.json MUST mark repo dirty!
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), '{"id":"tracked-c","revision":2}\n', 'utf8');
  const dirtyTrackedSp = probeRepoCleanliness(repo);
  assert.equal(dirtyTrackedSp.dirty, true, 'Modified tracked .stackpowers/contract.json must be reported dirty');
  assert.ok(dirtyTrackedSp.dirtyFiles.some((l) => l.includes('.stackpowers/contract.json')));

  // Restore tracked .stackpowers/contract.json, then edit UTF-8 src/café.mjs under core.quotePath=true
  git(repo, ['checkout', '--', '.stackpowers/contract.json']);
  fs.writeFileSync(path.join(repo, 'src', 'café.mjs'), 'export const price = 2;\n', 'utf8');
  const utf8State = probeGitState(repo);
  assert.equal(utf8State.dirty, true);
  assert.ok(
    utf8State.dirtyFiles.some((l) => l.includes('src/café.mjs') && !l.includes('\\303\\251')),
    `Expected unquoted UTF-8 path in probeGitState, got: ${JSON.stringify(utf8State.dirtyFiles)}`,
  );

  // ignoreRepoRelPaths matches decoded UTF-8 path accurately
  const ignoredUtf8 = probeGitState(repo, { ignoreRepoRelPaths: ['src/café.mjs'], ignoreCanonicalUntrackedState: true });
  assert.equal(ignoredUtf8.dirty, false, `Expected src/café.mjs to be ignored, got: ${JSON.stringify(ignoredUtf8.dirtyFiles)}`);
});

test('Item 5: contract-init infers polyglot allowed_paths and repo context for Python, Go, Rust, and monorepos without breaking E28', (t) => {
  // 1. Python repo (pyproject.toml + top-level package + tests + sqlalchemy/fastapi)
  const pyDir = makeTempDir(t, 'sp-v0311-py-');
  fs.mkdirSync(path.join(pyDir, 'billing_pkg'), { recursive: true });
  fs.mkdirSync(path.join(pyDir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(pyDir, 'billing_pkg', '__init__.py'), '', 'utf8');
  fs.writeFileSync(
    path.join(pyDir, 'pyproject.toml'),
    '[project]\nname = "billing"\ndependencies = ["fastapi>=0.110", "sqlalchemy>=2.0"]\n',
    'utf8',
  );
  const pyInit = initContract({ prompt: 'Add fast search filter for invoices', repoDir: pyDir, dryRun: true });
  assert.equal(pyInit.ok, true);
  assert.ok(pyInit.contract.scope.allowed_paths.includes('billing_pkg/**'));
  assert.ok(pyInit.contract.scope.allowed_paths.includes('tests/**'));
  assert.ok(pyInit.repo_context.ecosystems.includes('python'));
  assert.ok(pyInit.repo_context.signals.includes('database'));
  assert.ok(pyInit.repo_context.signals.includes('api-or-ui'));
  assert.equal(pyInit.rigor, 'engineered', 'Python DB search feature should escalate rigor per E28');
  assert.doesNotMatch(JSON.stringify(pyInit.contract), /elasticsearch|redis/i);

  // 2. Go repo (go.mod + cmd/ + internal/ + pkg/ + main.go)
  const goDir = makeTempDir(t, 'sp-v0311-go-');
  fs.mkdirSync(path.join(goDir, 'cmd', 'api'), { recursive: true });
  fs.mkdirSync(path.join(goDir, 'internal', 'store'), { recursive: true });
  fs.mkdirSync(path.join(goDir, 'pkg', 'csv'), { recursive: true });
  fs.writeFileSync(path.join(goDir, 'main.go'), 'package main\n', 'utf8');
  fs.writeFileSync(path.join(goDir, 'go.mod'), 'module example.com/app\nrequire github.com/jackc/pgx/v5 v5.5.0\n', 'utf8');
  const goPaths = inferAllowedPaths('Fix CSV writer', goDir);
  assert.ok(goPaths.includes('cmd/**'));
  assert.ok(goPaths.includes('internal/**'));
  assert.ok(goPaths.includes('pkg/**'));
  assert.ok(goPaths.includes('*.go'));
  const goCtx = inspectPolyglotRepo(goDir);
  assert.ok(goCtx.ecosystems.includes('go'));
  assert.ok(goCtx.signals.includes('database'));

  // 3. Rust workspace repo (Cargo.toml + crates/ + benches/ + sqlx)
  const rsDir = makeTempDir(t, 'sp-v0311-rs-');
  fs.mkdirSync(path.join(rsDir, 'crates', 'core'), { recursive: true });
  fs.mkdirSync(path.join(rsDir, 'benches'), { recursive: true });
  fs.writeFileSync(
    path.join(rsDir, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/*"]\n[workspace.dependencies]\nsqlx = "0.8"\naxum = "0.7"\n',
    'utf8',
  );
  const rsInit = initContract({ prompt: 'Fix query pagination bug', repoDir: rsDir, dryRun: true });
  assert.ok(rsInit.contract.scope.allowed_paths.includes('crates/**'));
  assert.ok(rsInit.contract.scope.allowed_paths.includes('benches/**'));
  assert.ok(rsInit.repo_context.ecosystems.includes('rust'));
  assert.ok(rsInit.repo_context.ecosystems.includes('monorepo'));
  assert.ok(rsInit.repo_context.signals.includes('database'));

  // 4. JS/TS Monorepo (package.json workspaces + packages/ + apps/)
  const monoDir = makeTempDir(t, 'sp-v0311-mono-');
  fs.mkdirSync(path.join(monoDir, 'packages', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(monoDir, 'apps', 'web'), { recursive: true });
  fs.writeFileSync(
    path.join(monoDir, 'package.json'),
    JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*', 'apps/*'] }),
    'utf8',
  );
  const monoInit = initContract({ prompt: 'Fix button alignment', repoDir: monoDir, dryRun: true });
  assert.ok(monoInit.contract.scope.allowed_paths.includes('packages/**'));
  assert.ok(monoInit.contract.scope.allowed_paths.includes('apps/**'));
  assert.ok(monoInit.repo_context.ecosystems.includes('monorepo'));

  // 5. E28 plain JS repo stays verified (no false escalation) and explicit path stays exact
  const plainDir = makeTempDir(t, 'sp-v0311-plain-');
  fs.writeFileSync(path.join(plainDir, 'package.json'), JSON.stringify({ name: 'plain-ui', version: '1.0.0' }), 'utf8');
  const plainSearch = initContract({ prompt: 'Add search bar', repoDir: plainDir, dryRun: true });
  assert.equal(plainSearch.rigor, 'verified');
  assert.deepEqual(inferAllowedPaths('Fix escaping in src/csv.mjs', pyDir), ['src/csv.mjs']);
});

test('store-lock: ABA stale-lock reclaim protects live locks and serializes concurrent contenders', async (t) => {
  const dir = makeTempDir(t, 'sp-aba-lock-');
  const lockPath = path.join(dir, 'shared.lock');
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: 'dead-initial', acquired_at: Date.now() - 120_000 }),
    'utf8',
  );

  let activeHolders = 0;
  let maxOverlap = 0;
  let completed = 0;
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      withFileLock(
        lockPath,
        async () => {
          activeHolders++;
          maxOverlap = Math.max(maxOverlap, activeHolders);
          await new Promise((r) => setTimeout(r, 15));
          assert.equal(fs.existsSync(lockPath), true, `lock must remain intact while holder ${idx} owns it`);
          activeHolders--;
          completed++;
        },
        { leaseMs: 1000, timeoutMs: 10_000, retryMinMs: 5, retryMaxMs: 20 },
      ),
    ),
  );
  assert.equal(completed, 8);
  assert.equal(maxOverlap, 1, 'at most one contender may hold lock at any time');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

test('store-lock: async updateJsonAtomic and appendNdjsonAtomic enforce concurrency, revisions, and seq', async (t) => {
  const dir = makeTempDir(t, 'sp-async-store-');
  const jsonPath = path.join(dir, 'state.json');
  writeJsonAtomicSync(jsonPath, { graph_id: 'g1', graph_revision: 1, count: 0 });

  const updated = await updateJsonAtomic(
    jsonPath,
    async (doc) => {
      await new Promise((r) => setTimeout(r, 10));
      return { ...doc, count: doc.count + 1 };
    },
    { expectedRevision: 1 },
  );
  assert.equal(updated.graph_revision, 2);
  assert.equal(updated.count, 1);

  await assert.rejects(
    () => updateJsonAtomic(jsonPath, (doc) => doc, { expectedRevision: 1 }),
    (err) => err?.code === 'REVISION_CONFLICT' && err.expectedRevision === 1 && err.actualRevision === 2,
  );

  await Promise.all(
    Array.from({ length: 6 }, () =>
      updateJsonAtomic(jsonPath, async (doc) => {
        await new Promise((r) => setTimeout(r, 5));
        return { ...doc, count: doc.count + 1 };
      }),
    ),
  );
  const finalDoc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(finalDoc.count, 7);
  assert.equal(finalDoc.graph_revision, 8);

  const ledgerPath = path.join(dir, 'events.jsonl');
  fs.writeFileSync(ledgerPath, '{"seq":1,"ts":"2026-01-01T00:00:00Z","kind":"INIT"}\n{"seq":2,"broken', 'utf8');
  const appended = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      appendNdjsonAtomic(ledgerPath, { kind: 'EVENT', idx: i, note: `tok sk-proj-1234567890abcdef123456` }),
    ),
  );
  assert.deepEqual(
    appended.map((r) => r.seq).sort((a, b) => a - b),
    [2, 3, 4, 5, 6],
  );
  for (const rec of appended) {
    assert.match(rec.note, /<REDACTED_KEY>/);
  }
  const parsed = readNdjsonSafe(ledgerPath);
  assert.equal(parsed.corruptLines, 0);
  assert.equal(parsed.records.length, 6);
  assert.equal(parsed.lastSeq, 6);
});
}
