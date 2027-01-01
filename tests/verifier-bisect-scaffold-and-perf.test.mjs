// Consolidated domain test suite: verifier-bisect-scaffold-and-perf.test.mjs
// Merged from: m-v120-verify-scaffold.test.mjs, m-v200-bisect-polluter.test.mjs, m-v200-rc1-verifier-lock.test.mjs, m-v100-wave3-perf.test.mjs, m-v200-dogfood-p0-fixes.test.mjs, m-v200-rc1-git-unavailable.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanupGitFixtureCache, cloneCachedGitRepo, getCachedGitTemplatePath } from './_git-fixture-cache.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { contractIntentDigest } from '../tools/lib/contract/identity.mjs';
import { isExemptStatePath } from '../tools/lib/diff-core.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import {
  findGitMarker,
  isIgnorableUntrackedStateLine,
  probeRepoCleanliness,
  resolveGitHead,
} from '../tools/lib/evidence/git-digest.mjs';
import { collectDiffViolations, resolveGateDiff } from '../tools/lib/gate/diff-checks.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { runDoctor } from '../tools/lib/mcp/repo-context.mjs';
import { MCP_TOOLS } from '../tools/lib/mcp/tools.mjs';
import { computePerfReportDigest, computePerfReportWitness, vetPerfBenchmark } from '../tools/lib/perf-vet.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { diagnoseTrace } from '../tools/lib/trace/diagnose.mjs';
import { bisectPolluter, computeMaxBisectRuns } from '../tools/lib/verifier/bisect-polluter.mjs';
import { runVerifier, runVerifierAsync } from '../tools/lib/verifier/execution.mjs';
import { scaffoldVerifier } from '../tools/lib/verifier/scaffold.mjs';
import { computeExecutionWitness, matchesDeclaredBlockedDriver, verifyExecutionWitness } from '../tools/lib/witness.mjs';
import {
  buildTestArgs,
  buildTestEnv,
  resolveTestConcurrency,
  SKIP_HOST_BIN_PATTERN,
} from '../tools/run-ci-tests.mjs';

