import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyProseTier, PROSE_TIER_THRESHOLDS, runProseAblation } from '../tools/lib/prose-ablation.mjs';
import { checkStatechartPreservation } from '../tools/lib/statechart-check.mjs';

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

test('wave3: statechart-check reports unreachable_states, multiple initials, and deadlock_states', () => {
  const res = checkStatechartPreservation({
    model: {
      initials: ['Idle', 'Recovered'],
      states: [
        { id: 'Idle' },
        { id: 'Recovered' },
        { id: 'Orphan' },
        { id: 'Sink' },
        { id: 'Done', terminal: true },
      ],
      transitions: [
        { from: 'Idle', to: 'Sink', event: 'drop' },
        { from: 'Recovered', to: 'Done', event: 'finish' },
      ],
    },
  });
  assert.equal(res.verdict, 'FAIL');
  assert.equal(res.exitCode, 1);
  assert.deepEqual(res.unreachable_states, ['Orphan']);
  assert.deepEqual(res.deadlock_states, ['Sink']);
  assert.deepEqual(res.deadlocks, ['Sink']);
});

test('wave3: statechart-check detects nondeterministic guards and allows distinct guards', () => {
  const unguarded = checkStatechartPreservation({
    model: {
      initial: 'Open',
      states: [{ id: 'Open' }, { id: 'Paid', terminal: true }, { id: 'Void', terminal: true }],
      transitions: [
        { from: 'Open', to: 'Paid', event: 'settle' },
        { from: 'Open', to: 'Void', event: 'settle' },
      ],
    },
  });
  assert.equal(unguarded.exitCode, 1);
  assert.equal(unguarded.nondeterministic_guards.length, 1);
  assert.equal(unguarded.nondeterministic_guards[0].reason, 'multiple_unguarded_targets');

  const mixed = checkStatechartPreservation({
    model: {
      initial: 'Open',
      states: [{ id: 'Open' }, { id: 'Paid', terminal: true }, { id: 'Void', terminal: true }],
      transitions: [
        { from: 'Open', to: 'Paid', event: 'settle', guard: 'amount > 0' },
        { from: 'Open', to: 'Void', event: 'settle' },
      ],
    },
  });
  assert.equal(mixed.nondeterministic_guards[0].reason, 'unguarded_overlaps_guarded');

  const dupGuard = checkStatechartPreservation({
    model: {
      initial: 'Open',
      states: [{ id: 'Open' }, { id: 'Paid', terminal: true }, { id: 'Void', terminal: true }],
      transitions: [
        { from: 'Open', to: 'Paid', event: 'settle', guard: 'amount > 0' },
        { from: 'Open', to: 'Void', event: 'settle', guard: 'amount   >   0' },
      ],
    },
  });
  assert.match(dupGuard.nondeterministic_guards[0].reason, /^duplicate_guard:/);

  const deterministic = checkStatechartPreservation({
    model: {
      initial: 'Open',
      states: [{ id: 'Open' }, { id: 'Paid', terminal: true }, { id: 'Void', terminal: true }],
      transitions: [
        { from: 'Open', to: 'Paid', event: 'settle', guard: 'amount > 0' },
        { from: 'Open', to: 'Void', event: 'settle', guard: 'amount <= 0' },
      ],
    },
  });
  assert.equal(deterministic.verdict, 'PASS');
  assert.deepEqual(deterministic.nondeterministic_guards, []);
});

test('wave3: statechart-check enforces forbidden_transitions negative controls', () => {
  const base = {
    initial: 'Draft',
    states: [{ id: 'Draft' }, { id: 'Review' }, { id: 'Merged', terminal: true }],
    forbidden_transitions: [{ from: 'Draft', to: 'Merged', reason: 'cannot bypass review' }],
  };
  const bad = checkStatechartPreservation({
    model: {
      ...base,
      transitions: [
        { from: 'Draft', to: 'Review', event: 'open' },
        { from: 'Draft', to: 'Merged', event: 'force_merge' },
        { from: 'Review', to: 'Merged', event: 'merge' },
      ],
    },
  });
  assert.equal(bad.verdict, 'FAIL');
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.forbidden_transition_violations.length, 1);
  assert.equal(bad.forbidden_transition_violations[0].code, 'FORBIDDEN_TRANSITION');
  assert.equal(bad.forbidden_transition_violations[0].reachable, true);

  const good = checkStatechartPreservation({
    model: {
      ...base,
      transitions: [
        { from: 'Draft', to: 'Review', event: 'open' },
        { from: 'Review', to: 'Merged', event: 'merge' },
      ],
    },
  });
  assert.equal(good.verdict, 'PASS');
  assert.deepEqual(good.forbidden_transition_violations, []);
});

