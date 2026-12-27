import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendTraceEvent, diagnoseTrace } from '../tools/lib/trace-ledger.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');
const REPO_ROOT = path.resolve('.');

function makeTempRepo(t, prefix = 'sp-v130-trace-diag-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
}

function runSp(args) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], { encoding: 'utf8' });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test('diagnoseTrace: clean empty repo returns status "clean" and exitCode 0', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-clean-');
  const res = diagnoseTrace({ repoDir: repo });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.summary.status, 'clean');
  assert.equal(res.summary.events_analyzed, 0);
  assert.equal(res.summary.runs_scanned, 0);
  assert.equal(res.summary.denials_total, 0);
  assert.equal(res.summary.e03_loops, 0);
  assert.equal(res.summary.scope_weakening_events, 0);
  assert.equal(res.parse_errors, 0);
  assert.deepEqual(res.hook_denial_hotspots, []);
  assert.deepEqual(res.premise_traps, []);
  assert.deepEqual(res.scope_and_weakening_events, []);
  assert.equal(res.verifier_bottlenecks.count, 0);
  assert.deepEqual(res.recommended_levers, []);
});

test('diagnoseTrace: detects hook denials, E03 traps, slow verify_run percentiles, scope/weakening, malformed JSONL, and transcript', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-full-');

  // Run 1: hook denials (E09 x3, E33 x2, E07 x1), E03 loop, E05 weakening, slow verify_run + mcp_tool, malformed line
  const run1File = path.join(repo, '.stackpowers', 'runs', 'run-alpha', 'trace.jsonl');
  writeJsonl(run1File, [
    { timestamp: '2026-12-26T10:00:01Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09_OUT_OF_SCOPE', duration_ms: 5 },
    { timestamp: '2026-12-26T10:00:02Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09', duration_ms: 4 },
    { timestamp: '2026-12-26T10:00:03Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E33_OUT_PATH_FORBIDDEN', duration_ms: 6 },
    { timestamp: '2026-12-26T10:00:04Z', event_type: 'hook_Stop', decision: 'deny', reason_code: 'E33_STATE_PLANE', duration_ms: 7 },
    { timestamp: '2026-12-26T10:00:05Z', event_type: 'hook_Stop', decision: 'deny', reason_code: 'E07_UNVERIFIED_STOP', duration_ms: 6 },
    { timestamp: '2026-12-26T10:00:06Z', event_type: 'gate_evaluate', decision: 'block', reason_code: 'E03_SAME_PREMISE_LOOP', contract_id: 'c1' },
    { timestamp: '2026-12-26T10:00:07Z', event_type: 'gate_evaluate', decision: 'deny', reason_code: 'E05_TEST_WEAKENING', contract_id: 'c1' },
    '{not valid json at all',
    { timestamp: '2026-12-26T10:00:08Z', event_type: 'verify_run', decision: 'PASS', duration_ms: 200 },
    { timestamp: '2026-12-26T10:00:09Z', event_type: 'verify_run', decision: 'PASS', duration_ms: 400 },
    { timestamp: '2026-12-26T10:00:10Z', event_type: 'verify_run', decision: 'FAIL', reason_code: 'ASSERTION_ERR', duration_ms: 1000, head_sha: 'abc111' },
    { timestamp: '2026-12-26T10:00:11Z', event_type: 'verify_run', decision: 'FAIL', reason_code: 'ASSERTION_ERR', duration_ms: 6200, head_sha: 'abc111' },
    { timestamp: '2026-12-26T10:00:12Z', event_type: 'mcp_tool', decision: 'PASS', reason_code: 'sp_gate_evaluate', duration_ms: 3500 },
  ]);

  // Run 2: additional E09 + E15 hook denial
  const run2File = path.join(repo, '.stackpowers', 'runs', 'run-beta', 'trace.jsonl');
  writeJsonl(run2File, [
    { timestamp: '2026-12-26T11:00:01Z', event_type: 'PreToolUse', decision: 'deny', reason_code: 'E09', duration_ms: 3 },
    { timestamp: '2026-12-26T11:00:02Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E15_READ_ONLY_CONTRACT', duration_ms: 3 },
  ]);

  // Checkpoint with rejected_hypotheses containing attempt >= 2
  const cpPath = path.join(repo, '.stackpowers', 'checkpoint.json');
  fs.writeFileSync(cpPath, JSON.stringify({
    rejected_hypotheses: [
      { hypothesis: 'Regex patch on nested CSV quotes', attempt: 2, reason: 'Failed escaped quote edge case twice' },
      { hypothesis: 'Single attempt hypothesis', attempt: 1, reason: 'Moved on immediately' },
    ],
  }, null, 2));

  // Optional transcript JSONL with OUT_OF_SCOPE_PATH + malformed line
  const transcriptPath = path.join(repo, 'session-transcript.jsonl');
  writeJsonl(transcriptPath, [
    { timestamp: '2026-12-26T12:00:00Z', hook_event: 'PreToolUse', decision: 'deny', reason: 'OUT_OF_SCOPE_PATH: edited docs/extra.md' },
    '<<<broken transcript line>>>',
  ]);

  const res = diagnoseTrace({ repoDir: repo, transcriptPath });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.summary.status, 'parse_error');
  assert.equal(res.summary.runs_scanned, 2);
  assert.equal(res.summary.events_analyzed, 15);
  assert.equal(res.parse_errors, 2);
  assert.equal(res.summary.parse_errors, 2);
  assert.ok(res.summary.denials_total >= 9);

  // 1. Hook denial hotspots grouped by code
  const byCode = Object.fromEntries(res.hook_denial_hotspots.map((h) => [h.code, h]));
  assert.equal(byCode.E09?.count, 3);
  assert.equal(byCode.E33?.count, 2);
  assert.equal(byCode.E07?.count, 1);
  assert.equal(byCode.E15?.count, 1);
  assert.equal(byCode.OUT_OF_SCOPE_PATH?.count, 1);
  assert.ok(Array.isArray(byCode.E09.examples) && byCode.E09.examples.length >= 1);

  // 2. Premise traps (trace E03 + checkpoint attempt>=2 + repeated identical verify failure)
  assert.ok(res.premise_traps.length >= 3, `Expected >=3 premise traps, got ${JSON.stringify(res.premise_traps)}`);
  assert.ok(res.premise_traps.some((p) => p.source === 'trace' && p.code === 'E03'));
  assert.ok(res.premise_traps.some((p) => p.source === 'checkpoint' && /Regex patch/i.test(p.detail)));
  assert.ok(res.premise_traps.some((p) => p.source === 'repeated_failure'));
  assert.equal(res.summary.e03_loops, res.premise_traps.length);

  // 3. Verifier bottlenecks: durations [200, 400, 1000, 3500, 6200] -> count=5, p50=1000, p95=6200, max=6200
  assert.equal(res.verifier_bottlenecks.count, 5);
  assert.equal(res.verifier_bottlenecks.p50_ms, 1000);
  assert.equal(res.verifier_bottlenecks.p95_ms, 6200);
  assert.equal(res.verifier_bottlenecks.max_ms, 6200);
  assert.equal(res.verifier_bottlenecks.bottleneck_detected, true);
  assert.equal(res.verifier_bottlenecks.slowest[0].duration_ms, 6200);

  // 4. Scope & weakening events (3 E09 + 1 OUT_OF_SCOPE_PATH + 1 E05_TEST_WEAKENING = 5)
  assert.equal(res.scope_and_weakening_events.length, 5);
  assert.equal(res.summary.scope_weakening_events, 5);
  assert.ok(res.scope_and_weakening_events.some((e) => e.category === 'scope_drift' && e.code === 'OUT_OF_SCOPE_PATH'));
  assert.ok(res.scope_and_weakening_events.some((e) => e.category === 'test_weakening' && e.code === 'E05'));

  // 5. Concrete copy-pasteable recommended_levers[] for each hotspot class
  const leverCmds = res.recommended_levers.map((l) => l.command).join('\n');
  assert.match(leverCmds, /sp learn add /);
  assert.match(leverCmds, /sp contract init .*--tree-equivalence/);
  assert.match(leverCmds, /sp verify scaffold /);
  assert.match(leverCmds, /sp verify fault-probe /);
});

