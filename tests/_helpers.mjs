import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  cleanupGitFixtureCache,
  cloneCachedGitRepo,
  getCachedGitTemplatePath,
} from './_git-fixture-cache.mjs';

export { cleanupGitFixtureCache, cloneCachedGitRepo, getCachedGitTemplatePath };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');
export const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

const cachedFactoryRoots = new Set();
let exitCleanupRegistered = false;

function removeDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {
    // Best-effort cleanup on exit.
  }
}

function registerFactoryRoot(dir) {
  cachedFactoryRoots.add(dir);
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true;
    process.once('exit', () => {
      for (const root of cachedFactoryRoots) {
        removeDirSafe(root);
      }
      cachedFactoryRoots.clear();
    });
  }
}

export function makeTempDir(t, prefix = 'sp-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  if (t && typeof t.after === 'function') {
    t.after(() => removeDirSafe(dir));
  }
  return dir;
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

export function git(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    ...opts,
  }).trim();
}

export function initCachedGitRepo(t, {
  prefix = 'sp-repo-',
  branch = 'main',
  userName = 'Stackpowers Test',
  userEmail = 'test@stackpowers.local',
  commitSeed = false,
  commitMessage = 'chore: initial fixture',
  files = null,
} = {}) {
  const dir = makeTempDir(t, prefix);
  cloneCachedGitRepo(dir, { branch, userName, userEmail, commitSeed, commitMessage, files });
  return dir;
}

/**
 * Builds a deterministic seeded git repository once per test worker process and
 * clones isolated per-test copies via fs.cpSync (avoiding repeated git/node spawns).
 * Any returned metadata from buildSeedFn is forwarded alongside the cloned repoDir.
 */
export function createCachedRepoFactory(prefix, buildSeedFn) {
  let templateDir = null;
  let templateMeta = null;

  return function cloneSeededRepo(t) {
    if (!templateDir || !fs.existsSync(templateDir)) {
      templateDir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}tpl-`));
      registerFactoryRoot(templateDir);
      templateMeta = buildSeedFn(templateDir) || {};
    }
    const repoDir = makeTempDir(t, prefix);
    fs.cpSync(templateDir, repoDir, { recursive: true });
    return { repoDir, ...templateMeta };
  };
}

export function runSp(args = [], { cwd = REPO_ROOT, env = process.env, timeout = 60000, input } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout,
    input,
  });
  const stdout = typeof res.stdout === 'string' ? res.stdout : '';
  const stderr = typeof res.stderr === 'string' ? res.stderr : '';
  let json = null;
  try {
    json = JSON.parse(stdout.trim());
  } catch {
    json = null;
  }
  return {
    status: res.status ?? 1,
    stdout,
    stderr,
    json,
    signal: res.signal ?? null,
    error: res.error ?? null,
  };
}
