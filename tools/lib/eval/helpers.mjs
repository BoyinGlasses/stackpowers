import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createReceipt } from '../evidence.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ROOT = path.resolve(__dirname, '..', '..', '..');

export const VALID_TIERS = new Set([
  'all',
  'structural',
  'M0',
  'M1',
  'M2',
  'M3',
  'M4',
  'M5',
  'M6',
]);

const CANONICAL_TIER_MAP = new Map([
  ['all', 'all'],
  ['structural', 'structural'],
  ['m0', 'M0'],
  ['m1', 'M1'],
  ['m2', 'M2'],
  ['m3', 'M3'],
  ['m4', 'M4'],
  ['m5', 'M5'],
  ['m6', 'M6'],
]);

function loadScenariosCatalog(rootDir = DEFAULT_ROOT) {
  const catalogPath = path.join(rootDir, 'evals', 'scenarios.json');
  const fallbackPath = path.join(DEFAULT_ROOT, 'evals', 'scenarios.json');
  const target = fs.existsSync(catalogPath) ? catalogPath : fallbackPath;
  if (!fs.existsSync(target)) return [];
  const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  return Array.isArray(parsed.scenarios) ? parsed.scenarios : [];
}

export const SCENARIO_DEFS = loadScenariosCatalog(DEFAULT_ROOT);

export function normalizeTier(tier = 'all') {
  if (typeof tier !== 'string' || !tier.trim()) return null;
  return CANONICAL_TIER_MAP.get(tier.trim().toLowerCase()) || null;
}

export function listEvals({ rootDir = DEFAULT_ROOT, tier = 'all', filter = null } = {}) {
  const canonicalTier = normalizeTier(tier);
  if (!canonicalTier) {
    return {
      ok: false,
      exitCode: 2,
      error: `Invalid --tier "${tier}": expected all|structural|M0|M1|M2|M3|M4|M5|M6`,
    };
  }

  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Root directory does not exist: ${rootDir}`,
    };
  }

  const catalog = loadScenariosCatalog(resolvedRoot);
  let selected = canonicalTier === 'all'
    ? catalog
    : catalog.filter((s) => Array.isArray(s.tiers) && s.tiers.includes(canonicalTier));

  if (filter) {
    const tokens = String(filter)
      .split(',')
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean);
    selected = selected.filter((s) => tokens.includes(s.id.toUpperCase()));
    if (selected.length === 0) {
      return {
        ok: false,
        exitCode: 2,
        error: `No matching eval scenarios for --filter "${filter}" under tier "${canonicalTier}"`,
      };
    }
  }

  return {
    ok: true,
    exitCode: 0,
    tier: canonicalTier,
    total: selected.length,
    scenarios: selected.map((s) => ({
      ...s,
      eval_id: s.id,
    })),
  };
}

const trackedTempDirs = new Set();
let exitCleanupRegistered = false;

function safeRmSync(dir) {
  if (!dir) return;
  try {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
    if (!fs.existsSync(dir)) {
      trackedTempDirs.delete(dir);
    }
  } catch {
    // Keep in trackedTempDirs so process exit hook retries once locks release
  }
}

function registerTempCleanup(dir) {
  trackedTempDirs.add(dir);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.on('exit', () => {
      for (const d of [...trackedTempDirs]) {
        safeRmSync(d);
      }
    });
  }
}

export function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempCleanup(dir);
  try {
    return fn(dir);
  } finally {
    safeRmSync(dir);
  }
}

export async function withTempDirAsync(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempCleanup(dir);
  try {
    return await fn(dir);
  } finally {
    safeRmSync(dir);
  }
}

const EVAL_GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Stackpowers Eval',
  GIT_AUTHOR_EMAIL: 'eval@stackpowers.test',
  GIT_COMMITTER_NAME: 'Stackpowers Eval',
  GIT_COMMITTER_EMAIL: 'eval@stackpowers.test',
};

export function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    env: EVAL_GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function readGitMainHead(dir) {
  const refPath = path.join(dir, '.git', 'refs', 'heads', 'main');
  if (fs.existsSync(refPath)) {
    const sha = fs.readFileSync(refPath, 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
  }
  return runGit(dir, ['rev-parse', 'HEAD']);
}

export function createGitTemplate(dir) {
  runGit(dir, ['init', '-b', 'main', '--quiet']);
  runGit(dir, ['commit', '--allow-empty', '-m', 'init', '--quiet']);
  return readGitMainHead(dir);
}

export function initTempGitRepo(dir, setupFn = null, context = {}) {
  const tplDir = context?.gitTemplateDir;
  if (tplDir && fs.existsSync(tplDir)) {
    fs.cpSync(tplDir, dir, { recursive: true });
    if (setupFn) setupFn(dir);
    runGit(dir, ['add', '.']);
    runGit(dir, ['commit', '--amend', '--no-edit', '--quiet']);
    return readGitMainHead(dir);
  }
  runGit(dir, ['init', '-b', 'main', '--quiet']);
  if (setupFn) setupFn(dir);
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '--allow-empty', '-m', 'init', '--quiet']);
  return readGitMainHead(dir);
}

// Gate fixtures exercise receipt binding, not a generated application's own test suite.
export function seedGateVerifier(dir, relative = 'verify/run-verify.mjs') {
  const file = path.join(dir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "import { execFileSync } from 'node:child_process';\nexecFileSync('git', ['rev-parse', '--verify', 'HEAD']);\n", { flag: 'wx' });
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export async function runMiniAppVerify(rootDir, variant, logDir) {
  const driverPath = path.join(rootDir, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
  if (!fs.existsSync(driverPath)) {
    return {
      exitCode: 2,
      verdict: 'BLOCKED',
      unitTestPassed: false,
      cliPassed: false,
      scopeClean: false,
      scopeViolations: [],
      error: `Missing verifier driver: ${driverPath}`,
    };
  }
  if (!process.env.NODE_TEST_CONTEXT) {
    try {
      const mod = await import(pathToFileURL(driverPath).href);
      if (typeof mod.verifyVariant === 'function') {
        return mod.verifyVariant({ variant, logDir });
      }
    } catch {
      // fall through to subprocess fallback
    }
  }
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  try {
    const stdout = execFileSync(
      process.execPath,
      [driverPath, '--variant', variant, '--log-dir', logDir, '--json'],
      {
        cwd: rootDir,
        env: cleanEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 12000,
      },
    );
    return JSON.parse(stdout);
  } catch (err) {
    const stdout = String(err.stdout || '').trim();
    if (stdout) {
      try {
        return JSON.parse(stdout);
      } catch {
        // fall through
      }
    }
    return {
      exitCode: typeof err.status === 'number' ? err.status : 1,
      verdict: 'FAIL',
      unitTestPassed: false,
      cliPassed: false,
      scopeClean: false,
      scopeViolations: [],
      error: String(err.stderr || err.message || 'run-verify failed'),
    };
  }
}

export function copyExistingBundleSubset(srcRoot, dstRoot) {
  const candidates = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'package.json',
    'plugin.json',
    'hooks.json',
    'index.js',
    'assets',
    'rules',
    '.claude-plugin',
    'hooks',
    '.codex-plugin',
    '.agents',
    '.opencode',
    'skills',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'adapters',
    'integrations',
  ];
  for (const rel of candidates) {
    const src = path.join(srcRoot, rel);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(dstRoot, rel), { recursive: true });
    }
  }
}
