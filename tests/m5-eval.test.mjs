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

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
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
  assert.match(rec.eval_id, /^E(0[1-9]|[12][0-9]|3[0-2])$/, `${label}: invalid eval_id "${rec.eval_id}"`);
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

test('sp eval list --json returns all 32 scenarios E01..E32', () => {
  const res = runSp(['eval', 'list', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.json && res.json.ok === true);
  assert.equal(res.json.total, 32);
  assert.equal(res.json.scenarios.length, 32);
  for (let i = 1; i <= 32; i++) {
    const id = `E${String(i).padStart(2, '0')}`;
    assert.ok(res.json.scenarios.some((s) => s.id === id && s.eval_id === id), `Missing ${id}`);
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

test('sp eval run --tier all --json runs all 32 E01..E32 scenarios cleanly and leaves REPO_ROOT untouched', () => {
  const res = runSp(['eval', 'run', '--tier', 'all', '--json']);
  assert.equal(res.status, 0, `--tier all failed: ${res.stdout}\n${res.stderr}`);
  assert.ok(res.json && res.json.total === 32, `Expected 32, got ${res.json?.total}`);
  assert.equal(res.json.passed, 32);
  assert.equal(res.json.failed, 0);
  assert.equal(res.json.skipped, 0);
  assert.equal(res.json.scenarios.length, 32);
  assert.equal(res.json.results.length, 32);
  for (let i = 1; i <= 32; i++) {
    const id = `E${String(i).padStart(2, '0')}`;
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

test('sp eval baseline compares baseline, superpowers, pstack, and stackpowers with honest telemetry', () => {
  const res = runSp(['eval', 'baseline', '--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(res.json && res.json.ok === true);
  assert.ok(res.json.variants && res.json.variants.baseline && res.json.variants.superpowers && res.json.variants.pstack && res.json.variants.stackpowers);
  assert.ok(res.json.variants.stackpowers.accepted_rate > res.json.variants.baseline.accepted_rate);
  assert.strictEqual(res.json.variants.stackpowers.metrics.tokens_in, 'unavailable');
  assert.strictEqual(res.json.variants.stackpowers.metrics.cost_usd, 'unavailable');
  assert.ok(Array.isArray(res.json.records) && res.json.records.length >= 3);
  for (const rec of res.json.records) {
    assertValidEvalResultRecord(rec, `baseline:${rec.eval_id}`);
  }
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
