import fs from 'node:fs';
import path from 'node:path';
import { findContractRepoRoot } from '../contract-root.mjs';
import { resolveGitWorktreeRoot } from '../diff-core.mjs';

const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

export function resolvePathAgainst(baseDir, inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  const trimmed = inputPath.trim();
  if (!trimmed) return null;
  if (path.isAbsolute(trimmed)) return path.resolve(trimmed);
  return path.resolve(baseDir || process.cwd(), trimmed);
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

export function normalizePathKey(p) {
  const real = safeRealPath(p);
  if (!real) return null;
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function canonicalizeTargetPath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    const suffix = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(path.basename(cursor));
      cursor = parent;
      try {
        return path.join(fs.realpathSync.native(cursor), ...suffix.reverse());
      } catch {
        // walk up to nearest existing ancestor
      }
    }
  }
}

export function isStrictlyInsideDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? canonicalizeTargetPath(p).toLowerCase() : canonicalizeTargetPath(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function isWithinDir(targetPath, baseDir) {
  const targetKey = normalizePathKey(targetPath);
  const baseKey = normalizePathKey(baseDir);
  if (!targetKey || !baseKey) return false;
  return targetKey === baseKey || targetKey.startsWith(`${baseKey}${path.sep}`);
}

export function isDefaultSensitivePath(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/');
  if (!norm) return false;
  if (DEFAULT_SENSITIVE_DIR_RE.test(norm)) return true;
  const base = norm.split('/').pop() || '';
  if (DEFAULT_SENSITIVE_EXAMPLE_RE.test(base)) return false;
  return DEFAULT_SENSITIVE_BASENAME_RE.test(base);
}

export function isProtectedContractOrStateDir(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!norm) return false;
  return (
    norm === '.stackpowers' ||
    norm.endsWith('/.stackpowers') ||
    norm === '.stackpowers/contract.json' ||
    norm.endsWith('/.stackpowers/contract.json')
  );
}

export function hasActiveContractAt(dir) {
  if (!dir) return false;
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  try {
    const st = fs.lstatSync(contractFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return false;
    const parsed = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    return Boolean(parsed && typeof parsed === 'object' && parsed.active !== false);
  } catch {
    return fs.existsSync(contractFile);
  }
}

export function validateVerifierOutPath(outPath, { repoDir = null, contractPath = null } = {}) {
  if (!outPath || typeof outPath !== 'string' || !outPath.trim()) return { ok: true };
  const lexicalAbs = path.resolve(outPath);
  const canonicalAbs = canonicalizeTargetPath(lexicalAbs);

  for (const candidate of [lexicalAbs, canonicalAbs]) {
    if (isProtectedContractOrStateDir(candidate)) {
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Refusing to overwrite protected contract or .stackpowers directory: ${outPath}`,
      };
    }
    if (isDefaultSensitivePath(candidate)) {
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Refusing to write output to sensitive path: ${outPath}`,
      };
    }
  }

  if (contractPath && typeof contractPath === 'string' && contractPath.trim()) {
    const canonContract = canonicalizeTargetPath(path.resolve(contractPath));
    const k1 = process.platform === 'win32' ? canonicalAbs.toLowerCase() : canonicalAbs;
    const k2 = process.platform === 'win32' ? canonContract.toLowerCase() : canonContract;
    if (k1 === k2) {
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Refusing to overwrite contract file: ${outPath}`,
      };
    }
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  let repoContractRoot = null;
  if (resolvedRepo) {
    try {
      repoContractRoot = findContractRepoRoot(resolvedRepo);
    } catch {
      repoContractRoot = null;
    }
  }
  let targetContractRoot = null;
  try {
    targetContractRoot = findContractRepoRoot(path.dirname(canonicalAbs));
  } catch {
    targetContractRoot = null;
  }

  const repoHasActiveContract = Boolean(repoContractRoot && hasActiveContractAt(repoContractRoot));
  const targetHasActiveContract = Boolean(targetContractRoot && hasActiveContractAt(targetContractRoot));
  const insideResolvedRepo = Boolean(
    resolvedRepo &&
    (isWithinDir(canonicalAbs, resolvedRepo) || isWithinDir(lexicalAbs, resolvedRepo)),
  );

  if (repoHasActiveContract || targetHasActiveContract || insideResolvedRepo) {
    const allowedSpDirs = [];
    if (resolvedRepo) allowedSpDirs.push(path.join(resolvedRepo, '.stackpowers'));
    if (repoContractRoot) allowedSpDirs.push(path.join(repoContractRoot, '.stackpowers'));
    if (!resolvedRepo && targetContractRoot) allowedSpDirs.push(path.join(targetContractRoot, '.stackpowers'));
    const confined = allowedSpDirs.some((spDir) => isStrictlyInsideDir(canonicalAbs, spDir));
    if (!confined) {
      const anchor = repoContractRoot || resolvedRepo || targetContractRoot;
      return {
        ok: false,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: Output path must reside inside ${path.join(anchor, '.stackpowers')}: ${outPath}`,
      };
    }
  }

  return { ok: true, resolvedOutPath: lexicalAbs, canonicalOutPath: canonicalAbs };
}

export function hasGitOrContractMarker(dir) {
  if (!dir) return false;
  try {
    return Boolean(
      fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false }) ||
      fs.lstatSync(path.join(dir, '.stackpowers', 'contract.json'), { throwIfNoEntry: false }),
    );
  } catch {
    return false;
  }
}

export function inferRepoRoot(startDir) {
  if (!startDir) return null;
  const resolvedStart = path.resolve(startDir);
  if (!fs.existsSync(resolvedStart)) return null;
  let candidate = null;
  try {
    candidate = findContractRepoRoot(resolvedStart);
  } catch {
    candidate = null;
  }
  if (!candidate) {
    candidate = resolveGitWorktreeRoot(resolvedStart);
  }
  if (!candidate || !fs.existsSync(candidate) || !hasGitOrContractMarker(candidate)) {
    return null;
  }
  return path.resolve(candidate);
}

export function readableControl(file, repo) {
  try {
    const target = fs.realpathSync(file);
    const nativeTarget = fs.realpathSync.native(file);
    if (repo) {
      const realRepo = fs.realpathSync.native(repo);
      const rel =
        process.platform === 'win32'
          ? path.relative(realRepo.toLowerCase(), nativeTarget.toLowerCase())
          : path.relative(realRepo, nativeTarget);
      if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) return null;
    }
    if (!fs.statSync(nativeTarget).isFile()) return null;
    fs.accessSync(nativeTarget, fs.constants.R_OK);
    return target;
  } catch {
    return null;
  }
}
