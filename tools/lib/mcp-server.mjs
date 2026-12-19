import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectHostCapabilities } from './trigger-lint.mjs';
import { generateKetchupBrief } from './ketchup.mjs';
import { runSurfaces, runVerifierAsync } from './verifier-runner.mjs';
import { reviewScope } from './scope-diff.mjs';
import { evaluateGate, evaluateGateReceipts, loadReceiptSet } from './gate.mjs';
import { reconcileCheckpoint, saveCheckpoint } from './checkpoint.mjs';
import { findContractRepoRoot, findLatestReceiptPath } from './contract-root.mjs';
import { isReadOnlyContract, resolveAuthority } from './authority.mjs';
import { appendTraceEvent } from './trace-ledger.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_CLI_PATH = path.resolve(PLUGIN_ROOT, 'bin', 'sp.mjs');
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
// One JSON-RPC message may not exceed 4 MiB; pending input stays bounded so a
// peer that never terminates a frame cannot grow the buffer until OOM.
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_SKIP_BYTES = MAX_FRAME_BYTES * 4;
const BODY_PEEK_LIMIT = 4096;
const FRAME_TOO_LARGE = { code: -32600, message: `Invalid Request: frame exceeds ${MAX_FRAME_BYTES}-byte limit` };
const SERVER_VERSION = (() => {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8')).version;
    return typeof v === 'string' && v.trim() ? v.trim() : '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const strProp = (description) => ({ type: 'string', description });
const toolDef = (name, description, properties, annotations = {}) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, additionalProperties: false },
  annotations: {
    readOnlyHint: Boolean(annotations.readOnlyHint),
    destructiveHint: Boolean(annotations.destructiveHint),
    idempotentHint: Boolean(annotations.idempotentHint),
  },
});

