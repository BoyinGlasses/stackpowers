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
  path.join('tests', 'tier5-adversarial.test.mjs'),
  path.join('tests', 'release-packaging.test.mjs'),
  path.join('tests', 'e2e', 'tier4-workloads-and-gates.test.mjs'),
  path.join('tests', 'e2e', 'tier3-cross-feature.test.mjs'),
  path.join('tests', 'integration-ci-and-state.test.mjs'),
  path.join('tests', 'verifier-bisect-scaffold-and-perf.test.mjs'),
  path.join('tests', 'eval-and-honesty.test.mjs'),
  path.join('tests', 'integration-shipping-and-stack.test.mjs'),
  path.join('tests', 'manifest-and-ci-packaging.test.mjs'),
  path.join('tests', 'scope-diff-and-invariants.test.mjs'),
  path.join('tests', 'gate-surfaces-and-soundness.test.mjs'),
  path.join('tests', 'evidence-and-freshness.test.mjs'),
  path.join('tests', 'verifier-dx-and-polyglot.test.mjs'),
  path.join('tests', 'e2e', 'tier2-catalog-and-packaging.test.mjs'),
  path.join('tests', 'verifier-probes-and-fortress.test.mjs'),
  path.join('tests', 'verifier-runner-and-proof.test.mjs'),
  path.join('tests', 'evidence-gate-and-witness.test.mjs'),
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
export const SKIP_HOST_BIN_COUNT = SKIP_HOST_BIN_NAMES.length;

function isExecutableFile(candidate) {
  try {
    if (!candidate || !fs.existsSync(candidate)) return false;
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function detectHostBinaries(env = process.env, platform = process.platform) {
  const pathDirs = String(env?.PATH || env?.Path || '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  const pathExts = platform === 'win32'
    ? String(env?.PATHEXT || '.EXE;.CMD;.BAT').split(';').map((e) => e.trim()).filter(Boolean)
    : [''];

  const findBin = (name) => {
    const extras = [];
    if (platform === 'win32') {
      const home = env?.USERPROFILE || '';
      const localAppData = env?.LOCALAPPDATA || '';
      if (name === 'claude' && home) extras.push(path.join(home, '.local', 'bin', 'claude.exe'));
      if (name === 'agy' && localAppData) {
        extras.push(
          path.join(localAppData, 'agy', 'bin', 'agy.exe'),
          path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
        );
      }
    }
    for (const candidate of extras) {
      if (isExecutableFile(candidate)) return candidate;
    }
    for (const dir of pathDirs) {
      for (const ext of pathExts) {
        const candidate = path.join(dir, ext ? `${name}${ext.toLowerCase()}` : name);
        if (isExecutableFile(candidate)) return candidate;
        if (ext) {
          const upper = path.join(dir, `${name}${ext.toUpperCase()}`);
          if (isExecutableFile(upper)) return upper;
        }
      }
    }
    return null;
  };

  const claude = findBin('claude');
  const agy = findBin('agy');
  return { claude: Boolean(claude), agy: Boolean(agy), paths: { claude, agy } };
}

export function resolveHostBinPolicy({ argv = [], env = process.env, detected = null } = {}) {
  const hasNoSkip = argv.includes('--no-skip-host-bin');
  const hasRequire = argv.includes('--require-host-bin') || env?.SP_REQUIRE_HOST_BIN === '1';
  const hasSkipFlag = argv.includes('--skip-host-bin');
  const hasSkipEnv = env?.SP_CI_SKIP_HOST_BIN === '1';

  if (hasSkipFlag && (hasNoSkip || hasRequire)) {
    return {
      ok: false,
      exitCode: 2,
      skipHostBin: false,
      missingBins: [],
      error: 'Conflicting host-bin flags: cannot combine --skip-host-bin with --no-skip-host-bin or --require-host-bin.',
      notice: null,
    };
  }

  const probe = detected || detectHostBinaries(env);
  const missingBins = ['claude', 'agy'].filter((name) => !probe[name]);

  if (hasRequire) {
    if (missingBins.length > 0) {
      return {
        ok: false,
        exitCode: 2,
        skipHostBin: false,
        missingBins,
        error: `Required host binaries missing (${missingBins.join(', ')}): failing visibly instead of silently skipping ${SKIP_HOST_BIN_COUNT} host-bin tests.`,
        notice: null,
      };
    }
    return { ok: true, exitCode: 0, skipHostBin: false, missingBins: [], error: null, notice: null };
  }

  if (hasNoSkip) {
    return { ok: true, exitCode: 0, skipHostBin: false, missingBins, error: null, notice: null };
  }

  if (!hasSkipFlag && !hasSkipEnv && missingBins.length === 0) {
    return { ok: true, exitCode: 0, skipHostBin: false, missingBins: [], error: null, notice: null };
  }

  const reason = hasSkipFlag || hasSkipEnv
    ? 'explicit skip requested'
    : `missing local host binaries: ${missingBins.join(', ')}`;
  const prefix = env?.GITHUB_ACTIONS === 'true' ? '::warning::' : '[run-ci-tests] WARNING: ';
  const notice = `${prefix}Skipping ${SKIP_HOST_BIN_COUNT} host-bin tests (${reason}). Pass --no-skip-host-bin --require-host-bin or set SP_REQUIRE_HOST_BIN=1 to require host binaries and fail closed.\n`;
  return { ok: true, exitCode: 0, skipHostBin: true, missingBins, error: null, notice };
}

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
        .filter((f) => f.endsWith('.test.mjs') && f !== 'tier5-adversarial.test.mjs')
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
  return Math.min(8, Math.max(2, Math.floor((cpus * 3) / 4)));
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
    process.stderr.write('Usage: node tools/run-ci-tests.mjs --suite <unit|e2e|tier5|all> [--no-skip-host-bin | --require-host-bin | --skip-host-bin]\n');
    process.exit(2);
  }
  const policy = resolveHostBinPolicy({ argv: process.argv.slice(2), env: process.env });
  if (!policy.ok) {
    process.stderr.write(`Error: ${policy.error}\n`);
    process.exit(policy.exitCode ?? 2);
  }
  if (policy.notice) {
    process.stderr.write(policy.notice);
  }
  const args = buildTestArgs(suite, { skipHostBin: policy.skipHostBin });
  const res = spawnSync(process.execPath, args, { stdio: 'inherit', env: buildTestEnv(policy.skipHostBin) });
  process.exit(res.status ?? 1);
}
