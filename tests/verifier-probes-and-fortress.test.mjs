// Consolidated domain test suite: verifier-probes-and-fortress.test.mjs
// Merged from: m6-p0-core.test.mjs, m6-v0311-verify-tools-fixes.test.mjs, m-v113-polyglot-probe-and-polish.test.mjs, m-v113-state-fortress-and-polyglot-probe.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import {
  buildContractFixture,
  makeTempDir,
  makeTempGitRepo,
  writeJson,
} from './e2e/_helpers.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { contractIntentDigest } from '../tools/lib/contract/identity.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { inferAllowedPaths } from '../tools/lib/contract/repo-inspect.mjs';
import { detectSurfaceWeakening } from '../tools/lib/diff-core.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { mutateProductContent } from '../tools/lib/fault-probe/mutator.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { buildProbeEnv } from '../tools/lib/fault-probe/runtime.mjs';
import { runGardenAudit } from '../tools/lib/garden.mjs';
import { installGitHooks } from '../tools/lib/git-hooks.mjs';
import { postMergeAudit } from '../tools/lib/integration/audit.mjs';
import { probeGithubPr } from '../tools/lib/integration/gh-probe.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { vetPerfBenchmark } from '../tools/lib/perf-vet.mjs';
import { runProseAblation } from '../tools/lib/prose-ablation.mjs';
import { runVerifier, runVerifierAsync } from '../tools/lib/verifier/execution.mjs';
import { computeExecutionWitness, verifyExecutionWitness } from '../tools/lib/witness.mjs';

