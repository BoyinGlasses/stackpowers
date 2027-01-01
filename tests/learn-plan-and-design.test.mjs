// Consolidated domain test suite: learn-plan-and-design.test.mjs
// Merged from: m-v120-arena-and-learn.test.mjs, m-v120-plan-pipeline.test.mjs, m6-p1-design-cognition.test.mjs, m6-p1-p2-ops-eval-formal.test.mjs, m-v040-git-hooks.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import { auditWorkspaceBlinding, buildCounterbalancedArmOrder, extractOpenedFiles } from '../evals/live-host-runner.mjs';
import { parseArgs } from '../tools/lib/cli/helpers.mjs';
import { handleLearnCommand } from '../tools/lib/cli/learn-command.mjs';
import { handlePlanCommand } from '../tools/lib/cli/plan-command.mjs';
import { recallGitHistory } from '../tools/lib/context-compiler.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { renderPrePushHook } from '../tools/lib/git-hooks.mjs';
import { probeGithubPr } from '../tools/lib/integration/gh-probe.mjs';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { checkTrunkDrift } from '../tools/lib/integration/rebase.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import {
  addLesson,
  compileSafeRegex,
  listLessons,
  validateRegexSafety,
  verifyLessons,
} from '../tools/lib/learn/index.mjs';
import { vetPerfBenchmark } from '../tools/lib/perf-vet.mjs';
import { initPlan, validatePlan } from '../tools/lib/plan/index.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';

// ============================================================================
// Section: m-v120-arena-and-learn.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v120-plan-pipeline.test.mjs
// ============================================================================
{
function makeTempRepo(t, prefix = 'sp-v120-plan-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  return dir;
}

function makeGitRepoWithContract(t, contractOverrides = {}) {
  const repo = makeTempRepo(t);
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const contract = {
    id: 'demo-feature',
    revision: 1,
    base_sha: baseSha,
    intent: 'Add structured slice planning and graph compilation',
    goal: 'Implement plan init, validate, and to-graph commands',
    non_goals: ['Do not add runtime dependencies'],
    invariants: ['Concurrent slices own disjoint paths'],
    acceptance: [
      'AC-1: sp plan init creates design.md and plan.json',
      'AC-2: sp plan validate detects cycles and parallel path collisions',
      'AC-3: sp plan to-graph emits a schema-valid task-graph.json',
    ],
    verification: { strategy: 'driver', driver: 'node --test tests/plan.test.mjs' },
    scope: {
      allowed_paths: ['src/', 'tests/'],
      denied_paths: ['src/secret.mjs'],
    },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    budget: { max_retries: 2 },
    ...contractOverrides,
  };
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  return { repo, contract, contractPath };
}

function captureStdout(fn) {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  return Promise.resolve()
    .then(fn)
    .then(
      (result) => {
        process.stdout.write = orig;
        return { result, stdout: out };
      },
      (err) => {
        process.stdout.write = orig;
        throw err;
      },
    );
}

test('initPlan binds active contract, writes design.md + plan.json, and supports dryRun', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);

  const dry = initPlan({ repoDir: repo, dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.dry_run, true);
  assert.equal(Array.isArray(dry.would_write), true);
  assert.equal(dry.would_write.length, 2);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'plan.json')), false);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'design.md')), false);

  const res = initPlan({ repoDir: repo });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(fs.existsSync(res.plan_path), true);
  assert.equal(fs.existsSync(res.design_path), true);

  const designMd = fs.readFileSync(res.design_path, 'utf8');
  assert.match(designMd, /Problem Reframing & Premise Risks/);
  assert.match(designMd, /2-Shape Boundary Candidates & Deletion Test/);
  assert.match(designMd, /Selected Deep-Module Boundary & Invariants/);

  const plan = JSON.parse(fs.readFileSync(res.plan_path, 'utf8'));
  assert.equal(plan.schema_version, '1.0');
  assert.equal(plan.contract_id, 'demo-feature');
  assert.equal(plan.intent, 'Add structured slice planning and graph compilation');
  assert.equal(plan.design_path, '.stackpowers/design.md');
  assert.equal(plan.slices.length, 1);
  assert.deepEqual(plan.slices[0].acceptance_refs, [0, 1, 2]);

  const check = validatePlan({ planPath: res.plan_path, contractPath, repoDir: repo });
  assert.equal(check.ok, true, JSON.stringify(check.errors));
  assert.equal(check.valid, true);
  assert.deepEqual(check.waves, [['slice-1']]);
});

