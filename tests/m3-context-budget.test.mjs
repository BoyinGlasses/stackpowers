import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  checkEvidenceReuseEligibility,
  computeCostMetrics,
  normalizeTelemetry,
  routeBudget,
} from '../tools/lib/budget.mjs';
import { compileBrief, recallContext } from '../tools/lib/context-compiler.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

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

function makeFixtureCheckpoint() {
  return {
    goal_intent: {
      goal: 'Implement CSV escaping with RFC 4180 compliance.',
      original_intent: 'Preserve quoted commas cleanly.',
      contract_id: 'csv-01',
      contract_revision: 1,
    },
    non_goals_authority: {
      non_goals: ['Do not add Redis cache', 'Do not modify auth middleware'],
      invariants: ['Existing CSV headers preserved'],
      authority: 'implement-and-verify',
    },
    ownership: {
      owner: 'worker-1',
      branch: 'feat/csv',
      worktree: null,
      artifact_identity: 'abcdef1234567890abcdef1234567890abcdef12',
    },
    implementation_status: {
      implemented: ['src/csv.mjs'],
      not_implemented: [],
      stage: 'implemented',
    },
    verified_state: {
      items: [
        {
          what: 'csv parser',
          how: 'node verify.mjs',
          revision: 'abcdef1234567890abcdef1234567890abcdef12',
          evidence_pointer: '.stackpowers/runs/r1/receipt.json',
          verdict: 'PASS',
        },
      ],
    },
    decisions: [
      { decision: 'Use Node ESM only', rationale: 'Avoid external runtime deps' },
    ],
    rejected_hypotheses: [
      { hypothesis: 'Naive comma split', attempt: 1, reason: 'Fails on embedded commas' },
    ],
    open_blockers: {
      findings: ['Check CRLF edge case'],
      blockers: [],
      waiting_events: [],
    },
    budget_next_step: {
      remaining_budget: '10 steps left',
      authorized_next_step: 'Run verification suite',
    },
    files_to_read: ['src/csv.mjs', 'tests/csv.test.mjs'],
  };
}

test('compileBrief preserves E08 invariants and enforces hard multi-byte-safe UTF-8 byte caps', () => {
  const cp = makeFixtureCheckpoint({
    goal_intent: {
      goal: '🚀 Implement Unicode-safe CSV escaping with tiếng Việt & 日本語 test strings.',
      original_intent: 'Deliver safe UTF-8 CSV escaping.',
      contract_id: 'unicode-task',
      contract_revision: 1,
    },
  });

  const full = compileBrief({ taskId: 'unicode-task', checkpoint: cp, maxBytes: 2048 });
  assert.equal(full.ok, true);
  assert.equal(full.truncated, false);
  assert.ok(full.byte_count <= 2048);
  assert.ok(full.brief.includes('Do not add Redis cache'));
  assert.ok(full.brief.includes('Naive comma split'));
  assert.ok(full.brief.includes('src/csv.mjs'));

  // Combined --max-bytes and --max-tokens uses Math.min
  const minCap = compileBrief({ taskId: 'unicode-task', checkpoint: cp, maxBytes: 400, maxTokens: 32 });
  assert.equal(minCap.ok, true);
  assert.equal(minCap.max_bytes, 128);
  assert.ok(Buffer.byteLength(minCap.brief, 'utf8') <= 128);

  // Tiny 64-byte cap with multi-byte UTF-8 characters must not overflow or corrupt surrogates
  const tiny = compileBrief({ taskId: 'unicode-task', checkpoint: cp, maxBytes: 64 });
  assert.equal(tiny.ok, true);
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.brief.length > 0);
  assert.ok(Buffer.byteLength(tiny.brief, 'utf8') <= 64);
  assert.equal(tiny.brief.includes('\uFFFD'), false);

  // Invalid caps rejected with exitCode 2
  assert.equal(compileBrief({ taskId: 't1', maxBytes: 0 }).exitCode, 2);
  assert.equal(compileBrief({ taskId: 't1', maxBytes: -10 }).exitCode, 2);
  assert.equal(compileBrief({ taskId: 't1', maxTokens: 'abc' }).exitCode, 2);
});