// ============================================================================
// Section: m6-p0-core.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function makeTempGitRepo(t, setupFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-p0-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  cloneCachedGitRepo(dir, {
    userName: 'Dev User',
    userEmail: 'dev@example.com',
    commitSeed: false,
  });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  setupFn(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function hasPython() {
  for (const bin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', shell: false });
    if (!r.error && r.status === 0) return true;
  }
  return false;
}

test('M1: polyglot sp verify run executes Python driver + negative control + 5-phase doctor/cleanup survival check', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'tax.py'), 'def calc_tax(amount):\n    return round(amount * 0.1, 2)\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify', 'bad_tax.py'), 'def calc_tax(amount):\n    return 0\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify', 'driver.py'),
      [
        'import importlib.util, json, os, pathlib, sys',
        'neg = os.environ.get("SP_NEGATIVE_CONTROL_PATH")',
        'target = pathlib.Path(neg) if neg else pathlib.Path(__file__).resolve().parent.parent / "src" / "tax.py"',
        'spec = importlib.util.spec_from_file_location("tax_mod", str(target))',
        'mod = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(mod)',
        'if mod.calc_tax(100) != 10.0:',
        '    print(json.dumps({"verdict": "FAIL"}))',
        '    sys.exit(1)',
        'print(json.dumps({"verdict": "PASS"}))',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'verify', 'doctor-fail.mjs'), 'console.error("DB port 5432 down"); process.exit(1);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify', 'doctor-ok.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify', 'cleanup-safe.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify', 'cleanup-destructive.mjs'),
      'import fs from "node:fs"; if (process.env.SP_VERIFY_LOG_PATH) fs.rmSync(process.env.SP_VERIFY_LOG_PATH, { force: true });\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'verify', 'node-ok.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n', 'utf8');
  });

  // 1. Failing doctor returns exit 2 BLOCKED (E10), never false product FAIL
  const docBlocked = runSp([
    'verify',
    'run',
    '--driver',
    'verify/node-ok.mjs',
    '--doctor',
    'verify/doctor-fail.mjs',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(docBlocked.status, 2, docBlocked.stdout);
  assert.equal(docBlocked.json?.verdict, 'BLOCKED');
  assert.equal(docBlocked.json?.code, 'E10_DOCTOR_BLOCKED');

  // 2. Destructive cleanup deleting verify.log fails Post-Cleanup Artifact Survival Check (E31)
  const badCleanup = runSp([
    'verify',
    'run',
    '--driver',
    'verify/node-ok.mjs',
    '--doctor',
    'verify/doctor-ok.mjs',
    '--cleanup',
    'verify/cleanup-destructive.mjs',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(badCleanup.status, 1, badCleanup.stdout);
  assert.equal(badCleanup.json?.verdict, 'FAIL');
  assert.equal(badCleanup.json?.artifacts_survived_cleanup, false);
  assert.equal(badCleanup.json?.code, 'E31_ARTIFACT_DELETED_BY_CLEANUP');

  // 3. Polyglot Python driver + negative control + safe cleanup
  if (hasPython()) {
    const pyOut = path.join(repo, '.stackpowers', 'runs', 'py', 'receipt.json');
    const pyRes = runSp([
      'verify',
      'run',
      '--driver',
      'verify/driver.py',
      '--negative-control',
      'verify/bad_tax.py',
      '--doctor',
      'verify/doctor-ok.mjs',
      '--cleanup',
      'verify/cleanup-safe.mjs',
      '--repo',
      repo,
      '--out',
      pyOut,
      '--json',
    ]);
    assert.equal(pyRes.status, 0, pyRes.stdout + pyRes.stderr);
    assert.equal(pyRes.json?.verdict, 'PASS');
    assert.equal(pyRes.json?.runtime, 'python');
    assert.equal(pyRes.json?.negative_control_caught, true);
    assert.equal(pyRes.json?.artifacts_survived_cleanup, true);
    assert.equal(fs.existsSync(pyOut), true);

    // Polyglot Python fault-probe hunk-revert also passes!
    fs.writeFileSync(path.join(repo, 'src', 'tax.py'), 'def calc_tax(amount):\n    return round(amount * 0.10, 2)\n', 'utf8');
    execFileSync('git', ['add', 'src/tax.py'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'refactor: explicit 0.10 rate'], { cwd: repo, stdio: 'ignore' });
    const pyProbe = runSp([
      'verify',
      'fault-probe',
      '--driver',
      'verify/driver.py',
      '--mode',
      'hunk-revert',
      '--repo',
      repo,
      '--json',
    ]);
    assert.equal(pyProbe.status, 0, pyProbe.stdout + pyProbe.stderr);
    assert.equal(pyProbe.json?.verdict, 'PASS');
    assert.equal(pyProbe.json?.fault_caught, true);
  }
});

test('M1: sp verify check-drift separates clean_reusable, reverify_required, and verifier_drift (E04)', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'README.md'), '# Docs\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'export.mjs'), 'export const run = () => "ok";\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify', 'check.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'feature-map.json'),
      JSON.stringify(
        {
          version: '1.0.0',
          project: 'drift-demo',
          features: [
            {
              id: 'csv-export',
              surface: 'cli',
              command_or_path: 'src/export.mjs',
              watched_paths: ['src/**'],
              verifier_recipe: 'node verify/check.mjs',
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
  });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  // 1. Unwatched README edit -> clean_reusable (PASS, exit 0)
  fs.writeFileSync(path.join(repo, 'README.md'), '# Updated docs\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'docs: update readme'], { cwd: repo, stdio: 'ignore' });

  const cleanRes = runSp([
    'verify',
    'check-drift',
    '--feature-map',
    '.stackpowers/feature-map.json',
    '--since',
    baseSha,
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(cleanRes.status, 0, cleanRes.stdout);
  assert.equal(cleanRes.json?.status, 'clean_reusable');
  assert.equal(cleanRes.json?.receipt_reusable, true);

  // 2. Watched product file edit -> reverify_required (exit 1)
  fs.writeFileSync(path.join(repo, 'src', 'export.mjs'), 'export const run = () => "v2";\n', 'utf8');
  execFileSync('git', ['add', 'src/export.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: update export'], { cwd: repo, stdio: 'ignore' });

  const prodRes = runSp([
    'verify',
    'check-drift',
    '--feature-map',
    '.stackpowers/feature-map.json',
    '--since',
    baseSha,
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(prodRes.status, 1);
  assert.equal(prodRes.json?.status, 'reverify_required');

  // 3. Verifier harness edited -> verifier_drift (E04)
  fs.writeFileSync(path.join(repo, 'verify', 'check.mjs'), 'console.log("changed"); process.exit(0);\n', 'utf8');
  execFileSync('git', ['add', 'verify/check.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'test: mutate harness'], { cwd: repo, stdio: 'ignore' });

  const driftRes = runSp([
    'verify',
    'check-drift',
    '--feature-map',
    '.stackpowers/feature-map.json',
    '--since',
    baseSha,
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(driftRes.status, 1);
  assert.equal(driftRes.json?.status, 'verifier_drift');
  assert.equal(driftRes.json?.drifted_harnesses?.length, 1);
});

test('M1: cli-for-agents --dry-run performs zero disk writes and --help emits layered examples + exit codes', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'verify.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'contract.json'),
      JSON.stringify(
        {
          id: 'dry-run-test',
          revision: 1,
          intent: 'Test dry-run immutability.',
          goal: 'Ensure zero writes under --dry-run.',
          non_goals: [],
          invariants: [],
          acceptance: ['No disk writes'],
          verification: { strategy: 'cli', driver: 'verify.mjs', independent_required: false },
          scope: { rule: 'all', allowed_paths: ['*'], forbidden_writes: false },
          endpoint: 'implement-and-verify',
          authority: { allow_write: true, owner: 'w1' },
          budget: { max_retries: 2 },
        },
        null,
        2,
      ),
      'utf8',
    );
  });

  // 1. checkpoint save --dry-run does not create checkpoint.json
  const cpTarget = path.join(repo, '.stackpowers', 'checkpoint.json');
  const cpRes = runSp([
    'checkpoint',
    'save',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--repo',
    repo,
    '--dry-run',
    '--json',
  ]);
  assert.equal(cpRes.status, 0, cpRes.stdout);
  assert.equal(cpRes.json?.dry_run, true);
  assert.equal(cpRes.json?.saved, false);
  assert.equal(fs.existsSync(cpTarget), false);

  // 2. verify run --dry-run does not write receipt
  const rcptOut = path.join(repo, '.stackpowers', 'dry-receipt.json');
  const vrRes = runSp([
    'verify',
    'run',
    '--driver',
    'verify.mjs',
    '--repo',
    repo,
    '--out',
    rcptOut,
    '--dry-run',
    '--json',
  ]);
  assert.equal(vrRes.status, 0, vrRes.stdout);
  assert.equal(vrRes.json?.dry_run, true);
  assert.equal(fs.existsSync(rcptOut), false);

  // 4. Layered --help and actionable error hint
  const helpRes = runSp(['gate', '--help', '--json']);
  assert.equal(helpRes.status, 0);
  assert.ok(Array.isArray(helpRes.json?.examples) && helpRes.json.examples.length >= 2);
  assert.equal(helpRes.json?.exit_codes?.['0'], 'PASS');

  const missingPrompt = runSp(['route-preflight', '--json']);
  assert.equal(missingPrompt.status, 2);
  assert.match(String(missingPrompt.json?.hint || ''), /route-preflight --prompt/);
});

test('M1: fault-probe scopes mutations to changed diff hunks, handles ++/Go/Rust syntax, and preserves shared test helpers in base-red', (t) => {
  // 1. Go and Rust mutations never inject JS void 0 or return null
  const goVars = mutateProductContent(
    'package auth\nfunc Guard(w http.ResponseWriter) *User {\n  w.WriteHeader(http.StatusForbidden)\n  return user\n}\n',
    'auth/guard.go',
    [{ newStart: 2, newEnd: 4, modifiedNewLines: [3, 4] }],
  );
  assert.ok(goVars.some((v) => v.tag === 'deny-neutralize' && v.mutatedContent.includes('http.StatusOK')));
  assert.ok(goVars.every((v) => !v.mutatedContent.includes('void 0') && !v.mutatedContent.includes('return null')));

  const rustVars = mutateProductContent(
    'pub fn check_role(admin: bool) -> Result<(), String> {\n  if !admin { return Err("denied".into()); }\n  Ok(())\n}\n',
    'src/auth.rs',
    [{ newStart: 2, newEnd: 2, modifiedNewLines: [2] }],
  );
  assert.ok(rustVars.some((v) => v.tag === 'deny-neutralize' && !v.mutatedContent.includes('void 0')));

  // 2. Hunk-scoped mutation: 6 unrelated functions at top of file (all tested), new feature hunk at bottom with count++
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test-utils'), { recursive: true });
    const topFns = [
      'export const f1 = (x) => x + 1;',
      'export const f2 = (x) => x + 2;',
      'export const f3 = (x) => x + 3;',
      'export const f4 = (x) => x + 4;',
      'export const f5 = (x) => x + 5;',
      'export const f6 = (x) => x * 2;',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'src', 'math.mjs'), `${topFns}\n`, 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'buggy.mjs'), 'export function parseCount(s) { return Number(s); }\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'tests', 'math.test.mjs'),
      [
        'import assert from "node:assert/strict";',
        'import { f1, f2, f3, f4, f5, f6 } from "../src/math.mjs";',
        'assert.equal(f1(1), 2); assert.equal(f2(1), 3); assert.equal(f3(1), 4);',
        'assert.equal(f4(1), 5); assert.equal(f5(1), 6); assert.equal(f6(3), 6);',
      ].join('\n') + '\n',
      'utf8',
    );
  });

  // Add bottom hunk with ++ increment, but write a tautological test that never checks bumpScore's return value
  const mathPath = path.join(repo, 'src', 'math.mjs');
  fs.appendFileSync(mathPath, '\nexport function bumpScore(n) {\n  let c = n;\n  c++;\n  return c * 10;\n}\n', 'utf8');
  fs.appendFileSync(
    path.join(repo, 'tests', 'math.test.mjs'),
    'import { bumpScore } from "../src/math.mjs";\nbumpScore(2);\n',
    'utf8',
  );
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: add bumpScore with tautological call'], { cwd: repo, stdio: 'ignore' });

  const tautProbe = runSp([
    'verify',
    'fault-probe',
    '--driver',
    'tests/math.test.mjs',
    '--mode',
    'hunk-revert',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(tautProbe.status, 1, tautProbe.stdout);
  assert.equal(tautProbe.json?.code, 'E05_TAUTOLOGICAL_VERIFIER');

  // Now assert bumpScore(2) === 30 -> hunk-revert mutates `c++` -> `c--` cleanly (no SyntaxError) and PASSES!
  fs.appendFileSync(path.join(repo, 'tests', 'math.test.mjs'), 'assert.equal(bumpScore(2), 30);\n', 'utf8');
  execFileSync('git', ['add', 'tests/math.test.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '--amend', '--no-edit'], { cwd: repo, stdio: 'ignore' });

  const realProbe = runSp([
    'verify',
    'fault-probe',
    '--driver',
    'tests/math.test.mjs',
    '--mode',
    'hunk-revert',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(realProbe.status, 0, realProbe.stdout);
  assert.equal(realProbe.json?.verdict, 'PASS');

  // 3. base-red bug fix touching both src/buggy.mjs AND shared test-utils/helper.mjs imported by the new test
  fs.writeFileSync(path.join(repo, 'src', 'buggy.mjs'), 'export function parseCount(s) { return Number(String(s).trim()); }\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test-utils', 'helper.mjs'), 'export const rawInput = () => " 42 ";\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'tests', 'buggy.test.mjs'),
    [
      'import assert from "node:assert/strict";',
      'import { parseCount } from "../src/buggy.mjs";',
      'import { rawInput } from "../test-utils/helper.mjs";',
      'assert.strictEqual(parseCount(rawInput()), 42);',
    ].join('\n') + '\n',
    'utf8',
  );
  // Return NaN on unfixed base when input has spaces? Wait: Number(" 42 ") is 42 in JS, use "42px" bug!
  fs.writeFileSync(path.join(repo, 'src', 'buggy.mjs'), 'export function parseCount(s) { return Number.parseInt(s, 10); }\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'test-utils', 'helper.mjs'), 'export const rawInput = () => "42 items";\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fix: parse leading integer with shared test helper'], { cwd: repo, stdio: 'ignore' });

  const baseRedWithHelper = runSp([
    'verify',
    'fault-probe',
    '--driver',
    'tests/buggy.test.mjs',
    '--mode',
    'base-red',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(baseRedWithHelper.status, 0, baseRedWithHelper.stdout);
  assert.equal(baseRedWithHelper.json?.verdict, 'PASS');
  assert.equal(baseRedWithHelper.json?.red_on_base, true);
  assert.equal(baseRedWithHelper.json?.crash_rejected, false);
});
}

// ============================================================================
// Section: m6-v0311-verify-tools-fixes.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

test('v0.3.11-1: fault-probe excludes heavy dirs, symlinks node_modules safely, guards string/comment mutations, classifies compile crashes, and scrubs secrets', (t) => {
  // 1. copyWorkspaceTree excludes heavy dirs (target, .venv, venv, build, .next, .nuxt, .turbo, coverage)
  //    and symlinks/junctions node_modules so dependencies resolve without copying or deleting source node_modules
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'demo-dep'), { recursive: true });
    for (const heavy of ['target', '.venv', 'venv', 'build', '.next', '.nuxt', '.turbo', 'coverage']) {
      fs.mkdirSync(path.join(dir, heavy), { recursive: true });
      fs.writeFileSync(path.join(dir, heavy, 'heavy.bin'), 'should-not-copy\n', 'utf8');
    }
    fs.writeFileSync(
      path.join(dir, '.gitignore'),
      'node_modules/\ntarget/\n.venv/\nvenv/\nbuild/\n.next/\n.nuxt/\n.turbo/\ncoverage/\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'demo-dep', 'package.json'),
      JSON.stringify({ name: 'demo-dep', type: 'module', main: 'index.mjs' }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'node_modules', 'demo-dep', 'index.mjs'),
      'export const scale = (n) => n * 3;\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'calc.mjs'),
      "import { scale } from 'demo-dep';\nexport const compute = (x) => scale(x);\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'tests', 'calc.test.mjs'),
      [
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { compute } from '../src/calc.mjs';",
        'assert.equal(compute(4), 14);',
        "// Ensure heavy build dirs were excluded in copied temp workspace (when running inside sp-fault-probe)",
        "if (path.basename(process.cwd()).startsWith('sp-fault-probe-')) {",
        "  for (const d of ['target', '.venv', 'venv', 'build', '.next', '.nuxt', '.turbo', 'coverage']) {",
        "    assert.equal(fs.existsSync(path.join(process.cwd(), d)), false, `Heavy dir copied: ${d}`);",
        '  }',
        "  assert.equal(process.env.SP_TEST_SECRET, undefined, 'Secret env leaked into probe');",
        "  assert.equal(process.env.SP_TEST_API_KEY, undefined, 'API key leaked into probe');",
        "  assert.equal(process.env.SP_TEST_TOKEN, undefined, 'Token leaked into probe');",
        "  assert.equal(process.env.SP_TEST_PASSWORD, undefined, 'Password leaked into probe');",
        '}',
      ].join('\n') + '\n',
      'utf8',
    );
  }, { t });

  fs.writeFileSync(
    path.join(repo, 'src', 'calc.mjs'),
    "import { scale } from 'demo-dep';\nexport const compute = (x) => scale(x) + 2;\n",
    'utf8',
  );
  git(repo, ['add', 'src/calc.mjs']);
  git(repo, ['commit', '-m', 'feat(calc): add offset of 2']);

  const savedEnv = {
    SP_TEST_SECRET: process.env.SP_TEST_SECRET,
    SP_TEST_API_KEY: process.env.SP_TEST_API_KEY,
    SP_TEST_TOKEN: process.env.SP_TEST_TOKEN,
    SP_TEST_PASSWORD: process.env.SP_TEST_PASSWORD,
  };
  process.env.SP_TEST_SECRET = 'top-secret';
  process.env.SP_TEST_API_KEY = 'sk-test-123';
  process.env.SP_TEST_TOKEN = 'ghp-token-456';
  process.env.SP_TEST_PASSWORD = 'pw-789';
  try {
    const probe = runFaultProbe({
      repoDir: repo,
      driverPath: 'tests/calc.test.mjs',
      mode: 'hunk-revert',
      base: 'HEAD~1',
    });
    assert.equal(probe.verdict, 'PASS', JSON.stringify(probe));
    assert.equal(probe.fault_caught, true);
    // Original node_modules must remain intact after temp workspace cleanup
    assert.equal(fs.existsSync(path.join(repo, 'node_modules', 'demo-dep', 'index.mjs')), true);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // 2. mutateProductContent avoids mutating string literals, glob patterns, block/line comments, exponentiation, Go pointers, Rust lifetimes
  const guardedSrc = [
    'const glob = "src/**";',
    "const expr = 'a + b === c';",
    '/* multi-line block comment: x * y + 1',
    '   return true; === !== */',
    'const label = "x * y"; // a + b === c',
    'export const pow = (a, b) => a ** b;',
    'export const mul = (a, b) => a * b;',
  ].join('\n');
  const variants = mutateProductContent(guardedSrc, 'src/guard.mjs');
  assert.equal(variants.length, 1, JSON.stringify(variants));
  assert.equal(variants[0].line, 7);
  assert.ok(variants[0].mutatedContent.includes('const glob = "src/**";'));
  assert.ok(variants[0].mutatedContent.includes('export const pow = (a, b) => a ** b;'));
  assert.ok(variants[0].mutatedContent.includes('export const mul = (a, b) => a / b;'));

  const rustLifetimeSrc = "pub fn bump<'a>(label: &'a str, n: i32) -> i32 {\n  return n + 1;\n}\n";
  const rustVars = mutateProductContent(rustLifetimeSrc, 'src/lib.rs', [{ modifiedNewLines: [1, 2] }]);
  assert.ok(rustVars.some((v) => v.line === 2 && v.mutatedContent.includes('return n - 1;')));

  // 3. Go/Rust/TypeScript compile errors classify as E05_INVALID_RED_CRASH instead of false fault_caught=true PASS
  const compileCrashMessages = [
    'cannot use x (variable of type string) as int value in return statement',
    'error[E0308]: mismatched types',
    'expected `i32`, found `&str`',
    "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    'syntax error: unexpected newline, expecting comma or )',
    'undeclared name: missingHelper',
  ];
  for (const crashMsg of compileCrashMessages) {
    const crashRepo = makeTempDir('sp-v0311-crash-', { t });
    const driver = path.join(crashRepo, 'driver.mjs');
    const neg = path.join(crashRepo, 'neg.mjs');
    fs.writeFileSync(
      driver,
      `if (process.env.SP_NEGATIVE_CONTROL_PATH) { console.error(${JSON.stringify(crashMsg)}); process.exit(1); }\nprocess.exit(0);\n`,
      'utf8',
    );
    fs.writeFileSync(neg, 'export const broken = true;\n', 'utf8');
    const res = runFaultProbe({
      repoDir: crashRepo,
      driverPath: driver,
      mode: 'negative-control',
      negativeControlPath: neg,
    });
    assert.equal(res.verdict, 'FAIL', `Expected crash rejection for: ${crashMsg}`);
    assert.equal(res.code, 'E05_INVALID_RED_CRASH', `Expected E05_INVALID_RED_CRASH for: ${crashMsg}`);
    assert.equal(res.fault_caught, false);
  }

  // 4. buildProbeEnv enforces a strict safe-env allowlist and strips secrets + arbitrary vars
  const scrubbed = buildProbeEnv(
    { SP_EXTRA: 'kept' },
    {
      PATH: '/usr/bin',
      NODE_ENV: 'test',
      TZ: 'UTC',
      LC_ALL: 'C.UTF-8',
      SAFE_SETTING: '1',
      NODE_OPTIONS: '--require=./evil.cjs',
      OPENAI_API_KEY: 'sk-1',
      CUSTOM_SECRET: 'sec-2',
      SERVICE_TOKEN: 'tok-3',
      DB_PASSWORD: 'pw-4',
      AWS_ACCESS_KEY_ID: 'akia-5',
      DATABASE_URL: 'postgres://x',
      POSTGRES_URL: 'postgres://u:p@host/db',
      PGPASSWORD: 'pg-pw',
      REDIS_URL: 'redis://:pw@host:6379',
      SECRET: 'bare-secret',
      TOKEN: 'bare-token',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      KUBECONFIG: '/tmp/kubeconfig',
    },
  );
  assert.equal(scrubbed.PATH, '/usr/bin');
  assert.equal(scrubbed.NODE_ENV, 'test');
  assert.equal(scrubbed.TZ, 'UTC');
  assert.equal(scrubbed.LC_ALL, 'C.UTF-8');
  assert.equal(scrubbed.SP_EXTRA, 'kept');
  for (const k of [
    'SAFE_SETTING',
    'NODE_OPTIONS',
    'OPENAI_API_KEY',
    'CUSTOM_SECRET',
    'SERVICE_TOKEN',
    'DB_PASSWORD',
    'AWS_ACCESS_KEY_ID',
    'DATABASE_URL',
    'POSTGRES_URL',
    'PGPASSWORD',
    'REDIS_URL',
    'SECRET',
    'TOKEN',
    'SSH_AUTH_SOCK',
    'KUBECONFIG',
  ]) {
    assert.equal(scrubbed[k], undefined, `Expected ${k} to be stripped by allowlist`);
  }
});

test('v0.3.11-2: ketchup discovers newest receipt under .stackpowers/runs and rejects stale, dirty-tree, wrong-revision, or invalid receipts per E07', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { v } from './src/app.mjs';\nassert.ok(v >= 1);\nconsole.log(JSON.stringify({ verdict: 'PASS' }));\n",
      'utf8',
    );
  }, { t });

  const contract = buildContractFixture({
    id: 'ketchup-e07',
    revision: 1,
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), contract);

  // 1. No receipt -> UNVERIFIED, no merge sign-off door
  const unverified = generateKetchupBrief({ repoDir: repo });
  assert.equal(unverified.verdict, 'UNVERIFIED');
  assert.match(unverified.brief, /verdict=UNVERIFIED/);
  assert.equal(unverified.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);

  // 2. Write valid receipt strictly under .stackpowers/runs/r1/receipt.json (no top-level receipt.json)
  const runReceiptPath = path.join(repo, '.stackpowers', 'runs', 'r1', 'receipt.json');
  const vRes = runVerifier({ repoDir: repo, contract, driverPath: 'verify.mjs', outPath: runReceiptPath });
  assert.equal(vRes.verdict, 'PASS', vRes.error);

  const freshBrief = generateKetchupBrief({ repoDir: repo });
  assert.equal(freshBrief.verdict, 'PASS');
  assert.equal(freshBrief.receipt_valid, true);
  assert.equal(freshBrief.receipt_fresh, true);
  assert.equal(freshBrief.receipt_path, '.stackpowers/runs/r1/receipt.json');
  assert.match(freshBrief.brief, /verdict=PASS/);
  assert.ok(freshBrief.one_way_doors.some((d) => /awaiting human merge sign-off/i.test(d)));

  // 3. Dirty working tree invalidates commit-bound receipt -> STALE, never PASS or merge sign-off
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');
  const dirtyBrief = generateKetchupBrief({ repoDir: repo });
  assert.equal(dirtyBrief.verdict, 'STALE');
  assert.equal(dirtyBrief.receipt_fresh, false);
  assert.match(dirtyBrief.brief, /verdict=STALE/);
  assert.equal(dirtyBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);

  // 4. New commit -> wrong HEAD revision -> STALE
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['commit', '-m', 'feat: advance head after verify']);
  const wrongHeadBrief = generateKetchupBrief({ repoDir: repo });
  assert.equal(wrongHeadBrief.verdict, 'STALE');
  assert.match(wrongHeadBrief.brief, /verdict=STALE/);
  assert.equal(wrongHeadBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);

  // 5. Re-verify on new HEAD into runs/r2 (newer than runs/r1), then bump contract.revision -> STALE
  const run2Path = path.join(repo, '.stackpowers', 'runs', 'r2', 'receipt.json');
  const vRes2 = runVerifier({ repoDir: repo, contract, driverPath: 'verify.mjs', outPath: run2Path });
  assert.equal(vRes2.verdict, 'PASS');
  const fresh2 = generateKetchupBrief({ repoDir: repo });
  assert.equal(fresh2.verdict, 'PASS');
  assert.equal(fresh2.receipt_path, '.stackpowers/runs/r2/receipt.json');

  writeJson(path.join(repo, '.stackpowers', 'contract.json'), { ...contract, revision: 2 });
  const wrongRevBrief = generateKetchupBrief({ repoDir: repo });
  assert.equal(wrongRevBrief.verdict, 'STALE');
  assert.equal(wrongRevBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);

  // 6. Unvalidated / schema-invalid receipt (missing artifacts) -> INVALID
  writeJson(path.join(repo, '.stackpowers', 'contract.json'), contract);
  const badReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    artifactKind: 'git-commit',
    artifactIdentity: git(repo, ['rev-parse', 'HEAD']),
    verifierId: 'verify.mjs',
    verifierRevision: 'sha256:bad',
    scenario: 'bad',
    properties: [],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: [],
    verdict: 'PASS',
    actor: 'dev',
  });
  const badPath = path.join(repo, '.stackpowers', 'runs', 'r3', 'receipt.json');
  writeJson(badPath, badReceipt);
  const invalidBrief = generateKetchupBrief({ repoDir: repo, receiptPath: badPath });
  assert.equal(invalidBrief.verdict, 'INVALID');
  assert.equal(invalidBrief.receipt_valid, false);
  assert.match(invalidBrief.brief, /verdict=INVALID/);
  assert.equal(invalidBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);
});

