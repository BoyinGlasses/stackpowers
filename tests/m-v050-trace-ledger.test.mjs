import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { appendTraceEvent, readTraceEvents, summarizeTrace } from '../tools/lib/trace-ledger.mjs';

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
