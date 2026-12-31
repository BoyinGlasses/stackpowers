import fs from 'node:fs';
import path from 'node:path';
import { detectHostCapabilities } from '../trigger/probe.mjs';
import { findContractRepoRoot, isValidClosedContract } from '../contract-root.mjs';
import { findGitMarker } from '../evidence/git-digest.mjs';
import { isReadOnlyContract, resolveAuthority } from '../authority.mjs';
import { validateVerifierOutPath } from '../verifier/out-path.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';
import { DEFAULT_CLI_PATH, PLUGIN_ROOT, isPlainObject } from './tools.mjs';

export function detectRepoStacks(repoDir) {
  const stacks = new Set();
  let isMonorepo = false;
  if (!repoDir || !fs.existsSync(repoDir)) return { detectedStacks: [], isMonorepo: false };
  const has = (name) => fs.existsSync(path.join(repoDir, name));

  if (has('package.json')) {
    stacks.add('javascript');
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      if ('typescript' in deps || has('tsconfig.json')) stacks.add('typescript');
      if (pkg.workspaces) isMonorepo = true;
    } catch {
      if (has('tsconfig.json')) stacks.add('typescript');
    }
  } else if (has('tsconfig.json')) {
    stacks.add('typescript');
  }
  if (['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile'].some(has)) stacks.add('python');
  if (has('go.mod') || has('go.work')) {
    stacks.add('go');
    if (has('go.work')) isMonorepo = true;
  }
  if (has('Cargo.toml')) {
    stacks.add('rust');
    try {
      if (/^\s*\[workspace\]/m.test(fs.readFileSync(path.join(repoDir, 'Cargo.toml'), 'utf8'))) isMonorepo = true;
    } catch { /* ignore */ }
  }
  if (['pnpm-workspace.yaml', 'lerna.json', 'nx.json', 'turbo.json'].some(has)) isMonorepo = true;
  return { detectedStacks: [...stacks].sort(), isMonorepo };
}

function inspectHookFile(rootDir, relPath, parseJson = false) {
  const abs = path.join(rootDir, relPath);
  const exists = fs.existsSync(abs) && fs.statSync(abs).isFile();
  if (!parseJson) return { path: relPath, exists, ok: exists };
  if (!exists) return { path: relPath, exists: false, valid_json: false, ok: false };
  try {
    JSON.parse(fs.readFileSync(abs, 'utf8'));
    return { path: relPath, exists: true, valid_json: true, ok: true };
  } catch (err) {
    return { path: relPath, exists: true, valid_json: false, ok: false, error: err.message };
  }
}

export function contractRootFor(repoDir) {
  try {
    return findContractRepoRoot(repoDir) || repoDir;
  } catch {
    return repoDir;
  }
}

export const defaultContractPath = (repoDir) => path.join(contractRootFor(repoDir), '.stackpowers', 'contract.json');

export function loadJsonStrict(filePath, label) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return { ok: false, error: `${label} not found: ${filePath}` };
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, error: `Refusing non-regular or symlinked ${label}: ${filePath}` };
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch {
    return { ok: false, error: `Invalid JSON in ${label}: ${filePath}` };
  }
}

// E15: an active read-only contract forbids every write-producing tool. Fail closed
export function denyReadOnlyContract(contract, tool, contractPath = null) {
  const deny = (error, extra = {}) => ({ payload: { ok: false, verdict: 'BLOCKED', code: 'E15', tool, error, ...extra }, isError: true });
  if (!isPlainObject(contract)) {
    return deny(`E15: active contract is unreadable; ${tool} denied.`, contractPath ? { contract_path: contractPath } : {});
  }
  if (contract.active === false) {
    if (isValidClosedContract(contract) && resolveAuthority({ contract }).ok) return null;
    return deny(`E15: closed contract "${contract.id || 'current'}" is corrupted or tampered; ${tool} denied.`, {
      ...(contractPath ? { contract_path: contractPath } : {}),
      contract_id: contract.id ?? null,
      allowed_endpoint: null,
    });
  }
  if (!contract.endpoint && !contract.authority) {
    return deny(`E15: active contract "${contract.id || 'current'}" lacks endpoint/authority; ${tool} denied.`, {
      ...(contractPath ? { contract_path: contractPath } : {}),
      contract_id: contract.id ?? null,
      allowed_endpoint: null,
    });
  }
  if (!isReadOnlyContract(contract)) return null;
  return deny(`E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint ?? 'none'}); ${tool} forbidden.`, {
    ...(contractPath ? { contract_path: contractPath } : {}),
    contract_id: contract.id ?? null,
    allowed_endpoint: resolveAuthority({ contract }).allowed_endpoint ?? null,
  });
}

