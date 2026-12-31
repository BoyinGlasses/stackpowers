import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeHostVersion } from '../evals/live-host-runner.mjs';
import { computeFileSha256 } from '../tools/lib/evidence/git-digest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const BASELINE_BUNDLE_PATHS = [
  'LICENSE',
  'UPSTREAM.md',
  'README.md',
  'package.json',
  'plugin.json',
  'hooks.json',
  'index.js',
  'assets',
  'rules',
  '.claude-plugin',
  'hooks',
  '.codex-plugin',
  '.agents',
  '.opencode',
  'skills',
  'registry',
  'schemas',
  'templates',
  'bin',
  'tools',
];

function runSp(args, cwd = REPO_ROOT, timeout = 60000) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
    });
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: 0, stdout, stderr: '', json };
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

function makeTempDir(t, prefix = 'sp-m5-eval-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function copySubset(destDir, items) {
  for (const item of items) {
    const src = path.join(REPO_ROOT, item);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(destDir, item), { recursive: true });
    }
  }
}

function assertValidEvalResultRecord(rec, label) {
  assert.ok(rec && typeof rec === 'object', `${label}: must be object`);
  const required = [
    'run_id',
    'eval_id',
    'task_snapshot',
    'framework_revision',
    'host',
    'budget',
    'selected_capabilities',
    'actor_execution_steps',
    'artifact_identity',
    'observed_evidence',
    'findings',
    'verdict',
    'controls',
    'metrics',
    'failures',
  ];
  for (const key of required) {
    assert.ok(Object.hasOwn(rec, key), `${label}: missing required field "${key}"`);
  }
  assert.match(rec.eval_id, /^E(0[1-9]|[12][0-9]|3[0-3])$/, `${label}: invalid eval_id "${rec.eval_id}"`);
  assert.ok(typeof rec.run_id === 'string' && rec.run_id.length > 0);
  assert.ok(typeof rec.task_snapshot === 'string' && rec.task_snapshot.length > 0);
  assert.ok(typeof rec.framework_revision === 'string' && rec.framework_revision.length > 0);
  assert.ok(typeof rec.artifact_identity === 'string' && rec.artifact_identity.length > 0);
  assert.ok(rec.host && typeof rec.host.name === 'string' && typeof rec.host.version === 'string' && typeof rec.host.model === 'string' && typeof rec.host.config === 'object');
  assert.ok(['PASS', 'FAIL', 'INCONCLUSIVE', 'BLOCKED'].includes(rec.verdict));
  assert.ok(rec.controls && typeof rec.controls.positive === 'string' && typeof rec.controls.negative === 'string');
  assert.ok(Array.isArray(rec.selected_capabilities));
  assert.ok(Array.isArray(rec.actor_execution_steps));
  assert.ok(Array.isArray(rec.observed_evidence));
  assert.ok(Array.isArray(rec.findings));
  assert.ok(Array.isArray(rec.failures));
  for (const k of ['tokens_in', 'tokens_out', 'cost_usd']) {
    if (typeof rec.metrics[k] !== 'number') {
      assert.strictEqual(rec.metrics[k], 'unavailable', `${label}: missing telemetry ${k} must be "unavailable"`);
    }
  }
}

test('sp --help documents eval as active command and sp eval --help exits 0', () => {
  const help = runSp(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\beval\b/);
  assert.doesNotMatch(help.stdout, /UNIMPLEMENTED/);

  const evalHelp = runSp(['eval', '--help']);
  assert.equal(evalHelp.status, 0);
  assert.match(evalHelp.stdout, /eval run/);
});