test('recallContext filters by section and query within byte budget', () => {
  const cp = makeFixtureCheckpoint();
  const bySection = recallContext({ checkpoint: cp, section: 'rejected_hypotheses', query: 'comma' });
  assert.equal(bySection.ok, true);
  assert.equal(bySection.matches.rejected_hypotheses.length, 1);
  assert.equal(bySection.matches.decisions, undefined);

  const noMatch = recallContext({ checkpoint: cp, section: 'decisions', query: 'nonexistent-xyz' });
  assert.equal(noMatch.ok, true);
  assert.equal(noMatch.matches.decisions.length, 0);

  const badSection = recallContext({ checkpoint: cp, section: 'unknown-sec' });
  assert.equal(badSection.ok, false);
  assert.equal(badSection.exitCode, 2);
});

test('routeBudget routes tool steps to T0 across all risks (E21) and semantic steps to T1-T4', () => {
  for (const risk of ['low', 'med', 'high']) {
    const toolRoute = routeBudget({ stepType: 'tool', risk });
    assert.equal(toolRoute.ok, true);
    assert.equal(toolRoute.tier, 'T0');
    assert.equal(toolRoute.executor, 'tool');
    assert.equal(toolRoute.model_required, false);
    assert.strictEqual(toolRoute.cost_per_accepted_pr, 'unavailable');
  }

  assert.equal(routeBudget({ stepType: 'semantic', risk: 'low' }).tier, 'T1');
  assert.equal(routeBudget({ stepType: 'semantic', risk: 'med' }).tier, 'T2');
  assert.equal(routeBudget({ stepType: 'semantic', risk: 'high' }).tier, 'T3');
  assert.equal(routeBudget({ stepType: 'semantic', risk: 'high', escalate: true }).tier, 'T4');
});

test('normalizeTelemetry and computeCostMetrics strictly report unavailable for missing/negative/zero-accepted inputs and handle E11 shapes', () => {
  const emptyTel = normalizeTelemetry({ duration_ms: 15, tokens_in: null, cost_usd: -1 });
  assert.strictEqual(emptyTel.duration_ms, 15);
  assert.strictEqual(emptyTel.tokens_in, 'unavailable');
  assert.strictEqual(emptyTel.tokens_out, 'unavailable');
  assert.strictEqual(emptyTel.cost_usd, 'unavailable');
  assert.strictEqual(emptyTel.retries, 'unavailable');

  // Stage breakdown + separate human effort without unit mixing
  const stageCost = computeCostMetrics({
    coord: 0.5,
    impl: 2.0,
    verify: 0.5,
    review: 0.5,
    repair: 0.5,
    accepted: 2,
    human_minutes: 12,
  });
  assert.equal(stageCost.cost_per_accepted_pr, 2);
  assert.equal(stageCost.human_effort.human_minutes, 12);

  // Zero accepted -> strictly unavailable (never 0 or Infinity)
  const zeroAccepted = computeCostMetrics({
    coord: 1,
    impl: 1,
    verify: 1,
    review: 1,
    repair: 1,
    accepted: 0,
  });
  assert.strictEqual(zeroAccepted.cost_per_accepted_pr, 'unavailable');

  // E11 comparisons map: cheap (1*8=8) vs strong (3*2=6)
  const comp = computeCostMetrics({
    comparisons: {
      cheap: { unit_cost: 1, calls: 8, accepted_prs: 1 },
      strong: { unit_cost: 3, calls: 2, accepted_prs: 1 },
    },
  });
  assert.equal(comp.comparison.cheap_total_cost, 8);
  assert.equal(comp.comparison.strong_total_cost, 6);
  assert.equal(comp.comparison.recommended, 'strong');
  assert.equal(comp.cost_per_accepted_pr, 7);

  // Candidates retry-adjusted cost
  const cand = computeCostMetrics({
    candidates: [
      { model: 'cheap', tokens_in: 100, tokens_out: 50, cost_usd: 0.01, retries: 5, accepted: true },
      { model: 'strong', tokens_in: 100, tokens_out: 50, cost_usd: 0.03, retries: 0, accepted: true },
    ],
  });
  assert.equal(cand.cost_per_accepted_pr, 0.045);
  assert.equal(cand.metrics.tokens_in, 200);
  assert.equal(cand.comparison.recommended, 'strong');
});