export function readOnlyDenial(repoDir, tool) {
  const deny = (error, extra = {}) => ({ payload: { ok: false, verdict: 'BLOCKED', code: 'E15', tool, error, ...extra }, isError: true });
  let root;
  try {
    root = findContractRepoRoot(repoDir);
  } catch (err) {
    return deny(`E15: cannot resolve the active contract (${err.message}); ${tool} denied.`);
  }
  if (!root) return null;
  const file = path.join(root, '.stackpowers', 'contract.json');
  const loaded = loadJsonStrict(file, 'Contract file');
  if (!loaded.ok || !isPlainObject(loaded.data)) return deny(`E15: active contract is unreadable; ${tool} denied.`, { contract_path: file });
  return denyReadOnlyContract(loaded.data, tool, file);
}

function inspectActiveContract(repoDir) {
  const file = defaultContractPath(repoDir);
  if (!fs.existsSync(file)) return { exists: false, active: false, id: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const closedValid = parsed?.active === false && isValidClosedContract(parsed) && resolveAuthority({ contract: parsed }).ok;
    return { exists: true, active: !closedValid, id: typeof parsed?.id === 'string' ? parsed.id : null };
  } catch {
    return { exists: true, active: false, id: null, invalid_json: true };
  }
}

function resolveGitExcludePath(absRepo) {
  const dotGit = path.join(absRepo, '.git');
  const st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return null;
  let gitDir = null;
  if (st.isDirectory()) {
    gitDir = dotGit;
  } else if (st.isFile()) {
    try {
      const raw = fs.readFileSync(dotGit, 'utf8');
      const m = raw.match(/^gitdir:\s*(.+)$/im);
      if (m && m[1].trim()) {
        const candidate = path.resolve(absRepo, m[1].trim());
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          gitDir = candidate;
        }
      }
    } catch {
      return null;
    }
  }
  if (!gitDir) return null;
  let commonDir = gitDir;
  const commonFile = path.join(gitDir, 'commondir');
  const commonStat = fs.lstatSync(commonFile, { throwIfNoEntry: false });
  if (commonStat?.isFile() && !commonStat.isSymbolicLink()) {
    try {
      const relCommon = fs.readFileSync(commonFile, 'utf8').trim();
      if (relCommon) {
        const candidate = path.resolve(gitDir, relCommon);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          commonDir = candidate;
        }
      }
    } catch {
    }
  }
  return path.join(commonDir, 'info', 'exclude');
}

function hasRunsIgnoreLine(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .some((line) => /^\/?\.stackpowers(?:\/runs)?\/?$/.test(line.trim()));
}

export function runInitRepo({ repoDir = process.cwd(), dryRun = false, cliPath = DEFAULT_CLI_PATH } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, error: `Repository directory does not exist: ${repoDir}`, repo: absRepo };
  }
  const spDir = path.join(absRepo, '.stackpowers');
  const runsDir = path.join(spDir, 'runs');
  const spDirExisted = fs.existsSync(spDir);
  const gitignorePath = path.join(absRepo, '.gitignore');
  const gitignoreExisted = fs.existsSync(gitignorePath);
  const gitignoreRaw = gitignoreExisted ? fs.readFileSync(gitignorePath, 'utf8') : '';
  const excludePath = resolveGitExcludePath(absRepo);
  const excludeExisted = Boolean(excludePath && fs.existsSync(excludePath));
  const excludeRaw = excludeExisted ? fs.readFileSync(excludePath, 'utf8') : '';
  const hasIgnore = hasRunsIgnoreLine(gitignoreRaw) || hasRunsIgnoreLine(excludeRaw);

  const targetIgnorePath = excludePath || gitignorePath;
  const targetIgnoreExisted = excludePath ? excludeExisted : gitignoreExisted;
  const targetIgnoreRaw = excludePath ? excludeRaw : gitignoreRaw;

  let gitignoreStatus = 'already-present';
  let gitignoreUpdated = false;
  if (!hasIgnore) {
    if (dryRun) {
      gitignoreStatus = targetIgnoreExisted ? 'would-append' : 'would-create';
    } else {
      const guard = guardCliWritePath(targetIgnorePath, { repoDir: absRepo, toolName: 'sp init' });
      if (!guard.ok) {
        return {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: guard.code,
          error: guard.error,
        };
      }
      fs.mkdirSync(path.dirname(targetIgnorePath), { recursive: true });
      const prefix = targetIgnoreRaw.length > 0 && !targetIgnoreRaw.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(targetIgnorePath, `${targetIgnoreRaw}${prefix}.stackpowers/runs/\n`, 'utf8');
      gitignoreStatus = targetIgnoreExisted ? 'appended' : 'created';
      gitignoreUpdated = true;
    }
  }
  if (!dryRun) fs.mkdirSync(runsDir, { recursive: true });

  const { detectedStacks, isMonorepo } = detectRepoStacks(absRepo);
  const resolvedCli = path.resolve(cliPath);
  return {
    ok: true,
    ready: true,
    dry_run: Boolean(dryRun),
    repo: absRepo,
    stackpowers_dir: spDir,
    runs_dir: runsDir,
    stackpowers_created: !spDirExisted && !dryRun,
    gitignore_path: targetIgnorePath,
    gitignore_status: gitignoreStatus,
    gitignore_updated: gitignoreUpdated,
    detected_stacks: detectedStacks,
    is_monorepo: isMonorepo,
    cli_path: resolvedCli,
    env_hint: `STACKPOWERS_CLI=${resolvedCli}`,
    usage_hint: `node "${resolvedCli}" doctor --repo "${absRepo}" --json`,
  };
}

