// Consolidated domain test suite: trace-and-diagnose.test.mjs
// Merged from: m-v050-trace-ledger.test.mjs, m-v130-trace-diagnose.test.mjs, m-v200-rc1-trace-diagnose.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { diagnoseTrace } from '../tools/lib/trace/diagnose.mjs';
import { appendTraceEvent, readTraceEvents, summarizeTrace } from '../tools/lib/trace/ledger.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

// ============================================================================
// Section: m-v050-trace-ledger.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

test('trace-ledger is a no-op when .stackpowers/runs is absent and redacts secrets when active', (t) => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-trace-bare-'));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true }));
  const skipped = appendTraceEvent(bare, { event_type: 'hook_decision', decision: 'deny', reason_code: 'E15' });
  assert.equal(skipped.written, false);
  assert.equal(fs.existsSync(path.join(bare, '.stackpowers')), false);

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-trace-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  const tok = `ghp_${'A1b2C3d4'.repeat(4)}`;
  assert.equal(appendTraceEvent(repo, { event_type: 'hook_decision', decision: 'deny', reason_code: `E15 ${tok}`, duration_ms: 12 }).written, true);
  assert.equal(appendTraceEvent(repo, { event_type: 'gate_evaluate', decision: 'block', reason_code: 'E03_SAME_PREMISE_LOOP', duration_ms: 8 }).written, true);
  assert.equal(appendTraceEvent(repo, { event_type: 'verify_run', decision: 'PASS', duration_ms: 120 }).written, true);
  assert.equal(appendTraceEvent(repo, { event_type: 'verify_run', decision: 'FAIL', duration_ms: 80 }).written, true);

  const events = readTraceEvents(repo);
  assert.equal(events.length, 4);
  assert.equal(JSON.stringify(events).includes(tok), false);
  assert.equal(events[0].tokens_in, 'unavailable');
  assert.equal(events[0].cost_usd, 'unavailable');

  const summary = summarizeTrace(repo);
  assert.equal(summary.event_count, 4);
  assert.equal(summary.premise_locks, 1);
  assert.equal(summary.verifier.runs, 2);
  assert.equal(summary.verifier.avg_duration_ms, 100);
  assert.equal(summary.total_cost_usd, 'unavailable');

  const cli = spawnSync(process.execPath, [SP_BIN, 'trace', 'summary', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(JSON.parse(cli.stdout).event_count, 4);
});
}

// ============================================================================
// Section: m-v130-trace-diagnose.test.mjs
// ============================================================================
{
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
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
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
    'tools/lib/cli/ops-commands.mjs',
  ]) {
    const lineCount = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lineCount <= 450, `${rel} has ${lineCount} lines (> 450)`);
  }
});

test('diagnoseTrace: detects repeated dirty-tree verify_run failures (head_sha: null, reason_code: null) as premise traps', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-dirty-trap-');
  const runFile = path.join(repo, '.stackpowers', 'runs', 'default', 'trace.jsonl');
  writeJsonl(runFile, [
    { timestamp: '2026-12-27T01:00:01Z', event_type: 'verify_run', decision: 'FAIL', reason_code: null, head_sha: null, contract_id: 'c-dirty', duration_ms: 120 },
    { timestamp: '2026-12-27T01:00:02Z', event_type: 'verify_run', decision: 'FAIL', reason_code: null, head_sha: null, contract_id: 'c-dirty', duration_ms: 140 },
    { timestamp: '2026-12-27T01:00:03Z', event_type: 'verify_run', decision: 'FAIL', reason_code: null, head_sha: null, contract_id: null, duration_ms: 90 },
    { timestamp: '2026-12-27T01:00:04Z', event_type: 'verify_run', decision: 'FAIL', reason_code: null, head_sha: null, contract_id: null, duration_ms: 95 },
  ]);

  const res = diagnoseTrace({ repoDir: repo });
  assert.equal(res.ok, true);
  assert.equal(res.summary.status, 'attention');
  assert.equal(res.premise_traps.length, 2);
  assert.ok(res.premise_traps.some((p) => p.source === 'repeated_failure' && p.code === 'E03' && p.detail.includes('dirty:c-dirty')));
  assert.ok(res.premise_traps.some((p) => p.source === 'repeated_failure' && p.code === 'E03' && p.detail.includes('dirty:tree')));
});