test('diagnoseTrace: --run filters single run and missing explicit --run or --transcript exits 2', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-run-');
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  appendTraceEvent(repo, { event_type: 'verify_run', decision: 'PASS', duration_ms: 50 }, { runId: 'only-this' });
  appendTraceEvent(repo, { event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09' }, { runId: 'other-run' });

  const single = diagnoseTrace({ repoDir: repo, runId: 'only-this' });
  assert.equal(single.ok, true);
  assert.equal(single.exitCode, 0);
  assert.equal(single.summary.runs_scanned, 1);
  assert.equal(single.summary.events_analyzed, 1);
  assert.equal(single.summary.status, 'clean');

  const missingRun = diagnoseTrace({ repoDir: repo, runId: 'does-not-exist' });
  assert.equal(missingRun.ok, false);
  assert.equal(missingRun.exitCode, 2);

  const missingTranscript = diagnoseTrace({ repoDir: repo, transcriptPath: path.join(repo, 'missing.jsonl') });
  assert.equal(missingTranscript.ok, false);
  assert.equal(missingTranscript.exitCode, 2);
});

test('diagnoseTrace: --out writes JSON report cleanly and blocks read-only contract or path escape', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-out-');
  const outFile = path.join(repo, '.stackpowers', 'trace-diagnosis.json');

  // Clean write inside .stackpowers/
  const written = diagnoseTrace({ repoDir: repo, outPath: outFile });
  assert.equal(written.ok, true);
  assert.equal(written.exitCode, 0);
  assert.equal(written.out_path, path.resolve(outFile));
  assert.equal(fs.existsSync(outFile), true);
  const saved = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(saved.summary.status, 'clean');

  // Path escape outside repo -> exit 2
  const escapedPath = path.resolve(repo, '..', `sp-escaped-${Date.now()}.json`);
  const escaped = diagnoseTrace({ repoDir: repo, outPath: escapedPath });
  assert.equal(escaped.ok, false);
  assert.equal(escaped.exitCode, 2);
  assert.equal(escaped.code, 'E33_OUT_PATH_FORBIDDEN');
  assert.equal(fs.existsSync(escapedPath), false);

  // Overwrite protected .stackpowers/contract.json -> exit 2
  const contractFile = path.join(repo, '.stackpowers', 'contract.json');
  const overwriteContract = diagnoseTrace({ repoDir: repo, outPath: contractFile });
  assert.equal(overwriteContract.ok, false);
  assert.equal(overwriteContract.exitCode, 2);
  assert.equal(overwriteContract.code, 'E33_OUT_PATH_FORBIDDEN');

  // Active Read-Only contract blocks --out -> exit 2 and does NOT write
  const roRepo = makeTempRepo(t, 'sp-v130-ro-');
  fs.mkdirSync(path.join(roRepo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(roRepo, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'ro-1',
      revision: 1,
      active: true,
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    }, null, 2),
  );
  const roOut = path.join(roRepo, '.stackpowers', 'diagnosis.json');
  const roBlocked = diagnoseTrace({ repoDir: roRepo, outPath: roOut });
  assert.equal(roBlocked.ok, false);
  assert.equal(roBlocked.exitCode, 2);
  assert.equal(roBlocked.code, 'E15_READ_ONLY_CONTRACT');
  assert.equal(fs.existsSync(roOut), false);
});

