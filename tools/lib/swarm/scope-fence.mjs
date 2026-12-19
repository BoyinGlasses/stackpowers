import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { endpointRank, resolveAuthority } from '../authority.mjs';
import { isDeferredWorkPath, normalizePosix, pathMatchesAllowed } from '../diff-core.mjs';
import { AUTO_LINKED_DEP_DIRS, isAutoLinkedWorktreeDep } from '../evidence.mjs';
import { isNonEmptyString, runGit, validateTaskIdSlug, isInsideDir } from './helpers.mjs';

export function linkWorktreeDependencies(mainRepoDir, worktreeDir) {
  const linked = [];
  const absMain = path.resolve(mainRepoDir);
  const absWt = path.resolve(worktreeDir);
  if (absMain === absWt) return linked;

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const depName of AUTO_LINKED_DEP_DIRS) {
    const srcDep = path.join(absMain, depName);
    const dstDep = path.join(absWt, depName);
    if (!fs.existsSync(srcDep) || fs.existsSync(dstDep)) continue;
    try {
      const srcStat = fs.statSync(srcDep);
      if (!srcStat.isDirectory()) continue;
      // Never auto-link git-tracked folders!
      if (runGit(absMain, ['ls-files', '--error-unmatch', '--', depName], 3000).ok) continue;
      fs.symlinkSync(srcDep, dstDep, linkType);
      linked.push(depName);
    } catch {
      // Non-fatal if OS blocks symlink/junction or destination already exists
    }
  }
  return linked;
}

export function cleanupLinkedWorktreeDeps(worktreeDir) {
  const absWt = path.resolve(worktreeDir);
  for (const depName of AUTO_LINKED_DEP_DIRS) {
    const p = path.join(absWt, depName);
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        fs.rmSync(p, { recursive: false, force: true });
      }
    } catch {
      // ignore missing/non-link
    }
  }
}

export function workerScope(repoDir, contract, node) {
  const blocked = (error) => ({ ok: false, exitCode: 2, status: 'BLOCKED', code: 'WORKER_SCOPE_BLOCKED', task_id: node.id, error });
  const auth = resolveAuthority({ contract });
  if (!auth.ok || !auth.contract_authority || endpointRank(auth.allowed_endpoint) < endpointRank('implement-and-verify') ||
      contract.scope?.forbidden_writes === true || node.forbidden_writes === true || node.read_only === true) {
    return blocked('Worker requires write authority');
  }
  const rawDenied = [contract.scope?.denied_paths, node.denied_paths].filter((d) => d !== undefined);
  if (rawDenied.some((d) => !Array.isArray(d) || !d.every(isNonEmptyString))) {
    return blocked('denied_paths must be an array of non-empty strings');
  }
  const deniedPaths = rawDenied.flat().map((p) => p.trim());
  const policies = [contract.scope?.allowed_paths, node.allowed_paths].filter((p) => p !== undefined);
  const positives = (p) => p.filter((item) => !item.trim().startsWith('!'));
  if (!policies.length || policies.some((p) => !Array.isArray(p) || !p.length || !p.every(isNonEmptyString) || !positives(p).length)) {
    return blocked('Worker requires non-empty allowed_paths');
  }
  const opts = { deniedPatterns: deniedPaths };
  // Either side can be narrower. Require a witness before dispatch; the
  // post-commit fence checks actual paths against both original policies.
  if (policies.length === 2) {
    const [parent, task] = policies;
    const directWitness = (list) => positives(list).some((p) =>
      pathMatchesAllowed(p, parent, opts) && pathMatchesAllowed(p, task, opts));
    if (!directWitness(parent) && !directWitness(task)) {
      // Crossing globs (e.g. src/** and **/*.txt) can share concrete files
      // without either pattern matching the other pattern literally.
      const tracked = runGit(repoDir, ['ls-files', '-z']);
      if (!tracked.ok || !tracked.stdout.split('\0').some((file) => file && policies.every((p) => pathMatchesAllowed(file, p, opts)))) {
        return blocked('No provable overlap between contract and task allowed_paths');
      }
    }
  }
  return { ok: true, policies, deniedPaths };
}