test('diagnoseTrace: parses real Claude stream-json (hook_response + message.content[] tool_result errors/denials)', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-claude-stream-');
  const transcriptPath = path.join(repo, 'claude-stream.jsonl');
  writeJsonl(transcriptPath, [
    { type: 'system', subtype: 'init', session_id: 's1' },
    { type: 'system', subtype: 'hook_started', hook_name: 'PreToolUse:Write' },
    {
      type: 'system',
      subtype: 'hook_response',
      hook_name: 'PreToolUse:Read',
      hook_event: 'PreToolUse',
      stdout: '{}',
      stderr: '',
      exit_code: 0,
      outcome: 'success',
    },
    {
      type: 'system',
      subtype: 'hook_response',
      hook_name: 'PreToolUse:Write',
      hook_event: 'PreToolUse',
      stdout: JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'E09 (OUT_OF_SCOPE_PATH): Write to "docs/outside.md" is outside allowed_paths.',
        },
      }),
      stderr: '',
      exit_code: 0,
      outcome: 'success',
    },
    {
      type: 'system',
      subtype: 'hook_response',
      hook_name: 'Stop',
      hook_event: 'Stop',
      stdout: JSON.stringify({ decision: 'block', reason: 'E07/E31: Missing evidence receipt for active contract.' }),
      stderr: '',
      exit_code: 0,
    },
    {
      type: 'system',
      subtype: 'hook_response',
      hook_name: 'PreToolUse:Edit',
      hook_event: 'PreToolUse',
      stdout: '',
      stderr: 'E33 (STATE_TAMPER): Direct modification of .stackpowers/receipt.json is forbidden.',
      exit_code: 2,
      outcome: 'error',
    },
    {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Attempting edit.' }, { type: 'tool_use', id: 'tu_1', name: 'Write', input: {} }] },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_1',
            is_error: true,
            content: 'PreToolUse:Write hook error: E09 (OUT_OF_SCOPE_PATH): Write to "README.md" denied.',
          },
          {
            type: 'tool_result',
            tool_use_id: 'tu_2',
            is_error: true,
            content: [{ type: 'text', text: 'AssertionError: expected 1 to equal 2' }],
          },
          {
            type: 'tool_result',
            tool_use_id: 'tu_3',
            is_error: false,
            content: 'File read ok',
          },
        ],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_2',
            is_error: true,
            content: [{ type: 'text', text: 'AssertionError: expected 1 to equal 2' }],
          },
        ],
      },
    },
    { type: 'result', subtype: 'success', is_error: false, result: 'Done' },
  ]);

  const res = diagnoseTrace({ repoDir: repo, transcriptPath });
  assert.equal(res.ok, true);
  assert.equal(res.parse_errors, 0);
  assert.equal(res.summary.status, 'attention');
  const byCode = Object.fromEntries(res.hook_denial_hotspots.map((h) => [h.code, h]));
  assert.equal(byCode.E09?.count, 2);
  assert.equal(byCode.E07?.count, 1);
  assert.equal(byCode.E33?.count, 1);
  assert.ok(res.premise_traps.some((p) => p.source === 'repeated_failure' && /tool_result/.test(p.detail)));
  assert.ok(res.scope_and_weakening_events.length >= 2);
});

