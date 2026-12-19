import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { verifySearch } from '../fixtures/mini-app-search/verify.mjs';
import {
  buildPilotSchedule,
  runPilotDryRun,
  sanitizeForGrader,
  summarizePilotResults,
  validatePilotProtocol,
} from '../tools/lib/pilot-harness.mjs';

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