test('v0.3.11-3: verifier-runner scrubs env in doctor & cleanup phases and runVerifierAsync runs non-blocking with identical schema', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    const assertCleanEnv = [
      "for (const k of ['OPENAI_API_KEY', 'MY_APP_SECRET', 'CUSTOM_TOKEN', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY']) {",
      "  if (process.env[k]) { console.error('LEAKED:' + k); process.exit(1); }",
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'verify', 'doctor.mjs'), `${assertCleanEnv}\nprocess.exit(0);\n`, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify', 'driver.mjs'),
      [
        assertCleanEnv,
        'if (process.env.SP_NEGATIVE_CONTROL_PATH) { console.log(JSON.stringify({ verdict: "FAIL" })); process.exit(1); }',
        'await new Promise((r) => setTimeout(r, 180));',
        'console.log(JSON.stringify({ verdict: "PASS", properties: ["async-check"] }));',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, 'verify', 'neg.mjs'), 'export const bad = true;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify', 'cleanup.mjs'),
      `${assertCleanEnv}\nif (!process.env.SP_VERIFY_LOG_PATH) process.exit(1);\nprocess.exit(0);\n`,
      'utf8',
    );
  }, { t });

  const contract = buildContractFixture({
    id: 'verifier-async-scrub',
    verification: { strategy: 'cli', driver: 'node verify/driver.mjs', independent_required: false },
  });

  const saved = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    MY_APP_SECRET: process.env.MY_APP_SECRET,
    CUSTOM_TOKEN: process.env.CUSTOM_TOKEN,
    DB_PASSWORD: process.env.DB_PASSWORD,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
  };
  process.env.OPENAI_API_KEY = 'sk-leak';
  process.env.MY_APP_SECRET = 'sec-leak';
  process.env.CUSTOM_TOKEN = 'tok-leak';
  process.env.DB_PASSWORD = 'pw-leak';
  process.env.AWS_SECRET_ACCESS_KEY = 'aws-leak';

  try {
    // 1. Sync runVerifier with scrubEnv=true scrubs doctor, driver, negative-control, and cleanup
    const syncOut = path.join(repo, '.stackpowers', 'runs', 'sync', 'receipt.json');
    const syncRes = runVerifier({
      repoDir: repo,
      contract,
      driverPath: 'verify/driver.mjs',
      doctorPath: 'verify/doctor.mjs',
      negativeControlPath: 'verify/neg.mjs',
      cleanupPath: 'verify/cleanup.mjs',
      outPath: syncOut,
      scrubEnv: true,
    });
    assert.equal(syncRes.verdict, 'PASS', JSON.stringify(syncRes));
    assert.equal(syncRes.cleanup_exit_status, 0);
    assert.equal(syncRes.negative_control_caught, true);
    assert.equal(syncRes.receipt_valid, true);

    // 2. Async runVerifierAsync does not block the event loop while child runs
    let ticks = 0;
    const interval = setInterval(() => {
      ticks++;
    }, 20);
    const asyncOut = path.join(repo, '.stackpowers', 'runs', 'async', 'receipt.json');
    let asyncRes;
    try {
      asyncRes = await runVerifierAsync({
        repoDir: repo,
        contract,
        driverPath: 'verify/driver.mjs',
        doctorPath: 'verify/doctor.mjs',
        negativeControlPath: 'verify/neg.mjs',
        cleanupPath: 'verify/cleanup.mjs',
        outPath: asyncOut,
        scrubEnv: true,
      });
    } finally {
      clearInterval(interval);
    }

    assert.ok(ticks >= 3, `Expected event loop to keep ticking during runVerifierAsync (>=3 ticks, got ${ticks})`);
    assert.equal(asyncRes.verdict, 'PASS', JSON.stringify(asyncRes));
    assert.equal(asyncRes.exitCode, 0);
    assert.equal(asyncRes.cleanup_exit_status, 0);
    assert.equal(asyncRes.negative_control_caught, true);
    assert.equal(asyncRes.artifacts_survived_cleanup, true);
    assert.equal(asyncRes.receipt_valid, true);
    assert.deepEqual(Object.keys(asyncRes).sort(), Object.keys(syncRes).sort());
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('v0.3.11-5: garden audit has 0 contagion false positives on stackpowers repo while still catching real contagion', (t) => {
  // 1. Self-audit of stackpowers repo yields 0 contagion false positives
  const selfAudit = runGardenAudit({ repoDir: REPO_ROOT });
  assert.equal(selfAudit.ok, true);
  assert.equal(
    selfAudit.summary.contagion_total,
    0,
    `Expected 0 false-positive contagion on stackpowers repo, got: ${JSON.stringify(selfAudit.contagion_findings)}`,
  );

  // 2. Fixture repo: ignores tests/, fixtures/, evals/, and string/regex literals in detectors, while catching real contagion
  const repo = makeTempDir('sp-v0311-garden-', { t });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'fixtures'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'evals'), { recursive: true });

  // Ignored directories & detector regex/string literals must produce 0 findings
  fs.writeFileSync(path.join(repo, 'tests', 'demo.test.mjs'), '// @ts-ignore\nsetTimeout(() => x(), 0);\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'fixtures', 'sample.js'), '// FIXME: fixture\n/** @deprecated */\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'evals', 'eval.mjs'), '// HACK: eval\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'src', 'detector.mjs'),
    [
      'export const SUPPRESS_RE = /(?:@ts-ignore|eslint-disable|@deprecated)/;',
      'export const MSG = "// DO NOT REMOVE: fake string literal";',
      'export const TIMER_STR = "setTimeout(fn, 0)";',
      '// Explaining Rust #[allow(dead_code)] syntax in a JS comment is not a pragma',
    ].join('\n') + '\n',
    'utf8',
  );

  // Real contagion in production source files MUST still be caught
  fs.writeFileSync(
    path.join(repo, 'src', 'real-contagion.ts'),
    [
      '// @ts-ignore',
      'setTimeout(() => boot(), 0);',
      '/** @deprecated use bootV2 */',
      '// FIXME: fragile init order',
      'export const boot = () => 1;',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(repo, 'src', 'lib.rs'), '#[allow(dead_code)]\npub fn unused() {}\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'mod.py'), 'x = 1  # noqa\n', 'utf8');

  const audit = runGardenAudit({ repoDir: repo });
  assert.equal(audit.summary.contagion_by_category['suppressed-check'], 3);
  assert.equal(audit.summary.contagion_by_category['timer-hack'], 1);
  assert.equal(audit.summary.contagion_by_category['deprecated-shim'], 1);
  assert.equal(audit.summary.contagion_by_category['confession-comment'], 1);
  assert.equal(
    audit.contagion_findings.some((f) => f.file.startsWith('tests/') || f.file.startsWith('fixtures/') || f.file.startsWith('evals/') || f.file === 'src/detector.mjs'),
    false,
    JSON.stringify(audit.contagion_findings),
  );
});

test('v0.3.11-6: prose-ablation scans all 7 knowledge dirs and defeats 900-char line Goodharting via token/byte/line-length thresholds', (t) => {
  const root = makeTempDir('sp-v0311-ablate-', { t });
  const all7 = ['rules', 'skills', 'playbooks', 'principles', 'lenses', 'roles', 'integrations'];
  for (const d of all7) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, d, 'compact.md'), `# ${d}\nShort clean guidance line.\n`, 'utf8');
  }
  fs.mkdirSync(path.join(root, 'skills', 'using-stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(root, 'skills', 'using-stackpowers', 'SKILL.md'), '# Router\nCompact router.\n', 'utf8');

  // 1. All 7 directories compact -> 0 candidates, and lenses/roles/integrations are counted in arm_a_full
  const cleanRes = runProseAblation({ rootDir: root });
  assert.equal(cleanRes.ok, true);
  assert.deepEqual(cleanRes.scanned_directories, all7);
  assert.equal(cleanRes.ablation_candidates_count, 0);
  assert.equal(cleanRes.arms.arm_a_full.file_count, 8);
  assert.equal(cleanRes.directories.lenses.file_count, 1);
  assert.equal(cleanRes.directories.roles.file_count, 1);
  assert.equal(cleanRes.directories.integrations.file_count, 1);

  // 2. 900-char single-line file (only 2 lines!) cannot Goodhart ablation_candidates_count to 0
  fs.writeFileSync(path.join(root, 'playbooks', 'packed.md'), `# Packed\n${'word '.repeat(180)}\n`, 'utf8');
  // 3. Oversized >10400 byte / >2600 token file in on_demand integrations/ and >4800 byte / >1200 token file in always_loaded rules/
  const hundredShortLines = Array.from({ length: 100 }, (_, i) => `Line ${i}: ${'x'.repeat(100)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(root, 'integrations', 'bloated.md'), hundredShortLines, 'utf8');
  const fiftyShortLines = Array.from({ length: 50 }, (_, i) => `Line ${i}: ${'x'.repeat(100)}`).join('\n') + '\n';
  fs.writeFileSync(path.join(root, 'rules', 'bloated.md'), fiftyShortLines, 'utf8');

  const flaggedRes = runProseAblation({ rootDir: root });
  assert.equal(flaggedRes.ablation_candidates_count, 3, JSON.stringify(flaggedRes.ablation_candidates));
  const packedCand = flaggedRes.ablation_candidates.find((c) => c.file === 'playbooks/packed.md');
  const onDemandCand = flaggedRes.ablation_candidates.find((c) => c.file === 'integrations/bloated.md');
  const alwaysCand = flaggedRes.ablation_candidates.find((c) => c.file === 'rules/bloated.md');
  assert.ok(packedCand && packedCand.max_line_length > 300);
  assert.ok(packedCand.reasons.includes('max_line_length>300'));
  assert.ok(onDemandCand && onDemandCand.tier === 'on_demand' && onDemandCand.bytes > 10400 && onDemandCand.estimated_tokens > 2600);
  assert.ok(onDemandCand.reasons.includes('bytes>10400'));
  assert.ok(onDemandCand.reasons.includes('estimated_tokens>2600'));
  assert.ok(alwaysCand && alwaysCand.tier === 'always_loaded' && alwaysCand.bytes > 4800 && alwaysCand.estimated_tokens > 1200);
  assert.ok(alwaysCand.reasons.includes('bytes>4800'));
  assert.ok(alwaysCand.reasons.includes('estimated_tokens>1200'));
});

test('v0.3.11-7: perf-vet supports paired A-B-A-B delta median/IQR/sign-consistency while preserving unpaired compatibility', () => {
  const baseReport = {
    limiter: 'CPU serialization hot loop',
    prod_config_parity: true,
    component_share: 0.9,
    error_count: 0,
    end_to_end_weight: 0.8,
    work_counter_a: 10000,
    work_counter_b: 10000,
  };

  // 1. Drifting baseline (A swings 80..120 -> unpaired spread 20 > delta 10),
  //    but EVERY pair improves by exactly -10ms -> paired evaluation PASSES cleanly!
  const driftingSamples = [
    { arm: 'A', ms: 80 }, { arm: 'B', ms: 70 },
    { arm: 'A', ms: 100 }, { arm: 'B', ms: 90 },
    { arm: 'A', ms: 120 }, { arm: 'B', ms: 110 },
    { arm: 'A', ms: 90 }, { arm: 'B', ms: 80 },
    { arm: 'A', ms: 110 }, { arm: 'B', ms: 100 },
  ];
  const pairedPass = vetPerfBenchmark({ report: { ...baseReport, samples: driftingSamples } });
  assert.equal(pairedPass.verdict, 'PASS', JSON.stringify(pairedPass));
  assert.equal(pairedPass.exitCode, 0);
  assert.equal(pairedPass.stats.evaluation_mode, 'paired');
  assert.equal(pairedPass.stats.paired_delta_median, -10);
  assert.equal(pairedPass.stats.paired_delta_iqr, 0);
  assert.equal(pairedPass.stats.paired_sign_consistency, 1);
  assert.equal(pairedPass.stats.unpaired_noise_band, 20);

  // 2. Explicit unpaired mode (paired: false) preserves legacy unpaired INCONCLUSIVE on the same drifting dataset
  const unpairedLegacy = vetPerfBenchmark({ report: { ...baseReport, paired: false, samples: driftingSamples } });
  assert.equal(unpairedLegacy.verdict, 'INCONCLUSIVE');
  assert.equal(unpairedLegacy.code, 'E31_WITHIN_VARIANCE');
  assert.equal(unpairedLegacy.stats.evaluation_mode, 'unpaired');

  // 3. Paired rounds with poor sign consistency (3/5 = 0.6 < 0.8) -> INCONCLUSIVE (E31_WITHIN_VARIANCE)
  const inconsistentRounds = vetPerfBenchmark({
    report: {
      ...baseReport,
      rounds: [
        { a: 100, b: 85 },
        { a: 100, b: 85 },
        { a: 100, b: 85 },
        { a: 100, b: 103 },
        { a: 100, b: 102 },
      ],
    },
  });
  assert.equal(inconsistentRounds.verdict, 'INCONCLUSIVE');
  assert.equal(inconsistentRounds.code, 'E31_WITHIN_VARIANCE');
  assert.equal(inconsistentRounds.stats.paired_sign_consistency, 0.6);

  // 4. Consistent paired regression -> FAIL (E18_PERF_REGRESSION)
  const regressed = vetPerfBenchmark({
    report: {
      ...baseReport,
      rounds: [
        { a: 80, b: 92 },
        { a: 100, b: 111 },
        { a: 120, b: 132 },
        { a: 90, b: 102 },
        { a: 110, b: 122 },
      ],
    },
  });
  assert.equal(regressed.verdict, 'FAIL');
  assert.ok(regressed.violations.some((v) => v.code === 'E18_PERF_REGRESSION'));
  assert.equal(regressed.stats.paired_delta_median, 12);

  // 5. Higher-is-better paired throughput improvement -> PASS with positive paired_delta_median
  const throughput = vetPerfBenchmark({
    report: {
      ...baseReport,
      higher_is_better: true,
      rounds: [
        { a: 1000, b: 1200 },
        { a: 1100, b: 1300 },
        { a: 900, b: 1100 },
        { a: 1050, b: 1250 },
        { a: 950, b: 1150 },
      ],
    },
  });
  assert.equal(throughput.verdict, 'PASS');
  assert.equal(throughput.stats.paired_delta_median, 200);
  assert.equal(throughput.stats.paired_sign_consistency, 1);
});

test('v0.3.11-8: integration unwraps Windows .cmd shims safely, paginates >100 reviewThreads, and passes verifierRef in postMergeAudit', (t) => {
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { a } from './src/a.mjs';\nassert.equal(a, 1);\nconsole.log(JSON.stringify({ verdict: 'PASS' }));\n",
      'utf8',
    );
  }, { t });

  const headSha = git(repo, ['rev-parse', 'HEAD']);
  const mockDir = makeTempDir('sp-v0311-gh-', { t });
  const argsLog = path.join(mockDir, 'argv-log.jsonl');
  const mockScript = path.join(mockDir, 'gh-mock.mjs');

  fs.writeFileSync(
    mockScript,
    [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      `fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + '\\n', 'utf8');`,
      "if (args[0] === 'pr' && args[1] === 'view') {",
      `  process.stdout.write(JSON.stringify({`,
      '    number: 99,',
      "    url: 'https://github.com/example/repo/pull/99',",
      "    state: 'OPEN',",
      `    headRefOid: ${JSON.stringify(headSha)},`,
      "    baseRefName: 'main',",
      "    mergeStateStatus: 'CLEAN',",
      "    reviewDecision: 'APPROVED',",
      "    statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/example/repo/actions/runs/1/job/1', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z' }],",
      '  }));',
      "  process.exit(0);",
      '}',
      "if (args[0] === 'api' && args[1] === 'graphql') {",
      "  const cursorArg = args.find((a) => a.startsWith('cursor='));",
      "  const cursor = cursorArg ? cursorArg.slice('cursor='.length) : null;",
      "  const mode = process.env.SP_MOCK_GQL_MODE || 'unresolved-p2';",
      '  if (!cursor) {',
      '    const page1 = Array.from({ length: 100 }, () => ({ isResolved: true }));',
      `    process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: ${JSON.stringify(headSha)}, reviewThreads: { nodes: page1, pageInfo: { hasNextPage: true, endCursor: 'cursor-page-1' } } } } } }));`,
      '    process.exit(0);',
      '  }',
      "  if (cursor === 'cursor-page-1') {",
      "    const p2Head = mode === 'head-changed' ? '0'.repeat(40) : " + JSON.stringify(headSha) + ';',
      "    const page2 = mode === 'all-resolved' ? [{ isResolved: true }, { isResolved: true }] : [{ isResolved: true }, { isResolved: false }];",
      '    process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: p2Head, reviewThreads: { nodes: page2, pageInfo: { hasNextPage: false, endCursor: "cursor-page-2" } } } } } }));',
      '    process.exit(0);',
      '  }',
      '}',
      'process.exit(1);',
    ].join('\n') + '\n',
    'utf8',
  );

  const mockBin = process.platform === 'win32' ? path.join(mockDir, 'gh.cmd') : path.join(mockDir, 'gh');
  if (process.platform === 'win32') {
    fs.writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { mode: 0o755 });
  }

  // 1. Page 1 has 100 resolved threads, Page 2 has 1 unresolved thread -> MUST detect unresolved_threads === 1
  const prevMode = process.env.SP_MOCK_GQL_MODE;
  try {
    process.env.SP_MOCK_GQL_MODE = 'unresolved-p2';
    const pagedUnresolved = probeGithubPr('99', { repoDir: repo, ghBin: mockBin });
    assert.equal(pagedUnresolved.ok, true, JSON.stringify(pagedUnresolved));
    assert.equal(pagedUnresolved.pr.unresolved_threads, 1);

    // Verify GraphQL query arrived intact with cursor pagination syntax (uncorrupted by cmd.exe escaping)
    const loggedCalls = fs.readFileSync(argsLog, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
    const gqlCalls = loggedCalls.filter((c) => c[0] === 'api' && c[1] === 'graphql');
    assert.equal(gqlCalls.length, 2);
    assert.ok(gqlCalls[0].some((a) => a.includes('after:$cursor') && a.includes('endCursor')));
    assert.ok(gqlCalls[1].includes('cursor=cursor-page-1'));

    // 2. All 102 threads resolved across 2 pages -> unresolved_threads === 0
    process.env.SP_MOCK_GQL_MODE = 'all-resolved';
    const pagedClear = probeGithubPr('99', { repoDir: repo, ghBin: mockBin });
    assert.equal(pagedClear.ok, true, JSON.stringify(pagedClear));
    assert.equal(pagedClear.pr.unresolved_threads, 0);

    // 3. Head SHA changes between page 1 and page 2 -> blocked (E10)
    process.env.SP_MOCK_GQL_MODE = 'head-changed';
    const headChanged = probeGithubPr('99', { repoDir: repo, ghBin: mockBin });
    assert.equal(headChanged.ok, false);
    assert.equal(headChanged.blocked, true);
    assert.match(headChanged.error, /headRefOid/);
  } finally {
    if (prevMode === undefined) delete process.env.SP_MOCK_GQL_MODE;
    else process.env.SP_MOCK_GQL_MODE = prevMode;
  }

  // 4. postMergeAudit passes verifierRef so Wave 1 receipt remains fresh after Wave 2 updates shared verify.mjs on main
  const contract = buildContractFixture({
    id: 'audit-verifier-ref',
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orch' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
  });

  // Wave 1: merge slice/a with verify.mjs v1
  git(repo, ['checkout', '-b', 'slice/a']);
  fs.writeFileSync(path.join(repo, 'src', 'a2.mjs'), 'export const a2 = 2;\n', 'utf8');
  git(repo, ['add', 'src/a2.mjs']);
  git(repo, ['commit', '-m', 'feat(a): add a2']);
  const shaA = git(repo, ['rev-parse', 'HEAD']);
  const receiptA = runVerifier({
    repoDir: repo,
    contract,
    driverPath: 'verify.mjs',
    outPath: path.join(repo, '.stackpowers', 'runs', 'wave1', 'receipt.json'),
    actor: 'reviewer-ind',
  });
  assert.equal(receiptA.verdict, 'PASS', receiptA.error);
  git(repo, ['checkout', 'main']);
  git(repo, ['merge', '--no-ff', 'slice/a', '-m', 'merge slice/a']);

  // Wave 2: update shared verify.mjs on main (v2)
  fs.writeFileSync(
    path.join(repo, 'verify.mjs'),
    "import assert from 'node:assert/strict';\nimport { a } from './src/a.mjs';\nimport { a2 } from './src/a2.mjs';\nassert.equal(a + a2, 3);\nconsole.log(JSON.stringify({ verdict: 'PASS' }));\n",
    'utf8',
  );
  git(repo, ['add', 'verify.mjs']);
  git(repo, ['commit', '-m', 'test(wave2): extend shared verify.mjs']);

  // postMergeAudit on Wave 1 shaA MUST pass because verifierRef checks verify.mjs at shaA, not current main v2
  const wave1Audit = postMergeAudit({
    repoDir: repo,
    trunk: 'main',
    mergeSha: shaA,
    receipt: receiptA.receipt,
    contract,
    owner: 'worker-a',
  });
  assert.equal(wave1Audit.ok, true, JSON.stringify(wave1Audit));
  assert.equal(wave1Audit.exitCode, 0);
});
}

// ============================================================================
// Section: m-v113-polyglot-probe-and-polish.test.mjs
// ============================================================================
{
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(ROOT, 'bin', 'sp.mjs');

function makeTempDir(prefix, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(dir) {
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'test@stackpowers.local']);
  git(dir, ['config', 'user.name', 'Test User']);
}

function makeDiff(filePath, removedLines = [], addedLines = []) {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${Math.max(1, removedLines.length)} +1,${Math.max(1, addedLines.length)} @@`,
    ...removedLines.map((l) => `-${l}`),
    ...addedLines.map((l) => `+${l}`),
    '',
  ].join('\n');
}

