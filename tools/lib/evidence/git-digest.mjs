import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { probeGitState } from '../checkpoint/validate.mjs';
import { resolveGitWorktreeRoot, unquoteGitPath } from '../diff-core.mjs';

export const AUTO_LINKED_DEP_DIRS = new Set(['node_modules', '.venv', 'venv']);

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function isContainedPath(candidatePath, baseDirPath) {
  const normBase = path.resolve(baseDirPath);
  const normTarget = path.resolve(candidatePath);
  const rel =
    process.platform === 'win32'
      ? path.relative(normBase.toLowerCase(), normTarget.toLowerCase())
      : path.relative(normBase, normTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function safeRealPath(p) {
  if (!p || typeof p !== 'string') return null;
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export function sameResolvedPath(a, b) {
  if (!a || !b) return false;
  const ra = safeRealPath(a);
  const rb = safeRealPath(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function findGitMarker(startDir) {
  if (!startDir || typeof startDir !== 'string') return null;
  let dir = path.resolve(startDir);
  let startStat;
  try {
    startStat = fs.statSync(dir);
  } catch {
    return null;
  }
  if (!startStat.isDirectory()) dir = path.dirname(dir);
  while (true) {
    const dotGit = path.join(dir, '.git');
    const st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
    if (st) {
      if (st.isDirectory()) return { root: dir, dotGit, kind: 'directory' };
      if (st.isFile()) {
        let kind = 'file';
        try {
          if (/^\s*gitdir:\s*\S+/im.test(fs.readFileSync(dotGit, 'utf8'))) kind = 'worktree';
        } catch {
        }
        return { root: dir, dotGit, kind };
      }
      if (st.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(dotGit);
          if (targetStat.isDirectory()) return { root: dir, dotGit, kind: 'directory' };
          if (targetStat.isFile()) return { root: dir, dotGit, kind: 'file' };
        } catch {
        }
        return { root: dir, dotGit, kind: 'symlink' };
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function isGitUnavailableError(err) {
  if (!err) return false;
  const code = err.code || err.errno;
  if (code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'ENOEXEC') {
    return true;
  }
  const msg = String(err.message || '');
  return /\b(?:ENOENT|EACCES|ENOEXEC)\b/i.test(msg) || /spawn(?:Sync)?\s+git\b/i.test(msg);
}

export function probeGitBinary() {
  try {
    const out = execFileSync('git', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
      shell: false,
    });
    return { available: true, version: out.trim() || null, code: null, error: null };
  } catch (err) {
    const detail = (err?.stderr ? String(err.stderr).trim() : '') || err?.message || 'git executable unavailable';
    return { available: false, version: null, code: 'E10_GIT_UNAVAILABLE', error: detail };
  }
}

function formatGitUnavailableError(marker, detail = null) {
  const suffix = detail ? ` (${detail})` : '';
  return `E10_GIT_UNAVAILABLE: Git repository detected at ${marker.root} (.git ${marker.kind}), but git executable is unavailable on PATH${suffix}.`;
}

export function resolveGitHead(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  try {
    const out = execFileSync('git', ['-C', absRepo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
      shell: false,
    });
    const sha = out.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function parsePorcelainStatusPath(line) {
  const raw = String(line || '');
  let p = raw.slice(3).trim();
  if (!raw.startsWith('?? ')) {
    let inQuote = false;
    for (let i = 0; i < p.length; i++) {
      const ch = p[i];
      if (inQuote) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === '"') inQuote = false;
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        continue;
      }
      if (p.startsWith(' -> ', i)) {
        p = p.slice(i + 4).trim();
        break;
      }
    }
  }
  return unquoteGitPath(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveCommonRepoRoot(worktreeDir) {
  if (!worktreeDir) return null;
  try {
    const commonDir = execFileSync(
      'git',
      ['-C', path.resolve(worktreeDir), 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, shell: false },
    ).trim();
    if (commonDir && path.basename(commonDir).toLowerCase() === '.git') {
      return path.dirname(commonDir);
    }
  } catch {
  }
  return null;
}

export function isAutoLinkedWorktreeDep(worktreeDir, porcelainLine) {
  if (!worktreeDir) return false;
  const raw = String(porcelainLine || '');
  if (!raw.startsWith('?? ')) return false;
  const rel = parsePorcelainStatusPath(raw).replace(/\/+$/, '');
  const topDir = rel.split('/')[0];
  if (!AUTO_LINKED_DEP_DIRS.has(topDir)) return false;

  const absWorktree = path.resolve(worktreeDir);
  const mainRoot = resolveCommonRepoRoot(absWorktree);
  if (!mainRoot) return false;
  try {
    const realWtRoot = fs.realpathSync.native(absWorktree);
    const realMainRoot = fs.realpathSync.native(mainRoot);
    const sameRoot =
      process.platform === 'win32'
        ? realWtRoot.toLowerCase() === realMainRoot.toLowerCase()
        : realWtRoot === realMainRoot;
    if (sameRoot) return false;

    const wtTarget = path.join(absWorktree, topDir);
    const mainTarget = path.join(mainRoot, topDir);
    if (!fs.lstatSync(wtTarget).isSymbolicLink()) return false;
    if (fs.lstatSync(mainTarget).isSymbolicLink()) return false;
    const realWt = fs.realpathSync.native(wtTarget);
    const realMain = fs.realpathSync.native(mainTarget);
    return process.platform === 'win32'
      ? realWt.toLowerCase() === realMain.toLowerCase()
      : realWt === realMain;
  } catch {
    return false;
  }
}

const repoPrefixCache = new Map();

function resolveRepoPrefix(repoDir) {
  if (!repoDir) return '';
  const key = path.resolve(repoDir);
  if (repoPrefixCache.has(key)) return repoPrefixCache.get(key);
  let prefix = '';
  try {
    prefix = execFileSync('git', ['-C', key, 'rev-parse', '--show-prefix'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim().replace(/\\/g, '/');
  } catch {
    prefix = '';
  }
  if (repoPrefixCache.size > 256) repoPrefixCache.clear();
  repoPrefixCache.set(key, prefix);
  return prefix;
}

export function isIgnorableUntrackedStateLine(porcelainLine, repoDir = null) {
  const raw = String(porcelainLine || '');
  if (!raw.startsWith('?? ')) return false;
  if (repoDir && isAutoLinkedWorktreeDep(repoDir, raw)) {
    return true;
  }
  const fullRel = parsePorcelainStatusPath(raw);
  if (fullRel.split('/').includes('..')) return false;
  const prefix = resolveRepoPrefix(repoDir);
  if (prefix) {
    const matchesPrefix =
      process.platform === 'win32'
        ? fullRel.toLowerCase().startsWith(prefix.toLowerCase())
        : fullRel.startsWith(prefix);
    if (!matchesPrefix) return false;
  }
  const rel = prefix ? fullRel.slice(prefix.length) : fullRel;
  const lower = rel.toLowerCase();
  if (lower.startsWith('.stackpowers/') && /\.(?:json|diff|patch|log|txt|md|ya?ml|tsv)$/.test(lower)) {
    return true;
  }
  if (/^\.stackpowers\/(?:verify|verifiers)\//.test(lower)) {
    return true;
  }
  if (rel === '.stackpowers/runs/dispatch-ledger.jsonl') return true;
  if (/^\.stackpowers\/runs\/[A-Za-z0-9._-]+\/trace\.jsonl$/.test(rel)) return true;
  return false;
}

export function probeRepoCleanliness(repoDir) {
  if (!repoDir) {
    return { isGitRepo: false, gitUnavailable: false, head: null, branch: null, dirty: false, dirtyFiles: [] };
  }
  const resolved = path.resolve(repoDir);
  const marker = findGitMarker(resolved);
  const git = probeGitState(resolved);
  if (!git.isGitRepo) {
    if (marker) {
      const bin = probeGitBinary();
      if (!bin.available) {
        return {
          isGitRepo: true,
          gitUnavailable: true,
          code: 'E10_GIT_UNAVAILABLE',
          error: formatGitUnavailableError(marker, bin.error),
          head: null,
          branch: null,
          dirty: null,
          dirtyFiles: [],
        };
      }
    }
    return { ...git, isGitRepo: false, gitUnavailable: false, dirty: false, dirtyFiles: [] };
  }
  const dirtyFiles = git.dirtyFiles.filter((line) => !isIgnorableUntrackedStateLine(line, repoDir));
  return {
    ...git,
    gitUnavailable: false,
    dirty: dirtyFiles.length > 0,
    dirtyFiles,
  };
}

export function computeBufferSha256(buf) {
  if (!buf) return null;
  return `sha256:${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)}`;
}

export function computeFileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  return computeBufferSha256(buf);
}

export function computeGitBlobSha256({ base, source, verifierRef, expectedDigest = null }) {
  if (!isNonEmptyString(verifierRef) || !isContainedPath(source, base)) return null;
  const cleanRef = verifierRef.trim();
  if (cleanRef.startsWith('-')) return null;
  const gitRoot = resolveGitWorktreeRoot(base);
  if (!gitRoot) return null;
  const realGitRoot = safeRealPath(gitRoot);
  const realBase = safeRealPath(base);
  const relBaseFromGit = path.relative(realGitRoot, realBase);
  if (relBaseFromGit.startsWith('..') || path.isAbsolute(relBaseFromGit)) return null;
  const relSourceFromBase = path.relative(path.resolve(base), path.resolve(source));
  if (!relSourceFromBase || relSourceFromBase.startsWith('..') || path.isAbsolute(relSourceFromBase)) return null;
  const relFromGit = relBaseFromGit
    ? path.posix.join(relBaseFromGit.replace(/\\/g, '/'), relSourceFromBase.replace(/\\/g, '/'))
    : relSourceFromBase.replace(/\\/g, '/');
  if (!relFromGit || relFromGit.startsWith('..') || relFromGit.startsWith('/')) return null;
  try {
    const lsOut = execFileSync('git', ['-C', gitRoot, 'ls-tree', cleanRef, '--', relFromGit], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      shell: false,
    }).trim();
    if (!/^100(?:644|755) blob [0-9a-f]{40,64}\t/.test(lsOut)) return null;
    const buf = execFileSync('git', ['-C', gitRoot, 'show', `${cleanRef}:${relFromGit}`], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      shell: false,
    });
    const rawDigest = computeBufferSha256(buf);
    if (expectedDigest && rawDigest !== expectedDigest && process.platform === 'win32' && !buf.includes(0)) {
      const crlfBuf = Buffer.from(buf.toString('utf8').replace(/\r?\n/g, '\r\n'), 'utf8');
      if (computeBufferSha256(crlfBuf) === expectedDigest) return expectedDigest;
    }
    return rawDigest;
  } catch {
    return null;
  }
}

export function resolveGitTreeSha(repoDir, ref = 'HEAD') {
  if (!repoDir || typeof ref !== 'string') return null;
  const cleanRef = ref.trim();
  if (!cleanRef || cleanRef.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${cleanRef}^{tree}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15000,
      shell: false,
    });
    const sha = out.trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}
