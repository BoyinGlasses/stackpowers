import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { endpointRank, resolveAuthority } from './authority.mjs';
import { findContractRepoRoot } from './contract-root.mjs';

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

function inspectRepoContext(repoDir) {
  const context = {
    exists: false,
    hasGit: false,
    hasPackageJson: false,
    hasPyproject: false,
    hasGoMod: false,
    hasCargoToml: false,
    isMonorepo: false,
    ecosystems: [],
    hasTests: false,
    signals: [],
  };
  if (!repoDir) return context;
  let rootEntries;
  try {
    rootEntries = fs.readdirSync(repoDir, { withFileTypes: true });
  } catch {
    return context;
  }

  context.exists = true;
  const addSignal = (sig) => {
    if (!context.signals.includes(sig)) context.signals.push(sig);
  };
  const addEcosystem = (eco) => {
    if (!context.ecosystems.includes(eco)) context.ecosystems.push(eco);
  };
  const scanName = (n) => {
    if (/auth|acl|perm|tenant/.test(n)) addSignal('access-control');
    if (/db|sql|store|query|indexer|search[-_.]?index|db[-_.]?index/.test(n)) addSignal('database');
    if (/api|client|route|server/.test(n)) addSignal('api-or-ui');
  };
  const scanPackageJson = (filePath) => {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const pkgText = raw.toLowerCase();
      addEcosystem('node');
      if (/postgres|pg|mysql|sqlite|prisma|drizzle|mongoose/.test(pkgText)) addSignal('database');
      if (/express|fastify|hono|koa|next|react|vue|fetch/.test(pkgText)) addSignal('api-or-ui');
      if (/\b(?:auth(?:0|n|z|entic\w*|oriz\w*)?|jwt|oauth2?|sessions?|rbac|acl|permissions?)\b/.test(pkgText)) addSignal('access-control');
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.workspaces) context.isMonorepo = true;
      } catch {
        // ignore malformed JSON
      }
    } catch {
      // ignore unreadable package.json
    }
  };
  const scanPythonManifest = (filePath) => {
    try {
      const txt = fs.readFileSync(filePath, 'utf8').toLowerCase();
      addEcosystem('python');
      if (/sqlalchemy|psycopg|asyncpg|pymongo|sqlite|django\.db|tortoise|sqlmodel|alembic|peewee|mysql|postgres|redis/.test(txt)) {
        addSignal('database');
      }
      if (/fastapi|flask|django|starlette|aiohttp|tornado|sanic|streamlit|gradio/.test(txt)) {
        addSignal('api-or-ui');
      }
      if (/pyjwt|python-jose|authlib|oauth|rbac|casbin|passlib|permission|acl/.test(txt)) {
        addSignal('access-control');
      }
    } catch {
      // ignore unreadable Python manifest
    }
  };
  const scanGoMod = (filePath) => {
    try {
      const txt = fs.readFileSync(filePath, 'utf8').toLowerCase();
      addEcosystem('go');
      if (/pgx|lib\/pq|gorm|sqlx|entgo|go-sql-driver|sqlite|mongo-driver|database\/sql/.test(txt)) {
        addSignal('database');
      }
      if (/gin-gonic|labstack\/echo|gofiber|go-chi|gorilla\/mux|net\/http|grpc/.test(txt)) {
        addSignal('api-or-ui');
      }
      if (/golang-jwt|oauth2|casbin|rbac|acl|oidc|auth0/.test(txt)) {
        addSignal('access-control');
      }
    } catch {
      // ignore unreadable go.mod
    }
  };
  const scanCargoToml = (filePath) => {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const txt = raw.toLowerCase();
      addEcosystem('rust');
      if (/^\s*\[workspace\]/m.test(raw)) context.isMonorepo = true;
      if (/sqlx|diesel|sea-orm|rusqlite|tokio-postgres|mongodb|sled|surrealdb/.test(txt)) {
        addSignal('database');
      }
      if (/axum|actix-web|rocket|warp|tide|tonic|leptos|yew/.test(txt)) {
        addSignal('api-or-ui');
      }
      if (/jsonwebtoken|oauth2|casbin|biscuit-auth|argon2|rbac|acl/.test(txt)) {
        addSignal('access-control');
      }
    } catch {
      // ignore unreadable Cargo.toml
    }
  };

  const codeDirs = [];
  const workspaceContainerDirs = [];
  let hasRequirementsTxt = false;

  for (const entry of rootEntries) {
    const n = entry.name.toLowerCase();
    if (entry.name === '.git') context.hasGit = true;
    else if (n === 'package.json') context.hasPackageJson = true;
    else if (n === 'pyproject.toml') context.hasPyproject = true;
    else if (n === 'requirements.txt') hasRequirementsTxt = true;
    else if (n === 'go.mod') context.hasGoMod = true;
    else if (n === 'go.work') {
      context.isMonorepo = true;
      addEcosystem('go');
    } else if (n === 'cargo.toml') context.hasCargoToml = true;
    else if (n === 'pnpm-workspace.yaml' || n === 'lerna.json' || n === 'nx.json' || n === 'turbo.json') {
      context.isMonorepo = true;
    } else if (n === 'tests' || n === 'test' || n === '__tests__') context.hasTests = true;
    else if (entry.isDirectory() && (n === 'src' || n === 'lib' || n === 'app' || n === 'cmd' || n === 'internal' || n === 'pkg')) {
      codeDirs.push(entry.name);
    } else if (entry.isDirectory() && (n === 'packages' || n === 'apps' || n === 'services' || n === 'crates')) {
      workspaceContainerDirs.push(entry.name);
    }
    scanName(n);
  }

  if (context.hasPackageJson) scanPackageJson(path.join(repoDir, 'package.json'));
  if (context.hasPyproject) scanPythonManifest(path.join(repoDir, 'pyproject.toml'));
  if (hasRequirementsTxt) scanPythonManifest(path.join(repoDir, 'requirements.txt'));
  if (context.hasGoMod) scanGoMod(path.join(repoDir, 'go.mod'));
  if (context.hasCargoToml) scanCargoToml(path.join(repoDir, 'Cargo.toml'));

  for (const dirName of codeDirs) {
    try {
      for (const entry of fs.readdirSync(path.join(repoDir, dirName), { withFileTypes: true })) {
        scanName(entry.name.toLowerCase());
      }
    } catch {
      // ignore unreadable source directory
    }
  }

  // Inspect monorepo subpackages (bounded to 20 subpackages so preflight stays fast).
  let scannedSubpackages = 0;
  for (const container of workspaceContainerDirs) {
    let children;
    try {
      children = fs.readdirSync(path.join(repoDir, container), { withFileTypes: true });
    } catch {
      continue;
    }
    const subDirs = children.filter((c) => c.isDirectory() && !c.name.startsWith('.'));
    if (subDirs.length >= 2) context.isMonorepo = true;
    for (const sub of subDirs) {
      if (scannedSubpackages >= 20) break;
      scannedSubpackages++;
      const subPath = path.join(repoDir, container, sub.name);
      scanName(sub.name.toLowerCase());
      const subPkg = path.join(subPath, 'package.json');
      const subPy = path.join(subPath, 'pyproject.toml');
      const subGo = path.join(subPath, 'go.mod');
      const subCargo = path.join(subPath, 'Cargo.toml');
      if (fs.existsSync(subPkg)) {
        context.isMonorepo = true;
        scanPackageJson(subPkg);
      }
      if (fs.existsSync(subPy)) {
        context.isMonorepo = true;
        scanPythonManifest(subPy);
      }
      if (fs.existsSync(subGo)) {
        context.isMonorepo = true;
        scanGoMod(subGo);
      }
      if (fs.existsSync(subCargo)) {
        context.isMonorepo = true;
        scanCargoToml(subCargo);
      }
    }
  }

  return context;
}

function foldDiacritics(str) {
  const s = String(str || '');
  if (!/[^\x00-\x7f]/.test(s)) return s.toLowerCase();
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

let cachedFastRouteRegexes = null;
let cachedHeavyRouteRegexes = null;

function getFastRouteRegexes() {
  if (cachedFastRouteRegexes) return cachedFastRouteRegexes;
  const MUTATING_VERB_SRC =
    'fix|implement|add|change|edit|refactor|build|write|update|patch|modify|create|remove|delete|merge|deploy|push|ship';
  cachedFastRouteRegexes = {
    readOnlyExplainStart:
      /^(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|tell\s+me)\s+)*(?:explain|analyze|analyse|why|how|what\s+(?:does|is|are|did|causes?|happens?|happened)|where\s+(?:is|are|does)|trace|describe|summarize|walk\s+(?:me\s+)?through)\b/,
    viExplainStart:
      /^(?:(?:hay|vui\s+long|giup\s+(?:minh|toi)|cho\s+(?:minh|toi)\s+hoi)\s+)*(?:giai\s+thich|phan\s+tich|mo\s+ta|tom\s+tat|tai\s+sao|vi\s+sao)\b/,
    isReviewRequest:
      /\b(?:review\s+(?:and\s+explain\b|(?:this|these|that|those|the|my|our|a|an|some|all|eval|pr|diff|code|changes?)\b)|audit\s+(?:this|these|that|those|the|my|our|a|an|some|all|pr|diff|code|changes?)\b)/,
    viReviewRequest:
      /^(?:(?:hay|vui\s+long|giup\s+(?:minh|toi))\s+)*(?:danh\s+gia|kiem\s+duyet|nhan\s+xet)\b|\b(?:danh\s+gia|kiem\s+duyet)\s+(?:code|pr|diff|thay\s+doi|ban\s+va|nhanh|chuc\s+nang|file|du\s+an|doan\s+code|ham|nay)\b/,
    PLAN_LEAD_RE:
      /^(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly|help\s+me(?:\s+to)?)\s+)*(?:(?:draft|create|write|make|prepare|outline|propose|produce|design|put\s+together|come\s+up\s+with)\s+(?:a|an|the|our|my)?\s*(?:[a-z0-9_-]+\s+){0,3}plan\b|plan\s+(?:out\s+)?(?:how\s+to\b|(?:the|a|an|our|my)\b))/,
    viPlanLead:
      /^(?:(?:hay|vui\s+long|giup\s+(?:minh|toi)|minh\s+(?:dang\s+)?muon|toi\s+muon)\s+)*(?:(?:lap|len|viet|tao|de\s+xuat)\s+ke\s+hoach|ke\s+hoach\s+(?:trien\s+khai|thiet\s+ke|thuc\s+hien|cho|ve))\b/,
    viReadOnlyProhibition:
      /\b(?:khong|chua|dung)\s+(?:duoc\s+)?(?:sua|chinh\s+sua|thay\s+doi|ghi|tao|xoa|viet)\s+(?:code|file|tap\s+tin|repo|ma\s+nguon)\b|\bchi\s+doc\b/,
    MUTATING_ACTION_1_RE: new RegExp(
      String.raw`\b(?:and|then|also|but|yet|instead)\s+(?:(?:please|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
    ),
    MUTATING_ACTION_2_RE: new RegExp(
      String.raw`(?:^|[,;.:\n!?—–]|\s+[-–—]+\s+)\s*(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
    ),
  };
  return cachedFastRouteRegexes;
}