// ============================================================================
// Section: m-v120-verify-scaffold.test.mjs
// ============================================================================
{
function makeTempDir(prefix, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(dir) {
  const git = (args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init']);
  git(['config', 'user.email', 'test@stackpowers.local']);
  git(['config', 'user.name', 'Test User']);
  return git;
}

function makeNodeTestRepo(t, { pkgName = 'demo-cli', testScript = 'node --test tests/smoke.test.mjs' } = {}) {
  const repo = makeTempDir('sp-v120-scaffold-', t);
  fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: pkgName, type: 'module', scripts: testScript ? { test: testScript } : {} }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(repo, 'tests', 'smoke.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('smoke passes', () => assert.strictEqual(1 + 1, 2));",
      '',
    ].join('\n'),
    'utf8',
  );
  return repo;
}

test('v1.2.0-2B: validates surface, id, outPath, and repoDir flags with structured exitCode 2 errors', (t) => {
  const repo = makeTempDir('sp-v120-invalid-', t);

  const badSurface = scaffoldVerifier({ repoDir: repo, surface: 'mobile' });
  assert.equal(badSurface.ok, false);
  assert.equal(badSurface.exitCode, 2);
  assert.match(badSurface.error, /surface/i);

  const badId = scaffoldVerifier({ repoDir: repo, surface: 'cli', id: '../Evil ID!' });
  assert.equal(badId.ok, false);
  assert.equal(badId.exitCode, 2);
  assert.match(badId.error, /id/i);

  const emptyId = scaffoldVerifier({ repoDir: repo, surface: 'cli', id: '   ' });
  assert.equal(emptyId.ok, false);
  assert.equal(emptyId.exitCode, 2);

  const missingRepo = scaffoldVerifier({ repoDir: path.join(repo, 'does-not-exist'), surface: 'cli' });
  assert.equal(missingRepo.ok, false);
  assert.equal(missingRepo.exitCode, 2);

  const emptyOut = scaffoldVerifier({ repoDir: repo, surface: 'cli', outPath: '   ' });
  assert.equal(emptyOut.ok, false);
  assert.equal(emptyOut.exitCode, 2);
});

test('v1.2.0-2B: scaffolds across surfaces, supports dryRun, and enforces overwrite protection vs force', (t) => {
  const repo = makeNodeTestRepo(t, { pkgName: 'multi-surface-app' });

  // Dry run writes zero files and returns would_write + preview metadata
  const dry = scaffoldVerifier({ repoDir: repo, surface: 'api', id: 'orders-api', dryRun: true, updateFeatureMap: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.exitCode, 0);
  assert.equal(dry.dry_run, true);
  assert.deepEqual(dry.written_files, []);
  assert.deepEqual(dry.would_write, [
    '.stackpowers/verifiers/orders-api.mjs',
    '.stackpowers/verifiers/orders-api.neg.json',
    '.stackpowers/feature-map.json',
  ]);
  assert.equal(dry.preview.negative_control.expect_fail, true);
  assert.equal(dry.preview.negative_control.mode, 'negative-control');
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers')), false);

  // Real scaffold for cli, api, library, db, ui
  for (const surface of ['cli', 'api', 'library', 'db', 'ui']) {
    const res = scaffoldVerifier({ repoDir: repo, surface });
    assert.equal(res.ok, true, `${surface}: ${res.error}`);
    assert.equal(res.exitCode, 0);
    assert.equal(res.id, `${surface}-verify`);
    assert.equal(res.driver_path, `.stackpowers/verifiers/${surface}-verify.mjs`);
    assert.equal(res.negative_control_path, `.stackpowers/verifiers/${surface}-verify.neg.json`);
    assert.equal(fs.existsSync(res.driver_abs_path), true);
    assert.equal(fs.existsSync(res.negative_control_abs_path), true);
    const neg = JSON.parse(fs.readFileSync(res.negative_control_abs_path, 'utf8'));
    assert.equal(neg.expect_fail, true);
    assert.equal(neg.mode, 'negative-control');
    assert.equal(neg.surface, surface);
  }

  // Overwrite refused without --force
  const clobber = scaffoldVerifier({ repoDir: repo, surface: 'cli' });
  assert.equal(clobber.ok, false);
  assert.equal(clobber.exitCode, 2);
  assert.match(clobber.error, /overwrite|--force/i);

  // Allowed with --force
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verifiers', 'cli-verify.mjs'), '// stale\n', 'utf8');
  const forced = scaffoldVerifier({ repoDir: repo, surface: 'cli', force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.exitCode, 0);
  const refreshed = fs.readFileSync(forced.driver_abs_path, 'utf8');
  assert.doesNotMatch(refreshed, /^\/\/ stale/);
});

test('v1.2.0-2B: runVerifier passes positive and catches negative control end-to-end across cli, api, and library', (t) => {
  const nodeRepo = makeNodeTestRepo(t, { pkgName: 'e2e-node-app' });
  const bareRepo = makeTempDir('sp-v120-bare-', t);

  // 1. Node repo with cli & api surfaces
  for (const [surface, id] of [['cli', 'export-cli'], ['api', 'orders-api']]) {
    const sc = scaffoldVerifier({ repoDir: nodeRepo, surface, id });
    assert.equal(sc.ok, true, sc.error);

    const run = runVerifier({
      repoDir: nodeRepo,
      driverPath: sc.driver_path,
      negativeControlPath: sc.negative_control_path,
    });
    assert.equal(run.ok, true, `${surface} runVerifier failed: ${JSON.stringify(run)}`);
    assert.equal(run.verdict, 'PASS');
    assert.equal(run.exitCode, 0);
    assert.equal(run.negative_control_caught, true);
    assert.deepEqual(run.receipt.properties, [id]);
  }

  // 2. Bare repo (generic stack) with library surface
  const libSc = scaffoldVerifier({ repoDir: bareRepo, surface: 'library', id: 'core-lib' });
  assert.equal(libSc.ok, true, libSc.error);
  assert.equal(libSc.primary_stack, 'generic');

  const libRun = runVerifier({
    repoDir: bareRepo,
    driverPath: libSc.driver_path,
    negativeControlPath: libSc.negative_control_path,
  });
  assert.equal(libRun.ok, true, JSON.stringify(libRun));
  assert.equal(libRun.verdict, 'PASS');
  assert.equal(libRun.negative_control_caught, true);
  assert.deepEqual(libRun.receipt.properties, ['core-lib']);

  // 3. Calibration integrity: a non-failing negative control fixture must NOT be falsely caught
  const badNeg = path.join(bareRepo, '.stackpowers', 'verifiers', 'not-failing.neg.json');
  fs.writeFileSync(badNeg, JSON.stringify({ mode: 'negative-control', expect_fail: false }), 'utf8');
  const uncalibrated = runVerifier({
    repoDir: bareRepo,
    driverPath: libSc.driver_path,
    negativeControlPath: '.stackpowers/verifiers/not-failing.neg.json',
  });
  assert.equal(uncalibrated.negative_control_caught, false);
  assert.notEqual(uncalibrated.verdict, 'PASS');
});

test('v1.2.0-2B: --update-feature-map creates/upserts schema-valid feature-map.json compatible with runVerifier', (t) => {
  const repo = makeNodeTestRepo(t, { pkgName: 'mapped-service' });

  const first = scaffoldVerifier({
    repoDir: repo,
    surface: 'cli',
    id: 'csv-cli',
    updateFeatureMap: true,
  });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.feature_map_path, '.stackpowers/feature-map.json');
  assert.equal(first.feature_map_updated, true);

  const fmPath = path.join(repo, '.stackpowers', 'feature-map.json');
  const fm1 = JSON.parse(fs.readFileSync(fmPath, 'utf8'));
  assert.equal(fm1.version, '1');
  assert.equal(fm1.project, 'mapped-service');
  assert.equal(fm1.features.length, 1);
  assert.equal(fm1.features[0].id, 'csv-cli');
  assert.equal(fm1.features[0].surface, 'cli');
  assert.equal(fm1.features[0].verifier_recipe, 'node .stackpowers/verifiers/csv-cli.mjs');
  assert.equal(fm1.features[0].negative_control, '.stackpowers/verifiers/csv-cli.neg.json');
  assert.ok(Array.isArray(fm1.features[0].watched_paths) && fm1.features[0].watched_paths.length > 0);
  assert.ok(Array.isArray(fm1.features[0].observable_state) && fm1.features[0].observable_state.length > 0);

  // Single-entry feature-map works directly with runVerifier({ featureMap })
  const runMapped = runVerifier({
    repoDir: repo,
    featureMap: fm1,
    featureMapPath: fmPath,
    negativeControlPath: fm1.features[0].negative_control,
  });
  assert.equal(runMapped.ok, true, JSON.stringify(runMapped));
  assert.equal(runMapped.verdict, 'PASS');
  assert.equal(runMapped.negative_control_caught, true);
  assert.deepEqual(runMapped.receipt.properties, ['csv-cli']);

  // Adding a second surface appends without dropping the first
  const second = scaffoldVerifier({
    repoDir: repo,
    surface: 'api',
    id: 'health-api',
    updateFeatureMap: true,
  });
  assert.equal(second.ok, true, second.error);
  const fm2 = JSON.parse(fs.readFileSync(fmPath, 'utf8'));
  assert.deepEqual(fm2.features.map((f) => f.id), ['csv-cli', 'health-api']);

  // Force re-scaffolding an existing id upserts cleanly without creating duplicates
  const updated = scaffoldVerifier({
    repoDir: repo,
    surface: 'api',
    id: 'health-api',
    outPath: '.stackpowers/verifiers/custom-health.mjs',
    updateFeatureMap: true,
    force: true,
  });
  assert.equal(updated.ok, true, updated.error);
  const fm3 = JSON.parse(fs.readFileSync(fmPath, 'utf8'));
  assert.deepEqual(fm3.features.map((f) => f.id), ['csv-cli', 'health-api']);
  assert.equal(fm3.features[1].verifier_recipe, 'node .stackpowers/verifiers/custom-health.mjs');
});

test('v1.2.0-2B: enforces E15 read-only active contract and rejects path escapes or protected paths', (t) => {
  // 1. Read-only contract refusal (E15)
  const roRepo = makeTempDir('sp-v120-ro-', t);
  initGitRepo(roRepo);
  fs.mkdirSync(path.join(roRepo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(roRepo, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'review-only-contract',
      revision: 1,
      endpoint: 'review',
      route: 'review-only',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
      active: true,
    }, null, 2),
    'utf8',
  );

  const roRes = scaffoldVerifier({ repoDir: roRepo, surface: 'cli', id: 'ro-check', updateFeatureMap: true });
  assert.equal(roRes.ok, false);
  assert.equal(roRes.exitCode, 2);
  assert.equal(roRes.code, 'E15_READ_ONLY_CONTRACT');
  assert.equal(fs.existsSync(path.join(roRepo, '.stackpowers', 'verifiers')), false);
  assert.equal(fs.existsSync(path.join(roRepo, '.stackpowers', 'feature-map.json')), false);

  // 2. Path-escape via relative traversal and absolute path outside repo
  const repo = makeTempDir('sp-v120-escape-', t);
  const outsideDir = makeTempDir('sp-v120-outside-', t);

  const relEscape = scaffoldVerifier({ repoDir: repo, surface: 'cli', id: 'esc1', outPath: '../escaped.mjs' });
  assert.equal(relEscape.ok, false);
  assert.equal(relEscape.exitCode, 2);
  assert.match(relEscape.code || '', /E15|E33/);
  assert.equal(fs.existsSync(path.resolve(repo, '../escaped.mjs')), false);

  const absEscapePath = path.join(outsideDir, 'escaped-abs.mjs');
  const absEscape = scaffoldVerifier({ repoDir: repo, surface: 'cli', id: 'esc2', outPath: absEscapePath });
  assert.equal(absEscape.ok, false);
  assert.equal(absEscape.exitCode, 2);
  assert.equal(fs.existsSync(absEscapePath), false);

  // 3. Protected contract.json & sensitive .env refusal
  const contractClobber = scaffoldVerifier({
    repoDir: repo,
    surface: 'cli',
    id: 'bad-contract',
    outPath: '.stackpowers/contract.json',
  });
  assert.equal(contractClobber.ok, false);
  assert.equal(contractClobber.exitCode, 2);

  const envClobber = scaffoldVerifier({
    repoDir: repo,
    surface: 'cli',
    id: 'bad-env',
    outPath: '.env',
  });
  assert.equal(envClobber.ok, false);
  assert.equal(envClobber.exitCode, 2);

  // 4. Symlink / junction inside repo pointing outside repo is rejected
  const linkPath = path.join(repo, 'escape-dir');
  fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  const symEscape = scaffoldVerifier({
    repoDir: repo,
    surface: 'cli',
    id: 'sym-esc',
    outPath: 'escape-dir/pwn.mjs',
  });
  assert.equal(symEscape.ok, false);
  assert.equal(symEscape.exitCode, 2);
  assert.equal(symEscape.code, 'E15_PATH_ESCAPE');
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.mjs')), false);
});

test('v1.2.0-2B: detects polyglot/UI stacks and fails closed on malformed feature-map.json without partial writes', (t) => {
  // Playwright preferred for ui surface when detected
  const uiRepo = makeNodeTestRepo(t, { pkgName: 'web-ui' });
  fs.writeFileSync(path.join(uiRepo, 'playwright.config.mjs'), 'export default {};\n', 'utf8');
  const uiRes = scaffoldVerifier({ repoDir: uiRepo, surface: 'ui', id: 'checkout-ui', dryRun: true });
  assert.equal(uiRes.ok, true);
  assert.equal(uiRes.primary_stack, 'playwright');
  assert.ok(uiRes.detected_stacks.includes('playwright'));

  // Python stack detected from pyproject.toml
  const pyRepo = makeTempDir('sp-v120-py-', t);
  fs.writeFileSync(path.join(pyRepo, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
  const pyRes = scaffoldVerifier({ repoDir: pyRepo, surface: 'library', id: 'py-lib', dryRun: true });
  assert.equal(pyRes.ok, true);
  assert.equal(pyRes.primary_stack, 'python');

  // Malformed feature-map.json fails closed before writing driver or neg fixture
  const badFmRepo = makeTempDir('sp-v120-badfm-', t);
  fs.mkdirSync(path.join(badFmRepo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(badFmRepo, '.stackpowers', 'feature-map.json'), '{not-json', 'utf8');
  const badFm = scaffoldVerifier({ repoDir: badFmRepo, surface: 'cli', id: 'cli-check', updateFeatureMap: true });
  assert.equal(badFm.ok, false);
  assert.equal(badFm.exitCode, 2);
  assert.equal(badFm.code, 'E06_INVALID_FEATURE_MAP');
  assert.equal(fs.existsSync(path.join(badFmRepo, '.stackpowers', 'verifiers', 'cli-check.mjs')), false);
  assert.equal(fs.existsSync(path.join(badFmRepo, '.stackpowers', 'verifiers', 'cli-check.neg.json')), false);
});
}

// ============================================================================
// Section: m-v200-bisect-polluter.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(prefix, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runSp(args, cwd = REPO_ROOT) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout.trim());
  } catch {
    // non-JSON output
  }
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json };
}

function createDiskPollutionSuite(t, { count = 10, polluterIndices = [6], targetAlwaysFails = false } = {}) {
  const repo = makeTempDir('sp-bisect-disk-', t);
  const testsDir = path.join(repo, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const polluterSet = new Set(polluterIndices);

  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(2, '0');
    const isPolluter = polluterSet.has(i);
    const body = isPolluter
      ? [
          "import test from 'node:test';",
          "import fs from 'node:fs';",
          "import path from 'node:path';",
          `test('candidate ${id} writes shared state', () => {`,
          "  const p = path.join(process.cwd(), '.shared-state.json');",
          "  const prev = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : { writers: [] };",
          `  prev.writers.push(${i});`,
          "  fs.writeFileSync(p, JSON.stringify(prev), 'utf8');",
          '});',
          '',
        ].join('\n')
      : [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          `test('candidate ${id} clean', () => { assert.equal(1 + 1, 2); });`,
          '',
        ].join('\n');
    fs.writeFileSync(path.join(testsDir, `t${id}.test.mjs`), body, 'utf8');
  }

  const requiredWriters = polluterIndices.length > 1 ? polluterIndices.length : 1;
  const targetBody = targetAlwaysFails
    ? [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('target fails alone', () => { assert.fail('broken in isolation'); });",
        '',
      ].join('\n')
    : [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "test('target expects clean shared state', () => {",
        "  const p = path.join(process.cwd(), '.shared-state.json');",
        '  let writers = [];',
        '  try {',
        '    if (fs.existsSync(p)) {',
        "      writers = JSON.parse(fs.readFileSync(p, 'utf8')).writers || [];",
        '    }',
        '  } finally {',
        '    fs.rmSync(p, { force: true });',
        '  }',
        `  assert.ok(writers.length < ${requiredWriters}, 'shared state polluted by: ' + writers.join(','));`,
        '});',
        '',
      ].join('\n');
  fs.writeFileSync(path.join(testsDir, 'target.test.mjs'), targetBody, 'utf8');
  return repo;
}

function createInProcessPollutionSuite(t, { count = 12, polluterIndex = 3 } = {}) {
  const repo = makeTempDir('sp-bisect-mem-', t);
  const testsDir = path.join(repo, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  const candidateRelPaths = [];

  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(2, '0');
    const rel = `tests/c${id}.test.mjs`;
    candidateRelPaths.push(rel);
    const body =
      i === polluterIndex
        ? [
            'export function run() {',
            "  globalThis.__SP_SHARED_CACHE__ = 'corrupted';",
            "  process.env.SP_LEAKED_FLAG = '1';",
            '}',
            '',
          ].join('\n')
        : [
            "import assert from 'node:assert/strict';",
            'export function run() {',
            '  assert.equal(2 * 2, 4);',
            '}',
            '',
          ].join('\n');
    fs.writeFileSync(path.join(repo, rel), body, 'utf8');
  }

  fs.writeFileSync(
    path.join(testsDir, 'target.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      'export function run() {',
      '  assert.equal(globalThis.__SP_SHARED_CACHE__, undefined);',
      '  assert.equal(process.env.SP_LEAKED_FLAG, undefined);',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  fs.writeFileSync(
    path.join(repo, 'run-in-process.mjs'),
    [
      "import path from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      'for (const rel of process.argv.slice(2)) {',
      '  const mod = await import(pathToFileURL(path.resolve(rel)).href);',
      '  if (typeof mod.run === "function") await mod.run();',
      '}',
      '',
    ].join('\n'),
    'utf8',
  );

  return { repo, candidateRelPaths };
}

test('m-v200: sp verify bisect-polluter CLI isolates polluter #6 in 10-file suite in O(log N) runs', (t) => {
  const repo = createDiskPollutionSuite(t, { count: 10, polluterIndices: [6] });
  const res = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--repo',
    repo,
    '--json',
  ]);

  assert.equal(res.status, 0, `unexpected failure: ${res.stdout}\n${res.stderr}`);
  assert.ok(res.json, 'expected valid JSON output');
  assert.equal(res.json.ok, true);
  assert.equal(res.json.verdict, 'FOUND');
  assert.equal(res.json.polluter, 'tests/t06.test.mjs');
  assert.equal(res.json.polluter_index, 6);
  assert.equal(res.json.candidate_count, 10);
  assert.equal(res.json.complexity, 'O(log N)');

  const maxAllowed = computeMaxBisectRuns(10); // 2 + ceil(log2(10)) + 1 = 7
  assert.ok(
    res.json.runs_executed <= maxAllowed,
    `expected O(log N) <= ${maxAllowed} runs for N=10, got ${res.json.runs_executed}`,
  );
  assert.ok(res.json.runs_executed < 10, `expected fewer than linear N=10 runs, got ${res.json.runs_executed}`);
});

test('m-v200: bisect-polluter isolates in-process global/env polluter with --candidates and {files} template', (t) => {
  const { repo, candidateRelPaths } = createInProcessPollutionSuite(t, { count: 12, polluterIndex: 3 });

  const res = bisectPolluter({
    target: 'tests/target.test.mjs',
    candidates: candidateRelPaths.join(','),
    cmd: 'node run-in-process.mjs {files}',
    repoDir: repo,
  });

  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.verdict, 'FOUND');
  assert.equal(res.exitCode, 0);
  assert.equal(res.polluter, 'tests/c03.test.mjs');
  assert.equal(res.polluter_index, 3);
  assert.equal(res.candidate_count, 12);

  const maxAllowed = computeMaxBisectRuns(12); // 2 + 4 + 1 = 7
  assert.ok(res.runs_executed <= maxAllowed, `expected <= ${maxAllowed} runs, got ${res.runs_executed}`);
});

test('m-v200: supports --dry-run and classifies TARGET_FAILS_ALONE, NO_POLLUTION, and INCONCLUSIVE', (t) => {
  // 1. Dry run
  const cleanRepo = createDiskPollutionSuite(t, { count: 8, polluterIndices: [] });
  const dry = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--repo',
    cleanRepo,
    '--dry-run',
    '--json',
  ]);
  assert.equal(dry.status, 0);
  assert.equal(dry.json.verdict, 'DRY_RUN');
  assert.equal(dry.json.dry_run, true);
  assert.equal(dry.json.candidate_count, 8);
  assert.equal(dry.json.planned_max_runs, computeMaxBisectRuns(8));
  assert.deepEqual(dry.json.runs, []);
  assert.equal(dry.json.candidates.includes('tests/target.test.mjs'), false);

  // 2. NO_POLLUTION
  const noPoll = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: cleanRepo });
  assert.equal(noPoll.ok, false);
  assert.equal(noPoll.verdict, 'NO_POLLUTION');
  assert.equal(noPoll.exitCode, 1);
  assert.equal(noPoll.runs_executed, 2);

  // 3. TARGET_FAILS_ALONE
  const brokenRepo = createDiskPollutionSuite(t, { count: 8, polluterIndices: [], targetAlwaysFails: true });
  const alone = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: brokenRepo });
  assert.equal(alone.ok, false);
  assert.equal(alone.verdict, 'TARGET_FAILS_ALONE');
  assert.equal(alone.exitCode, 1);
  assert.equal(alone.runs_executed, 1);

  // 4. INCONCLUSIVE (requires BOTH #2 and #6 together; neither single file pollutes alone)
  const multiRepo = createDiskPollutionSuite(t, { count: 8, polluterIndices: [2, 6] });
  const inc = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: multiRepo });
  assert.equal(inc.ok, false);
  assert.equal(inc.verdict, 'INCONCLUSIVE');
  assert.equal(inc.exitCode, 1);
  assert.equal(inc.polluter, null);
});

