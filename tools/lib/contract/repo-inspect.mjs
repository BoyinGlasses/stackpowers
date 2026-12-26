import fs from 'node:fs';
import path from 'node:path';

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

export function normalizePathList(value) {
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

function extractPromptPaths(prompt, { repoDir = null, dirSet = null } = {}) {
  const sanitized = String(prompt || '').replace(/https?:\/\/[^\s"'<>)]+/gi, ' ');
  const paths = [];
  const add = (p) => {
    if (p && !paths.includes(p)) paths.push(p);
  };
  for (const m of sanitized.matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+)\b/g)) {
    const candidate = m[1];
    if (candidate.startsWith('http')) continue;
    const prevIdx = m.index - 1;
    const hasLeadingSlash =
      prevIdx >= 0 &&
      sanitized[prevIdx] === '/' &&
      (prevIdx === 0 || !/[A-Za-z0-9_.-]/.test(sanitized[prevIdx - 1]));
    if (hasLeadingSlash) {
      const topDir = candidate.split('/')[0];
      const beforeSlash = sanitized.slice(0, prevIdx);
      const afterHttpMethod = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s*$/i.test(beforeSlash);
      const looksLikeApiRoute = /^(?:api|v\d+)(?:\/|$)/i.test(candidate);
      const hasMatchingDir = Boolean(dirSet && dirSet.has(topDir));
      const existsInRepo = Boolean(repoDir && fs.existsSync(path.join(repoDir, candidate)));
      if (!hasMatchingDir || (afterHttpMethod && !existsInRepo) || (looksLikeApiRoute && !existsInRepo)) {
        continue;
      }
    }
    add(candidate);
  }
  for (const m of sanitized.matchAll(ROOT_FILE_RE)) {
    const token = m[0];
    if (RUNTIME_PROSE_NAMES.has(token.toLowerCase()) && /^[A-Z]/.test(token)) continue;
    add(token);
  }
  return paths;
}

export function inferAllowedPaths(prompt, repoDir, polyContext = null, { route = null } = {}) {
  const poly = polyContext || (repoDir ? inspectPolyglotRepo(repoDir) : null);
  const paths = extractPromptPaths(prompt, { repoDir, dirSet: poly?.dirs || null });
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
