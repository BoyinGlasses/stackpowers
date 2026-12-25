#!/usr/bin/env node
// Zero-dependency CI test runner compatible with both Node 20 and Node 22+.
// Expands explicit file lists (avoiding shell/glob drift across Node 20 Windows/macOS/Linux)
// and skips only the 12 tests that require proprietary local `claude`/`agy` CLI binaries.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HEAVY_FIRST = [
  path.join('tests', 'm-v037-merge-recovery.test.mjs'),
  path.join('tests', 'm-v037-dependency-inputs.test.mjs'),
  path.join('tests', 'm-v035-stack.test.mjs'),
  path.join('tests', 'm-v032-swarm-safety.test.mjs'),
  path.join('tests', 'tier5-adversarial.test.mjs'),
  path.join('tests', 'e2e', 'tier4-workloads-and-gates.test.mjs'),
  path.join('tests', 'e2e', 'tier3-cross-feature.test.mjs'),
  path.join('tests', 'm-v037-evidence-retention.test.mjs'),
  path.join('tests', 'm-v035-landing.test.mjs'),
  path.join('tests', 'm-v036-retries.test.mjs'),
  path.join('tests', 'm-v036-ownership.test.mjs'),
  path.join('tests', 'm2-scope-diff.test.mjs'),
  path.join('tests', 'm6-v021-dag-regressions.test.mjs'),
  path.join('tests', 'm6-v021-hooks-regressions.test.mjs'),
  path.join('tests', 'm-codex-hooks.test.mjs'),
  path.join('tests', 'e2e', 'cross-harness-swarm.test.mjs'),
];
const HEAVY_RANK = new Map(HEAVY_FIRST.map((f, i) => [f, i]));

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

function sortHeavyFirst(files) {
  return [...files].sort((a, b) => {
    const ra = HEAVY_RANK.get(a) ?? Number.MAX_SAFE_INTEGER;
    const rb = HEAVY_RANK.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });
}

function listSuiteFiles(suite, rootDir = process.cwd()) {
  const testsDir = path.join(rootDir, 'tests');
  if (suite === 'unit') {
    return sortHeavyFirst(
      fs.readdirSync(testsDir)
        .filter((f) => f.startsWith('m') && f.endsWith('.test.mjs'))
        .sort()
        .map((f) => path.join('tests', f)),
    );
  }
  if (suite === 'e2e') {
    const e2eDir = path.join(testsDir, 'e2e');
    return sortHeavyFirst(
      fs.readdirSync(e2eDir)
        .filter((f) => f.endsWith('.test.mjs'))
        .sort()
        .map((f) => path.join('tests', 'e2e', f)),
    );
  }
  if (suite === 'tier5') {
    return [path.join('tests', 'tier5-adversarial.test.mjs')];
  }
  if (suite === 'all') {
    return sortHeavyFirst([
      ...listSuiteFiles('tier5', rootDir),
      ...listSuiteFiles('e2e', rootDir),
      ...listSuiteFiles('unit', rootDir),
    ]);
  }
  throw new Error(`Unknown suite "${suite}" (expected unit|e2e|tier5|all)`);
}

export function resolveTestConcurrency(env = process.env, cpuCount = os.cpus().length) {
  const raw = env?.SP_TEST_CONCURRENCY;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  const cpus = Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : 2;
  return Math.min(4, Math.max(2, Math.floor(cpus / 2)));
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

export function buildTestArgs(suite, {
  skipHostBin = true,
  nodeVersion = process.versions.node,
  rootDir = process.cwd(),
  env = process.env,
  concurrency = resolveTestConcurrency(env),
} = {}) {
  const files = listSuiteFiles(suite, rootDir);
  const args = ['--test', `--test-concurrency=${concurrency}`];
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
  if (!['unit', 'e2e', 'tier5', 'all'].includes(suite)) {
    process.stderr.write('Usage: node tools/run-ci-tests.mjs --suite <unit|e2e|tier5|all> [--no-skip-host-bin]\n');
    process.exit(2);
  }
  const skipHostBin = !process.argv.includes('--no-skip-host-bin');
  const args = buildTestArgs(suite, { skipHostBin });
  const res = spawnSync(process.execPath, args, { stdio: 'inherit', env: buildTestEnv(skipHostBin) });
  process.exit(res.status ?? 1);
}