test('initPlan handles generic template without contract, missing explicit --contract, and read-only guard', (t) => {
  const emptyRepo = makeTempRepo(t, 'sp-v120-nocontract-');
  const generic = initPlan({ repoDir: emptyRepo });
  assert.equal(generic.ok, true);
  assert.equal(generic.contract_bound, false);
  assert.equal(fs.existsSync(generic.plan_path), true);

  const missingExplicit = initPlan({ repoDir: emptyRepo, contractPath: '.stackpowers/does-not-exist.json' });
  assert.equal(missingExplicit.ok, false);
  assert.equal(missingExplicit.exitCode, 2);

  const { repo: roRepo } = makeGitRepoWithContract(t, {
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });
  const blocked = initPlan({ repoDir: roRepo });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.code, 'E15_READ_ONLY_CONTRACT');

  const { repo: writableRepo } = makeGitRepoWithContract(t);
  const overwriteContract = initPlan({
    repoDir: writableRepo,
    outPath: path.join(writableRepo, '.stackpowers', 'contract.json'),
  });
  assert.equal(overwriteContract.ok, false);
  assert.equal(overwriteContract.exitCode, 2);
  assert.equal(overwriteContract.code, 'E33_OUT_PATH_FORBIDDEN');
});

test('validatePlan accepts valid multi-wave DAG with disjoint parallel paths and shared serialized paths', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);
  const plan = {
    schema_version: '1.0',
    plan_id: 'demo-plan',
    contract_id: 'demo-feature',
    intent: 'Add structured slice planning and graph compilation',
    design_path: '.stackpowers/design.md',
    slices: [
      {
        id: 'slice-a',
        title: 'Build parser module',
        goal: 'Implement src/parser.mjs',
        depends_on: [],
        allowed_paths: ['src/parser/*.mjs'],
        red_test: 'tests/parser.test.mjs',
        verify_driver: 'node --test tests/parser.test.mjs',
        acceptance_refs: [0],
      },
      {
        id: 'slice-b',
        title: 'Build formatter module',
        goal: 'Implement src/formatter.ts',
        depends_on: [],
        allowed_paths: ['src/parser/*.ts', 'src/formatter/'],
        red_test: 'tests/formatter.test.mjs',
        verify_driver: 'node --test tests/formatter.test.mjs',
        acceptance_refs: [1],
      },
      {
        id: 'slice-c',
        title: 'Wire integration',
        goal: 'Integrate parser and formatter',
        depends_on: ['slice-a', 'slice-b'],
        allowed_paths: ['src/parser/index.mjs', 'tests/integration.test.mjs'],
        red_test: 'tests/integration.test.mjs',
        verify_driver: 'node --test tests/integration.test.mjs',
        acceptance_refs: [2],
      },
    ],
  };

  const res = validatePlan({ plan, contractPath, repoDir: repo });
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.valid, true);
  assert.equal(res.exitCode, 0);
  assert.deepEqual(res.waves, [['slice-a', 'slice-b'], ['slice-c']]);
});

test('validatePlan flags dependency cycles, parallel path collisions, missing red_test, uncovered acceptance, and scope leaks', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);

  const cyclic = {
    schema_version: '1.0',
    plan_id: 'bad-cycle',
    contract_id: 'demo-feature',
    intent: 'Test cycle',
    slices: [
      {
        id: 's1',
        title: 'Slice 1',
        goal: 'One',
        depends_on: ['s2'],
        allowed_paths: ['src/a.mjs'],
        red_test: 'tests/a.test.mjs',
        verify_driver: 'node --test tests/a.test.mjs',
        acceptance_refs: [0, 1],
      },
      {
        id: 's2',
        title: 'Slice 2',
        goal: 'Two',
        depends_on: ['s1'],
        allowed_paths: ['src/b.mjs'],
        red_test: 'tests/b.test.mjs',
        verify_driver: 'node --test tests/b.test.mjs',
        acceptance_refs: [2],
      },
    ],
  };
  const cycRes = validatePlan({ plan: cyclic, contractPath, repoDir: repo });
  assert.equal(cycRes.ok, false);
  assert.equal(cycRes.exitCode, 1);
  assert.ok(cycRes.errors.some((e) => e.code === 'DEPENDENCY_CYCLE'), JSON.stringify(cycRes.errors));

  const colliding = {
    schema_version: '1.0',
    plan_id: 'bad-collide',
    contract_id: 'demo-feature',
    intent: 'Test collisions and missing fields',
    slices: [
      {
        id: 'w1',
        title: 'Worker 1',
        goal: 'Edit src tree',
        depends_on: [],
        allowed_paths: ['src/'],
        red_test: '',
        verify_driver: 'node --test tests/w1.test.mjs',
        acceptance_refs: [0],
      },
      {
        id: 'w2',
        title: 'Worker 2',
        goal: 'Edit specific file under src and outside scope',
        depends_on: [],
        allowed_paths: ['src/lib/core.mjs', 'docs/out-of-scope.md', 'src/secret.mjs'],
        red_test: 'tests/w2.test.mjs',
        verify_driver: 'TBD',
        acceptance_refs: [1],
      },
    ],
  };
  const colRes = validatePlan({ plan: colliding, contractPath, repoDir: repo });
  assert.equal(colRes.ok, false);
  assert.equal(colRes.exitCode, 1);
  const codes = new Set(colRes.errors.map((e) => e.code));
  assert.ok(codes.has('PARALLEL_PATH_COLLISION'), `Expected PARALLEL_PATH_COLLISION in ${[...codes]}`);
  assert.ok(codes.has('MISSING_RED_TEST'), `Expected MISSING_RED_TEST in ${[...codes]}`);
  assert.ok(codes.has('MISSING_VERIFY_DRIVER'), `Expected MISSING_VERIFY_DRIVER in ${[...codes]}`);
  assert.ok(codes.has('UNCOVERED_ACCEPTANCE'), `Expected UNCOVERED_ACCEPTANCE in ${[...codes]}`);
  assert.ok(codes.has('SLICE_PATH_OUTSIDE_CONTRACT_SCOPE'), `Expected SLICE_PATH_OUTSIDE_CONTRACT_SCOPE in ${[...codes]}`);
  assert.ok(codes.has('SLICE_PATH_DENIED'), `Expected SLICE_PATH_DENIED in ${[...codes]}`);
});

