import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveAuthority } from '../../tools/lib/authority.mjs';
import { findContractRepoRoot, isValidClosedContract } from '../../tools/lib/contract-root.mjs';

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_SP_BIN = path.resolve(path.dirname(__filename), '..', '..', 'bin', 'sp.mjs');

// Strip Windows NTFS Alternate Data Stream suffixes (`:<stream>`, `:<stream>:$DATA`, `::$DATA`)
// from the final path component while preserving drive letters (`C:\...`) and UNC prefixes.
export function stripNtfsStreamSuffix(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return targetPath;
  const driveMatch = /^([A-Za-z]:)(.*)$/.exec(targetPath);
  const prefix = driveMatch ? driveMatch[1] : '';
  const rest = driveMatch ? driveMatch[2] : targetPath;
  const lastSep = Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\'));
  const dirPart = lastSep >= 0 ? rest.slice(0, lastSep + 1) : '';
  const base = lastSep >= 0 ? rest.slice(lastSep + 1) : rest;
  if (!base || /^[A-Za-z]:$/.test(base)) return targetPath;
  const colonIdx = base.indexOf(':');
  if (colonIdx <= 0) return targetPath;
  return `${prefix}${dirPart}${base.slice(0, colonIdx)}`;
}

export function canonicalizePath(targetPath) {
  const cleaned = stripNtfsStreamSuffix(targetPath);
  const resolved = stripNtfsStreamSuffix(path.resolve(cleaned));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so new files inside 8.3 short-path
    // or symlinked directories still canonicalize to the real target root.
    const suffix = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(stripNtfsStreamSuffix(path.basename(cursor)));
      cursor = parent;
      try {
        const realAncestor = fs.realpathSync.native(cursor);
        return path.join(realAncestor, ...suffix.reverse());
      } catch {
        // continue walking up
      }
    }
  }
}

export function normPathKey(p) {
  const canonical = canonicalizePath(p);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function findGitWorktreeRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// A linked worktree that inherits the main checkout's contract is gated
// against its own root and HEAD, never the inherited main checkout.
export function resolveTargetWorktreeRoot(dir, repoRoot) {
  const wtRoot = dir ? findGitWorktreeRoot(dir) : null;
  if (!wtRoot || normPathKey(wtRoot) === normPathKey(repoRoot)) return repoRoot;
  const inherited = findContractRepoRoot(wtRoot);
  return inherited && normPathKey(inherited) === normPathKey(repoRoot) ? wtRoot : repoRoot;
}

export function formatNodeCliCommand(cliPath) {
  const clean = String(cliPath || '').trim();
  if (!clean) return 'node bin/sp.mjs';
  if (/^node(?:\.exe)?\s+/i.test(clean)) return clean;
  const normalized = clean.replace(/\\/g, '/');
  return /\s/.test(normalized) ? `node "${normalized}"` : `node ${normalized}`;
}

export function resolveSpCliCommand(repoRoot = null, env = process.env) {
  const envCli = typeof env?.STACKPOWERS_CLI === 'string' ? env.STACKPOWERS_CLI.trim() : '';
  if (envCli) return formatNodeCliCommand(envCli);
  const baseDir = repoRoot ? path.resolve(repoRoot) : process.cwd();
  const localBin = path.join(baseDir, 'bin', 'sp.mjs');
  if (fs.existsSync(localBin) && normPathKey(localBin) === normPathKey(PLUGIN_SP_BIN)) {
    return 'node bin/sp.mjs';
  }
  return formatNodeCliCommand(PLUGIN_SP_BIN);
}

export function extractHookCwd(input, eventName) {
  for (const key of ['cwd', 'directory', 'workspacePath']) {
    const val = input?.[key];
    if (typeof val === 'string' && val.trim()) return path.resolve(val.trim());
  }
  if (Array.isArray(input?.workspacePaths) && (eventName === 'Stop' || input.workspacePaths.length === 1) &&
      typeof input.workspacePaths[0] === 'string' && input.workspacePaths[0].trim()) {
    return path.resolve(input.workspacePaths[0].trim());
  }
  return null;
}

export function resolveReceiptBaseDir(receiptPath, fallbackRepoDir) {
  if (!receiptPath) return fallbackRepoDir;
  const norm = path.resolve(receiptPath);
  const marker = `${path.sep}.stackpowers${path.sep}`;
  const idx = norm.lastIndexOf(marker);
  if (idx > 0) {
    return norm.slice(0, idx);
  }
  return fallbackRepoDir;
}

export function isCommitAncestor(repoDir, ancestorSha, descendantRef) {
  if (!repoDir || typeof ancestorSha !== 'string' || typeof descendantRef !== 'string') return false;
  const anc = ancestorSha.trim();
  const desc = descendantRef.trim();
  if (!anc || !desc || anc.startsWith('-') || desc.startsWith('-')) return false;
  try {
    execFileSync('git', ['-C', path.resolve(repoDir), 'merge-base', '--is-ancestor', `${anc}^{commit}`, `${desc}^{commit}`], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 3000,
      shell: false,
    });
    return true;
  } catch {
    return false;
  }
}

export function resolveGitBlobSha(repoDir, refExpr, relPath) {
  if (!repoDir || !refExpr || !relPath || refExpr.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'ls-tree', refExpr, '--', relPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    const m = /^100(?:644|755) blob ([0-9a-f]{40,64})\t/.exec(out);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

export function resolveGitCommitSha(repoDir, refExpr) {
  if (!repoDir || typeof refExpr !== 'string') return null;
  const trimmed = refExpr.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

export function loadActiveContract(repoRoot) {
  if (!repoRoot) return null;
  const contractPath = path.join(repoRoot, '.stackpowers', 'contract.json');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  if (contract?.active === false) {
    if (isValidClosedContract(contract) && resolveAuthority({ contract }).ok) return null;
    throw new Error('Corrupted or tampered closed contract');
  }
  // Endpoint-only and legacy authority-only contracts are still supported.
  // A file found but unreadable or incomplete is not an absent policy.
  if ((!contract?.endpoint && !contract?.authority) || !resolveAuthority({ contract }).ok) {
    throw new Error('Invalid contract authority');
  }
  return { contract, repoRoot };
}

export function insideRoot(targetKey, baseKey) {
  return targetKey === baseKey || targetKey.startsWith(`${baseKey}${path.sep}`);
}

export function makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot) {
  const canonRepoRoot = canonicalizePath(repoRoot);
  return (absPath) => {
    const canonTarget = canonicalizePath(absPath);
    const tKey = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
    const scopeRoot = resolveTargetWorktreeRoot(path.dirname(absPath), repoRoot);
    const canonScopeRoot = canonicalizePath(scopeRoot);
    const sKey = process.platform === 'win32' ? canonScopeRoot.toLowerCase() : canonScopeRoot;
    if (insideRoot(tKey, sKey)) {
      return { inRepo: true, rel: path.relative(canonScopeRoot, canonTarget).replace(/\\/g, '/') };
    }
    const rKey = process.platform === 'win32' ? canonRepoRoot.toLowerCase() : canonRepoRoot;
    if (insideRoot(tKey, rKey)) {
      return { inRepo: true, rel: path.relative(canonRepoRoot, canonTarget).replace(/\\/g, '/') };
    }
    return { inRepo: false, rel: canonTarget.replace(/\\/g, '/') };
  };
}
