import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'based', 'by', 'for', 'from',
  'in', 'into', 'is', 'it', 'of', 'on', 'or', 'such', 'that', 'the', 'their',
  'this', 'to', 'use', 'when', 'with', 'without', 'your',
]);

function normalizeToken(word) {
  let w = word.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!w || w.length < 2 || STOPWORDS.has(w)) return null;
  if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2);
  else if (w.endsWith('es') && w.length > 4) w = w.slice(0, -2);
  else if (w.endsWith('s') && w.length > 3) w = w.slice(0, -1);
  return STOPWORDS.has(w) ? null : w;
}

export function tokenizeText(text) {
  const tokens = new Set();
  for (const raw of String(text || '').split(/[\s/_,.:;!?()[\]{}"'`-]+/)) {
    const t = normalizeToken(raw);
    if (t) tokens.add(t);
  }
  return tokens;
}

export function parseSkillFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { hasFrontmatter: false, keys: [], frontmatter: {}, body: markdown };
  }

  const raw = match[1];
  const body = match[2];
  const keys = [];
  const frontmatter = {};
  let lastKey = null;

  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0 && !/^\s/.test(line)) {
      const key = line.slice(0, colonIdx).trim();
      const value = line.slice(colonIdx + 1).trim();
      keys.push(key);
      frontmatter[key] = /^(>[+-]?|\|[+-]?)$/.test(value) ? '' : value;
      lastKey = key;
    } else if (lastKey !== null && /^\s/.test(line)) {
      frontmatter[lastKey] = `${frontmatter[lastKey]} ${line.trim()}`.trim();
    }
  }

  for (const key of Object.keys(frontmatter)) {
    frontmatter[key] = frontmatter[key].replace(/^(["'])([\s\S]*)\1$/, '$2');
  }

  return { hasFrontmatter: true, keys, frontmatter, body };
}

function readSkillDescriptions(rootDir) {
  const skillsDir = path.join(rootDir, 'skills');
  const entries = [];
  if (!fs.existsSync(skillsDir)) return entries;

  for (const dir of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const skillPath = path.join(skillsDir, dir.name, 'SKILL.md');
    if (!fs.existsSync(skillPath)) continue;
    const raw = fs.readFileSync(skillPath, 'utf8');
    const parsed = parseSkillFrontmatter(raw);
    if (!parsed.hasFrontmatter) continue;
    const name = parsed.frontmatter.name || dir.name;
    const description = parsed.frontmatter.description || '';
    entries.push({ id: name, path: `skills/${dir.name}/SKILL.md`, text: description });
  }
  return entries;
}

export function lintSkillTriggers({ rootDir = process.cwd(), overlapThreshold = 0.5 } = {}) {
  const skills = readSkillDescriptions(rootDir);
  const tokenized = skills.map((s) => ({
    ...s,
    tokens: tokenizeText(s.text),
  }));

  const overlaps = [];
  for (let i = 0; i < tokenized.length; i++) {
    for (let j = i + 1; j < tokenized.length; j++) {
      const a = tokenized[i];
      const b = tokenized[j];
      const shared = [...a.tokens].filter((t) => b.tokens.has(t));
      const unionSize = new Set([...a.tokens, ...b.tokens]).size;
      const jaccard = unionSize === 0 ? 0 : shared.length / unionSize;
      const minSize = Math.min(a.tokens.size, b.tokens.size);
      const overlapCoeff = minSize === 0 ? 0 : shared.length / minSize;

      if (jaccard >= overlapThreshold || (overlapCoeff >= 0.7 && shared.length >= 3)) {
        overlaps.push({
          a: a.id,
          b: b.id,
          jaccard: Number(jaccard.toFixed(3)),
          overlapCoeff: Number(overlapCoeff.toFixed(3)),
          sharedTokens: shared.sort(),
          code: 'E22',
        });
      }
    }
  }

  return {
    checkedSkills: tokenized.length,
    overlapThreshold,
    overlaps,
    clean: overlaps.length === 0,
  };
}

const PROBE_CACHE_TTL_MS = 300_000;
const hostCapabilitiesCache = new Map();

function resolveProbeCacheDir() {
  const customDir = process.env.SP_PROBE_CACHE_DIR && process.env.SP_PROBE_CACHE_DIR.trim();
  if (customDir) return path.resolve(customDir);
  const home = os.homedir();
  if (home) return path.join(home, '.cache', 'stackpowers');
  const userTag = (
    process.env.USER ||
    process.env.USERNAME ||
    `uid-${typeof process.getuid === 'function' ? process.getuid() : 'local'}`
  ).replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(os.tmpdir(), `stackpowers-cache-${userTag}`);
}

export function getProbeCachePath() {
  return path.join(resolveProbeCacheDir(), 'probe-cache-v1.json');
}

function isSafeCacheDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isSafeRegularOrMissingFile(filePath) {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

function getDirEntries(dir, dirCache) {
  if (dirCache.has(dir)) return dirCache.get(dir);
  try {
    const names = fs.readdirSync(dir);
    const map = new Map();
    for (const entryName of names) {
      const lower = entryName.toLowerCase();
      if (!map.has(lower)) map.set(lower, entryName);
    }
    dirCache.set(dir, map);
    return map;
  } catch {
    dirCache.set(dir, null);
    return null;
  }
}

function resolveBinaryOnPath(name, dirCache = new Map()) {
  const pathVal = process.env.PATH ?? process.env.Path ?? '';
  if (!pathVal) return null;
  const dirs = pathVal
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (dirs.length === 0) return null;

  const isWin = process.platform === 'win32';
  if (isWin) {
    const rawPathext = process.env.PATHEXT ?? process.env.Pathext ?? '.COM;.EXE;.BAT;.CMD';
    const pathext = rawPathext
      .split(';')
      .map((ext) => ext.trim())
      .filter(Boolean)
      .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`));
    const pathextSet = new Set(pathext.map((ext) => ext.toLowerCase()));
    const nameExt = path.extname(name).toLowerCase();
    const hasExecutableExt = Boolean(nameExt && pathextSet.has(nameExt));

    for (const dir of dirs) {
      const entries = getDirEntries(dir, dirCache);
      if (!entries) continue;

      if (hasExecutableExt) {
        const exact = entries.get(name.toLowerCase());
        if (exact) {
          const candidate = path.join(dir, exact);
          try {
            if (fs.statSync(candidate).isFile()) return candidate;
          } catch {
            // ignore inaccessible entry
          }
        }
      }

      for (const ext of pathext) {
        const exact = entries.get(`${name}${ext}`.toLowerCase());
        if (!exact) continue;
        const candidate = path.join(dir, exact);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore inaccessible entry
        }
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // ignore missing or non-executable entry
    }
  }
  return null;
}

function readProbeDiskCache() {
  if (process.env.SP_DISABLE_PROBE_CACHE === '1') return null;
  const cachePath = getProbeCachePath();
  const cacheDir = path.dirname(cachePath);
  try {
    if (!isSafeCacheDir(cacheDir)) return {};
    const st = fs.lstatSync(cachePath);
    if (st.isSymbolicLink() || !st.isFile()) return {};
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch {
    return {};
  }
}

function writeProbeDiskCache(updates) {
  if (process.env.SP_DISABLE_PROBE_CACHE === '1') return;
  if (!updates || Object.keys(updates).length === 0) return;
  const cachePath = getProbeCachePath();
  const cacheDir = path.dirname(cachePath);
  const tmpFile = path.join(cacheDir, `.probe-cache.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!isSafeCacheDir(cacheDir)) return;
    if (!isSafeRegularOrMissingFile(cachePath)) return;

    const now = Date.now();
    const existing = readProbeDiskCache() || {};
    const merged = {};
    for (const [k, v] of Object.entries({ ...existing, ...updates })) {
      if (v && typeof v === 'object' && typeof v.cachedAt === 'number' && now - v.cachedAt < PROBE_CACHE_TTL_MS) {
        merged[k] = v;
      }
    }
    fs.writeFileSync(tmpFile, JSON.stringify(merged), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    const tmpStat = fs.lstatSync(tmpFile);
    if (tmpStat.isSymbolicLink() || !tmpStat.isFile()) return;
    if (!isSafeRegularOrMissingFile(cachePath)) return;
    fs.renameSync(tmpFile, cachePath);
  } catch {
    // best-effort cache write; ignore EPERM/EBUSY/ENOENT under concurrency
  } finally {
    try {
      const st = fs.lstatSync(tmpFile);
      if (!st.isSymbolicLink() && st.isFile()) fs.rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

function readStaticEchoShimVersion(shimPath) {
  try {
    const lines = fs
      .readFileSync(shimPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^@?echo\s+off$/i.test(l) && !/^rem\b/i.test(l) && !l.startsWith('::'));
    if (lines.length === 1) {
      const m = lines[0].match(/^@?echo\s+([^\r\n&|<>%]+?)$/i);
      if (m && m[1].trim() && !/^(?:on|off)$/i.test(m[1].trim())) {
        return m[1].trim();
      }
    }
  } catch {
    // ignore unreadable shim
  }
  return null;
}

function probeBinary(name, { dirCache = new Map(), diskCache = undefined, diskUpdates = null } = {}) {
  const isWin = process.platform === 'win32';
  const resolvedPath = resolveBinaryOnPath(name, dirCache);
  if (!resolvedPath) return { available: false, version: null, path: null };

  let stat = null;
  try {
    stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) return { available: false, version: null, path: null };
  } catch {
    return { available: false, version: null, path: null };
  }

  const cacheDisabled = process.env.SP_DISABLE_PROBE_CACHE === '1';
  const activeDiskCache = cacheDisabled ? null : diskCache !== undefined ? diskCache : readProbeDiskCache();
  if (activeDiskCache) {
    const cached = activeDiskCache[resolvedPath];
    const now = Date.now();
    if (
      cached &&
      typeof cached === 'object' &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size &&
      typeof cached.cachedAt === 'number' &&
      now >= cached.cachedAt &&
      now - cached.cachedAt < PROBE_CACHE_TTL_MS
    ) {
      const hit = {
        available: Boolean(cached.available),
        version: cached.version ?? null,
        path: resolvedPath,
      };
      if (cached.reason) hit.reason = cached.reason;
      return hit;
    }
  }

  let result;
  try {
    let verOut;
    if (isWin && /\.(cmd|bat)$/i.test(resolvedPath)) {
      const direct = resolveDirectExecutableFromShim(resolvedPath);
      if (direct) {
        verOut = execFileSync(direct.command, [...direct.prefixArgs, '--version'], {
          encoding: 'utf8',
          timeout: 2500,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } else {
        const staticVer = readStaticEchoShimVersion(resolvedPath);
        if (staticVer !== null) {
          verOut = staticVer;
        } else {
          throw new Error('Windows shim could not be unwrapped to a direct executable');
        }
      }
    } else {
      verOut = execFileSync(resolvedPath, ['--version'], {
        encoding: 'utf8',
        timeout: 2500,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    const line = String(verOut || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || 'unknown';
    result = { available: true, version: line, path: resolvedPath };
  } catch {
    result = { available: false, version: null, path: resolvedPath, reason: 'binary failed --version probe' };
  }

  if (!cacheDisabled) {
    const entry = {
      available: result.available,
      version: result.version,
      ...(result.reason ? { reason: result.reason } : {}),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      cachedAt: Date.now(),
    };
    if (diskUpdates) {
      diskUpdates[resolvedPath] = entry;
    } else {
      writeProbeDiskCache({ [resolvedPath]: entry });
    }
  }

  return result;
}

export function resolveDirectExecutableFromShim(binPath) {
  if (!binPath || typeof binPath !== 'string') return null;
  const resolved = path.resolve(binPath);
  if (!fs.existsSync(resolved)) return null;
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(resolved)) {
    return { command: resolved, prefixArgs: [], direct: true };
  }

  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    const shimDir = path.dirname(resolved);
    // Pattern 1: direct native executable invocation e.g. "C:\...\opencode.exe" %*
    const exeMatch = raw.match(/"([^"\r\n]+\.exe)"\s+%\*/i);
    if (exeMatch) {
      const candidate = exeMatch[1].replace(/%~dp0\\?/gi, `${shimDir}${path.sep}`).replace(/%dp0%\\?/gi, `${shimDir}${path.sep}`);
      const absExe = path.resolve(shimDir, candidate);
      if (fs.existsSync(absExe) && fs.statSync(absExe).isFile()) {
        return { command: absExe, prefixArgs: [], direct: true };
      }
    }
    // Pattern 2: npm node shim e.g. "%_prog%" "%dp0%\node_modules\...\codex.js" %*
    const jsMatch = raw.match(/"([^"\r\n]+\.(?:m?js|cjs))"\s+%\*/i);
    if (jsMatch) {
      const candidate = jsMatch[1].replace(/%~dp0\\?/gi, `${shimDir}${path.sep}`).replace(/%dp0%\\?/gi, `${shimDir}${path.sep}`);
      const absJs = path.resolve(shimDir, candidate);
      if (fs.existsSync(absJs) && fs.statSync(absJs).isFile()) {
        return { command: process.execPath, prefixArgs: [absJs], direct: true };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function buildDispatchCapability(probe) {
  if (!probe || !probe.available || !probe.path) {
    return {
      available: false,
      probe_status: 'absent',
      version: null,
      path: probe?.path ?? null,
      direct_executable: null,
    };
  }
  const direct = resolveDirectExecutableFromShim(probe.path);
  return {
    available: Boolean(direct),
    probe_status: direct ? 'binary-only' : 'shim-unresolved',
    version: probe.version ?? null,
    path: probe.path,
    direct_executable: direct ? direct.command : null,
  };
}

function cloneHostCapabilities(caps) {
  return {
    node: { ...caps.node },
    git: { ...caps.git },
    claude: { ...caps.claude },
    agy: { ...caps.agy },
    codex: { ...caps.codex },
    gh: { ...caps.gh },
    opencode: { ...caps.opencode },
    cursor: { ...caps.cursor },
    dispatch_capabilities: {
      opencode_cli: { ...caps.dispatch_capabilities.opencode_cli },
      codex_cli: { ...caps.dispatch_capabilities.codex_cli },
      claude_cli: { ...caps.dispatch_capabilities.claude_cli },
      agy_cli: { ...caps.dispatch_capabilities.agy_cli },
    },
    subagents_via_sp_cli: caps.subagents_via_sp_cli,
    background_wake_daemon: caps.background_wake_daemon,
  };
}

export function detectHostCapabilities() {
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const pathextEnv = process.env.PATHEXT ?? process.env.Pathext ?? '';
  const cacheDisabled = process.env.SP_DISABLE_PROBE_CACHE === '1';
  const cacheKey = `${process.platform}\0${pathEnv}\0${pathextEnv}\0${cacheDisabled ? '1' : '0'}`;

  if (hostCapabilitiesCache.has(cacheKey)) {
    return cloneHostCapabilities(hostCapabilitiesCache.get(cacheKey));
  }

  const dirCache = new Map();
  const diskCache = cacheDisabled ? null : readProbeDiskCache();
  const diskUpdates = cacheDisabled ? null : {};
  const opts = { dirCache, diskCache, diskUpdates };

  const claudeProbe = probeBinary('claude', opts);
  const agyProbe = probeBinary('agy', opts);
  const codexProbe = probeBinary('codex', opts);
  const opencodeProbe = probeBinary('opencode', opts);
  const cursorProbe = probeBinary('cursor', opts);
  const caps = {
    node: { available: true, version: process.version, path: process.execPath },
    git: probeBinary('git', opts),
    claude: claudeProbe,
    agy: agyProbe,
    codex: codexProbe,
    gh: probeBinary('gh', opts),
    opencode: {
      ...opencodeProbe,
      available: false,
      binary_available: opencodeProbe.available,
      adapter_verified: false,
      status: 'unverified-live',
    },
    cursor: {
      ...cursorProbe,
      available: false,
      binary_detected: cursorProbe.available,
      adapter_verified: false,
      status: 'unsupported',
    },
    dispatch_capabilities: {
      opencode_cli: buildDispatchCapability(opencodeProbe),
      codex_cli: buildDispatchCapability(codexProbe),
      claude_cli: buildDispatchCapability(claudeProbe),
      agy_cli: buildDispatchCapability(agyProbe),
    },
    subagents_via_sp_cli: false,
    background_wake_daemon: false,
  };

  if (!cacheDisabled && diskUpdates && Object.keys(diskUpdates).length > 0) {
    writeProbeDiskCache(diskUpdates);
  }

  hostCapabilitiesCache.set(cacheKey, caps);
  return cloneHostCapabilities(caps);
}
