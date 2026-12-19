import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { buildTestArgs, INCLUDE_WITHOUT_HOST_BIN_PATTERN, SKIP_HOST_BIN_PATTERN } from '../tools/run-ci-tests.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

test('npm pack tarball stays under 550 KB and excludes assets/banner.png while keeping assets/icon.png', () => {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const raw = execFileSync(npmCmd, ['pack', '--dry-run', '--json'], { encoding: 'utf8', shell: process.platform === 'win32' });
  const parsed = JSON.parse(raw);
  const info = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(info && typeof info.size === 'number', raw);
  assert.ok(info.size < 550 * 1024, `Tarball ${info.size} bytes exceeds 550 KB budget`);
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

  const args20 = buildTestArgs('tier5', { nodeVersion: '20.18.0' });
  assert.ok(args20.some((a) => a === `--test-name-pattern=${INCLUDE_WITHOUT_HOST_BIN_PATTERN}`));
  const args22 = buildTestArgs('tier5', { nodeVersion: '22.12.0' });
  assert.ok(args22.some((a) => a === `--test-skip-pattern=${SKIP_HOST_BIN_PATTERN}`));
  assert.equal(fs.existsSync('SECURITY.md'), true);
  assert.equal(fs.existsSync('CONTRIBUTING.md'), true);
});
