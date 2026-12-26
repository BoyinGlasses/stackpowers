import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  checkReadOnlyActiveContract,
  isStrictlyInsideDir,
} from '../verifier/out-path.mjs';
import { resolveArenaLocation } from './prepare.mjs';

function runGit(repoDir, args, timeout = 20000) {
  try {
    const stdout = execFileSync('git', ['-C', path.resolve(repoDir), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      shell: false,
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || '').trim() || err.message,
    };
  }
}

export function cleanupArena({
  arenaRef,
  repoDir = process.cwd(),
  dryRun = false,
} = {}) {
  const loc = resolveArenaLocation(arenaRef, repoDir);
  if (!loc.ok) return loc;

  const { repoRoot, arenaDir, manifest } = loc;
  const roCheck = checkReadOnlyActiveContract([repoRoot], 'sp arena cleanup');
  if (!roCheck.ok) return roCheck;

  const runsDir = path.join(repoRoot, '.stackpowers', 'runs');
  if (!isStrictlyInsideDir(arenaDir, runsDir)) {
    return {
      ok: false,
      exitCode: 2,
      code: 'E33_OUT_PATH_FORBIDDEN',
      error: `Refusing to clean arena directory outside .stackpowers/runs/: ${arenaDir}`,
    };
  }

  const removedWorktrees = [];
  for (const name of manifest.candidates) {
    const wtPath = manifest.worktrees?.[name];
    if (typeof wtPath !== 'string' || !wtPath.trim()) continue;
    const resolvedWt = path.resolve(wtPath);
    if (!isStrictlyInsideDir(resolvedWt, arenaDir)) {
      return {
        ok: false,
        exitCode: 2,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `Refusing to remove worktree outside arena dir: ${resolvedWt}`,
      };
    }
    if (!dryRun) {
      runGit(repoRoot, ['worktree', 'remove', '--force', resolvedWt], 20000);
      if (fs.existsSync(resolvedWt)) {
        fs.rmSync(resolvedWt, { recursive: true, force: true });
      }
    }
    removedWorktrees.push({ candidate: name, path: resolvedWt });
  }

  if (!dryRun) {
    runGit(repoRoot, ['worktree', 'prune'], 15000);
    if (fs.existsSync(arenaDir)) {
      fs.rmSync(arenaDir, { recursive: true, force: true });
    }
  }

  return {
    ok: true,
    exitCode: 0,
    dry_run: Boolean(dryRun),
    arena_id: manifest.arena_id,
    arena_dir: arenaDir,
    removed_worktrees: removedWorktrees,
    pruned: !dryRun,
    removed_arena_dir: !dryRun,
  };
}