test('handlePlanCommand supports help, init, validate, and rejects unknown subcommands', async (t) => {
  const { repo } = makeGitRepoWithContract(t);

  const ignored = await handlePlanCommand({ cmd: 'other', sub: 'init', flags: {}, jsonMode: true, dryRun: false });
  assert.equal(ignored, undefined);

  const helpRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: undefined, flags: { help: true }, jsonMode: true, dryRun: false }),
  );
  assert.equal(helpRun.result, 0);
  assert.equal(JSON.parse(helpRun.stdout).command, 'plan');

  const badSub = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'unknown', flags: {}, jsonMode: true, dryRun: false }),
  );
  assert.equal(badSub.result, 2);

  const initRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'init', flags: { repo }, jsonMode: true, dryRun: false }),
  );
  assert.equal(initRun.result, 0, initRun.stdout);
  assert.equal(JSON.parse(initRun.stdout).ok, true);

  const valRun = await captureStdout(() =>
    handlePlanCommand({ cmd: 'plan', sub: 'validate', flags: { repo }, jsonMode: true, dryRun: false }),
  );
  assert.equal(valRun.result, 0, valRun.stdout);
  assert.equal(JSON.parse(valRun.stdout).valid, true);
});

test('validatePlan catches glob overlaps, unknown/self dependencies, missing file, and string acceptance refs', (t) => {
  const { repo, contractPath } = makeGitRepoWithContract(t);

  const missing = validatePlan({ planPath: path.join(repo, '.stackpowers', 'missing.json'), repoDir: repo });
  assert.equal(missing.ok, false);
  assert.equal(missing.exitCode, 2);

  const stringRefsPlan = {
    schema_version: '1.0',
    plan_id: 'str-refs',
    contract_id: 'demo-feature',
    intent: 'Add structured slice planning and graph compilation',
    slices: [
      {
        id: 's-1',
        title: 'First',
        goal: 'First goal',
        depends_on: [],
        allowed_paths: ['src/a/**'],
        red_test: 'tests/a.test.mjs',
        verify_driver: 'node --test tests/a.test.mjs',
        acceptance_refs: ['AC-1', 'AC-2'],
      },
      {
        id: 's-2',
        title: 'Second',
        goal: 'Second goal',
        depends_on: [],
        allowed_paths: ['src/b/**'],
        red_test: 'tests/b.test.mjs',
        verify_driver: 'node --test tests/b.test.mjs',
        acceptance_refs: ['AC-3: sp plan to-graph emits a schema-valid task-graph.json'],
      },
    ],
  };
  const okStr = validatePlan({ plan: stringRefsPlan, contractPath, repoDir: repo });
  assert.equal(okStr.ok, true, JSON.stringify(okStr.errors));
  assert.deepEqual(okStr.waves, [['s-1', 's-2']]);

  const globAndDepErr = {
    schema_version: '1.0',
    plan_id: 'glob-err',
    contract_id: 'demo-feature',
    intent: 'Test glob overlap and unknown dep',
    slices: [
      {
        id: 'g-1',
        title: 'Glob 1',
        goal: 'G1',
        depends_on: ['g-1', 'ghost'],
        allowed_paths: ['src/**'],
        red_test: 'tests/g1.test.mjs',
        verify_driver: 'node --test tests/g1.test.mjs',
        acceptance_refs: [0, 1],
      },
      {
        id: 'g-2',
        title: 'Glob 2',
        goal: 'G2',
        depends_on: [],
        allowed_paths: ['src/sub/*.mjs'],
        red_test: 'tests/g2.test.mjs',
        verify_driver: 'node --test tests/g2.test.mjs',
        acceptance_refs: [2],
      },
    ],
  };
  const bad = validatePlan({ plan: globAndDepErr, contractPath, repoDir: repo });
  assert.equal(bad.ok, false);
  const codes = new Set(bad.errors.map((e) => e.code));
  assert.ok(codes.has('SELF_DEPENDENCY'));
  assert.ok(codes.has('UNKNOWN_DEPENDENCY'));
  assert.ok(codes.has('PARALLEL_PATH_COLLISION'));
});