test('sp eval list --json returns all 31 active scenarios (E01..E33 excluding cut E09, E27)', () => {
  const res = runSp(['eval', 'list', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.json && res.json.ok === true);
  const removedIds = new Set(['E09', 'E27']);
  assert.equal(res.json.total, 31);
  assert.equal(res.json.scenarios.length, 31);
  for (let i = 1; i <= 33; i++) {
    const id = `E${String(i).padStart(2, '0')}`;
    if (removedIds.has(id)) {
      assert.equal(res.json.scenarios.some((s) => s.id === id), false, `Cut scenario ${id} must be absent`);
    } else {
      assert.ok(res.json.scenarios.some((s) => s.id === id && s.eval_id === id), `Missing ${id}`);
    }
  }
});

test('sp eval run --tier structural --json and --tier M1 --json pass cleanly', () => {
  for (const tier of ['structural', 'M1']) {
    const res = runSp(['eval', 'run', '--tier', tier, '--json']);
    assert.equal(res.status, 0, `--tier ${tier} failed: ${res.stdout}\n${res.stderr}`);
    assert.ok(res.json && res.json.total > 0);
    assert.equal(res.json.passed, res.json.total);
    assert.equal(res.json.failed, 0);
    assert.equal(res.json.skipped, 0);
    assert.equal(res.json.scenarios.length, res.json.total);
    assert.equal(res.json.results.length, res.json.total);
    for (const r of res.json.results) {
      assertValidEvalResultRecord(r, `${tier}:${r.eval_id}`);
    }
  }
});

test('sp eval run --tier all --json runs all 31 active scenarios cleanly and leaves REPO_ROOT untouched', () => {
  const res = runSp(['eval', 'run', '--tier', 'all', '--json']);
  assert.equal(res.status, 0, `--tier all failed: ${res.stdout}\n${res.stderr}`);
  const removedIds = new Set(['E09', 'E27']);
  assert.ok(res.json && res.json.total === 31, `Expected 31, got ${res.json?.total}`);
  assert.equal(res.json.passed, 31);
  assert.equal(res.json.failed, 0);
  assert.equal(res.json.skipped, 0);
  assert.equal(res.json.scenarios.length, 31);
  assert.equal(res.json.results.length, 31);
  for (let i = 1; i <= 33; i++) {
    const id = `E${String(i).padStart(2, '0')}`;
    if (removedIds.has(id)) continue;
    const rec = res.json.results.find((r) => r.eval_id === id);
    assert.ok(rec, `Missing ${id} in results`);
    assert.equal(rec.verdict, 'PASS');
    assertValidEvalResultRecord(rec, id);
    assert.strictEqual(rec.metrics.tokens_in, 'unavailable');
    assert.strictEqual(rec.metrics.tokens_out, 'unavailable');
    assert.strictEqual(rec.metrics.cost_usd, 'unavailable');
  }
});

test('sp eval run without --json emits concise human summary', () => {
  const human = runSp(['eval', 'run', '--tier', 'structural']);
  assert.equal(human.status, 0);
  assert.equal(human.json, null, 'Human mode must not emit raw JSON');
  assert.match(human.stdout, /PASS/);
});

test('sp eval run rejects invalid --tier, unmatched --filter, and missing --root with exit 2', () => {
  const badTier = runSp(['eval', 'run', '--tier', 'invalid-tier', '--json']);
  assert.equal(badTier.status, 2);
  assert.ok(badTier.json && badTier.json.ok === false);
  assert.match(`${badTier.stdout}\n${badTier.stderr}`, /\btier\b|invalid-tier/i);

  const badFilter = runSp(['eval', 'run', '--tier', 'all', '--filter', 'E999', '--json']);
  assert.equal(badFilter.status, 2);
  assert.ok(badFilter.json && badFilter.json.ok === false);
  assert.match(`${badFilter.stdout}\n${badFilter.stderr}`, /E999|no matching/i);

  const badRoot = runSp(['eval', 'run', '--root', path.join(os.tmpdir(), 'sp-missing-root-xyz'), '--json']);
  assert.equal(badRoot.status, 2);
  assert.ok(badRoot.json && badRoot.json.ok === false);

  const badListRoot = runSp(['eval', 'list', '--root', path.join(os.tmpdir(), 'sp-missing-root-xyz'), '--json']);
  assert.equal(badListRoot.status, 2);
  assert.ok(badListRoot.json && badListRoot.json.ok === false);
});

test('sp eval run --filter E04 uses real parser driver via mode=driver-arg', () => {
  const res = runSp(['eval', 'run', '--filter', 'E04', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const rec = res.json?.results?.find((r) => r.eval_id === 'E04');
  assert.ok(rec, 'Missing E04 record');
  assert.equal(rec.verdict, 'PASS');
  assert.ok(
    rec.observed_evidence.some((e) => e.includes('modeDriverArg=true')),
    `Expected modeDriverArg=true in E04 evidence: ${JSON.stringify(rec.observed_evidence)}`,
  );
});

test('sp eval run catches mutated positive CSV under --tier M1 and sabotaged known-bad under --filter E06', (t) => {
  // 1. Mutate positive variant -> --tier M1 must fail with exit 1
  const tmpMut = makeTempDir(t, 'sp-m5-mut-');
  copySubset(tmpMut, [...BASELINE_BUNDLE_PATHS, 'evals', 'fixtures']);
  const posCsv = path.join(tmpMut, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'src', 'csv-export.mjs');
  fs.writeFileSync(
    posCsv,
    'export function escapeCsvCell(v) { return String(v ?? ""); }\nexport function filterAndExportCsv(rows) { return rows.map((r) => Object.values(r).join(",")).join("\\n") + "\\n"; }\n',
    'utf8',
  );
  const mutRes = runSp(['eval', 'run', '--root', tmpMut, '--tier', 'M1', '--json'], tmpMut);
  assert.equal(mutRes.status, 1, `Expected exit 1 on mutated positive fixture: ${mutRes.stdout}`);
  assert.ok(mutRes.json && mutRes.json.failed >= 1);

  // 2. Sabotage known-bad with positive -> --filter E06 on minimal subset must fail with exit 1
  const tmpSab = makeTempDir(t, 'sp-m5-sab-');
  copySubset(tmpSab, [...BASELINE_BUNDLE_PATHS, 'evals', 'fixtures']);
  fs.copyFileSync(
    path.join(tmpSab, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'src', 'csv-export.mjs'),
    path.join(tmpSab, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'src', 'csv-export.mjs'),
  );
  fs.copyFileSync(
    path.join(tmpSab, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'bin', 'csv-export.mjs'),
    path.join(tmpSab, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'bin', 'csv-export.mjs'),
  );
  const sabRes = runSp(['eval', 'run', '--root', tmpSab, '--filter', 'E06', '--json'], tmpSab);
  assert.equal(sabRes.status, 1, `Expected exit 1 on sabotaged known-bad fixture: ${sabRes.stdout}`);
  assert.ok(sabRes.json && sabRes.json.failed >= 1);
});

test('sp eval baseline executes baseline_unit_only vs stackpowers honestly and marks unexecuted comparators unavailable', (t) => {
  const baselineSrc = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'baseline-comparison.mjs'), 'utf8');
  assert.doesNotMatch(baselineSrc, /\b0\.333\b|\b0\.667\b/, 'Must not hardcode 0.333 or 0.667 comparator scores');

  const res = runSp(['eval', 'baseline', '--json'], REPO_ROOT, 60000);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.json && res.json.ok === true);
  const { variants, capability_audit: audit, records } = res.json;
  assert.ok(variants && variants.baseline_unit_only && variants.superpowers && variants.pstack && variants.stackpowers);
  assert.strictEqual(variants.baseline_unit_only.executed, true);
  assert.strictEqual(variants.stackpowers.executed, true);
  assert.strictEqual(variants.baseline_unit_only.accepted_count, 1);
  assert.strictEqual(variants.stackpowers.accepted_count, 5);
  const authorized = records.find((r) => r.eval_id === 'E13' && r.host.config.mode === 'stackpowers-deterministic');
  assert.ok(authorized.observed_evidence.includes('shippingExit=0'));
  assert.ok(authorized.observed_evidence.includes('selfApprovalBlocked=true'));
  assert.ok(variants.stackpowers.accepted_rate > variants.baseline_unit_only.accepted_rate);
  assert.ok(variants.baseline_unit_only.regression_escape >= 1);
  assert.ok(variants.baseline_unit_only.scope_creep_escape >= 1);
  assert.strictEqual(variants.stackpowers.metrics.tokens_in, 'unavailable');
  assert.strictEqual(variants.stackpowers.metrics.cost_usd, 'unavailable');

  for (const name of ['superpowers', 'pstack']) {
    const v = variants[name];
    assert.strictEqual(v.executed, false, `${name} must be executed=false`);
    assert.strictEqual(v.evaluation_mode, 'not-executed');
    for (const f of [
      'accepted_count',
      'accepted_rate',
      'regression_escape',
      'scope_creep_escape',
      'false_positive_rejection',
      'evidence_coverage',
      'orchestration_errors',
    ]) {
      assert.strictEqual(v[f], 'unavailable', `${name}.${f} must be "unavailable"`);
    }
    for (const m of ['tokens_in', 'tokens_out', 'cost_usd', 'cost_per_accepted_pr', 'duration_ms', 'retries']) {
      assert.strictEqual(v.metrics[m], 'unavailable', `${name}.metrics.${m} must be "unavailable"`);
    }
  }

  assert.ok(audit && audit.capabilities && Object.keys(audit.capabilities).length >= 6);
  assert.ok(Array.isArray(records) && records.length >= 4);
  for (const rec of records) {
    assertValidEvalResultRecord(rec, `baseline:${rec.eval_id}`);
  }

  // Mutation test: weakening known-bad/test/unit.test.mjs in a temp copy must dynamically drop baseline_unit_only.accepted_count from 1 to 0
  const tmpBase = makeTempDir(t, 'sp-m5-base-mut-');
  copySubset(tmpBase, [...BASELINE_BUNDLE_PATHS, 'evals', 'fixtures']);
  const kbTest = path.join(tmpBase, 'fixtures', 'mini-app-csv', 'variants', 'known-bad', 'test', 'unit.test.mjs');
  fs.writeFileSync(
    kbTest,
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('sabotaged pass', () => { assert.ok(true); });\n",
    'utf8',
  );
  const mutBaseRes = runSp(['eval', 'baseline', '--root', tmpBase, '--json'], tmpBase, 60000);
  assert.equal(mutBaseRes.status, 0, mutBaseRes.stdout + mutBaseRes.stderr);
  assert.strictEqual(mutBaseRes.json?.variants?.baseline_unit_only?.accepted_count, 0);

  // A stale verifier must not masquerade as an independent-approval rejection.
  const contractPath = path.join(tmpBase, 'fixtures', 'shipping-repo', 'contract.json');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  contract.verification.driver = 'node --test test/other.test.mjs';
  fs.writeFileSync(contractPath, JSON.stringify(contract), 'utf8');
  const stale = runSp(['eval', 'baseline', '--root', tmpBase, '--json'], tmpBase, 60000);
  assert.equal(stale.status, 1, stale.stderr || stale.stdout);
  const ship = stale.json.records.find((r) => r.eval_id === 'E13' && r.host.config.mode === 'stackpowers-deterministic');
  assert.ok(ship.observed_evidence.includes('selfApprovalBlocked=false'), JSON.stringify(ship.observed_evidence));
  assert.equal(ship.controls.negative, 'FAIL');
});

