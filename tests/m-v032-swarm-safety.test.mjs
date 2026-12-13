import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeDispatch, parseReviewVerdictFromText } from '../tools/lib/dispatch.mjs';

const approved = '{"verdict":"PASS","blockers":[],"summary":"Totals reconcile"}';
const fenced = '```json\n' + approved + '\n```';

test('review: only an unambiguous terminal approval can advance', () => {
  for (const text of [approved, 'Checked totals.\n' + fenced, 'Checked totals.\nVERDICT: PASS']) {
    assert.equal(parseReviewVerdictFromText(text).verdict, 'PASS', text);
  }
  for (const text of [
    'Previous: VERDICT: PASS\nVERDICT: FAIL',
    fenced + '\nVERDICT: FAIL',
    'VERDICT: BLOCKED\n' + fenced,
    fenced + '\n' + fenced,
    'VERDICT: PASS\nTotals still missing',
    'Previous verdict: PASS',
    'VERDICT: PASS\n{"verdict":',
  ]) {
    assert.notEqual(parseReviewVerdictFromText(text).verdict, 'PASS', text);
  }
});

test('review: explicit or malformed blockers veto approval', () => {
  for (const blockers of [['Totals mismatch'], 'missing invoice', null]) {
    const response = JSON.stringify({ verdict: 'PASS', blockers });
    assert.notEqual(parseReviewVerdictFromText(response).verdict, 'PASS', response);
  }
  const failed = parseReviewVerdictFromText('{"verdict":"FAIL","blockers":["Totals mismatch"]}');
  assert.equal(failed.verdict, 'FAIL');
  assert.deepEqual(failed.blockers, ['Totals mismatch']);
});

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('review: an excerpt of a long receipt cannot stand in for the decision', async (t) => {
  const cwd = scratch(t);
  const script = path.join(cwd, 'fixture.mjs');
  const result = 'VERDICT: PASS'.padEnd(3000) + '\nVERDICT: FAIL';
  fs.writeFileSync(script, `console.log(JSON.stringify({type: 'result', result: ${JSON.stringify(result)}}));`);
  const shim = path.join(cwd, process.platform === 'win32' ? 'fixture.cmd' : 'fixture.sh');
  const command = `"${process.execPath}" "${script}"`;
  fs.writeFileSync(shim, process.platform === 'win32' ? `@echo off\r\n${command} %*\r\n` : `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
  const response = await executeDispatch({
    taskId: 'bill', role: 'reviewer', actorId: 'audit', cwd, briefText: 'Check totals.',
    actor: { harness: 'claude', read_only: true, timeout_sec: 10 },
    capabilities: { dispatch_capabilities: { claude_cli: { available: true, path: shim } } },
  });
  assert.equal(response.ok, true, response.error);
  assert.notEqual(parseReviewVerdictFromText(response.final_message).verdict, 'PASS');
});