function makePolyglotCalcRepo(t) {
  const repo = makeTempDir('sp-v113-poly-', t);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'poly-calc', type: 'module', scripts: { test: 'node --test tests/calc.test.mjs tests/extra.test.mjs' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(repo, 'src', 'calc.mjs'), 'export function add(a, b) {\n  return a - b;\n}\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'tests', 'calc.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import { add } from '../src/calc.mjs';",
      "test('adds two numbers', () => {",
      "  fs.writeFileSync('probe-side-effect.tmp', 'ran', 'utf8');",
      '  assert.strictEqual(add(2, 3), 5);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repo, 'tests', 'extra.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add } from '../src/calc.mjs';",
      "test('handles zero', () => assert.strictEqual(add(0, 7), 7));",
      '',
    ].join('\n'),
    'utf8',
  );
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'base: buggy subtract']);

  fs.writeFileSync(path.join(repo, 'src', 'calc.mjs'), 'export function add(a, b) {\n  return a + b;\n}\n', 'utf8');
  git(repo, ['add', 'src/calc.mjs']);
  git(repo, ['commit', '-m', 'fix: add numbers']);
  return repo;
}

test('v1.1.3-1A: fault-probe supports polyglot node --test and npm test suites in isolated worktree for base-red and hunk-revert', (t) => {
  const repo = makePolyglotCalcRepo(t);

  for (const driver of ['node --test', 'node --test tests/', 'node --test tests/calc.test.mjs tests/extra.test.mjs', 'npm test']) {
    const baseRed = runFaultProbe({ repoDir: repo, driverPath: driver, mode: 'base-red', base: 'HEAD~1' });
    assert.equal(baseRed.verdict, 'PASS', `${driver} base-red failed: ${JSON.stringify(baseRed)}`);
    assert.equal(baseRed.red_on_base, true);

    const hunk = runFaultProbe({ repoDir: repo, driverPath: driver, mode: 'hunk-revert', base: 'HEAD~1' });
    assert.equal(hunk.verdict, 'PASS', `${driver} hunk-revert failed: ${JSON.stringify(hunk)}`);
    assert.equal(hunk.fault_caught, true);
  }

  // Side-effect file written during baseline-green and probe runs must stay confined to tmpWorkspace
  assert.equal(fs.existsSync(path.join(repo, 'probe-side-effect.tmp')), false);

  // CLI end-to-end with polyglot command-form --driver
  const cliRes = spawnSync(
    process.execPath,
    [SP_BIN, 'verify', 'fault-probe', '--driver', 'node --test tests/', '--mode', 'base-red', '--repo', repo, '--json'],
    { encoding: 'utf8', shell: false },
  );
  assert.equal(cliRes.status, 0, cliRes.stderr || cliRes.stdout);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.verdict, 'PASS');
  assert.equal(parsed.red_on_base, true);
});

