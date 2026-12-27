import fs from 'node:fs';
import path from 'node:path';
import { isReadOnlyContract, resolveAuthority } from '../authority.mjs';
import { findContractRepoRoot, isValidClosedContract } from '../contract-root.mjs';
import { normalizePosix, pathMatchesAllowed, resolveGitWorktreeRoot } from '../diff-core.mjs';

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

function isProtectedStateDir(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm === '.stackpowers' || norm.endsWith('/.stackpowers');
}

function isProtectedContractFile(targetPath) {
  const norm = String(targetPath || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm === '.stackpowers/contract.json' || norm.endsWith('/.stackpowers/contract.json');
}

export function isProtectedContractOrStateDir(targetPath) {
  return isProtectedStateDir(targetPath) || isProtectedContractFile(targetPath);
}

export function readReplaceableClosedContract(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const absPath = path.resolve(filePath);
  const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    if (!isValidClosedContract(parsed)) return null;
    if (!resolveAuthority({ contract: parsed }).ok) return null;
    return parsed;
  } catch {
    return null;
  }
}

function inspectContractAt(dir) {
  if (!dir) return { exists: false, active: false, readOnly: false, contract: null, root: null, reason: null };
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  try {
    const st = fs.lstatSync(contractFile, { throwIfNoEntry: false });
    if (!st) return { exists: false, active: false, readOnly: false, contract: null, root: dir, reason: null };
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        exists: true,
        active: true,
        readOnly: true,
        contract: null,
        root: dir,
        reason: 'Protected contract is not a regular file',
      };
    }
    const parsed = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        exists: true,
        active: true,
        readOnly: true,
        contract: null,
        root: dir,
        reason: 'Malformed contract JSON',
      };
    }
    if (parsed.active === false) {
      if (isValidClosedContract(parsed) && resolveAuthority({ contract: parsed }).ok) {
        return { exists: true, active: false, readOnly: false, contract: parsed, root: dir, reason: null };
      }
      return {
        exists: true,
        active: true,
        readOnly: true,
        contract: parsed,
        root: dir,
        reason: 'Closed contract is missing required audit fields or valid authority',
      };
    }
    const hasAuthority = Boolean(parsed.endpoint || parsed.authority);
    const readOnly = !hasAuthority || isReadOnlyContract(parsed);
    return { exists: true, active: true, readOnly, contract: parsed, root: dir, reason: null };
  } catch {
    const exists = fs.existsSync(contractFile);
    return {
      exists,
      active: exists,
      readOnly: exists,
      contract: null,
      root: dir,
      reason: exists ? 'Unreadable contract JSON' : null,
    };
  }
}

export function hasActiveContractAt(dir) {
  return inspectContractAt(dir).active;
}

export function checkReadOnlyActiveContract(dirs, toolName = 'sp') {
  const list = Array.isArray(dirs) ? dirs : [dirs];
  const checkedRoots = new Set();
  for (const dir of list) {
    if (!dir || typeof dir !== 'string' || !dir.trim()) continue;
    let root = null;
    try {
      root = findContractRepoRoot(path.resolve(dir));
    } catch (err) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E15_READ_ONLY_CONTRACT',
        error: `E15_READ_ONLY_CONTRACT: ${toolName} refuses to write because repository metadata is unreadable (${err.message})`,
      };
    }
    if (!root) continue;
    const key = normalizePathKey(root) || root;
    if (checkedRoots.has(key)) continue;
    checkedRoots.add(key);
    const info = inspectContractAt(root);
    if (info.active && info.readOnly) {
      const detail = info.reason ? ` (${info.reason})` : '';
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E15_READ_ONLY_CONTRACT',
        error: `E15_READ_ONLY_CONTRACT: ${toolName} refuses to write while a Read-Only or invalid active contract is in force at ${root}${detail}`,
      };
    }
  }
  return { ok: true };
}