test('routeBudget enforces E10 host honesty for cursor, unknown hosts, and opencode', () => {
  const cursorRes = routeBudget({ stepType: 'semantic', risk: 'high', host: 'cursor' });
  assert.equal(cursorRes.exitCode, 2);
  assert.equal(cursorRes.status, 'BLOCKED');
  assert.equal(cursorRes.unsupported, true);
  assert.equal(cursorRes.tier, null);

  const unknownRes = routeBudget({ stepType: 'tool', risk: 'low', host: 'unknown-ide' });
  assert.equal(unknownRes.exitCode, 2);
  assert.equal(unknownRes.unsupported, true);
  assert.equal(unknownRes.tier, null);

  const opencodeSem = routeBudget({ stepType: 'semantic', risk: 'med', host: 'opencode' });
  assert.equal(opencodeSem.exitCode, 2);
  assert.equal(opencodeSem.status, 'BLOCKED');
  assert.equal(opencodeSem.host_status, 'unverified-live');
  assert.equal(opencodeSem.tier, null);

  const opencodeTool = routeBudget({ stepType: 'tool', risk: 'low', host: 'opencode' });
  assert.equal(opencodeTool.exitCode, 0);
  assert.equal(opencodeTool.tier, 'T0');
  assert.equal(opencodeTool.host_status, 'unverified-live');
});

