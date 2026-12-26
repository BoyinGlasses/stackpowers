import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveGitWorktreeRoot } from '../diff-core.mjs';
import {
  checkReadOnlyActiveContract,
  guardCliWritePath,
  isStrictlyInsideDir,
} from '../verifier/out-path.mjs';

export const CANDIDATE_SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const ARENA_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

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

export function validateCandidateName(name) {
  if (typeof name !== 'string' || !name.trim()) {
    return { ok: false, error: 'Candidate name must be a non-empty string' };
  }
  const trimmed = name.trim();
  if (!CANDIDATE_SLUG_RE.test(trimmed) || trimmed.length > 64) {
    return {
      ok: false,
      error: `Invalid candidate slug "${trimmed}": must match ^[a-z0-9][a-z0-9._-]*$ (<=64 chars)`,
    };
  }
  if (trimmed.includes('..') || WINDOWS_RESERVED_RE.test(trimmed)) {
    return { ok: false, error: `Unsafe candidate slug "${trimmed}"` };
  }
  return { ok: true, value: trimmed };
}

function normalizeCandidates(input) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',')
      : [];
  const cleaned = [];
  const seen = new Set();
  for (const item of raw) {
    const chk = validateCandidateName(item);
    if (!chk.ok) return { ok: false, error: chk.error };
    if (seen.has(chk.value)) {
      return { ok: false, error: `Duplicate candidate name "${chk.value}"` };
    }
    seen.add(chk.value);
    cleaned.push(chk.value);
  }
  if (cleaned.length < 2 || cleaned.length > 3) {
    return {
      ok: false,
      error: `sp arena prepare requires 2 to 3 candidates (got ${cleaned.length})`,
    };
  }
  return { ok: true, candidates: cleaned };
}

export function resolveArenaLocation(arenaRef, repoDir = process.cwd()) {
  if (typeof arenaRef !== 'string' || !arenaRef.trim()) {
    return { ok: false, exitCode: 2, error: 'Missing arena reference (--arena <id|path>)' };
  }
  const absRepo = path.resolve(repoDir || process.cwd());
  const gitRoot = resolveGitWorktreeRoot(absRepo) || absRepo;
  const trimmed = arenaRef.trim();

  const tryDirs = [];
  const direct = path.isAbsolute(trimmed) ? trimmed : path.resolve(trimmed);
  if (fs.existsSync(direct)) {
    const st = fs.statSync(direct);
    if (st.isFile() && path.basename(direct) === 'arena.json') {
      tryDirs.push(path.dirname(direct));
    } else if (st.isDirectory()) {
      tryDirs.push(direct);
    }
  }
  const runsDir = path.join(gitRoot, '.stackpowers', 'runs');
  if (!trimmed.includes('/') && !trimmed.includes('\\') && !trimmed.includes('..')) {
    tryDirs.push(path.join(runsDir, `arena-${trimmed}`));
    tryDirs.push(path.join(runsDir, trimmed));
  } else if (!path.isAbsolute(trimmed)) {
    tryDirs.push(path.resolve(gitRoot, trimmed));
  }

  for (const candidateDir of tryDirs) {
    const manifestPath = path.join(candidateDir, 'arena.json');
    if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (!manifest || !manifest.arena_id || !Array.isArray(manifest.candidates) || !manifest.worktrees) {
          return { ok: false, exitCode: 2, error: `Malformed arena manifest: ${manifestPath}` };
        }
        return {
          ok: true,
          repoRoot: gitRoot,
          arenaDir: path.resolve(candidateDir),
          manifestPath: path.resolve(manifestPath),
          manifest,
        };
      } catch (err) {
        return { ok: false, exitCode: 2, error: `Invalid JSON in arena manifest ${manifestPath}: ${err.message}` };
      }
    }
  }

  return { ok: false, exitCode: 2, error: `Arena not found for "${arenaRef}" under ${runsDir}` };
}

export function prepareArena({
  candidates,
  repoDir = process.cwd(),
  arenaId = null,
  dryRun = false,
} = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }
  const gitRoot = resolveGitWorktreeRoot(absRepo);
  if (!gitRoot) {
    return { ok: false, exitCode: 2, error: `Directory is not a git repository: ${absRepo}` };
  }

  const roCheck = checkReadOnlyActiveContract([gitRoot], 'sp arena prepare');
  if (!roCheck.ok) return roCheck;

  const parsed = normalizeCandidates(candidates);
  if (!parsed.ok) return { ok: false, exitCode: 2, error: parsed.error };

  let id = arenaId ? String(arenaId).trim() : `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  if (!ARENA_ID_RE.test(id) || id.includes('..') || WINDOWS_RESERVED_RE.test(id)) {
    return { ok: false, exitCode: 2, error: `Invalid arena id "${id}": must match ^[a-z0-9][a-z0-9._-]{0,63}$` };
  }

  const headRes = runGit(gitRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!headRes.ok || !headRes.stdout) {
    return { ok: false, exitCode: 2, error: `Cannot resolve HEAD commit in ${gitRoot}: ${headRes.stderr}` };
  }
  const baseSha = headRes.stdout;

  const runsDir = path.join(gitRoot, '.stackpowers', 'runs');
  const arenaDir = path.join(runsDir, `arena-${id}`);
  if (!isStrictlyInsideDir(arenaDir, runsDir)) {
    return { ok: false, exitCode: 2, error: `Arena directory escapes .stackpowers/runs: ${arenaDir}` };
  }
  const manifestPath = path.join(arenaDir, 'arena.json');
  const guard = guardCliWritePath(manifestPath, {
    repoDir: gitRoot,
    confineToStackpowers: true,
    toolName: 'sp arena prepare',
  });
  if (!guard.ok) return guard;

  const worktrees = {};
  for (const name of parsed.candidates) {
    worktrees[name] = path.join(arenaDir, name);
  }

  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      dry_run: true,
      arena_id: id,
      base_sha: baseSha,
      arena_dir: arenaDir,
      manifest_path: manifestPath,
      candidates: parsed.candidates,
      worktrees,
    };
  }

  if (fs.existsSync(manifestPath)) {
    return { ok: false, exitCode: 2, error: `Arena "${id}" already exists at ${arenaDir}` };
  }

  fs.mkdirSync(arenaDir, { recursive: true });
  const created = [];
  for (const name of parsed.candidates) {
    const wtPath = worktrees[name];
    const addRes = runGit(gitRoot, ['worktree', 'add', '--detach', wtPath, baseSha], 30000);
    if (!addRes.ok) {
      for (const prev of created) {
        runGit(gitRoot, ['worktree', 'remove', '--force', prev], 15000);
      }
      runGit(gitRoot, ['worktree', 'prune'], 15000);
      fs.rmSync(arenaDir, { recursive: true, force: true });
      return {
        ok: false,
        exitCode: 2,
        error: `Failed to create worktree for candidate "${name}": ${addRes.stderr}`,
      };
    }
    created.push(wtPath);
  }

  const manifest = {
    schema_version: '1.0.0',
    arena_id: id,
    created_at: new Date().toISOString(),
    repo_dir: gitRoot,
    base_sha: baseSha,
    candidates: parsed.candidates,
    worktrees,
  };
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    ok: true,
    exitCode: 0,
    dry_run: false,
    arena_id: id,
    base_sha: baseSha,
    arena_dir: arenaDir,
    manifest_path: manifestPath,
    candidates: parsed.candidates,
    worktrees,
  };
}