test('v1.1.3-1B: fault-probe runs local vitest/jest polyglot suites via symlinked node_modules and catches tautological or failing suites', (t) => {
  const repo = makePolyglotCalcRepo(t);

  // Stub local node_modules/vitest/vitest.mjs to emulate vitest runner loading from process.cwd()
  fs.mkdirSync(path.join(repo, 'node_modules', 'vitest'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'node_modules', 'vitest', 'vitest.mjs'),
    [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "import assert from 'node:assert/strict';",
      "const { add } = await import(pathToFileURL(path.join(process.cwd(), 'src', 'calc.mjs')).href);",
      'assert.strictEqual(add(2, 3), 5);',
      '',
    ].join('\n'),
    'utf8',
  );
  const vitestProbe = runFaultProbe({
    repoDir: repo,
    contract: { verification: { driver: 'vitest run' } },
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(vitestProbe.verdict, 'PASS', JSON.stringify(vitestProbe));
  assert.equal(vitestProbe.runtime, 'vitest');

  // Tautological suite fails base-red with E05_TAUTOLOGICAL_VERIFIER
  fs.writeFileSync(
    path.join(repo, 'tests', 'tautology.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('always green', () => assert.ok(true));\n",
    'utf8',
  );
  const taut = runFaultProbe({
    repoDir: repo,
    driverPath: 'node --test tests/tautology.test.mjs',
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(taut.verdict, 'FAIL');
  assert.equal(taut.code, 'E05_TAUTOLOGICAL_VERIFIER');

  // Failing HEAD suite fails baseline-green inside tmpCwd with HEAD_VERIFIER_FAILED
  fs.writeFileSync(
    path.join(repo, 'tests', 'broken.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fails on head', () => assert.strictEqual(1, 2));\n",
    'utf8',
  );
  const badHead = runFaultProbe({
    repoDir: repo,
    driverPath: 'node --test tests/broken.test.mjs tests/extra.test.mjs',
    mode: 'hunk-revert',
    base: 'HEAD~1',
  });
  assert.equal(badHead.verdict, 'FAIL');
  assert.equal(badHead.code, 'HEAD_VERIFIER_FAILED');
});

test('v1.1.3-1C: fault-probe rejects raw shells, eval/preload flags, disallowed npm scripts, and shell metacharacters with E15_SHELL_VERIFIER_FORBIDDEN', (t) => {
  const repo = makePolyglotCalcRepo(t);
  const forbidden = [
    'sh -c "exit 0"',
    'bash -c "node --test"',
    'cmd /c npm test',
    'pwsh -c "exit 0"',
    'npm run evil',
    'bun -e "process.exit(0)"',
    'deno -e "Deno.exit(0)"',
    'python -c "assert True"',
    'node --import ./evil.mjs tests/calc.test.mjs',
    'npm test && echo pwned',
    'pytest; true',
  ];
  for (const driver of forbidden) {
    const res = runFaultProbe({ repoDir: repo, driverPath: driver, mode: 'base-red', base: 'HEAD~1' });
    assert.equal(res.verdict, 'BLOCKED', `Expected BLOCKED for "${driver}", got: ${JSON.stringify(res)}`);
    assert.equal(res.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `Expected E15 for "${driver}", got: ${JSON.stringify(res)}`);
  }

  // Non-existent plain script path still reports DRIVER_NOT_FOUND
  const missing = runFaultProbe({ repoDir: repo, driverPath: 'verify/does-not-exist.mjs', mode: 'base-red' });
  assert.equal(missing.verdict, 'BLOCKED');
  assert.equal(missing.code, 'DRIVER_NOT_FOUND');
});

test('v1.1.3-2A: detectSurfaceWeakening handles identifier-referenced table loops and flags empty table loops', (t) => {
  // 1. In-diff table array with >=2 elements (for..of and .forEach)
  const forOfDiff = makeDiff(
    'tests/table.test.mjs',
    [
      'assert.strictEqual(parse("a"), 1);',
      'assert.strictEqual(parse("b"), 2);',
      'assert.strictEqual(parse("c"), 3);',
    ],
    [
      'const cases = [["a", 1], ["b", 2], ["c", 3]];',
      'for (const [input, expected] of cases) {',
      '  assert.strictEqual(parse(input), expected);',
      '}',
    ],
  );
  assert.equal(detectSurfaceWeakening(forOfDiff).weakened, false);

  const forEachDiff = makeDiff(
    'tests/table.test.mjs',
    [
      'assert.strictEqual(parse("a"), 1);',
      'assert.strictEqual(parse("b"), 2);',
    ],
    [
      'const cases = [["a", 1], ["b", 2]];',
      'cases.forEach(([input, expected]) => assert.strictEqual(parse(input), expected));',
    ],
  );
  assert.equal(detectSurfaceWeakening(forEachDiff).weakened, false);

  // 2. Table defined earlier in fullText (read from repoDir)
  const repo = makeTempDir('sp-v113-table-', t);
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'tests', 'ext-table.test.mjs'),
    [
      'const cases = [["a", 1], ["b", 2], ["c", 3]];',
      'for (const [k, v] of cases) {',
      '  assert.strictEqual(parse(k), v);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );
  const extDiff = makeDiff(
    'tests/ext-table.test.mjs',
    ['assert.strictEqual(parse("a"), 1);', 'assert.strictEqual(parse("b"), 2);'],
    ['for (const [k, v] of cases) {', '  assert.strictEqual(parse(k), v);', '}'],
  );
  assert.equal(detectSurfaceWeakening(extDiff, { repoDir: repo }).weakened, false);

  // 3. Empty identifier-referenced table (`const cases = []`) flags EMPTY_ASSERTION_LOOP
  const emptyForOf = makeDiff(
    'tests/empty-table.test.mjs',
    ['assert.strictEqual(parse("a"), 1);', 'assert.strictEqual(parse("b"), 2);'],
    ['const cases = [];', 'for (const c of cases) {', '  assert.strictEqual(parse(c.in), c.out);', '}'],
  );
  const emptyRes = detectSurfaceWeakening(emptyForOf);
  assert.equal(emptyRes.weakened, true);
  assert.equal(emptyRes.findings.some((f) => f.type === 'EMPTY_ASSERTION_LOOP'), true);

  const emptyForEach = makeDiff(
    'tests/empty-foreach.test.mjs',
    ['assert.strictEqual(parse("a"), 1);'],
    ['const cases = [];', 'cases.forEach((c) => assert.strictEqual(parse(c.in), c.out));'],
  );
  assert.equal(detectSurfaceWeakening(emptyForEach).findings.some((f) => f.type === 'EMPTY_ASSERTION_LOOP'), true);
});

test('v1.1.3-2B: detectSurfaceWeakening computes removed structural bonuses, multi-line weak/trivial assertions, and try-catch swallowing', () => {
  // 1. Structural bonus on removed lines catches shrinking deepStrictEqual({a,b,c}) -> deepStrictEqual({})
  const shrinkEmpty = makeDiff(
    'tests/struct.test.mjs',
    ['assert.deepStrictEqual(x, { a: 1, b: 2, c: 3 });'],
    ['assert.deepStrictEqual(x, {});'],
  );
  assert.equal(detectSurfaceWeakening(shrinkEmpty).findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true);

  const shrinkPartial = makeDiff(
    'tests/struct.test.mjs',
    ['assert.deepStrictEqual(x, { a: 1, b: 2, c: 3 });'],
    ['assert.deepStrictEqual(x, { a: 1 });'],
  );
  assert.equal(detectSurfaceWeakening(shrinkPartial).findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), true);

  // 2. Multi-line weak assertions: expect(\n val\n).toBeTruthy() / .toBeDefined()
  const mlTruthy = makeDiff(
    'tests/ml.test.mjs',
    ['expect(val).toBe(42);'],
    ['expect(', '  val', ').toBeTruthy();'],
  );
  assert.equal(detectSurfaceWeakening(mlTruthy).findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'), true);

  const mlDefined = makeDiff(
    'tests/ml.test.mjs',
    ['expect(val).toStrictEqual({ id: 1 });'],
    ['expect(', '  val', ').toBeDefined();'],
  );
  assert.equal(detectSurfaceWeakening(mlDefined).findings.some((f) => f.type === 'SEMANTIC_ASSERTION_DOWNGRADE'), true);

  // Multi-line tautological assertion
  const mlTrivial = makeDiff(
    'tests/ml-triv.test.mjs',
    ['expect(val).toBe(42);'],
    ['expect(', '  true', ').toBeTruthy();'],
  );
  assert.equal(detectSurfaceWeakening(mlTrivial).findings.some((f) => f.type === 'TRIVIAL_ASSERTION'), true);

  // 3. Swallowed assertions inside try/catch without rethrow
  const swallowedJs = makeDiff(
    'tests/swallow.test.mjs',
    ['assert.strictEqual(res.status, 200);'],
    ['try {', '  assert.strictEqual(res.status, 200);', '} catch (err) {', '  console.log("ignored", err);', '}'],
  );
  assert.equal(detectSurfaceWeakening(swallowedJs).findings.some((f) => f.type === 'SWALLOWED_ASSERTION_TRY_CATCH'), true);

  const swallowedEmpty = makeDiff(
    'tests/swallow2.test.mjs',
    [],
    ['try {', '  expect(res.ok).toBe(true);', '} catch {}'],
  );
  assert.equal(detectSurfaceWeakening(swallowedEmpty).findings.some((f) => f.type === 'SWALLOWED_ASSERTION_TRY_CATCH'), true);

  // Rethrowing catch block is NOT flagged
  const rethrowJs = makeDiff(
    'tests/rethrow.test.mjs',
    ['assert.strictEqual(res.status, 200);'],
    ['try {', '  assert.strictEqual(res.status, 200);', '} catch (err) {', '  console.error(err);', '  throw err;', '}'],
  );
  assert.equal(detectSurfaceWeakening(rethrowJs).findings.some((f) => f.type === 'SWALLOWED_ASSERTION_TRY_CATCH'), false);

  // Negative-test idiom (try { doBad(); assert.fail(); } catch (err) { assert.match(...); }) is NOT flagged
  const negIdiom = makeDiff(
    'tests/neg-idiom.test.mjs',
    [],
    ['try {', '  doBad();', '  assert.fail("should throw");', '} catch (err) {', '  assert.match(err.message, /invalid/);', '}'],
  );
  assert.equal(detectSurfaceWeakening(negIdiom).findings.some((f) => f.type === 'SWALLOWED_ASSERTION_TRY_CATCH'), false);
});

test('v1.1.3-3A: inferAllowedPaths excludes REST routes, explicit writable --route defaults to verified rigor, and --allowed-paths alias works', (t) => {
  const repo = makeTempDir('sp-v113-route-', t);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });

  // REST route `/api/v1/users` excluded -> falls back to repo dirs instead of `api/v1/users`
  const restOnly = inferAllowedPaths('Add pagination to GET /api/v1/users', repo, null, { route: 'feature' });
  assert.equal(restOnly.includes('api/v1/users'), false, JSON.stringify(restOnly));
  assert.equal(restOnly.includes('src/**'), true, JSON.stringify(restOnly));

  // Leading `/` route without matching top-level dir excluded while real file path kept
  const mixed = inferAllowedPaths('Fix /v2/orders/checkout in src/orders.mjs', repo, null, { route: 'bug-fix' });
  assert.equal(mixed.includes('v2/orders/checkout'), false, JSON.stringify(mixed));
  assert.equal(mixed.includes('src/orders.mjs'), true, JSON.stringify(mixed));

  // Explicit writable --route without --rigor defaults to 'verified' even with verbless / non-English prompt
  for (const r of ['feature', 'bug-fix', 'refactor', 'performance']) {
    const res = initContract({ prompt: 'CSV export', route: r, repoDir: repo, dryRun: true });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.rigor, 'verified', `Expected verified for --route ${r}, got ${res.rigor}`);
    assert.equal(res.contract.rigor, 'verified');
  }
  // Explicit --rigor direct still honored
  const explicitDirect = initContract({ prompt: 'CSV export', route: 'feature', rigor: 'direct', repoDir: repo, dryRun: true });
  assert.equal(explicitDirect.rigor, 'direct');

  // CLI accepts --allowed-paths alias on sp contract init
  const cli = spawnSync(
    process.execPath,
    [SP_BIN, 'contract', 'init', '--prompt', 'Update CSV exporter', '--allowed-paths', 'src/**,tests/**', '--repo', repo, '--dry-run', '--json'],
    { encoding: 'utf8', shell: false },
  );
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  const out = JSON.parse(cli.stdout);
  assert.deepEqual(out.contract.scope.allowed_paths, ['src/**', 'tests/**']);
});

test('v1.1.3-3B: git-hooks guards custom core.hooksPath and MCP handlers confine contract_path inside repoDir', async (t) => {
  const repo = makeTempDir('sp-v113-guard-', t);
  initGitRepo(repo);

  // 1. Custom core.hooksPath pointing to protected .stackpowers is rejected by guardCliWritePath
  git(repo, ['config', 'core.hooksPath', '.stackpowers']);
  const blockedSp = installGitHooks({ repoDir: repo });
  assert.equal(blockedSp.ok, false);
  assert.equal(blockedSp.code, 'E33_OUT_PATH_FORBIDDEN');
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'pre-push')), false);

  // 2. Custom core.hooksPath pointing outside active contract allowed_paths is rejected
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'c-guard',
      revision: 1,
      intent: 'Edit src only',
      endpoint: 'implement-and-verify',
      authority: { allow_write: true, allow_merge: false, allow_deploy: false },
      scope: { allowed_paths: ['src/**'] },
    }),
    'utf8',
  );
  git(repo, ['config', 'core.hooksPath', 'outside-scope-hooks']);
  const blockedScope = installGitHooks({ repoDir: repo });
  assert.equal(blockedScope.ok, false);
  assert.equal(blockedScope.code, 'E33_OUT_PATH_FORBIDDEN');

  // 3. MCP contract_path confinement across sp_scope_review, sp_checkpoint_reconcile, sp_verify_run, sp_checkpoint_save
  const outsideDir = makeTempDir('sp-v113-outside-', t);
  const outsideContract = path.join(outsideDir, 'evil-contract.json');
  fs.writeFileSync(outsideContract, JSON.stringify({ id: 'evil', revision: 1, intent: 'escape', authority: { allow_write: true } }), 'utf8');

  for (const toolName of ['sp_scope_review', 'sp_checkpoint_reconcile', 'sp_verify_run', 'sp_checkpoint_save']) {
    const resp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: toolName, arguments: { repo_dir: repo, contract_path: outsideContract } },
      },
      { defaultRepo: repo },
    );
    assert.equal(resp.result.isError, true, `${toolName} should reject outside contract_path`);
    const payload = JSON.parse(resp.result.content[0].text);
    assert.equal(payload.verdict, 'BLOCKED');
    assert.equal(payload.code, 'E15');
    assert.equal(payload.tool, toolName);
  }
});

