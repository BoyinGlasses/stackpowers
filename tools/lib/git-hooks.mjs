import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { guardCliWritePath } from './verifier/out-path.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_CLI_PATH = path.resolve(PLUGIN_ROOT, 'bin', 'sp.mjs');
const MARKER = '# stackpowers-pre-push-hook';

function runGit(repoDir, args) {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function escapePosixSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function resolveHooksDir(repoDir) {
  const absRepo = path.resolve(repoDir);
  let custom = '';
  try {
    custom = runGit(absRepo, ['config', '--get', 'core.hooksPath']);
  } catch {
    custom = '';
  }
  if (custom) {
    return {
      hooksDir: path.isAbsolute(custom) ? custom : path.resolve(absRepo, custom),
      customHooksPath: custom,
    };
  }
  const gitDirRaw = runGit(absRepo, ['rev-parse', '--git-common-dir']);
  const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(absRepo, gitDirRaw);
  return { hooksDir: path.join(gitDir, 'hooks'), customHooksPath: null };
}

export function renderPrePushHook({ cliPath = DEFAULT_CLI_PATH } = {}) {
  // Pass embedded CLI path as a shell-escaped positional argument (never interpolated
  // inside single quotes) and pin execution strictly to that path (no env hijack / shell: true).
  const cliArg = escapePosixSingleQuoted(path.resolve(cliPath));
  return `#!/bin/sh
${MARKER}
# Blocks git push when an active .stackpowers/contract.json lacks a fresh PASS receipt.
set -e
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
CONTRACT="$REPO_ROOT/.stackpowers/contract.json"
if [ ! -f "$CONTRACT" ]; then
  exit 0
fi
node -e '
const fs = require("node:fs");
const path = require("node:path");
const cp = require("node:child_process");
const repo = process.argv[1];
const embeddedCli = process.argv[2];
const contractPath = path.join(repo, ".stackpowers", "contract.json");
let contract;
try {
  contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
} catch (err) {
  process.stderr.write("[stackpowers] pre-push blocked: unreadable contract.json (" + err.message + ")\\n");
  process.exit(1);
}
if (contract && contract.active === false) process.exit(0);
if (!embeddedCli || !fs.existsSync(embeddedCli)) {
  process.stderr.write("[stackpowers] pre-push blocked (E15/E31): embedded Stackpowers CLI not found at " + embeddedCli + "\\n");
  process.exit(1);
}
const hasSurfaces = Array.isArray(contract?.verification?.surfaces) && contract.verification.surfaces.length > 0;
const findLatest = (base, wantSurfacesDir) => {
  const candidates = [];
  const spDir = path.join(base, ".stackpowers");
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== "blobs") {
        if (wantSurfacesDir && ent.name === "surfaces") {
          candidates.push({ full, mtime: fs.lstatSync(full).mtimeMs });
        } else {
          walk(full);
        }
      } else if (!wantSurfacesDir && ent.isFile() && /(?:receipt|evidence).*\\.json$/i.test(ent.name)) {
        candidates.push({ full, mtime: fs.lstatSync(full).mtimeMs });
      }
    }
  };
  walk(spDir);
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.full || null;
};
const proofPath = findLatest(repo, hasSurfaces);
if (!proofPath) {
  process.stderr.write("[stackpowers] pre-push blocked (E07/E31): no " + (hasSurfaces ? "surfaces/" : "evidence receipt") + " found under .stackpowers/ for active contract.\\n");
  process.exit(1);
}
const gateArgs = hasSurfaces
  ? [embeddedCli, "gate", "evaluate", "--repo", repo, "--contract", contractPath, "--receipts", proofPath, "--json"]
  : [embeddedCli, "gate", "evaluate", "--repo", repo, "--contract", contractPath, "--receipt", proofPath, "--json"];
const res = cp.spawnSync(process.execPath, gateArgs, { encoding: "utf8", shell: false });
if (res.error || res.status !== 0) {
  process.stderr.write("[stackpowers] pre-push blocked: " + (res.error ? res.error.message : (res.stdout || res.stderr || "gate failed")) + "\\n");
  process.exit(1);
}
' "$REPO_ROOT" ${cliArg}
`;
}

export function installGitHooks({ repoDir = process.cwd(), force = false, dryRun = false, cliPath = DEFAULT_CLI_PATH } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }
  let hooksInfo;
  try {
    hooksInfo = resolveHooksDir(absRepo);
  } catch (err) {
    return { ok: false, exitCode: 1, error: `Not a git repository (cannot resolve hooks dir): ${err.message}` };
  }
  const hooksDirStat = fs.lstatSync(hooksInfo.hooksDir, { throwIfNoEntry: false });
  if (hooksDirStat?.isSymbolicLink()) {
    return {
      ok: false,
      exitCode: 1,
      installed: false,
      hook_path: path.join(hooksInfo.hooksDir, 'pre-push'),
      custom_hooks_path: hooksInfo.customHooksPath,
      error: `Refusing to install pre-push hook into symlinked hooks directory: ${hooksInfo.hooksDir}`,
    };
  }
  const hookPath = path.join(hooksInfo.hooksDir, 'pre-push');
  const existingStat = fs.lstatSync(hookPath, { throwIfNoEntry: false });
  if (existingStat?.isSymbolicLink()) {
    return {
      ok: false,
      exitCode: 1,
      installed: false,
      hook_path: hookPath,
      custom_hooks_path: hooksInfo.customHooksPath,
      error: `Refusing to overwrite or follow symlinked pre-push hook: ${hookPath}`,
    };
  }
  const exists = Boolean(existingStat);
  if (exists) {
    if (!existingStat.isFile()) {
      return {
        ok: false,
        exitCode: 1,
        installed: false,
        hook_path: hookPath,
        custom_hooks_path: hooksInfo.customHooksPath,
        error: `Existing pre-push path is not a regular file: ${hookPath}`,
      };
    }
    const existing = fs.readFileSync(hookPath, 'utf8');
    if (!existing.includes(MARKER) && !force) {
      return {
        ok: false,
        exitCode: 1,
        installed: false,
        preserved: true,
        hook_path: hookPath,
        custom_hooks_path: hooksInfo.customHooksPath,
        error: `Existing non-Stackpowers pre-push hook preserved at ${hookPath}; pass --force to replace.`,
      };
    }
  }
  const status = exists ? (force ? 'would-overwrite' : 'would-update') : 'would-create';
  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      dry_run: true,
      installed: false,
      status,
      hook_path: hookPath,
      custom_hooks_path: hooksInfo.customHooksPath,
    };
  }
  if (hooksInfo.customHooksPath) {
    for (const target of [hooksInfo.hooksDir, hookPath]) {
      const guard = guardCliWritePath(target, {
        repoDir: absRepo,
        toolName: 'sp init --git-hooks',
      });
      if (!guard.ok) {
        return {
          ok: false,
          exitCode: guard.exitCode ?? 2,
          verdict: guard.verdict,
          code: guard.code,
          installed: false,
          hook_path: hookPath,
          custom_hooks_path: hooksInfo.customHooksPath,
          error: guard.error,
        };
      }
    }
  }
  fs.mkdirSync(hooksInfo.hooksDir, { recursive: true });
  fs.writeFileSync(hookPath, renderPrePushHook({ cliPath }), { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch { /* ignore on win32 */ }
  return {
    ok: true,
    exitCode: 0,
    dry_run: false,
    installed: true,
    status: exists ? (force ? 'overwritten' : 'updated') : 'created',
    hook_path: hookPath,
    custom_hooks_path: hooksInfo.customHooksPath,
  };
}