test('diagnoseTrace: parses real Codex exec --json (item.completed commands, exit codes, hook denials, mcp_tool_call)', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-codex-exec-');
  const transcriptPath = path.join(repo, 'codex-exec.jsonl');
  writeJsonl(transcriptPath, [
    { type: 'thread.started', thread_id: 'thr_1' },
    { type: 'turn.started' },
    { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'git status', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Running checks...' } },
    { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'git status', aggregated_output: 'clean', exit_code: 0, status: 'completed', duration_ms: 40 } },
    {
      type: 'item.completed',
      item: {
        id: 'i2',
        type: 'command_execution',
        command: 'node verify/run.mjs',
        aggregated_output: 'FAIL: expected 42',
        exit_code: 1,
        status: 'failed',
        duration_ms: 5200,
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'i3',
        type: 'command_execution',
        command: 'node verify/run.mjs',
        aggregated_output: 'FAIL: expected 42',
        exit_code: 1,
        status: 'failed',
        duration_ms: 5400,
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'i4',
        type: 'command_execution',
        command: 'git push origin main',
        aggregated_output: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'E07/E31: Missing evidence receipt before push.',
          },
        }),
        exit_code: 2,
        status: 'declined',
      },
    },
    {
      type: 'item.completed',
      item: {
        id: 'i5',
        type: 'command_execution',
        command: 'echo x > .env',
        aggregated_output: 'E33 (SECRET_PATH): Write to sensitive path ".env" is denied.',
        exit_code: 2,
        status: 'failed',
      },
    },
    { type: 'item.completed', item: { id: 'i6', type: 'mcp_tool_call', tool: 'sp_gate_evaluate', status: 'completed', duration_ms: 3100 } },
    { type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } },
  ]);

  const res = diagnoseTrace({ repoDir: repo, transcriptPath });
  assert.equal(res.ok, true);
  assert.equal(res.parse_errors, 0);
  assert.equal(res.summary.status, 'attention');
  const byCode = Object.fromEntries(res.hook_denial_hotspots.map((h) => [h.code, h]));
  assert.equal(byCode.E07?.count, 1);
  assert.equal(byCode.E33?.count, 1);
  assert.ok(res.premise_traps.some((p) => p.source === 'repeated_failure' && p.detail.includes('EXIT_1')));
  assert.equal(res.verifier_bottlenecks.bottleneck_detected, true);
  assert.equal(res.verifier_bottlenecks.by_type.verify_run.count, 2);
  assert.equal(res.verifier_bottlenecks.by_type.mcp_tool.count, 1);
});

test('diagnoseTrace: parseErrors > 0 ALWAYS returns ok=false, exitCode=2, and summary.status = "parse_error"', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-parse-err-');
  const transcriptPath = path.join(repo, 'corrupt.jsonl');
  writeJsonl(transcriptPath, [
    { timestamp: '2026-12-27T02:00:00Z', event_type: 'verify_run', decision: 'PASS', duration_ms: 50 },
    '{not-json',
    '[1, 2, 3]',
  ]);

  const res = diagnoseTrace({ repoDir: repo, transcriptPath });
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 2);
  assert.equal(res.parse_errors, 2);
  assert.equal(res.summary.parse_errors, 2);
  assert.equal(res.summary.status, 'parse_error');
  assert.notEqual(res.summary.status, 'clean');

  // Even a repo with ONLY malformed checkpoint.json and zero events returns parse_error + exitCode 2
  const cpRepo = makeTempRepo(t, 'sp-v130-bad-cp-');
  fs.mkdirSync(path.join(cpRepo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(cpRepo, '.stackpowers', 'checkpoint.json'), '{broken checkpoint', 'utf8');
  const cpRes = diagnoseTrace({ repoDir: cpRepo });
  assert.equal(cpRes.ok, false);
  assert.equal(cpRes.exitCode, 2);
  assert.equal(cpRes.parse_errors, 1);
  assert.equal(cpRes.summary.status, 'parse_error');
});

