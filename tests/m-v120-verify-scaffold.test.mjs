import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { scaffoldVerifier } from '../tools/lib/verifier/scaffold.mjs';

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