export function evaluateWorkerScopeFence({
  repoDir,
  baseSha,
  headSha = 'HEAD',
  allowedPaths,
  contractPaths,
  deniedPaths = [],
  forbiddenWrites = false,
  readOnly = false,
} = {}) {
  const policies = [allowedPaths, contractPaths].filter((p) => p !== undefined);
  const explicitDenied = Array.isArray(deniedPaths) ? deniedPaths.filter(isNonEmptyString) : [];
  const denyWrites = forbiddenWrites === true || readOnly === true;
  const violations = [];
  if (!repoDir || typeof repoDir !== 'string') {
    return { ok: false, violations: [{ code: 'INVALID_REPO_DIR', message: 'Missing repoDir' }], changed_files: [] };
  }
  const absRepo = path.resolve(repoDir);

  let statusOut = '';
  try {
    statusOut = execFileSync('git', ['-C', absRepo, 'status', '--porcelain', '-uall'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      shell: false,
    });
  } catch (err) {
    return { ok: false, violations: [{ code: 'GIT_STATUS_FAILED', message: err.message }], changed_files: [] };
  }

  const dirtyFiles = statusOut
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean)
    .filter((line) => {
      let rel = line.slice(3).trim();
      if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1);
      rel = normalizePosix(rel).toLowerCase();
      if (line.startsWith('?? ') && rel.startsWith('.stackpowers/runs/')) return false;
      if (isAutoLinkedWorktreeDep(absRepo, line)) return false;
      return true;
    });

  if (dirtyFiles.length > 0) {
    violations.push({
      code: 'DIRTY_WORKTREE',
      files: dirtyFiles,
      message: `Worker left ${dirtyFiles.length} uncommitted file(s) in worktree`,
    });
  }

  const changedFiles = [];
  if (typeof baseSha === 'string' && baseSha.trim() && !baseSha.trim().startsWith('-') && !String(headSha).trim().startsWith('-')) {
    let rawDiff = '';
    try {
      rawDiff = execFileSync('git', ['-C', absRepo, 'diff', '--raw', '-z', `${baseSha.trim()}..${String(headSha).trim()}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
        shell: false,
      });
    } catch (err) {
      return { ok: false, violations: [{ code: 'GIT_DIFF_FAILED', message: err.message }], changed_files: [] };
    }

    const tokens = rawDiff.split('\0');
    let i = 0;
    while (i < tokens.length) {
      const meta = tokens[i++];
      if (!meta || !meta.startsWith(':')) continue;
      const parts = meta.slice(1).split(' ');
      const oldMode = parts[0] || '';
      const newMode = parts[1] || '';
      const status = parts[4] || '';
      const file1 = tokens[i++];
      let file2 = null;
      if (status.startsWith('R') || status.startsWith('C')) {
        file2 = tokens[i++];
      }
      const touched = [file1, file2].filter(Boolean).map((f) => normalizePosix(f));
      for (const rel of touched) {
        if (!changedFiles.includes(rel)) changedFiles.push(rel);
        const lower = rel.toLowerCase();
        if (oldMode === '120000' || newMode === '120000') {
          violations.push({ code: 'SYMLINK_FORBIDDEN', path: rel, message: `Worker diff introduces or modifies symlink: ${rel}` });
        }
        if ((lower === '.stackpowers' || lower.startsWith('.stackpowers/')) && !isDeferredWorkPath(rel)) {
          violations.push({ code: 'CONTROL_PLANE_TAMPERING', path: rel, message: `Worker commit is forbidden from modifying control-plane file: ${rel}` });
          continue;
        }
        if (denyWrites) {
          violations.push({ code: 'READ_ONLY_SCOPE_VIOLATION', path: rel, message: `Worker modified "${rel}" under read-only scope` });
          continue;
        }
        if (explicitDenied.length > 0 && pathMatchesAllowed(rel, explicitDenied.map((d) => d.replace(/^!/, '')))) {
          violations.push({ code: 'OUT_OF_SCOPE_EDIT', path: rel, denied_paths: explicitDenied, message: `Worker modified explicitly denied path "${rel}"` });
          continue;
        }
        for (const paths of policies) {
          if (!Array.isArray(paths) || !pathMatchesAllowed(rel, paths, { deniedPatterns: explicitDenied })) {
            violations.push({ code: 'OUT_OF_SCOPE_EDIT', path: rel, allowed_paths: paths, message: `Worker modified "${rel}" outside allowed_paths` });
            break;
          }
        }
      }
    }
  }

  return { ok: violations.length === 0, violations, changed_files: changedFiles, dirty_files: dirtyFiles };
}

export function resolveExternalWorktreePath(repoDir, taskId, worktreeRoot = null) {
  const idCheck = validateTaskIdSlug(taskId);
  if (!idCheck.ok) return idCheck;
  const absRepo = path.resolve(repoDir);
  const repoHash = crypto.createHash('sha256').update(absRepo.toLowerCase()).digest('hex').slice(0, 8);
  const repoSlug = path.basename(absRepo).replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'repo';
  const baseDir = worktreeRoot
    ? path.resolve(worktreeRoot)
    : path.join(os.tmpdir(), 'sp-worktrees', `${repoSlug}-${repoHash}`);
  const wtPath = path.resolve(baseDir, idCheck.value);

  if (!isInsideDir(wtPath, baseDir)) {
    return { ok: false, error: `Worktree path escapes baseDir: ${wtPath}` };
  }
  if (isInsideDir(wtPath, absRepo)) {
    return {
      ok: false,
      error: `Worktree path "${wtPath}" must reside outside main repository "${absRepo}" to preserve E07 cleanliness`,
    };
  }
  return { ok: true, worktreePath: wtPath, baseDir };
}