test('checkEvidenceReuseEligibility enforces E24 freshness, non-self-approval, and verdict rules', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-e24-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logFile, 'PASS\n', 'utf8');

  const contract = { id: 'c1', revision: 1, owner: 'worker-1' };
  const withWitness = (receipt) => ({
    ...receipt,
    execution_witness: computeExecutionWitness(receipt),
  });
  const baseReceipt = withWitness({
    contract_id: 'c1',
    contract_revision: 1,
    artifact: { kind: 'git-commit', identity: 'sha-1' },
    verifier: { id: 'v1', revision: 'vrev-1' },
    scenario: 'e24',
    properties: ['p1'],
    environment: 'node',
    command: 'node v.mjs',
    exit_status: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['verify.log'],
    verdict: 'PASS',
    actor: 'verifier-1',
  });

  const freshRes = checkEvidenceReuseEligibility({
    receipt: baseReceipt,
    contract,
    headSha: 'sha-1',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(freshRes.reusable, true);
  assert.equal(freshRes.required_tier, 'T0');

  const staleRes = checkEvidenceReuseEligibility({
    receipt: baseReceipt,
    contract,
    headSha: 'sha-2',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(staleRes.reusable, false);
  assert.equal(staleRes.required_tier, 'T2');

  const justifiedRes = checkEvidenceReuseEligibility({
    receipt: {
      ...baseReceipt,
      equivalence_justification: { reason: 'Docs-only change after sha-1', approved_by: 'reviewer-2' },
    },
    contract,
    headSha: 'sha-2',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(justifiedRes.reusable, true);
  assert.equal(justifiedRes.justified, true);
  assert.equal(justifiedRes.required_tier, 'T0');

  const selfApprovedRes = checkEvidenceReuseEligibility({
    receipt: {
      ...baseReceipt,
      equivalence_justification: { reason: 'Trust me', approved_by: 'worker-1' },
    },
    contract,
    headSha: 'sha-2',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(selfApprovedRes.reusable, false);

  const failVerdictRes = checkEvidenceReuseEligibility({
    receipt: withWitness({ ...baseReceipt, verdict: 'FAIL', exit_status: 1 }),
    contract,
    headSha: 'sha-1',
    verifierRevision: 'vrev-1',
    baseDir: tmpDir,
  });
  assert.equal(failVerdictRes.reusable, false);
});

test('sp CLI context, budget, and bare-flag guards return clean exit codes without UNIMPLEMENTED', (t) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-cli-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  // Minimal context compile without --checkpoint (T1-F15-02)
  const outBrief = path.join(workDir, 'brief.md');
  const ctxMin = runSp(['context', 'compile', '--task', 'task-1', '--out', outBrief, '--json']);
  assert.equal(ctxMin.status, 0);
  assert.equal(ctxMin.json.ok, true);
  assert.notEqual(ctxMin.json.status, 'UNIMPLEMENTED');
  assert.equal(fs.existsSync(outBrief), true);

  // Bare/missing flags -> exit 2
  assert.equal(runSp(['checkpoint', '--json']).status, 2);
  assert.equal(runSp(['context', '--json']).status, 2);
  assert.equal(runSp(['budget', '--json']).status, 2);
  assert.equal(runSp(['context', 'compile', '--json']).status, 2);
  assert.equal(runSp(['context', 'compile', '--task', 't1', '--max-bytes', '0', '--json']).status, 2);
  assert.equal(runSp(['context', 'compile', '--task', 't1', '--checkpoint', path.join(workDir, 'nope.json'), '--json']).status, 2);
  assert.equal(runSp(['budget', 'route', '--json']).status, 2);
  assert.equal(runSp(['budget', 'route', '--step-type', 'tool', '--risk', '--json']).status, 2);

  // budget report with metrics
  const metricsPath = path.join(workDir, 'metrics.json');
  fs.writeFileSync(metricsPath, JSON.stringify({ duration_ms: 42 }), 'utf8');
  const rep = runSp(['budget', 'report', '--metrics', metricsPath, '--json']);
  assert.equal(rep.status, 0);
  assert.strictEqual(rep.json.cost_per_accepted_pr, 'unavailable');
  assert.strictEqual(rep.json.metrics.tokens_in, 'unavailable');
  assert.strictEqual(rep.json.metrics.duration_ms, 42);
});

test('computeCostMetrics never recommends 0-accepted variants, flags missing failed-run cost, and aggregates duplicate model labels', () => {
  // comparisons: cheap failed (0 accepted) at lower cost vs strong accepted
  const compFailCheap = computeCostMetrics({
    comparisons: {
      cheap: { total_cost: 5, accepted_prs: 0 },
      strong: { total_cost: 6, accepted_prs: 1 },
    },
  });
  assert.equal(compFailCheap.comparison.recommended, 'strong');
  assert.equal(compFailCheap.cost_per_accepted_pr, 11);

  // comparisons: zero accepted PRs overall -> recommended: null
  const compNoneAccepted = computeCostMetrics({
    comparisons: {
      cheap: { total_cost: 2, accepted_prs: 0 },
      strong: { total_cost: 6, accepted_prs: 0 },
    },
  });
  assert.equal(compNoneAccepted.comparison.recommended, null);
  assert.strictEqual(compNoneAccepted.cost_per_accepted_pr, 'unavailable');

  // candidates: failed cheap vs accepted strong
  const candFailCheap = computeCostMetrics({
    candidates: [
      { model: 'cheap', cost_usd: 0.01, retries: 1, accepted: false },
      { model: 'strong', cost_usd: 2.0, retries: 0, accepted: true },
    ],
  });
  assert.equal(candFailCheap.comparison.recommended, 'strong');
  assert.equal(candFailCheap.cost_per_accepted_pr, 2.02);

  // candidates: missing cost on failed run must propagate as 'unavailable'
  const candMissingFailedCost = computeCostMetrics({
    candidates: [
      { model: 'cheap', accepted: false, retries: 5 },
      { model: 'strong', cost_usd: 2.0, retries: 0, accepted: true },
    ],
  });
  assert.strictEqual(candMissingFailedCost.cost_per_accepted_pr, 'unavailable');
  assert.equal(candMissingFailedCost.comparison.entries.cheap.has_missing_cost, true);
  assert.equal(candMissingFailedCost.comparison.recommended, 'strong');

  // candidates: duplicate model labels aggregate rather than overwrite
  const candDup = computeCostMetrics({
    candidates: [
      { model: 'cheap', cost_usd: 5.0, accepted: false },
      { model: 'cheap', cost_usd: 1.0, accepted: true },
      { model: 'strong', cost_usd: 3.0, accepted: true },
    ],
  });
  assert.equal(candDup.comparison.entries.cheap.total_cost, 6);
  assert.equal(candDup.comparison.entries.cheap.accepted_prs, 1);
  assert.equal(candDup.comparison.entries.cheap.cost_per_accepted_pr, 6);
  assert.equal(candDup.comparison.entries.strong.total_cost, 3);
  assert.equal(candDup.comparison.recommended, 'strong');
  assert.equal(candDup.cost_per_accepted_pr, 4.5);
});

test('compileBrief preserves higher-priority non_goals under tight maxBytes without skipping to lower-priority sections', () => {
  const cp = makeFixtureCheckpoint();
  cp.non_goals_authority.non_goals = [
    'Do not add database storage or external cache layer',
    'Do not rewrite CLI argument parser or subcommands',
    'Do not touch unrelated E2E test directories',
    'Do not add runtime dependencies in package.json',
  ];

  const tight = compileBrief({ taskId: 'csv-01', checkpoint: cp, maxBytes: 300 });
  assert.equal(tight.ok, true);
  assert.equal(tight.truncated, true);
  assert.ok(tight.byte_count <= 300);
  assert.deepEqual(tight.sections_included, ['header', 'non_goals']);
  assert.ok(tight.brief.includes('Do not add database storage'));
  assert.equal(tight.brief.includes('## Files to Read'), false);
  assert.equal(tight.brief.includes('## Rejected Hypotheses'), false);

  // Single huge non-goal that overflows remaining bytes -> truncateUtf8 prefix still keeps non_goals ahead of lower sections
  cp.non_goals_authority.non_goals = [
    'Do not introduce any external persistent datastore, distributed message broker, caching proxy, or background worker daemon into this CLI repository',
  ];
  const singleOverflow = compileBrief({ taskId: 'csv-01', checkpoint: cp, maxBytes: 240 });
  assert.equal(singleOverflow.ok, true);
  assert.equal(singleOverflow.truncated, true);
  assert.ok(singleOverflow.byte_count <= 240);
  assert.deepEqual(singleOverflow.sections_included, ['header', 'non_goals']);
  assert.equal(singleOverflow.brief.includes('## Files to Read'), false);
});

test('sp CLI parses --escalate=false/true properly and supports --help on M3 commands', () => {
  const escFalse = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate=false', '--json']);
  assert.equal(escFalse.status, 0);
  assert.equal(escFalse.json.tier, 'T3');

  const escTrue = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate=true', '--json']);
  assert.equal(escTrue.status, 0);
  assert.equal(escTrue.json.tier, 'T4');

  const escInvalid = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--escalate=maybe', '--json']);
  assert.equal(escInvalid.status, 2);

  for (const cmd of ['checkpoint', 'context', 'budget']) {
    const helpRes = runSp([cmd, '--help', '--json']);
    assert.equal(helpRes.status, 0);
    assert.equal(helpRes.json.ok, true);
    assert.match(helpRes.json.usage, new RegExp(cmd));
  }
});

test('computeCostMetrics handles __proto__ model/comparison keys safely while preserving Object.prototype for deepStrictEqual', () => {
  const candRes = computeCostMetrics({
    candidates: [
      { model: '__proto__', cost_usd: 1.0, accepted: true },
      { model: 'normal', cost_usd: 2.0, accepted: true },
    ],
  });
  assert.notEqual(candRes.comparison, null);
  assert.equal(Object.prototype.hasOwnProperty.call(candRes.comparison.entries, '__proto__'), true);
  assert.equal(candRes.comparison.entries['__proto__'].total_cost, 1);
  assert.equal(candRes.comparison.entries.normal.total_cost, 2);
  assert.equal(candRes.comparison.recommended, '__proto__');
  assert.equal(Object.getPrototypeOf(candRes.comparison.entries), Object.prototype);
  assert.equal(JSON.parse(JSON.stringify(candRes.comparison.entries))['__proto__'].total_cost, 1);
  assert.equal(Object.getPrototypeOf({}), Object.prototype);

  const compRes = computeCostMetrics({
    comparisons: JSON.parse('{"__proto__":{"total_cost":1,"accepted_prs":1},"normal":{"total_cost":2,"accepted_prs":1}}'),
  });
  assert.notEqual(compRes.comparison, null);
  assert.equal(Object.prototype.hasOwnProperty.call(compRes.comparison.entries, '__proto__'), true);
  assert.equal(compRes.comparison.entries['__proto__'].total_cost, 1);
  assert.equal(compRes.comparison.entries.normal.total_cost, 2);
  assert.equal(compRes.comparison.recommended, '__proto__');
  assert.equal(compRes.cost_per_accepted_pr, 1.5);

  const plainComp = computeCostMetrics({
    comparisons: {
      cheap: { total_cost: 8, accepted_prs: 1 },
      strong: { total_cost: 6, accepted_prs: 1 },
    },
  });
  assert.deepStrictEqual(plainComp.comparison.entries, {
    cheap: { total_cost: 8, accepted_prs: 1, cost_per_accepted_pr: 8 },
    strong: { total_cost: 6, accepted_prs: 1, cost_per_accepted_pr: 6 },
  });
});

test('P1-2: budget route --host opencode preserves truthful binary_available while keeping semantic BLOCKED and tool T0', (t) => {
  const fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m3-oc-'));
  t.after(() => fs.rmSync(fakeBin, { recursive: true, force: true }));
  const isWin = process.platform === 'win32';
  const shim = path.join(fakeBin, isWin ? 'opencode.cmd' : 'opencode');
  fs.writeFileSync(shim, isWin ? '@echo 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
  const env = { ...process.env, SP_DISABLE_PROBE_CACHE: '1', PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}` };

  const runWithEnv = (args) => {
    try {
      const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
        cwd: REPO_ROOT,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, json: JSON.parse(stdout) };
    } catch (err) {
      return { status: err.status ?? 1, json: JSON.parse(String(err.stdout || '{}')) };
    }
  };

  const sem = runWithEnv(['budget', 'route', '--step-type', 'semantic', '--risk', 'med', '--host', 'opencode', '--json']);
  assert.equal(sem.status, 2);
  assert.equal(sem.json.status, 'BLOCKED');
  assert.equal(sem.json.host_status, 'unverified-live');
  assert.equal(sem.json.binary_available, true);
  assert.equal(sem.json.adapter_verified, false);

  const tool = runWithEnv(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--host', 'opencode', '--json']);
  assert.equal(tool.status, 0);
  assert.equal(tool.json.tier, 'T0');
  assert.equal(tool.json.host_status, 'unverified-live');
  assert.equal(tool.json.binary_available, true);
  assert.equal(tool.json.adapter_verified, false);
});
