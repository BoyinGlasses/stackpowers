import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { buildTestArgs, buildTestEnv, SKIP_HOST_BIN_PATTERN } from '../tools/run-ci-tests.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

test('npm pack tarball stays under 650 KiB with >= 60 KiB headroom and excludes assets/banner.png while keeping assets/icon.png', () => {
  const npmCli = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'node_modules/npm/bin/npm-cli.js' : '../lib/node_modules/npm/bin/npm-cli.js');
  const raw = fs.existsSync(npmCli)
    ? execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--json'], { encoding: 'utf8' })
    : execFileSync('npm', ['pack', '--dry-run', '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(info && typeof info.size === 'number', raw);
  assert.ok(info.size < 650 * 1024, `Tarball ${info.size} bytes exceeds 650 KiB budget`);
  assert.ok(650 * 1024 - info.size >= 60 * 1024, `Tarball ${info.size} bytes leaves < 60 KiB headroom under 650 KiB budget`);
  const paths = info.files.map((f) => f.path);
  assert.equal(paths.includes('assets/banner.png'), false, 'assets/banner.png must be excluded from npm tarball');
  assert.equal(paths.includes('assets/icon.png'), true, 'assets/icon.png must remain included');
});

test('bin/sp.mjs carries executable git mode 100755', () => {
  const modeLine = execFileSync('git', ['ls-files', '-s', 'bin/sp.mjs'], { encoding: 'utf8' }).trim();
  assert.match(modeLine, /^100755\s+/, `Expected 100755 mode for bin/sp.mjs, got: ${modeLine}`);
});

test('P2 schema sync: base_sha, receipt fields, and eval-result exclusiveMinimum', () => {
  const contract = JSON.parse(fs.readFileSync('schemas/contract.schema.json', 'utf8'));
  assert.ok(contract.properties.base_sha);
  assert.ok(contract.properties.revision_history);
  assert.ok(contract.properties.verification.oneOf[1].properties.surfaces);
  assert.ok(contract.properties.scope.oneOf[1].properties.allow_sensitive_paths);

  const receipt = JSON.parse(fs.readFileSync('schemas/evidence-receipt.schema.json', 'utf8'));
  assert.ok(receipt.properties.verifier.properties.path);
  assert.ok(receipt.properties.task_id);
  assert.ok(receipt.properties.gate_change_approved_by);
  assert.ok(receipt.properties.surface_id);
  assert.ok(receipt.properties.blob_path);
  assert.ok(receipt.properties.blob_sha256);

  const evalRes = JSON.parse(fs.readFileSync('schemas/eval-result.schema.json', 'utf8'));
  for (const k of ['tokens_in', 'tokens_out', 'cost_usd']) {
    assert.equal(evalRes.properties.metrics.properties[k].oneOf[0].exclusiveMinimum, 0, `${k} must use exclusiveMinimum: 0`);
  }
});

test('sp migrate --check reports clean on current state and flags legacy/unknown fields', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-migrate-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'mig-ok',
    revision: 1,
    base_sha: '0'.repeat(40),
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    endpoint: 'implement-and-verify',
  }), 'utf8');

  const clean = spawnSync(process.execPath, [SP_BIN, 'migrate', '--check', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.equal(JSON.parse(clean.stdout).ok, true);

  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'mig-old',
    revision: 1,
    authority: 'read-only',
    endpoint: 'review',
    mystery_field: true,
  }), 'utf8');

  const flagged = spawnSync(process.execPath, [SP_BIN, 'migrate', '--check', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(flagged.status, 1, flagged.stdout + flagged.stderr);
  const codes = JSON.parse(flagged.stdout).issues.map((i) => i.code);
  assert.ok(codes.includes('MISSING_BASE_SHA'));
  assert.ok(codes.includes('LEGACY_STRING_AUTHORITY'));
  assert.ok(codes.includes('UNKNOWN_FIELDS'));

  const badUsage = spawnSync(process.execPath, [SP_BIN, 'migrate', '--json'], { encoding: 'utf8' });
  assert.equal(badUsage.status, 2);

  // Real checkpoint from `sp checkpoint save` + valid task-graph.json pass migrate --check cleanly!
  const realRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-mig-real-'));
  t.after(() => fs.rmSync(realRepo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(realRepo, '.stackpowers'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: realRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: realRepo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: realRepo, stdio: 'pipe' });
  fs.writeFileSync(path.join(realRepo, 'a.txt'), 'hi\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: realRepo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: realRepo, stdio: 'pipe' });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: realRepo, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(realRepo, '.stackpowers', 'contract.json'), JSON.stringify({
    id: 'real-mig', revision: 1, base_sha: baseSha, intent: 'x', goal: 'x',
    non_goals: ['n'], invariants: ['i'], acceptance: ['a'], verification: { strategy: 'driver', driver: 'a.txt' },
    budget: { max_retries: 1 }, endpoint: 'implement-and-verify', authority: { allow_write: true },
  }), 'utf8');
  const ck = spawnSync(process.execPath, [SP_BIN, 'checkpoint', 'save', '--repo', realRepo, '--contract', path.join(realRepo, '.stackpowers', 'contract.json'), '--json'], { encoding: 'utf8' });
  assert.equal(ck.status, 0, ck.stdout + ck.stderr);
  const realCheck = spawnSync(process.execPath, [SP_BIN, 'migrate', '--check', '--repo', realRepo, '--json'], { encoding: 'utf8' });
  assert.equal(realCheck.status, 0, realCheck.stdout + realCheck.stderr);
});