test('CLI: sp trace diagnose works in JSON and human modes, preserves sp trace summary, and enforces LOC caps', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-cli-');
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  appendTraceEvent(repo, { event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09' }, { runId: 'r1' });
  appendTraceEvent(repo, { event_type: 'verify_run', decision: 'PASS', duration_ms: 150 }, { runId: 'r1' });

  const outRel = '.stackpowers/cli-diagnosis.json';
  const cliJson = runSp(['trace', 'diagnose', '--repo', repo, '--out', outRel, '--json']);
  assert.equal(cliJson.status, 0, cliJson.stdout + cliJson.stderr);
  assert.equal(cliJson.json?.ok, true);
  assert.equal(cliJson.json?.summary?.status, 'attention');
  assert.equal(cliJson.json?.hook_denial_hotspots?.[0]?.code, 'E09');
  assert.equal(fs.existsSync(path.join(repo, outRel)), true);

  const cliHuman = runSp(['trace', 'diagnose', '--repo', repo]);
  assert.equal(cliHuman.status, 0, cliHuman.stdout + cliHuman.stderr);
  assert.match(cliHuman.stdout, /trace diagnose:/);

  // Existing sp trace summary remains intact
  const cliSummary = runSp(['trace', 'summary', '--repo', repo, '--json']);
  assert.equal(cliSummary.status, 0, cliSummary.stdout + cliSummary.stderr);
  assert.equal(cliSummary.json?.event_count, 2);

  // Unknown subcommand exits 2
  const cliBad = runSp(['trace', 'bogus', '--repo', repo, '--json']);
  assert.equal(cliBad.status, 2);

  // Verify <= 450 LOC cap on all owned trace/ops modules
  for (const rel of [
    'tools/lib/trace/ledger.mjs',
    'tools/lib/trace/levers.mjs',
    'tools/lib/trace/diagnose.mjs',
    'tools/lib/trace-ledger.mjs',
    'tools/lib/cli/ops-commands.mjs',
  ]) {
    const lineCount = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount <= 450, `${rel} has ${lineCount} lines (> 450)`);
  }
});