export function runDoctor({ repoDir = process.cwd(), pluginRoot = PLUGIN_ROOT, cliPath = DEFAULT_CLI_PATH } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, error: `Repository directory does not exist: ${repoDir}`, repo: absRepo };
  }
  const resolvedCli = path.resolve(cliPath);
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]);
  const nodeCheck = { version: process.version, major: nodeMajor, min_major: 20, ok: Number.isFinite(nodeMajor) && nodeMajor >= 20, path: process.execPath };
  const cliCheck = { path: resolvedCli, plugin_root: pluginRoot, exists: fs.existsSync(resolvedCli), ok: fs.existsSync(resolvedCli) };
  const caps = detectHostCapabilities();
  const { detectedStacks, isMonorepo } = detectRepoStacks(absRepo);
  const contractInfo = inspectActiveContract(absRepo);
  const gitMarker = findGitMarker(absRepo);
  const hasGit = Boolean(gitMarker);
  const hasSpDir = fs.existsSync(path.join(absRepo, '.stackpowers'));
  const hasManifest = (rel) => fs.existsSync(path.join(pluginRoot, rel));
  const hookFiles = {
    session_start: { ...inspectHookFile(pluginRoot, 'hooks/session-start.mjs'), required: hasManifest('.claude-plugin/plugin.json') || hasManifest('plugin.json') || hasManifest('.codex-plugin/plugin.json') },
    gate_hook: { ...inspectHookFile(pluginRoot, 'hooks/gate-hook.mjs'), required: hasManifest('.claude-plugin/plugin.json') || hasManifest('plugin.json') || hasManifest('.codex-plugin/plugin.json') || hasManifest('index.js') },
    claude: { ...inspectHookFile(pluginRoot, 'hooks/hooks.json', true), required: hasManifest('.claude-plugin/plugin.json') },
    codex: { ...inspectHookFile(pluginRoot, 'hooks/codex-hooks.json', true), required: hasManifest('.codex-plugin/plugin.json') },
    agy: { ...inspectHookFile(pluginRoot, 'hooks.json', true), required: hasManifest('plugin.json') },
    opencode: { ...inspectHookFile(pluginRoot, '.opencode/plugins/stackpowers.js'), required: hasManifest('index.js') },
  };
  const hooksOk = Object.values(hookFiles).every((h) => !h.required || h.ok);
  const issues = [];
  const warnings = [];
  if (!nodeCheck.ok) issues.push(`Node.js >= 20 required (found ${nodeCheck.version})`);
  if (!cliCheck.ok) issues.push(`Stackpowers CLI missing at ${resolvedCli}`);
  for (const [name, info] of Object.entries(hookFiles)) {
    if (info.required && !info.ok) issues.push(`Hook "${name}" (${info.path}) missing or invalid`);
  }
  const gitUnavailable = hasGit && !caps.git.available;
  const gitUnavailableError = gitUnavailable
    ? `E10_GIT_UNAVAILABLE: Git repository detected at ${gitMarker.root} (.git ${gitMarker.kind}), but git binary is not available on PATH`
    : null;
  if (gitUnavailable) {
    issues.push(gitUnavailableError);
  } else if (!caps.git.available) {
    warnings.push('git binary not available on PATH');
  }
  if (!hasGit) warnings.push(`Target repo ${absRepo} is not a git repository`);
  if (!hasSpDir) warnings.push(`Target repo ${absRepo} has no .stackpowers/ directory (run "init")`);

  return {
    ok: issues.length === 0,
    ...(gitUnavailable
      ? {
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E10_GIT_UNAVAILABLE',
          error: gitUnavailableError,
        }
      : {}),
    node: nodeCheck,
    git: {
      ...caps.git,
      repo_is_git: hasGit,
      ...(gitMarker ? { repo_root: gitMarker.root, dot_git_kind: gitMarker.kind } : {}),
      ...(gitUnavailable ? { unavailable_for_repo: true } : {}),
    },
    cli: cliCheck,
    repo: { path: absRepo, exists: true, has_git: hasGit, has_stackpowers_dir: hasSpDir, has_active_contract: contractInfo.active, contract: contractInfo, detected_stacks: detectedStacks, is_monorepo: isMonorepo },
    hosts: { claude: caps.claude, agy: caps.agy, codex: caps.codex, gh: caps.gh, opencode: caps.opencode, cursor: caps.cursor, dispatch_capabilities: caps.dispatch_capabilities },
    hooks: {
      all_present_and_valid: hooksOk,
      files: hookFiles,
      env: { STACKPOWERS_CLI: process.env.STACKPOWERS_CLI || null, PLUGIN_ROOT: process.env.PLUGIN_ROOT || null, AGY_PLUGIN_ROOT: process.env.AGY_PLUGIN_ROOT || null, CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT || null },
    },
    issues,
    warnings,
  };
}

