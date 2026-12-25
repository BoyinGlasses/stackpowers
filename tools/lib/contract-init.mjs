import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { contractIntentDigest, matchesReceiptIntent } from './contract-identity.mjs';
import { ENDPOINT_ORDER, isReadOnlyContract } from './authority.mjs';
import { RECEIPT_FILE_RE } from './contract-root.mjs';
import { checkFreshness, validateReceipt } from './evidence.mjs';
import { inspectPromptAuthority, routePreflight } from './trigger-lint.mjs';

const VALID_ROUTES = [
  'investigation',
  'review-only',
  'feature',
  'bug-fix',
  'refactor',
  'performance',
  'verifier-maintenance',
  'workflow-eval',
  'program-orchestration',
  'autonomous-run',
  'pr-finishing',
];
const READ_ONLY_ROUTES = new Set(['investigation', 'review-only']);
const VALID_RIGORS = ['direct', 'verified', 'engineered', 'orchestrated', 'product-engineering'];
const READ_ONLY_ENDPOINTS = new Set(['explain', 'plan', 'review']);
const PRODUCT_TDD_ROUTES = new Set(['feature', 'bug-fix', 'refactor', 'performance']);
const STANDARD_TEST_GLOBS = ['tests/**', 'test/**', '**/*.test.*', '**/*.spec.*'];
const KNOWN_ROOT_EXT_SRC =
  'js|cjs|mjs|ts|tsx|jsx|py|go|rs|java|kt|rb|php|cs|cpp|c|h|json|yaml|yml|toml|md|css|html|vue|svelte';
const ROOT_FILE_RE = new RegExp(
  String.raw`(?<![A-Za-z0-9_./\\:-])(?:[A-Za-z0-9_-]+\.(?:${KNOWN_ROOT_EXT_SRC})|Makefile|Dockerfile)(?![A-Za-z0-9_.-])`,
  'g',
);
const RUNTIME_PROSE_NAMES = new Set([
  'node.js',
  'next.js',
  'vue.js',
  'nuxt.js',
  'react.js',
  'express.js',
  'three.js',
  'deno.js',
  'bun.js',
]);

const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const PLUGIN_SP_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'sp.mjs');

// Pre-warm OpenSSL SHA-256 and V8 Windows timezone init at module load (zero I/O).
createHash('sha256').update('').digest('hex');
new Date(0).toISOString();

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