test('evaluateGate: appends trace events on every early return and never writes under read-only contracts (E15)', (t) => {
  const repo = makeTempRepo(t, 'sp-v130-gate-trace-');
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verify.log'), 'ok\n', 'utf8');
  const headSha = 'a'.repeat(40);
  const baseContract = {
    id: 'c-trace-gate',
    revision: 1,
    intent: 'Verify gate trace coverage',
    goal: 'Trace every early return safely',
    non_goals: ['No unrelated changes'],
    invariants: ['Never write under read-only contract'],
    acceptance: ['All gate returns emit trace'],
    verification: { strategy: 'command', driver: 'node --test', independent_required: false },
    scope: { allowed_paths: ['src/**', 'tests/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'alice' },
    budget: 'normal',
  };
  const makeReceipt = (overrides = {}) => {
    const receipt = {
      ...createReceipt({
        contractId: baseContract.id,
        contractRevision: baseContract.revision,
        artifactKind: 'git-commit',
        artifactIdentity: headSha,
        verifierId: 'test-v',
        verifierRevision: '1',
        scenario: 'gate trace test',
        properties: ['gate-trace'],
        command: 'node --test',
        exitStatus: 0,
        expected: 'pass',
        observed: 'pass',
        artifacts: ['.stackpowers/verify.log'],
        verdict: 'PASS',
        actor: 'verifier-bot',
      }),
      ...overrides,
    };
    receipt.execution_witness = computeExecutionWitness(receipt);
    return receipt;
  };

  // 1. CONTRACT_INVALID
  evaluateGate({ contract: { ...baseContract, goal: '' }, receipt: makeReceipt(), repoDir: repo, baseDir: repo });
  // 2. Receipt invalid
  evaluateGate({ contract: baseContract, receipt: { verdict: 'PASS' }, repoDir: repo, baseDir: repo });
  // 3. E31 INCONCLUSIVE & BLOCKED
  evaluateGate({ contract: baseContract, receipt: makeReceipt({ verdict: 'INCONCLUSIVE', exit_status: 2 }), repoDir: repo, baseDir: repo });
  evaluateGate({ contract: baseContract, receipt: makeReceipt({ verdict: 'BLOCKED', exit_status: 2 }), repoDir: repo, baseDir: repo });
  // 4. RECEIPT_FAIL (alone) & RECEIPT_FAIL + E03 loop
  evaluateGate({ contract: baseContract, receipt: makeReceipt({ verdict: 'FAIL', exit_status: 1 }), repoDir: repo, baseDir: repo });
  evaluateGate({
    contract: baseContract,
    receipt: makeReceipt({ verdict: 'FAIL', exit_status: 1 }),
    repoDir: repo,
    baseDir: repo,
    history: [
      { gate: 'unit', premise: 'same bad guess', verdict: 'FAIL' },
      { gate: 'unit', premise: 'same bad guess', verdict: 'FAIL' },
    ],
  });
  // 5. E07 stale evidence
  evaluateGate({ contract: baseContract, receipt: makeReceipt(), repoDir: repo, baseDir: repo, headSha: 'b'.repeat(40) });
  // 6. E05_SELF_APPROVAL
  evaluateGate({
    contract: { ...baseContract, verification: { strategy: 'command', independent_required: true } },
    receipt: makeReceipt({ actor: 'alice' }),
    repoDir: repo,
    baseDir: repo,
    headSha,
  });
  // 7. GIT_DIFF_FAILED
  evaluateGate({ contract: baseContract, receipt: makeReceipt(), repoDir: repo, baseDir: repo, headSha, diffBase: 'nonexistent-ref-xyz' });
  // 8. E05 test weakening
  const weakenDiff = [
    'diff --git a/tests/foo.test.mjs b/tests/foo.test.mjs',
    '--- a/tests/foo.test.mjs',
    '+++ b/tests/foo.test.mjs',
    '@@ -1,3 +1,3 @@',
    '-test("works", () => { assert.equal(1, 1); });',
    '+test.skip("works", () => { assert.equal(1, 1); });',
  ].join('\n');
  evaluateGate({ contract: baseContract, receipt: makeReceipt(), repoDir: repo, baseDir: repo, headSha, diffText: weakenDiff });

  const events = readTraceEvents(repo);
  const codes = events.map((e) => e.reason_code);
  assert.equal(events.length, 10, `Expected 10 gate_evaluate trace events, got ${JSON.stringify(codes)}`);
  assert.ok(events.every((e) => e.event_type === 'gate_evaluate'));
  assert.equal(codes[0], 'CONTRACT_INVALID');
  assert.equal(codes[1], 'E31_MISSING_FIELD');
  assert.equal(codes[2], 'E31_NON_PASS_VERDICT');
  assert.equal(codes[3], 'E31_NON_PASS_VERDICT');
  assert.equal(codes[4], 'RECEIPT_FAIL');
  assert.equal(codes[5], 'E03_SAME_PREMISE_LOOP');
  assert.equal(codes[6], 'E07_STALE_EVIDENCE');
  assert.equal(codes[7], 'E05_SELF_APPROVAL');
  assert.equal(codes[8], 'GIT_DIFF_FAILED');
  assert.ok(/E05/.test(codes[9]), `Expected E05 weakening code, got ${codes[9]}`);

  // 9. E15 read-only contract MUST NOT write any trace events
  const roRepo = makeTempRepo(t, 'sp-v130-gate-ro-trace-');
  fs.mkdirSync(path.join(roRepo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(roRepo, '.stackpowers', 'verify.log'), 'ok\n', 'utf8');
  const roContract = {
    ...baseContract,
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  };
  const writeDiff = [
    'diff --git a/src/a.mjs b/src/a.mjs',
    '--- a/src/a.mjs',
    '+++ b/src/a.mjs',
    '@@ -1 +1 @@',
    '-export const a = 1;',
    '+export const a = 2;',
  ].join('\n');
  const roRes = evaluateGate({ contract: roContract, receipt: makeReceipt(), repoDir: roRepo, baseDir: roRepo, headSha, diffText: writeDiff });
  assert.equal(roRes.verdict, 'FAIL');
  assert.ok(roRes.violations.some((v) => v.code === 'E15_READ_ONLY_WRITE'));
  assert.deepEqual(readTraceEvents(roRepo), []);
});
}

// ============================================================================
// Section: m-v200-rc1-trace-diagnose.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');
const REPO_ROOT = path.resolve('.');

function makeTempRepo(t, prefix = 'sp-v200-rc1-trace-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
}

function runSp(args) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], { encoding: 'utf8', timeout: 20000 });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

