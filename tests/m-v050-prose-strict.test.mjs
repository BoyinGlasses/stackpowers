import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SP_BIN = path.resolve('bin/sp.mjs');

test('sp eval ablate-prose --strict enforces two-tier prose budgets', (t) => {
  const repoRun = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--json'], { encoding: 'utf8' });
  assert.equal(repoRun.status, 0, repoRun.stdout + repoRun.stderr);
  const parsed = JSON.parse(repoRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict, 'PASS');
  assert.equal(parsed.ablation_candidates_count, 0);
  assert.equal(parsed.thresholds.max_lines, 75);
  assert.equal(parsed.tier_thresholds.always_loaded.max_lines, 75);
  assert.equal(parsed.tier_thresholds.on_demand.max_lines, 160);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-prose-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'playbooks'), { recursive: true });

  // Tier 1 (always_loaded): >75 lines fails
  fs.writeFileSync(path.join(tmp, 'rules', 'bloated.md'), `${Array(80).fill('rule line').join('\n')}\n`, 'utf8');
  // Tier 2 (on_demand): 100 lines passes, 170 lines fails
  fs.writeFileSync(path.join(tmp, 'playbooks', 'ok-100.md'), `${Array(99).fill('step line').join('\n')}\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'playbooks', 'bloated-170.md'), `${Array(169).fill('step line').join('\n')}\n`, 'utf8');

  const badRun = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--root', tmp, '--json'], { encoding: 'utf8' });
  assert.equal(badRun.status, 1, badRun.stdout + badRun.stderr);
  const badParsed = JSON.parse(badRun.stdout);
  assert.equal(badParsed.ok, false);
  assert.equal(badParsed.verdict, 'FAIL');
  assert.equal(badParsed.ablation_candidates_count, 2);
  const byFile = new Map(badParsed.ablation_candidates.map((c) => [c.file, c]));
  assert.equal(byFile.has('playbooks/ok-100.md'), false);
  assert.equal(byFile.get('rules/bloated.md')?.tier, 'always_loaded');
  assert.ok(byFile.get('rules/bloated.md')?.reasons.includes('lines>75'));
  assert.equal(byFile.get('playbooks/bloated-170.md')?.tier, 'on_demand');
  assert.ok(byFile.get('playbooks/bloated-170.md')?.reasons.includes('lines>160'));
});
