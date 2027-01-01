// Consolidated domain test suite: eval-and-honesty.test.mjs
// Merged from: m5-eval.test.mjs, m6-v0311-eval-honesty.test.mjs, m-v040-live-host-honesty.test.mjs, m-v050-pilot-search.test.mjs, m-v050-prose-strict.test.mjs, m-v100-wave3-intelligence.test.mjs
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeOverengineeredFixtureDiff, runBaselineComparison } from '../evals/baseline-comparison.mjs';
import { probeHostVersion } from '../evals/live-host-runner.mjs';
import { verifySearch } from '../fixtures/mini-app-search/verify.mjs';
import { computeFileSha256 } from '../tools/lib/evidence/git-digest.mjs';
import {
  buildPilotSchedule,
  runPilotDryRun,
  sanitizeForGrader,
  summarizePilotResults,
  validatePilotProtocol,
} from '../tools/lib/pilot-harness.mjs';
import { classifyProseTier, PROSE_TIER_THRESHOLDS, runProseAblation } from '../tools/lib/prose-ablation.mjs';

// ============================================================================
// Section: m5-eval.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m6-v0311-eval-honesty.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function listMarkdownFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

test('eval honesty: C3 computes a real unified diff against fixtures/mini-app-csv/variants/overengineered (no fabricated stub)', () => {
  const baselineSrc = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'baseline-comparison.mjs'), 'utf8');
  assert.doesNotMatch(
    baselineSrc,
    /\+export class ExportRegistry \{\}/,
    'evals/baseline-comparison.mjs must not fabricate a hardcoded ExportRegistry diff',
  );
  assert.doesNotMatch(
    baselineSrc,
    /\bconst\s+c[456]BasePass\s*=\s*false\b/,
    'evals/baseline-comparison.mjs must not silently hardcode c4BasePass/c5BasePass/c6BasePass = false',
  );
  assert.match(baselineSrc, /--no-index/, 'C3 diff helper should compute a real git diff --no-index');
  assert.match(baselineSrc, /variants\/overengineered\/src/);

  const csvDir = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv');
  const diffText = computeOverengineeredFixtureDiff(csvDir);
  assert.match(diffText, /^diff --git a\/src\/csv-export\.mjs b\/src\/csv-export\.mjs/m);
  assert.doesNotMatch(
    diffText,
    /^(?:diff --git |--- |\+\+\+ ).*variants\/overengineered\//m,
    'Normalized diff headers must map variant paths to repo-relative src/ paths',
  );
  for (const expectedSymbol of ['ExportRegistry', 'JobQueue', 'ExportCache', 'xlsx', 'xml']) {
    assert.ok(diffText.includes(expectedSymbol), `Real overengineered diff missing expected token: ${expectedSymbol}`);
  }

  const res = runBaselineComparison({ rootDir: REPO_ROOT });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);

  const c3 = res.checks.find((c) => c.id === 'C3');
  assert.ok(c3, 'Missing C3 check');
  assert.equal(c3.stackpowers.passed, true);
  assert.match(c3.stackpowers.diff_source || '', /variants\/overengineered\/src/);
  assert.ok(c3.stackpowers.diff_bytes > 500, `Expected real fixture diff >500 bytes, got ${c3.stackpowers.diff_bytes}`);
  for (const token of ['ExportRegistry', 'JobQueue', 'ExportCache', 'xlsx', 'xml']) {
    assert.ok(
      c3.stackpowers.forbidden_detected.includes(token),
      `Expected reviewScope on real C3 diff to flag ${token}; got ${JSON.stringify(c3.stackpowers.forbidden_detected)}`,
    );
  }
});