export function resolveRepoDir(args, ctx = {}) {
  const hasExplicit = typeof args?.repo_dir === 'string' && args.repo_dir.trim().length > 0;
  const raw = hasExplicit ? args.repo_dir.trim() : (ctx?.defaultRepoDir ?? process.cwd());
  const abs = path.resolve(raw);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { ok: false, error: `Repository directory does not exist: ${raw}`, repo: abs };
  }
  const pluginRoot = ctx?.pluginRoot ? path.resolve(ctx.pluginRoot) : PLUGIN_ROOT;
  const norm = (p) => (process.platform === 'win32' ? canonicalizePath(p).toLowerCase() : canonicalizePath(p));
  if (!hasExplicit && norm(abs) === norm(pluginRoot) && !findGitMarker(abs)) {
    return {
      ok: false,
      error: `Explicit repo_dir is required: MCP server cwd defaulted to installed plugin root (${abs}), which is not a git repository. Pass repo_dir: "<path-to-target-repo>".`,
      repo: abs,
    };
  }
  return { ok: true, repoDir: abs };
}

export const resolveInRepo = (repoDir, p, fallbackRel) =>
  (!p ? path.join(repoDir, fallbackRel) : path.isAbsolute(p) ? path.resolve(p) : path.resolve(repoDir, p));

function canonicalizePath(targetPath) {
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
      } catch { /* walk up to nearest existing ancestor */ }
    }
  }
}

export function isPathInsideDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? canonicalizePath(p).toLowerCase() : canonicalizePath(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function confineMcpOutputPath(rawPath, repoDir, toolName, label, { dryRun = false } = {}) {
  const resolved = resolveInRepo(repoDir, rawPath);
  if (!isPathInsideDir(resolved, repoDir)) {
    return {
      error: {
        payload: {
          ok: false,
          verdict: 'BLOCKED',
          code: 'E15',
          tool: toolName,
          error: `E15: ${label} must remain inside repository directory (${repoDir}): ${rawPath}`,
        },
        isError: true,
      },
    };
  }
  if (!dryRun) {
    const outDenied = readOnlyDenial(path.dirname(resolved), toolName);
    if (outDenied) return { error: outDenied };
  }
  const outCheck = validateVerifierOutPath(resolved, { repoDir });
  if (!outCheck.ok) {
    return {
      error: {
        payload: {
          ok: false,
          verdict: 'BLOCKED',
          code: 'E33',
          tool: toolName,
          error: outCheck.error.replace(/^E33_OUT_PATH_FORBIDDEN:\s*/, 'E33: '),
        },
        isError: true,
      },
    };
  }
  const spDir = path.join(repoDir, '.stackpowers');
  if (!isPathInsideDir(resolved, spDir)) {
    return {
      error: {
        payload: {
          ok: false,
          verdict: 'BLOCKED',
          code: 'E33',
          tool: toolName,
          error: `E33: ${label} must resolve inside ${spDir}: ${rawPath}`,
        },
        isError: true,
      },
    };
  }
  return { path: resolved };
}