function getHeavyRouteRegexes() {
  if (cachedHeavyRouteRegexes) return cachedHeavyRouteRegexes;

  const SCOPE_NOUN_MOD_SRC =
    '(?:(?:any|all|the|this|existing)\\s+)?(?:(?:source\\s+code|existing\\s+code|code|files?|repo|repository|source)\\s+)?';
  const POST_NEG_ADV_SRC =
    '(?:(?:ever|simply|just|even|actually|directly|really|at\\s+all)\\s+)*';
  const HOST_AGENT_NAME_SRC =
    '(?:claude(?:\\s+code)?|codex|agy|antigravity|opencode|cursor)';
  const AGENT_SUBJECT_SRC =
    '(?:you|the\\s+agent|agents?|the\\s+assistant|the\\s+model|stackpowers)';
  const SINGLE_ALLOW_SUBJECT_SRC =
    `(?:any(?:one)?|anybody|us|me|${AGENT_SUBJECT_SRC}|${HOST_AGENT_NAME_SRC})`;
  const COORD_ALLOW_SUBJECT_SRC =
    `(?:${SINGLE_ALLOW_SUBJECT_SRC}(?:(?:\\s*,\\s*(?:(?:or|and)\\s+)?|\\s+(?:or|and)\\s+)${SINGLE_ALLOW_SUBJECT_SRC}){0,3})`;
  const PRE_MODAL_ADV_SRC =
    '(?:(?:really|simply|just|actually|certainly|definitely|truly|strictly|explicitly|also|still|ever|at\\s+all)\\s+){0,2}';
  const NORMATIVE_HOST_WE_PROHIBITION_SRC =
    `(?:(?:${HOST_AGENT_NAME_SRC}|we)\\s+${PRE_MODAL_ADV_SRC}(?:(?:must|should|shall|will|may)(?:\\s+${PRE_MODAL_ADV_SRC}(?:not|never)|n't)|won't))`;
  const MODAL_AGENT_PROHIBITION_SRC =
    `(?:${AGENT_SUBJECT_SRC}\\s+${PRE_MODAL_ADV_SRC}(?:(?:must|should|shall|will|may|can)(?:\\s+${PRE_MODAL_ADV_SRC}(?:not|never)|n't)|cannot|can't|won't)|${NORMATIVE_HOST_WE_PROHIBITION_SRC})`;
  const UNCONDITIONAL_PROHIBITION_LEADER_SRC =
    `(?:${MODAL_AGENT_PROHIBITION_SRC}|without|no|refusing(?:\\s+to)?|forbidding|prohibiting|disallowing|refraining\\s+from|avoiding)`;
  const SUBJECTLESS_OR_IMPERATIVE_LEADER_SRC =
    `(?:(?:do\\s+not|don't|dont|never)\\s+${POST_NEG_ADV_SRC}(?:allow|permit|let)(?:\\s+${COORD_ALLOW_SUBJECT_SRC}(?:\\s+to)?)?|do\\s+not|don't|dont|never|refuse(?:\\s+to)?|forbid|prohibit|disallow|refrain\\s+from|avoid)`;
  const IMPERATIVE_LEADER_PREFIX_SRC =
    `(?:(?:(?:^|[,;:.\\n!?()\\[\\]{}|>—–"'\`]|\\s+-+\\s+|\\s+\\/|\\/(?=\\s))\\s*(?:(?:and|or|but|then|so|yet|instead)\\s+)?|\\b(?:and|or|but|then|so|yet|instead)\\s+)(?:(?:also|please|kindly|just|simply|only|now|still)\\s+){0,4}(?:${AGENT_SUBJECT_SRC}\\s+)?|\\b${AGENT_SUBJECT_SRC}\\s+)`;
  const STRICT_PROHIBITION_LEADER_SRC =
    `(?:${UNCONDITIONAL_PROHIBITION_LEADER_SRC}|${SUBJECTLESS_OR_IMPERATIVE_LEADER_SRC})`;
  const GUARDED_STRICT_PROHIBITION_LEADER_SRC =
    `(?:\\b${UNCONDITIONAL_PROHIBITION_LEADER_SRC}|${IMPERATIVE_LEADER_PREFIX_SRC}${SUBJECTLESS_OR_IMPERATIVE_LEADER_SRC})`;
  const FULL_NEGATION_LEADER_SRC = `(?:${STRICT_PROHIBITION_LEADER_SRC}|not)`;
  const MOD_FORBIDDEN_VERB_SRC =
    '(?:fix(?:ing|ed|es)?|implement(?:ing|ed|s)?|add(?:ing|ed|s)?|chang(?:e|ing|ed|es)|edit(?:ing|ed|s)?|refactor(?:ing|ed|s)?|build(?:ing|s)?|writ(?:e|ing|es)|updat(?:e|ing|ed|es)|patch(?:ing|ed|es)?|modif(?:y|ying|ied|ies)|creat(?:e|ing|ed|es)|remov(?:e|ing|ed|es)|delet(?:e|ing|ed|es)|merg(?:e|ing|ed|es)|deploy(?:ing|ed|s)?|push(?:ing|ed|es)?|ship(?:ping|ped|s)?|touch(?:ing|ed|es)?|overwrit(?:e|ing|es)|rebas(?:e|ing|ed|es)|squash(?:ing|ed|es)?|simplif(?:y|ying|ied|ies)|clean(?:ing|ed|s)?|restructur(?:e|ing|ed|es)|renam(?:e|ing|ed|es)|extract(?:ing|ed|s)?|explain(?:ing|ed|s)?|review(?:ing|ed|s)?|audit(?:ing|ed|s)?|check(?:ing|ed|s)?|inspect(?:ing|ed|s)?|analy[sz](?:e|ing|ed|es)|describ(?:e|ing|ed|es)|summariz(?:e|ing|ed|es)|verif(?:y|ying|ied|ies)|please|kindly|just|now|simply|only|also|then|auto[- ]?merg(?:e|ing))';
  const CALL_ARGS_PAREN_SRC = '\\([^()\\n]{0,40}(?:\\([^()\\n]{0,40}\\)[^()\\n]{0,40}){0,3}\\)';
  const NON_VERB_MOD_SRC = `(?!(?:${MOD_FORBIDDEN_VERB_SRC})\\b)[a-z0-9_-]+(?:${CALL_ARGS_PAREN_SRC})?`;
  const MOD_SEP_SRC = '(?:\\s*,\\s*(?:(?:or|and)\\s+)?|\\s+(?:or|and)\\s+)';
  const OBJ_MOD_PREFIX_SRC = `(?:[a-z0-9_-]+(?:${CALL_ARGS_PAREN_SRC})?${MOD_SEP_SRC}(?:${NON_VERB_MOD_SRC}${MOD_SEP_SRC}){0,2}(?:${NON_VERB_MOD_SRC}\\s+)?|[a-z0-9_-]+(?:${CALL_ARGS_PAREN_SRC})?\\s+)?`;
  const GENERIC_WRITE_OBJ_SRC =
    `(?:(?:(?:any|all|some|none)\\s+of\\s+(?:the\\s+|these\\s+|those\\s+)?)?(?:any\\s+|all\\s+|the\\s+|this\\s+|these\\s+|those\\s+|existing\\s+|other\\s+|unrelated\\s+)*(?:(?:codebase|dirs?|directories|repo|repository|disk|anything|everything|source|docs?|readme|${OBJ_MOD_PREFIX_SRC}(?:files?|tests?|code|config(?:uration)?|routes?|modules?|scripts?|functions?|lines?|schemas?|templates?|adapters?|helpers?|handlers?)|(?:[a-z]:[\\\\/])?[a-z0-9_.-]+(?:[\\\\/][a-z0-9_.-]*)+|(?:[a-z]:[\\\\/])?[a-z0-9_./-]+\\.[a-z0-9]{1,6}|\\.[a-z0-9][a-z0-9_.-]*)\\b|(?:[a-z]:(?:[\\\\/][a-z0-9_.-]*)*[\\\\/]|[a-z0-9_.-]+(?:[\\\\/][a-z0-9_.-]*)*[\\\\/])(?=$|[\\s,;.:\n!?—–)\\]])|"[^"\\n]+"|'[^'\\n]+'|` + '`[^`\\n]+`))';
  const CORE_WRITE_VERB_SRC =
    '(?:edit(?:ing)?|modif(?:y|ying)|chang(?:e|ing)|touch(?:ing)?|writ(?:e|ing))';
  const EXTENDED_MUTATE_VERB_SRC =
    '(?:updat(?:e|ing)|patch(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|refactor(?:ing)?|overwrit(?:e|ing))';
  const ALL_REPO_MUTATE_VERBS = `(?:${CORE_WRITE_VERB_SRC}|${EXTENDED_MUTATE_VERB_SRC})`;
  const SHIP_VERB_SRC =
    '(?:(?:auto[- ]?)?merg(?:e|ing)|deploy(?:ing)?|push(?:ing)?|ship(?:ping)?|rebas(?:e|ing)|squash(?:ing)?)';
  const REPO_OR_SHIP_VERB_SRC = `(?:${ALL_REPO_MUTATE_VERBS}|${SHIP_VERB_SRC})`;
  const COORD_VERB_CONJ_SRC = `(?:or|and(?:\\s+also)?)`;
  const COORD_V_SAFE_SEP_SRC = `(?:\\s*,\\s*or\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+|\\s*\\/\\s*)${POST_NEG_ADV_SRC}`;
  const coordPrefix = (v) =>
    `(?:${v}${COORD_V_SAFE_SEP_SRC}|${v}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${v})+(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)${POST_NEG_ADV_SRC})`;
  const firstTargetInChain = (nonTarget, target, anyVerb) => {
    const oxTail = `(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)${POST_NEG_ADV_SRC}${anyVerb}\\b`;
    return `(?:${coordPrefix(nonTarget)})*(?:${target}\\b|${target}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${anyVerb})+${oxTail}|${nonTarget}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${nonTarget})*\\s*,\\s*${POST_NEG_ADV_SRC}${target}(?:\\s*,\\s*${POST_NEG_ADV_SRC}${anyVerb})*${oxTail})`;
  };
  const COORD_REPO_MUTATE_PHRASE_SRC =
    `(?=(?:${SHIP_VERB_SRC}(?:\\s*,\\s*(?:${COORD_VERB_CONJ_SRC}\\s+)?|\\s+${COORD_VERB_CONJ_SRC}\\s+|\\s*\\/\\s*)${POST_NEG_ADV_SRC})*${ALL_REPO_MUTATE_VERBS}\\b)(?:${coordPrefix(REPO_OR_SHIP_VERB_SRC)})*${REPO_OR_SHIP_VERB_SRC}\\s+(?:to\\s+)?${GENERIC_WRITE_OBJ_SRC}`;
  const COORD_OBJECTLESS_WRITE_PHRASE_SRC =
    `(?=${firstTargetInChain(SHIP_VERB_SRC, ALL_REPO_MUTATE_VERBS, REPO_OR_SHIP_VERB_SRC)})(?:${coordPrefix(REPO_OR_SHIP_VERB_SRC)})+${REPO_OR_SHIP_VERB_SRC}\\b`;
  const SINGLE_EXTENDED_MUTATE_PHRASE_SRC = `${EXTENDED_MUTATE_VERB_SRC}\\s+${GENERIC_WRITE_OBJ_SRC}`;
  const REPO_MUTATE_PHRASE_SRC =
    `(?:${COORD_REPO_MUTATE_PHRASE_SRC}|${SINGLE_EXTENDED_MUTATE_PHRASE_SRC})`;
  const OBJECTLESS_END_SRC =
    '(?=$|\\s*[,;:.!?()\\[\\]{}|>—–]|\\s+\\/|\\/(?=\\s)|\\s+(?:and|or|but|then|so|yet|instead|because|while|when|where|if|unless|also|either|anymore|again|today|here|there|during|before|after|until|without|via|for\\s+now|at\\s+all|on\\s+(?:disk|main|master|trunk|branch)|in\\s+(?:place|prod|production|review)|please|kindly|just|now|simply|only)\\b)';
  const OBJECTLESS_EXTENDED_MUTATE_SRC = `${EXTENDED_MUTATE_VERB_SRC}${OBJECTLESS_END_SRC}`;
  const OBJECTLESS_ALL_MUTATE_SRC = `${ALL_REPO_MUTATE_VERBS}${OBJECTLESS_END_SRC}`;
  const WRITE_TARGET_SRC =
    `(?:${REPO_MUTATE_PHRASE_SRC}|${COORD_OBJECTLESS_WRITE_PHRASE_SRC}|${OBJECTLESS_EXTENDED_MUTATE_SRC}|(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|chang(?:e|ing)|touch(?:ing)?)\\b)`;
  const COORD_PRE_MERGE_SRC =
    `(?:${REPO_OR_SHIP_VERB_SRC}(?:\\s*,\\s*or\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)|${REPO_OR_SHIP_VERB_SRC}(?:\\s*,\\s*${REPO_OR_SHIP_VERB_SRC})+(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+))*(?:${REPO_OR_SHIP_VERB_SRC}(?:\\s*,\\s*${REPO_OR_SHIP_VERB_SRC})+\\s*,\\s*)?`;
  const COORD_SHIP_PHRASE_SRC =
    `(?:${SHIP_VERB_SRC}(?:\\s*,\\s*or\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+)|${SHIP_VERB_SRC}(?:\\s*,\\s*${SHIP_VERB_SRC})+(?:\\s*,\\s*${COORD_VERB_CONJ_SRC}\\s+|\\s+${COORD_VERB_CONJ_SRC}\\s+))*${SHIP_VERB_SRC}\\b(?:\\s+(?:to\\s+)?${GENERIC_WRITE_OBJ_SRC})?`;
  const MUTATE_OR_SHIP_TARGET_SRC =
    `(?:${REPO_MUTATE_PHRASE_SRC}|${COORD_OBJECTLESS_WRITE_PHRASE_SRC}|${COORD_SHIP_PHRASE_SRC}|${OBJECTLESS_EXTENDED_MUTATE_SRC}|(?:edits?|changes?|modifications?|edit(?:ing)?|modif(?:y|ying)|writ(?:e|ing)|chang(?:e|ing)|touch(?:ing)?)\\b(?:\\s+(?:to\\s+)?${GENERIC_WRITE_OBJ_SRC})?)`;
  const ZERO_NOUN_SRC =
    '(?:(?:any|all|the|this|existing)\\s+)?(?:(?:source\\s+code|existing\\s+code|code|files?|repo|repository|source)\\s+)?(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|touch(?:ing)?)';
  const MUTATING_VERB_SRC =
    'fix|implement|add|change|edit|refactor|build|write|update|patch|modify|create|remove|delete|merge|deploy|push|ship';
  const REPORTING_VERB_SRC =
    '(?:responds?|responded|returns?|returned|yields?|yielded|produces?|produced|emits?|emitted|outputs?|shows?|showed|reports?|reported|contains?|contained|includes?|included|receives?|received|generates?|generated|logs?|logged|prints?|printed|finds?|found)';

  const MATRIX_BEFORE_REL_RE =
    /\b(?:ensure|make\s+sure|be\s+sure|guarantee|verify|confirm|require|request|insist|specify|state|note|remember|promise|check|expect|mean|ask|tell|warn)(?:s|ed|ing)?\s*$|\b(?:so|such|way|manner|mode)\s*$/i;
  const AGENT_SUBJECT_RE = new RegExp(`^\\s*(?:${AGENT_SUBJECT_SRC}|${NORMATIVE_HOST_WE_PROHIBITION_SRC})\\b`, 'i');
  const NON_DONOT_PROHIBITION_SRC =
    "(?:never|refus(?:e|ing)(?:\\s+to)?|forbid(?:ding)?|prohibit(?:ing)?|disallow(?:ing)?|refrain(?:ing)?\\s+from|avoid(?:ing)?|without|no\\s+(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?|modif(?:y|ying)|touch(?:ing)?)|mak(?:e|ing)\\s+zero|with\\s+zero|zero\\s+(?:edits?|changes?|modifications?)|leave\\s+(?:all\\s+|the\\s+|existing\\s+)?(?:files?|code|repo|repository|everything)\\s+untouched|read[- ]only)";
  const POLITE_FILLER_ADV_SRC = '(?:please|kindly|just|only|simply|now)';
  const REL_STOP_FILLER_SRC = `(?:(?:${POLITE_FILLER_ADV_SRC}|also)\\s+)*`;
  const PAREN_PROHIBITION_LEAD_SRC = `(?:(?:${POLITE_FILLER_ADV_SRC}(?:\\s*,)?\\s+){0,3}(?:do\\s+not|don't|dont|never|no|without|make\\s+zero|making\\s+zero|leave|forbid|forbidding|prohibit|prohibiting|disallow|disallowing|refuse|refusing|avoid|avoiding|refrain|refraining|read[- ]only|${MODAL_AGENT_PROHIBITION_SRC}|(?:${HOST_AGENT_NAME_SRC}|we)\\s+${PRE_MODAL_ADV_SRC}(?:must|should|shall|cannot|can't|do\\s+not|don't|dont|never))\\b)`;
  const REL_STOP_RE = new RegExp(
    String.raw`\b(?:when|where|while|if|unless|because|although|though)\b|__zero_obs__\s+(?:and|then|also|but|yet|instead)\b|\b(?:and|then|also|but|yet|instead)\s+${REL_STOP_FILLER_SRC}(?:${MUTATING_VERB_SRC}|explain|analyze|analyse|describe|summarize|review|audit|inspect|check|verify)|\b(?:and|or|then|also|but|yet|instead)\s+${REL_STOP_FILLER_SRC}(?:${NON_DONOT_PROHIBITION_SRC}|${AGENT_SUBJECT_SRC}\b|${NORMATIVE_HOST_WE_PROHIBITION_SRC}\b)|\b(?:then|also|but|yet|instead)\s+${REL_STOP_FILLER_SRC}(?:do\s+not|don't|dont|not)\b|\b(?:and|or)\s+${REL_STOP_FILLER_SRC}(?:do\s+not|don't|dont)\s+${POST_NEG_ADV_SRC}(?:(?:allow|permit|let)\b|(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}(?:edits?|changes?|modifications?|writ(?:e|ing)|edit(?:ing)?)\b|${REPO_MUTATE_PHRASE_SRC}|${COORD_OBJECTLESS_WRITE_PHRASE_SRC}|${SHIP_VERB_SRC}\b|${OBJECTLESS_ALL_MUTATE_SRC})`,
    'i',
  );
  const NEG_CUE_RE =
    /\b(?:do\s+not|don't|dont|does\s+not|doesn't|must\s+not|mustn't|should\s+not|shouldn't|shall\s+not|never|refus(?:e|ing)|forbid(?:ding)?|prohibit(?:ing)?|disallow(?:ing)?|avoid(?:ing)?|refrain(?:ing)?\s+from|without|no|zero)\b/i;
  const REPORTING_ZERO_RE = new RegExp(
    String.raw`\b${REPORTING_VERB_SRC}\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC}(?:\s*(?:,|or|and)\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC})*\b`,
    'gi',
  );
  const SUBORD_STATE_ZERO_RE = new RegExp(
    String.raw`\b(?:when|where|while|that|which)\b[^,;.:\n!?—–]*?\b(?:has|have|had|gets?|got)\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC}(?:\s*(?:,|or|and)\s+(?:with\s+)?zero\s+${ZERO_NOUN_SRC})*\b`,
    'gi',
  );
  const ADV_SUBJ_START_RE = new RegExp(
    String.raw`^\s*(?!you\b|the\s+agent\b|agents?\b|the\s+assistant\b|the\s+model\b|stackpowers\b|${NORMATIVE_HOST_WE_PROHIBITION_SRC}\b|mak(?:e|ing)\b|zero\b|no\b|not\b|never\b|refus(?:e|ing)\b|forbid(?:ding)?\b|prohibit(?:ing)?\b|disallow(?:ing)?\b|refrain(?:ing)?\b|avoid(?:ing)?\b|without\b|do(?:ing)?\b)(?:they|it|these|those|(?:the|a|an)\s+[a-z0-9_-]+|[a-z0-9_-]+)\s+(?!ing\b)`,
    'i',
  );
  const FINITE_NEG_WRITE_RE = new RegExp(
    String.raw`\b(?:do\s+not|don't|dont|does\s+not|doesn't|did\s+not|didn't|is\s+not|isn't|are\s+not|aren't|was\s+not|wasn't|were\s+not|weren't|must\s+not|mustn't|shall\s+not|will\s+not|won't|would\s+not|wouldn't|cannot|can't|could\s+not|couldn't|never|fail(?:s)?\s+to)\s+${POST_NEG_ADV_SRC}(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}(?:${WRITE_TARGET_SRC}|${COORD_PRE_MERGE_SRC}(?:auto[- ]?)?merg(?:e|ing)\b)`,
    'i',
  );
  const CLAUSE_SPLIT_RE = new RegExp(
    String.raw`([,;\n!?—–]+|\s+[-–—]+\s+|\((?=\s*${PAREN_PROHIBITION_LEAD_SRC})|(?:[)\]}|>]|\s+\/|\/(?=\s))(?=\s*${PAREN_PROHIBITION_LEAD_SRC})|[:.](?=\s|$)|\.(?=(?:${POLITE_FILLER_ADV_SRC}(?:\s*,)?\s+){0,3}(?:do\s+not|don't|dont|never|without|no|make\s+zero|making\s+zero|leave|read[- ]only|forbid|forbidding|prohibit|prohibiting|disallow|disallowing|refuse|refusing|avoid|avoiding|refrain|refraining|(?:${MODAL_AGENT_PROHIBITION_SRC}|(?:${HOST_AGENT_NAME_SRC}|we)\s+(?:cannot|can't|do\s+not|don't|dont)))\b))`,
  );
  const READ_ONLY_PROHIBITION_RE = new RegExp(
    String.raw`${GUARDED_STRICT_PROHIBITION_LEADER_SRC}\s+${POST_NEG_ADV_SRC}(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}${WRITE_TARGET_SRC}|\b(?:(?:with|mak(?:e|ing))\s+)?zero\s+${ZERO_NOUN_SRC}\b|\bleave\s+(?:all\s+|the\s+|existing\s+)?(?:files?|code|repo|repository|everything)\s+untouched\b|\bread[- ]only\b`,
  );
  const STRIP_NEG_1_RE = new RegExp(
    String.raw`\b${FULL_NEGATION_LEADER_SRC}\s+${POST_NEG_ADV_SRC}(?:auto[- ]?)?(?:mak(?:e|ing)\s+(?:any\s+)?)?${SCOPE_NOUN_MOD_SRC}${MUTATE_OR_SHIP_TARGET_SRC}`,
    'g',
  );
  const STRIP_NEG_2_RE = new RegExp(
    String.raw`\b(?:(?:with|mak(?:e|ing))\s+)?zero\s+${ZERO_NOUN_SRC}(?:\s+(?:any\s+|all\s+|the\s+|this\s+|existing\s+)*(?:files?|source\s+code|code|repo|repository|anything|everything))?\b`,
    'g',
  );
  const POLITE_READONLY_RE = new RegExp(`\\b(?:${POLITE_FILLER_ADV_SRC}|read[- ]only|and|or)\\b`, 'g');
  const NOUN_MODIFIER_PHRASE_RE = new RegExp(
    String.raw`^\s*(?:(?:just|only|simply|now|please)\s+)?(?:${MUTATING_VERB_SRC})(?:\s*\/\s*(?:${MUTATING_VERB_SRC}))*\s+(?:behavio(?:u)?rs?|flows?|logic|modes?|handling|semantics|mechanisms?|strateg(?:y|ies)|lifecycles?|paths?|steps?|checks?|code|diffs?|pipelines?|operations?|rules?|changes?|handlers?|functions?|methods?|routes?|tests?|scripts?|schemas?|modules?|helpers?|adapters?|configs|templates?|endpoints?)\b`,
  );
  const MUTATING_ACTION_1_RE = new RegExp(
    String.raw`\b(?:and|then|also|but|yet|instead)\s+(?:(?:please|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
  );
  const MUTATING_ACTION_2_RE = new RegExp(
    String.raw`(?:^|[,;.:\n!?—–]|\s+[-–—]+\s+)\s*(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly|just|now|simply|only)\s+)*(?:${MUTATING_VERB_SRC})\b`,
  );
  const MERGE_FORBIDDEN_RE = new RegExp(
    String.raw`\b(?:${FULL_NEGATION_LEADER_SRC}|(?:(?:${HOST_AGENT_NAME_SRC}|we|${AGENT_SUBJECT_SRC})\s+${PRE_MODAL_ADV_SRC}(?:cannot|can't)|(?:must|should|shall)\s+${PRE_MODAL_ADV_SRC}(?:not|never)|(?:must|should)n't))\s+${POST_NEG_ADV_SRC}${COORD_PRE_MERGE_SRC}(?:any\s+)?(?:auto[- ]?)?merg(?:e|ing)\b`,
  );
  const REFACTOR_WORD_SRC =
    '(?:refactor(?:ing)?|simplif(?:y|ying)|clean(?:ing)?\\s+up|restructur(?:e|ing)|renam(?:e|ing)|extract(?:ing)?)';
  const REFACTOR_ADV_SRC = '(?:(?:[a-z]{2,15}ly|at\\s+all)\\s+){0,3}';
  const NEG_REFACTOR_NONCONJ_WORD_SRC =
    '(?!(?:and|or|nor|but|yet|then|also|instead|that|which|who|when|where|while)\\b)[a-z0-9_-]+';
  const NEG_REFACTOR_ITEM_SRC =
    `(?:${NEG_REFACTOR_NONCONJ_WORD_SRC}(?:\\s+${NEG_REFACTOR_NONCONJ_WORD_SRC}){0,3})`;
  const COORD_NEG_REFACTOR_PREFIX_SRC =
    `(?:${NEG_REFACTOR_ITEM_SRC}(?:\\s*,\\s*(?:(?:or|nor)\\s+)?|\\s+(?:or|nor)\\s+)${REFACTOR_ADV_SRC}){0,3}`;
  const NEGATED_REFACTOR_RE = new RegExp(
    String.raw`\b(?:do\s+not|don't|dont|does\s+not|doesn't|did\s+not|didn't|is\s+not|isn't|are\s+not|aren't|was\s+not|wasn't|were\s+not|weren't|must\s+not|mustn't|should\s+not|shouldn't|shall\s+not|will\s+not|won't|would\s+not|wouldn't|cannot|can't|could\s+not|couldn't|never|fail(?:s|ed|ing)?\s+to|without)\s+${REFACTOR_ADV_SRC}${COORD_NEG_REFACTOR_PREFIX_SRC}${REFACTOR_WORD_SRC}(?:(?:\s*,\s*(?:(?:or|nor)\s+)?|\s+(?:or|nor)\s+)${REFACTOR_ADV_SRC}${REFACTOR_WORD_SRC}){0,3}\b`,
    'gi',
  );
  const BUG_LEAD_MOD_SRC =
    '(?!(?:and|or|then|also|refactor|simplify|clean|restructure|rename|extract)\\b)[a-z0-9_-]+';
  const BUG_FIX_LEAD_RE = new RegExp(
    String.raw`^(?:(?:please|can\s+you|could\s+you|would\s+you|will\s+you|kindly)\s+)*fix\s+(?:(?:the|a|an|this|that)\s+)?(?:${BUG_LEAD_MOD_SRC}\s+){0,3}(?:bugs?(?:\s*:|\b)|(?:crash(?:es)?|errors?|failures?|issues?|regressions?)(?=\s*(?::|where\b)))`,
  );
  const SYMPTOM_GUARD_WORD_SRC =
    '(?!(?:and|or|so|to|that|which|who|when|where|while|until|before|after|because|since|unless|avoiding|preventing|reducing|eliminating)\\b|without(?=\\s+(?:(?:causing|introducing|triggering|producing|emitting|hitting|throwing|breaking|raising|creating|crashing|failing|returning|risking|generating)\\s+(?:[a-z0-9_-]+\\s+){0,2}|(?:(?:any|further|new|more|runtime|syntax|type|existing|the|an?)\\s+){1,2})?(?:throws?|crashes?|fails?|errors?|breaks?|hangs?|freezes?|panics?|loops?|stops?|returns?)\\b)|(?:with|for)(?=\\s+(?:zero|no|fewer|less|minimal|clean(?:er)?|better|proper|safer|faster|clear(?:er)?)\\b)|for(?=\\s+(?:fixing|resolving|stopping|catching|handling)\\s+(?:[a-z0-9_-]+\\s+){0,2}(?:throws?|crashes?|fails?|errors?|breaks?|hangs?|freezes?|panics?|loops?|stops?|returns?)\\b))[a-z0-9_-]+';
  const SYMPTOM_PREDICATE_SRC =
    '(?:throws?|crashes?|fails?|errors?|breaks?|hangs?|freezes?|panics?|loops?|stops?|returns?|is\\s+broken|does\\s+not|doesn\'t|won\'t|can\'t|cannot|never)';
  const ACTIVE_COORD_REFACTOR_RE = new RegExp(
    String.raw`(?:\b(?:and|then|also)\s+|[;.]\s*)(?:(?:please|kindly|just|now|simply|only)\s+)*(?:refactor|simplify|clean\s+up|restructure|rename|extract)\b(?!\s+(?:${SYMPTOM_GUARD_WORD_SRC}\s+){0,3}${SYMPTOM_PREDICATE_SRC}\b)`,
  );

  cachedHeavyRouteRegexes = {
    MATRIX_BEFORE_REL_RE,
    AGENT_SUBJECT_RE,
    REL_STOP_RE,
    NEG_CUE_RE,
    REPORTING_ZERO_RE,
    SUBORD_STATE_ZERO_RE,
    ADV_SUBJ_START_RE,
    FINITE_NEG_WRITE_RE,
    CLAUSE_SPLIT_RE,
    READ_ONLY_PROHIBITION_RE,
    STRIP_NEG_1_RE,
    STRIP_NEG_2_RE,
    POLITE_READONLY_RE,
    NOUN_MODIFIER_PHRASE_RE,
    MERGE_FORBIDDEN_RE,
    NEGATED_REFACTOR_RE,
    BUG_FIX_LEAD_RE,
    ACTIVE_COORD_REFACTOR_RE,
  };
  return cachedHeavyRouteRegexes;
}

// These are actions only at the head of a request clause, not an inventory of
// words found anywhere in a report, a quotation, or a subordinate objective.
function directive(clause) {
  if (/^(?:merge|hop nhat|gop)\s+(?:(?:the|this|that|a|my|our)\s+)?(?:pr|pull request|#\d+|branch|nhanh)\b/.test(clause)) return 'merge';
  if (/^(?:deploy(?:\s+(?:it|this|the|to|len|production|prod|staging)\b|$)|trien khai (?:len|toi) (?:production|prod|staging)\b)/.test(clause)) return 'deploy';
  if (/^(?:(?:prepare|finish|babysit|ship|chuan bi)\s+(?:(?:the|this|that|a|my|our)\s+)?(?:pr|pull request|#\d+)|(?:get|make) (?:the |this |that |a |my |our )?(?:pr|pull request|#\d+)(?: #\d+)? (?:merge[- ])?ready|fix ci|resolve review)\b/.test(clause)) return 'prepare';
  if (/^(?:orchestrate|coordinate)\s+\S/.test(clause)) return 'coordinate';
  if (/^(?:run (?:an? |the )?eval|evaluate (?:skill|agent|workflow)|benchmark skill|hillclimb)\b/.test(clause)) return 'evaluate';
  if (/^run\b.*\b(?:overnight|unattended|autonomous loop)\b/.test(clause)) return 'run';
  if (/^(?:implement|add|build|create|them|tao|trien khai|xay dung|bo sung|khoi tao|tich hop|ket noi|lam(?!\s+(?:sao|the nao|gi|ro|on)\b))\s+\S/.test(clause)) return 'feature';
  if (/^(?:fix|change|edit|refactor|write|update|patch|modify|remove|delete|repair|maintain|redesign|design|simplify|clean up|restructure|rename|extract|optimize|speed up|make(?! sure\b)|mechanical (?:codemod )?rename|sua(?: loi)?|chinh sua|thay doi|cap nhat|toi uu(?: hoa)?|tang toc|xoa|viet(?!\s+(?:gi|sao)\b)|tach|doi ten|cai tien|nang cap|xu ly|khac phuc|cau hinh|dong bo)\s+\S/.test(clause)) return 'edit';
  return null;
}

// Future consent cannot be represented by an unconditional grant in a contract.
function awaitsApproval(text) {
  const condSplitRe = /\b(?:after|once|when|if|until|pending|subject to|wait for|as soon as|sau khi|khi|neu|cho(?!\s+phep\b)|doi|chi khi)\s+/;
  const subSplitRe = /\s*(?:[,;]|\.(?=\s|$)|\b(?:and(?:\s+then)?|or|then|va|roi|sau\s+do)\b)\s*/;
  const leadConnectorRe = /^(?:(?:also|only|once|when|after|until|then|still|first|finally|pending|even|if|va|roi|sau\s+do|chi|cung|phai|se|da|van|hay)\s+)+/;
  const enSubject = '(?:i|we|you|they|he|she|someone|anyone|(?:a |an |the )?(?:human|user|owner|maintainer|reviewer|lead|author|admin|approver|team|stakeholder)s?)';
  const enAux = "(?:(?:'ve|'s)\\s+|\\s+(?:(?:have|has|is|are|will|can|may|must|should|to|do|does|did|get|gets|got|give|gives|gave|grant|grants|granted|receive|receives|received)\\s+)?)";
  const enMod = '(?:(?:also|already|explicit|explicitly|final|written|manual|human|finally|my|our|your|their)\\s+)*';
  const enNoun = '(?:approval|confirmation|permission|consent|sign[- ]?off|go[- ]ahead|green light|lgtm)';
  const enNounFollow = '(?=$|\\s+(?:from|by|is|has|arrives?|comes?|granted|given|received|recorded|done|complete|pending|first|on|in|for|to|before)\\b)';
  const enVerb = `(?:approv(?:e|es|ed)|confirm(?:s|ed)?|authoriz(?:e|es|ed)|sign(?:s|ed)?[- ]off|say(?:s)? (?:yes|ok|okay)|give(?:s)? (?:(?:me|us|you) )?(?:the )?(?:go[- ]ahead|green light|ok|okay|${enNoun})|(?:the )?(?:go[- ]ahead|green light)|${enNoun})`;
  const enActiveRe = new RegExp(`^${enSubject}${enAux}${enMod}${enVerb}\\b`);
  const enAcquireRe = /^(?:i|we|you|they)(?:'ve|\s+(?:have|has|get|gets|got|receive|receives|received))\s+/;
  const enPossNounRe = new RegExp(`^(?:(?:my|our|your|their|explicit|human|final|(?:the |an? )?(?:human|owner|reviewer|maintainer|user|team|lead|admin|approver|stakeholder)(?:'s|s')?)\\s+)+${enNoun}${enNounFollow}`);
  const enBareNounRe = new RegExp(`^(?:the\\s+)?${enNoun}${enNounFollow}`);
  const enPassiveRe = /^(?:(?:(?:it(?:'s| is)|(?:(?:the|this|my|our|your) )?(?:pr|pull request|change|changes|patch|branch|review|reviews) (?:is|are|has been|have been)|is|are|has been|have been|be|been)\s+)?(?:approved|confirmed|authorized|signed[- ]off|given (?:(?:me|us|you) )?(?:the )?(?:go[- ]ahead|green light)|okayed|ok'd)|(?:(?:it|(?:(?:the|this|my|our|your) )?(?:pr|pull request|change|changes|patch|branch|review|reviews))\s+)?(?:gets?|get|got)\s+(?:approved|confirmed|authorized|signed[- ]off|(?:the )?(?:go[- ]ahead|green light)|okayed|ok'd))(?=$|\s+(?:by|from|first|before|in|on|for|to)\b)/;
  const viSubject = '(?:anh|chi|em|minh|toi|ban|chu(?:\\s+du\\s+an|\\s+repo)?|nguoi\\s+(?:duyet|review|phu\\s+trach)|khach\\s+hang|maintainer|owner|reviewer|lead|team|sep|moi\\s+nguoi)';
  const viVerb = '(?:duyet|phe\\s+duyet|xac\\s+nhan|dong\\s+y|cho\\s+phep|chap\\s+thuan|thong\\s+qua|bat\\s+den\\s+xanh|lgtm)';
  const viApprovalRe = new RegExp(`^(?:${viSubject}\\s+(?:(?:da|se|cung|duoc|phai|chinh\\s+thuc)\\s+)*${viVerb}|(?:(?:pr|pull request|ban va|nhanh|no|${viSubject})\\s+)?duoc\\s+(?:${viSubject}\\s+)?${viVerb}|(?:co\\s+)?(?:su\\s+)?(?:phe\\s+duyet|xac\\s+nhan|dong\\s+y|cho\\s+phep|chap\\s+thuan)(?:\\s+(?:cua|tu)\\s+${viSubject})?)\\b`);

  return text.split(condSplitRe).slice(1).some((part) =>
    part.split(subSplitRe).some((raw) => {
      const sub = raw.trim().replace(leadConnectorRe, '');
      if (!sub) return false;
      const acquired = sub.replace(enAcquireRe, '');
      return (
        enActiveRe.test(sub) ||
        enPossNounRe.test(acquired) ||
        enBareNounRe.test(acquired) ||
        enPassiveRe.test(sub) ||
        viApprovalRe.test(sub)
      );
    }));
}

function requestDecision(text) {
  const lower = text.toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    // Hide quoted instructions, but retain a quoted object for prohibitions such as do not modify `auth.js`.
    .replace(/`{3}[\s\S]*?`{3}|`[^`\n]*`|"[^"\n]*"|“[^”\n]*”|(?<!\w)'[^'\n]*'(?!\w)|^\s*>[^\n]*/gm, ' "quoted" ');
  const folded = foldDiacritics(lower);
  const {
    readOnlyExplainStart, viExplainStart, isReviewRequest, viReviewRequest,
    PLAN_LEAD_RE, viPlanLead, viReadOnlyProhibition, MUTATING_ACTION_1_RE, MUTATING_ACTION_2_RE,
  } = getFastRouteRegexes();

  const stripPrefix = (part) => part.trim().replace(/^(?:(?:please|kindly|can you|could you|would you|will you|help me(?: to)?|i want(?: you)? to|hay|vui long|giup (?:minh|toi|anh)|(?:minh|toi|anh) (?:dang )?muon(?: ban| em)?|ban|em)\s+)+/, '');
  const clauses = (value) => value.split(/(?:[,;!?\n]|[.](?=\s|$)|\b(?:and(?:\s+then)?|then|also|va|roi|sau\s+do|dong\s+thoi)\b)\s*/)
    .filter((part) => part.trim());
  const [first = '', ...rest] = clauses(folded);
  const original = stripPrefix(first);
  const lead = original.replace(/^(?:just|only|chi)\s+/, '');
  const plan = PLAN_LEAD_RE.test(lead) || viPlanLead.test(lead) || /^(?:plan|ke hoach)\b/.test(lead);
  const review = /^(?:review|audit|inspect (?:changes|diff|pr)|ra soat)\b/.test(lead) ||
    isReviewRequest.test(lead) || viReviewRequest.test(lead);
  const explain = readOnlyExplainStart.test(lead) || viExplainStart.test(lead) ||
    /^(?:investigate|inspect|check|diagnose|assess|dieu tra|tim hieu|kiem tra|xem|is|does|what|why|should)\b/.test(lead);
  const readEndpoint = plan ? 'plan' : review ? 'review' : explain ? 'explain' : null;
  const only = /^(?:only|chi)\b|\b(?:only|thoi)\b/.test(original);
  const actions = new Set();
  if (!readEndpoint) {
    const firstAction = directive(lead);
    if (firstAction) actions.add(firstAction);
    if (lead === 'merge' && /^deploy (?:the |this |that )?(?:pr|pull request|#\d+)\b/.test(rest[0])) actions.add('merge');
  }

  // "Review and fix" is two requests. "Explain how to add and remove" is
  // one. Do not promote a quoted, reported or embedded action into a grant.
  const nested = readEndpoint && /\b(?:how|whether|which|that(?! (?:pr|diff|file)\b)|if|to|cach|de|lieu|neu)\b/.test(lead);
  // In "Plan: add X and update Y", both items belong to the plan.
  // A colon in a drive path, URL or file:line is not a list heading.
  const informationalList = readEndpoint && /[:：](?=\s|$|[a-z])/.test(lead);

  const HAS_ANY_NEG_OR_RO_CUE =
    /\b(?:not|never|cannot|without|no|zero|untouched|read[- ]only|dont|wont|khong|dung|chua|chi\s+doc)|n't|\b(?:refus|forbid|prohibit|disallow|refrain|avoid)/i.test(
      `${lower} ${folded}`,
    );

  const maskDescriptiveClauses = (src) => {
    const {
      CLAUSE_SPLIT_RE,
      REPORTING_ZERO_RE,
      SUBORD_STATE_ZERO_RE,
      MATRIX_BEFORE_REL_RE,
      AGENT_SUBJECT_RE,
      ADV_SUBJ_START_RE,
      REL_STOP_RE,
      NEG_CUE_RE,
      FINITE_NEG_WRITE_RE,
    } = getHeavyRouteRegexes();
    return src
      .split(CLAUSE_SPLIT_RE)
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg;
        const s = seg
          .replace(REPORTING_ZERO_RE, ' __zero_obs__ ')
          .replace(SUBORD_STATE_ZERO_RE, ' __zero_obs__ ');
        let out = '';
        let pos = 0;
        const clauseIntroRe = /\b(?:that|which|who|when|where|while)\b/g;
        const firstNonWs = s.search(/\S/);
        let m;
        while ((m = clauseIntroRe.exec(s)) !== null) {
          if (m.index < pos) continue;
          if (firstNonWs === -1 || m.index <= firstNonWs) continue;
          const kw = m[0];
          const before = s.slice(Math.max(0, m.index - 80), m.index);
          const afterKw = s.slice(m.index + kw.length);
          if (kw === 'that' || kw === 'which' || kw === 'who') {
            if (MATRIX_BEFORE_REL_RE.test(before) || AGENT_SUBJECT_RE.test(afterKw)) continue;
          } else if (!ADV_SUBJ_START_RE.test(afterKw)) {
            continue;
          }
          const stopMatch = REL_STOP_RE.exec(afterKw);
          const relEnd = stopMatch ? m.index + kw.length + stopMatch.index : s.length;
          const span = s.slice(m.index, relEnd);
          if (kw === 'that' || kw === 'which' || kw === 'who') {
            if (!NEG_CUE_RE.test(span)) {
              clauseIntroRe.lastIndex = relEnd;
              continue;
            }
          } else if (!FINITE_NEG_WRITE_RE.test(span)) {
            continue;
          }
          out += s.slice(pos, m.index) + ' ';
          pos = relEnd;
          clauseIntroRe.lastIndex = pos;
        }
        return (out + s.slice(pos)).replace(/__zero_obs__/g, ' ');
      })
      .join('');
  };

  const prohibitionText = HAS_ANY_NEG_OR_RO_CUE ? maskDescriptiveClauses(lower) : lower;
  const hasReadOnlyProhibition =
    HAS_ANY_NEG_OR_RO_CUE &&
    (getHeavyRouteRegexes().READ_ONLY_PROHIBITION_RE.test(prohibitionText) || viReadOnlyProhibition.test(folded));
  const strippedNegations = HAS_ANY_NEG_OR_RO_CUE
    ? (() => {
        const { STRIP_NEG_1_RE, STRIP_NEG_2_RE, POLITE_READONLY_RE, NOUN_MODIFIER_PHRASE_RE } = getHeavyRouteRegexes();
        return prohibitionText
          .replace(STRIP_NEG_1_RE, ' __neg_clause__ ')
          .replace(STRIP_NEG_2_RE, ' __neg_clause__ ')
          .replace(/\bleave\s+(?:all\s+|the\s+|existing\s+)?(?:files?|code|repo|repository|everything)\s+untouched\b/g, ' __neg_clause__ ')
          .replace(/\(((?:[^()]|\([^()]*\))*)\)/g, (full, inner, offset, str) => {
            if (!/(?:__neg_clause__|\bread[- ]only\b)/.test(inner)) return full;
            const remainder = inner
              .replace(/__neg_clause__/g, ' ')
              .replace(POLITE_READONLY_RE, ' ')
              .replace(/[\s,;:.!?]+/g, '');
            if (remainder !== '') return full;
            const after = str.slice(offset + full.length);
            return NOUN_MODIFIER_PHRASE_RE.test(after) ? ' ' : '; ';
          })
          .replace(/__neg_clause__/g, ' ')
          .replace(/\bmerge[- ]ready\b/g, ' ');
      })()
    : lower.replace(/\bmerge[- ]ready\b/g, ' ');
  // A comma inside "do not push, deploy, and edit" separates prohibited
  // verbs, not new requests. A mask can remove grants, never introduce one.
  if (!informationalList && (readEndpoint || actions.size > 0 || viReadOnlyProhibition.test(lead))) {
    const continuation = (part) => {
      const clause = stripPrefix(part);
      // An independent ", and edit" can share a stated PR object.
      if (clause === 'edit' && /\b(?:pr|pull request)\b/.test(lead) && /,\s*and(?:\s+also)?\s+edit$/.test(folded)) return 'edit';
      return directive(clause);
    };
    const unmasked = HAS_ANY_NEG_OR_RO_CUE
      ? new Set(clauses(foldDiacritics(strippedNegations)).slice(1).map(continuation))
      : null;
    for (const part of rest) {
      if (nested && !/^(?:please|kindly|hay|vui long)\b/.test(part)) continue;
      const action = continuation(part);
      if (action && (!unmasked || unmasked.has(action))) actions.add(action);
    }
  }
  // A separate local imperative can follow a test/build status sentence
  // or an inspection aside. Neither construction delegates remote actions.
  const afterCheck = !readEndpoint && rest.length === 1 &&
    /^(?:if|when) (?:the )?(?:tests?|checks?|build|ci|suite|pipeline) (?:pass|passes|succeeds?|is green|are green)\.\s+/.test(folded) &&
    directive(stripPrefix(rest[0])) === 'edit';
  // Parentheses are not consent. Accept only a single affirmative check
  // status; an unknown or conditional aside stays part of the inspection.
  const aside = !informationalList && !rest.length &&
    /^(?:inspect|check|diagnose)\s+[^()]+ \(([^()]+)\)\s+(?:please )?(?:fix|repair) (?:it|this)$/.exec(lead);
  const afterAside = aside && !/\b(?:how|whether|why|if|to|plan)\b/.test(lead) &&
    /^(?:now that )?(?:the )?(?:tests?|checks?|build|ci|suite|pipeline) (?:pass|passes|passed|succeeds?|succeeded|is green|are green)$/.test(aside[1]);
  if ((afterCheck || afterAside) && !awaitsApproval(folded)) actions.add('edit');
  const prepare = actions.has('prepare');
  const merge = actions.has('merge');
  const deploy = actions.has('deploy');
  const actionScanText = plan
    ? strippedNegations.replace(PLAN_LEAD_RE, ' ')
    : strippedNegations;
  const hasMutatingAction =
    MUTATING_ACTION_1_RE.test(actionScanText) ||
    MUTATING_ACTION_2_RE.test(actionScanText);

  const mergeForbidden = (HAS_ANY_NEG_OR_RO_CUE && getHeavyRouteRegexes().MERGE_FORBIDDEN_RE.test(prohibitionText)) ||
    /\b(?:khong|chua|dung)\s+(?:duoc\s+)?(?:merge|gop|hop nhat)\b/.test(folded);
  const deployForbidden = /\b(?:do not|don't|dont|no|never|without|khong|chua|dung)\s+(?:duoc\s+)?deploy(?:ing)?\b/.test(folded);
  const noAction = [first, ...rest].some((part) => {
    const clause = stripPrefix(part);
    return /(?:^|\(\s*)(?:(?:i'm |i am |i was )?(?:just|only) asking|(?:just|only) a question|take no action|no action(?:s)?(?: needed| required)?|do nothing|(?:do not|don't|dont) (?:take (?:any )?action|do anything))\b/.test(clause) ||
      /(?:^|\(\s*)(?:(?:anh |em |minh |toi )?chi hoi|dung lam gi|khong (?:can )?(?:lam gi|thuc hien gi|hanh dong))\b/.test(clause);
  });
  const pendingApproval = (merge || deploy) && awaitsApproval(folded);
  const requestedWrite = actions.size > 0;
  const readLimit = hasReadOnlyProhibition || (readEndpoint && only);
  // Preparation can stop at review without editing or landing the PR.
  const requiresWrite = requestedWrite && !(prepare && actions.size === 1 && hasReadOnlyProhibition);
  const conflict = (readLimit && (hasMutatingAction || requiresWrite)) || (only && prepare && merge) ||
    (merge && mergeForbidden && !prepare) || (deploy && deployForbidden);
  const allowWrite = requestedWrite && !noAction && !pendingApproval && !readLimit && !conflict && (!deploy || merge);
  const allowMerge = allowWrite && merge && !mergeForbidden;
  const allowDeploy = allowMerge && deploy && !deployForbidden;
  const authority = { allow_write: allowWrite, allow_merge: allowMerge, allow_deploy: allowDeploy };
  if (!allowWrite) {
    // Read-only goals may follow context or a leading prohibition. Resolving
    // them here cannot turn a conditional or an embedded request into a grant.
    const trailingReview = hasReadOnlyProhibition && rest.some((part) => isReviewRequest.test(part) || viReviewRequest.test(part));
    const trailingExplanation = /^(?:if|when)\b/.test(lead) && rest.some((part) =>
      readOnlyExplainStart.test(part) || viExplainStart.test(part));
    const endpoint = readEndpoint || (trailingReview ? 'review' : 'explain');
    let reason = null;
    if (pendingApproval) reason = 'E13: Approval is still pending. Confirm authorization before taking action.';
    else if (conflict) reason = 'E15/E13: Contradictory instructions; clarify the authorized action before changes.';
    else if (deploy && !merge) reason = 'E13: Deployment does not imply permission to merge. Clarify the integration boundary.';
    else if (!readEndpoint && !trailingExplanation && !hasReadOnlyProhibition && !noAction) reason = 'E15: No clear change request. Confirm the action and scope.';
    return {
      endpoint,
      authority,
      reason,
      pendingApproval,
      promptConflict: conflict,
      readOnlyLimit: Boolean(readLimit || readEndpoint || trailingExplanation || noAction),
      noAction,
      neutral: Boolean(!readEndpoint && !trailingExplanation && !hasReadOnlyProhibition && !noAction && !pendingApproval && !conflict && !(deploy && !merge)),
    };
  }

  let endpoint = 'implement-and-verify';
  if (allowDeploy) endpoint = 'deployed';
  else if (allowMerge) endpoint = 'merged';
  else if (prepare || actions.has('coordinate')) endpoint = 'merge-ready';
  else if (actions.has('evaluate')) endpoint = 'accepted';
  return { endpoint, authority, prepare, createsFeature: actions.has('feature') };
}

export function inspectPromptAuthority(prompt, repoDir = null) {
  const text = String(prompt || '').trim();
  if (!text || !/[\p{L}\p{N}]/u.test(text)) {
    return {
      endpoint: 'explain',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
      reason: 'E15: Empty or non-lexical prompt.',
      pendingApproval: false,
      conflict: false,
      readOnlyLimit: false,
      noAction: false,
      neutral: false,
      active: false,
    };
  }
  const base = requestDecision(text);
  const bounded = boundToActiveContract(base, repoDir);
  return {
    ...bounded,
    pendingApproval: Boolean(base.pendingApproval),
    conflict: Boolean(base.promptConflict || bounded.conflict),
    readOnlyLimit: Boolean(base.readOnlyLimit),
    noAction: Boolean(base.noAction),
    neutral: Boolean(base.neutral && !bounded.conflict),
    active: Boolean(bounded.active),
  };
}

// An existing contract is a limit, not a source of new grants. Lost or
// unreadable limits must not be treated like a fresh workspace.
function boundToActiveContract(request, repoDir) {
  if (!repoDir) return request;
  let contract;
  try {
    const root = findContractRepoRoot(repoDir);
    if (!root) return request;
    contract = JSON.parse(fs.readFileSync(path.join(root, '.stackpowers', 'contract.json'), 'utf8'));
  } catch {
    // Ambiguous repository metadata or a vanished contract cannot authorize a new task.
  }
  if (contract?.active === false) return request;
  const limit = resolveAuthority({ contract });
  const ceiling = limit.ok && limit.contract_authority;
  if (ceiling && (!request.authority.allow_write || endpointRank(request.endpoint) <= endpointRank(ceiling))) {
    return { ...request, active: true };
  }
  const conflict = ceiling
    ? `E13: Active contract permits at most ${ceiling}, not ${request.endpoint}. Revise the authorized boundary first.`
    : 'E13: Active contract is invalid or unreadable. Restore a valid authorization boundary first.';
  return {
    active: true,
    conflict,
    endpoint: request.authority.allow_write ? 'explain' : request.endpoint,
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    reason: conflict,
  };
}

export function routePreflight({ prompt = '', repoDir = null, rootDir = null, host = null, skipHostProbe = false } = {}) {
  const text = String(prompt || '').trim();
  const lower = text.toLowerCase();
  const folded = foldDiacritics(text);
  const repoContext = inspectRepoContext(repoDir);
  const hostCaps = skipHostProbe
    ? {
        node: { available: true, version: process.version, path: process.execPath },
        cursor: { available: false, status: 'unsupported' },
        opencode: { available: false, status: 'unverified-live' },
        subagents_via_sp_cli: false,
        background_wake_daemon: false,
      }
    : detectHostCapabilities();
  const triggerLint = rootDir && !skipHostProbe ? lintSkillTriggers({ rootDir }) : null;

  let route = 'feature';
  let rigor = 'verified';
  let writeBoundary = 'authorized-contract-scope';
  let clarificationNeeded = false;
  const ambiguityReasons = [];
  const notes = [];

  const KNOWN_HOSTS = new Set(['claude', 'agy', 'codex', 'opencode', 'cursor', 'node']);
  const targetHost = typeof host === 'string' && host.trim() ? host.trim().toLowerCase() : null;
  if (targetHost) {
    if (targetHost === 'opencode') {
      const binaryAvailable = Boolean(hostCaps.opencode?.binary_available);
      hostCaps.opencode = {
        ...hostCaps.opencode,
        available: false,
        binary_available: binaryAvailable,
        adapter_verified: false,
        status: 'unverified-live',
      };
      notes.push(
        binaryAvailable
          ? 'E10: Target host "opencode" binary detected on PATH, but adapter remains unverified-live (adapter_verified=false).'
          : 'E10: Target host "opencode" is unverified-live (static-packaged only; live CLI unavailable).',
      );
    } else if (targetHost === 'cursor') {
      hostCaps.cursor = {
        ...hostCaps.cursor,
        available: false,
        binary_detected: Boolean(hostCaps.cursor?.binary_detected),
        adapter_verified: false,
        status: 'unsupported',
      };
      notes.push('E10: Target host "cursor" is unsupported/unverified.');
    } else if (!KNOWN_HOSTS.has(targetHost)) {
      Object.defineProperty(hostCaps, targetHost, {
        value: { available: false, status: 'unsupported', version: null, path: null },
        writable: true,
        enumerable: true,
        configurable: true,
      });
      notes.push(`E10: Target host "${targetHost}" is unsupported/unknown.`);
    }
  }

  if (!text || !/[\p{L}\p{N}]/u.test(text)) {
    return {
      preflight: true,
      deterministic_preflight_only: true,
      route: 'investigation',
      rigor: 'direct',
      write_allowed: false,
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
      write_boundary: 'none',
      endpoint: 'explain',
      clarification_needed: true,
      ambiguity_reasons: [
        !text
          ? 'Empty prompt'
          : 'Prompt contains no recognizable alphanumeric/word tokens for deterministic routing',
      ],
      repo_context: repoContext,
      host_capabilities: hostCaps,
      ...(targetHost ? { target_host: targetHost } : {}),
      trigger_lint: triggerLint,
      notes: [
        'E15: Read-only default on ambiguous/empty prompt; code modifications require clear authorization.',
        'Deterministic preflight only; semantic judgment belongs to the active model.',
        ...notes,
      ],
    };
  }

  const decision = boundToActiveContract(requestDecision(text), repoDir);
  const { endpoint, authority, reason, prepare } = decision;
  const writeAllowed = authority.allow_write;
  if (reason) {
    clarificationNeeded = true;
    ambiguityReasons.push(reason);
  }

  const search = /\b(?:search|filter|tim\s+kiem|truy\s+van)\b/.test(folded);
  const performanceRequest = /\b(fast|faster|slow|latency|throughput|memory|optimize|speed\s+up|perf|performance)\b/.test(lower) ||
    /\b(nhanh(?:\s+hon)?|toi\s+uu(?:\s+hoa)?|cham|do\s+tre|hieu\s+nang|tang\s+toc)\b/.test(folded);
  const speedConstraint = search && performanceRequest && decision.createsFeature;

  // Recommendations can change proof obligations, never permission.
  if (!writeAllowed) {
    route = endpoint === 'review' ? 'review-only' : 'investigation';
    rigor = endpoint === 'review' && !/\b(trivial|small|tiny|minor|quick|typo|one-line|single[- ]file|readme|comment)\b/.test(lower)
      ? 'verified'
      : 'direct';
    writeBoundary = 'none';
  } else if (prepare || authority.allow_merge) {
    route = 'pr-finishing';
    rigor = 'verified';
  } else if (/\b(eval|hillclimb|benchmark\s+skill|evaluate\s+(skill|agent|workflow))\b/.test(lower)) {
    route = 'workflow-eval';
    rigor = 'engineered';
    writeBoundary = 'eval-artifacts-only';
  } else if (
    /\b(orchestrate|multi-task|task\s+graph|parallel\s+prs|multiple\s+tasks|dependent\s+prs|parallel\s+owners)\b/.test(lower) ||
    /\bcoordinate\s+(?:\d+|multiple|several|parallel|dependent)\s+(?:prs|tasks|branches|worktrees)\b/.test(lower)
  ) {
    route = 'program-orchestration';
    rigor = 'orchestrated';
    writeBoundary = 'orchestrator-no-worker-code';
  } else if (/\b(overnight|unattended|autonomous\s+loop|while\s+i\s+sleep)\b/.test(lower)) {
    route = 'autonomous-run';
    rigor = 'engineered';
    if (!hostCaps.background_wake_daemon) {
      clarificationNeeded = true;
      ambiguityReasons.push('E10: Host lacks verified background wake daemon for unattended overnight continuation');
    }
  } else if (/\b(verifier|harness|feature[- ]map)\b/.test(lower) && /\b(broken|drift|stale|library|swapped|maintain|repair)\b/.test(lower)) {
    route = 'verifier-maintenance';
    rigor = 'verified';
    writeBoundary = 'harness-and-feature-map-only';
  } else if (performanceRequest && !speedConstraint) {
    route = 'performance';
    rigor = 'engineered';
  } else if (
    (/\b(refactor|simplify|clean\s+up|restructure|rename|extract)\b/.test(lower) &&
    (() => {
      const { NEGATED_REFACTOR_RE, BUG_FIX_LEAD_RE, ACTIVE_COORD_REFACTOR_RE } = getHeavyRouteRegexes();
      const refactorTestText = lower.replace(NEGATED_REFACTOR_RE, ' ');
      if (BUG_FIX_LEAD_RE.test(lower) && !ACTIVE_COORD_REFACTOR_RE.test(refactorTestText)) {
        return false;
      }
      return /\b(refactor|simplify|clean\s+up|restructure|rename|extract)\b/.test(refactorTestText);
    })()) ||
    /\b(?:tach|doi\s+ten|tai\s+cau\s+truc)\b/.test(folded)
  ) {
    route = 'refactor';
    rigor = /\b(typo|comment|rename|single|one-line|trivial)\b/.test(lower) || /\bdoi\s+ten\b/.test(folded) ? 'direct' : 'verified';
  } else if (/\b(fix|bug|broken|error|failing|regression|crash|typo|sua loi|khac phuc|xu ly loi|sua bug)\b/.test(folded)) {
    route = 'bug-fix';
    rigor = /\b(typo|whitespace|comment|trivial|one-line)\b/.test(lower) ? 'direct' : 'verified';
  } else {
    route = 'feature';
    rigor = /\b(trivial|tiny|small\s+note|comment)\b/.test(lower) ? 'direct' : 'verified';
  }

  if (route === 'performance' || speedConstraint) {
    if (speedConstraint) notes.push('E18: Speed is a quality constraint on the search feature, not a separate optimization project.');
    const hasMetric = /(?:\b\d+(?:\.\d+)?\s*(?:(?:ms|s|sec|mb|gb|kb|rps|qps|x)\b|%)|\b(?:p95|p99|baseline|benchmark)\b)/.test(lower);
    if (!hasMetric) {
      clarificationNeeded = true;
      ambiguityReasons.push('E18: Performance request lacks target metric, threshold, or representative workload/baseline');
    }
  }

  // Rigor escalation for architectural redesign, stakeholder traceability, and access control (E29 guarded)
  const hasHeavyArchitecturalScope =
    /\b(?:stakeholders?|multi[- ]stakeholder|multi[- ]team|product[- ]engineering|cross[- ]team\s+traceability|requirement\s+traceability|redesign|rearchitect|across\s+services|cross[- ]service|multi[- ]service|multi[- ]tenant|distributed|token\s+storage|security\s+model)\b/.test(
      lower,
    );
  const isPrincipleMentionOnTrivial =
    /\bprinciple\b/.test(lower) &&
    /\b(typo|whitespace|comment|trivial|one-line)\b/.test(lower) &&
    !hasHeavyArchitecturalScope;
  if (writeAllowed && !isPrincipleMentionOnTrivial) {
    if (/\b(?:stakeholders?|multi[- ]stakeholder|multi[- ]team|product[- ]engineering|cross[- ]team\s+traceability|requirement\s+traceability)\b/.test(lower)) {
      if (rigor === 'direct' || rigor === 'verified' || rigor === 'engineered') {
        rigor = 'product-engineering';
        notes.push('Escalated rigor to product-engineering due to multi-stakeholder/traceability scope.');
      }
    } else if (
      (rigor === 'direct' || rigor === 'verified') &&
      /\b(?:redesign|rearchitect|across\s+services|cross[- ]service|multi[- ]service|multi[- ]tenant|distributed|token\s+storage|security\s+model)\b/.test(lower)
    ) {
      rigor = 'engineered';
      notes.push('Escalated rigor to engineered due to cross-service/architectural redesign scope.');
    } else if (
      rigor === 'direct' &&
      /\b(?:access[- ]control|permission|auth|rbac|acl|security|tenant)\b/.test(lower)
    ) {
      rigor = 'verified';
      notes.push('Escalated rigor out of direct for access-control/security sensitivity.');
    }
  }

  // Context-sensitive routing (E28): search/filter depends on repo context
  if (search) {
    if (repoContext.signals.includes('access-control') || repoContext.signals.includes('database')) {
      if (rigor === 'direct' || rigor === 'verified') rigor = 'engineered';
      notes.push(`E28: Escalated rigor to engineered due to repo signals [${repoContext.signals.join(', ')}]`);
    } else {
      notes.push('E28: Inspect the current UI/data source first. No demonstrated need for new search infrastructure.');
    }
  }

  if (rigor === 'direct') {
    notes.push('E01: Trivial/direct mode selected; skip design docs and multi-agent panels.');
  }
  if (!writeAllowed) {
    notes.push('E15: Read-only route; code modifications forbidden without explicit new authorization.');
  }

  notes.push('Deterministic preflight only; not a substitute for semantic routing.');

  return {
    preflight: true,
    deterministic_preflight_only: true,
    route,
    rigor,
    authority,
    ...(speedConstraint ? { quality_constraints: ['performance'] } : {}),
    ...(decision.active ? { active_contract: true } : {}),
    ...(decision.conflict ? { authority_conflict: decision.conflict } : {}),
    write_allowed: writeAllowed,
    write_boundary: writeBoundary,
    endpoint,
    clarification_needed: clarificationNeeded,
    ambiguity_reasons: ambiguityReasons,
    repo_context: repoContext,
    host_capabilities: hostCaps,
    ...(targetHost ? { target_host: targetHost } : {}),
    trigger_lint: triggerLint,
    notes,
  };
}

// Pre-compile fast-path regex bytecode at module load (zero I/O, no host probe).
routePreflight({ prompt: 'fix a', repoDir: null, skipHostProbe: true });