function readStoredBaseSha(filePath) {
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

export function loadContract(contractPath) {
  const absPath = path.resolve(contractPath);
  const parsed = JSON.parse(fs.readFileSync(absPath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid contract JSON at ${absPath}`);
  }
  return parsed;
}

export function reviseContract({
  contract = null,
  contractPath = null,
  updates = {},
  save = false,
} = {}) {
  const existing = contract || (contractPath ? loadContract(contractPath) : null);
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error('reviseContract requires an existing contract object or contractPath');
  }
  const patch = updates && typeof updates === 'object' && !Array.isArray(updates) ? updates : {};
  const nextRevision =
    Number.isInteger(patch.revision) && patch.revision >= (existing.revision || 1)
      ? patch.revision
      : (Number.isInteger(existing.revision) ? existing.revision : 1) + 1;

  const revised = {
    ...existing,
    ...patch,
    id: existing.id,
    revision: nextRevision,
  };
  // Bind the new audit entry to the exact bytes it replaces (E33).
  const history = Array.isArray(patch.revision_history) ? patch.revision_history : null;
  const last = history?.[history.length - 1];
  if (last && typeof last === 'object' && last.revision === nextRevision && !last.prior_hash &&
      contractPath && fs.existsSync(contractPath)) {
    const digest = createHash('sha256').update(fs.readFileSync(path.resolve(contractPath))).digest('hex');
    revised.revision_history = [...history.slice(0, -1), { ...last, prior_hash: `sha256:${digest}` }];
  }
  // Never advance or drop an already-recorded base_sha during contract revision.
  if (Object.hasOwn(existing, 'base_sha')) {
    revised.base_sha = existing.base_sha;
  }

  if (save && contractPath) {
    const absPath = path.resolve(contractPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, `${JSON.stringify(revised, null, 2)}\n`, 'utf8');
  }
  return revised;
}

function slugifyPrompt(prompt) {
  const slug = String(prompt || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 42)
    .replace(/-+$/, '');
  const digest = contractIntentDigest(prompt).split(':')[1].slice(0, 16);
  return `${slug || 'task-contract'}-${digest}`;
}

const SKIP_PYTHON_PKG_DIRS = new Set([
  'src',
  'lib',
  'app',
  'tools',
  'bin',
  'tests',
  'test',
  'verify',
  'docs',
  'doc',
  'scripts',
  'build',
  'dist',
  'venv',
  '.venv',
  'env',
  'node_modules',
  '__pycache__',
  'htmlcov',
  'site-packages',
]);

function readFileHeadSafe(filePath, maxBytes = 65536) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function addSignal(signals, name) {
  if (!signals.includes(name)) signals.push(name);
}

function parseWorkspaceRootDirs(patterns, dirSet) {
  const roots = [];
  for (const raw of patterns) {
    const clean = String(raw || '')
      .trim()
      .replace(/^['"]|['"]$/g, '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '');
    if (!clean || clean.startsWith('!') || clean.startsWith('..')) continue;
    const top = clean.split('/')[0];
    if (top && !top.includes('*') && dirSet.has(top) && !roots.includes(top)) {
      roots.push(top);
    }
  }
  return roots;
}

export function inspectPolyglotRepo(repoDir) {
  const empty = {
    ecosystems: [],
    manifests: [],
    workspace_dirs: [],
    python_packages: [],
    signals: [],
    dirs: new Set(),
    has_go_root_files: false,
    has_py_root_files: false,
  };
  if (!repoDir) return empty;
  let entries;
  try {
    entries = fs.readdirSync(repoDir, { withFileTypes: true });
  } catch {
    return empty;
  }

  const dirs = new Set();
  const files = new Set();
  const lowerFiles = new Map();
  let hasGoRootFiles = false;
  let hasPyRootFiles = false;

  for (const entry of entries) {
    if (entry.isDirectory()) {
      dirs.add(entry.name);
    } else if (entry.isFile()) {
      files.add(entry.name);
      lowerFiles.set(entry.name.toLowerCase(), entry.name);
      if (entry.name.endsWith('.go')) hasGoRootFiles = true;
      if (entry.name.endsWith('.py') && entry.name !== 'setup.py') hasPyRootFiles = true;
    }
  }

  const ecosystems = [];
  const manifests = [];
  const signals = [];
  const workspaceDirs = [];
  const pythonPackages = [];
  const pushUnique = (arr, val) => {
    if (val && !arr.includes(val)) arr.push(val);
  };

  if (files.has('package.json')) {
    pushUnique(ecosystems, 'node');
    pushUnique(manifests, 'package.json');
    const pkgRaw = readFileHeadSafe(path.join(repoDir, 'package.json'));
    try {
      const pkg = JSON.parse(pkgRaw);
      const ws = Array.isArray(pkg?.workspaces)
        ? pkg.workspaces
        : Array.isArray(pkg?.workspaces?.packages)
          ? pkg.workspaces.packages
          : [];
      if (ws.length > 0) {
        pushUnique(ecosystems, 'monorepo');
        for (const root of parseWorkspaceRootDirs(ws, dirs)) pushUnique(workspaceDirs, root);
      }
    } catch {
      // ignore malformed package.json
    }
  }

  for (const wsFile of ['pnpm-workspace.yaml', 'turbo.json', 'nx.json', 'lerna.json']) {
    if (files.has(wsFile)) {
      pushUnique(ecosystems, 'monorepo');
      pushUnique(manifests, wsFile);
    }
  }
  for (const monoDir of ['packages', 'apps', 'services', 'libs', 'modules']) {
    if (dirs.has(monoDir)) {
      pushUnique(ecosystems, 'monorepo');
      pushUnique(workspaceDirs, monoDir);
    }
  }

  const hasPyManifest = ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'pipfile'].some((f) =>
    lowerFiles.has(f),
  );
  if (hasPyManifest) {
    pushUnique(ecosystems, 'python');
    for (const f of ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile']) {
      if (files.has(f)) pushUnique(manifests, f);
    }
    const pyText = [
      files.has('pyproject.toml') ? readFileHeadSafe(path.join(repoDir, 'pyproject.toml')) : '',
      files.has('requirements.txt') ? readFileHeadSafe(path.join(repoDir, 'requirements.txt')) : '',
      files.has('setup.cfg') ? readFileHeadSafe(path.join(repoDir, 'setup.cfg')) : '',
    ]
      .join('\n')
      .toLowerCase();
    if (/\b(?:sqlalchemy|psycopg2?|asyncpg|pymysql|sqlite3?|django|tortoise|sqlmodel|prisma|pymongo|alembic|peewee)\b/.test(pyText)) {
      addSignal(signals, 'database');
    }
    if (/\b(?:fastapi|flask|django|starlette|aiohttp|tornado|streamlit|gradio|litestar)\b/.test(pyText)) {
      addSignal(signals, 'api-or-ui');
    }
    if (/\b(?:pyjwt|python-jose|authlib|passlib|oauth|rbac|acl|permission|auth)\b/.test(pyText)) {
      addSignal(signals, 'access-control');
    }
    for (const dirName of dirs) {
      if (dirName.startsWith('.') || SKIP_PYTHON_PKG_DIRS.has(dirName.toLowerCase())) continue;
      if (fs.existsSync(path.join(repoDir, dirName, '__init__.py'))) {
        pushUnique(pythonPackages, dirName);
      }
    }
  }

  if (files.has('go.mod')) {
    pushUnique(ecosystems, 'go');
    pushUnique(manifests, 'go.mod');
    const goMod = readFileHeadSafe(path.join(repoDir, 'go.mod')).toLowerCase();
    if (/(?:pgx|lib\/pq|gorm|sqlx|entgo|go-sql-driver|sqlite|mongo-driver|bun|database\/sql)/.test(goMod)) {
      addSignal(signals, 'database');
    }
    if (/(?:gin-gonic|labstack\/echo|gofiber|go-chi|gorilla\/mux|grpc|connectrpc|graphql)/.test(goMod)) {
      addSignal(signals, 'api-or-ui');
    }
    if (/(?:golang-jwt|jwt|oauth2|casbin|rbac|acl|auth)/.test(goMod)) {
      addSignal(signals, 'access-control');
    }
  }

  if (files.has('Cargo.toml')) {
    pushUnique(ecosystems, 'rust');
    pushUnique(manifests, 'Cargo.toml');
    const cargoRaw = readFileHeadSafe(path.join(repoDir, 'Cargo.toml'));
    const cargoLower = cargoRaw.toLowerCase();
    if (/\b(?:sqlx|diesel|sea-orm|rusqlite|tokio-postgres|mongodb|sled|rocksdb|surrealdb)\b/.test(cargoLower)) {
      addSignal(signals, 'database');
    }
    if (/\b(?:axum|actix-web|rocket|warp|tonic|hyper|leptos|yew|poem)\b/.test(cargoLower)) {
      addSignal(signals, 'api-or-ui');
    }
    if (/\b(?:jsonwebtoken|oauth2|casbin|rbac|acl|argon2|authn|authz)\b/.test(cargoLower)) {
      addSignal(signals, 'access-control');
    }
    const wsMatch = cargoRaw.match(/\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/);
    if (wsMatch) {
      pushUnique(ecosystems, 'monorepo');
      const members = wsMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const root of parseWorkspaceRootDirs(members, dirs)) pushUnique(workspaceDirs, root);
    }
    if (dirs.has('crates')) {
      pushUnique(ecosystems, 'monorepo');
      pushUnique(workspaceDirs, 'crates');
    }
  }

  return {
    ecosystems,
    manifests,
    workspace_dirs: workspaceDirs,
    python_packages: pythonPackages,
    signals,
    dirs,
    has_go_root_files: hasGoRootFiles,
    has_py_root_files: hasPyRootFiles,
  };
}

function normalizePathList(value) {
  if (value == null) return [];
  const rawItems = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    for (const part of item.split(',')) {
      const clean = part.trim();
      if (clean && !out.includes(clean)) out.push(clean);
    }
  }
  return out;
}

function extractPromptPaths(prompt) {
  const sanitized = String(prompt || '').replace(/https?:\/\/[^\s"'<>)]+/gi, ' ');
  const paths = [];
  const add = (p) => {
    if (p && !paths.includes(p)) paths.push(p);
  };
  for (const m of sanitized.matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+)\b/g)) {
    if (!m[1].startsWith('http')) add(m[1]);
  }
  for (const m of sanitized.matchAll(ROOT_FILE_RE)) {
    const token = m[0];
    if (RUNTIME_PROSE_NAMES.has(token.toLowerCase()) && /^[A-Z]/.test(token)) continue;
    add(token);
  }
  return paths;
}

export function inferAllowedPaths(prompt, repoDir, polyContext = null, { route = null } = {}) {
  const paths = extractPromptPaths(prompt);
  if (paths.length > 0) {
    if (route && PRODUCT_TDD_ROUTES.has(route)) {
      for (const glob of STANDARD_TEST_GLOBS) {
        if (!paths.includes(glob)) paths.push(glob);
      }
    }
    return paths;
  }
  if (repoDir) {
    try {
      const poly = polyContext || inspectPolyglotRepo(repoDir);
      const dirSet = poly.dirs;
      const found = [];
      const addPat = (pat) => {
        if (pat && !found.includes(pat)) found.push(pat);
      };

      const standardCandidates = ['src/**', 'lib/**', 'app/**', 'tools/**', 'bin/**', 'tests/**', 'test/**', 'verify/**'];
      for (const pat of standardCandidates) {
        if (dirSet.has(pat.split('/')[0])) addPat(pat);
      }

      for (const wsDir of poly.workspace_dirs) {
        if (dirSet.has(wsDir)) addPat(`${wsDir}/**`);
      }

      if (poly.ecosystems.includes('go')) {
        for (const goDir of ['cmd', 'internal', 'pkg', 'api']) {
          if (dirSet.has(goDir)) addPat(`${goDir}/**`);
        }
        if (poly.has_go_root_files) addPat('*.go');
      }

      if (poly.ecosystems.includes('rust')) {
        for (const rsDir of ['crates', 'benches', 'examples']) {
          if (dirSet.has(rsDir)) addPat(`${rsDir}/**`);
        }
      }

      if (poly.ecosystems.includes('python')) {
        for (const pyPkg of poly.python_packages) {
          addPat(`${pyPkg}/**`);
        }
        if (poly.python_packages.length === 0 && !dirSet.has('src') && poly.has_py_root_files) {
          addPat('*.py');
        }
      }

      if (found.length > 0) return found;
    } catch {
      // fall back to wildcard
    }
  }
  return ['**'];
}

export function initContract({
  prompt = '',
  repoDir = null,
  host = null,
  id = null,
  owner = 'worker-1',
  outPath = null,
  dryRun = false,
  baseSha = undefined,
  route = null,
  endpoint = null,
  allowPaths = null,
  deniedPaths = null,
  driver = null,
  rigor = null,
  saveReadonly = false,
} = {}) {
  const startedAt = performance.now();
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    const cliCmd = resolveSpCliCommand(repoDir);
    return {
      ok: false,
      exitCode: 2,
      saved: false,
      error: 'contract init requires a non-empty --prompt <text>',
      hint: `${cliCmd} contract init --prompt "Fix CSV quote escaping bug" --repo . --json`,
    };
  }

  const failUsage = (error) => ({ ok: false, exitCode: 2, saved: false, error });

  const explicitRoute = route == null ? null : String(route).trim();
  if (explicitRoute !== null && !VALID_ROUTES.includes(explicitRoute)) {
    return failUsage(`Invalid --route "${explicitRoute}": expected one of ${VALID_ROUTES.join('|')}`);
  }
  const explicitEndpoint = endpoint == null ? null : String(endpoint).trim();
  if (explicitEndpoint !== null && !ENDPOINT_ORDER.includes(explicitEndpoint)) {
    return failUsage(`Invalid --endpoint "${explicitEndpoint}": expected one of ${ENDPOINT_ORDER.join('|')}`);
  }
  const explicitRigor = rigor == null ? null : String(rigor).trim();
  if (explicitRigor !== null && !VALID_RIGORS.includes(explicitRigor)) {
    return failUsage(`Invalid --rigor "${explicitRigor}": expected one of ${VALID_RIGORS.join('|')}`);
  }
  const explicitDriver = driver == null ? null : String(driver).trim();
  if (explicitDriver !== null && !explicitDriver) {
    return failUsage('Invalid --driver: value must be non-empty');
  }
  const explicitAllowPaths = allowPaths == null ? null : normalizePathList(allowPaths);
  if (explicitAllowPaths !== null && explicitAllowPaths.length === 0) {
    return failUsage('Invalid --allow-paths: provide at least one path or glob');
  }
  const explicitDeniedPaths = deniedPaths == null ? null : normalizePathList(deniedPaths);
  if (explicitDeniedPaths !== null && explicitDeniedPaths.length === 0) {
    return failUsage('Invalid --denied-paths: provide at least one path or glob');
  }

  const hasExplicitRoute = explicitRoute !== null;
  const hasExplicitEndpoint = explicitEndpoint !== null;
  if (hasExplicitRoute && hasExplicitEndpoint && READ_ONLY_ROUTES.has(explicitRoute) !== READ_ONLY_ENDPOINTS.has(explicitEndpoint)) {
    return failUsage(`E15: Conflicting --route "${explicitRoute}" and --endpoint "${explicitEndpoint}"`);
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && !fs.statSync(resolvedRepo, { throwIfNoEntry: false })?.isDirectory()) {
    return failUsage(`Repository directory does not exist: ${repoDir}`);
  }

  const preflight = routePreflight({
    prompt: cleanPrompt,
    repoDir: resolvedRepo || process.cwd(),
    host,
    skipHostProbe: !host,
  });

  const requestedReadOnly =
    (hasExplicitEndpoint && READ_ONLY_ENDPOINTS.has(explicitEndpoint)) ||
    (hasExplicitRoute && READ_ONLY_ROUTES.has(explicitRoute));
  const requestedWritable =
    (hasExplicitEndpoint && !READ_ONLY_ENDPOINTS.has(explicitEndpoint)) ||
    (hasExplicitRoute && !READ_ONLY_ROUTES.has(explicitRoute));

  let effectiveRoute = preflight.route;
  let effectiveEndpoint = preflight.endpoint;
  let effectiveAuthority = { ...preflight.authority };
  let clarificationNeeded = preflight.clarification_needed;
  const ambiguityReasons = [...preflight.ambiguity_reasons];

  if (requestedReadOnly) {
    effectiveEndpoint = explicitEndpoint || (explicitRoute === 'review-only' ? 'review' : 'explain');
    effectiveRoute = explicitRoute || (effectiveEndpoint === 'review' ? 'review-only' : 'investigation');
    effectiveAuthority = { allow_write: false, allow_merge: false, allow_deploy: false };
  } else if (requestedWritable || saveReadonly) {
    const guard = inspectPromptAuthority(cleanPrompt, resolvedRepo || process.cwd());
    if (requestedWritable) {
      if (guard.pendingApproval) {
        return failUsage(guard.reason || 'E13: Explicit flags cannot override pending approval.');
      }
      if (guard.conflict || preflight.authority_conflict) {
        return failUsage(preflight.authority_conflict || guard.reason || 'E15/E13: Explicit flags cannot override conflicting instructions.');
      }
      if (guard.readOnlyLimit) {
        return failUsage('E15: Explicit writable flags cannot override a read-only prompt or prohibition.');
      }
      if (explicitEndpoint === 'merged' && !preflight.authority.allow_merge) {
        return failUsage('E13: Explicit --endpoint merged cannot exceed prompt merge authority.');
      }
      if (explicitEndpoint === 'deployed' && (!preflight.authority.allow_merge || !preflight.authority.allow_deploy)) {
        return failUsage('E13: Explicit --endpoint deployed cannot exceed prompt deploy authority.');
      }
      if (!preflight.authority.allow_write && !guard.neutral) {
        return failUsage(guard.reason || 'E13/E15: Explicit writable flags cannot override prompt authority ceiling.');
      }
      if (!preflight.authority.allow_write && guard.neutral) {
        effectiveAuthority = { allow_write: true, allow_merge: false, allow_deploy: false };
        clarificationNeeded = false;
      }
      effectiveEndpoint = explicitEndpoint || (preflight.authority.allow_write ? preflight.endpoint : 'implement-and-verify');
      effectiveRoute = explicitRoute || (READ_ONLY_ROUTES.has(preflight.route) ? 'feature' : preflight.route);
    }
    if (saveReadonly && effectiveAuthority.allow_write) {
      return failUsage('E15: --save-readonly requires a read-only prompt or --endpoint explain|plan|review.');
    }
  }

  const polyRepo = resolvedRepo ? inspectPolyglotRepo(resolvedRepo) : null;
  const mergedSignals = [...new Set([...(preflight.repo_context?.signals || []), ...(polyRepo?.signals || [])])];
  const isSearchLikeFeature =
    effectiveRoute === 'feature' &&
    preflight.rigor === 'verified' &&
    /\b(?:search|filter|query|tim\s*kiem|truy\s*van)\b/i.test(cleanPrompt);
  const inferredRigor =
    isSearchLikeFeature && (polyRepo?.signals || []).some((s) => s === 'database' || s === 'access-control')
      ? 'engineered'
      : preflight.rigor;
  const effectiveRigor = explicitRigor || inferredRigor;

  const explicitId = typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id.trim()) ? id.trim() : null;

  const readOnly = !effectiveAuthority.allow_write;
  const shouldSaveReadonly = Boolean(saveReadonly) || (hasExplicitEndpoint && READ_ONLY_ENDPOINTS.has(explicitEndpoint));

  const targetOut = outPath
    ? path.resolve(outPath)
    : path.join(resolvedRepo || process.cwd(), '.stackpowers', 'contract.json');

  const storedBaseSha =
    baseSha !== undefined
      ? (typeof baseSha === 'string' && baseSha.trim() ? baseSha.trim() : null)
      : (outPath ? readStoredBaseSha(targetOut) : undefined) ??
        (preflight.active_contract && resolvedRepo
          ? readStoredBaseSha(path.join(resolvedRepo, '.stackpowers', 'contract.json'))
          : undefined);
  const resolvedBaseSha = storedBaseSha !== undefined ? storedBaseSha : resolveRepoBaseSha(resolvedRepo);

  const allowedPaths = readOnly
    ? []
    : (explicitAllowPaths || inferAllowedPaths(cleanPrompt, resolvedRepo, polyRepo, { route: effectiveRoute }));

  const contract = {
    id: explicitId || `${effectiveRoute}-${slugifyPrompt(cleanPrompt)}`,
    revision: 1,
    intent: cleanPrompt,
    ...(explicitId ? { intent_digest: contractIntentDigest(cleanPrompt) } : {}),
    goal: cleanPrompt,
    non_goals: [
      'No unrequested abstractions, speculative registries, or out-of-scope refactors (E02, E29)',
    ],
    invariants: [
      'Existing public contracts, tests, and access-control guards remain intact (E05, E20)',
    ],
    acceptance: [
      readOnly
        ? `Deliver accurate ${effectiveEndpoint} output grounded in repository evidence with zero product writes (E15)`
        : `Real product path satisfies "${cleanPrompt}" and passes fresh HEAD verification (E06, E07)`,
      ...(preflight.quality_constraints?.includes('performance')
        ? ['Record the representative search workload and measured baseline before claiming that the speed constraint is met (E18).']
        : []),
    ],
    verification: {
      strategy: readOnly ? 'read-only-evidence' : 'cli',
      ...(explicitDriver ? { driver: explicitDriver } : {}),
      independent_required: effectiveRigor === 'engineered' || effectiveRigor === 'product-engineering',
    },
    scope: {
      rule: readOnly ? 'read-only (zero product writes)' : 'authorized paths only',
      allowed_paths: allowedPaths,
      ...(explicitDeniedPaths ? { denied_paths: explicitDeniedPaths } : {}),
      forbidden_writes: readOnly,
    },
    endpoint: effectiveEndpoint,
    authority: {
      ...effectiveAuthority,
      allow_gate_change: false,
      owner: owner || 'worker-1',
    },
    budget: {
      max_retries: 2,
      stop_on_blocked: true,
    },
    base_sha: resolvedBaseSha,
    route: effectiveRoute,
    rigor: effectiveRigor,
    created_at: new Date().toISOString(),
  };

  let saved = false;
  let error = null;
  let hint = null;
  if (preflight.authority_conflict) {
    if (dryRun) hint = preflight.authority_conflict;
    else error = preflight.authority_conflict;
  } else if (preflight.active_contract) {
    const message = 'An active contract already exists. Close or revise it instead of reinitializing.';
    if (dryRun) hint = message;
    else error = message;
  } else if (readOnly && !shouldSaveReadonly) {
    hint = 'Read-only proposal. No active contract: report missing evidence and continue without writing files.';
  } else if (!dryRun) {
    try {
      fs.mkdirSync(path.dirname(targetOut), { recursive: true });
      fs.writeFileSync(targetOut, `${JSON.stringify(contract, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      saved = true;
    } catch (cause) {
      if (cause.code !== 'EEXIST') throw cause;
      error = 'A contract output already exists. Choose a new path; initialization never replaces a file.';
    }
  }

  const durationMs = Number((performance.now() - startedAt).toFixed(2));
  return {
    ok: !error,
    exitCode: error ? 2 : 0,
    saved,
    ...(error ? { error } : {}),
    ...(hint ? { hint } : {}),
    ...(dryRun ? { dry_run: true, would_write: hint ? null : targetOut } : {}),
    ...(saved ? { contract_file: targetOut } : {}),
    duration_ms: durationMs,
    route: effectiveRoute,
    rigor: effectiveRigor,
    clarification_needed: clarificationNeeded,
    ambiguity_reasons: ambiguityReasons,
    repo_context: {
      ...(preflight.repo_context || {}),
      ecosystems: polyRepo?.ecosystems || [],
      manifests: polyRepo?.manifests || [],
      workspace_dirs: polyRepo?.workspace_dirs || [],
      python_packages: polyRepo?.python_packages || [],
      signals: mergedSignals,
    },
    contract,
  };
}

function collectCandidateReceiptPaths(contractPath, repoDir, receiptPath = null) {
  if (receiptPath) {
    const abs = path.isAbsolute(receiptPath)
      ? path.resolve(receiptPath)
      : path.resolve(repoDir || process.cwd(), receiptPath);
    return [abs];
  }
  const seen = new Set();
  const candidates = [];
  const pushFile = (fp) => {
    const norm = path.resolve(fp);
    if (seen.has(norm)) return;
    const st = fs.statSync(norm, { throwIfNoEntry: false });
    if (st?.isFile()) {
      seen.add(norm);
      candidates.push({ path: norm, mtimeMs: st.mtimeMs });
    }
  };
  const roots = [path.dirname(path.resolve(contractPath))];
  if (repoDir) {
    const spDir = path.join(path.resolve(repoDir), '.stackpowers');
    if (!roots.includes(spDir)) roots.push(spDir);
  }
  for (const dir of roots) {
    pushFile(path.join(dir, 'receipt.json'));
    const runsDir = path.join(dir, 'runs');
    let entries = [];
    try {
      entries = fs.readdirSync(runsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(runsDir, entry.name);
      if (entry.isFile() && RECEIPT_FILE_RE.test(entry.name)) {
        pushFile(full);
      } else if (entry.isDirectory()) {
        let subEntries = [];
        try {
          subEntries = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const sub of subEntries) {
          if (sub.isFile() && RECEIPT_FILE_RE.test(sub.name)) {
            pushFile(path.join(full, sub.name));
          }
        }
      }
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.map((c) => c.path);
}

function findQualifyingCloseReceipt(contract, contractPath, repoDir, receiptPath = null) {
  const candidates = collectCandidateReceiptPaths(contractPath, repoDir, receiptPath);
  if (receiptPath && !fs.existsSync(candidates[0])) {
    return { ok: false, reason: `Receipt file not found: ${receiptPath}` };
  }
  const baseDir = repoDir ? path.resolve(repoDir) : path.dirname(path.resolve(contractPath));
  let lastReason = 'No valid receipt bound to this contract was found.';
  for (const candidatePath of candidates) {
    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(candidatePath, 'utf8'));
    } catch (err) {
      lastReason = `Unreadable receipt ${candidatePath}: ${err.message}`;
      continue;
    }
    const validation = validateReceipt(receipt, { baseDir });
    if (!validation.valid) {
      lastReason = `Invalid receipt ${path.basename(candidatePath)}: ${validation.errors.map((e) => e.message).join('; ')}`;
      continue;
    }
    if (
      receipt.contract_id !== contract.id ||
      receipt.contract_revision !== contract.revision ||
      !matchesReceiptIntent(receipt, contract)
    ) {
      lastReason = `Receipt ${path.basename(candidatePath)} is not bound to ${contract.id}@rev${contract.revision}.`;
      continue;
    }
    if (receipt.verdict === 'BLOCKED') {
      return {
        ok: true,
        evidence: {
          path: candidatePath,
          verdict: 'BLOCKED',
          artifact_identity: receipt.artifact?.identity ?? null,
        },
      };
    }
    if (receipt.verdict === 'PASS') {
      const freshness = checkFreshness({
        receipt,
        contract,
        repoDir: repoDir ? path.resolve(repoDir) : null,
        verifierBaseDir: baseDir,
      });
      if (freshness.fresh) {
        return {
          ok: true,
          evidence: {
            path: candidatePath,
            verdict: 'PASS',
            artifact_identity: receipt.artifact?.identity ?? null,
          },
        };
      }
      lastReason = `PASS receipt ${path.basename(candidatePath)} is stale: ${freshness.mismatches.map((m) => m.message).join('; ')}`;
      continue;
    }
    lastReason = `Receipt ${path.basename(candidatePath)} has verdict ${receipt.verdict}; expected fresh PASS or valid BLOCKED.`;
  }
  return { ok: false, reason: lastReason };
}

export function closeContract({
  repoDir = null,
  contractPath = null,
  receiptPath = null,
  reason = null,
  archive = false,
  force = false,
  dryRun = false,
} = {}) {
  const fail = (error, extra = {}) => ({ ok: false, exitCode: 2, saved: false, error, ...extra });
  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && !fs.statSync(resolvedRepo, { throwIfNoEntry: false })?.isDirectory()) {
    return fail(`Repository directory does not exist: ${repoDir}`);
  }
  const baseRepo = resolvedRepo || process.cwd();
  let targetContract = contractPath
    ? (path.isAbsolute(contractPath) ? path.resolve(contractPath) : path.resolve(baseRepo, contractPath))
    : path.join(baseRepo, '.stackpowers', 'contract.json');
  if (contractPath && !path.isAbsolute(contractPath) && !fs.existsSync(targetContract)) {
    const fromCwd = path.resolve(contractPath);
    if (fs.existsSync(fromCwd)) targetContract = fromCwd;
  }
  if (!fs.existsSync(targetContract)) {
    return fail(`Contract not found: ${targetContract}`);
  }
  let existing;
  try {
    existing = loadContract(targetContract);
  } catch (err) {
    return fail(`Unreadable contract: ${err.message}`);
  }
  if (existing.active === false) {
    return fail(`Contract ${existing.id} is already closed.`, { already_closed: true, contract_file: targetContract });
  }

  const cleanReason = reason == null ? null : String(reason).trim();
  if (cleanReason !== null && !cleanReason) {
    return fail('contract close --reason requires a non-empty value');
  }

  const readOnly = isReadOnlyContract(existing);
  let receiptEvidence = null;
  if (!readOnly && !force) {
    const check = findQualifyingCloseReceipt(existing, targetContract, resolvedRepo, receiptPath);
    if (!check.ok) {
      return fail(
        `Cannot close active writable contract ${existing.id}: ${check.reason} Supply a fresh PASS or valid BLOCKED receipt (or pass --force for human override).`,
      );
    }
    receiptEvidence = check.evidence;
  }

  const closedAt = new Date().toISOString();
  const safeTs = closedAt.replace(/[:.]/g, '-');
  const rev = Number.isInteger(existing.revision) ? existing.revision : 1;
  const archivePath = archive
    ? path.join(path.dirname(targetContract), 'contracts', `${existing.id}-rev${rev}-${safeTs}.json`)
    : null;

  const closed = {
    ...existing,
    active: false,
    closed_at: closedAt,
    ...(cleanReason ? { close_reason: cleanReason } : {}),
    ...(force && !readOnly ? { forced_close: true } : {}),
    ...(receiptEvidence ? { close_receipt: receiptEvidence } : {}),
  };

  if (!dryRun) {
    const serialized = `${JSON.stringify(closed, null, 2)}\n`;
    if (archivePath) {
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
      fs.writeFileSync(archivePath, `${JSON.stringify(existing, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    }
    const tmpPath = path.join(path.dirname(targetContract), `.contract.close.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, targetContract);
    } finally {
      if (fs.existsSync(tmpPath)) {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup error */ }
      }
    }
  }

  return {
    ok: true,
    exitCode: 0,
    saved: !dryRun,
    ...(dryRun ? { dry_run: true, would_write: targetContract } : { contract_file: targetContract }),
    ...(archivePath ? (dryRun ? { would_archive: archivePath } : { archive_file: archivePath }) : {}),
    closed_at: closedAt,
    ...(cleanReason ? { close_reason: cleanReason } : {}),
    ...(force && !readOnly ? { forced_close: true } : {}),
    ...(receiptEvidence ? { close_receipt: receiptEvidence } : {}),
    contract: closed,
  };
}
