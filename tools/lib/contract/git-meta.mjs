import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const PLUGIN_SP_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'bin', 'sp.mjs');

function canonicalRealPath(p) {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function sameFilePath(a, b) {
  const ca = canonicalRealPath(a);
  const cb = canonicalRealPath(b);
  return process.platform === 'win32' ? ca.toLowerCase() === cb.toLowerCase() : ca === cb;
}

function formatNodeCli(cliPath) {
  const clean = String(cliPath || '').trim();
  if (!clean) return 'node bin/sp.mjs';
  if (/^node(?:\.exe)?\s+/i.test(clean)) return clean;
  const normalized = clean.replace(/\\/g, '/');
  return /\s/.test(normalized) ? `node "${normalized}"` : `node ${normalized}`;
}

export function resolveSpCliCommand(repoDir = null, env = process.env) {
  const envCli = typeof env?.STACKPOWERS_CLI === 'string' ? env.STACKPOWERS_CLI.trim() : '';
  if (envCli) return formatNodeCli(envCli);
  const baseDir = repoDir ? path.resolve(repoDir) : process.cwd();
  const localBin = path.join(baseDir, 'bin', 'sp.mjs');
  if (fs.existsSync(localBin) && sameFilePath(localBin, PLUGIN_SP_BIN)) {
    return 'node bin/sp.mjs';
  }
  return formatNodeCli(PLUGIN_SP_BIN);
}

function readPackedRef(gitDir, refRel) {
  try {
    const packedPath = path.join(gitDir, 'packed-refs');
    if (!fs.existsSync(packedPath)) return null;
    const raw = fs.readFileSync(packedPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const sha = line.slice(0, spaceIdx).trim();
      const ref = line.slice(spaceIdx + 1).trim();
      if (ref === refRel && HEX_SHA_RE.test(sha)) return sha;
    }
  } catch {
    // ignore packed-refs read errors
  }
  return null;
}

function findGitMetadata(startDir) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(dir, '.git');
    const stat = fs.statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      return { gitDir: dotGit, commonDir: dotGit, worktreeRoot: dir };
    }
    if (stat?.isFile()) {
      try {
        const raw = fs.readFileSync(dotGit, 'utf8').trim();
        const match = raw.match(/^gitdir:\s*(.+)$/i);
        if (match) {
          const gitDir = path.resolve(dir, match[1].trim());
          let commonDir = gitDir;
          const commonFile = path.join(gitDir, 'commondir');
          if (fs.existsSync(commonFile)) {
            const rel = fs.readFileSync(commonFile, 'utf8').trim();
            if (rel) commonDir = path.resolve(gitDir, rel);
          }
          return { gitDir, commonDir, worktreeRoot: dir };
        }
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function resolveRepoBaseSha(repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  const meta = findGitMetadata(absRepo);
  if (!meta) return null;
  try {
    const headRaw = fs.readFileSync(path.join(meta.gitDir, 'HEAD'), 'utf8').trim();
    if (HEX_SHA_RE.test(headRaw)) return headRaw;
    if (headRaw.startsWith('ref:')) {
      const refRel = headRaw.slice(4).trim();
      for (const base of [meta.gitDir, meta.commonDir]) {
        if (!base) continue;
        const refPath = path.join(base, refRel);
        if (fs.existsSync(refPath)) {
          const sha = fs.readFileSync(refPath, 'utf8').trim();
          if (HEX_SHA_RE.test(sha)) return sha;
        }
        const packed = readPackedRef(base, refRel);
        if (packed) return packed;
      }
    }
  } catch {
    // fall back to git rev-parse
  }
  try {
    const out = execFileSync('git', ['-C', absRepo, 'rev-parse', '--verify', '--quiet', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return HEX_SHA_RE.test(out) ? out : null;
  } catch {
    return null;
  }
}

export function readStoredBaseSha(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.hasOwn(parsed, 'base_sha')) {
      return typeof parsed.base_sha === 'string' && parsed.base_sha.trim() ? parsed.base_sha.trim() : null;
    }
  } catch {
    // ignore unreadable existing contract
  }
  return undefined;
}