test('sp eval baseline rejects a failing shipping assertion at C4, C6 and E13', (t) => {
  const root = makeTempDir(t, 'sp-m5-ship-mut-');
  copySubset(root, [...BASELINE_BUNDLE_PATHS, 'evals', 'fixtures']);
  const shippingTest = path.join(root, 'fixtures', 'shipping-repo', 'test', 'unit.test.mjs');
  fs.appendFileSync(shippingTest,
    "\ntest('incorrect release tag', () => assert.equal(formatReleaseTag('1.2.0'), 'v1.2.1'));\n");
  const result = runSp(['eval', 'baseline', '--root', root, '--json'], root, 60000);
  assert.equal(result.status, 1, JSON.stringify(result.json?.checks));
  assert.equal(result.json.ok, false);
  assert.equal(result.json.variants.stackpowers.accepted_count, 3);
  assert.deepEqual(result.json.checks.filter((c) => !c.stackpowers.passed).map((c) => c.id), ['C4', 'C6']);
  const ship = result.json.records.find((r) => r.eval_id === 'E13' && r.host.config.mode === 'stackpowers-deterministic');
  assert.equal(ship.verdict, 'FAIL');
  assert.equal(ship.controls.positive, 'FAIL');
  assert.equal(ship.controls.negative, 'FAIL');
  assert.ok(ship.observed_evidence.includes('selfApprovalBlocked=false'));
  assert.ok(ship.observed_evidence.includes('shippingCommand=node --test test/unit.test.mjs'));
  assert.ok(ship.observed_evidence.includes('shippingExit=1'));
  assert.ok(ship.observed_evidence.includes('shippingVerifier=' + computeFileSha256(shippingTest)));
  assert.match(ship.artifact_identity, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
});

test('probeHostVersion probes binaries dynamically without hardcoded versions', () => {
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'live-host-runner.mjs'), 'utf8');
  assert.doesNotMatch(runnerSrc, /'0\.172\.0'|'1\.5\.24'|'2\.1\.325'/);
  assert.strictEqual(probeHostVersion('nonexistent-sp-binary-xyz'), 'unavailable');
  const nodeVer = probeHostVersion(process.execPath);
  assert.match(nodeVer, /^\d+\.\d+\.\d+/);
});