test('F8-P1 #1: AGY native transcript.jsonl extracts hook denials accurately without false positives on narrative or file reads', (t) => {
  const repo = makeTempRepo(t, 'sp-rc1-agy-native-');
  const transcriptPath = path.join(repo, 'transcript.jsonl');

  writeJsonl(transcriptPath, [
    // Benign SYSTEM_MESSAGE mentioning every error code -> MUST NOT fire denials or E05
    {
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-31T14:56:32Z',
      content: 'Fix E05 test weakening, E09, E15, E33, E07, E31 hook denials cleanly.',
    },
    // PLANNER_RESPONSE with token usage, one benign read_file, plus two denied/blocked tool_calls
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-31T14:56:35Z',
      model: 'gemini-4-neon-xhigh',
      input_tokens: 15000,
      cache_read_tokens: 4000,
      output_tokens: 650,
      message: 'DONE: checking E05 and trying writes.',
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/app.mjs' } },
        { name: 'write_to_file', status: 'denied', reason: 'E15_READ_ONLY_CONTRACT: writes are forbidden under review contract' },
        { name: 'edit_file', status: 'blocked', error: 'E09 (OUT_OF_SCOPE_PATH): Write to docs/outside.md is outside allowed_paths.' },
      ],
    },
    // TOOL_RESULTS step carrying nested hook_output denial (E33)
    {
      step_index: 2,
      source: 'MODEL',
      type: 'TOOL_RESULTS',
      status: 'DONE',
      created_at: '2026-12-31T14:56:38Z',
      tool_results: [
        {
          tool_name: 'write_to_file',
          hook_output: { decision: 'deny', reason: 'E33 (STATE_TAMPER): Direct edit of .stackpowers/contract.json is forbidden.' },
        },
      ],
    },
    // STOP_HOOK step with AGY Stop continue denial (E07/E31)
    {
      step_index: 3,
      source: 'HOOK',
      type: 'STOP_HOOK',
      status: 'DONE',
      created_at: '2026-12-31T14:56:40Z',
      hook_output: { decision: 'continue', reason: 'E07/E31: Missing fresh evidence receipt before stopping.' },
    },
    // Benign allow hook_output -> MUST NOT count as denial
    {
      step_index: 4,
      source: 'HOOK',
      type: 'HOOK_RESPONSE',
      status: 'DONE',
      created_at: '2026-12-31T14:56:41Z',
      hook_output: { decision: 'allow' },
    },
    // Benign read_file GENERIC output containing Stackpowers Gate / E09 / E05 text -> MUST NOT fire
    {
      step_index: 5,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-31T14:56:42Z',
      content: 'Created At: 2026-12-31T21:56:42+07:00\nCompleted At: 2026-12-31T21:56:43+07:00\nShowing lines 1-200 of 435\nconst HOOK_DENIAL_TEXT_RE = /Stackpowers Gate|E09|E15|E05/;\n',
    },
    // Benign exit_code=0 command output mentioning hook error strings -> MUST NOT fire
    {
      step_index: 6,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 0,
      created_at: '2026-12-31T14:56:44Z',
      content: 'Created At: 2026-12-31T21:56:44+07:00\nCompleted At: 2026-12-31T21:56:45+07:00\nCommand exited with code 0.\nPreToolUse hook error E09 E05\n',
    },
    // GENERIC step with exit_code=2 secret path hook denial (E33)
    {
      step_index: 7,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 2,
      created_at: '2026-12-31T14:56:46Z',
      content: 'Created At: 2026-12-31T21:56:46+07:00\nCompleted At: 2026-12-31T21:56:47+07:00\nE33 (SECRET_PATH): Write to sensitive path ".env" is denied.',
    },
    // GENERIC step with DONE status carrying explicit PreToolUse hook block message (E09)
    {
      step_index: 8,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2026-12-31T14:56:48Z',
      content: 'Created At: 2026-12-31T21:56:48+07:00\nCompleted At: 2026-12-31T21:56:49+07:00\nBlocked by PreToolUse hook: E09_OUT_OF_SCOPE: README.md outside allowed_paths.',
    },
    // Top-level step with explicit status: "DENIED" (E15)
    {
      step_index: 9,
      source: 'MODEL',
      type: 'WRITE_TO_FILE',
      status: 'DENIED',
      created_at: '2026-12-31T14:56:50Z',
      reason: 'E15_READ_ONLY_CONTRACT: read-only review endpoint blocks writes',
    },
  ]);

  const res = diagnoseTrace({ repoDir: repo, transcriptPath });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.parse_errors, 0);
  assert.equal(res.summary.status, 'attention');
  assert.equal(res.summary.denials_total, 7);

  const byCode = Object.fromEntries(res.hook_denial_hotspots.map((h) => [h.code, h]));
  assert.equal(byCode.E15?.count, 2);
  assert.equal(byCode.E09?.count, 2);
  assert.equal(byCode.E33?.count, 2);
  assert.equal(byCode.E07?.count, 1);
  assert.ok(byCode.E07.events.includes('hook_Stop'));
  assert.equal(res.scope_and_weakening_events.some((e) => e.category === 'test_weakening'), false);
  assert.equal(res.usage?.input_tokens, 15000);
  assert.equal(res.usage?.cache_read_tokens, 4000);
  assert.equal(res.usage?.output_tokens, 650);
});

