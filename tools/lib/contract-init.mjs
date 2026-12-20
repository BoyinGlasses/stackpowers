import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { contractIntentDigest } from './contract-identity.mjs';
import { routePreflight } from './trigger-lint.mjs';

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

export function inferAllowedPaths(prompt, repoDir, polyContext = null) {
  const paths = [];
  for (const m of String(prompt || '').matchAll(/\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.*-]+)+)\b/g)) {
    if (!m[1].startsWith('http')) paths.push(m[1]);
  }
  if (paths.length > 0) return [...new Set(paths)];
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
} = {}) {
  const startedAt = performance.now();
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    const cliCmd = resolveSpCliCommand(repoDir);
    return {
      ok: false,
      exitCode: 2,
      error: 'contract init requires a non-empty --prompt <text>',
      hint: `${cliCmd} contract init --prompt "Fix CSV quote escaping bug" --repo . --json`,
    };
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && !fs.statSync(resolvedRepo, { throwIfNoEntry: false })?.isDirectory()) {
    return {
      ok: false,
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
    };
  }

  const preflight = routePreflight({
    prompt: cleanPrompt,
    repoDir: resolvedRepo || process.cwd(),
    host,
    skipHostProbe: !host,
  });

  const polyRepo = resolvedRepo ? inspectPolyglotRepo(resolvedRepo) : null;
  const mergedSignals = [...new Set([...(preflight.repo_context?.signals || []), ...(polyRepo?.signals || [])])];
  const isSearchLikeFeature =
    preflight.route === 'feature' &&
    preflight.rigor === 'verified' &&
    /\b(?:search|filter|query|tim\s*kiem|truy\s*van)\b/i.test(cleanPrompt);
  const effectiveRigor =
    isSearchLikeFeature && (polyRepo?.signals || []).some((s) => s === 'database' || s === 'access-control')
      ? 'engineered'
      : preflight.rigor;

  const explicitId = typeof id === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(id.trim()) ? id.trim() : null;

  const { endpoint, authority } = preflight;
  const readOnly = !authority.allow_write;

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

  const contract = {
    id: explicitId || `${preflight.route}-${slugifyPrompt(cleanPrompt)}`,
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
        ? `Deliver accurate ${endpoint} output grounded in repository evidence with zero product writes (E15)`
        : `Real product path satisfies "${cleanPrompt}" and passes fresh HEAD verification (E06, E07)`,
      ...(preflight.quality_constraints?.includes('performance')
        ? ['Record the representative search workload and measured baseline before claiming that the speed constraint is met (E18).']
        : []),
    ],
    verification: {
      strategy: readOnly ? 'read-only-evidence' : 'cli',
      independent_required: effectiveRigor === 'engineered' || effectiveRigor === 'product-engineering',
    },
    scope: {
      rule: readOnly ? 'read-only (zero product writes)' : 'authorized paths only',
      allowed_paths: readOnly ? [] : inferAllowedPaths(cleanPrompt, resolvedRepo, polyRepo),
      forbidden_writes: readOnly,
    },
    endpoint,
    authority: {
      ...authority,
      allow_gate_change: false,
      owner: owner || 'worker-1',
    },
    budget: {
      max_retries: 2,
      stop_on_blocked: true,
    },
    base_sha: resolvedBaseSha,
    route: preflight.route,
    rigor: effectiveRigor,
    created_at: new Date().toISOString(),
  };

  let saved = false;
  let error = null;
  let hint = null;
  if (preflight.authority_conflict) {
    if (dryRun) hint = preflight.authority_conflict;
    else error = preflight.authority_conflict;
  } else if (readOnly) {
    hint = preflight.active_contract
      ? 'Read-only proposal. Existing task state was not changed.'
      : 'Read-only proposal. No active contract: report missing evidence and continue without writing files.';
  } else if (preflight.active_contract) {
    const message = 'An active contract already exists. Review and explicitly revise it instead of reinitializing.';
    if (dryRun) hint = message;
    else error = message;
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
    route: preflight.route,
    rigor: effectiveRigor,
    clarification_needed: preflight.clarification_needed,
    ambiguity_reasons: preflight.ambiguity_reasons,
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