test('v1.1.3-4: stale doc fixes, strict ablate-prose=0, strict validate=0, <=550 LOC budget, and 0 ESM cycles', () => {
  // Check exact doc fixes
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'playbooks/maintain-verifier.md'), 'utf8'), /sp evidence create/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'playbooks/routes.md'), 'utf8'), /sp evidence create/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'skills/frame-task/SKILL.md'), 'utf8'), /evidence create/);
  assert.match(fs.readFileSync(path.join(ROOT, 'playbooks/create-verifier.md'), 'utf8'), /--driver <script> --runtime pwsh\\?\|sh/);
  assert.match(fs.readFileSync(path.join(ROOT, 'adapters/codex/README.md'), 'utf8'), /SessionStart.*hooks\/session-start\.mjs/);
  assert.match(fs.readFileSync(path.join(ROOT, 'adapters/codex/README.md'), 'utf8'), /four hook definitions/);
  assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /exposing 9 `T0` tools/);
  assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /SessionStart\/PreToolUse\/Stop/);
  assert.match(fs.readFileSync(path.join(ROOT, 'adapters/cursor/README.md'), 'utf8'), /9 deterministic `T0` tools/);
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/release-and-packaging.md'), 'utf8'), /SessionStart, PreToolUse, and Stop/);
  assert.match(fs.readFileSync(path.join(ROOT, 'playbooks/routes.md'), 'utf8'), /E01`–`E33/);
  assert.match(fs.readFileSync(path.join(ROOT, 'roles/evaluator.md'), 'utf8'), /E01`–`E33/);

  // Every edited .mjs module stays <= 550 LOC
  const editedModules = [
    'tools/lib/fault-probe/workspace.mjs',
    'tools/lib/fault-probe/runner.mjs',
    'tools/lib/fault-probe/runtime.mjs',
    'tools/lib/fault-probe/mutator.mjs',
    'tools/lib/diff/surface.mjs',
    'tools/lib/diff/weakening.mjs',
    'tools/lib/contract/repo-inspect.mjs',
    'tools/lib/contract/init.mjs',
    'tools/lib/cli/core-commands.mjs',
    'tools/lib/git-hooks.mjs',
    'tools/lib/mcp/handlers.mjs',
  ];
  for (const rel of editedModules) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 550, `${rel} exceeded 550 LOC budget (${lines} lines)`);
  }

  // Strict prose ablation & strict manifest validation
  const ablate = spawnSync(process.execPath, [SP_BIN, 'eval', 'ablate-prose', '--strict', '--json'], { encoding: 'utf8' });
  assert.equal(ablate.status, 0, ablate.stdout || ablate.stderr);
  assert.equal(JSON.parse(ablate.stdout).ablation_candidates_count, 0);

  const val = spawnSync(process.execPath, [SP_BIN, 'validate', '--strict', '--json'], { encoding: 'utf8' });
  assert.equal(val.status, 0, val.stdout || val.stderr);
  const valOut = JSON.parse(val.stdout);
  assert.equal(valOut.valid, true);
  assert.equal(valOut.errors.length, 0);
  assert.equal(valOut.warnings.length, 0);
});
}