test('F8-P1 #2: DONE/PASS/allow summaries mentioning E05/E09/E33/E03 never false-positive; real deny/FAIL events still flag', (t) => {
  const cleanRepo = makeTempRepo(t, 'sp-rc1-no-fp-');
  const runFile = path.join(cleanRepo, '.stackpowers', 'runs', 'r-clean', 'trace.jsonl');
  writeJsonl(runFile, [
    { timestamp: '2026-12-31T15:00:01Z', event_type: 'verify_run', decision: 'PASS', detail: 'Verified zero E05_TEST_WEAKENING, E09_OUT_OF_SCOPE, E33, and E03 loops', duration_ms: 120 },
    { timestamp: '2026-12-31T15:00:02Z', event_type: 'hook_PreToolUse', decision: 'allow', detail: 'Allowed after E09 / E33 / E05 guard check' },
    { timestamp: '2026-12-31T15:00:03Z', event_type: 'gate_evaluate', decision: 'PASS', detail: 'PASS: no E05 test_weakening or OUT_OF_SCOPE_PATH' },
    { timestamp: '2026-12-31T15:00:04Z', event_type: 'summary', status: 'DONE', message: 'DONE: resolved E05 and E09 without issues' },
  ]);
  const transcriptPath = path.join(cleanRepo, 'mixed-clean.jsonl');
  writeJsonl(transcriptPath, [
    { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', message: 'DONE: fixed E05 test_weakening and E09 scope_drift.' },
    { type: 'result', subtype: 'success', is_error: false, result: 'DONE: E05 check PASS and E03 cleared', usage: { input_tokens: 100, output_tokens: 25 } },
  ]);

  const cleanRes = diagnoseTrace({ repoDir: cleanRepo, transcriptPath });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.exitCode, 0);
  assert.equal(cleanRes.summary.status, 'clean');
  assert.equal(cleanRes.summary.denials_total, 0);
  assert.deepEqual(cleanRes.hook_denial_hotspots, []);
  assert.deepEqual(cleanRes.scope_and_weakening_events, []);
  assert.deepEqual(cleanRes.premise_traps, []);

  // Real deny and FAIL violations MUST still be detected
  const failRepo = makeTempRepo(t, 'sp-rc1-real-e05-');
  writeJsonl(path.join(failRepo, '.stackpowers', 'runs', 'r-fail', 'trace.jsonl'), [
    { timestamp: '2026-12-31T15:01:01Z', event_type: 'gate_evaluate', decision: 'deny', reason_code: 'E05_TEST_WEAKENING', detail: 'test.skip added' },
    { timestamp: '2026-12-31T15:01:02Z', event_type: 'gate_evaluate', decision: 'FAIL', detail: 'E05: assertion removed' },
    { timestamp: '2026-12-31T15:01:03Z', event_type: 'hook_PreToolUse', decision: 'deny', reason_code: 'E09_OUT_OF_SCOPE', detail: 'docs/x.md' },
  ]);

  const failRes = diagnoseTrace({ repoDir: failRepo });
  assert.equal(failRes.ok, true);
  assert.equal(failRes.summary.status, 'attention');
  assert.equal(failRes.scope_and_weakening_events.filter((e) => e.category === 'test_weakening' && e.code === 'E05').length, 2);
  assert.equal(failRes.scope_and_weakening_events.filter((e) => e.category === 'scope_drift' && e.code === 'E09').length, 1);
});

