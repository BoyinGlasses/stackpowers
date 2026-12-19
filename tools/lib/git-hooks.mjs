import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
  const embedded = JSON.stringify(path.resolve(cliPath));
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
const embeddedCli = ${embedded};
const contractPath = path.join(repo, ".stackpowers", "contract.json");
let contract;
try {
  contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
} catch (err) {
  process.stderr.write("[stackpowers] pre-push blocked: unreadable contract.json (" + err.message + ")\\n");
  process.exit(1);
}
if (contract && contract.active === false) process.exit(0);
const findLatestReceipt = (base) => {
  const candidates = [];
  const spDir = path.join(base, ".stackpowers");
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && ent.name !== "blobs") walk(full);
      else if (ent.isFile() && /(?:receipt|evidence).*\\.json$/i.test(ent.name)) {
        candidates.push({ full, mtime: fs.statSync(full).mtimeMs });
      }
    }
  };
  walk(spDir);
  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates[0]?.full || null;
};
const cliCandidates = [process.env.STACKPOWERS_CLI, embeddedCli].filter(Boolean);
const cliPath = cliCandidates.find((p) => fs.existsSync(p));
const receiptPath = findLatestReceipt(repo);
if (!receiptPath) {
  process.stderr.write("[stackpowers] pre-push blocked (E07/E31): no evidence receipt found under .stackpowers/ for active contract.\\n");
  process.exit(1);
}
if (!cliPath) {
  const probe = cp.spawnSync("sp", ["gate", "evaluate", "--repo", repo, "--contract", contractPath, "--receipt", receiptPath, "--json"], { encoding: "utf8", shell: process.platform === "win32" });
  if (probe.error || probe.status !== 0) {
    process.stderr.write("[stackpowers] pre-push blocked: " + (probe.error ? probe.error.message : (probe.stdout || probe.stderr || "gate failed")) + "\\n");
    process.exit(1);
  }
  process.exit(0);
}
const res = cp.spawnSync(process.execPath, [cliPath, "gate", "evaluate", "--repo", repo, "--contract", contractPath, "--receipt", receiptPath, "--json"], { encoding: "utf8" });
if (res.error || res.status !== 0) {
  process.stderr.write("[stackpowers] pre-push blocked: " + (res.error ? res.error.message : (res.stdout || res.stderr || "gate failed")) + "\\n");
  process.exit(1);
}
' "$REPO_ROOT"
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
  const hookPath = path.join(hooksInfo.hooksDir, 'pre-push');
  const exists = fs.existsSync(hookPath);
  if (exists) {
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