test('ci.yml covers Node 20 & 22 across Ubuntu/Windows/macOS plus pack-smoke and Node 20 runner flags', () => {
  const ci = fs.readFileSync('.github/workflows/ci.yml', 'utf8');
  assert.match(ci, /branches:\s*\[main,\s*'codex\/\*\*'\]/);
  assert.match(ci, /os:\s*\[ubuntu-latest,\s*windows-latest,\s*macos-latest\]/);
  assert.match(ci, /node-version:\s*\[20,\s*22\]/);
  assert.match(ci, /pack-smoke:/);
  assert.match(ci, /E01-E33/);
  assert.match(ci, /tools\/run-ci-tests\.mjs --suite unit/);
  assert.match(ci, /tools\/run-ci-tests\.mjs --suite e2e/);
  assert.match(ci, /tools\/run-ci-tests\.mjs --suite tier5/);

  const args20 = buildTestArgs('tier5', { nodeVersion: '20.20.2' });
  assert.equal(args20.some((a) => a.startsWith('--test-skip-pattern')), false);
  assert.equal(args20.some((a) => a.startsWith('--test-name-pattern')), false);
  assert.equal(buildTestEnv(true).SP_CI_SKIP_HOST_BIN, '1');
  assert.equal(buildTestEnv(false).SP_CI_SKIP_HOST_BIN, undefined);
  const args22 = buildTestArgs('tier5', { nodeVersion: '22.12.0' });
  assert.ok(args22.some((a) => a === `--test-skip-pattern=${SKIP_HOST_BIN_PATTERN}`));
  assert.equal(fs.existsSync('SECURITY.md'), true);
  assert.equal(fs.existsSync('CONTRIBUTING.md'), true);
});

test('release.yml runs unit, e2e, and tier5 test suites before archive build and gh release create', () => {
  const release = fs.readFileSync('.github/workflows/release.yml', 'utf8');
  const unitIdx = release.indexOf('tools/run-ci-tests.mjs --suite unit');
  const e2eIdx = release.indexOf('tools/run-ci-tests.mjs --suite e2e');
  const tier5Idx = release.indexOf('tools/run-ci-tests.mjs --suite tier5');
  const archiveIdx = release.indexOf('tools/archive-release.mjs');
  const releaseCreateIdx = release.search(/\bgh\s+release\s+create\b|ARGS=\(release create\b/);

  assert.ok(unitIdx >= 0, 'release.yml must run --suite unit');
  assert.ok(e2eIdx >= 0, 'release.yml must run --suite e2e');
  assert.ok(tier5Idx >= 0, 'release.yml must run --suite tier5');
  assert.ok(archiveIdx >= 0, 'release.yml must run tools/archive-release.mjs');
  assert.ok(releaseCreateIdx >= 0, 'release.yml must invoke gh release create');
  assert.match(release, /\bgh\s+(?:release\s+create|"\$\{ARGS\[@\]\}")/);

  assert.ok(unitIdx < archiveIdx && unitIdx < releaseCreateIdx, '--suite unit must precede archive and release');
  assert.ok(e2eIdx < archiveIdx && e2eIdx < releaseCreateIdx, '--suite e2e must precede archive and release');
  assert.ok(tier5Idx < archiveIdx && tier5Idx < releaseCreateIdx, '--suite tier5 must precede archive and release');
  assert.ok(archiveIdx < releaseCreateIdx, 'tools/archive-release.mjs must precede gh release create');
});