export const MCP_TOOLS = Object.freeze([
  toolDef('sp_init', 'Initialize .stackpowers/ in a repository, idempotently update .gitignore for .stackpowers/runs/, and detect stacks.', {
    repo_dir: strProp('Target repository directory (defaults to server repo or cwd).'),
    dry_run: { type: 'boolean', description: 'Preview changes without mutating disk (default: false).' },
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_doctor', 'Run unified Stackpowers runtime, git, CLI, host capability, and plugin hook health diagnostics.', {
    repo_dir: strProp('Target repository directory (defaults to server repo or cwd).'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_contract_status', 'Read active .stackpowers/contract.json and run honest ketchup validated status against HEAD and receipts.', {
    repo_dir: strProp('Target repository directory (defaults to server repo or cwd).'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_verify_run', 'Run a real-product verification driver or declared surface(s) and produce 14-field receipt(s) with bounded log offloading.', {
    repo_dir: strProp('Target repository directory.'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json if present).'),
    out_path: strProp('Output path for the 14-field evidence receipt JSON (single-driver mode).'),
    driver_path: strProp('Verification driver script path.'),
    surface: strProp('Declared verification surface id or "all" for claim-indexed multi-surface runs.'),
    feature_id: strProp('Feature ID from .stackpowers/feature-map.json to verify.'),
    actor: strProp('Actor recorded on the evidence receipt (default: verifier-runner).'),
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false }),
  toolDef('sp_scope_review', 'Audit repository diff against contract scope for Missing/Extra/Misunderstood findings and blast radius.', {
    repo_dir: strProp('Target repository directory.'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json).'),
    diff_base: strProp('Optional base git ref to diff against.'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_gate_evaluate', 'Evaluate acceptance gate against task contract, 14-field receipt or multi-surface receipt set, freshness, and diff weakening rules.', {
    repo_dir: strProp('Target repository directory.'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json).'),
    receipt_path: strProp('Evidence receipt JSON path (defaults to the latest receipt in .stackpowers/ or .stackpowers/runs/).'),
    receipts: strProp('Multi-surface receipt directory or comma-separated receipt paths.'),
    diff_base: strProp('Optional base git ref for diff scope and weakening checks.'),
    history_path: strProp('Optional JSON array of prior attempts for the E03 premise-loop check.'),
    approved_by: strProp('Optional human approver for an authorized gate change (E05).'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_checkpoint_save', 'Save a validated 10-field handoff checkpoint bound to the active task and git state.', {
    repo_dir: strProp('Target repository directory.'),
    file_path: strProp('Checkpoint JSON path (defaults to .stackpowers/checkpoint.json inside repo_dir).'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json if present).'),
    owner: strProp('Owner label recorded on the checkpoint.'),
    stage: strProp('Checkpoint stage name.'),
    next_step: strProp('Immediate next action for resuming sessions.'),
    dry_run: { type: 'boolean', description: 'Preview checkpoint without writing to disk (default: false).' },
  }, { readOnlyHint: false, destructiveHint: false, idempotentHint: false }),
  toolDef('sp_checkpoint_reconcile', 'Reconcile a saved checkpoint against live git HEAD, dirty files, contract binding, and referenced artifacts.', {
    repo_dir: strProp('Target repository directory.'),
    file_path: strProp('Checkpoint JSON path (defaults to .stackpowers/checkpoint.json).'),
    contract_path: strProp('Contract JSON path (defaults to .stackpowers/contract.json if present).'),
    strict: { type: 'boolean', description: 'Treat warnings and missing referenced files as failures (default: false).' },
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
  toolDef('sp_ketchup', 'Generate a concise (<100-word) validated status brief with One-Way Doors against live git HEAD and receipts.', {
    repo_dir: strProp('Target repository directory.'),
  }, { readOnlyHint: true, destructiveHint: false, idempotentHint: true }),
]);

const TOOL_MAP = new Map(MCP_TOOLS.map((t) => [t.name, t]));
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } });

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

// Linked worktrees inherit the main checkout's contract (same rule as hooks).
function contractRootFor(repoDir) {
  try {
    return findContractRepoRoot(repoDir) || repoDir;
  } catch {
    return repoDir;
  }
}

const defaultContractPath = (repoDir) => path.join(contractRootFor(repoDir), '.stackpowers', 'contract.json');

// E15: an active read-only contract forbids every write-producing tool. Fail closed
// when the active contract cannot be located, parsed, or declares no endpoint/authority.
function denyReadOnlyContract(contract, tool, contractPath = null) {
  const deny = (error, extra = {}) => ({ payload: { ok: false, verdict: 'BLOCKED', code: 'E15', tool, error, ...extra }, isError: true });
  if (!isPlainObject(contract)) {
    return deny(`E15: active contract is unreadable; ${tool} denied.`, contractPath ? { contract_path: contractPath } : {});
  }
  if (contract.active === false) return null;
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

function readOnlyDenial(repoDir, tool) {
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
    return { exists: true, active: parsed?.active !== false, id: typeof parsed?.id === 'string' ? parsed.id : null };
  } catch {
    return { exists: true, active: false, id: null, invalid_json: true };
  }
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
  const hasIgnore = gitignoreRaw.split(/\r?\n/).some((line) => /^\/?\.stackpowers(?:\/runs)?\/?$/.test(line.trim()));

  let gitignoreStatus = 'already-present';
  let gitignoreUpdated = false;
  if (!hasIgnore) {
    if (dryRun) {
      gitignoreStatus = gitignoreExisted ? 'would-append' : 'would-create';
    } else {
      const prefix = gitignoreRaw.length > 0 && !gitignoreRaw.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(gitignorePath, `${gitignoreRaw}${prefix}.stackpowers/runs/\n`, 'utf8');
      gitignoreStatus = gitignoreExisted ? 'appended' : 'created';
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
    gitignore_path: gitignorePath,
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
  const hasGit = fs.existsSync(path.join(absRepo, '.git'));
  const hasSpDir = fs.existsSync(path.join(absRepo, '.stackpowers'));
  const hasManifest = (rel) => fs.existsSync(path.join(pluginRoot, rel));
  const hookFiles = {
    session_start: { ...inspectHookFile(pluginRoot, 'hooks/session-start.mjs'), required: hasManifest('.claude-plugin/plugin.json') || hasManifest('plugin.json') },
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
  if (!caps.git.available) warnings.push('git binary not available on PATH');
  if (!hasGit) warnings.push(`Target repo ${absRepo} is not a git repository`);
  if (!hasSpDir) warnings.push(`Target repo ${absRepo} has no .stackpowers/ directory (run "init")`);

  return {
    ok: issues.length === 0,
    node: nodeCheck,
    git: { ...caps.git, repo_is_git: hasGit },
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

function resolveRepoDir(args, ctx) {
  const raw = args.repo_dir ?? ctx.defaultRepoDir ?? process.cwd();
  const abs = path.resolve(raw);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return { ok: false, error: `Repository directory does not exist: ${raw}`, repo: abs };
  }
  return { ok: true, repoDir: abs };
}

const resolveInRepo = (repoDir, p, fallbackRel) => (!p ? path.join(repoDir, fallbackRel) : path.isAbsolute(p) ? path.resolve(p) : path.resolve(repoDir, p));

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

function isPathInsideDir(targetPath, baseDir) {
  const norm = (p) => (process.platform === 'win32' ? canonicalizePath(p).toLowerCase() : canonicalizePath(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

const COMMAND_RUNTIMES = { node: 'node', python: 'python', python3: 'python', sh: 'sh', pwsh: 'pwsh' };
// Strict allowlist of value-less pre-script flags per runtime.
// Node flags match NODE_BOOLEAN_FLAGS in tools/lib/verifier-runner.mjs.
const ALLOWED_DRIVER_PRE_FLAGS = {
  node: new Set([
    '--test',
    '--test-only',
    '--experimental-test-coverage',
    '--enable-source-maps',
    '--experimental-vm-modules',
    '--no-warnings',
    '--trace-warnings',
  ]),
  python: new Set(['-B', '-E', '-I', '-O', '-OO', '-s', '-S', '-u', '-v']),
  go: new Set(['-race', '-v', '-x']),
  sh: new Set(),
  pwsh: new Set(),
};
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

// contract.verification.driver may be a path or an argv command such as
// "node --test test/unit.test.mjs". Map it onto runVerifier inputs; never run shell text.
function contractDriverOptions(raw) {
  if (!raw) return {};
  if (URI_SCHEME_RE.test(raw)) return { error: `verification.driver must reference a local file, not a URI: ${raw}` };
  if (!/\s/.test(raw) || path.isAbsolute(raw)) return { driverPath: raw };
  const tokens = raw.split(/\s+/);
  if (/[\0;&|<>`$"'()]/.test(raw)) return { error: `Unsupported verification.driver command: ${raw}` };
  const goRun = tokens[0] === 'go' && tokens[1] === 'run';
  const runtime = goRun ? 'go' : COMMAND_RUNTIMES[tokens[0]];
  if (!runtime) return { error: `Unsupported verification.driver runtime "${tokens[0]}" (expected node|python|go run|sh|pwsh)` };
  const rest = tokens.slice(goRun ? 2 : 1);
  const firstArg = rest.findIndex((tok) => !tok.startsWith('-'));
  if (firstArg === -1) return { error: `verification.driver names no script: ${raw}` };
  const allowedPre = ALLOWED_DRIVER_PRE_FLAGS[runtime];
  const preFlags = rest.slice(0, firstArg);
  const badPre = preFlags.find((flag) => !allowedPre.has(flag));
  if (badPre) return { error: `Unsupported verification.driver flag "${badPre}": ${raw}` };
  const scriptTok = rest[firstArg];
  if (URI_SCHEME_RE.test(scriptTok)) {
    return { error: `verification.driver must reference a local script, not a URI: ${raw}` };
  }
  const trailingArgs = rest.slice(firstArg + 1);
  if (runtime === 'node' && preFlags.length > 0) {
    const badTrailing = trailingArgs.find((arg) => URI_SCHEME_RE.test(arg) || (arg.startsWith('-') && !allowedPre.has(arg)));
    if (badTrailing) return { error: `Unsupported verification.driver option "${badTrailing}": ${raw}` };
  }
  if (firstArg === 0) return { driverPath: scriptTok, runtime, driverArgs: trailingArgs };
  // Runtime flags (e.g. node --test) need the exact argv, so the receipt command equals the declared driver.
  return { verifySpec: { command: tokens[0], args: tokens.slice(1) } };
}

function loadJsonStrict(filePath, label) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return { ok: false, error: `${label} not found: ${filePath}` };
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, error: `Refusing non-regular or symlinked ${label}: ${filePath}` };
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch {
    // Do not echo raw JSON.parse error snippets, which may contain file secrets.
    return { ok: false, error: `Invalid JSON in ${label}: ${filePath}` };
  }
}

function validateToolArgs(tool, args) {
  const props = tool.inputSchema.properties || {};
  for (const [key, val] of Object.entries(args)) {
    if (!(key in props)) return `Unknown argument "${key}" for tool "${tool.name}"`;
    if (val === undefined) continue;
    if (props[key].type === 'string' && (typeof val !== 'string' || !val.trim())) return `Argument "${key}" must be a non-empty string`;
    if (props[key].type === 'boolean' && typeof val !== 'boolean') return `Argument "${key}" must be a boolean`;
  }
  return null;
}

// Same attempt-log rules as `sp gate evaluate --history`.
function historyError(history) {
  if (!Array.isArray(history)) return 'history_path requires a JSON array of attempts';
  for (const [index, entry] of history.entries()) {
    if (typeof entry?.premise !== 'string' || !entry.premise.trim() ||
        (entry.gate !== undefined && (typeof entry.gate !== 'string' || !entry.gate.trim()))) {
      return `history[${index}] requires a non-empty premise and optional gate name`;
    }
    const probe = entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true;
    if (entry.premise_holds !== undefined) {
      if (!probe || typeof entry.premise_holds !== 'boolean') return `history[${index}] requires premise_holds to be a boolean on a premise test`;
      if (entry.verdict === undefined) continue;
      if (entry.verdict !== (entry.premise_holds ? 'PASS' : 'FAIL')) return `history[${index}] verdict conflicts with premise_holds`;
    }
    if (!['PASS', 'FAIL', 'BLOCKED', 'INCONCLUSIVE'].includes(entry.verdict)) return `history[${index}] requires PASS, FAIL, BLOCKED or INCONCLUSIVE`;
  }
  return null;
}

const TOOL_HANDLERS = {
  async sp_init(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    if (!args.dry_run) {
      const denied = readOnlyDenial(repo.repoDir, 'sp_init');
      if (denied) return denied;
    }
    const payload = runInitRepo({ repoDir: repo.repoDir, dryRun: Boolean(args.dry_run) });
    return { payload, isError: !payload.ok };
  },
  async sp_doctor(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const payload = runDoctor({ repoDir: repo.repoDir });
    return { payload, isError: !payload.ok };
  },
  async sp_contract_status(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const contractPath = defaultContractPath(repo.repoDir);
    let contract = null;
    let contractError = null;
    if (fs.existsSync(contractPath)) {
      const loaded = loadJsonStrict(contractPath, 'Contract file');
      if (loaded.ok && isPlainObject(loaded.data)) contract = loaded.data;
      else contractError = loaded.ok ? 'Contract JSON must be an object' : loaded.error;
    }
    const ketchup = generateKetchupBrief({ repoDir: repo.repoDir });
    return {
      payload: {
        ok: !contractError && Boolean(ketchup.ok),
        repo: repo.repoDir,
        contract_path: contractPath,
        has_contract: Boolean(contract),
        active: Boolean(contract) && contract.active !== false,
        ...(contractError ? { contract_error: contractError } : {}),
        contract: contract ? { id: contract.id ?? null, revision: contract.revision ?? null, intent: contract.intent ?? null, goal: contract.goal ?? null, endpoint: contract.endpoint ?? null, authority: contract.authority ?? null, scope: contract.scope ?? null, non_goals: contract.non_goals ?? [], acceptance: contract.acceptance ?? [], base_sha: contract.base_sha ?? null } : null,
        ketchup,
      },
      isError: Boolean(contractError || !ketchup.ok),
    };
  },
  async sp_verify_run(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const denied = readOnlyDenial(repo.repoDir, 'sp_verify_run');
    if (denied) return denied;
    let resolvedOutPath = null;
    if (args.out_path) {
      resolvedOutPath = resolveInRepo(repo.repoDir, args.out_path);
      if (!isPathInsideDir(resolvedOutPath, repo.repoDir)) {
        return {
          payload: {
            ok: false,
            verdict: 'BLOCKED',
            code: 'E15',
            tool: 'sp_verify_run',
            error: `E15: out_path must remain inside repository directory (${repo.repoDir}): ${args.out_path}`,
          },
          isError: true,
        };
      }
      const outDenied = readOnlyDenial(path.dirname(resolvedOutPath), 'sp_verify_run');
      if (outDenied) return outDenied;
    }
    let contract = null;
    const defaultContract = defaultContractPath(repo.repoDir);
    if (args.contract_path || fs.existsSync(defaultContract)) {
      const contractFile = args.contract_path ? resolveInRepo(repo.repoDir, args.contract_path) : defaultContract;
      const loaded = loadJsonStrict(contractFile, 'Contract file');
      if (!loaded.ok) return { payload: loaded, isError: true };
      contract = loaded.data;
      const contractDenied = denyReadOnlyContract(contract, 'sp_verify_run', contractFile);
      if (contractDenied) return contractDenied;
    }
    let featureMap = null;
    let featureMapPath = null;
    if (args.feature_id) {
      const defaultMap = path.join(contractRootFor(repo.repoDir), '.stackpowers', 'feature-map.json');
      if (fs.existsSync(defaultMap)) {
        const loadedMap = loadJsonStrict(defaultMap, 'Feature map');
        if (!loadedMap.ok) return { payload: loadedMap, isError: true };
        const matched = Array.isArray(loadedMap.data?.features) ? loadedMap.data.features.find((f) => f?.id === args.feature_id) : null;
        if (!matched) return { payload: { ok: false, verdict: 'BLOCKED', error: `Feature ID "${args.feature_id}" not found in ${defaultMap}` }, isError: true };
        featureMap = { ...loadedMap.data, features: [matched] };
        featureMapPath = defaultMap;
      } else if (!args.driver_path) {
        return { payload: { ok: false, verdict: 'BLOCKED', error: `Feature map not found at ${defaultMap} and no driver_path provided` }, isError: true };
      }
    }
    if (args.surface) {
      if (args.driver_path || args.out_path || args.feature_id) {
        return {
          payload: { ok: false, verdict: 'BLOCKED', error: 'Cannot combine surface with driver_path, out_path, or feature_id.' },
          isError: true,
        };
      }
      if (!contract) {
        return { payload: { ok: false, verdict: 'BLOCKED', code: 'E06_NO_CONTRACT', error: 'Multi-surface verification requires a contract with verification.surfaces.' }, isError: true };
      }
      const payload = runSurfaces({
        contract,
        surface: args.surface,
        repoDir: repo.repoDir,
        actor: args.actor || 'verifier-runner',
      });
      return { payload, isError: payload.exitCode === 2 };
    }
    const contractDriver = typeof contract?.verification?.driver === 'string' && contract.verification.driver.trim() ? contract.verification.driver.trim() : null;
    const driverOpts = args.driver_path ? { driverPath: args.driver_path } : !featureMap ? contractDriverOptions(contractDriver) : {};
    if (driverOpts.error) return { payload: { ok: false, verdict: 'BLOCKED', code: 'E06_UNRESOLVED_DRIVER', error: driverOpts.error }, isError: true };
    const payload = await runVerifierAsync({
      ...driverOpts,
      contract,
      featureMap,
      featureMapPath,
      repoDir: repo.repoDir,
      outPath: resolvedOutPath,
      actor: args.actor || 'verifier-runner',
      scenario: args.feature_id || null,
    });
    return { payload, isError: false };
  },
  async sp_scope_review(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const loaded = loadJsonStrict(args.contract_path ? resolveInRepo(repo.repoDir, args.contract_path) : defaultContractPath(repo.repoDir), 'Contract file');
    if (!loaded.ok) return { payload: loaded, isError: true };
    return { payload: reviewScope({ contract: loaded.data, repoDir: repo.repoDir, base: args.diff_base || null }), isError: false };
  },
  async sp_gate_evaluate(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const confine = (rawPath, label) => {
      const resolved = resolveInRepo(repo.repoDir, rawPath);
      if (!isPathInsideDir(resolved, repo.repoDir)) {
        return {
          error: {
            payload: { ok: false, verdict: 'BLOCKED', code: 'E15', tool: 'sp_gate_evaluate', error: `E15: ${label} must remain inside repository directory (${repo.repoDir}): ${rawPath}` },
            isError: true,
          },
        };
      }
      return { path: resolved };
    };
    let contractFile = defaultContractPath(repo.repoDir);
    if (args.contract_path) {
      const checked = confine(args.contract_path, 'contract_path');
      if (checked.error) return checked.error;
      contractFile = checked.path;
    }
    const c = loadJsonStrict(contractFile, 'Contract file');
    if (!c.ok) return { payload: c, isError: true };
    if (args.receipts) {
      const parts = args.receipts.split(',').map((p) => p.trim()).filter(Boolean);
      const resolvedParts = [];
      for (const part of parts) {
        const checked = confine(part, 'receipts');
        if (checked.error) return checked.error;
        resolvedParts.push(checked.path);
      }
      let receiptSet;
      try {
        receiptSet = loadReceiptSet(resolvedParts.join(','), repo.repoDir);
      } catch (err) {
        return { payload: { ok: false, verdict: 'BLOCKED', error: err?.message || String(err) }, isError: true };
      }
      let history = null;
      if (args.history_path) {
        const hCheck = confine(args.history_path, 'history_path');
        if (hCheck.error) return hCheck.error;
        const h = loadJsonStrict(hCheck.path, 'History file');
        if (!h.ok) return { payload: h, isError: true };
        const err = historyError(h.data);
        if (err) return { payload: { ok: false, verdict: 'BLOCKED', error: err }, isError: true };
        history = h.data;
      }
      const payload = evaluateGateReceipts({
        contract: c.data,
        receipts: receiptSet,
        repoDir: repo.repoDir,
        diffBase: args.diff_base || null,
        history,
        baseDir: repo.repoDir,
        gateChangeApprovedBy: args.approved_by || null,
      });
      return { payload, isError: false };
    }
    let receiptPath;
    if (args.receipt_path) {
      const checked = confine(args.receipt_path, 'receipt_path');
      if (checked.error) return checked.error;
      receiptPath = checked.path;
    } else {
      receiptPath = findLatestReceiptPath(repo.repoDir) || findLatestReceiptPath(contractRootFor(repo.repoDir));
    }
    if (!receiptPath) {
      return { payload: { ok: false, verdict: 'BLOCKED', error: `No receipt found under ${path.join(repo.repoDir, '.stackpowers')} or its runs/ directory; pass receipt_path` }, isError: true };
    }
    const r = loadJsonStrict(receiptPath, 'Receipt file');
    if (!r.ok) return { payload: r, isError: true };
    let history = null;
    if (args.history_path) {
      const hCheck = confine(args.history_path, 'history_path');
      if (hCheck.error) return hCheck.error;
      const h = loadJsonStrict(hCheck.path, 'History file');
      if (!h.ok) return { payload: h, isError: true };
      const err = historyError(h.data);
      if (err) return { payload: { ok: false, verdict: 'BLOCKED', error: err }, isError: true };
      history = h.data;
    }
    const payload = evaluateGate({
      contract: c.data,
      receipt: r.data,
      repoDir: repo.repoDir,
      diffBase: args.diff_base || null,
      history,
      baseDir: repo.repoDir,
      gateChangeApprovedBy: args.approved_by || null,
    });
    return { payload: { ...payload, receipt_path: receiptPath }, isError: false };
  },
  async sp_checkpoint_save(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    if (!args.dry_run) {
      const denied = readOnlyDenial(repo.repoDir, 'sp_checkpoint_save');
      if (denied) return denied;
    }
    let resolvedFile = null;
    if (args.file_path) {
      resolvedFile = resolveInRepo(repo.repoDir, args.file_path);
      if (!isPathInsideDir(resolvedFile, repo.repoDir)) {
        return {
          payload: { ok: false, verdict: 'BLOCKED', code: 'E15', tool: 'sp_checkpoint_save', error: `E15: file_path must remain inside repository directory (${repo.repoDir}): ${args.file_path}` },
          isError: true,
        };
      }
      if (!args.dry_run) {
        const outDenied = readOnlyDenial(path.dirname(resolvedFile), 'sp_checkpoint_save');
        if (outDenied) return outDenied;
      }
    }
    let contract = null;
    const defaultContract = defaultContractPath(repo.repoDir);
    if (args.contract_path || fs.existsSync(defaultContract)) {
      const contractFile = args.contract_path ? resolveInRepo(repo.repoDir, args.contract_path) : defaultContract;
      const loaded = loadJsonStrict(contractFile, 'Contract file');
      if (!loaded.ok) return { payload: loaded, isError: true };
      contract = loaded.data;
      if (!args.dry_run) {
        const contractDenied = denyReadOnlyContract(contract, 'sp_checkpoint_save', contractFile);
        if (contractDenied) return contractDenied;
      }
    }
    const payload = saveCheckpoint({
      filePath: resolvedFile,
      contract,
      repoDir: repo.repoDir,
      owner: args.owner || null,
      stage: args.stage || null,
      nextStep: args.next_step || null,
      dryRun: Boolean(args.dry_run),
    });
    return { payload, isError: !payload.ok };
  },
  async sp_checkpoint_reconcile(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    let contract = null;
    const defaultContract = defaultContractPath(repo.repoDir);
    if (args.contract_path || fs.existsSync(defaultContract)) {
      const loaded = loadJsonStrict(args.contract_path ? resolveInRepo(repo.repoDir, args.contract_path) : defaultContract, 'Contract file');
      if (!loaded.ok) return { payload: loaded, isError: true };
      contract = loaded.data;
    }
    const payload = reconcileCheckpoint({
      filePath: args.file_path ? resolveInRepo(repo.repoDir, args.file_path) : null,
      repoDir: repo.repoDir,
      contract,
      baseDir: repo.repoDir,
      strict: Boolean(args.strict),
    });
    return { payload, isError: payload.exitCode === 2 };
  },
  async sp_ketchup(args, ctx) {
    const repo = resolveRepoDir(args, ctx);
    if (!repo.ok) return { payload: repo, isError: true };
    const payload = generateKetchupBrief({ repoDir: repo.repoDir });
    return { payload, isError: !payload.ok };
  },
};

export async function handleMcpRequest(msg, ctx = {}) {
  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
    return rpcError(isPlainObject(msg) && 'id' in msg ? msg.id : null, -32600, 'Invalid Request');
  }
  if (!Object.prototype.hasOwnProperty.call(msg, 'id') || msg.id === undefined) return null;

  const { id, method, params } = msg;
  if (method === 'initialize') {
    if (params !== undefined && !isPlainObject(params)) return rpcError(id, -32602, 'Invalid params: initialize params must be an object');
    const reqVer = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : DEFAULT_PROTOCOL_VERSION;
    return { jsonrpc: '2.0', id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stackpowers', version: SERVER_VERSION } } };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
  if (method === 'tools/call') {
    if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
      return rpcError(id, -32602, 'Invalid params: tools/call requires a non-empty string "name"');
    }
    const tool = TOOL_MAP.get(params.name);
    if (!tool) return rpcError(id, -32602, `Unknown tool: ${params.name}`);
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return rpcError(id, -32602, 'Invalid params: "arguments" must be an object');
    }
    const args = params.arguments || {};
    const argErr = validateToolArgs(tool, args);
    if (argErr) return rpcError(id, -32602, `Invalid params: ${argErr}`);
    try {
      const started = Date.now();
      const { payload, isError } = await TOOL_HANDLERS[params.name](args, ctx);
      const targetRepo = args.repo || ctx.defaultRepo || null;
      if (targetRepo) {
        appendTraceEvent(targetRepo, {
          host: 'mcp',
          event_type: 'mcp_tool',
          decision: isError ? 'FAIL' : 'PASS',
          reason_code: params.name,
          duration_ms: Date.now() - started,
        });
      }
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: Boolean(isError) } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2) }], isError: true } };
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`);
}

const HEADED_PREFIX_RE = /^content-(?:length|type)\s*:/i;

function classifyPostHeaderChunk(buf) {
  let start = 0;
  while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
  const trimmed = start > 0 ? buf.subarray(start) : buf;
  if (trimmed.length === 0) return 'need-more';
  const head = trimmed.subarray(0, 32).toString('utf8');
  if (HEADED_PREFIX_RE.test(head)) return 'new-frame';
  const nl = trimmed.indexOf(0x0a);
  if (nl !== -1) {
    try {
      const parsed = JSON.parse(trimmed.subarray(0, nl).toString('utf8').trim());
      if (isPlainObject(parsed) && parsed.jsonrpc === '2.0' && typeof parsed.method === 'string') return 'new-frame';
    } catch { /* not a standalone JSON-RPC line */ }
    return 'body';
  }
  if (trimmed.length >= BODY_PEEK_LIMIT) return 'body';
  if (trimmed[0] === 0x7b) return 'need-more';
  const lower = head.toLowerCase();
  if ('content-length:'.startsWith(lower) || 'content-type:'.startsWith(lower)) return 'need-more';
  return 'body';
}

function extractFrames(inputBuf) {
  let buf = inputBuf;
  const frames = [];
  while (buf.length > 0) {
    let start = 0;
    while (start < buf.length && (buf[start] === 0x0d || buf[start] === 0x0a)) start++;
    if (start > 0) buf = buf.subarray(start);
    if (buf.length === 0) break;

    const nlIdx = buf.indexOf(0x0a);
    if (nlIdx === -1) break;
    const firstLine = buf.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
    if (HEADED_PREFIX_RE.test(firstLine)) {
      const crlfIdx = buf.indexOf('\r\n\r\n');
      const lfIdx = buf.indexOf('\n\n');
      const headerEnd = crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx) ? crlfIdx : lfIdx;
      const sepLen = headerEnd === crlfIdx && crlfIdx !== -1 ? 4 : 2;
      if (headerEnd === -1) {
        if (buf.length > MAX_HEADER_BYTES) {
          frames.push({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
          return { frames, remaining: Buffer.alloc(0), skipBytes: 0, skipBodyPeek: false, skipHeader: true, skipHeaderAtBol: false, tail: buf.subarray(nlIdx) };
        }
        break;
      }
      if (headerEnd > MAX_HEADER_BYTES) {
        frames.push({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
        buf = buf.subarray(headerEnd + sepLen);
        continue;
      }

      const match = buf.subarray(0, headerEnd).toString('utf8').match(/^content-length\s*:\s*(\d+)\s*$/im);
      const len = match ? Number.parseInt(match[1], 10) : -1;
      if (!match || len < 0) {
        buf = buf.subarray(headerEnd + sepLen);
        frames.push({ raw: null, framing: 'content-length', parseError: 'Invalid Content-Length header' });
        continue;
      }
      const bodyStart = headerEnd + sepLen;
      if (!Number.isSafeInteger(len) || len > MAX_FRAME_BYTES) {
        frames.push({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
        // Absurdly huge declared lengths never enter discard mode so the session cannot be locked until EOF.
        if (!Number.isSafeInteger(len) || len > MAX_SKIP_BYTES) {
          buf = buf.subarray(bodyStart);
          continue;
        }
        const available = buf.length - bodyStart;
        if (available >= len) {
          buf = buf.subarray(bodyStart + len);
          continue;
        }
        return { frames, remaining: Buffer.alloc(0), skipBytes: len, skipBodyPeek: true, skipHeader: false, skipHeaderAtBol: false, tail: buf.subarray(bodyStart) };
      }
      if (buf.length < bodyStart + len) break;
      frames.push({ raw: buf.subarray(bodyStart, bodyStart + len).toString('utf8'), framing: 'content-length' });
      buf = buf.subarray(bodyStart + len);
      continue;
    }
    buf = buf.subarray(nlIdx + 1);
    if (nlIdx > MAX_FRAME_BYTES) {
      frames.push({ raw: null, framing: 'ndjson', error: FRAME_TOO_LARGE });
      continue;
    }
    const trimmed = firstLine.trim();
    if (trimmed) frames.push({ raw: trimmed, framing: 'ndjson' });
  }
  return { frames, remaining: buf, skipBytes: 0, skipBodyPeek: false, skipHeader: false, skipHeaderAtBol: false, tail: null };
}

function formatFrame(payload, framing) {
  const json = JSON.stringify(payload);
  return framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : `${json}\n`;
}

export function startMcpServer({ defaultRepoDir = process.cwd(), stdin = process.stdin, stdout = process.stdout } = {}) {
  const ctx = { defaultRepoDir: path.resolve(defaultRepoDir || process.cwd()) };
  let buffer = Buffer.alloc(0);
  let queue = Promise.resolve();

  const writeSafe = (response, framing) => {
    if (!response || stdout.destroyed || stdout.writableEnded) return;
    try { stdout.write(formatFrame(response, framing)); } catch { /* ignore closed pipe */ }
  };
  const enqueue = (frame) => {
    queue = queue.then(async () => {
      if (frame.error) return writeSafe(rpcError(null, frame.error.code, frame.error.message), frame.framing);
      if (frame.parseError) return writeSafe(rpcError(null, -32700, `Parse error: ${frame.parseError}`), frame.framing);
      let msg;
      try { msg = JSON.parse(frame.raw); } catch (err) {
        return writeSafe(rpcError(null, -32700, `Parse error: ${err.message}`), frame.framing);
      }
      const response = await handleMcpRequest(msg, ctx);
      if (response) writeSafe(response, frame.framing);
    });
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; stdout.off?.('error', onOutErr); resolve(); } };
    const onOutErr = () => {};
    stdout.on?.('error', onOutErr);

    let skipBytes = 0; // body bytes of a rejected Content-Length frame still to discard
    let skipBodyPeek = false; // distinguish streamed oversized body from a new request with no prior body
    let bodyPeekBuf = Buffer.alloc(0);
    let skipLine = false; // rest of a rejected NDJSON line still to discard
    let skipHeader = false; // rest of a rejected overflowing header block still to discard
    let skipHeaderAtBol = false;
    let skipHeaderLineBuf = Buffer.alloc(0);
    stdin.on('data', (chunk) => {
      let piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      while (piece.length > 0) {
        if (skipHeader) {
          if (!skipHeaderAtBol) {
            const nl = piece.indexOf(0x0a);
            if (nl === -1) return;
            piece = piece.subarray(nl + 1);
            skipHeaderAtBol = true;
            continue;
          }
          const need = 64 - skipHeaderLineBuf.length;
          const take = piece.subarray(0, need);
          piece = piece.subarray(take.length);
          skipHeaderLineBuf = skipHeaderLineBuf.length ? Buffer.concat([skipHeaderLineBuf, take]) : take;
          if (skipHeaderLineBuf[0] === 0x0a) {
            const rest = skipHeaderLineBuf.subarray(1);
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            if (rest.length) piece = piece.length ? Buffer.concat([rest, piece]) : rest;
            continue;
          }
          if (skipHeaderLineBuf[0] === 0x0d) {
            if (skipHeaderLineBuf.length === 1) {
              if (piece.length === 0) return;
              continue;
            }
            if (skipHeaderLineBuf[1] === 0x0a) {
              const rest = skipHeaderLineBuf.subarray(2);
              skipHeaderLineBuf = Buffer.alloc(0);
              skipHeader = false;
              if (rest.length) piece = piece.length ? Buffer.concat([rest, piece]) : rest;
              continue;
            }
          }
          if (skipHeaderLineBuf[0] === 0x7b || skipHeaderLineBuf[0] === 0x5b) {
            piece = piece.length ? Buffer.concat([skipHeaderLineBuf, piece]) : skipHeaderLineBuf;
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            continue;
          }
          const headStr = skipHeaderLineBuf.toString('utf8');
          const nl = skipHeaderLineBuf.indexOf(0x0a);
          if (/^content-length\s*:/i.test(headStr)) {
            piece = piece.length ? Buffer.concat([skipHeaderLineBuf, piece]) : skipHeaderLineBuf;
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            continue;
          }
          if (/^[A-Za-z0-9-]+\s*:/.test(headStr)) {
            if (nl !== -1) {
              const rest = skipHeaderLineBuf.subarray(nl + 1);
              skipHeaderLineBuf = Buffer.alloc(0);
              if (rest.length) piece = piece.length ? Buffer.concat([rest, piece]) : rest;
            } else {
              skipHeaderLineBuf = Buffer.alloc(0);
              skipHeaderAtBol = false;
            }
            continue;
          }
          if (nl !== -1 || skipHeaderLineBuf.length >= 32) {
            piece = piece.length ? Buffer.concat([skipHeaderLineBuf, piece]) : skipHeaderLineBuf;
            skipHeaderLineBuf = Buffer.alloc(0);
            skipHeader = false;
            continue;
          }
          if (piece.length === 0) return;
          continue;
        }
        if (skipBytes > 0) {
          if (skipBodyPeek) {
            const room = Math.min(BODY_PEEK_LIMIT - bodyPeekBuf.length, skipBytes);
            const take = piece.subarray(0, room);
            piece = piece.subarray(take.length);
            bodyPeekBuf = bodyPeekBuf.length ? Buffer.concat([bodyPeekBuf, take]) : take;
            const kind = classifyPostHeaderChunk(bodyPeekBuf);
            if (kind === 'need-more') {
              if (piece.length === 0) return;
              continue;
            }
            if (kind === 'new-frame') {
              piece = piece.length ? Buffer.concat([bodyPeekBuf, piece]) : bodyPeekBuf;
              bodyPeekBuf = Buffer.alloc(0);
              skipBodyPeek = false;
              skipBytes = 0;
              continue;
            }
            skipBytes = Math.max(0, skipBytes - bodyPeekBuf.length);
            bodyPeekBuf = Buffer.alloc(0);
            skipBodyPeek = false;
            continue;
          }
          const n = Math.min(skipBytes, piece.length);
          skipBytes -= n;
          piece = piece.subarray(n);
          continue;
        }
        if (skipLine) {
          const nl = piece.indexOf(0x0a);
          if (nl === -1) return;
          skipLine = false;
          piece = piece.subarray(nl + 1);
          continue;
        }
        // Append at most one frame's worth, so concat never exceeds the cap.
        const take = piece.subarray(0, MAX_FRAME_BYTES + MAX_HEADER_BYTES - buffer.length);
        piece = piece.subarray(take.length);
        const extracted = extractFrames(Buffer.concat([buffer, take]));
        buffer = extracted.remaining;
        for (const frame of extracted.frames) enqueue(frame);
        if (extracted.tail?.length) piece = piece.length ? Buffer.concat([extracted.tail, piece]) : extracted.tail;
        if (extracted.skipHeader) {
          skipHeader = true;
          skipHeaderAtBol = extracted.skipHeaderAtBol;
          continue;
        }
        if (extracted.skipBytes > 0) {
          skipBytes = extracted.skipBytes;
          skipBodyPeek = extracted.skipBodyPeek;
          continue;
        }
        const headed = HEADED_PREFIX_RE.test(buffer.subarray(0, 32).toString('utf8'));
        const headerComplete = headed && (buffer.indexOf('\r\n\r\n') !== -1 || buffer.indexOf('\n\n') !== -1);
        if (headed && !headerComplete && buffer.length > MAX_HEADER_BYTES) {
          enqueue({ raw: null, framing: 'content-length', error: FRAME_TOO_LARGE });
          skipHeader = true;
          skipHeaderAtBol = buffer[buffer.length - 1] === 0x0a;
          buffer = Buffer.alloc(0);
          continue;
        }
        if (buffer.length > (headed ? MAX_FRAME_BYTES + MAX_HEADER_BYTES - 1 : MAX_FRAME_BYTES)) {
          enqueue({ raw: null, framing: headed ? 'content-length' : 'ndjson', error: FRAME_TOO_LARGE });
          buffer = Buffer.alloc(0);
          if (headed) {
            skipHeader = true;
            skipHeaderAtBol = false;
          } else {
            skipLine = true;
          }
        }
      }
    });
    stdin.on('end', () => {
      if (skipBodyPeek && bodyPeekBuf.length > 0 && classifyPostHeaderChunk(bodyPeekBuf) === 'new-frame') {
        buffer = buffer.length ? Buffer.concat([buffer, bodyPeekBuf]) : bodyPeekBuf;
      }
      bodyPeekBuf = Buffer.alloc(0);
      skipHeaderLineBuf = Buffer.alloc(0);
      const tail = buffer.toString('utf8').trim();
      buffer = Buffer.alloc(0);
      if (tail) {
        enqueue(HEADED_PREFIX_RE.test(tail)
          ? { raw: null, framing: 'content-length', parseError: 'Incomplete Content-Length frame' }
          : { raw: tail, framing: 'ndjson' });
      }
      queue.finally(finish);
    });
    stdin.on('error', () => queue.finally(finish));
    stdin.resume?.();
  });
}
