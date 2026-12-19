#!/usr/bin/env node
// Zero-dependency CI test runner compatible with both Node 20 and Node 22+.
// Expands explicit file lists (avoiding shell/glob drift across Node 20 Windows/macOS/Linux)
// and skips only the 12 tests that require proprietary local `claude`/`agy` CLI binaries.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SKIP_HOST_BIN_NAMES = [
  'T1-F16-01',
  'T1-F16-02',
  'T2-F16-03',
  'T2-F16-04',
  'T4-09',
  'T4-10',
  'live host validators \\(claude & agy\\) succeed when binaries exist',
  'P0-5: package-release stages self-contained unified evals and strict-valid single-host bundles',
  'Strict sp validate and live host validators \\(claude, agy\\) pass on repository root',
  'Strict sp validate and host validators \\(claude, agy\\) pass after M4\\.2 additions',
  'Positive release packaging with spaced --out path and --verify-hosts passes sp validate, strict host validators, SHA256SUMS, and manifest honesty',
  'release archives pin an exact checkout, survive extraction and checksum all download assets',
];

export const SKIP_HOST_BIN_PATTERN = `^(${SKIP_HOST_BIN_NAMES.join('|')})`;
export const INCLUDE_WITHOUT_HOST_BIN_PATTERN = `^(?!(?:${SKIP_HOST_BIN_NAMES.join('|')}))`;

function listSuiteFiles(suite, rootDir = process.cwd()) {
  const testsDir = path.join(rootDir, 'tests');
  if (suite === 'unit') {
    return fs.readdirSync(testsDir)
      .filter((f) => f.startsWith('m') && f.endsWith('.test.mjs'))
      .sort()
      .map((f) => path.join('tests', f));
  }
  if (suite === 'e2e') {
    const e2eDir = path.join(testsDir, 'e2e');
    return fs.readdirSync(e2eDir)
      .filter((f) => f.endsWith('.test.mjs'))
      .sort()
      .map((f) => path.join('tests', 'e2e', f));
  }
  if (suite === 'tier5') {
    return [path.join('tests', 'tier5-adversarial.test.mjs')];
  }
  throw new Error(`Unknown suite "${suite}" (expected unit|e2e|tier5)`);
}

function supportsSkipPattern(nodeVersion = process.versions.node) {
  const [major, minor] = nodeVersion.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 1);
}

export function buildTestEnv(skipHostBin = true, baseEnv = process.env) {
  if (skipHostBin) return { ...baseEnv, SP_CI_SKIP_HOST_BIN: '1' };
  const env = { ...baseEnv };
  delete env.SP_CI_SKIP_HOST_BIN;
  return env;
}

export function buildTestArgs(suite, { skipHostBin = true, nodeVersion = process.versions.node, rootDir = process.cwd() } = {}) {
  const files = listSuiteFiles(suite, rootDir);
  const args = ['--test', '--test-concurrency=1'];
  if (skipHostBin && supportsSkipPattern(nodeVersion)) {
    args.push(`--test-skip-pattern=${SKIP_HOST_BIN_PATTERN}`);
  }
  args.push(...files);
  return args;
}

function realOrResolve(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}
const isMain = Boolean(process.argv[1]) && realOrResolve(process.argv[1]) === realOrResolve(fileURLToPath(import.meta.url));
if (isMain) {
  const suiteArgIdx = process.argv.indexOf('--suite');
  const suite = suiteArgIdx >= 0 ? process.argv[suiteArgIdx + 1] : '';
  if (!['unit', 'e2e', 'tier5'].includes(suite)) {
    process.stderr.write('Usage: node tools/run-ci-tests.mjs --suite <unit|e2e|tier5> [--no-skip-host-bin]\n');
    process.exit(2);
  }
  const skipHostBin = !process.argv.includes('--no-skip-host-bin');
  const args = buildTestArgs(suite, { skipHostBin });
  const res = spawnSync(process.execPath, args, { stdio: 'inherit', env: buildTestEnv(skipHostBin) });
  process.exit(res.status ?? 1);
}