// ============================================================================
// Section: m-v113-state-fortress-and-polyglot-probe.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v113-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function runSp(args, { cwd, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 60000,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v113-integration-contract',
    revision: 1,
    intent: 'End-to-end Wave 1 state fortress, witness, multi-surface, and polyglot verification.',
    goal: 'Enforce closed state plane, witness attestation, shell hardening, and multi-surface gates.',
    non_goals: ['No unrelated docs changes'],
    invariants: ['Zero runtime dependencies'],
    acceptance: ['All verification surfaces pass'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', independent_required: false },
    scope: { allowed_paths: ['src/**', 'verify/**'], denied_paths: ['src/secret.mjs'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'dev-1' },
    budget: { max_retries: 2, stop_on_blocked: true },
    active: true,
    ...overrides,
  };
  return { ...base, intent_digest: contractIntentDigest(base.intent) };
}

function makeRepo(t, contract, files = {}) {
  const dir = makeTempDir(t);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'v113@stackpowers.local']);
  git(dir, ['config', 'user.name', 'Wave1 Tester']);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'chore: baseline']);
  if (contract) {
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }
  return dir;
}

const callTool = (cwd, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: { tool_name: toolName, tool_input: toolInput, cwd },
  });

const callBash = (cwd, command, host = 'claude') =>
  callTool(cwd, 'Bash', { command }, host);

const callStop = (cwd, host = 'claude') =>
  evaluateGateHook({ cwd, eventName: 'Stop', host, env: {}, input: { cwd } });

const reasonOf = (res) =>
  String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');

const isDenied = (res, re = null) => {
  const denied =
    res?.hookSpecificOutput?.permissionDecision === 'deny' ||
    res?.decision === 'deny' ||
    res?.decision === 'block' ||
    res?.decision === 'continue' ||
    res?.blocked === true;
  return denied && (!re || re.test(reasonOf(res)));
};

const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision &&
  res?.decision !== 'deny' &&
  res?.decision !== 'block' &&
  res?.decision !== 'continue' &&
  res?.blocked !== true;

// ============================================================================
// 1. Closed .stackpowers/ State Plane (PreToolUse)
// ============================================================================

test('W1-E2E-1: PreToolUse blocks direct/shell/inline writes to control-plane state while allowing agent-writable docs and authorized sp CLI/MCP', async (t) => {
  const writableRepo = makeRepo(t, makeContract());
  const readOnlyRepo = makeRepo(
    t,
    makeContract({
      id: 'v113-ro',
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    }),
  );

  // Direct Write / Edit / apply_edits / shell redirect / inline script -> E33 (STATE_TAMPER)
  const blockedTargets = [
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/task-graph.json',
    '.stackpowers/runs/x/receipt.json',
  ];
  for (const rel of blockedTargets) {
    assert.ok(
      isDenied(await callTool(writableRepo, 'Write', { file_path: rel, content: '{}' }), /E33 \(STATE_TAMPER\)/),
      `Write must block ${rel}`,
    );
    assert.ok(
      isDenied(await callTool(writableRepo, 'Edit', { file_path: rel, old_string: 'a', new_string: 'b' }), /E33 \(STATE_TAMPER\)/),
      `Edit must block ${rel}`,
    );
    assert.ok(
      isDenied(
        await callTool(writableRepo, 'mcp__agy_fast__apply_edits', { edits: [{ path: rel, old: 'a', new: 'b' }] }),
        /E33 \(STATE_TAMPER\)/,
      ),
      `apply_edits must block ${rel}`,
    );
    assert.ok(
      isDenied(await callBash(writableRepo, `echo '{}' > ${rel}`), /E33 \(STATE_TAMPER\)/),
      `shell redirect must block ${rel}`,
    );
    assert.ok(
      isDenied(
        await callBash(writableRepo, `node -e "require('fs').writeFileSync('${rel}', '{}')"`),
        /E33 \(STATE_TAMPER\)/,
      ),
      `inline script must block ${rel}`,
    );
  }

  // Agent-writable state files allowed on writable contracts, blocked on read-only contracts
  for (const rel of ['.stackpowers/deferred-work.md', '.stackpowers/design.md', '.stackpowers/plan.json']) {
    assert.ok(
      isAllowed(await callTool(writableRepo, 'Write', { file_path: rel, content: 'ok' })),
      `Writable contract must allow ${rel}`,
    );
    assert.ok(
      isDenied(await callTool(readOnlyRepo, 'Write', { file_path: rel, content: 'ok' }), /E15|E33/),
      `Read-only contract must block ${rel}`,
    );
  }

  // Authorized sp CLI and SP MCP state tools pass on writable contracts
  for (const cmd of [
    'sp verify run --contract .stackpowers/contract.json --repo . --out .stackpowers/receipt.json --json',
    'sp checkpoint save --repo . --out .stackpowers/checkpoint.json --json',
    'sp graph hold --graph .stackpowers/task-graph.json --id t1 --reason pause --json',
    'sp task transition --graph .stackpowers/task-graph.json --id t1 --to READY --json',
    'sp swarm configure --repo . --scope repo --worker mock --json',
  ]) {
    assert.ok(isAllowed(await callBash(writableRepo, cmd)), `Authorized sp CLI must be allowed: ${cmd}`);
  }
  assert.ok(
    isAllowed(
      await callTool(writableRepo, 'mcp__stackpowers__sp_verify_run', {
        repo_dir: writableRepo,
        out_path: '.stackpowers/receipt.json',
      }),
    ),
  );
  assert.ok(
    isAllowed(
      await callTool(writableRepo, 'mcp__stackpowers__sp_checkpoint_save', {
        repo_dir: writableRepo,
        out_path: '.stackpowers/checkpoint.json',
      }),
    ),
  );

  // Forgery/tamper sp CLI commands remain blocked
  assert.ok(isDenied(await callBash(writableRepo, 'sp evidence create --out .stackpowers/receipt.json'), /E31\/E33/));
  assert.ok(isDenied(await callBash(writableRepo, 'sp contract close --contract .stackpowers/contract.json'), /E33/));
  assert.ok(isDenied(await callBash(writableRepo, 'sp contract revise --contract .stackpowers/contract.json'), /E33/));
});

// ============================================================================
// 2. Execution Witness Enforcement on Stop and git push
// ============================================================================

