import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { diagnoseTrace } from '../tools/lib/trace/diagnose.mjs';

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