test('m-v200: rejects shell injection, raw shells, eval flags, and invalid CLI flag combinations', (t) => {
  const repo = createDiskPollutionSuite(t, { count: 4, polluterIndices: [1] });

  for (const badCmd of [
    'node --test; echo pwned',
    'node --test && echo pwned',
    'sh -c node',
    'cmd /c echo hi',
    'pwsh -Command echo hi',
    'node -e process.exit(0)',
    'node --import ./evil.mjs --test',
  ]) {
    const res = bisectPolluter({
      target: 'tests/target.test.mjs',
      dir: 'tests',
      cmd: badCmd,
      repoDir: repo,
    });
    assert.equal(res.ok, false, `expected rejection for cmd: ${badCmd}`);
    assert.equal(res.exitCode, 2, `expected exitCode 2 for cmd: ${badCmd}`);
    assert.equal(res.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `unexpected code for ${badCmd}: ${res.code}`);
  }

  // Missing --target
  const missingTarget = runSp(['verify', 'bisect-polluter', '--dir', 'tests', '--repo', repo, '--json']);
  assert.equal(missingTarget.status, 2);
  assert.equal(missingTarget.json.ok, false);

  // Neither --candidates nor --dir
  const missingPool = runSp(['verify', 'bisect-polluter', '--target', 'tests/target.test.mjs', '--repo', repo, '--json']);
  assert.equal(missingPool.status, 2);
  assert.equal(missingPool.json.ok, false);

  // Both --candidates and --dir
  const bothPool = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--candidates',
    'tests/t00.test.mjs',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(bothPool.status, 2);
  assert.equal(bothPool.json.ok, false);

  // Unknown flag
  const unknownFlag = runSp([
    'verify',
    'bisect-polluter',
    '--target',
    'tests/target.test.mjs',
    '--dir',
    'tests',
    '--bogus',
    '1',
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(unknownFlag.status, 2);
  assert.equal(unknownFlag.json.code, 'E06_UNKNOWN_FLAG');
});
}

// ============================================================================
// Section: m-v200-rc1-verifier-lock.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(prefix, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(prefix, t);
  const git = (args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'rc1@stackpowers.local']);
  git(['config', 'user.name', 'RC1 Verifier']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (Object.keys(files).length === 0) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  }
  git(['add', '-A']);
  git(['commit', '-m', 'chore: init fixture']);
  return dir;
}

function makeActiveContract(overrides = {}) {
  const intent = overrides.intent || 'Verify locked driver contract honestly';
  return {
    id: 'rc1-lock-01',
    revision: 1,
    active: true,
    intent,
    intent_digest: contractIntentDigest(intent),
    goal: 'Enforce declared verification driver and honest fail-closed receipts',
    non_goals: ['Do not substitute verification drivers'],
    invariants: ['Declared driver runs unmodified'],
    acceptance: ['Declared driver exits 0 with PASS'],
    verification: { strategy: 'real-driver', driver: 'verify/real.mjs' },
    scope: { allowed_paths: ['src/**', 'verify/**', 'tests/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
    ...overrides,
  };
}

function runSp(args, cwd = REPO_ROOT) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout.trim());
  } catch {
  }
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json };
}

async function callMcp(name, args, defaultRepo) {
  const res = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { defaultRepo },
  );
  const text = res?.result?.content?.[0]?.text || '{}';
  return { isError: Boolean(res?.result?.isError), payload: JSON.parse(text) };
}