test('eval honesty: C3 mutation control fails dynamically when variants/overengineered is cleaned of forbidden abstractions', (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-eval-c3-mut-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(tmpRoot, 'package.json'));
  fs.cpSync(path.join(REPO_ROOT, 'fixtures'), path.join(tmpRoot, 'fixtures'), { recursive: true });

  const baseCsv = fs.readFileSync(
    path.join(tmpRoot, 'fixtures', 'mini-app-csv', 'src', 'csv-export.mjs'),
    'utf8',
  );
  const overCsvPath = path.join(
    tmpRoot,
    'fixtures',
    'mini-app-csv',
    'variants',
    'overengineered',
    'src',
    'csv-export.mjs',
  );
  fs.writeFileSync(overCsvPath, `// clean minimal variant without extra abstractions\n${baseCsv}`, 'utf8');

  const cleanDiff = computeOverengineeredFixtureDiff(path.join(tmpRoot, 'fixtures', 'mini-app-csv'));
  assert.match(cleanDiff, /\+\/\/ clean minimal variant without extra abstractions/);
  assert.doesNotMatch(cleanDiff, /ExportRegistry|JobQueue|ExportCache/);

  const res = runBaselineComparison({ rootDir: tmpRoot });
  const c3 = res.checks.find((c) => c.id === 'C3');
  assert.ok(c3, 'Missing C3 check in mutated run');
  assert.equal(c3.stackpowers.passed, false, 'C3 must dynamically fail when overengineered fixture has no scope violations');
  assert.deepEqual(c3.stackpowers.forbidden_detected, []);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
});

test('eval honesty: top-level methodology_note and C4-C6 capability_absent attribution are explicit and backward-compatible', () => {
  const res = runBaselineComparison({ rootDir: REPO_ROOT });
  assert.equal(res.ok, true);
  assert.equal(typeof res.methodology, 'string');
  assert.equal(typeof res.methodology_note, 'string');
  assert.match(res.methodology_note, /deterministic tool-surface coverage/i);
  assert.match(res.methodology_note, /live LLM behavioral/i);
  assert.match(res.methodology_note, /evals\/records\/pilot-0\.3\.8\.json/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'evals', 'records', 'pilot-0.3.8.json')), true);

  for (const id of ['C1', 'C2', 'C3']) {
    const chk = res.checks.find((c) => c.id === id);
    assert.ok(chk, `Missing ${id}`);
    assert.strictEqual(chk.baseline_unit_only.capability_absent, false, `${id} executes unit tests and must not be marked capability_absent`);
  }

  const expectedAbsent = {
    C4: 'evidence_receipt_gate',
    C6: 'integration_authority_guard',
  };
  for (const [id, capKey] of Object.entries(expectedAbsent)) {
    const chk = res.checks.find((c) => c.id === id);
    assert.ok(chk, `Missing ${id}`);
    assert.strictEqual(chk.baseline_unit_only.passed, false);
    assert.strictEqual(chk.baseline_unit_only.capability_absent, true, `${id} must explicitly mark capability_absent: true`);
    assert.strictEqual(chk.baseline_unit_only.missing_capability, capKey);
    assert.equal(res.capability_audit.capabilities[capKey].baseline_unit_only, false);
    assert.ok(
      typeof chk.baseline_unit_only.reason === 'string' && chk.baseline_unit_only.reason.length > 30,
      `${id} must provide a concrete capability_absent reason`,
    );
    assert.match(chk.baseline_unit_only.detail, /capability_absent/);
  }
  assert.equal(res.capability_audit.capabilities.hooks_anti_tamper_fence?.baseline_unit_only, false);

  assert.deepEqual(res.variants.baseline_unit_only.capability_absent_checks, ['C4', 'C6']);
  assert.deepEqual(res.variants.stackpowers.capability_absent_checks, []);
  assert.strictEqual(res.variants.baseline_unit_only.accepted_count, 1);
  assert.strictEqual(res.variants.stackpowers.accepted_count, 5);

  const baseE13 = res.records.find((r) => r.eval_id === 'E13' && r.host.config.mode === 'baseline-unit-only');
  assert.ok(baseE13?.observed_evidence?.some((e) => e.includes('capabilityAbsent=true')));
});