test('wave3: statechart-check replays executable traces with safe guards and invariants', () => {
  const base = {
    initial: 'Idle',
    initial_context: { balance: 10 },
    states: [{ id: 'Idle' }, { id: 'Charged' }, { id: 'Closed', terminal: true }],
    transitions: [
      { from: 'Idle', to: 'Charged', event: 'charge', guard: 'balance >= 5', set: { balance: 5 } },
      { from: 'Charged', to: 'Closed', event: 'close', set: { balance: 5 } },
      { from: 'Charged', to: 'Closed', event: 'overdraw', set: { balance: -1 } },
    ],
  };

  const passRes = checkStatechartPreservation({
    model: {
      ...base,
      traces: [
        {
          name: 'happy',
          events: ['charge', 'close'],
          invariants: [{ field: 'balance', op: '>=', value: 0 }, { state_not: 'Broken' }, 'balance >= 0'],
        },
      ],
    },
  });
  assert.equal(passRes.verdict, 'PASS', JSON.stringify(passRes.violations));
  assert.equal(passRes.trace_results[0].ok, true);
  assert.equal(passRes.trace_results[0].final_state, 'Closed');

  const invFail = checkStatechartPreservation({
    model: {
      ...base,
      traces: [{ name: 'overdraw', events: ['charge', 'overdraw'], invariants: ['balance >= 0'] }],
    },
  });
  assert.equal(invFail.verdict, 'FAIL');
  assert.equal(invFail.trace_violations[0].code, 'TRACE_INVARIANT_VIOLATION');
  assert.equal(invFail.trace_violations[0].step, 2);

  const blocked = checkStatechartPreservation({
    model: {
      ...base,
      traces: [{ name: 'insufficient', context: { balance: 1 }, events: ['charge'] }],
    },
  });
  assert.equal(blocked.verdict, 'FAIL');
  assert.equal(blocked.trace_violations[0].code, 'TRACE_TRANSITION_BLOCKED');

  // Guard parser is strictly declarative (no eval execution)
  const injection = checkStatechartPreservation({
    model: {
      initial: 'Idle',
      states: [{ id: 'Idle' }, { id: 'Done', terminal: true }],
      transitions: [{ from: 'Idle', to: 'Done', event: 'go', guard: 'process.exit(99)' }],
      traces: [{ name: 'safe-guard', events: ['go'] }],
    },
  });
  assert.equal(injection.verdict, 'PASS');
});

test('wave3: all 10 on-demand playbooks/references carry cognitive depth tables within prose budget', () => {
  const expectations = [
    ['playbooks/test-driven-development.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['playbooks/systematic-debugging.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['playbooks/route-pr-finishing.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['skills/using-stackpowers/references/rigor-modes.md', /## Anti-Rationalization/, /\| Rationalization \| Reality \| Mechanical Counter \|/],
    ['playbooks/route-feature.md', /## Socratic Framing: Fast-Exit vs Deep-Probe/, /Fast-Exit[\s\S]*Deep-Probe/],
    ['skills/using-stackpowers/references/adaptive-router.md', /## Socratic Framing: Fast-Exit vs Deep-Probe/, /Fast-Exit[\s\S]*Deep-Probe/],
    ['playbooks/route-review-only.md', /## 2-Stage Subagent Review/, /Stage 1: Spec Compliance[\s\S]*Stage 2: Code Quality/],
    ['playbooks/bot-review-triage.md', /## 2-Stage Subagent Review/, /Stage 1: Spec Compliance[\s\S]*Stage 2: Code Quality/],
    ['playbooks/compare-solutions.md', /## `arena` Base\+Graft Decision Matrix/, /\*\*Base\*\*[\s\S]*\*\*Graft\*\*/],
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
