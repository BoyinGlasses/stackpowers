import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reviewScope } from '../tools/lib/scope/review.mjs';

test('optional .stackpowers/invariants.json flags forbidden packages, helpers, and layer boundaries; absent is no-op', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-inv-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const contract = {
    id: 'inv-test',
    revision: 1,
    intent: 'update service',
    goal: 'update service',
    non_goals: ['No unrelated changes'],
    invariants: ['Honor .stackpowers/invariants.json'],
    acceptance: ['Clean diff passes'],
    verification: { strategy: 'unit', driver: 'node --test' },
    budget: { max_retries: 2 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['**'], forbidden_writes: false },
  };
  const diff = [
    'diff --git a/package.json b/package.json',
    '--- a/package.json',
    '+++ b/package.json',
    '@@ -1,2 +1,3 @@',
    ' {"dependencies": {',
    '+  "left-pad": "^1.0.0"',
    ' }}',
    'diff --git a/src/ui/page.mjs b/src/ui/page.mjs',
    '--- a/src/ui/page.mjs',
    '+++ b/src/ui/page.mjs',
    '@@ -0,0 +1,2 @@',
    '+import db from "../db/client.mjs";',
    '+export const v = rawFetch("/api");',
  ].join('\n');

  // Absent invariants.json -> zero-op PASS
  const absent = reviewScope({ contract, repoDir: repo, diffText: diff });
  assert.equal(absent.verdict, 'PASS');
  assert.deepEqual(absent.invariant_violations, []);

  // Present invariants.json -> catches all 3 rules
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'invariants.json'), JSON.stringify({
    forbidden_packages: ['left-pad'],
    canonical_helpers: [{ pattern: 'rawFetch\\(', prefer: 'apiClient', message: 'Use apiClient instead of rawFetch' }],
    layer_boundaries: [{ from_glob: 'src/ui/**', forbid_import: '../db/', message: 'UI must not import db directly' }],
  }), 'utf8');

  const flagged = reviewScope({ contract, repoDir: repo, diffText: diff });
  assert.equal(flagged.verdict, 'FAIL');
  const codes = flagged.invariant_violations.map((v) => v.code).sort();
  assert.deepEqual(codes, [
    'INVARIANT_CANONICAL_HELPER',
    'INVARIANT_FORBIDDEN_PACKAGE',
    'INVARIANT_LAYER_BOUNDARY',
  ]);
});