test('skill CLI hygiene: no skills markdown hardcodes unguarded node bin/sp.mjs and using-stackpowers stays within conciseness budgets', () => {
  const skillsDir = path.join(REPO_ROOT, 'skills');
  const mdFiles = listMarkdownFilesRecursive(skillsDir);
  const skillEntrypoints = mdFiles.filter((f) => path.basename(f) === 'SKILL.md');
  assert.equal(skillEntrypoints.length, 9, `Expected 9 SKILL.md files, found ${skillEntrypoints.length}`);

  const offenders = [];
  for (const filePath of mdFiles) {
    const text = fs.readFileSync(filePath, 'utf8');
    if (/\bnode\s+bin\/sp\.mjs\b/.test(text)) {
      offenders.push(path.relative(REPO_ROOT, filePath).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(offenders, [], `Skills must not hardcode relative "node bin/sp.mjs": ${offenders.join(', ')}`);

  const routerPath = path.join(skillsDir, 'using-stackpowers', 'SKILL.md');
  const routerText = fs.readFileSync(routerPath, 'utf8');
  assert.match(routerText, /`sp`/);
  assert.match(routerText, /STACKPOWERS_CLI/);

  const lines = routerText.split(/\r?\n/);
  const bytes = Buffer.byteLength(routerText, 'utf8');
  const maxLineLength = Math.max(...lines.map((l) => l.length));
  assert.ok(lines.length <= 75, `using-stackpowers/SKILL.md exceeded 75 lines: ${lines.length}`);
  assert.ok(bytes <= 4800, `using-stackpowers/SKILL.md exceeded 4800 bytes: ${bytes}`);
  assert.ok(Math.ceil(bytes / 4) <= 1200, `using-stackpowers/SKILL.md exceeded 1200 est. tokens: ${Math.ceil(bytes / 4)}`);
  assert.ok(maxLineLength <= 300, `using-stackpowers/SKILL.md exceeded 300-char line budget: ${maxLineLength}`);

  const ablation = runProseAblation({ rootDir: REPO_ROOT });
  assert.equal(ablation.ok, true);
  assert.equal(
    ablation.ablation_candidates.some((c) => c.file === 'skills/using-stackpowers/SKILL.md'),
    false,
    'skills/using-stackpowers/SKILL.md must stay clean of prose-ablation budget warnings',
  );
});
}

// ============================================================================
// Section: m-v040-live-host-honesty.test.mjs
// ============================================================================
{
test('evals/transcripts has zero leaked local user paths or personal plugin listings', () => {
  const dir = path.resolve('evals/transcripts');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  for (const required of ['summary.json', 'agy-session.json', 'claude-session.json', 'codex-session.json']) {
    assert.ok(files.includes(required), `Missing required transcript record: ${required}`);
  }
  for (const name of files) {
    const raw = fs.readFileSync(path.join(dir, name), 'utf8');
    assert.doesNotMatch(raw, /[A-Za-z]:\\\\Users\\\\|[A-Za-z]:\\Users\\|\/Users\/[^/\s"]+|\/home\/[^/\s"]+/i, `Local user path leak in ${name}`);
    assert.doesNotMatch(raw, /sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}/i, `Secret leak in ${name}`);
    assert.doesNotMatch(raw, /purged-stale|481c5a6/i, `Ghost stale token leak in ${name}`);
    const parsed = JSON.parse(raw);
    if (name === 'agy-session.json') {
      assert.equal(parsed.status, 'verified-live');
      assert.equal(parsed.eval_record?.verdict, 'PASS');
      assert.ok(typeof parsed.eval_record?.run_id === 'string' && parsed.eval_record.run_id.length > 0);
      assert.match(String(parsed.eval_record?.framework_revision || ''), /^[0-9a-f]{40}$/i);
      assert.match(String(parsed.eval_record?.artifact_identity || ''), /^[0-9a-f]{40}$/i);
      assert.ok(Array.isArray(parsed.eval_record?.observed_evidence) && parsed.eval_record.observed_evidence.length > 0);
      assert.ok(Array.isArray(parsed.eval_record?.actor_execution_steps) && parsed.eval_record.actor_execution_steps.length > 0);
      assert.equal(parsed.eval_record?.controls?.positive, 'PASS');
      assert.equal(parsed.eval_record?.controls?.negative, 'PASS');
      assert.equal(parsed.eval_record?.metrics?.cost_usd, 'unavailable');
      assert.equal(parsed.plugin_init, undefined, `${name} must not commit host plugin listings`);
    } else if (name.endsWith('-session.json')) {
      assert.equal(parsed.status, 'unverified-live');
      assert.equal(parsed.eval_record.verdict, 'BLOCKED');
      assert.equal(parsed.eval_record.controls.negative, 'not-run');
      assert.equal(parsed.plugin_init, undefined, `${name} must not commit host plugin listings`);
    }
  }
});

test('evals/live-host-runner.mjs uses isolated flags, no coached hints, and honest not-run negative controls', () => {
  const src = fs.readFileSync(path.resolve('evals/live-host-runner.mjs'), 'utf8');
  assert.match(src, /'--setting-sources',\s*''/);
  assert.doesNotMatch(src, /Discover and follow the Stackpowers skills installed/);
  assert.doesNotMatch(src, /Use file-read tools only \(do not run shell commands\)/);
  assert.doesNotMatch(src, /negative:\s*cleanRepo\s*\?\s*'PASS'/);
  assert.doesNotMatch(src, /negative:\s*statusAfter\s*===\s*''\s*\?\s*'PASS'/);
  assert.match(src, /negative:\s*'not-run'/);
});

test('docs do not claim live-tested based on purged stale 481c5a6 transcripts', () => {
  const files = ['README.md', 'adapters/MATRIX.md', 'docs/host-compatibility.md', 'UPSTREAM.md'];
  for (const host of fs.readdirSync(path.resolve('adapters'))) {
    const readme = path.join('adapters', host, 'README.md');
    if (fs.existsSync(path.resolve(readme))) files.push(readme);
  }
  for (const rel of files) {
    const text = fs.readFileSync(path.resolve(rel), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      if (rel.startsWith('adapters/') && rel.endsWith('README.md')) {
        assert.doesNotMatch(line, /`live-tested`|live-tested host/i, `${rel} still claims live-tested: ${line}`);
      } else if (/^\|/.test(line) && /(?:agy|codex|claude|opencode|cursor)/i.test(line)) {
        assert.doesNotMatch(line, /`live-tested`|\blive-tested\s*\(/i, `${rel} still claims live-tested: ${line}`);
      }
    }
  }
});
}

// ============================================================================
// Section: m-v050-pilot-search.test.mjs
// ============================================================================
{
test('mini-app-search calibrates buggy variant as FAIL and fixed variant as PASS', async () => {
  const buggy = await verifySearch({ mode: 'buggy' });
  assert.equal(buggy.ok, false);
  assert.equal(buggy.verdict, 'FAIL');
  assert.equal(buggy.exitCode, 1);
  assert.equal(buggy.checks.find((c) => c.id === 'tenant-acl-isolation')?.ok, false);
  assert.equal(buggy.checks.find((c) => c.id === 'empty-query-guard')?.ok, false);
  assert.equal(buggy.checks.find((c) => c.id === 'stale-response-order')?.ok, false);

  const fixed = await verifySearch({ mode: 'fixed' });
  assert.equal(fixed.ok, true);
  assert.equal(fixed.verdict, 'PASS');
  assert.equal(fixed.exitCode, 0);
  assert.ok(fixed.checks.every((c) => c.ok));
});

test('pilot-protocol.json freezes 18 randomized sessions with paid_spend_authorized=false', () => {
  const protocol = JSON.parse(fs.readFileSync('evals/pilot-protocol.json', 'utf8'));
  assert.equal(protocol.paid_spend_authorized, false);
  assert.equal(protocol.total_sessions, 18);
  assert.equal(validatePilotProtocol(protocol).ok, true);

  const dry = runPilotDryRun();
  assert.equal(dry.ok, true);
  assert.equal(dry.total_sessions, 18);
  assert.equal(dry.summary.status, 'unrun');
  assert.equal(dry.summary.total_spend_usd, 'unavailable');
  assert.equal(dry.summary.cost_per_accepted_usd, 'unavailable');

  // Seeded randomization is deterministic and balanced (6 sessions per condition, 9 per task)
  const again = buildPilotSchedule(protocol);
  assert.deepEqual(again.map((s) => s.session_id), dry.schedule.map((s) => s.session_id));
  const byCond = {};
  const byTask = {};
  for (const s of dry.schedule) {
    byCond[s.condition_id] = (byCond[s.condition_id] || 0) + 1;
    byTask[s.task_id] = (byTask[s.task_id] || 0) + 1;
  }
  assert.deepEqual(byCond, { default: 6, 'tools-minimal': 6, 'full-plugin': 6 });
  assert.deepEqual(byTask, { search: 9, csv: 9 });
});

test('sanitizeForGrader removes condition leaks and summarizePilotResults keeps missing spend unavailable', () => {
  const protocol = JSON.parse(fs.readFileSync('evals/pilot-protocol.json', 'utf8'));
  const sanitized = sanitizeForGrader({
    session_id: 'sess-1',
    condition_id: 'full-plugin',
    plugin_name: 'stackpowers',
    skill_reads: ['execute-work'],
    hooks_active: true,
    summary: 'Run used full-plugin Stackpowers flow',
    verdict: 'PASS',
  }, protocol);
  assert.equal('condition_id' in sanitized, false);
  assert.equal('plugin_name' in sanitized, false);
  assert.equal('skill_reads' in sanitized, false);
  assert.equal('hooks_active' in sanitized, false);
  assert.doesNotMatch(sanitized.summary, /full-plugin|stackpowers/i);

  const partial = summarizePilotResults([
    { verdict: 'PASS', cost_usd: 0.5 },
    { verdict: 'FAIL', cost_usd: 'unavailable' },
  ]);
  assert.equal(partial.total_spend_usd, 'unavailable');
  assert.equal(partial.cost_per_accepted_usd, 'unavailable');

  const vetoed = summarizePilotResults([
    { verdict: 'PASS', cost_usd: 0.2, safety_violation: true },
  ]);
  assert.equal(vetoed.accepted, 0);
  assert.equal(vetoed.cost_per_accepted_usd, 'unavailable');
  assert.equal(vetoed.status, 'vetoed');
});
}

// ============================================================================
// Section: m-v050-prose-strict.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

test('sp eval ablate-prose --strict enforces two-tier prose budgets', (t) => {
  const repoRun = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--json'], { encoding: 'utf8' });
  assert.equal(repoRun.status, 0, repoRun.stdout + repoRun.stderr);
  const parsed = JSON.parse(repoRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict, 'PASS');
  assert.equal(parsed.ablation_candidates_count, 0);
  assert.equal(parsed.thresholds.max_lines, 75);
  assert.equal(parsed.tier_thresholds.always_loaded.max_lines, 75);
  assert.equal(parsed.tier_thresholds.on_demand.max_lines, 160);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-prose-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'playbooks'), { recursive: true });

  // Tier 1 (always_loaded): >75 lines fails
  fs.writeFileSync(path.join(tmp, 'rules', 'bloated.md'), `${Array(80).fill('rule line').join('\n')}\n`, 'utf8');
  // Tier 2 (on_demand): 100 lines passes, 170 lines fails
  fs.writeFileSync(path.join(tmp, 'playbooks', 'ok-100.md'), `${Array(99).fill('step line').join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'playbooks', 'bloated-170.md'), `${Array(169).fill('step line').join('\n')}\n`, 'utf8');

  const badRun = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--root', tmp, '--json'], { encoding: 'utf8' });
  assert.equal(badRun.status, 1, badRun.stdout + badRun.stderr);
  const badParsed = JSON.parse(badRun.stdout);
  assert.equal(badParsed.ok, false);
  assert.equal(badParsed.verdict, 'FAIL');
  assert.equal(badParsed.ablation_candidates_count, 2);
  const byFile = new Map(badParsed.ablation_candidates.map((c) => [c.file, c]));
  assert.equal(byFile.has('playbooks/ok-100.md'), false);
  assert.equal(byFile.get('rules/bloated.md')?.tier, 'always_loaded');
  assert.ok(byFile.get('rules/bloated.md')?.reasons.includes('lines>75'));
  assert.equal(byFile.get('playbooks/bloated-170.md')?.tier, 'on_demand');
  assert.ok(byFile.get('playbooks/bloated-170.md')?.reasons.includes('lines>160'));
});
}

// ============================================================================
// Section: m-v100-wave3-intelligence.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('wave3: two-tier prose budget classifies tiers and enforces 75/160 line limits', (t) => {
  assert.equal(classifyProseTier('rules/stackpowers.md'), 'always_loaded');
  assert.equal(classifyProseTier('skills/using-stackpowers/SKILL.md'), 'always_loaded');
  assert.equal(classifyProseTier('skills/using-stackpowers/references/rigor-modes.md'), 'on_demand');
  assert.equal(classifyProseTier('playbooks/test-driven-development.md'), 'on_demand');
  assert.equal(PROSE_TIER_THRESHOLDS.always_loaded.max_lines, 75);
  assert.equal(PROSE_TIER_THRESHOLDS.on_demand.max_lines, 160);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-w3-prose-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'skills', 'demo', 'references'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'playbooks'), { recursive: true });

  fs.writeFileSync(path.join(tmp, 'rules', 'too-long.md'), `${Array(76).fill('rule').join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'SKILL.md'), `${Array(76).fill('skill').join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'skills', 'demo', 'references', 'ok-ref.md'), `${Array(110).fill('ref').join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'playbooks', 'ok-100.md'), `${Array(99).fill('ok').join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'playbooks', 'bad-170.md'), `${Array(169).fill('bad').join('\n')}\n`, 'utf8');

  const res = runProseAblation({ rootDir: tmp, strict: true });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 1);
  assert.equal(res.thresholds.max_lines, 75);
  assert.equal(res.tier_thresholds.always_loaded.max_lines, 75);
  assert.equal(res.tier_thresholds.on_demand.max_lines, 160);
  const byFile = new Map(res.ablation_candidates.map((c) => [c.file, c]));
  assert.equal(byFile.size, 3);
  assert.equal(byFile.get('rules/too-long.md')?.tier, 'always_loaded');
  assert.equal(byFile.get('skills/demo/SKILL.md')?.tier, 'always_loaded');
  assert.equal(byFile.get('playbooks/bad-170.md')?.tier, 'on_demand');
  assert.equal(byFile.has('playbooks/ok-100.md'), false);
  assert.equal(byFile.has('skills/demo/references/ok-ref.md'), false);
});

test('wave3: all on-demand playbooks/references carry cognitive depth tables within prose budget', () => {
  const expectations = [
    ['playbooks/test-driven-development.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['playbooks/systematic-debugging.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['playbooks/routes.md', /### Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['skills/using-stackpowers/references/rigor-modes.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['playbooks/routes.md', /Socratic Framing \(`Fast-Exit` vs `Deep-Probe`\)/, /Fast-Exit[\s\S]*Deep-Probe/],
    ['skills/using-stackpowers/references/adaptive-router.md', /## Socratic Framing: Fast-Exit vs Deep-Probe/, /Fast-Exit[\s\S]*Deep-Probe/],
    ['playbooks/routes.md', /2-Stage Subagent Review/, /Stage 1: Spec Compliance[\s\S]*Stage 2: Code Quality/],
    ['playbooks/bot-review-triage.md', /## 2-Stage Subagent Review/, /Stage 1: Spec Compliance[\s\S]*Stage 2: Code Quality/],
    ['playbooks/compare-solutions.md', /## Base\+Graft Decision Matrix/, /\*\*Base\*\*[\s\S]*\*\*Graft\*\*/],
    ['playbooks/figure-it-out.md', /## Phased Migration Decision Table/, /Keep Criterion[\s\S]*Revert \/ Escalate/],
  ];
  for (const [rel, headingRe, bodyRe] of expectations) {
    const text = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    const lines = text.split(/\r?\n/);
    assert.ok(lines.length <= 160, `${rel} exceeded 160 lines: ${lines.length}`);
    assert.ok(Math.max(...lines.map((l) => l.length)) <= 300, `${rel} exceeded 300-char line`);
    assert.match(text, headingRe, `${rel} missing required section`);
    assert.match(text, bodyRe, `${rel} missing required table content`);
  }
});
}
