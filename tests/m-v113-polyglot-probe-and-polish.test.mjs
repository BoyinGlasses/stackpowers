import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { detectSurfaceWeakening } from '../tools/lib/diff-core.mjs';
import { inferAllowedPaths } from '../tools/lib/contract/repo-inspect.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { installGitHooks } from '../tools/lib/git-hooks.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';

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
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'playbooks/route-verifier-maintenance.md'), 'utf8'), /sp evidence create/);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'skills/frame-task/SKILL.md'), 'utf8'), /evidence create/);
  assert.match(fs.readFileSync(path.join(ROOT, 'playbooks/create-verifier.md'), 'utf8'), /--driver <script> --runtime pwsh\\?\|sh/);
  assert.match(fs.readFileSync(path.join(ROOT, 'adapters/codex/README.md'), 'utf8'), /SessionStart.*hooks\/session-start\.mjs/);
  assert.match(fs.readFileSync(path.join(ROOT, 'adapters/codex/README.md'), 'utf8'), /four hook definitions/);
  assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /exposing 9 `T0` tools/);
  assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /SessionStart\/PreToolUse\/Stop/);
  assert.match(fs.readFileSync(path.join(ROOT, 'adapters/cursor/README.md'), 'utf8'), /9 deterministic `T0` tools/);
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/release-and-packaging.md'), 'utf8'), /SessionStart, PreToolUse, and Stop/);
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/cli-reference.md'), 'utf8'), /Core JSON Schemas \(`schemas\/`, 10\)/);
  assert.match(fs.readFileSync(path.join(ROOT, 'docs/cli-reference.md'), 'utf8'), /invariants\.schema\.json/);
  assert.match(fs.readFileSync(path.join(ROOT, 'playbooks/route-workflow-eval.md'), 'utf8'), /E01`–`E33/);
  assert.match(fs.readFileSync(path.join(ROOT, 'roles/evaluator.md'), 'utf8'), /E01`–`E33/);
  assert.match(fs.readFileSync(path.join(ROOT, 'skills/orchestrate-program/SKILL.md'), 'utf8'), /sp swarm recover --task <id> --dry-run/);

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