test('F4-P1: active contract verification.driver rejects arbitrary driver override across CLI, MCP, sync, async, and feature-map without execution or receipt clobber', async (t) => {
  const markerName = 'evil-executed.marker';
  const repo = initGitRepo(t, 'sp-rc1-f4-', {
    'verify/real.mjs': 'console.log(JSON.stringify({ verdict: "PASS", observed: "real ok" }));\n',
    'verify/evil.mjs': [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(markerName)}), 'pwned', 'utf8');`,
      'console.log(JSON.stringify({ verdict: "PASS", observed: "fake pass" }));',
      '',
    ].join('\n'),
    'tests/real.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('real unit', () => assert.equal(2 + 2, 4));",
      '',
    ].join('\n'),
  });

  const contract = makeActiveContract({ verification: { strategy: 'real-driver', driver: 'verify/real.mjs' } });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
  const sentinelReceipt = JSON.stringify({ sentinel: 'do-not-clobber' });
  fs.writeFileSync(receiptPath, sentinelReceipt, 'utf8');
  const markerPath = path.join(repo, markerName);

  // 1. Direct sync runVerifier with substituted driver
  const syncBlocked = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/evil.mjs',
    outPath: receiptPath,
  });
  assert.equal(syncBlocked.ok, false);
  assert.equal(syncBlocked.verdict, 'BLOCKED');
  assert.equal(syncBlocked.exitCode, 2);
  assert.equal(syncBlocked.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(syncBlocked.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false, 'evil.mjs must NEVER be executed');
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), sentinelReceipt, 'receipt.json must NEVER be clobbered');

  // 2. Direct async runVerifierAsync with substituted driver
  const asyncBlocked = await runVerifierAsync({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/evil.mjs',
    outPath: receiptPath,
  });
  assert.equal(asyncBlocked.ok, false);
  assert.equal(asyncBlocked.verdict, 'BLOCKED');
  assert.equal(asyncBlocked.exitCode, 2);
  assert.equal(asyncBlocked.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(asyncBlocked.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);

  // 3. CLI sp verify run --driver verify/evil.mjs
  const cliBlocked = runSp([
    'verify', 'run',
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/evil.mjs',
    '--repo', repo,
    '--out', '.stackpowers/receipt.json',
    '--json',
  ], repo);
  assert.equal(cliBlocked.status, 2, cliBlocked.stdout + cliBlocked.stderr);
  assert.equal(cliBlocked.json?.ok, false);
  assert.equal(cliBlocked.json?.verdict, 'BLOCKED');
  assert.equal(cliBlocked.json?.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(cliBlocked.json?.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), sentinelReceipt);

  // 4. MCP sp_verify_run with substituted driver_path -> isError: true
  const mcpBlocked = await callMcp('sp_verify_run', {
    repo_dir: repo,
    driver_path: 'verify/evil.mjs',
    out_path: '.stackpowers/receipt.json',
  }, repo);
  assert.equal(mcpBlocked.isError, true, JSON.stringify(mcpBlocked));
  assert.equal(mcpBlocked.payload.verdict, 'BLOCKED');
  assert.equal(mcpBlocked.payload.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(mcpBlocked.payload.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), sentinelReceipt);

  // 5. Rogue featureMap pointing to evil.mjs against declared contract driver
  const fmBlocked = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    featureMap: { features: [{ id: 'f1', driver: { command: 'verify/evil.mjs', runtime: 'node', args: [] } }] },
    outPath: receiptPath,
  });
  assert.equal(fmBlocked.ok, false);
  assert.equal(fmBlocked.verdict, 'BLOCKED');
  assert.equal(fmBlocked.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(fmBlocked.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);

  // 6. Positive controls: matching driver_path (relative ./ and exact) and no-contract run still PASS
  const mcpAllowed = await callMcp('sp_verify_run', {
    repo_dir: repo,
    driver_path: './verify/real.mjs',
    out_path: '.stackpowers/runs/ok-mcp/receipt.json',
  }, repo);
  assert.equal(mcpAllowed.isError, false, JSON.stringify(mcpAllowed));
  assert.equal(mcpAllowed.payload.verdict, 'PASS');

  const cmdContract = makeActiveContract({ verification: { strategy: 'node-test', driver: 'node --test tests/real.test.mjs' } });
  const cmdMatch = runVerifier({ repoDir: repo, contract: cmdContract, driverPath: 'node --test tests/real.test.mjs' });
  assert.equal(cmdMatch.verdict, 'PASS', JSON.stringify(cmdMatch));
  const cmdMismatch = runVerifier({ repoDir: repo, contract: cmdContract, driverPath: 'verify/evil.mjs' });
  assert.equal(cmdMismatch.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(fs.existsSync(markerPath), false);

  // Without a contract, explicit --driver runs freely
  const adHoc = runVerifier({ repoDir: repo, driverPath: 'verify/real.mjs' });
  assert.equal(adHoc.verdict, 'PASS');
});

test('F5-P1: missing declared verification.driver persists witnessed BLOCKED receipt (E10_DRIVER_UNAVAILABLE) unlocking Stop hook while bogus override stays rejected', async (t) => {
  for (const [label, declaredDriver] of [
    ['plain file', 'verify/missing.mjs'],
    ['node script', 'node verify/missing.mjs'],
    ['node --test file', 'node --test verify/missing.test.mjs'],
  ]) {
    const repo = initGitRepo(t, 'sp-rc1-f5-');
    const contract = makeActiveContract({
      id: `rc1-f5-${label.replace(/\W+/g, '-')}`,
      verification: { strategy: 'real-driver', driver: declaredDriver },
    });
    const contractPath = path.join(repo, '.stackpowers', 'contract.json');
    fs.mkdirSync(path.dirname(contractPath), { recursive: true });
    fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

    // Before running verifier, Stop hook blocks (no receipt yet)
    const beforeStop = await evaluateGateHook({
      host: 'claude',
      eventName: 'Stop',
      cwd: repo,
      input: { hook_event_name: 'Stop', cwd: repo },
    });
    assert.equal(beforeStop.decision, 'block', `${label}: Stop must block before receipt exists`);

    // Running sp verify run against declared missing driver writes witnessed BLOCKED receipt
    const outRel = '.stackpowers/receipt.json';
    const cliRes = runSp([
      'verify', 'run',
      '--contract', '.stackpowers/contract.json',
      '--repo', repo,
      '--out', outRel,
      '--json',
    ], repo);
    assert.equal(cliRes.status, 2, `${label}: ${cliRes.stdout}${cliRes.stderr}`);
    assert.equal(cliRes.json?.ok, false);
    assert.equal(cliRes.json?.verdict, 'BLOCKED');
    assert.equal(cliRes.json?.code, 'E10_DRIVER_UNAVAILABLE');
    assert.equal(cliRes.json?.receipt_valid, true, `${label}: ${JSON.stringify(cliRes.json)}`);
    const absReceipt = path.join(repo, outRel);
    assert.equal(fs.existsSync(absReceipt), true, `${label}: BLOCKED receipt must be written`);

    const receipt = JSON.parse(fs.readFileSync(absReceipt, 'utf8'));
    assert.equal(receipt.verdict, 'BLOCKED');
    assert.equal(receipt.contract_id, contract.id);
    assert.equal(receipt.contract_revision, contract.revision);
    assert.equal(receipt.contract_intent_digest, contract.intent_digest);
    assert.equal(verifyExecutionWitness(receipt).valid, true, `${label}: valid execution_witness required`);
    assert.equal(matchesDeclaredBlockedDriver(receipt, contract, repo), true, `${label}: receipt command=${receipt.command}`);

    // Stop hook now allows honest exit (deadlock resolved!)
    const afterStop = await evaluateGateHook({
      host: 'claude',
      eventName: 'Stop',
      cwd: repo,
      input: { hook_event_name: 'Stop', cwd: repo },
    });
    assert.notEqual(afterStop?.decision, 'block', `${label}: Stop must unlock on witnessed declared-driver BLOCKED receipt: ${JSON.stringify(afterStop)}`);
  }

  // Negative control: undeclared bogus missing --driver NEVER persists a BLOCKED receipt and Stop stays blocked
  const negRepo = initGitRepo(t, 'sp-rc1-f5-neg-', {
    'verify/real.mjs': 'console.log(JSON.stringify({ verdict: "FAIL" })); process.exit(1);\n',
  });
  const negContract = makeActiveContract({
    id: 'rc1-f5-neg-ctrl',
    verification: { strategy: 'real-driver', driver: 'verify/real.mjs' },
  });
  const negContractPath = path.join(negRepo, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(negContractPath), { recursive: true });
  fs.writeFileSync(negContractPath, `${JSON.stringify(negContract, null, 2)}\n`, 'utf8');

  const bogusRes = runSp([
    'verify', 'run',
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/bogus-missing.mjs',
    '--repo', negRepo,
    '--out', '.stackpowers/receipt.json',
    '--json',
  ], negRepo);
  assert.equal(bogusRes.status, 2);
  assert.equal(bogusRes.json?.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(bogusRes.json?.receipt_path, null);
  assert.equal(fs.existsSync(path.join(negRepo, '.stackpowers', 'receipt.json')), false);

  const stillBlocked = await evaluateGateHook({
    host: 'claude',
    eventName: 'Stop',
    cwd: negRepo,
    input: { hook_event_name: 'Stop', cwd: negRepo },
  });
  assert.equal(stillBlocked.decision, 'block', 'Bogus missing --driver must NOT unlock Stop hook');
});

test('F9-P1a: bisect-polluter refuses false candidates[0] blame on residual disk pollution and isolates c2.test.mjs with --reset-cmd', (t) => {
  const makeLeakyDiskRepo = () => {
    const repo = makeTempDir('sp-rc1-bisect-disk-', t);
    const testsDir = path.join(repo, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      const content =
        i === 2
          ? [
              "import test from 'node:test';",
              "import fs from 'node:fs';",
              "import path from 'node:path';",
              "test('c2 leaks dirty.flag on disk', () => {",
              "  fs.writeFileSync(path.join(process.cwd(), 'dirty.flag'), 'leaked', 'utf8');",
              '});',
              '',
            ].join('\n')
          : [
              "import test from 'node:test';",
              "import assert from 'node:assert/strict';",
              `test('c${i} clean', () => assert.equal(1 + 1, 2));`,
              '',
            ].join('\n');
      fs.writeFileSync(path.join(testsDir, `c${i}.test.mjs`), content, 'utf8');
    }
    fs.writeFileSync(
      path.join(testsDir, 'target.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "test('target fails when dirty.flag exists without deleting it', () => {",
        "  assert.equal(fs.existsSync(path.join(process.cwd(), 'dirty.flag')), false, 'dirty.flag persisted on disk');",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'reset.mjs'),
      "import fs from 'node:fs';\nimport path from 'node:path';\nfs.rmSync(path.join(process.cwd(), 'dirty.flag'), { force: true });\n",
      'utf8',
    );
    return repo;
  };

  // 1. Without --reset-cmd: MUST NOT falsely blame candidates[0] (c0.test.mjs)
  const unresetRepo = makeLeakyDiskRepo();
  const blocked = bisectPolluter({
    target: 'tests/target.test.mjs',
    dir: 'tests',
    repoDir: unresetRepo,
  });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.verdict, 'BLOCKED');
  assert.equal(blocked.status, 'UNSUPPORTED_DISK_POLLUTION');
  assert.equal(blocked.code, 'E10_UNSUPPORTED_DISK_POLLUTION');
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.polluter, null, 'must never blame candidates[0]');
  assert.equal(blocked.polluter_index, -1);
  assert.ok(blocked.dirty_paths.includes('dirty.flag'), JSON.stringify(blocked.dirty_paths));

  // 2. With --reset-cmd via CLI: isolates real culprit tests/c2.test.mjs (index 2)
  const resetRepo = makeLeakyDiskRepo();
  const cliIsolated = runSp([
    'verify', 'bisect-polluter',
    '--target', 'tests/target.test.mjs',
    '--dir', 'tests',
    '--reset-cmd', 'node reset.mjs',
    '--repo', resetRepo,
    '--json',
  ], resetRepo);
  assert.equal(cliIsolated.status, 0, cliIsolated.stdout + cliIsolated.stderr);
  assert.equal(cliIsolated.json?.ok, true);
  assert.equal(cliIsolated.json?.verdict, 'FOUND');
  assert.equal(cliIsolated.json?.polluter, 'tests/c2.test.mjs');
  assert.equal(cliIsolated.json?.polluter_index, 2);
  assert.ok(cliIsolated.json.runs_executed <= computeMaxBisectRuns(4));
  assert.equal(fs.existsSync(path.join(resetRepo, 'dirty.flag')), false);

  // 3. External temp-dir pollution without --reset-cmd: STILL refuses to blame candidates[0]
  const extDir = makeTempDir('sp-rc1-ext-flag-', t);
  const extFlag = path.join(extDir, 'ext-dirty.flag');
  const extRepo = makeTempDir('sp-rc1-bisect-ext-', t);
  const extTests = path.join(extRepo, 'tests');
  fs.mkdirSync(extTests, { recursive: true });
  for (let i = 0; i < 4; i++) {
    const body =
      i === 2
        ? `import test from 'node:test'; import fs from 'node:fs'; test('ext leak', () => fs.writeFileSync(${JSON.stringify(extFlag)}, '1'));\n`
        : `import test from 'node:test'; import assert from 'node:assert/strict'; test('ok ${i}', () => assert.ok(true));\n`;
    fs.writeFileSync(path.join(extTests, `c${i}.test.mjs`), body, 'utf8');
  }
  fs.writeFileSync(
    path.join(extTests, 'target.test.mjs'),
    `import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; test('clean ext', () => assert.equal(fs.existsSync(${JSON.stringify(extFlag)}), false));\n`,
    'utf8',
  );
  const extBlocked = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: extRepo });
  assert.equal(extBlocked.ok, false, JSON.stringify(extBlocked));
  assert.equal(extBlocked.verdict, 'BLOCKED');
  assert.equal(extBlocked.status, 'UNSUPPORTED_DISK_POLLUTION');
  assert.equal(extBlocked.polluter, null);

  // 4. Shell injection via --reset-cmd is rejected with E15_SHELL_VERIFIER_FORBIDDEN
  for (const badReset of ['sh -c "rm -f dirty.flag"', 'node -e "process.exit(0)"', 'node reset.mjs && echo pwned']) {
    const rej = bisectPolluter({
      target: 'tests/target.test.mjs',
      dir: 'tests',
      resetCmd: badReset,
      repoDir: resetRepo,
    });
    assert.equal(rej.ok, false);
    assert.equal(rej.exitCode, 2);
    assert.equal(rej.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `${badReset}: ${rej.code}`);
  }
});

test('F9-P1b: scaffold --surface ui fails closed (BLOCKED, E10_UI_RUNNER_UNAVAILABLE) without Playwright and removes expect_fail theater', (t) => {
  const noPwRepo = makeTempDir('sp-rc1-ui-nopw-', t);
  fs.writeFileSync(
    path.join(noPwRepo, 'package.json'),
    JSON.stringify({ name: 'ui-no-pw', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(noPwRepo, 'index.html'), '<h1>Demo</h1>\n', 'utf8');

  const sc = scaffoldVerifier({ repoDir: noPwRepo, surface: 'ui', id: 'checkout-ui' });
  assert.equal(sc.ok, true, JSON.stringify(sc));
  assert.equal(sc.primary_stack, 'ui-unconfigured');

  const source = fs.readFileSync(sc.driver_abs_path, 'utf8');
  assert.doesNotMatch(source, /existsSync\s*\(\s*process\.cwd\(\)\s*\)/, 'must not contain cwd existence theater');
  assert.doesNotMatch(source, /expect_fail/, 'must not contain fake expect_fail theater');

  // Positive invocation without Playwright -> exit 2 BLOCKED E10_UI_RUNNER_UNAVAILABLE (not npm test PASS)
  const pos = spawnSync(process.execPath, [sc.driver_abs_path], { cwd: noPwRepo, encoding: 'utf8' });
  assert.equal(pos.status, 2, pos.stdout + pos.stderr);
  const posJson = JSON.parse(pos.stdout.trim());
  assert.equal(posJson.verdict, 'BLOCKED');
  assert.equal(posJson.code, 'E10_UI_RUNNER_UNAVAILABLE');

  // Negative-control invocation without Playwright -> STILL exit 2 BLOCKED (never fake FAIL)
  const neg = spawnSync(process.execPath, [sc.driver_abs_path, sc.negative_control_abs_path], {
    cwd: noPwRepo,
    encoding: 'utf8',
  });
  assert.equal(neg.status, 2, neg.stdout + neg.stderr);
  const negJson = JSON.parse(neg.stdout.trim());
  assert.equal(negJson.verdict, 'BLOCKED');
  assert.equal(negJson.code, 'E10_UI_RUNNER_UNAVAILABLE');

  // Positive control: repo with real local Playwright CLI entrypoint runs real assertions
  const pwRepo = makeTempDir('sp-rc1-ui-pw-', t);
  fs.writeFileSync(
    path.join(pwRepo, 'package.json'),
    JSON.stringify({ name: 'ui-with-pw', type: 'module', devDependencies: { '@playwright/test': '^1.48.0' } }, null, 2),
    'utf8',
  );
  fs.mkdirSync(path.join(pwRepo, 'node_modules', '@playwright', 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(pwRepo, 'node_modules', '@playwright', 'test', 'cli.js'),
    [
      "const mode = process.env.PW_STUB_MODE || 'pass';",
      "if (process.argv[2] !== 'test') process.exit(2);",
      "if (mode === 'no-tests') { console.error('Error: No tests found'); process.exit(1); }",
      "if (mode === 'fail' || process.env.SP_NEGATIVE_CONTROL_PATH) { console.error('1 failed'); process.exit(1); }",
      "console.log('1 passed');",
      'process.exit(0);',
      '',
    ].join('\n'),
    'utf8',
  );
  const pwSc = scaffoldVerifier({ repoDir: pwRepo, surface: 'ui', id: 'real-ui' });
  assert.equal(pwSc.ok, true);
  assert.equal(pwSc.primary_stack, 'playwright');

  const pwPass = spawnSync(process.execPath, [pwSc.driver_abs_path], { cwd: pwRepo, encoding: 'utf8' });
  assert.equal(pwPass.status, 0, pwPass.stdout + pwPass.stderr);
  assert.equal(JSON.parse(pwPass.stdout.trim()).verdict, 'PASS');

  const pwFail = spawnSync(process.execPath, [pwSc.driver_abs_path], {
    cwd: pwRepo,
    env: { ...process.env, PW_STUB_MODE: 'fail' },
    encoding: 'utf8',
  });
  assert.equal(pwFail.status, 1);
  assert.equal(JSON.parse(pwFail.stdout.trim()).verdict, 'FAIL');

  const pwNoTests = spawnSync(process.execPath, [pwSc.driver_abs_path], {
    cwd: pwRepo,
    env: { ...process.env, PW_STUB_MODE: 'no-tests' },
    encoding: 'utf8',
  });
  assert.equal(pwNoTests.status, 2);
  assert.equal(JSON.parse(pwNoTests.stdout.trim()).verdict, 'INCONCLUSIVE');
});

test('F9-P1c: perf-vet marks unwitnessed reports advisory_only and verifies execution_witness binding against tampering', () => {
  const baseReport = {
    contract_id: 'perf-c1',
    contract_revision: 2,
    artifact_identity: 'deadbeef00000000000000000000000000000000',
    command: 'node bench/run.mjs',
    limiter: 'CPU JSON serializer hot loop',
    prod_config_parity: true,
    component_share: 0.9,
    error_count: 0,
    end_to_end_weight: 0.85,
    work_counter_a: 1000,
    work_counter_b: 1000,
    rounds: [
      { a: 100, b: 50 },
      { a: 102, b: 51 },
      { a: 99, b: 49 },
      { a: 101, b: 50 },
      { a: 100, b: 50 },
    ],
  };

  // 1. Unwitnessed report explicitly carries advisory_only: true, witness_bound: false
  const advisory = vetPerfBenchmark({ report: baseReport });
  assert.equal(advisory.verdict, 'PASS');
  assert.equal(advisory.advisory_only, true);
  assert.equal(advisory.witness_bound, false);
  assert.equal(advisory.evidence_trust, 'advisory_unwitnessed');
  assert.equal(advisory.witness.bound, false);

  // 2. requireWitness=true blocks unwitnessed reports
  const required = vetPerfBenchmark({ report: baseReport, requireWitness: true });
  assert.equal(required.ok, false);
  assert.equal(required.verdict, 'BLOCKED');
  assert.equal(required.exitCode, 2);
  assert.equal(required.code, 'E31_EXECUTION_WITNESS_MISSING');
  assert.equal(required.advisory_only, true);
  assert.equal(required.witness_bound, false);

  // 3. Witnessed report (HMAC key mode) passes as witness_verified, advisory_only: false
  const witnessOpts = { key: 'rc1-secret-witness-key' };
  const witness = computePerfReportWitness(baseReport, witnessOpts);
  assert.match(witness, /^hmac-sha256:[a-f0-9]{64}$/);
  const verified = vetPerfBenchmark({
    report: { ...baseReport, execution_witness: witness },
    witnessOptions: witnessOpts,
  });
  assert.equal(verified.verdict, 'PASS', JSON.stringify(verified));
  assert.equal(verified.advisory_only, false);
  assert.equal(verified.witness_bound, true);
  assert.equal(verified.evidence_trust, 'witness_verified');
  assert.equal(verified.execution_witness, witness);

  // 4. Tampering a sample after signing fails with E31_EXECUTION_WITNESS_MISMATCH
  const tampered = vetPerfBenchmark({
    report: {
      ...baseReport,
      rounds: [{ a: 100, b: 10 }, ...baseReport.rounds.slice(1)],
      execution_witness: witness,
    },
    witnessOptions: witnessOpts,
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.verdict, 'FAIL');
  assert.equal(tampered.advisory_only, true);
  assert.equal(tampered.witness_bound, false);
  assert.ok(tampered.violations.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));

  // 5. Receipt-backed witness accepts digest-bound receipt and rejects unrelated grafted receipt
  const digest = computePerfReportDigest(baseReport);
  const boundReceipt = {
    contract_id: 'perf-c1',
    contract_revision: 2,
    artifact: { identity: baseReport.artifact_identity },
    command: baseReport.command,
    exit_status: 0,
    blob_sha256: digest,
    verdict: 'PASS',
  };
  boundReceipt.execution_witness = computeExecutionWitness(boundReceipt, witnessOpts);
  const fromReceipt = vetPerfBenchmark({ report: baseReport, receipt: boundReceipt, witnessOptions: witnessOpts });
  assert.equal(fromReceipt.verdict, 'PASS', JSON.stringify(fromReceipt));
  assert.equal(fromReceipt.witness_bound, true);
  assert.equal(fromReceipt.advisory_only, false);

  const graftedReceipt = { ...boundReceipt, blob_sha256: 'sha256:' + '0'.repeat(64) };
  graftedReceipt.execution_witness = computeExecutionWitness(graftedReceipt, witnessOpts);
  const graftedRes = vetPerfBenchmark({ report: baseReport, receipt: graftedReceipt, witnessOptions: witnessOpts });
  assert.equal(graftedRes.verdict, 'FAIL');
  assert.equal(graftedRes.witness_bound, false);
  assert.ok(graftedRes.violations.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
});

test('F10-P2: MCP sp_init tool description references .git/info/exclude instead of .gitignore', () => {
  const initTool = MCP_TOOLS.find((tool) => tool.name === 'sp_init');
  assert.ok(initTool, 'sp_init must be registered in MCP_TOOLS');
  assert.match(initTool.description, /\.git\/info\/exclude/);
  assert.doesNotMatch(initTool.description, /\.gitignore/);
});
}

// ============================================================================
// Section: m-v100-wave3-perf.test.mjs
// ============================================================================
{
function makeTmp(t, prefix = 'sp-w3-perf-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

test('cloneCachedGitRepo creates isolated unborn repos with local git config and custom branch', (t) => {
  const a = makeTmp(t, 'sp-w3-unborn-a-');
  const b = makeTmp(t, 'sp-w3-unborn-b-');

  cloneCachedGitRepo(a, { branch: 'feat/x', files: { 'src/a.txt': 'hello\n' } });
  cloneCachedGitRepo(b, { branch: 'main', files: { 'src/b.txt': 'world\n' } });

  assert.equal(fs.readFileSync(path.join(a, 'src', 'a.txt'), 'utf8'), 'hello\n');
  assert.equal(fs.existsSync(path.join(a, 'src', 'b.txt')), false);
  assert.equal(fs.readFileSync(path.join(b, 'src', 'b.txt'), 'utf8'), 'world\n');

  const headA = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: a, encoding: 'utf8' }).trim();
  const headB = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: b, encoding: 'utf8' }).trim();
  assert.equal(headA, 'feat/x');
  assert.equal(headB, 'main');

  const cfg = execFileSync('git', ['config', '--list', '--local'], { cwd: a, encoding: 'utf8' });
  assert.match(cfg, /core\.autocrlf=false/);
  assert.match(cfg, /commit\.gpgsign=false/);
  assert.match(cfg, /gc\.auto=0/);
  assert.match(cfg, /maintenance\.auto=false/);
  assert.match(cfg, /user\.name=Stackpowers Test/);
  assert.match(cfg, /user\.email=test@stackpowers\.local/);
});

test('cloneCachedGitRepo isolates seeded commits, files, and git config from cache and siblings', (t) => {
  const a = makeTmp(t, 'sp-w3-seed-a-');
  const b = makeTmp(t, 'sp-w3-seed-b-');
  const opts = { commitSeed: true, commitMessage: 'chore: seed', files: { 'src/index.mjs': 'export const v = 1;\n' } };

  cloneCachedGitRepo(a, opts);
  cloneCachedGitRepo(b, opts);
  const tpl = getCachedGitTemplatePath(opts);
  const tplHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tpl, encoding: 'utf8' }).trim();
  const headA0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a, encoding: 'utf8' }).trim();
  const headB0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: b, encoding: 'utf8' }).trim();
  assert.equal(headA0, tplHead);
  assert.equal(headB0, tplHead);

  // Mutate clone A working tree, commit history, and local git config.
  fs.writeFileSync(path.join(a, 'src', 'index.mjs'), 'export const v = 999;\n', 'utf8');
  execFileSync('git', ['config', 'user.name', 'Mutated Author'], { cwd: a, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: a, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', 'feat: mutate clone A'], { cwd: a, stdio: 'ignore' });
  const headA1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a, encoding: 'utf8' }).trim();
  assert.notEqual(headA1, tplHead);

  // Sibling clone B and template cache remain untouched.
  assert.equal(fs.readFileSync(path.join(b, 'src', 'index.mjs'), 'utf8'), 'export const v = 1;\n');
  assert.equal(fs.readFileSync(path.join(tpl, 'src', 'index.mjs'), 'utf8'), 'export const v = 1;\n');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: b, encoding: 'utf8' }).trim(), tplHead);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tpl, encoding: 'utf8' }).trim(), tplHead);
  assert.equal(execFileSync('git', ['config', 'user.name'], { cwd: b, encoding: 'utf8' }).trim(), 'Stackpowers Test');
  assert.equal(execFileSync('git', ['config', 'user.name'], { cwd: tpl, encoding: 'utf8' }).trim(), 'Stackpowers Test');
});

test('cloneCachedGitRepo distinguishes commitMessage and blocks path escapes', (t) => {
  const a = makeTmp(t, 'sp-w3-msg-a-');
  const b = makeTmp(t, 'sp-w3-msg-b-');
  cloneCachedGitRepo(a, { commitSeed: true, commitMessage: 'first seed' });
  cloneCachedGitRepo(b, { commitSeed: true, commitMessage: 'second seed' });

  const msgA = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: a, encoding: 'utf8' }).trim();
  const msgB = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: b, encoding: 'utf8' }).trim();
  assert.equal(msgA, 'first seed');
  assert.equal(msgB, 'second seed');

  const escapeDir = makeTmp(t, 'sp-w3-esc-');
  assert.throws(
    () => cloneCachedGitRepo(escapeDir, { files: { '../outside.txt': 'nope' } }),
    /escapes repo root/,
  );
});

test('cleanupGitFixtureCache removes the cached template directory cleanly', () => {
  const tpl = getCachedGitTemplatePath({ commitSeed: false });
  assert.equal(fs.existsSync(tpl), true);
  cleanupGitFixtureCache();
  assert.equal(fs.existsSync(tpl), false);
});

test('resolveTestConcurrency bounds defaults and honors valid SP_TEST_CONCURRENCY', () => {
  assert.equal(resolveTestConcurrency({}, 1), 2);
  assert.equal(resolveTestConcurrency({}, 2), 2);
  assert.equal(resolveTestConcurrency({}, 4), 2);
  assert.equal(resolveTestConcurrency({}, 6), 3);
  assert.equal(resolveTestConcurrency({}, 8), 4);
  assert.equal(resolveTestConcurrency({}, 12), 6);
  assert.equal(resolveTestConcurrency({}, 16), 6);

  assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: '1' }, 16), 1);
  assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: '3' }, 2), 3);
  assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: '6' }, 12), 6);

  for (const bad of ['', '0', '-2', 'abc', '1.5']) {
    assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: bad }, 12), 6, `bad=${bad}`);
  }
});

test('buildTestArgs honors SP_TEST_CONCURRENCY, supports all suite, and preserves Node 20/22 gates', () => {
  const env = { SP_TEST_CONCURRENCY: '1' };
  const args20 = buildTestArgs('unit', { nodeVersion: '20.18.0', env });
  assert.equal(args20[0], '--test');
  assert.equal(args20[1], '--test-concurrency=1');
  assert.equal(args20.some((a) => a.startsWith('--test-skip-pattern')), false);

  const args22 = buildTestArgs('all', { nodeVersion: '22.12.0', env: { SP_TEST_CONCURRENCY: '3' } });
  assert.equal(args22[0], '--test');
  assert.equal(args22[1], '--test-concurrency=3');
  assert.equal(args22[2], `--test-skip-pattern=${SKIP_HOST_BIN_PATTERN}`);
  assert.equal(args22[3], path.join('tests', 'tier5-adversarial.test.mjs'));
  assert.ok(args22.slice(3, 10).includes(path.join('tests', 'release-packaging.test.mjs')));
  assert.ok(args22.some((a) => a.startsWith(path.join('tests', 'e2e') + path.sep)));
  assert.ok(args22.some((a) => a === path.join('tests', 'verifier-bisect-scaffold-and-perf.test.mjs')));

  assert.equal(buildTestEnv(true, {}).SP_CI_SKIP_HOST_BIN, '1');
  assert.equal(buildTestEnv(false, { SP_CI_SKIP_HOST_BIN: '1' }).SP_CI_SKIP_HOST_BIN, undefined);
  assert.throws(() => buildTestArgs('bogus'), /Unknown suite/);
});
}

// ============================================================================
// Section: m-v200-dogfood-p0-fixes.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(t, prefix);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@stackpowers.local']);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
  return dir;
}

function normPath(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
  }
  const n = path.normalize(resolved);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function runSp(args, cwd = process.cwd()) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout || '');
  } catch {
    json = null;
  }
  return { status: proc.status ?? 1, stdout: proc.stdout || '', stderr: proc.stderr || '', json };
}

test('P0-1a: sp init --detect writes to .git/info/exclude (normal & linked worktree) without dirtying tracked .gitignore', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-init-', {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'demo-app', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'tests/app.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  });

  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(initRes.json?.ok, true);
  assert.equal(initRes.json?.gitignore_updated, true);
  assert.equal(normPath(initRes.json?.gitignore_path), normPath(path.join(repo, '.git', 'info', 'exclude')));
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.match(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /\.stackpowers\/runs\//);
  assert.equal(git(repo, ['diff', '--', '.gitignore']), '');

  // Repeat init is idempotent
  const initRes2 = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes2.status, 0, initRes2.stdout + initRes2.stderr);
  assert.equal(initRes2.json?.gitignore_updated, false);
  assert.equal(initRes2.json?.gitignore_status, 'already-present');

  // Linked worktree resolves commondir and uses main .git/info/exclude without dirtying .gitignore
  const wtParent = makeTempDir(t, 'sp-dogfood-wt-');
  const wtDir = path.join(wtParent, 'linked');
  git(repo, ['worktree', 'add', '-b', 'feat/wt', wtDir]);
  t.after(() => {
    try {
      git(repo, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      // ignore cleanup error
    }
  });
  // Reset exclude to prove linked worktree writes to main commondir/info/exclude
  const excludeFile = path.join(repo, '.git', 'info', 'exclude');
  fs.writeFileSync(excludeFile, '# clean\n', 'utf8');
  const wtInit = runSp(['init', '--repo', wtDir, '--json'], wtDir);
  assert.equal(wtInit.status, 0, wtInit.stdout + wtInit.stderr);
  assert.equal(wtInit.json?.gitignore_updated, true);
  assert.equal(normPath(wtInit.json?.gitignore_path), normPath(excludeFile));
  assert.match(fs.readFileSync(excludeFile, 'utf8'), /\.stackpowers\/runs\//);
  assert.equal(git(wtDir, ['diff', '--', '.gitignore']), '');
});

test('P0-1b: untracked .stackpowers/verify/** and verifiers/** never cause false E07 or E09 while backdoor scripts stay blocked', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-verifiers-', {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'demo-app', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'tests/app.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  });

  // 1. init --detect + verify scaffold produce untracked verifiers without dirtying cleanliness
  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const scRes = runSp(['verify', 'scaffold', '--surface', 'cli', '--id', 'smoke-cli', '--repo', repo, '--json'], repo);
  assert.equal(scRes.status, 0, scRes.stdout + scRes.stderr);

  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/verify/node.mjs', repo), true);
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/verifiers/smoke-cli.mjs', repo), true);
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/backdoor.mjs', repo), false);
  assert.equal(isIgnorableUntrackedStateLine(' M .stackpowers/verify/node.mjs', repo), false);
  assert.equal(probeRepoCleanliness(repo).dirty, false);

  const writableContract = { endpoint: 'implement-and-verify', authority: { allow_write: true } };
  assert.equal(isExemptStatePath('.stackpowers/verify/node.mjs', writableContract), true);
  assert.equal(isExemptStatePath('.stackpowers/verifiers/smoke-cli.mjs', writableContract), true);
  assert.equal(isExemptStatePath('.stackpowers/backdoor.mjs', writableContract), false);
  assert.equal(isExemptStatePath('.stackpowers/runs/evil.mjs', writableContract), false);

  // 2. Full contract -> verify run -> scope review -> gate evaluate loop passes cleanly
  const contractInit = runSp([
    'contract', 'init',
    '--prompt', 'Verify app addition',
    '--route', 'bug-fix',
    '--allow-paths', 'src/**',
    '--driver', 'node .stackpowers/verifiers/smoke-cli.mjs',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(contractInit.status, 0, contractInit.stdout + contractInit.stderr);

  const verRes = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', '.stackpowers/contract.json',
    '--driver', '.stackpowers/verifiers/smoke-cli.mjs',
    '--negative-control', '.stackpowers/verifiers/smoke-cli.neg.json',
    '--out', '.stackpowers/runs/dogfood/receipt.json',
    '--json',
  ], repo);
  assert.equal(verRes.status, 0, verRes.stdout + verRes.stderr);
  assert.equal(verRes.json?.verdict, 'PASS');
  assert.equal(verRes.json?.receipt?.artifact?.kind, 'git-commit');

  const scopeRes = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(scopeRes.status, 0, scopeRes.stdout + scopeRes.stderr);
  assert.equal(scopeRes.json?.verdict, 'PASS');
  assert.deepEqual(scopeRes.json?.extra, []);

  const gateRes = runSp([
    'gate', 'evaluate',
    '--contract', '.stackpowers/contract.json',
    '--receipt', '.stackpowers/runs/dogfood/receipt.json',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(gateRes.status, 0, gateRes.stdout + gateRes.stderr);
  assert.equal(gateRes.json?.verdict, 'PASS');
});

test('P0-1c: read-only review contract exempts newly saved contract.json and pre-contract PR commits while catching unauthorized writes', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-ro-', {
    'src/auth.mjs': 'export const check = (u) => Boolean(u);\n',
  });
  git(repo, ['checkout', '-b', 'feat/auth-pr']);
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = (u) => Boolean(u && u.id);\n', 'utf8');
  git(repo, ['add', 'src/auth.mjs']);
  git(repo, ['commit', '-m', 'feat: require user id']);

  const roInit = runSp([
    'contract', 'init',
    '--prompt', 'Review auth PR changes',
    '--endpoint', 'review',
    '--save-readonly',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(roInit.status, 0, roInit.stdout + roInit.stderr);
  const roContractPath = path.join(repo, '.stackpowers', 'contract.json');
  assert.equal(fs.existsSync(roContractPath), true);

  // 1. Default sp scope review under --save-readonly passes (untracked contract.json is exempt)
  const defaultScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(defaultScope.status, 0, defaultScope.stdout + defaultScope.stderr);
  assert.equal(defaultScope.json?.verdict, 'PASS');
  assert.deepEqual(defaultScope.json?.contradictions, []);

  // 2. Inspecting pre-contract PR range (--base main --head HEAD where HEAD === base_sha) does NOT trigger E15
  const prScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(prScope.status, 0, prScope.stdout + prScope.stderr);
  assert.equal(prScope.json?.verdict, 'PASS');
  assert.deepEqual(prScope.json?.contradictions, []);
  assert.ok(prScope.json?.changed_files?.includes('src/auth.mjs'));

  // 3. Negative control A: uncommitted working-tree product edit STILL violates E15 even with --base main --head HEAD
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = () => true;\n', 'utf8');
  const dirtyPrScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(dirtyPrScope.status, 1, dirtyPrScope.stdout + dirtyPrScope.stderr);
  assert.ok(dirtyPrScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
  git(repo, ['checkout', '--', 'src/auth.mjs']);

  // 4. Negative control B: unauthorized state file write under read-only contract STILL violates E15
  const notesPath = path.join(repo, '.stackpowers', 'notes.json');
  fs.writeFileSync(notesPath, '{"rogue":true}\n', 'utf8');
  const notesScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(notesScope.status, 1, notesScope.stdout + notesScope.stderr);
  assert.ok(notesScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
  fs.rmSync(notesPath, { force: true });

  // 5. Negative control C: commit made AFTER contract.base_sha STILL violates E15 with --base main --head HEAD
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = (u) => Boolean(u && u.id && u.role);\n', 'utf8');
  git(repo, ['add', 'src/auth.mjs']);
  git(repo, ['commit', '-m', 'feat: post-contract edit']);
  const postContractScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(postContractScope.status, 1, postContractScope.stdout + postContractScope.stderr);
  assert.ok(postContractScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // 6. Negative control D: tracked modification of .stackpowers/contract.json is NOT exempt under read-only contract
  const roContract = JSON.parse(fs.readFileSync(roContractPath, 'utf8'));
  assert.equal(isExemptStatePath('.stackpowers/contract.json', roContract, { status: 'added', tracked: false }), true);
  assert.equal(isExemptStatePath('.stackpowers/contract.json', roContract, { status: 'modified', tracked: true }), false);
  const tamperedDiff = [
    'diff --git a/.stackpowers/contract.json b/.stackpowers/contract.json',
    '--- a/.stackpowers/contract.json',
    '+++ b/.stackpowers/contract.json',
    '@@ -1 +1 @@',
    '-{"endpoint":"review"}',
    '+{"endpoint":"merged"}',
  ].join('\n');
  const tamperScope = reviewScope({ contract: roContract, diffText: tamperedDiff });
  assert.equal(tamperScope.verdict, 'FAIL');
  assert.ok(tamperScope.contradictions.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
});

test('P0-1d: read-only review contract after sp init --detect exempts untracked starter verifiers while blocking tracked tampering and product edits', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-ro-init-', {
    'package.json': JSON.stringify({ name: 'ro-init-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/auth.mjs': 'export const check = (u) => Boolean(u);\n',
  });
  git(repo, ['checkout', '-b', 'feat/auth-review']);
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = (u) => Boolean(u && u.id);\n', 'utf8');
  git(repo, ['add', 'src/auth.mjs']);
  git(repo, ['commit', '-m', 'feat: check user id']);

  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'verify', 'node.mjs')), true);

  const roInit = runSp([
    'contract', 'init',
    '--prompt', 'Review auth PR',
    '--endpoint', 'review',
    '--save-readonly',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(roInit.status, 0, roInit.stdout + roInit.stderr);

  // 1. Default sp scope review passes with untracked .stackpowers/verify/node.mjs
  const defaultScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(defaultScope.status, 0, defaultScope.stdout + defaultScope.stderr);
  assert.equal(defaultScope.json?.verdict, 'PASS');
  assert.deepEqual(defaultScope.json?.contradictions, []);
  assert.deepEqual(defaultScope.json?.extra, []);

  // 2. --base main --head HEAD PR review passes with untracked .stackpowers/verify/node.mjs
  const prScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(prScope.status, 0, prScope.stdout + prScope.stderr);
  assert.equal(prScope.json?.verdict, 'PASS');
  assert.deepEqual(prScope.json?.contradictions, []);
  assert.deepEqual(prScope.json?.extra, []);

  // 3. Unit & negative control: tracked modification to verifier is NOT exempt under read-only contract
  const roContract = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'contract.json'), 'utf8'));
  assert.equal(isExemptStatePath('.stackpowers/verify/node.mjs', roContract, { status: 'added', tracked: false }), true);
  assert.equal(isExemptStatePath('.stackpowers/verifiers/custom.mjs', roContract, { status: 'added', tracked: false }), true);
  assert.equal(isExemptStatePath('.stackpowers/verify/node.mjs', roContract, { status: 'modified', tracked: true }), false);
  const verifierTamperDiff = [
    'diff --git a/.stackpowers/verify/node.mjs b/.stackpowers/verify/node.mjs',
    '--- a/.stackpowers/verify/node.mjs',
    '+++ b/.stackpowers/verify/node.mjs',
    '@@ -1 +1 @@',
    '-process.exit(1);',
    '+process.exit(0);',
  ].join('\n');
  const tamperRes = reviewScope({ contract: roContract, diffText: verifierTamperDiff });
  assert.equal(tamperRes.verdict, 'FAIL');
  assert.ok(tamperRes.contradictions.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // 4. Negative control: uncommitted product edit STILL fails E15
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = () => true;\n', 'utf8');
  const dirtyScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(dirtyScope.status, 1, dirtyScope.stdout + dirtyScope.stderr);
  assert.ok(dirtyScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
});

test('P0-2: sp verify run --repo <dir> --out <relPath> resolves relative --out against --repo from external cwd', async (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-out-', {
    'verify/ok.mjs': "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'ok' }) + '\\n');\n",
  });
  const outsideCwd = makeTempDir(t, 'sp-dogfood-outside-cwd-');
  const contractInit = runSp([
    'contract', 'init',
    '--prompt', 'Verify external out resolution',
    '--route', 'bug-fix',
    '--allow-paths', 'src/**',
    '--driver', 'verify/ok.mjs',
    '--repo', repo,
    '--json',
  ], outsideCwd);
  assert.equal(contractInit.status, 0, contractInit.stdout + contractInit.stderr);

  const relOut = '.stackpowers/runs/ext-out/receipt.json';
  const verCli = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/ok.mjs',
    '--out', relOut,
    '--json',
  ], outsideCwd);
  assert.equal(verCli.status, 0, verCli.stdout + verCli.stderr);
  assert.equal(verCli.json?.verdict, 'PASS');
  const expectedAbs = path.join(repo, relOut);
  assert.equal(normPath(verCli.json?.receipt_path), normPath(expectedAbs));
  assert.equal(fs.existsSync(expectedAbs), true);
  assert.equal(fs.existsSync(path.join(outsideCwd, relOut)), false);

  // Direct JS runVerifier & runVerifierAsync also resolve relative outPath against repoDir
  const relOutSync = '.stackpowers/runs/js-sync/receipt.json';
  const prevCwd = process.cwd();
  process.chdir(outsideCwd);
  try {
    const dryRes = runVerifier({ repoDir: repo, driverPath: 'verify/ok.mjs', outPath: relOutSync, dryRun: true });
    assert.equal(dryRes.ok, true, JSON.stringify(dryRes));
    assert.equal(normPath(dryRes.would_write), normPath(path.join(repo, relOutSync)));

    const syncRes = runVerifier({ repoDir: repo, driverPath: 'verify/ok.mjs', outPath: relOutSync });
    assert.equal(syncRes.ok, true, JSON.stringify(syncRes));
    assert.equal(fs.existsSync(path.join(repo, relOutSync)), true);

    const relOutAsync = '.stackpowers/runs/js-async/receipt.json';
    const asyncRes = await runVerifierAsync({ repoDir: repo, driverPath: 'verify/ok.mjs', outPath: relOutAsync });
    assert.equal(asyncRes.ok, true, JSON.stringify(asyncRes));
    assert.equal(fs.existsSync(path.join(repo, relOutAsync)), true);
  } finally {
    process.chdir(prevCwd);
  }

  // Negative control: relative escape outside .stackpowers/ STILL fails E33_OUT_PATH_FORBIDDEN
  const badOut = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/ok.mjs',
    '--out', 'README.md',
    '--json',
  ], outsideCwd);
  assert.equal(badOut.status, 2, badOut.stdout + badOut.stderr);
  assert.equal(badOut.json?.code, 'E33_OUT_PATH_FORBIDDEN');
});

test('P0-3: verify_run records non-zero wall-clock duration_ms in both sync and async paths for sp trace diagnose', async (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-dur-', {
    'verify/slow.mjs': [
      'const end = Date.now() + 35;',
      'while (Date.now() < end) {}',
      "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'slept 35ms' }) + '\\n');",
      '',
    ].join('\n'),
  });

  const syncRes = runVerifier({ repoDir: repo, driverPath: 'verify/slow.mjs' });
  assert.equal(syncRes.ok, true, JSON.stringify(syncRes));

  const asyncRes = await runVerifierAsync({ repoDir: repo, driverPath: 'verify/slow.mjs' });
  assert.equal(asyncRes.ok, true, JSON.stringify(asyncRes));

  const diag = diagnoseTrace({ repoDir: repo });
  assert.equal(diag.ok, true, JSON.stringify(diag));
  assert.equal(diag.verifier_bottlenecks.by_type.verify_run.count, 2);
  assert.ok(diag.verifier_bottlenecks.p50_ms >= 15, `Expected p50_ms >= 15, got ${diag.verifier_bottlenecks.p50_ms}`);
  assert.ok(diag.verifier_bottlenecks.p95_ms >= 15, `Expected p95_ms >= 15, got ${diag.verifier_bottlenecks.p95_ms}`);
  assert.ok(diag.verifier_bottlenecks.max_ms >= 15, `Expected max_ms >= 15, got ${diag.verifier_bottlenecks.max_ms}`);
});

test('P0-4: starter & scaffolded npm drivers emit zero Node DEP0190 warnings and UI scaffold watches index.html', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-dep0190-', {
    'package.json': JSON.stringify({
      name: 'dep0190-demo',
      type: 'module',
      scripts: { test: 'node -e "process.exit(0)"' },
    }, null, 2),
    'index.html': '<!doctype html><html><body><h1>Demo</h1></body></html>\n',
  });

  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const starterDriver = path.join(repo, '.stackpowers', 'verify', 'node.mjs');
  const starterProc = spawnSync(process.execPath, [starterDriver], { cwd: repo, encoding: 'utf8' });
  assert.equal(starterProc.status, 0, starterProc.stdout + starterProc.stderr);
  assert.doesNotMatch(starterProc.stderr, /DEP0190|DeprecationWarning/i);
  assert.equal(JSON.parse(starterProc.stdout.trim()).verdict, 'PASS');

  const cliScaffold = scaffoldVerifier({
    repoDir: repo,
    surface: 'cli',
    id: 'smoke-cli',
  });
  assert.equal(cliScaffold.ok, true, JSON.stringify(cliScaffold));
  const cliProc = spawnSync(process.execPath, [cliScaffold.driver_abs_path], { cwd: repo, encoding: 'utf8' });
  assert.equal(cliProc.status, 0, cliProc.stdout + cliProc.stderr);
  assert.doesNotMatch(cliProc.stderr, /DEP0190|DeprecationWarning/i);
  assert.equal(JSON.parse(cliProc.stdout.trim()).verdict, 'PASS');

  const uiScaffold = scaffoldVerifier({
    repoDir: repo,
    surface: 'ui',
    id: 'home-ui',
    updateFeatureMap: true,
  });
  assert.equal(uiScaffold.ok, true, JSON.stringify(uiScaffold));
  const fm = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'feature-map.json'), 'utf8'));
  assert.ok(fm.features[0].watched_paths.includes('index.html'), JSON.stringify(fm.features[0].watched_paths));

  const scaffoldProc = spawnSync(process.execPath, [uiScaffold.driver_abs_path], { cwd: repo, encoding: 'utf8' });
  assert.equal(scaffoldProc.status, 2, scaffoldProc.stdout + scaffoldProc.stderr);
  assert.doesNotMatch(scaffoldProc.stderr, /DEP0190|DeprecationWarning/i);
  const uiOut = JSON.parse(scaffoldProc.stdout.trim());
  assert.equal(uiOut.verdict, 'BLOCKED');
  assert.equal(uiOut.code, 'E10_UI_RUNNER_UNAVAILABLE');
});
}

// ============================================================================
// Section: m-v200-rc1-git-unavailable.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const SP_BIN = path.join(ROOT, 'bin', 'sp.mjs');

function buildEnvWithoutGit(emptyDir) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path') continue;
    env[k] = v;
  }
  env.PATH = emptyDir;
  env.SP_DISABLE_PROBE_CACHE = '1';
  return env;
}

async function withStrippedGitPath(emptyDir, fn) {
  const saved = [];
  for (const k of Object.keys(process.env)) {
    if (k.toLowerCase() === 'path') {
      saved.push([k, process.env[k]]);
      delete process.env[k];
    }
  }
  const prevCacheFlag = process.env.SP_DISABLE_PROBE_CACHE;
  process.env.PATH = emptyDir;
  process.env.SP_DISABLE_PROBE_CACHE = '1';
  try {
    return await fn();
  } finally {
    delete process.env.PATH;
    for (const [k, v] of saved) process.env[k] = v;
    if (prevCacheFlag === undefined) delete process.env.SP_DISABLE_PROBE_CACHE;
    else process.env.SP_DISABLE_PROBE_CACHE = prevCacheFlag;
  }
}

function runSp(args, { cwd = ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20000,
  });
  let json = null;
  try {
    json = JSON.parse(String(res.stdout || '').trim());
  } catch {
  }
  return { ...res, json };
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function writeOkDriver(dir) {
  const verifyDir = path.join(dir, 'verify');
  fs.mkdirSync(verifyDir, { recursive: true });
  const driverPath = path.join(verifyDir, 'ok.mjs');
  fs.writeFileSync(
    driverPath,
    'console.log(JSON.stringify({ verdict: "PASS", properties: ["f1"] }));\n',
    'utf8',
  );
  return driverPath;
}

function initContractInRepo(repoDir) {
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const init = runSp(
    [
      'contract',
      'init',
      '--prompt',
      'Implement src/app.mjs helper',
      '--repo',
      repoDir,
      '--endpoint',
      'implement-and-verify',
      '--allow-paths',
      'src/**',
      '--denied-paths',
      'secret/**',
      '--driver',
      'verify/ok.mjs',
      '--out',
      contractPath,
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(init.status, 0, `contract init failed: ${init.stdout} ${init.stderr}`);
  assert.equal(init.json?.saved, true, `contract init did not save: ${init.stdout}`);
  return {
    contractPath,
    contract: JSON.parse(fs.readFileSync(contractPath, 'utf8')),
  };
}

function createTempGitRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-git-repo-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'rc1@example.com']);
  git(repo, ['config', 'user.name', 'RC1 Tester']);
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'packages', 'app', 'index.mjs'), 'export const sub = true;\n', 'utf8');
  writeOkDriver(repo);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'chore: initial commit']);
  return repo;
}

function createEmptyBinDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-nogit-bin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const probe = spawnSync('git', ['--version'], {
    env: buildEnvWithoutGit(dir),
    encoding: 'utf8',
    shell: false,
  });
  assert.ok(probe.error && probe.error.code === 'ENOENT', 'stripped PATH must make git unavailable (ENOENT)');
  return dir;
}

test('F3-P0: git-digest distinguishes .git dir, worktree file, subdir, and non-git dir when git is missing', async (t) => {
  const emptyBin = createEmptyBinDir(t);
  const repo = createTempGitRepo(t);
  const worktreeParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-wt-parent-'));
  t.after(() => fs.rmSync(worktreeParent, { recursive: true, force: true }));
  const worktree = path.join(worktreeParent, 'wt');
  git(repo, ['worktree', 'add', '-b', 'wt-branch', worktree]);

  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-nongit-'));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));

  const repoSubdir = path.join(repo, 'packages', 'app');
  const wtSubdir = path.join(worktree, 'packages', 'app');

  // With git available, baseline works.
  assert.match(resolveGitHead(repo) || '', /^[0-9a-f]{40,64}$/i);
  assert.equal(probeRepoCleanliness(repo).gitUnavailable, false);
  assert.equal(probeRepoCleanliness(worktree).isGitRepo, true);
  assert.equal(probeRepoCleanliness(worktree).gitUnavailable, false);

  await withStrippedGitPath(emptyBin, () => {
    assert.equal(findGitMarker(repo)?.kind, 'directory');
    assert.equal(findGitMarker(repoSubdir)?.kind, 'directory');
    assert.equal(findGitMarker(worktree)?.kind, 'worktree');
    assert.equal(findGitMarker(wtSubdir)?.kind, 'worktree');
    assert.equal(findGitMarker(nonGitDir), null);

    // Must NOT read .git/HEAD from disk when git binary is missing.
    assert.equal(resolveGitHead(repo), null);
    assert.equal(resolveGitHead(worktree), null);

    for (const target of [repo, repoSubdir, worktree, wtSubdir]) {
      const state = probeRepoCleanliness(target);
      assert.equal(state.isGitRepo, true, `expected isGitRepo=true for ${target}`);
      assert.equal(state.gitUnavailable, true, `expected gitUnavailable=true for ${target}`);
      assert.equal(state.code, 'E10_GIT_UNAVAILABLE');
      assert.equal(state.dirty, null);
      assert.match(String(state.error || ''), /E10_GIT_UNAVAILABLE/);
    }

    const nonGitState = probeRepoCleanliness(nonGitDir);
    assert.equal(nonGitState.isGitRepo, false);
    assert.equal(nonGitState.gitUnavailable, false);
    assert.equal(nonGitState.dirty, false);
  });
});

test('F3-P0: CLI scope review, verify run, gate evaluate, and doctor fail closed (exit 2 BLOCKED E10_GIT_UNAVAILABLE) with denied secret leak', (t) => {
  const emptyBin = createEmptyBinDir(t);
  const noGitEnv = buildEnvWithoutGit(emptyBin);
  const repo = createTempGitRepo(t);
  const { contractPath } = initContractInRepo(repo);

  // Produce a legitimate clean PASS receipt while git IS available.
  const preVerify = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(preVerify.status, 0, `baseline verify failed: ${preVerify.stdout} ${preVerify.stderr}`);
  assert.equal(preVerify.json?.verdict, 'PASS');
  assert.equal(preVerify.json?.receipt?.artifact?.kind, 'git-commit');

  // Now create an untracked/modified file violating denied_paths: ["secret/**"].
  fs.mkdirSync(path.join(repo, 'secret'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'secret', 'leak.txt'), 'TOP_SECRET=1\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8');

  // 1. sp scope review -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE (NEVER exit 0 PASS).
  const scopeRes = runSp(
    ['scope', 'review', '--contract', contractPath, '--repo', repo, '--json'],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(scopeRes.status, 2, `scope review must exit 2: ${scopeRes.stdout} ${scopeRes.stderr}`);
  assert.equal(scopeRes.json?.ok, false);
  assert.equal(scopeRes.json?.verdict, 'BLOCKED');
  assert.equal(scopeRes.json?.exitCode, 2);
  assert.equal(scopeRes.json?.code, 'E10_GIT_UNAVAILABLE');

  // 2. sp verify run -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE; receipt must NOT be clean git-commit PASS.
  const verifyOut = path.join(repo, '.stackpowers', 'receipt-nogit.json');
  const verifyRes = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--out',
      verifyOut,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(verifyRes.status, 2, `verify run must exit 2: ${verifyRes.stdout} ${verifyRes.stderr}`);
  assert.equal(verifyRes.json?.ok, false);
  assert.equal(verifyRes.json?.verdict, 'BLOCKED');
  assert.equal(verifyRes.json?.exitCode, 2);
  assert.equal(verifyRes.json?.code, 'E10_GIT_UNAVAILABLE');
  const writtenReceipt = JSON.parse(fs.readFileSync(verifyOut, 'utf8'));
  assert.equal(writtenReceipt.verdict, 'BLOCKED');
  assert.equal(writtenReceipt.artifact.kind, 'working-tree');
  assert.match(writtenReceipt.observed, /E10_GIT_UNAVAILABLE/);

  // 3. sp gate evaluate on pre-existing PASS receipt -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE (NEVER PASS).
  const gatePassReceiptRes = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      '.stackpowers/receipt.json',
      '--repo',
      repo,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(gatePassReceiptRes.status, 2, `gate evaluate must exit 2: ${gatePassReceiptRes.stdout} ${gatePassReceiptRes.stderr}`);
  assert.equal(gatePassReceiptRes.json?.verdict, 'BLOCKED');
  assert.equal(gatePassReceiptRes.json?.exitCode, 2);
  assert.equal(gatePassReceiptRes.json?.code, 'E10_GIT_UNAVAILABLE');
  assert.ok(gatePassReceiptRes.json?.violations?.some((v) => v.code === 'E10_GIT_UNAVAILABLE'));

  // 4. sp gate evaluate on the BLOCKED receipt -> still exit 2, BLOCKED, E10_GIT_UNAVAILABLE.
  const gateBlockedReceiptRes = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      verifyOut,
      '--repo',
      repo,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(gateBlockedReceiptRes.status, 2);
  assert.equal(gateBlockedReceiptRes.json?.verdict, 'BLOCKED');
  assert.equal(gateBlockedReceiptRes.json?.code, 'E10_GIT_UNAVAILABLE');

  // 5. sp doctor -> exit 2, BLOCKED, E10_GIT_UNAVAILABLE.
  const doctorRes = runSp(['doctor', '--repo', repo, '--json'], { cwd: ROOT, env: noGitEnv });
  assert.equal(doctorRes.status, 2, `doctor must exit 2: ${doctorRes.stdout} ${doctorRes.stderr}`);
  assert.equal(doctorRes.json?.ok, false);
  assert.equal(doctorRes.json?.verdict, 'BLOCKED');
  assert.equal(doctorRes.json?.code, 'E10_GIT_UNAVAILABLE');
});

test('F3-P0: git worktree (.git file) and nested subdirectory fail closed when git is missing', (t) => {
  const emptyBin = createEmptyBinDir(t);
  const noGitEnv = buildEnvWithoutGit(emptyBin);
  const repo = createTempGitRepo(t);
  const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-wt-cli-'));
  t.after(() => fs.rmSync(wtParent, { recursive: true, force: true }));
  const worktree = path.join(wtParent, 'wt');
  git(repo, ['worktree', 'add', '-b', 'wt-check', worktree]);

  assert.equal(fs.lstatSync(path.join(worktree, '.git')).isFile(), true);
  const { contractPath } = initContractInRepo(worktree);

  const preVerify = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      worktree,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(preVerify.status, 0);

  fs.mkdirSync(path.join(worktree, 'secret'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'secret', 'leak.txt'), 'secret-in-worktree\n', 'utf8');

  const subdir = path.join(worktree, 'packages', 'app');

  for (const target of [worktree, subdir]) {
    const scopeRes = runSp(
      ['scope', 'review', '--contract', contractPath, '--repo', target, '--json'],
      { cwd: ROOT, env: noGitEnv },
    );
    assert.equal(scopeRes.status, 2, `worktree scope review failed closed for ${target}: ${scopeRes.stdout}`);
    assert.equal(scopeRes.json?.verdict, 'BLOCKED');
    assert.equal(scopeRes.json?.code, 'E10_GIT_UNAVAILABLE');

    const verifyRes = runSp(
      [
        'verify',
        'run',
        '--contract',
        contractPath,
        '--driver',
        path.join(worktree, 'verify', 'ok.mjs'),
        '--repo',
        target,
        '--json',
      ],
      { cwd: ROOT, env: noGitEnv },
    );
    assert.equal(verifyRes.status, 2, `worktree verify run failed closed for ${target}: ${verifyRes.stdout}`);
    assert.equal(verifyRes.json?.verdict, 'BLOCKED');
    assert.equal(verifyRes.json?.code, 'E10_GIT_UNAVAILABLE');

    const gateRes = runSp(
      [
        'gate',
        'evaluate',
        '--contract',
        contractPath,
        '--receipt',
        path.join(worktree, '.stackpowers', 'receipt.json'),
        '--repo',
        target,
        '--base-dir',
        worktree,
        '--json',
      ],
      { cwd: ROOT, env: noGitEnv },
    );
    assert.equal(gateRes.status, 2, `worktree gate evaluate failed closed for ${target}: ${gateRes.stdout}`);
    assert.equal(gateRes.json?.verdict, 'BLOCKED');
    assert.equal(gateRes.json?.code, 'E10_GIT_UNAVAILABLE');

    const docRes = runSp(['doctor', '--repo', target, '--json'], { cwd: ROOT, env: noGitEnv });
    assert.equal(docRes.status, 2, `worktree doctor failed closed for ${target}: ${docRes.stdout}`);
    assert.equal(docRes.json?.verdict, 'BLOCKED');
    assert.equal(docRes.json?.code, 'E10_GIT_UNAVAILABLE');
  }
});

test('F3-P0: direct library and MCP APIs propagate E10_GIT_UNAVAILABLE fail-closed', async (t) => {
  const emptyBin = createEmptyBinDir(t);
  const repo = createTempGitRepo(t);
  const { contractPath, contract } = initContractInRepo(repo);

  const preVerify = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      repo,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT },
  );
  assert.equal(preVerify.status, 0);
  const receipt = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'receipt.json'), 'utf8'));

  await withStrippedGitPath(emptyBin, async () => {
    const scope = reviewScope({ contract, repoDir: repo });
    assert.equal(scope.ok, false);
    assert.equal(scope.verdict, 'BLOCKED');
    assert.equal(scope.exitCode, 2);
    assert.equal(scope.code, 'E10_GIT_UNAVAILABLE');

    const diffAuto = resolveGateDiff({ repoDir: repo, baseDir: repo, contract, receipt });
    assert.equal(diffAuto.ok, false);
    assert.equal(diffAuto.verdict, 'BLOCKED');
    assert.equal(diffAuto.exitCode, 2);
    assert.equal(diffAuto.code, 'E10_GIT_UNAVAILABLE');

    const diffExplicit = resolveGateDiff({ diffBase: 'HEAD~1', repoDir: repo, baseDir: repo, contract, receipt });
    assert.equal(diffExplicit.ok, false);
    assert.equal(diffExplicit.verdict, 'BLOCKED');
    assert.equal(diffExplicit.exitCode, 2);
    assert.equal(diffExplicit.code, 'E10_GIT_UNAVAILABLE');

    const collected = collectDiffViolations(diffAuto, {
      contract,
      receipt,
      gateChangeApprovedBy: null,
      contractOwners: new Set(),
      receiptActor: receipt.actor,
    });
    assert.ok(collected.some((v) => v.code === 'E10_GIT_UNAVAILABLE'));

    const fresh = checkFreshness({ receipt, contract, repoDir: repo });
    assert.equal(fresh.fresh, false);
    assert.equal(fresh.gitUnavailable, true);
    assert.equal(fresh.code, 'E10_GIT_UNAVAILABLE');

    const gate = evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo });
    assert.equal(gate.verdict, 'BLOCKED');
    assert.equal(gate.exitCode, 2);
    assert.equal(gate.code, 'E10_GIT_UNAVAILABLE');
    assert.ok(gate.violations.some((v) => v.code === 'E10_GIT_UNAVAILABLE'));

    const doctor = runDoctor({ repoDir: repo, pluginRoot: ROOT });
    assert.equal(doctor.ok, false);
    assert.equal(doctor.verdict, 'BLOCKED');
    assert.equal(doctor.exitCode, 2);
    assert.equal(doctor.code, 'E10_GIT_UNAVAILABLE');

    const mcpDoc = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sp_doctor', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    assert.equal(mcpDoc.result.isError, true);
    const mcpDocPayload = JSON.parse(mcpDoc.result.content[0].text);
    assert.equal(mcpDocPayload.verdict, 'BLOCKED');
    assert.equal(mcpDocPayload.code, 'E10_GIT_UNAVAILABLE');

    const mcpScope = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'sp_scope_review', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    const mcpScopePayload = JSON.parse(mcpScope.result.content[0].text);
    assert.equal(mcpScopePayload.verdict, 'BLOCKED');
    assert.equal(mcpScopePayload.exitCode, 2);
    assert.equal(mcpScopePayload.code, 'E10_GIT_UNAVAILABLE');

    const mcpGate = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sp_gate_evaluate', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    const mcpGatePayload = JSON.parse(mcpGate.result.content[0].text);
    assert.equal(mcpGatePayload.verdict, 'BLOCKED');
    assert.equal(mcpGatePayload.exitCode, 2);
    assert.equal(mcpGatePayload.code, 'E10_GIT_UNAVAILABLE');

    const mcpVerify = await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sp_verify_run', arguments: { repo_dir: repo } } },
      { defaultRepoDir: repo },
    );
    const mcpVerifyPayload = JSON.parse(mcpVerify.result.content[0].text);
    assert.equal(mcpVerifyPayload.ok, false);
    assert.equal(mcpVerifyPayload.verdict, 'BLOCKED');
    assert.equal(mcpVerifyPayload.exitCode, 2);
    assert.equal(mcpVerifyPayload.code, 'E10_GIT_UNAVAILABLE');
  });
});

test('F3-P0: truly non-git directory without .git still succeeds when git is missing from PATH', (t) => {
  const emptyBin = createEmptyBinDir(t);
  const noGitEnv = buildEnvWithoutGit(emptyBin);
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rc1-nongit-e2e-'));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));

  fs.mkdirSync(path.join(nonGitDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(nonGitDir, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  writeOkDriver(nonGitDir);
  const { contractPath } = initContractInRepo(nonGitDir);

  const scopeRes = runSp(
    ['scope', 'review', '--contract', contractPath, '--repo', nonGitDir, '--json'],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(scopeRes.status, 0, `non-git scope review should PASS: ${scopeRes.stdout} ${scopeRes.stderr}`);
  assert.equal(scopeRes.json?.verdict, 'PASS');

  const verifyRes = runSp(
    [
      'verify',
      'run',
      '--contract',
      contractPath,
      '--repo',
      nonGitDir,
      '--out',
      '.stackpowers/receipt.json',
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(verifyRes.status, 0, `non-git verify run should PASS: ${verifyRes.stdout} ${verifyRes.stderr}`);
  assert.equal(verifyRes.json?.verdict, 'PASS');
  assert.equal(verifyRes.json?.receipt?.artifact?.kind, 'working-tree');

  const gateRes = runSp(
    [
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      '.stackpowers/receipt.json',
      '--repo',
      nonGitDir,
      '--json',
    ],
    { cwd: ROOT, env: noGitEnv },
  );
  assert.equal(gateRes.status, 0, `non-git gate evaluate should PASS: ${gateRes.stdout} ${gateRes.stderr}`);
  assert.equal(gateRes.json?.verdict, 'PASS');

  const doctorRes = runSp(['doctor', '--repo', nonGitDir, '--json'], { cwd: ROOT, env: noGitEnv });
  assert.equal(doctorRes.status, 0, `non-git doctor should remain ok=true: ${doctorRes.stdout} ${doctorRes.stderr}`);
  assert.equal(doctorRes.json?.ok, true);
  assert.equal(doctorRes.json?.repo?.has_git, false);
  assert.ok(doctorRes.json?.warnings?.some((w) => /git binary not available/i.test(w)));
});
}