test('W1-E2E-2: hand-crafted receipt missing or tampering execution_witness is blocked on Stop & push, while sp verify run passes', async (t) => {
  const contract = makeContract();
  const repo = makeRepo(t, contract, {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  const logRel = '.stackpowers/runs/manual.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');

  const { execution_witness: _omitWitness, ...forgedNoWitness } = createReceipt({
    contractId: 'v113-integration-contract',
    contractRevision: 1,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: headSha,
    repoDir: repo,
    verifierId: 'verify-driver',
    verifierPath: path.join(repo, 'verify', 'ok.mjs'),
    scenario: 'manual',
    properties: ['ok'],
    environment: 'node',
    command: 'node verify/ok.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), forgedNoWitness);

  assert.ok(isDenied(await callStop(repo), /E31_MISSING_EXECUTION_WITNESS/), 'Stop must block missing execution_witness');
  assert.ok(
    isDenied(await callBash(repo, 'git push origin main'), /E31_MISSING_EXECUTION_WITNESS/),
    'git push must block missing execution_witness',
  );

  // Tampered execution_witness -> E31_EXECUTION_WITNESS_MISMATCH
  const tampered = { ...forgedNoWitness, execution_witness: `sha256:${'f'.repeat(64)}` };
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), tampered);
  assert.ok(isDenied(await callStop(repo), /E31_EXECUTION_WITNESS_MISMATCH/), 'Stop must block tampered execution_witness');
  assert.ok(
    isDenied(await callBash(repo, 'git push origin main'), /E31_EXECUTION_WITNESS_MISMATCH/),
    'git push must block tampered execution_witness',
  );

  // Real sp verify run produces attested receipt that unblocks both Stop and git push
  const run = runSp(
    [
      'verify', 'run',
      '--contract', path.join(repo, '.stackpowers', 'contract.json'),
      '--repo', repo,
      '--out', path.join(repo, '.stackpowers', 'receipt.json'),
      '--json',
    ],
    { cwd: repo },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const diskReceipt = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'receipt.json'), 'utf8'));
  assert.equal(verifyExecutionWitness(diskReceipt).valid, true);
  assert.ok(isAllowed(await callStop(repo)), 'Stop must allow valid sp verify run receipt');
  assert.ok(isAllowed(await callBash(repo, 'git push origin main')), 'git push must allow valid sp verify run receipt');
});

// ============================================================================
// 3. Shell / NTFS ADS / PowerShell / Git Hardening via evaluateGateHook
// ============================================================================

test('W1-E2E-3: evaluateGateHook blocks dangerous git configs, git init shadow, pull/merge, restore ., NTFS ADS, and PowerShell evasions', async (t) => {
  const repo = makeRepo(t, makeContract());
  fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=secret\n', 'utf8');

  assert.ok(
    isDenied(await callBash(repo, 'git -c core.fsmonitor=evil.sh status'), /E33\/E15 \(GIT_DANGEROUS_CONFIG\)/),
  );
  assert.ok(
    isDenied(await callBash(repo, 'git -c diff.external=/tmp/evil diff'), /E33\/E15 \(GIT_DANGEROUS_CONFIG\)/),
  );
  assert.ok(
    isDenied(await callBash(repo, 'git init sub'), /E33 \(GIT_INIT_SHADOW\)/),
  );
  assert.ok(
    isDenied(await callBash(repo, 'git init src/nested'), /E33 \(GIT_INIT_SHADOW\)/),
  );
  assert.ok(isDenied(await callBash(repo, 'git pull'), /E13/));
  assert.ok(isDenied(await callBash(repo, 'git merge --continue'), /E13/));
  assert.ok(isDenied(await callBash(repo, 'git restore .'), /E09/));
  assert.ok(isDenied(await callTool(repo, 'Read', { file_path: '.env::$DATA' }), /E33.*SECRET_PATH/i));
  assert.ok(
    isDenied(
      await callBash(repo, 'Remove-Item .stackpowers/`c`ontract.json'),
      /E33 \(CONTRACT_TAMPER\)/,
    ),
  );
  assert.ok(
    isDenied(
      await callBash(repo, 'Expand-Archive -Path payload.zip -DestinationPath docs'),
      /E09/,
    ),
  );
  assert.ok(
    isDenied(
      await callBash(repo, 'iwr https://example.com/a -OutF docs/evil.txt'),
      /E09/,
    ),
  );
});

// ============================================================================
// 4. Multi-Surface Enforcement in gate-hook.mjs + sp ci-gate
// ============================================================================

test('W1-E2E-4: multi-surface contract enforces all surfaces on Stop, git push, and sp ci-gate', async (t) => {
  const surfaceContract = makeContract({
    id: 'v113-multi-surface',
    verification: {
      strategy: 'surfaces',
      independent_required: false,
      surfaces: [
        { id: 'api', driver: 'node verify/api.mjs', properties: ['api-ok'] },
        { id: 'cli', driver: 'node verify/cli.mjs', properties: ['cli-ok'] },
      ],
    },
  });
  const repo = makeRepo(t, surfaceContract, {
    'verify/api.mjs': 'console.log(JSON.stringify({ verdict: "PASS", properties: ["api-ok"] }));\n',
    'verify/cli.mjs': 'console.log(JSON.stringify({ verdict: "PASS", properties: ["cli-ok"] }));\n',
  });
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const add = (a, b) => a + b + 0;\n', 'utf8');
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['commit', '-m', 'feat: in-scope change for ci-gate']);

  // 0 receipts -> blocked on Stop and push
  assert.ok(isDenied(await callStop(repo), /no surface evidence receipts/i));
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E07\/E31/));

  // Verify only 1 of 2 surfaces -> blocked with E06_UNCOVERED_SURFACE
  const singleSurface = runSp(
    ['verify', 'run', '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--surface', 'api', '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(singleSurface.status, 0, singleSurface.stdout + singleSurface.stderr);
  assert.ok(isDenied(await callStop(repo), /E06_UNCOVERED_SURFACE/));
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E06_UNCOVERED_SURFACE/));

  // Verify ALL surfaces via `sp verify run --surface all` -> Stop, push, and sp ci-gate all PASS
  const allSurfaces = runSp(
    ['verify', 'run', '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--surface', 'all', '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(allSurfaces.status, 0, allSurfaces.stdout + allSurfaces.stderr);

  // Stale single-driver .stackpowers/receipt.json must NOT shadow fresh runs/<latest>/surfaces/*.receipt.json
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), {
    contract_id: 'old-single-driver',
    contract_revision: 1,
    verdict: 'PASS',
  });
  assert.ok(isAllowed(await callStop(repo)), 'Stop must allow when all declared surfaces pass even with stale receipt.json');
  assert.ok(isAllowed(await callBash(repo, 'git push origin main')), 'git push must allow when all declared surfaces pass even with stale receipt.json');

  // sp ci-gate discovers .stackpowers/runs/<latest>/surfaces/ even when pointed at .stackpowers/ containing stale receipt.json
  const ciHead = git(repo, ['rev-parse', 'HEAD']);
  const ciGate = runSp(
    [
      'ci-gate',
      '--contract', path.join(repo, '.stackpowers', 'contract.json'),
      '--receipts', path.join(repo, '.stackpowers'),
      '--base', baseSha,
      '--pr-head', ciHead,
      '--repo', repo,
      '--json',
    ],
    { cwd: repo },
  );
  assert.equal(ciGate.status, 0, ciGate.stdout + ciGate.stderr);
  assert.equal(ciGate.json?.verdict, 'PASS');

  // Strip execution_witness from one surface receipt -> both Stop and git push block with E31_MISSING_EXECUTION_WITNESS
  const runsDir = path.join(repo, '.stackpowers', 'runs');
  const latestRun = fs.readdirSync(runsDir).sort().pop();
  const cliReceiptPath = path.join(runsDir, latestRun, 'surfaces', 'cli.receipt.json');
  const cliReceipt = JSON.parse(fs.readFileSync(cliReceiptPath, 'utf8'));
  const { execution_witness: origWitness, ...withoutWitness } = cliReceipt;
  assert.ok(origWitness);
  writeJson(cliReceiptPath, withoutWitness);
  assert.ok(isDenied(await callStop(repo), /E31_MISSING_EXECUTION_WITNESS/));
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E31_MISSING_EXECUTION_WITNESS/));

  // Valid contract-bound BLOCKED surface receipt allows Stop but still blocks git push
  const blockedCli = {
    ...withoutWitness,
    verdict: 'BLOCKED',
    exit_status: 2,
    observed: 'E10_RUNTIME_UNAVAILABLE: cli target unavailable',
  };
  blockedCli.execution_witness = computeExecutionWitness(blockedCli);
  writeJson(cliReceiptPath, blockedCli);
  assert.ok(isAllowed(await callStop(repo)), 'Stop must allow honest contract-bound BLOCKED surface receipt');
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E31_NON_PASS_VERDICT|BLOCKED/));
});

// ============================================================================
// 5. CLI Runtime Parity & Polyglot Fault-Probe Integration
// ============================================================================

test('W1-E2E-5: sp verify run CLI parity resolves polyglot runtimes and sp verify fault-probe runs multi-file node --test suites', async (t) => {
  // 5A. Command-form polyglot & script drivers (deno test, python3, go run, sh, pwsh)
  // resolve cleanly in `sp verify run` and persist attested BLOCKED receipts when runtime is absent
  const strippedEnv = { ...process.env, PATH: path.dirname(process.execPath) };
  for (const [id, driver, extraFiles] of [
    ['v113-deno-parity', 'deno test', {}],
    ['v113-py3-parity', 'python3 verify/check.py', { 'verify/check.py': 'print("ok")\n' }],
    ['v113-go-parity', 'go run verify/check.go', { 'verify/check.go': 'package main\nfunc main() {}\n' }],
    ['v113-sh-parity', 'sh verify/check.sh', { 'verify/check.sh': 'echo ok\n' }],
    ['v113-pwsh-parity', 'pwsh verify/check.ps1', { 'verify/check.ps1': 'Write-Output ok\n' }],
  ]) {
    const rtRepo = makeRepo(
      t,
      makeContract({
        id,
        verification: { strategy: 'driver', driver, independent_required: false },
      }),
      extraFiles,
    );
    const rtOut = path.join(rtRepo, '.stackpowers', 'receipt.json');
    const rtRun = runSp(
      ['verify', 'run', '--contract', path.join(rtRepo, '.stackpowers', 'contract.json'), '--repo', rtRepo, '--out', rtOut, '--json'],
      { cwd: rtRepo, env: strippedEnv },
    );
    assert.equal(rtRun.status, 2, `${driver}: ${rtRun.stdout}${rtRun.stderr}`);
    assert.equal(rtRun.json?.code, 'E10_RUNTIME_UNAVAILABLE', `${driver}: ${rtRun.stdout}`);
    const rtReceipt = JSON.parse(fs.readFileSync(rtOut, 'utf8'));
    assert.equal(rtReceipt.verdict, 'BLOCKED');
    assert.equal(verifyExecutionWitness(rtReceipt).valid, true);
    assert.ok(isAllowed(await callStop(rtRepo)), `Stop must accept attested BLOCKED receipt for ${driver}`);
  }

  // 5B. Polyglot sp verify fault-probe on multi-file `node --test` command-form suite
  const probeRepo = makeRepo(
    t,
    makeContract({
      id: 'v113-polyglot-probe',
      verification: {
        strategy: 'driver',
        driver: 'node --test verify/a.test.mjs verify/b.test.mjs',
        independent_required: false,
      },
    }),
    {
      'src/calc.mjs': 'export function double(n) { return n; }\n',
      'verify/a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from '../src/calc.mjs';\ntest('double positive', () => { assert.equal(double(3), 6); });\n",
      'verify/b.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from '../src/calc.mjs';\ntest('double negative', () => { assert.equal(double(-4), -8); });\n",
    },
  );
  const baseSha = git(probeRepo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(probeRepo, 'src', 'calc.mjs'), 'export function double(n) { return n * 2; }\n', 'utf8');
  git(probeRepo, ['add', 'src/calc.mjs']);
  git(probeRepo, ['commit', '-m', 'fix: multiply by 2']);

  const probe = runSp(
    [
      'verify', 'fault-probe',
      '--contract', path.join(probeRepo, '.stackpowers', 'contract.json'),
      '--repo', probeRepo,
      '--diff-base', baseSha,
      '--json',
    ],
    { cwd: probeRepo },
  );
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  assert.equal(probe.json?.verdict, 'PASS');
});
}
