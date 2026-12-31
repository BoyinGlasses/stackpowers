import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { prepareArena, evaluateArena, cleanupArena } from '../tools/lib/arena/index.mjs';
import { handleArenaCommand } from '../tools/lib/cli/arena-command.mjs';
import {
  validateRegexSafety,
  compileSafeRegex,
  addLesson,
  listLessons,
  verifyLessons,
} from '../tools/lib/learn/index.mjs';
import { handleLearnCommand } from '../tools/lib/cli/learn-command.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { parseArgs } from '../tools/lib/cli/helpers.mjs';

function makeTempGitRepo(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function gitCommitAll(dir, msg) {
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', msg], { cwd: dir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

async function runCliHandler(handler, argv) {
  const { positionals, flags } = parseArgs(argv);
  const chunks = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    const exitCode = await handler({
      cmd: positionals[0],
      sub: positionals[1],
      flags,
      jsonMode: Boolean(flags.json),
      dryRun: Boolean(flags['dry-run']),
    });
    const stdout = chunks.join('');
    return { exitCode, stdout, json: flags.json && stdout.trim() ? JSON.parse(stdout) : null };
  } finally {
    process.stdout.write = origWrite;
  }
}

test('regex-safety: rejects ReDoS constructs and allows safe patterns', () => {
  const bad = [
    '(a+)+$',
    '(.*)*foo',
    '(a|aa)+',
    '([^x]+)+',
    '(\\w+)\\1+',
    '(?:[a-z]+){2,10}',
    '[unclosed',
    '',
    'a'.repeat(201),
  ];
  for (const pat of bad) {
    const res = validateRegexSafety(pat);
    assert.equal(res.ok, false, `Expected unsafe/invalid pattern to fail: ${pat}`);
  }

  const good = [
    'console\\.log\\(',
    '\\beval\\s*\\(',
    'rawFetch\\(',
    '(?:foo|bar)+',
    '(?:\\.[a-z]+)?',
    'dangerouslySetInnerHTML',
  ];
  for (const pat of good) {
    const res = compileSafeRegex(pat);
    assert.equal(res.ok, true, `Expected safe pattern to pass: ${pat} (${res.error})`);
    assert.ok(res.regex instanceof RegExp);
  }
});

test('sp learn: add all 4 kinds, ReDoS rejection, calibration pass/fail, list, verify, and scope-diff enforcement', async (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-learn-');
  fs.mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'db'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', dependencies: {} }, null, 2));
  fs.writeFileSync(path.join(repo, 'src', 'ui', 'view.mjs'), 'export const ok = 1;\n');
  fs.writeFileSync(path.join(repo, 'src', 'db', 'client.mjs'), 'export const db = {};\n');
  const baseSha = gitCommitAll(repo, 'init');

  // 1. ReDoS pattern rejected before saving
  const redosRes = addLesson({
    repoDir: repo,
    kind: 'forbidden-pattern',
    pattern: '(a+)+$',
    message: 'ReDoS test',
  });
  assert.equal(redosRes.ok, false);
  assert.equal(redosRes.exitCode, 1);

  // 2. Overbroad pattern rejected by self-calibration (matches clean code)
  const overbroadRes = addLesson({
    repoDir: repo,
    kind: 'forbidden-pattern',
    pattern: '\\w+',
    message: 'Too broad',
  });
  assert.equal(overbroadRes.ok, false);
  assert.equal(overbroadRes.exitCode, 1);

  // 3. Explicit bad calibration samples fail cleanly
  const badCal = addLesson({
    repoDir: repo,
    kind: 'forbidden-pattern',
    pattern: 'eval\\s*\\(',
    message: 'No eval',
    positiveSample: 'const safe = 1;',
    negativeSample: 'const safe2 = 2;',
  });
  assert.equal(badCal.ok, false);
  assert.equal(badCal.exitCode, 1);

  // 4. Add all 4 rule kinds cleanly
  const r1 = addLesson({
    repoDir: repo,
    kind: 'layer-boundary',
    id: 'ui-no-db',
    fromGlob: 'src/ui/**',
    forbidImport: '../db/',
    message: 'UI must not import db layer',
  });
  assert.equal(r1.ok, true, r1.error);

  const r2 = addLesson({
    repoDir: repo,
    kind: 'forbidden-package',
    pkg: 'left-pad',
  });
  assert.equal(r2.ok, true, r2.error);

  const r3 = addLesson({
    repoDir: repo,
    kind: 'canonical-helper',
    id: 'use-api-client',
    pattern: 'rawFetch\\(',
    prefer: 'apiClient',
    glob: 'src/**',
    message: 'Use apiClient instead of rawFetch',
  });
  assert.equal(r3.ok, true, r3.error);

  const r4 = addLesson({
    repoDir: repo,
    kind: 'forbidden-pattern',
    id: 'no-eval',
    glob: 'src/**/*.mjs',
    pattern: '\\beval\\s*\\(',
    message: 'Forbid eval() in source modules',
    positiveSample: 'const x = eval("1+1");',
    negativeSample: 'const x = evaluate("1+1");',
  });
  assert.equal(r4.ok, true, r4.error);

  // Idempotent duplicate add does not double-insert
  const r4Dup = addLesson({
    repoDir: repo,
    kind: 'forbidden-pattern',
    id: 'no-eval',
    glob: 'src/**/*.mjs',
    pattern: '\\beval\\s*\\(',
    message: 'Forbid eval() in source modules',
  });
  assert.equal(r4Dup.ok, true);
  assert.equal(r4Dup.deduplicated, true);

  // 5. List lessons via CLI handler
  const listed = await runCliHandler(handleLearnCommand, ['learn', 'list', '--repo', repo, '--json']);
  assert.equal(listed.exitCode, 0);
  assert.equal(listed.json.total, 4);
  assert.equal(listed.json.rules.forbidden_patterns.length, 1);

  // 6. Verify lessons passes on clean repo
  const verifiedClean = verifyLessons({ repoDir: repo, diffBase: baseSha });
  assert.equal(verifiedClean.ok, true, JSON.stringify(verifiedClean));
  assert.equal(verifiedClean.checked, 4);

  // 7. Regression caught by reviewScope via learned forbidden_patterns
  const contract = {
    id: 'learn-scope-test',
    revision: 1,
    base_sha: baseSha,
    intent: 'update view',
    goal: 'update view',
    non_goals: ['No unrelated changes'],
    invariants: ['Honor learned invariants'],
    acceptance: ['View renders safely'],
    verification: { strategy: 'unit', driver: 'node --test' },
    budget: { max_retries: 2 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  };
  fs.writeFileSync(path.join(repo, 'src', 'ui', 'view.mjs'), 'export const ok = eval("42");\n');
  const scopeFail = reviewScope({ contract, repoDir: repo });
  assert.equal(scopeFail.verdict, 'FAIL');
  assert.ok(
    scopeFail.invariant_violations.some((v) => v.code === 'INVARIANT_FORBIDDEN_PATTERN' && v.id === 'no-eval'),
    JSON.stringify(scopeFail.invariant_violations),
  );

  // Verify via CLI handler detects the violation too
  const verifyCli = await runCliHandler(handleLearnCommand, [
    'learn', 'verify', '--repo', repo, '--diff-base', baseSha, '--json',
  ]);
  assert.equal(verifyCli.exitCode, 1);
  assert.ok(verifyCli.json.scope_violations.length >= 1);

  // Clean up violation and confirm PASS
  fs.writeFileSync(path.join(repo, 'src', 'ui', 'view.mjs'), 'export const ok = 42;\n');
  const scopePass = reviewScope({ contract, repoDir: repo });
  assert.equal(scopePass.verdict, 'PASS');
});

test('sp learn: read-only active contract blocks sp learn add (E15)', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-learn-ro-');
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hi\n');
  const baseSha = gitCommitAll(repo, 'init');
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'ro-learn',
    revision: 1,
    base_sha: baseSha,
    intent: 'review',
    goal: 'review',
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  }));

  const blocked = addLesson({
    repoDir: repo,
    kind: 'forbidden-package',
    pkg: 'evil-pkg',
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.code, 'E15_READ_ONLY_CONTRACT');
});