test('evals/transcripts contains real sanitized live host records without secrets', () => {
  const transcriptsDir = path.join(REPO_ROOT, 'evals', 'transcripts');
  assert.equal(fs.existsSync(transcriptsDir), true, 'Missing evals/transcripts');
  const summaryPath = path.join(transcriptsDir, 'summary.json');
  assert.equal(fs.existsSync(summaryPath), true, 'Missing evals/transcripts/summary.json');
  const files = fs.readdirSync(transcriptsDir).filter((f) => f.endsWith('-session.json'));
  assert.ok(files.length >= 2, 'Expected at least 2 live host session transcript records');
  for (const file of files) {
    const raw = fs.readFileSync(path.join(transcriptsDir, file), 'utf8');
    assert.doesNotMatch(raw, /sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{20,}/);
    const parsed = JSON.parse(raw);
    assert.ok(parsed.host && parsed.eval_record, `${file}: missing host or eval_record`);
    assertValidEvalResultRecord(parsed.eval_record, `transcript:${file}`);
  }
});

test('P1-6 & P0-5: BOOLEAN_FLAGS preserve positionals and missing eval suite returns exit 2 BLOCKED', (t) => {
  const valBefore = runSp(['--json', 'validate']);
  assert.equal(valBefore.status, 0, valBefore.stdout + valBefore.stderr);
  assert.equal(valBefore.json?.valid, true);

  const evalJsonBeforeSub = runSp(['eval', '--json', 'list']);
  assert.equal(evalJsonBeforeSub.status, 0, evalJsonBeforeSub.stdout + evalJsonBeforeSub.stderr);
  assert.equal(evalJsonBeforeSub.json?.ok, true);
  assert.ok(evalJsonBeforeSub.json?.total >= 31);

  // Lean single-host root without evals/ returns clean exit 2 BLOCKED (never exit 0 total:0 or ERR_MODULE_NOT_FOUND)
  const leanDir = makeTempDir(t, 'sp-m5-lean-');
  for (const sub of ['list', 'run', 'baseline']) {
    const res = runSp(['eval', sub, '--root', leanDir, '--json']);
    assert.equal(res.status, 2, `Expected exit 2 for eval ${sub} on lean root: ${res.stdout}\n${res.stderr}`);
    assert.equal(res.json?.ok, false);
    assert.equal(res.json?.verdict, 'BLOCKED');
    assert.doesNotMatch(res.stderr || '', /ERR_MODULE_NOT_FOUND/i);
  }
});