export function guardCliWritePath(
  outPath,
  {
    repoDir = null,
    contractPath = null,
    allowNewContractInit = false,
    confineToStackpowers = false,
    toolName = 'sp',
  } = {},
) {
  if (!outPath || typeof outPath !== 'string' || !outPath.trim()) {
    return { ok: true };
  }
  const lexicalAbs = path.resolve(outPath);
  const canonicalAbs = canonicalizeTargetPath(lexicalAbs);

  // 1. Fail closed if any enclosing repo has an active Read-Only or tampered contract.
  const roCheck = checkReadOnlyActiveContract([repoDir, path.dirname(canonicalAbs), path.dirname(lexicalAbs)], toolName);
  if (!roCheck.ok) return roCheck;

  const safeFindRoot = (dir) => {
    if (!dir) return null;
    try {
      return findContractRepoRoot(path.resolve(dir));
    } catch {
      return null;
    }
  };
  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  const repoContractRoot = resolvedRepo ? safeFindRoot(resolvedRepo) : null;
  const targetContractRoot = safeFindRoot(path.dirname(canonicalAbs));
  const anyActiveContract =
    Boolean(repoContractRoot && hasActiveContractAt(repoContractRoot)) ||
    Boolean(targetContractRoot && hasActiveContractAt(targetContractRoot));

  // 2. Block protected .stackpowers/contract.json (unless new contract init) and sensitive paths.
  for (const candidate of [lexicalAbs, canonicalAbs]) {
    if (isProtectedStateDir(candidate)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: ${toolName} refuses to overwrite protected .stackpowers directory: ${outPath}`,
      };
    }
    if (isProtectedContractFile(candidate)) {
      const lexStat = fs.lstatSync(lexicalAbs, { throwIfNoEntry: false });
      const canStat = fs.lstatSync(canonicalAbs, { throwIfNoEntry: false });
      const exists = Boolean(lexStat || canStat);
      const replaceableClosed =
        allowNewContractInit &&
        exists &&
        !anyActiveContract &&
        Boolean(lexStat?.isFile() && !lexStat.isSymbolicLink()) &&
        Boolean(canStat?.isFile() && !canStat.isSymbolicLink()) &&
        Boolean(readReplaceableClosedContract(canonicalAbs));
      if (!allowNewContractInit || anyActiveContract || (exists && !replaceableClosed)) {
        return {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E33_OUT_PATH_FORBIDDEN',
          error: `E33_OUT_PATH_FORBIDDEN: ${toolName} refuses to overwrite protected contract file: ${outPath}`,
        };
      }
    }
    if (isDefaultSensitivePath(candidate)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: ${toolName} refuses to write output to sensitive path: ${outPath}`,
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
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: ${toolName} refuses to overwrite contract file: ${outPath}`,
      };
    }
  }

  // 3. Enforce .stackpowers/ confinement when required (verify/checkpoint).
  if (confineToStackpowers) {
    const vRes = validateVerifierOutPath(outPath, { repoDir, contractPath });
    if (!vRes.ok) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: vRes.code,
        error: vRes.error,
      };
    }
  }

  // 4. Enforce active writable contract scope.allowed_paths / scope.denied_paths for in-repo targets outside .stackpowers/.
  const checkedRoots = new Set();
  for (const root of [repoContractRoot, targetContractRoot]) {
    if (!root) continue;
    const key = normalizePathKey(root) || root;
    if (checkedRoots.has(key)) continue;
    checkedRoots.add(key);
    const info = inspectContractAt(root);
    if (!info.active || !info.contract) continue;
    if (!isWithinDir(canonicalAbs, root) && !isWithinDir(lexicalAbs, root)) continue;
    const spDir = path.join(root, '.stackpowers');
    if (isStrictlyInsideDir(canonicalAbs, spDir)) continue;

    const allowed = Array.isArray(info.contract.scope?.allowed_paths) ? info.contract.scope.allowed_paths : [];
    const denied = Array.isArray(info.contract.scope?.denied_paths) ? info.contract.scope.denied_paths : [];
    const normalizedDenied = denied.map((p) => String(p || '').replace(/^!/, '').trim()).filter(Boolean);
    const rel = normalizePosix(path.relative(canonicalizeTargetPath(root), canonicalAbs));
    if (normalizedDenied.length > 0 && pathMatchesAllowed(rel, normalizedDenied)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: ${toolName} refuses to write to denied contract path "${rel}": ${outPath}`,
      };
    }
    if (allowed.length > 0 && !pathMatchesAllowed(rel, allowed, { deniedPatterns: denied })) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E33_OUT_PATH_FORBIDDEN',
        error: `E33_OUT_PATH_FORBIDDEN: ${toolName} refuses to write outside contract scope.allowed_paths ("${rel}"): ${outPath}`,
      };
    }
  }

  return { ok: true, resolvedOutPath: lexicalAbs, canonicalOutPath: canonicalAbs };
}

export function validateVerifierOutPath(outPath, { repoDir = null, contractPath = null } = {}) {
  if (!outPath || typeof outPath !== 'string' || !outPath.trim()) return { ok: true };
  const lexicalAbs = resolvePathAgainst(repoDir, outPath);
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