test('Track B1 framing docs and architecture-spike hygiene checks', () => {
  assert.equal(fs.existsSync(path.resolve('principles/experience-first.md')), true);
  assert.equal(fs.existsSync(path.resolve('skills/frame-task/references/socratic-premortem.md')), true);
  assert.equal(fs.existsSync(path.resolve('skills/design-architecture/references/premortem-and-assumptions.md')), true);

  const spike = fs.readFileSync(path.resolve('playbooks/architecture-spike.md'), 'utf8');
  assert.doesNotMatch(spike, /\(M2\.3\+\)/);
  assert.match(spike, /experience-first\.md/);
  assert.match(spike, /socratic-premortem\.md/);
  assert.match(spike, /premortem-and-assumptions\.md/);
});
}

// ============================================================================
// Section: m6-p1-design-cognition.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('Pillar 6: sp contract init generates 12-field schema-valid contract in <100ms and respects --dry-run', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-contract-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });

    initContract({ prompt: 'Warmup contract init probe', repoDir: tmpDir, dryRun: true });
    const dryRes = initContract({
      prompt: 'Fix CSV quote escaping bug in src/csv.mjs',
      repoDir: tmpDir,
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.saved, false);
    assert.equal(dryRes.dry_run, true);
    assert.ok(dryRes.duration_ms < 100, `Expected <100ms contract init, got ${dryRes.duration_ms}ms`);
    assert.equal(fs.existsSync(path.join(tmpDir, '.stackpowers', 'contract.json')), false);

    // Check all 12 required schema fields
    const required12 = [
      'id',
      'revision',
      'intent',
      'goal',
      'non_goals',
      'invariants',
      'acceptance',
      'verification',
      'scope',
      'endpoint',
      'authority',
      'budget',
    ];
    for (const key of required12) {
      assert.ok(key in dryRes.contract, `Missing required contract field: ${key}`);
    }
    assert.deepEqual(dryRes.contract.scope.allowed_paths, ['src/csv.mjs', 'tests/**', 'test/**', '**/*.test.*', '**/*.spec.*']);
    assert.equal(dryRes.contract.authority.allow_write, true);
    assert.equal(dryRes.contract.authority.allow_merge, false);

    // Read-only explain prompt enforces forbidden_writes & allow_write=false
    const roRes = initContract({
      prompt: 'Explain how src/csv.mjs parses escaped quotes',
      repoDir: tmpDir,
      dryRun: true,
    });
    assert.equal(roRes.contract.endpoint, 'explain');
    assert.equal(roRes.contract.scope.forbidden_writes, true);
    assert.equal(roRes.contract.authority.allow_write, false);

    // CLI write & --dry-run test
    const cliDry = runSp(['contract', 'init', '--prompt', 'Add batch parser', '--repo', tmpDir, '--dry-run', '--json']);
    assert.equal(cliDry.status, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, '.stackpowers', 'contract.json')), false);

    const cliSave = runSp(['contract', 'init', '--prompt', 'Add batch parser', '--repo', tmpDir, '--json']);
    assert.equal(cliSave.status, 0);
    const parsed = JSON.parse(cliSave.stdout);
    assert.equal(parsed.saved, true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.stackpowers', 'contract.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Pillar 6: sp context recall --git strictly separates [record], [inference], and [unrecorded]', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-git-recall-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test Dev'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });

    fs.writeFileSync(path.join(tmpRepo, 'calc.mjs'), 'export function computeTax(n) { return n * 0.1; }\n', 'utf8');
    execFileSync('git', ['add', 'calc.mjs'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat(tax): add computeTax helper'], { cwd: tmpRepo, stdio: 'ignore' });

    const hit = recallGitHistory({ repoDir: tmpRepo, symbol: 'computeTax' });
    assert.equal(hit.ok, true);
    assert.ok(hit.record.length >= 1);
    assert.match(hit.record[0], /computeTax/);
    assert.ok(hit.inference.length >= 1);
    assert.match(hit.inference[0], /calc\.mjs/);
    assert.ok(hit.unrecorded.length >= 1, 'Commit without body should flag deeper why as [unrecorded]');
    assert.match(hit.brief, /## \[record\]/);
    assert.match(hit.brief, /## \[inference\]/);
    assert.match(hit.brief, /## \[unrecorded\]/);

    // Non-existent symbol must explicitly record [unrecorded] instead of fabricating intent
    const miss = runSp(['context', 'recall', '--git', '--symbol', 'nonExistentSymbol999', '--repo', tmpRepo, '--json']);
    assert.equal(miss.status, 0);
    const missJson = JSON.parse(miss.stdout);
    assert.equal(missJson.record.length, 0);
    assert.ok(missJson.unrecorded.some((u) => /unrecorded in git history/i.test(u)));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Pillar 7: sp perf vet enforces 7 physical/statistical gates, INCONCLUSIVE variance, and hillclimb ledger', () => {
  const validReport = {
    limiter: 'CPU JSON parsing + regex backtracking',
    prod_config_parity: true,
    component_share: 0.8,
    error_count: 0,
    end_to_end_weight: 0.65,
    work_counter_a: 50000,
    work_counter_b: 50000,
    samples: [
      { arm: 'A', ms: 102 }, { arm: 'B', ms: 51 },
      { arm: 'A', ms: 100 }, { arm: 'B', ms: 50 },
      { arm: 'A', ms: 101 }, { arm: 'B', ms: 52 },
      { arm: 'A', ms: 99 },  { arm: 'B', ms: 49 },
      { arm: 'A', ms: 100 }, { arm: 'B', ms: 50 },
    ],
    hillclimb: {
      sensitivity_calibrated: true,
      min_rounds: 3,
      attempts: [
        { round: 1, hypothesis: 'hoist regex', decision: 'kept', delta_ms: -35 },
        { round: 2, hypothesis: 'custom charCodeAt loop', decision: 'kept', delta_ms: -15 },
        { round: 3, hypothesis: 'worker thread pool', decision: 'reverted', delta_ms: +18 },
      ],
    },
  };

  const passRes = vetPerfBenchmark({ report: validReport });
  assert.equal(passRes.verdict, 'PASS');
  assert.equal(passRes.exitCode, 0);
  assert.equal(passRes.stats.speedup_ratio, 2);

  // 1. Reject non-interleaved batched AAAAA-BBBBB execution
  const batchedRes = vetPerfBenchmark({
    report: {
      ...validReport,
      samples: [
        { arm: 'A', ms: 100 }, { arm: 'A', ms: 101 }, { arm: 'A', ms: 99 }, { arm: 'A', ms: 100 }, { arm: 'A', ms: 102 },
        { arm: 'B', ms: 50 },  { arm: 'B', ms: 51 },  { arm: 'B', ms: 49 }, { arm: 'B', ms: 50 },  { arm: 'B', ms: 52 },
      ],
    },
  });
  assert.equal(batchedRes.verdict, 'FAIL');
  assert.equal(batchedRes.exitCode, 1);
  assert.ok(batchedRes.violations.some((v) => v.gate === '5_interleaved_ab_rounds'));

  // 2. Reject work_counter === 0 (dead-code elimination / missing await)
  const zeroWorkRes = vetPerfBenchmark({
    report: { ...validReport, work_counter_a: 0, work_counter_b: 0 },
  });
  assert.equal(zeroWorkRes.verdict, 'FAIL');
  assert.equal(zeroWorkRes.exitCode, 1);
  assert.ok(zeroWorkRes.violations.some((v) => v.code === 'E05_ZERO_WORK_COUNTER'));

  // 3. Reject impossible speedup exceeding Amdahl ceiling (component_share=0.2 -> max 1.25x, claimed 2.0x)
  const amdahlRes = vetPerfBenchmark({
    report: { ...validReport, component_share: 0.2 },
  });
  assert.equal(amdahlRes.verdict, 'FAIL');
  assert.ok(amdahlRes.violations.some((v) => v.code === 'E18_AMDAHL_IMPOSSIBLE_SPEEDUP'));

  // 4. Reject hillclimb ledger missing reverted entries
  const badHillclimbRes = vetPerfBenchmark({
    report: {
      ...validReport,
      hillclimb: {
        sensitivity_calibrated: true,
        min_rounds: 3,
        attempts: [
          { round: 1, decision: 'kept' },
          { round: 2, decision: 'kept' },
          { round: 3, decision: 'kept' },
        ],
      },
    },
  });
  assert.equal(badHillclimbRes.verdict, 'FAIL');
  assert.ok(badHillclimbRes.violations.some((v) => v.code === 'E18_HILLCLIMB_LEDGER_INVALID'));

  // 5. Return INCONCLUSIVE (exit 2, E31) when delta falls inside variance/noise band
  const noisyReport = {
    ...validReport,
    samples: [
      { arm: 'A', ms: 90 },  { arm: 'B', ms: 89 },
      { arm: 'A', ms: 110 }, { arm: 'B', ms: 108 },
      { arm: 'A', ms: 95 },  { arm: 'B', ms: 96 },
      { arm: 'A', ms: 105 }, { arm: 'B', ms: 104 },
      { arm: 'A', ms: 100 }, { arm: 'B', ms: 99 },
    ],
  };
  const tmpFile = path.join(os.tmpdir(), `sp-perf-noisy-${process.pid}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(noisyReport), 'utf8');
    const cliNoisy = runSp(['perf', 'vet', '--report', tmpFile, '--json']);
    assert.equal(cliNoisy.status, 2);
    const parsedNoisy = JSON.parse(cliNoisy.stdout);
    assert.equal(parsedNoisy.verdict, 'INCONCLUSIVE');
    assert.equal(parsedNoisy.code, 'E31_WITHIN_VARIANCE');
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('Pillar 5: 8 crisp leaf principles and figure-it-out / bot-review-triage playbooks pass strict validation', () => {
  const leafPrinciples = [
    'redesign-from-first-principles.md',
    'boundary-discipline.md',
    'type-system-discipline.md',
    'separate-before-serializing.md',
    'idempotent-operations.md',
    'migrate-and-delete.md',
    'minimize-reader-load.md',
    'reversible-autonomy.md',
  ];
  for (const file of leafPrinciples) {
    const full = path.join(REPO_ROOT, 'principles', file);
    assert.equal(fs.existsSync(full), true, `Missing leaf principle: ${file}`);
    const lineCount = fs.readFileSync(full, 'utf8').trim().split(/\r?\n/).length;
    assert.ok(lineCount <= 35, `Expected leaf principle ${file} <= 35 lines, got ${lineCount}`);
  }
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'playbooks', 'figure-it-out.md')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'playbooks', 'bot-review-triage.md')), true);
});
}

// ============================================================================
// Section: m6-p1-p2-ops-eval-formal.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('Pillar 8a: Live GitHub PR probe enforces E10 BLOCKED when offline, separates flaky reruns, checks threads, and evaluates Smart Rebase', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-pr-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });

    fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: tmpRepo, stdio: 'ignore' });

    // 1. Missing gh binary returns E10 BLOCKED (exit 2)
    const missingGh = checkIntegration({
      repoDir: tmpRepo,
      pr: '42',
      ghBin: 'nonexistent-gh-binary-xyz',
      endpoint: 'accepted',
    });
    assert.equal(missingGh.status, 'BLOCKED');
    assert.equal(missingGh.exitCode, 2);
    assert.match(missingGh.error, /E10/);

    // 2. Branch change vs disjoint trunk change for Smart Rebase
    execFileSync('git', ['checkout', '-b', 'feat/smart'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 2;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat: update app'], { cwd: tmpRepo, stdio: 'ignore' });
    const prHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tmpRepo, encoding: 'utf8' }).trim();

    // Advance main on a disjoint file
    execFileSync('git', ['checkout', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'README.md'), '# Disjoint doc update\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'docs: update readme'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'feat/smart'], { cwd: tmpRepo, stdio: 'ignore' });

    // Strict mode still reports trunk_drift=true, while smartRebase=true waives disjoint drift and escalates at >=3 rebases
    const strictDrift = checkTrunkDrift(tmpRepo, prHead, 'main');
    assert.equal(strictDrift.trunk_drift, true);
    assert.equal(strictDrift.disjoint_trunk_changes, true);
    assert.equal(strictDrift.rebase_impact, 'disjoint-safe');

    const smartDrift = checkTrunkDrift(tmpRepo, prHead, 'main', { smartRebase: true, rebaseCount: 3 });
    assert.equal(smartDrift.trunk_drift, false);
    assert.equal(smartDrift.trunk_drift_waived, true);
    assert.equal(smartDrift.rebase_escalation, true);
    assert.match(smartDrift.warning, /SMART_REBASE_SKIPPED/);
    assert.match(smartDrift.warning, /FORCE_REBASE_ESCALATION/);

    // Overlapping trunk change MUST still fail even under smartRebase: true
    execFileSync('git', ['checkout', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 99;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'fix: touch app on main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'feat/smart'], { cwd: tmpRepo, stdio: 'ignore' });

    const overlapDrift = checkTrunkDrift(tmpRepo, prHead, 'main', { smartRebase: true });
    assert.equal(overlapDrift.trunk_drift, true);
    assert.equal(overlapDrift.rebase_impact, 'overlapping-conflict-risk');
    assert.deepEqual(overlapDrift.overlapping_files, ['src/app.mjs']);

    // 3. Test probeGithubPr with a cross-platform mock gh executable
    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-mock-gh-'));
    try {
      const payloadPath = path.join(mockDir, 'pr.json');
      fs.writeFileSync(
        payloadPath,
        JSON.stringify({
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'OPEN',
          headRefOid: prHead,
          baseRefName: 'main',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'APPROVED',
          statusCheckRollup: [
            { name: 'e2e', conclusion: 'FAILURE', completedAt: '2026-01-01T00:01:00Z' },
            { name: 'e2e', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:05:00Z' },
          ],
          reviewThreads: [{ isResolved: true }, { isResolved: false }],
        }),
        'utf8',
      );
      const mockJs = path.join(mockDir, 'gh-mock.js');
      fs.writeFileSync(
        mockJs,
        `import fs from 'node:fs'; process.stdout.write(fs.readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));\n`,
        'utf8',
      );
      const mockBin = process.platform === 'win32' ? path.join(mockDir, 'gh.cmd') : path.join(mockDir, 'gh');
      if (process.platform === 'win32') {
        fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockJs}" %*\r\n`, 'utf8');
      } else {
        fs.writeFileSync(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockJs}" "$@"\n`, { mode: 0o755 });
      }

      const probed = probeGithubPr('42', { repoDir: tmpRepo, ghBin: mockBin });
      assert.equal(probed.ok, true);
      assert.deepEqual(probed.pr.flaky_reruns, ['e2e']);
      assert.equal(probed.pr.unresolved_threads, 1);

      // End-to-end checkIntegration with mocked live --pr rejects unresolved review thread (exit 1)
      const intWithThread = checkIntegration({
        repoDir: tmpRepo,
        pr: '42',
        ghBin: mockBin,
        prHead,
        smartRebase: true,
        endpoint: 'accepted',
      });
      assert.equal(intWithThread.exitCode, 1);
      assert.ok(intWithThread.blockers.some((b) => /Unresolved GitHub PR review thread/i.test(b)));
      assert.ok(intWithThread.warnings.some((w) => /CI_FLAKE_RERUN_DETECTED/i.test(w)));

      // 4. Real gh CLI shape (no reviewThreads on `pr view`): queries `gh api graphql`, or falls back to "unavailable" (never 0!) + blocks CHANGES_REQUESTED
      const gqlPayloadPath = path.join(mockDir, 'gql.json');
      fs.writeFileSync(
        payloadPath,
        JSON.stringify({
          number: 43,
          url: 'https://github.com/example/repo/pull/43',
          state: 'OPEN',
          headRefOid: prHead,
          baseRefName: 'main',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'CHANGES_REQUESTED',
          statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS', completedAt: '2026-01-01T00:05:00Z' }],
        }),
        'utf8',
      );
      fs.writeFileSync(
        gqlPayloadPath,
        JSON.stringify({
          data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false }, { isResolved: false }] } } } },
        }),
        'utf8',
      );
      fs.writeFileSync(
        mockJs,
        [
          "import fs from 'node:fs';",
          "if (process.argv[2] === 'api' && process.argv[3] === 'graphql') {",
          "  if (process.env.SP_TEST_FAIL_GQL === '1') { process.stderr.write('graphql disabled'); process.exit(1); }",
          `  process.stdout.write(fs.readFileSync(${JSON.stringify(gqlPayloadPath)}, 'utf8'));`,
          '} else {',
          `  process.stdout.write(fs.readFileSync(${JSON.stringify(payloadPath)}, 'utf8'));`,
          '}',
        ].join('\n'),
        'utf8',
      );

      const gqlProbed = probeGithubPr('43', { repoDir: tmpRepo, ghBin: mockBin });
      assert.equal(gqlProbed.ok, true);
      assert.equal(gqlProbed.pr.unresolved_threads, 2);

      const prevFailGql = process.env.SP_TEST_FAIL_GQL;
      process.env.SP_TEST_FAIL_GQL = '1';
      try {
        const unavailProbed = probeGithubPr('43', { repoDir: tmpRepo, ghBin: mockBin });
        assert.equal(unavailProbed.ok, true);
        assert.equal(unavailProbed.pr.unresolved_threads, 'unavailable');

        const changesReqInt = checkIntegration({
          repoDir: tmpRepo,
          pr: '43',
          ghBin: mockBin,
          prHead,
          smartRebase: true,
          endpoint: 'accepted',
        });
        assert.equal(changesReqInt.exitCode, 1);
        assert.ok(changesReqInt.blockers.some((b) => /CHANGES_REQUESTED/i.test(b)));
        assert.ok(changesReqInt.warnings.some((w) => /REVIEW_THREADS_UNAVAILABLE/i.test(w)));
      } finally {
        if (prevFailGql === undefined) delete process.env.SP_TEST_FAIL_GQL;
        else process.env.SP_TEST_FAIL_GQL = prevFailGql;
      }
    } finally {
      fs.rmSync(mockDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Pillar 8b: sp ketchup generates a <100-word brief with contract intent and One-Way Doors', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-ketchup-'));
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'index.mjs'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: tmpRepo, stdio: 'ignore' });

    const spDir = path.join(tmpRepo, '.stackpowers');
    fs.mkdirSync(spDir, { recursive: true });
    fs.writeFileSync(
      path.join(spDir, 'contract.json'),
      JSON.stringify({
        id: 'c-ketchup',
        revision: 1,
        intent: 'Ship schema migration safely',
        goal: 'Ship schema migration safely',
        non_goals: [],
        invariants: [],
        acceptance: ['passes'],
        verification: 'cli',
        scope: 'src/**',
        endpoint: 'merge-ready',
        authority: { allow_write: true, allow_merge: false },
        budget: { max_retries: 2 },
      }),
      'utf8',
    );

    const ketchup = generateKetchupBrief({ repoDir: tmpRepo });
    assert.equal(ketchup.ok, true);
    assert.ok(ketchup.word_count < 100, `Expected <100 words, got ${ketchup.word_count}`);
    assert.match(ketchup.brief, /Ship schema migration safely/);
    assert.equal(ketchup.verdict, 'UNVERIFIED');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('Pillar 9: live-host-runner is blinded against observer effects, extracts raw stream file reads, and sp eval ablate-prose audits 3 arms', () => {
  const runnerSrc = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'live-host-runner.mjs'), 'utf8');
  assert.doesNotMatch(runnerSrc, /eval@stackpowers\.test/);
  assert.doesNotMatch(runnerSrc, /'Stackpowers Live Eval'/);
  assert.doesNotMatch(runnerSrc, /'sp-live-(?:codex|agy|claude)-'/);

  const tmpNeutral = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-work-'));
  try {
    const blindCheck = auditWorkspaceBlinding(tmpNeutral);
    assert.equal(blindCheck.blinded, true);
  } finally {
    fs.rmSync(tmpNeutral, { recursive: true, force: true });
  }

  const streamLines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '.agents/skills/using-stackpowers/SKILL.md' } }] } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat src/csv-cell.mjs' } }),
  ];
  const opened = extractOpenedFiles(streamLines);
  assert.ok(opened.includes('.agents/skills/using-stackpowers/SKILL.md'));
  assert.ok(opened.includes('src/csv-cell.mjs'));

  assert.deepEqual(buildCounterbalancedArmOrder(0, ['A', 'B']), ['A', 'B']);
  assert.deepEqual(buildCounterbalancedArmOrder(1, ['A', 'B']), ['B', 'A']);

  const ablate = runSp(['eval', 'ablate-prose', '--json']);
  assert.equal(ablate.status, 0);
  const ablateJson = JSON.parse(ablate.stdout);
  assert.equal(ablateJson.ok, true);
  assert.ok(ablateJson.arms.arm_a_full.bytes > ablateJson.arms.arm_b_router_plus_t0.bytes);
  assert.ok(ablateJson.arms.arm_b_router_plus_t0.bytes > ablateJson.arms.arm_c_minimal_rule.bytes);
});
}