test('sp arena: prepare -> competing worktrees -> evaluate (driver, diff, blast radius, perf, blind labels, Base/Graft) -> cleanup', async (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-arena-');
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });

  fs.writeFileSync(path.join(repo, 'src', 'shared.mjs'), 'export function sharedHelper(x) { return x + 1; }\n');
  fs.writeFileSync(path.join(repo, 'src', 'consumer1.mjs'), 'import { sharedHelper } from "./shared.mjs";\nexport const c1 = sharedHelper(1);\n');
  fs.writeFileSync(path.join(repo, 'src', 'consumer2.mjs'), 'import { sharedHelper } from "./shared.mjs";\nexport const c2 = sharedHelper(2);\n');
  fs.writeFileSync(path.join(repo, 'src', 'leaf.mjs'), 'export function compute(n) { return n; }\n');
  fs.writeFileSync(path.join(repo, 'verify', 'check.mjs'), [
    'import assert from "node:assert/strict";',
    'import { compute } from "../src/leaf.mjs";',
    'assert.equal(compute(5), 25);',
    'console.log("VERIFIER_OK");',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'verify', 'bench.mjs'), [
    'import { compute } from "../src/leaf.mjs";',
    'let sum = 0;',
    'for (let i = 0; i < 2000; i++) sum += compute(i % 10);',
    'if (sum <= 0) process.exit(1);',
  ].join('\n'));
  const baseSha = gitCommitAll(repo, 'init arena repo');

  // Invalid candidate slug fails
  const badPrep = prepareArena({ candidates: ['good', '../bad'], repoDir: repo });
  assert.equal(badPrep.ok, false);
  assert.equal(badPrep.exitCode, 2);

  // Prepare 2 competing candidates via CLI handler
  const prepCli = await runCliHandler(handleArenaCommand, [
    'arena', 'prepare', '--candidates', 'lean-leaf,broad-shared', '--id', 'bakeoff-1', '--repo', repo, '--json',
  ]);
  assert.equal(prepCli.exitCode, 0, prepCli.stdout);
  assert.equal(prepCli.json.ok, true);
  assert.equal(prepCli.json.base_sha, baseSha);
  assert.equal(prepCli.json.candidates.length, 2);

  const wtLean = prepCli.json.worktrees['lean-leaf'];
  const wtBroad = prepCli.json.worktrees['broad-shared'];
  assert.ok(fs.existsSync(wtLean));
  assert.ok(fs.existsSync(wtBroad));

  // Candidate 1 (lean-leaf): minimal leaf edit, 0 downstream consumers
  fs.writeFileSync(path.join(wtLean, 'src', 'leaf.mjs'), 'export function compute(n) { return n * n; }\n');
  gitCommitAll(wtLean, 'feat: square in leaf');

  // Candidate 2 (broad-shared): edits shared.mjs (2 consumers!) + adds extra edge-case test file
  fs.writeFileSync(path.join(wtBroad, 'src', 'shared.mjs'), [
    'export function sharedHelper(x) { return x + 1; }',
    'export function square(n) { return n * n; }',
  ].join('\n'));
  fs.writeFileSync(path.join(wtBroad, 'src', 'leaf.mjs'), [
    'import { square } from "./shared.mjs";',
    'export function compute(n) { return square(n); }',
  ].join('\n'));
  fs.writeFileSync(path.join(wtBroad, 'verify', 'edge.test.mjs'), 'export const edgeCase = true;\n');
  gitCommitAll(wtBroad, 'feat: square via shared helper + edge test');

  // Evaluate via CLI handler with real driver and interleaved perfCmd
  const evalCli = await runCliHandler(handleArenaCommand, [
    'arena', 'evaluate',
    '--arena', 'bakeoff-1',
    '--driver', 'verify/check.mjs',
    '--perf-cmd', 'node verify/bench.mjs',
    '--trials', '2',
    '--repo', repo,
    '--json',
  ]);
  assert.equal(evalCli.exitCode, 0, evalCli.stdout);
  const ev = evalCli.json;
  assert.equal(ev.ok, true);
  assert.equal(ev.blind_matrix.length, 2);
  assert.deepEqual(Object.keys(ev.reveal_map).sort(), ['Candidate 1', 'Candidate 2']);

  // Both pass verification; lean-leaf wins Base due to smaller blast_radius (0 vs 2)
  assert.equal(ev.base.candidate, 'lean-leaf');
  assert.equal(ev.candidates['lean-leaf'].verification.verdict, 'PASS');
  assert.equal(ev.candidates['broad-shared'].verification.verdict, 'PASS');
  assert.equal(ev.candidates['lean-leaf'].blast_radius, 0);
  assert.equal(ev.candidates['broad-shared'].blast_radius, 2);
  assert.ok(ev.candidates['lean-leaf'].diff_loc < ev.candidates['broad-shared'].diff_loc);
  assert.equal(typeof ev.candidates['lean-leaf'].perf.median_ms, 'number');
  assert.equal(ev.candidates['lean-leaf'].perf.trials, 2);
  assert.ok(fs.existsSync(ev.candidates['lean-leaf'].receipt_path));
  assert.ok(fs.existsSync(ev.report_path));

  // Graft delta reports runner-up's exclusive edge test file
  assert.equal(ev.graft_deltas.length, 1);
  assert.equal(ev.graft_deltas[0].from_candidate, 'broad-shared');
  assert.ok(ev.graft_deltas[0].exclusive_files.includes('verify/edge.test.mjs'));
  assert.ok(ev.graft_deltas[0].test_files.includes('verify/edge.test.mjs'));

  // Cleanup removes worktrees and arena run directory cleanly
  const cleanCli = await runCliHandler(handleArenaCommand, [
    'arena', 'cleanup', '--arena', 'bakeoff-1', '--repo', repo, '--json',
  ]);
  assert.equal(cleanCli.exitCode, 0, cleanCli.stdout);
  assert.equal(cleanCli.json.ok, true);
  assert.equal(fs.existsSync(wtLean), false);
  assert.equal(fs.existsSync(wtBroad), false);
  assert.equal(fs.existsSync(prepCli.json.arena_dir), false);
});

test('sp arena: rejects read-only active contracts (E15)', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v120-arena-ro-');
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'index.mjs'), 'export const v = 1;\n');
  const baseSha = gitCommitAll(repo, 'init');
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'ro-arena',
    revision: 1,
    base_sha: baseSha,
    intent: 'review only',
    goal: 'review only',
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  }));

  const blocked = prepareArena({ candidates: ['a', 'b'], repoDir: repo });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.code, 'E15_READ_ONLY_CONTRACT');
});