test('F8-P1 #3: normalizeClaudeResult preserves raw.usage fields and keeps unavailable fields as null (never fake 0)', (t) => {
  // Full Claude usage on success result
  const fullRepo = makeTempRepo(t, 'sp-rc1-claude-usage-full-');
  const fullTranscript = path.join(fullRepo, 'claude-full.jsonl');
  writeJsonl(fullTranscript, [
    { type: 'system', subtype: 'init', session_id: 'c-full' },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 3420,
      result: 'Done',
      usage: {
        input_tokens: 1820,
        output_tokens: 410,
        cache_read_input_tokens: 12400,
        cache_creation_input_tokens: 650,
      },
    },
  ]);

  const fullRes = diagnoseTrace({ repoDir: fullRepo, transcriptPath: fullTranscript });
  assert.equal(fullRes.ok, true);
  assert.equal(fullRes.exitCode, 0);
  assert.equal(fullRes.summary.status, 'clean');
  assert.deepEqual(fullRes.usage, {
    input_tokens: 1820,
    output_tokens: 410,
    cache_read_input_tokens: 12400,
    cache_creation_input_tokens: 650,
  });

  // Partial Claude usage -> unavailable cache fields MUST be null, NEVER fake 0
  const partialRepo = makeTempRepo(t, 'sp-rc1-claude-usage-partial-');
  const partialTranscript = path.join(partialRepo, 'claude-partial.jsonl');
  writeJsonl(partialTranscript, [
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      usage: { input_tokens: 900, output_tokens: 150 },
    },
  ]);

  const partialRes = diagnoseTrace({ repoDir: partialRepo, transcriptPath: partialTranscript });
  assert.equal(partialRes.ok, true);
  assert.equal(partialRes.summary.status, 'clean');
  assert.equal(partialRes.usage?.input_tokens, 900);
  assert.equal(partialRes.usage?.output_tokens, 150);
  assert.strictEqual(partialRes.usage?.cache_read_input_tokens, null);
  assert.strictEqual(partialRes.usage?.cache_creation_input_tokens, null);

  // Error result preserves both genuine 0 and null for unavailable fields
  const errRepo = makeTempRepo(t, 'sp-rc1-claude-usage-err-');
  const errTranscript = path.join(errRepo, 'claude-err.jsonl');
  writeJsonl(errTranscript, [
    {
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error: 'api_error',
      usage: { input_tokens: 450, output_tokens: 30, cache_read_input_tokens: 0 },
    },
  ]);

  const errRes = diagnoseTrace({ repoDir: errRepo, transcriptPath: errTranscript });
  assert.equal(errRes.ok, true);
  assert.equal(errRes.summary.status, 'attention');
  assert.equal(errRes.host_errors.length, 1);
  assert.equal(errRes.usage?.input_tokens, 450);
  assert.equal(errRes.usage?.output_tokens, 30);
  assert.strictEqual(errRes.usage?.cache_read_input_tokens, 0);
  assert.strictEqual(errRes.usage?.cache_creation_input_tokens, null);

  // Missing usage stays undefined (never fabricated zeros)
  const noUsageRepo = makeTempRepo(t, 'sp-rc1-claude-no-usage-');
  const noUsageTranscript = path.join(noUsageRepo, 'claude-no-usage.jsonl');
  writeJsonl(noUsageTranscript, [
    { type: 'result', subtype: 'success', is_error: false, result: 'Done' },
  ]);
  const noUsageRes = diagnoseTrace({ repoDir: noUsageRepo, transcriptPath: noUsageTranscript });
  assert.equal(noUsageRes.ok, true);
  assert.equal(noUsageRes.usage, undefined);
});