// ============================================================================
// Section: m-v040-git-hooks.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function initRepoWithRemote(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-githook-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'work');
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '--bare', remote], { stdio: 'pipe' });
  cloneCachedGitRepo(repo, {
    commitSeed: true,
    commitMessage: 'init',
    userName: 'Test',
    userEmail: 'test@example.com',
    files: {
      'src/a.mjs': 'export const a = 1;\n',
      'verify/ok.mjs': "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n",
    },
  });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo, stdio: 'pipe' });
  return { base, remote, repo };
}

test('sp init --git-hooks blocks unverified push, allows verified push, and allows no-contract push', (t) => {
  const { repo } = initRepoWithRemote(t);
  execFileSync('git', ['config', '--local', 'core.hooksPath', path.join(repo, '.git', 'hooks')], { cwd: repo, stdio: 'pipe' });
  const install = spawnSync(process.execPath, [SP_BIN, 'init', '--git-hooks', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const instJson = JSON.parse(install.stdout);
  assert.equal(instJson.git_hooks.installed, true);

  // No contract -> push succeeds cleanly
  const pushNoContract = spawnSync('git', ['push', 'origin', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.equal(pushNoContract.status, 0, pushNoContract.stdout + pushNoContract.stderr);

  // Active contract without receipt -> push blocked
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  const contract = {
    id: 'gh-test',
    revision: 1,
    intent: 'test pre-push hook',
    goal: 'test pre-push hook',
    non_goals: ['unrelated changes'],
    invariants: ['keep zero runtime deps'],
    acceptance: ['verify/ok.mjs exits 0'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    budget: { max_retries: 1 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['**'] },
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 2;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'change'], { cwd: repo, stdio: 'pipe' });

  const pushBlocked = spawnSync('git', ['push', 'origin', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.notEqual(pushBlocked.status, 0, 'unverified push must be blocked');
  assert.match(pushBlocked.stderr + pushBlocked.stdout, /pre-push blocked/i);

  // After valid verification -> push succeeds
  const ver = spawnSync(process.execPath, [SP_BIN, 'verify', 'run', '--repo', repo, '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--driver', 'verify/ok.mjs', '--out', path.join(repo, '.stackpowers', 'receipt.json'), '--json'], { encoding: 'utf8' });
  assert.equal(ver.status, 0, ver.stdout + ver.stderr);
  const pushOk = spawnSync('git', ['push', 'origin', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.equal(pushOk.status, 0, pushOk.stdout + pushOk.stderr);
});

test('sp init --git-hooks preserves existing custom hook without --force and respects core.hooksPath', (t) => {
  const { base, repo } = initRepoWithRemote(t);
  const customHooksDir = path.join(base, 'custom-hooks');
  fs.mkdirSync(customHooksDir, { recursive: true });
  const customHook = path.join(customHooksDir, 'pre-push');
  fs.writeFileSync(customHook, '#!/bin/sh\necho custom-hook\n', 'utf8');
  execFileSync('git', ['config', 'core.hooksPath', customHooksDir], { cwd: repo, stdio: 'pipe' });

  const preserved = spawnSync(process.execPath, [SP_BIN, 'init', '--git-hooks', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(preserved.status, 1);
  assert.equal(JSON.parse(preserved.stdout).git_hooks.preserved, true);
  assert.match(fs.readFileSync(customHook, 'utf8'), /custom-hook/);

  const forced = spawnSync(process.execPath, [SP_BIN, 'init', '--git-hooks', '--force', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(JSON.parse(forced.stdout).git_hooks.hook_path, customHook);
  assert.match(fs.readFileSync(customHook, 'utf8'), /stackpowers-pre-push-hook/);
});

test('renderPrePushHook safely escapes single quotes, removes STACKPOWERS_CLI hijack, and avoids shell:true', () => {
  const rendered = renderPrePushHook({ cliPath: "/tmp/x'; id; #/bin/sp.mjs" });
  assert.doesNotMatch(rendered, /const embeddedCli = "[^"]*';/);
  assert.doesNotMatch(rendered, /STACKPOWERS_CLI/);
  assert.doesNotMatch(rendered, /shell:\s*process\.platform/);
  assert.match(rendered, /'\\''/);
  assert.match(rendered, /shell:\s*false/);
});
}
