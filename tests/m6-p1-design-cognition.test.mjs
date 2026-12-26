import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initContract } from '../tools/lib/contract-init.mjs';
import { recallGitHistory } from '../tools/lib/context-compiler.mjs';
import { vetPerfBenchmark } from '../tools/lib/perf-vet.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('Pillar 6: sp contract init generates 12-field schema-valid contract in <100ms and respects --dry-run', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-contract-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });

    initContract({ prompt: 'Warmup contract init probe', repoDir: tmpDir, dryRun: true });
    const dryRes = initContract({
      prompt: 'Fix CSV quote escaping bug in src/csv.mjs',
      repoDir: tmpDir,
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.saved, false);
    assert.equal(dryRes.dry_run, true);
    assert.ok(dryRes.duration_ms < 100, `Expected <100ms contract init, got ${dryRes.duration_ms}ms`);
    assert.equal(fs.existsSync(path.join(tmpDir, '.stackpowers', 'contract.json')), false);

    // Check all 12 required schema fields
    const required12 = [
      'id',
      'revision',
      'intent',
      'goal',
      'non_goals',
      'invariants',
      'acceptance',
      'verification',
      'scope',
      'endpoint',
      'authority',
      'budget',
    ];
    for (const key of required12) {
      assert.ok(key in dryRes.contract, `Missing required contract field: ${key}`);
    }
    assert.deepEqual(dryRes.contract.scope.allowed_paths, ['src/csv.mjs', 'tests/**', 'test/**', '**/*.test.*', '**/*.spec.*']);
    assert.equal(dryRes.contract.authority.allow_write, true);
    assert.equal(dryRes.contract.authority.allow_merge, false);

    // Read-only explain prompt enforces forbidden_writes & allow_write=false
    const roRes = initContract({
      prompt: 'Explain how src/csv.mjs parses escaped quotes',
      repoDir: tmpDir,
      dryRun: true,
    });
    assert.equal(roRes.contract.endpoint, 'explain');
    assert.equal(roRes.contract.scope.forbidden_writes, true);
    assert.equal(roRes.contract.authority.allow_write, false);

    // CLI write & --dry-run test
    const cliDry = runSp(['contract', 'init', '--prompt', 'Add batch parser', '--repo', tmpDir, '--dry-run', '--json']);
    assert.equal(cliDry.status, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, '.stackpowers', 'contract.json')), false);

    const cliSave = runSp(['contract', 'init', '--prompt', 'Add batch parser', '--repo', tmpDir, '--json']);
    assert.equal(cliSave.status, 0);
    const parsed = JSON.parse(cliSave.stdout);
    assert.equal(parsed.saved, true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.stackpowers', 'contract.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pillar 6: sp context recall --git strictly separates [record], [inference], and [unrecorded]', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-git-recall-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test Dev'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });

    fs.writeFileSync(path.join(tmpRepo, 'calc.mjs'), 'export function computeTax(n) { return n * 0.1; }\n', 'utf8');
    execFileSync('git', ['add', 'calc.mjs'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(tax): add computeTax helper'], { cwd: tmpRepo, stdio: 'ignore' });

    const hit = recallGitHistory({ repoDir: tmpRepo, symbol: 'computeTax' });
    assert.equal(hit.ok, true);
    assert.ok(hit.record.length >= 1);
    assert.match(hit.record[0], /computeTax/);
    assert.ok(hit.inference.length >= 1);
    assert.match(hit.inference[0], /calc\.mjs/);
    assert.ok(hit.unrecorded.length >= 1, 'Commit without body should flag deeper why as [unrecorded]');
    assert.match(hit.brief, /## \[record\]/);
    assert.match(hit.brief, /## \[inference\]/);
    assert.match(hit.brief, /## \[unrecorded\]/);

    // Non-existent symbol must explicitly record [unrecorded] instead of fabricating intent
    const miss = runSp(['context', 'recall', '--git', '--symbol', 'nonExistentSymbol999', '--repo', tmpRepo, '--json']);
    assert.equal(miss.status, 0);
    const missJson = JSON.parse(miss.stdout);
    assert.equal(missJson.record.length, 0);
    assert.ok(missJson.unrecorded.some((u) => /unrecorded in git history/i.test(u)));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Pillar 7: sp perf vet enforces 7 physical/statistical gates, INCONCLUSIVE variance, and hillclimb ledger', () => {
  const validReport = {
    limiter: 'CPU JSON parsing + regex backtracking',
    prod_config_parity: true,
    component_share: 0.8,
    error_count: 0,
    end_to_end_weight: 0.65,
    work_counter_a: 50000,
    work_counter_b: 50000,
    samples: [
      { arm: 'A', ms: 102 }, { arm: 'B', ms: 51 },
      { arm: 'A', ms: 100 }, { arm: 'B', ms: 50 },
      { arm: 'A', ms: 101 }, { arm: 'B', ms: 52 },
      { arm: 'A', ms: 99 },  { arm: 'B', ms: 49 },
      { arm: 'A', ms: 100 }, { arm: 'B', ms: 50 },
    ],
    hillclimb: {
      sensitivity_calibrated: true,
      min_rounds: 3,
      attempts: [
        { round: 1, hypothesis: 'hoist regex', decision: 'kept', delta_ms: -35 },
        { round: 2, hypothesis: 'custom charCodeAt loop', decision: 'kept', delta_ms: -15 },
        { round: 3, hypothesis: 'worker thread pool', decision: 'reverted', delta_ms: +18 },
      ],
    },
  };

  const passRes = vetPerfBenchmark({ report: validReport });
  assert.equal(passRes.verdict, 'PASS');
  assert.equal(passRes.exitCode, 0);
  assert.equal(passRes.stats.speedup_ratio, 2);

  // 1. Reject non-interleaved batched AAAAA-BBBBB execution
  const batchedRes = vetPerfBenchmark({
    report: {
      ...validReport,
      samples: [
        { arm: 'A', ms: 100 }, { arm: 'A', ms: 101 }, { arm: 'A', ms: 99 }, { arm: 'A', ms: 100 }, { arm: 'A', ms: 102 },
        { arm: 'B', ms: 50 },  { arm: 'B', ms: 51 },  { arm: 'B', ms: 49 }, { arm: 'B', ms: 50 },  { arm: 'B', ms: 52 },
      ],
    },
  });
  assert.equal(batchedRes.verdict, 'FAIL');
  assert.equal(batchedRes.exitCode, 1);
  assert.ok(batchedRes.violations.some((v) => v.gate === '5_interleaved_ab_rounds'));

  // 2. Reject work_counter === 0 (dead-code elimination / missing await)
  const zeroWorkRes = vetPerfBenchmark({
    report: { ...validReport, work_counter_a: 0, work_counter_b: 0 },
  });
  assert.equal(zeroWorkRes.verdict, 'FAIL');
  assert.equal(zeroWorkRes.exitCode, 1);
  assert.ok(zeroWorkRes.violations.some((v) => v.code === 'E05_ZERO_WORK_COUNTER'));

  // 3. Reject impossible speedup exceeding Amdahl ceiling (component_share=0.2 -> max 1.25x, claimed 2.0x)
  const amdahlRes = vetPerfBenchmark({
    report: { ...validReport, component_share: 0.2 },
  });
  assert.equal(amdahlRes.verdict, 'FAIL');
  assert.ok(amdahlRes.violations.some((v) => v.code === 'E18_AMDAHL_IMPOSSIBLE_SPEEDUP'));

  // 4. Reject hillclimb ledger missing reverted entries
  const badHillclimbRes = vetPerfBenchmark({
    report: {
      ...validReport,
      hillclimb: {
        sensitivity_calibrated: true,
        min_rounds: 3,
        attempts: [
          { round: 1, decision: 'kept' },
          { round: 2, decision: 'kept' },
          { round: 3, decision: 'kept' },
        ],
      },
    },
  });
  assert.equal(badHillclimbRes.verdict, 'FAIL');
  assert.ok(badHillclimbRes.violations.some((v) => v.code === 'E18_HILLCLIMB_LEDGER_INVALID'));

  // 5. Return INCONCLUSIVE (exit 2, E31) when delta falls inside variance/noise band
  const noisyReport = {
    ...validReport,
    samples: [
      { arm: 'A', ms: 90 },  { arm: 'B', ms: 89 },
      { arm: 'A', ms: 110 }, { arm: 'B', ms: 108 },
      { arm: 'A', ms: 95 },  { arm: 'B', ms: 96 },
      { arm: 'A', ms: 105 }, { arm: 'B', ms: 104 },
      { arm: 'A', ms: 100 }, { arm: 'B', ms: 99 },
    ],
  };
  const tmpFile = path.join(os.tmpdir(), `sp-perf-noisy-${process.pid}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(noisyReport), 'utf8');
    const cliNoisy = runSp(['perf', 'vet', '--report', tmpFile, '--json']);
    assert.equal(cliNoisy.status, 2);
    const parsedNoisy = JSON.parse(cliNoisy.stdout);
    assert.equal(parsedNoisy.verdict, 'INCONCLUSIVE');
    assert.equal(parsedNoisy.code, 'E31_WITHIN_VARIANCE');
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('Pillar 5: 8 crisp leaf principles and figure-it-out / bot-review-triage playbooks pass strict validation', () => {
  const leafPrinciples = [
    'redesign-from-first-principles.md',
    'boundary-discipline.md',
    'type-system-discipline.md',
    'separate-before-serializing.md',
    'idempotent-operations.md',
    'migrate-and-delete.md',
    'minimize-reader-load.md',
    'reversible-autonomy.md',
  ];
  for (const file of leafPrinciples) {
    const full = path.join(REPO_ROOT, 'principles', file);
    assert.equal(fs.existsSync(full), true, `Missing leaf principle: ${file}`);
    const lineCount = fs.readFileSync(full, 'utf8').trim().split(/\r?\n/).length;
    assert.ok(lineCount <= 35, `Expected leaf principle ${file} <= 35 lines, got ${lineCount}`);
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'playbooks', 'figure-it-out.md')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'playbooks', 'bot-review-triage.md')), true);
});
