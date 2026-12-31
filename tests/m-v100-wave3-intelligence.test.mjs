import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyProseTier, PROSE_TIER_THRESHOLDS, runProseAblation } from '../tools/lib/prose-ablation.mjs';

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