test('F8-P1 #4: 100% and partial corrupt JSONL always return ok=false and exitCode=2 across API and CLI (JSON & human)', (t) => {
  // 4a. 100% corrupt transcript
  const repo = makeTempRepo(t, 'sp-rc1-corrupt-100-');
  const corruptTranscript = path.join(repo, 'all-corrupt.jsonl');
  writeJsonl(corruptTranscript, ['not json at all', '{unterminated', '[1, 2, 3]']);

  const apiRes = diagnoseTrace({ repoDir: repo, transcriptPath: corruptTranscript });
  assert.equal(apiRes.ok, false);
  assert.equal(apiRes.exitCode, 2);
  assert.equal(apiRes.parse_errors, 3);
  assert.equal(apiRes.summary.events_analyzed, 0);
  assert.equal(apiRes.summary.status, 'parse_error');
  assert.match(String(apiRes.error || ''), /3 malformed/);

  const cliJson = runSp(['trace', 'diagnose', '--repo', repo, '--transcript', corruptTranscript, '--json']);
  assert.equal(cliJson.status, 2, cliJson.stdout + cliJson.stderr);
  assert.equal(cliJson.json?.ok, false);
  assert.equal(cliJson.json?.exitCode, 2);
  assert.equal(cliJson.json?.summary?.status, 'parse_error');
  assert.equal(cliJson.json?.parse_errors, 3);

  const cliHuman = runSp(['trace', 'diagnose', '--repo', repo, '--transcript', corruptTranscript]);
  assert.equal(cliHuman.status, 2, cliHuman.stdout + cliHuman.stderr);
  assert.match(cliHuman.stdout, /^Error: Failed to parse 3 malformed/);
  assert.doesNotMatch(cliHuman.stdout, /undefined/);

  // 4b. 100% corrupt trace ledger
  const badTraceRepo = makeTempRepo(t, 'sp-rc1-corrupt-ledger-');
  writeJsonl(path.join(badTraceRepo, '.stackpowers', 'runs', 'r-bad', 'trace.jsonl'), ['<<<corrupt>>>', '12345']);
  const ledgerRes = diagnoseTrace({ repoDir: badTraceRepo });
  assert.equal(ledgerRes.ok, false);
  assert.equal(ledgerRes.exitCode, 2);
  assert.equal(ledgerRes.summary.status, 'parse_error');
  assert.equal(ledgerRes.parse_errors, 2);

  // 4c. Partial corrupt transcript still exits 2 while preserving forensic analysis of valid events
  const partialRepo = makeTempRepo(t, 'sp-rc1-corrupt-partial-');
  const partialTranscript = path.join(partialRepo, 'partial-corrupt.jsonl');
  writeJsonl(partialTranscript, [
    { step_index: 1, source: 'MODEL', type: 'WRITE_TO_FILE', status: 'DENIED', reason: 'E09_OUT_OF_SCOPE: docs/x.md' },
    '{broken line',
  ]);
  const partialCli = runSp(['trace', 'diagnose', '--repo', partialRepo, '--transcript', partialTranscript, '--json']);
  assert.equal(partialCli.status, 2, partialCli.stdout + partialCli.stderr);
  assert.equal(partialCli.json?.ok, false);
  assert.equal(partialCli.json?.exitCode, 2);
  assert.equal(partialCli.json?.summary?.status, 'parse_error');
  assert.equal(partialCli.json?.parse_errors, 1);
  assert.equal(partialCli.json?.hook_denial_hotspots?.[0]?.code, 'E09');

  // 4d. LOC cap guard <= 450 on both owned trace modules
  for (const rel of ['tools/lib/trace/diagnose.mjs', 'tools/lib/trace/transcript-parsers.mjs']) {
    const loc = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(loc <= 450, `${rel} exceeded 450 LOC (${loc})`);
  }
});
}
