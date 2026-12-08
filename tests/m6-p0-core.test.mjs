import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mutateProductContent } from '../tools/lib/fault-probe.mjs';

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
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: dir, stdio: 'ignore' });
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
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'task-graph.json'),
      JSON.stringify(
        {
          graph_id: 'dry-graph',
          contract_ref: '.stackpowers/contract.json',
          nodes: [
            {
              id: 't1',
              title: 'Task 1',
              state: 'READY',
              owner: null,
              branch: 'feat/t1',
              worktree: null,
              depends_on: [],
              contract_ref: '.stackpowers/contract.json',
              evidence_ref: null,
              invalidated_by: [],
            },
          ],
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

  // 2. task transition --dry-run does not mutate task-graph.json on disk
  const graphPath = path.join(repo, '.stackpowers', 'task-graph.json');
  const beforeGraph = fs.readFileSync(graphPath, 'utf8');
  const trRes = runSp([
    'task',
    'transition',
    '--graph',
    graphPath,
    '--id',
    't1',
    '--to',
    'RUNNING',
    '--owner',
    'worker-1',
    '--dry-run',
    '--json',
  ]);
  assert.equal(trRes.status, 0, trRes.stdout);
  assert.equal(trRes.json?.dry_run, true);
  assert.equal(fs.readFileSync(graphPath, 'utf8'), beforeGraph);

  // 3. verify run --dry-run does not write receipt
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
