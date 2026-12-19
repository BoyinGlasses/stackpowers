import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SP_BIN = path.resolve('bin/sp.mjs');

test('sp eval ablate-prose --strict exits 0 on repo (0 candidates) and exits 1 on oversized fixture', (t) => {
  const repoRun = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--json'], { encoding: 'utf8' });
  assert.equal(repoRun.status, 0, repoRun.stdout + repoRun.stderr);
  const parsed = JSON.parse(repoRun.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict, 'PASS');
  assert.equal(parsed.ablation_candidates_count, 0);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-prose-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'rules', 'bloated.md'), `${'word '.repeat(70)}\n`, 'utf8');

  const badRun = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--root', tmp, '--json'], { encoding: 'utf8' });
  assert.equal(badRun.status, 1, badRun.stdout + badRun.stderr);
  const badParsed = JSON.parse(badRun.stdout);
  assert.equal(badParsed.ok, false);
  assert.equal(badParsed.verdict, 'FAIL');
  assert.equal(badParsed.ablation_candidates_count, 1);
});
