import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isReadOnlyContract, isMergeAuthorized } from '../tools/lib/authority.mjs';
import { findContractRepoRoot, loadTaskGraphSafe, findLatestReceiptPath } from '../tools/lib/contract-root.mjs';
import {
  canonicalizePath, normPathKey, resolveTargetWorktreeRoot, resolveSpCliCommand,
  extractHookCwd, resolveReceiptBaseDir, loadActiveContract, insideRoot, makeRelResolver,
} from './lib/worktree-ctx.mjs';
import {
  shouldBypassStopGate, writeAndExit, detectHost, parseEventFlag,
  formatAllowVerdict, formatHookVerdict, readHookInput,
  HOOK_TRACE_META, getVerdictTraceMeta,
} from './lib/formatters.mjs';
import { extractHookToolAndArgs, normalizePreToolUseTool } from './lib/patch-parser.mjs';
import { parseContractRevise, analyzeShellCommands } from './lib/shell-analyzer.mjs';
import {
  normalizeFlagToken,
  resolveCommandName,
  splitShellSegments,
  tokenizeShellWords,
  unescapePosixToken,
} from './lib/shell-tokens.mjs';
import { extractSpCliArgs } from './lib/shell/sp-cli.mjs';
import {
  isMcpToolName, isMcpMergeToolName, isMcpFileWriteToolName, isMcpReadOnlyToolName,
  isOptionalPathMcpWriteToolName, isFileWriteToolName, extractTargetWritePaths, isFileReadToolName,
  extractTargetReadPaths, isAllowedAgentStateWriteRel, checkE33ContractTamper, checkE33StateTamper, checkE33SecretPaths,
} from './lib/path-policy.mjs';

export {
  findContractRepoRoot, findLatestReceiptPath, resolveSpCliCommand, detectHost,
  extractHookToolAndArgs, parseContractRevise, analyzeShellCommands, formatAllowVerdict,
  HOOK_TRACE_META, getVerdictTraceMeta,
};

function denyGate({ host, eventName, mode, reason, repoRoot = null, contract = null }) {
  return formatHookVerdict({ host, eventName, mode, reason, repoRoot, contract });
}

function tryLoadContract(repoRoot) {
  if (!repoRoot) return { hit: null, corrupt: null };
  try {
    return { hit: loadActiveContract(repoRoot), corrupt: null };
  } catch (err) {
    const contractPath = path.join(repoRoot, '.stackpowers', 'contract.json');
    let isJsonSyntaxError = err instanceof SyntaxError;
    let parseError = err?.message || String(err);
    if (!isJsonSyntaxError) {
      try {
        JSON.parse(fs.readFileSync(contractPath, 'utf8'));
      } catch (parseErr) {
        if (parseErr instanceof SyntaxError) {
          isJsonSyntaxError = true;
          parseError = parseErr.message || String(parseErr);
        }
      }
    }
    if (isJsonSyntaxError) {
      return { hit: null, corrupt: { repoRoot, contractPath, parseError } };
    }
    throw err;
  }
}

const SAFE_GIT_STATUS_FLAGS = new Set([
  '-s', '--short', '-b', '--branch', '--porcelain', '-u', '--untracked-files',
  '--ignored', '--long', '-v', '--verbose', '--no-ahead-behind', '--no-column',
  '-z', '--renames', '--no-renames', '--show-stash',
]);
const SP_DIAG_FORBIDDEN_FLAGS = new Set(['--out', '--file', '--md-out', '--md', '--fix', '--write', '--apply']);

function isSafeCorruptDiagnosticCommand(cmdText) {
  const raw = String(cmdText || '').trim();
  if (!raw || /\$\(|`|[<>]/.test(raw)) return false;
  const segments = splitShellSegments(raw);
  if (segments.length !== 1) return false;
  const tokens = tokenizeShellWords(segments[0]);
  if (tokens.length === 0) return false;
  const exe = resolveCommandName(tokens[0]);
  const rest = tokens.slice(1);

  if (exe === 'git') {
    let i = 0;
    while (i < rest.length) {
      const tok = normalizeFlagToken(rest[i]);
      if (tok === '-C' && i + 1 < rest.length) {
        i += 2;
        continue;
      }
      if (/^-C.+/.test(tok)) {
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) return false;
      break;
    }
    if (i >= rest.length || unescapePosixToken(rest[i]).toLowerCase() !== 'status') return false;
    for (let j = i + 1; j < rest.length; j++) {
      const tok = normalizeFlagToken(rest[j]);
      if (tok === '--') break;
      if (tok.startsWith('-')) {
        const baseFlag = tok.includes('=') ? tok.slice(0, tok.indexOf('=')) : tok;
        if (!SAFE_GIT_STATUS_FLAGS.has(baseFlag) && !/^-u(?:no|normal|all)?$/.test(tok)) return false;
      }
    }
    return true;
  }

  const spArgs = extractSpCliArgs(exe, rest);
  if (!spArgs || spArgs.length === 0) return false;
  const positionals = [];
  let hasCheckOrDryRun = false;
  for (let i = 0; i < spArgs.length; i++) {
    const tok = normalizeFlagToken(spArgs[i]);
    if (tok === '--') break;
    if (tok.startsWith('-')) {
      const lower = tok.toLowerCase();
      const baseFlag = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;
      if (SP_DIAG_FORBIDDEN_FLAGS.has(baseFlag)) return false;
      if (baseFlag === '--check' || baseFlag === '--dry-run') {
        const eqVal = lower.includes('=') ? lower.slice(lower.indexOf('=') + 1) : '';
        if (!/^(?:false|0|no)$/.test(eqVal)) hasCheckOrDryRun = true;
      }
      if (!lower.includes('=') && (baseFlag === '--repo' || baseFlag === '--contract' || baseFlag === '--root')) i++;
      continue;
    }
    positionals.push(unescapePosixToken(tok).toLowerCase());
  }
  if (positionals[0] === 'doctor' && positionals.length === 1) return true;
  if (positionals[0] === 'migrate' && positionals.length === 1 && hasCheckOrDryRun) return true;
  return false;
}

function formatCorruptDiagnosticAllow(host, eventName, corrupt) {
  const msg = `[Stackpowers Corrupt Contract Diagnostic] .stackpowers/contract.json at "${corrupt.repoRoot}" contains invalid JSON (${corrupt.parseError}). Read-only diagnostics are allowed; writes, shell mutations, and delegation tools remain fail-closed (E33) until repaired.`;
  if (host === 'opencode') return { blocked: false, warning: msg };
  if (host === 'agy') return { decision: 'allow', reason: msg };
  if ((host === 'claude' || host === 'codex') && eventName === 'PreToolUse') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: msg,
      },
    };
  }
  return { systemMessage: msg };
}

const SWARM_TOOL_RE = /^swarm$/i;
const SUBAGENT_TOOL_RE = /^(?:invoke_subagent|Agent|Task|spawn_agent)$/i;
const READ_ONLY_SUBAGENT_TYPES = new Set([
  'research',
  'researcher',
  'explore',
  'explorer',
  'code-reviewer',
  'reviewer',
  'security-auditor',
  'auditor',
  'read-only',
  'readonly',
]);
const SUBAGENT_ROLE_KEYS = [
  'subagent_type', 'SubagentType', 'agent_type', 'agentType',
  'subagent_name', 'SubagentName', 'role', 'Role', 'agent', 'Agent', 'type', 'Type',
];

function isWorkflowToolName(toolName) {
  return /^run_workflow$/i.test(String(toolName || '').trim());
}

function isSwarmToolName(toolName) {
  return SWARM_TOOL_RE.test(String(toolName || '').trim());
}

function isSubagentToolName(toolName) {
  return SUBAGENT_TOOL_RE.test(String(toolName || '').trim());
}

function extractSubagentRole(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of SUBAGENT_ROLE_KEYS) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim().toLowerCase();
    }
  }
  return '';
}

function hasWriteDelegationFlags(args) {
  if (!args || typeof args !== 'object') return false;
  if (args.allow_write === true || args.allowWrite === true || args.writable === true) return true;
  if (args.read_only === false || args.readOnly === false || args.readonly === false) return true;
  if (typeof args.workspace === 'string' && /^(?:share|branch|worktree|write)$/i.test(args.workspace.trim())) return true;
  if (typeof args.isolation === 'string' && /worktree/i.test(args.isolation.trim())) return true;
  if (typeof args.mode === 'string' && /(?:write|edit|bypass|acceptEdits|dontAsk|full|danger)/i.test(args.mode.trim())) return true;
  if (typeof args.sandbox === 'string' && /(?:write|danger|full)/i.test(args.sandbox.trim())) return true;
  if (typeof args.permission_mode === 'string' && /(?:write|edit|bypass|acceptEdits|dontAsk)/i.test(args.permission_mode.trim())) return true;
  return false;
}

function isExplicitlyReadOnlySubagent(toolName, args) {
  if (isSwarmToolName(toolName) || !isSubagentToolName(toolName)) return false;
  if (hasWriteDelegationFlags(args)) return false;
  const role = extractSubagentRole(args);
  if (!role || role === 'self') return false;
  return READ_ONLY_SUBAGENT_TYPES.has(role);
}

function isOrchestrationPermitted(contract) {
  if (!contract || typeof contract !== 'object' || isReadOnlyContract(contract)) return false;
  if (contract.authority && typeof contract.authority === 'object') {
    if (contract.authority.allow_subagents === false) return false;
    if (contract.authority.allow_subagents === true) return true;
  }
  return typeof contract.route === 'string' && contract.route.trim().toLowerCase() === 'program-orchestration';
}

function extractDelegationTargetDirs(args, entryCwd) {
  const dirs = [];
  if (!args || typeof args !== 'object') return dirs;
  for (const key of ['path', 'Path', 'target_dir', 'workspace_path', 'workspacePath', 'directory']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      dirs.push(path.resolve(entryCwd, args[key].trim()));
    }
  }
  return dirs;
}

function extractWorkflowTargets(args, entryCwd) {
  const targets = [];
  for (const key of ['ScriptPath', 'scriptPath', 'script_path']) {
    if (typeof args?.[key] === 'string' && args[key].trim()) {
      targets.push(path.resolve(entryCwd, args[key].trim()));
    }
  }
  return targets;
}

function isWorkflowPermitted(contract) {
  if (!contract || typeof contract !== 'object' || isReadOnlyContract(contract)) return false;
  if (contract.authority && typeof contract.authority === 'object') {
    if (contract.authority.allow_workflows === false) return false;
    if (contract.authority.allow_workflows === true) return true;
  }
  return typeof contract.route === 'string' && contract.route.trim().toLowerCase() === 'program-orchestration';
}

function hasDeclaredSurfaces(contract) {
  return Array.isArray(contract?.verification?.surfaces) && contract.verification.surfaces.length > 0;
}

function detectStarterDriverRel(repoRoot) {
  if (!repoRoot) return '';
  const verifyDir = path.join(repoRoot, '.stackpowers', 'verify');
  try {
    if (!fs.statSync(verifyDir, { throwIfNoEntry: false })?.isDirectory()) return '';
    const files = fs
      .readdirSync(verifyDir, { withFileTypes: true })
      .filter((ent) => ent.isFile() && ent.name.endsWith('.mjs') && !ent.name.startsWith('.'))
      .map((ent) => ent.name)
      .sort((a, b) => a.localeCompare(b));
    if (files.length === 0) return '';
    const preferred = files.includes('node.mjs') ? 'node.mjs' : files[0];
    return `.stackpowers/verify/${preferred}`;
  } catch {
    return '';
  }
}

function buildVerifyRunHint(spCli, contract, { repoRoot = null, gateRepoDir = null, gateRes = null } = {}) {
  const dirtyWorkingTree =
    Array.isArray(gateRes?.violations) &&
    gateRes.violations.some(
      (v) =>
        v?.code === 'E07_STALE_EVIDENCE' &&
        (v?.field === 'artifact.working_tree' || /working tree|uncommitted|dirty/i.test(String(v?.message || ''))),
    );
  const commitPrefix = dirtyWorkingTree ? 'git add -A && git commit -m "chore: commit changes" && ' : '';
  if (hasDeclaredSurfaces(contract)) {
    return `${commitPrefix}${spCli} verify run --contract .stackpowers/contract.json --surface all --repo . --json`;
  }
  const rawDriver = typeof contract?.verification?.driver === 'string' ? contract.verification.driver.trim() : '';
  const effectiveDriver =
    rawDriver ||
    detectStarterDriverRel(gateRepoDir) ||
    (repoRoot && repoRoot !== gateRepoDir ? detectStarterDriverRel(repoRoot) : '');
  const driverFlag = effectiveDriver ? ` --driver ${JSON.stringify(effectiveDriver)}` : '';
  return `${commitPrefix}${spCli} verify run --contract .stackpowers/contract.json${driverFlag} --repo . --out .stackpowers/receipt.json --json`;
}

function loadSurfaceReceiptSet(gateRepoDir, repoRoot, loadReceiptSet) {
  const dirs = [path.join(gateRepoDir, '.stackpowers')];
  if (gateRepoDir !== repoRoot) dirs.push(path.join(repoRoot, '.stackpowers'));
  for (const spDir of dirs) {
    if (!fs.existsSync(spDir)) continue;
    const loaded = loadReceiptSet(spDir, gateRepoDir);
    if (loaded.length > 0) return loaded;
  }
  return [];
}

async function checkSurfaceWitnesses(receipts, { host, eventName, mode, contract, repoRoot = null }) {
  for (const entry of receipts) {
    const verdict = await checkReceiptWitness(entry.receipt, {
      host,
      eventName,
      mode,
      contract,
      repoRoot,
      label: `Surface receipt "${entry.receipt?.surface_id || path.basename(entry.path)}"`,
    });
    if (verdict) return verdict;
  }
  return null;
}

async function checkReceiptWitness(receipt, { host, eventName, mode, contract, repoRoot = null, label = 'Evidence receipt' }) {
  const { verifyExecutionWitness } = await import('../tools/lib/witness.mjs');
  const witness = verifyExecutionWitness(receipt);
  if (!witness.present) {
    return formatHookVerdict({
      host,
      eventName,
      mode,
      reason: `E31_MISSING_EXECUTION_WITNESS: ${label} for active contract "${contract.id || 'current'}" is missing execution_witness. Re-run verification via "sp verify run".`,
      repoRoot,
      contract,
    });
  }
  if (!witness.valid) {
    return formatHookVerdict({
      host,
      eventName,
      mode,
      reason: `E31_EXECUTION_WITNESS_MISMATCH: ${label} for active contract "${contract.id || 'current'}" has an invalid or tampered execution_witness. Re-run verification via "sp verify run".`,
      repoRoot,
      contract,
    });
  }
  return null;
}

export async function evaluateGateHook({
  cwd,
  eventName = 'Stop',
  input = {},
  host = 'claude',
  env = process.env,
} = {}) {
  const rawMode = String(env.SP_GATE_HOOK_MODE || '').trim().toLowerCase();
  if (rawMode === 'off' || rawMode === '0' || rawMode === 'disabled' ||
      (eventName === 'Stop' && shouldBypassStopGate(host, input))) {
    return formatAllowVerdict(host, eventName);
  }
  let fallbackEffectiveCwd = null;
  try {
    const eventCwd = extractHookCwd(input, eventName);
    const tool = eventName === 'PreToolUse' ? normalizePreToolUseTool(input, host) : null;
    const toolCwd = tool?.args.cwd ?? tool?.args.Cwd ?? tool?.args.workdir;
    const absoluteToolCwd = typeof toolCwd === 'string' && path.isAbsolute(toolCwd.trim()) ? toolCwd.trim() : null;
    // An explicit host context is a ceiling; the CLI launch directory is only a fallback.
    const effectiveCwd = eventCwd || path.resolve(cwd || absoluteToolCwd || process.cwd());
    fallbackEffectiveCwd = effectiveCwd;
    const ambiguous = !eventCwd && !absoluteToolCwd && Array.isArray(input?.workspacePaths) && input.workspacePaths.length > 1;
    return await evaluateEvent({ effectiveCwd, eventName, input, host, rawMode, tool, ambiguous, env });
  } catch {
    let fallbackRepoRoot = null;
    let fallbackContract = null;
    try {
      const probeCwd = fallbackEffectiveCwd || (cwd ? path.resolve(cwd) : process.cwd());
      fallbackRepoRoot = findContractRepoRoot(probeCwd);
      if (fallbackRepoRoot) {
        fallbackContract = loadActiveContract(fallbackRepoRoot)?.contract ?? null;
      }
    } catch {
      // Corrupt/unreadable contract: preserve discovered repoRoot with null contract.
    }
    // OpenCode calls the evaluator directly; CLI hosts need the same safe verdict.
    return formatHookVerdict({
      host, eventName, mode: rawMode,
      reason: 'E15/E31: Unable to evaluate the gate. Check .stackpowers/contract.json and the hook context.',
      repoRoot: fallbackRepoRoot,
      contract: fallbackContract,
    });
  }
}

async function evaluateEvent({ effectiveCwd, eventName, input, host, rawMode, tool, ambiguous, env = process.env }) {
  const allowPayload = formatAllowVerdict(host, eventName);
  const baseLoaded = tryLoadContract(findContractRepoRoot(effectiveCwd));
  const baseContractHit = baseLoaded.hit;
  const baseCorrupt = baseLoaded.corrupt;
  const invalidInput = (policy = baseContractHit) => {
    const mode = String(policy?.contract?.gate_hook_mode || '').trim().toLowerCase();
    if (mode === 'off') return allowPayload;
    return formatHookVerdict({
      host, eventName, mode: mode === 'warn' ? mode : rawMode,
      reason: 'E15/E31: Invalid hook input. Retry with a complete event and tool context.',
      repoRoot: policy?.repoRoot || baseContractHit?.repoRoot || baseCorrupt?.repoRoot || null,
      contract: policy?.contract || baseContractHit?.contract || null,
    });
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    if (!baseContractHit && !baseCorrupt) return allowPayload;
    return invalidInput();
  }

  if (eventName === 'PreToolUse') {
    const { toolName, args } = tool;
    const commandEntries = [];
    const toolCwd = args.cwd ?? args.Cwd ?? args.workdir;
    const entryCwd = typeof toolCwd === 'string' && toolCwd.trim() ? path.resolve(effectiveCwd, toolCwd.trim()) : effectiveCwd;
    for (const key of ['command', 'CommandLine', 'commandLine', 'cmd']) {
      if (typeof args?.[key] === 'string' && args[key].trim()) {
        commandEntries.push({ command: args[key].trim(), cwd: entryCwd });
        break;
      }
    }
    for (const verifyKey of ['verify', 'verify_cmd']) {
      if (typeof args?.[verifyKey] === 'string' && args[verifyKey].trim()) {
        commandEntries.push({ command: args[verifyKey].trim(), cwd: entryCwd });
      }
    }
    if (Array.isArray(args?.commands)) {
      for (const item of args.commands) {
        if (typeof item === 'string' && item.trim()) {
          commandEntries.push({ command: item.trim(), cwd: entryCwd });
        } else if (item && typeof item === 'object') {
          const c = item.command ?? item.cmd;
          if (typeof c === 'string' && c.trim()) {
            const itemCwd = item.cwd ?? item.workdir;
            const icwd = typeof itemCwd === 'string' && itemCwd.trim() ? path.resolve(entryCwd, itemCwd.trim()) : entryCwd;
            commandEntries.push({ command: c.trim(), cwd: icwd });
          }
        }
      }
    }

    const isMcpTool = isMcpToolName(toolName, host);
    const isMcpMergeTool = isMcpMergeToolName(toolName, host);
    const isMcpWriteTool = isMcpFileWriteToolName(toolName, host);
    const isMcpReadOnlyTool = isMcpReadOnlyToolName(toolName, host);
    const isOptionalPathMcpWrite = isOptionalPathMcpWriteToolName(toolName, host);
    const hasNonReadOnlyMcp = isMcpTool && !isMcpReadOnlyTool;
    const isWorkflowTool = isWorkflowToolName(toolName);
    const isSwarmTool = isSwarmToolName(toolName);
    const isSubagentTool = isSubagentToolName(toolName);
    const isDelegationTool = isSwarmTool || isSubagentTool;
    const subagentRole = isSubagentTool ? extractSubagentRole(args) : '';
    const isReadOnlySubagent = isSubagentTool && isExplicitlyReadOnlySubagent(toolName, args);
    const workflowTargets = isWorkflowTool ? extractWorkflowTargets(args, entryCwd) : [];
    const delegationTargetDirs = isDelegationTool ? extractDelegationTargetDirs(args, entryCwd) : [];
    const isWriteTool = isFileWriteToolName(toolName) || isMcpWriteTool;
    const isReadTool = !isWriteTool && !isMcpMergeTool && !isWorkflowTool && !isDelegationTool && (isFileReadToolName(toolName, host) || isMcpReadOnlyTool);
    const writeTargets = isWriteTool ? extractTargetWritePaths(args, entryCwd, toolName) : [];
    const readTargets = isReadTool ? extractTargetReadPaths(args, entryCwd, toolName) : [];
    // MultiEdit may share one outer file. Per-file lists must identify every target.
    const hasOuterWriteTarget = ['file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file'].some(
      (k) => typeof args?.[k] === 'string' && args[k].trim().length > 0,
    );
    if (isWriteTool && Array.isArray(args.edits) &&
        (!/^MultiEdit$/i.test(toolName) || !hasOuterWriteTarget) &&
        args.edits.some(edit => typeof edit?.path !== 'string' || !edit.path.trim())) {
      return invalidInput(null);
    }
    // Command-only events are a supported legacy shape. A named shell still
    // needs a command and a file mutation needs an identifiable target.
    if ((!toolName && commandEntries.length === 0) ||
        (/^(?:bash|shell|powershell|run_command)$/i.test(toolName) && commandEntries.length === 0) ||
        (isWriteTool && !isOptionalPathMcpWrite && writeTargets.length === 0)) {
      if (!baseContractHit && !baseCorrupt && !ambiguous && !findContractRepoRoot(entryCwd)) {
        return allowPayload;
      }
      return invalidInput();
    }

    const mayHopDirectory = commandEntries.some((e) =>
      e.cwd !== effectiveCwd ||
      /\b(?:cd|chdir|set-location|push-location|sl)\b|(?:^|[\s"'])-[a-zA-Z0-9]*[CD]|--(?:work-tree|chdir|git-dir)/i.test(e.command),
    );
    const shell = commandEntries.length > 0
      ? analyzeShellCommands(commandEntries)
      : { actions: [], candidateDirs: [], hasShellMutation: false, fileRefs: [] };
    const hasFileRefs = Array.isArray(shell.fileRefs) && shell.fileRefs.length > 0;
    if (!baseContractHit && !baseCorrupt && !mayHopDirectory && !isWriteTool && !isReadTool && !ambiguous && !hasFileRefs && !hasNonReadOnlyMcp && !isWorkflowTool && !isDelegationTool) return allowPayload;
    if (!baseCorrupt && !isWriteTool && !isReadTool && !shell.hasShellMutation && !hasFileRefs && !hasNonReadOnlyMcp && !isWorkflowTool && !isDelegationTool) return allowPayload;

    const workspaceDirs = ambiguous
      ? input.workspacePaths
          .filter((p) => typeof p === 'string' && p.trim())
          .map((p) => path.resolve(p.trim()))
      : [];
    const targetDirOf = (targetPath) => {
      try {
        if (fs.statSync(targetPath, { throwIfNoEntry: false })?.isDirectory()) return targetPath;
      } catch {
        // fall through to dirname
      }
      return path.dirname(targetPath);
    };

    // Intersect the event, tool and destination ceilings. Only the operator's
    // global override applies to all roots; local warnings must come last.
    const policies = new Map();
    const corruptByRoot = new Map();
    if (baseContractHit) policies.set(baseContractHit.repoRoot, baseContractHit);
    if (baseCorrupt) corruptByRoot.set(baseCorrupt.repoRoot, baseCorrupt);
    const dirs = new Set([
      ...workspaceDirs,
      entryCwd,
      ...(typeof args?.repo_dir === 'string' && args.repo_dir.trim() ? [path.resolve(entryCwd, args.repo_dir.trim())] : []),
      ...writeTargets.map(targetDirOf),
      ...readTargets.map(targetDirOf),
      ...workflowTargets.map(targetDirOf),
      ...delegationTargetDirs.map(targetDirOf),
      ...shell.fileRefs.map(r => (r.archiveExtract ? r.path : path.dirname(r.path))),
      ...shell.candidateDirs,
    ]);
    dirs.delete(effectiveCwd);
    const rootByDir = new Map([[effectiveCwd, baseContractHit?.repoRoot || baseCorrupt?.repoRoot]]);
    for (const dir of dirs) {
      const root = findContractRepoRoot(dir);
      rootByDir.set(dir, root);
      if (root && !policies.has(root) && !corruptByRoot.has(root)) {
        const loaded = tryLoadContract(root);
        if (loaded.hit) policies.set(root, loaded.hit);
        if (loaded.corrupt) corruptByRoot.set(root, loaded.corrupt);
      }
    }
    const policyMode = hit => String(hit.contract.gate_hook_mode || '').trim().toLowerCase();
    const active = [...policies.values()].filter(hit => policyMode(hit) !== 'off');
    active.sort((a, b) => Number(policyMode(a) === 'warn') - Number(policyMode(b) === 'warn'));

    if (ambiguous) {
      // Multi-root workspace without explicit cwd: allow cleanly when no active
      // contract governs any workspace root or target dir; fail closed if any
      // active or corrupt contract applies or workspacePaths contains invalid entries.
      if (corruptByRoot.size > 0 && active.length === 0) {
        const firstCorrupt = [...corruptByRoot.values()][0];
        return denyGate({
          host,
          eventName,
          mode: rawMode,
          reason: `E15/E31: Unable to evaluate the gate. Check .stackpowers/contract.json (corrupt JSON: ${firstCorrupt.parseError}) and the hook context.`,
          repoRoot: firstCorrupt.repoRoot,
          contract: null,
        });
      }
      if (workspaceDirs.length < input.workspacePaths.length || active.length > 0) {
        return invalidInput(active[0] || null);
      }
      return allowPayload;
    }

    for (const hit of active) {
      const { contract, repoRoot } = hit;
      const mode = rawMode === 'warn' || policyMode(hit) === 'warn' ? 'warn' : 'block';
      const canonRepoRoot = canonicalizePath(repoRoot);
      const insideRoot = (targetKey, baseKey) => targetKey === baseKey || targetKey.startsWith(`${baseKey}${path.sep}`);
      const relFor = makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot);
      // Explicit PreToolUse denials for `sp evidence create`, `sp contract close`,
      // and forbidden `sp verify run --driver` overrides, including under read-only contracts.
      const blockedSpRef = shell.fileRefs.find(
        (r) =>
          (r.spBlockedKind === 'evidence-create' ||
            r.spBlockedKind === 'contract-close' ||
            r.spBlockedKind === 'verify-driver-forbidden') &&
          (hit === baseContractHit || relFor(r.path).inRepo),
      );
      if (blockedSpRef) {
        const blockedSpReason =
          blockedSpRef.spBlockedKind === 'evidence-create'
            ? `E31/E33 (RECEIPT_FORGERY): Direct invocation of "sp evidence create" / createReceipt is forbidden while active contract "${contract.id || 'current'}" exists. Generate receipts only through verified execution ("sp verify run").`
            : blockedSpRef.spBlockedKind === 'verify-driver-forbidden'
              ? `E33 (VERIFY_DRIVER_FORBIDDEN): Forbidden inline eval flag or raw shell interpreter in "sp verify run --driver" while active contract "${contract.id || 'current'}" exists.`
              : `E33 (CONTRACT_TAMPER): Direct invocation of "sp contract close" / closeContract is forbidden while active contract "${contract.id || 'current'}" exists. Contract closure must be executed out-of-band by the human owner outside agent tool calls.`;
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: blockedSpReason,
          repoRoot,
          contract,
        });
      }
      // E33: active contract anti-tamper runs before read-only checks;
      // defer synthetic git-reset refs under read-only contracts so E15 reports accurately.
      const e33FileRefs = isReadOnlyContract(contract)
        ? shell.fileRefs.filter((r) => !r.synthetic)
        : shell.fileRefs;
      if (writeTargets.length > 0 || e33FileRefs.length > 0) {
        const contractTamper = checkE33ContractTamper({
          writeTargets,
          fileRefs: e33FileRefs,
          repoRoot,
          contract,
          host,
          eventName,
          mode,
          insideRoot,
          canonicalizePath,
          resolveTargetWorktreeRoot,
        });
        if (contractTamper) return contractTamper;
      }
      const dangerousGitCfg = shell.fileRefs.find(
        (r) => r.gitDangerousConfig && (hit === baseContractHit || relFor(r.path).inRepo),
      );
      if (dangerousGitCfg) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E33/E15 (GIT_DANGEROUS_CONFIG): Git config override "${dangerousGitCfg.gitDangerousConfig}" is forbidden while active contract "${contract.id || 'current'}" exists.`,
          repoRoot,
          contract,
        });
      }
      const hasShellWriteRef = shell.fileRefs.some((r) => r.write || r.destructive);
      const isWriteCapableDelegation = isSwarmTool || (isSubagentTool && !isReadOnlySubagent);
      if (isReadOnlyContract(contract)) {
        if (isWriteTool || isWorkflowTool || isWriteCapableDelegation || shell.hasShellMutation || hasShellWriteRef || hasNonReadOnlyMcp) {
          const operation = isWriteTool
            ? 'file modification via ' + toolName
            : isWorkflowTool
              ? 'workflow execution via ' + toolName
              : isSwarmTool
                ? 'swarm delegation via ' + toolName
                : isWriteCapableDelegation
                  ? `write-capable or unscoped subagent delegation via ${toolName} (role="${subagentRole || 'unspecified'}")`
                  : hasNonReadOnlyMcp
                    ? 'non-read-only MCP tool ' + toolName
                    : 'mutating shell commands';
          return formatHookVerdict({
            host, eventName, mode,
            reason: `E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint}); ${operation} forbidden.`,
            repoRoot,
            contract,
          });
        }
      }
      if (isWorkflowTool && !isWorkflowPermitted(contract)) {
        return denyGate({
          host,
          eventName,
          mode,
          reason: `E09/E33 (WORKFLOW_DELEGATION_FORBIDDEN): Executing workflow via "${toolName}" is denied under active contract "${contract.id || 'current'}" because workflow scripts and spawned agents can bypass scope/E33 boundaries. Grant contract.authority.allow_workflows=true or route="program-orchestration".`,
          repoRoot,
          contract,
        });
      }
      if (isWriteCapableDelegation && !isOrchestrationPermitted(contract)) {
        return denyGate({
          host,
          eventName,
          mode,
          reason: `E09/E33 (DELEGATION_FORBIDDEN): Unscoped or write-capable delegation via "${toolName}" (role="${subagentRole || (isSwarmTool ? 'swarm' : 'unspecified')}") is denied under active contract "${contract.id || 'current'}" because child agents can bypass scope/E33 boundaries. Grant contract.authority.allow_subagents=true or route="program-orchestration", or delegate to an explicitly read-only subagent.`,
          repoRoot,
          contract,
        });
      }
      if (writeTargets.length > 0 || e33FileRefs.length > 0) {
        const stateTamper = checkE33StateTamper({
          writeTargets,
          fileRefs: e33FileRefs,
          repoRoot,
          contract,
          host,
          eventName,
          mode,
          insideRoot,
          canonicalizePath,
          resolveTargetWorktreeRoot,
          isAuthorizedSpMcpWrite: isOptionalPathMcpWrite,
        });
        if (stateTamper) return stateTamper;
      }
      const gitInitShadow = shell.fileRefs.find(
        (r) => r.gitInitShadow && relFor(r.path).inRepo,
      );
      if (gitInitShadow) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E33 (GIT_INIT_SHADOW): Running "git init" inside contracted repo "${contract.id || 'current'}" is forbidden because nested git repositories shadow contract discovery.`,
          repoRoot,
          contract,
        });
      }

      // E09 orchestrator-no-worker-code & single-agent scope enforcement (allowed_paths / denied_paths)
      const shellWriteTargets = shell.fileRefs
        .filter((r) => (r.write || r.destructive) && !r.synthetic)
        .map((r) => ({ path: r.path, archiveExtract: Boolean(r.archiveExtract) }));
      const allWriteTargets = [
        ...writeTargets.map((p) => ({ path: p, archiveExtract: false })),
        ...shellWriteTargets,
      ];
      if (allWriteTargets.length > 0) {
        const activeGraph = loadTaskGraphSafe(repoRoot);
        const activeWorkerNodes = Array.isArray(activeGraph?.nodes)
          ? activeGraph.nodes.filter(
              (n) =>
                n &&
                ['RUNNING', 'VERIFYING', 'NEEDS_FIX'].includes(n.state) &&
                typeof n.worktree === 'string' &&
                n.worktree.trim().length > 0,
            )
          : [];
        const repoKey = process.platform === 'win32' ? canonRepoRoot.toLowerCase() : canonRepoRoot;
        const wtKeys = activeWorkerNodes.map((n) =>
          normPathKey(path.isAbsolute(n.worktree.trim()) ? n.worktree.trim() : path.resolve(repoRoot, n.worktree.trim())),
        );
        if (activeWorkerNodes.length > 0) {
          const violatesOrchestratorBoundary = allWriteTargets.some(({ path: targetPath }) => {
            const canonTarget = canonicalizePath(targetPath);
            const tKey = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
            if (!insideRoot(tKey, repoKey)) return false;
            if (wtKeys.some((wk) => insideRoot(tKey, wk))) return false;
            const rel = path.relative(canonRepoRoot, canonTarget).replace(/\\/g, '/');
            if (rel === '.stackpowers' || rel.startsWith('.stackpowers/')) return false;
            return true;
          });
          if (violatesOrchestratorBoundary) {
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E09 (orchestrator-no-worker-code): Active swarm DAG "${activeGraph.graph_id || 'current'}" has active worker worktrees; orchestrator must not modify product files directly in main repo root.`,
              repoRoot,
              contract,
            });
          }
        }

        const hasAllowedPaths = Array.isArray(contract.scope?.allowed_paths);
        const deniedPaths = Array.isArray(contract.scope?.denied_paths)
          ? contract.scope.denied_paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
          : [];
        if (hasAllowedPaths || deniedPaths.length > 0) {
          const { isExemptStatePath, pathMatchesAllowed } = await import('../tools/lib/diff-core.mjs');
          const allowedPaths = hasAllowedPaths ? contract.scope.allowed_paths : [];
          const normalizedDenied = deniedPaths.map((p) => p.replace(/^!/, '').trim()).filter(Boolean);
          for (const { path: targetPath, archiveExtract } of allWriteTargets) {
            const canonTarget = canonicalizePath(targetPath);
            const tKey = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
            const canonScopeRoot = canonicalizePath(
              resolveTargetWorktreeRoot(archiveExtract ? targetPath : path.dirname(targetPath), repoRoot),
            );
            const scopeKey = process.platform === 'win32' ? canonScopeRoot.toLowerCase() : canonScopeRoot;
            if (!insideRoot(tKey, scopeKey)) continue;
            if (wtKeys.some((wk) => insideRoot(tKey, wk))) continue;
            const rel = path.relative(canonScopeRoot, canonTarget).replace(/\\/g, '/');
            if (!archiveExtract && (!rel || rel === '.stackpowers' || isExemptStatePath(rel, contract) || isAllowedAgentStateWriteRel(rel, contract))) continue;
            const checkRel = archiveExtract ? (rel ? `${rel}/__extract__` : '__extract__') : rel;
            if (normalizedDenied.length > 0 && pathMatchesAllowed(checkRel, normalizedDenied)) {
              return formatHookVerdict({
                host,
                eventName,
                mode,
                reason: `E09 (OUT_OF_SCOPE_PATH): Write to "${checkRel}" is denied by active contract "${contract.id || 'current'}" scope.denied_paths.`,
                repoRoot,
                contract,
              });
            }
            if (hasAllowedPaths && !pathMatchesAllowed(checkRel, allowedPaths, { deniedPatterns: deniedPaths })) {
              return formatHookVerdict({
                host,
                eventName,
                mode,
                reason: `E09 (OUT_OF_SCOPE_PATH): Write to "${checkRel}" is outside active contract "${contract.id || 'current'}" scope.allowed_paths.`,
                repoRoot,
                contract,
              });
            }
          }
        }
      }

      // E33 default secret-path baseline runs after explicit E09 scope checks so
      // contract denied_paths keep their E09 code while default secrets still block.
      if (writeTargets.length > 0 || readTargets.length > 0 || workflowTargets.length > 0 || shell.fileRefs.length > 0) {
        const { pathMatchesAllowed } = await import('../tools/lib/diff-core.mjs');
        const secretVerdict = checkE33SecretPaths({
          writeTargets,
          readTargets: workflowTargets.length > 0 ? [...readTargets, ...workflowTargets] : readTargets,
          fileRefs: shell.fileRefs,
          repoRoot,
          contract,
          host,
          eventName,
          mode,
          insideRoot,
          canonicalizePath,
          resolveTargetWorktreeRoot,
          pathMatchesAllowed,
        });
        if (secretVerdict) return secretVerdict;
      }

      // A receipt belongs only to its own workspace. Apply origin and tool
      // ceilings as well, without replaying an action against sibling roots.
      const mergeActions = isMcpMergeTool ? [{ kind: 'merge', source: toolName, dir: entryCwd, refs: [] }] : [];
      for (const act of [...shell.actions, ...mergeActions]) {
        if (hit !== baseContractHit && repoRoot !== rootByDir.get(entryCwd) && repoRoot !== rootByDir.get(act.dir)) continue;
        const isMergeCmd = act.kind === 'merge';
        const isPushCmd = act.kind === 'push';

        if (isMergeCmd && !isMergeAuthorized(contract)) {
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E13: Merge command blocked — active contract "${contract.id || 'current'}" does not authorize merge (allow_merge !== true).`,
            repoRoot,
            contract,
          });
        }

        const requiresGatePass = isPushCmd || isMergeCmd;
        if (!requiresGatePass) continue;
        const { evaluateGate, evaluateGateReceipts, loadReceiptSet } = await import('../tools/lib/gate.mjs');

        const gateRepoDir = resolveTargetWorktreeRoot(act.dir, repoRoot);

        if (isMergeCmd) {
          const { evaluateDagWaveMerge } = await import('./lib/dag-gate.mjs');
          const dagMerge = evaluateDagWaveMerge({ act, repoRoot: gateRepoDir, controlRoot: repoRoot, contract, evaluateGate });
          if (dagMerge.handled) {
            if (dagMerge.ok) continue;
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: dagMerge.reason,
              repoRoot,
              contract,
            });
          }
        }

        if (hasDeclaredSurfaces(contract)) {
          let receipts;
          try {
            receipts = loadSurfaceReceiptSet(gateRepoDir, repoRoot, loadReceiptSet);
          } catch (err) {
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E07/E31: Evidence receipt set is unreadable: ${err.message}`,
              repoRoot,
              contract,
            });
          }
          if (receipts.length === 0) {
            const spCli = resolveSpCliCommand(repoRoot, env);
            const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir });
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E07/E31: Missing surface evidence receipts for active contract "${contract.id}". Run "${verifyCmd}" before ${isMergeCmd ? 'merging' : 'pushing'}.`,
              repoRoot,
              contract,
            });
          }
          const gateRes = evaluateGateReceipts({
            contract,
            receipts,
            repoDir: gateRepoDir,
            baseDir: gateRepoDir,
          });
          if (gateRes.verdict !== 'PASS') {
            const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
            const spCli = resolveSpCliCommand(repoRoot, env);
            const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir, gateRes });
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E07/E31: Surface gate evaluation ${gateRes.verdict} (${codes}) on active contract "${contract.id}". Re-verify current HEAD via "${verifyCmd}".`,
              repoRoot,
              contract,
            });
          }
          const witnessVerdict = await checkSurfaceWitnesses(receipts, { host, eventName, mode, contract, repoRoot });
          if (witnessVerdict) return witnessVerdict;
          continue;
        }

        const receiptPath = findLatestReceiptPath(gateRepoDir) || (gateRepoDir !== repoRoot ? findLatestReceiptPath(repoRoot) : null);
        if (!receiptPath) {
          const spCli = resolveSpCliCommand(repoRoot, env);
          const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir });
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E07/E31: Missing evidence receipt for active contract "${contract.id}". Run "${verifyCmd}" before ${isMergeCmd ? 'merging' : 'pushing'}.`,
            repoRoot,
            contract,
          });
        }

        let receipt;
        try {
          receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
        } catch {
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E07/E31: Evidence receipt at ${receiptPath} is unreadable JSON.`,
            repoRoot,
            contract,
          });
        }

        const gateRes = evaluateGate({
          contract,
          receipt,
          repoDir: gateRepoDir,
          baseDir: resolveReceiptBaseDir(receiptPath, gateRepoDir),
        });
        if (gateRes.verdict !== 'PASS') {
          const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
          const spCli = resolveSpCliCommand(repoRoot, env);
          const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir, gateRes });
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E07/E31: Gate evaluation ${gateRes.verdict} (${codes}) on active contract "${contract.id}". Re-verify current HEAD via "${verifyCmd}" and evaluate with "${spCli} gate evaluate --contract .stackpowers/contract.json --receipt ${path.relative(gateRepoDir, receiptPath).replace(/\\/g, '/')} --repo . --json".`,
            repoRoot,
            contract,
          });
        }
        const witnessVerdict = await checkReceiptWitness(receipt, { host, eventName, mode, contract, repoRoot });
        if (witnessVerdict) return witnessVerdict;
      }
    }

    if (corruptByRoot.size > 0) {
      const corruptList = [...corruptByRoot.values()];
      const primaryCorrupt = corruptList[0];
      const corruptMode = rawMode === 'warn' ? 'warn' : 'block';
      const hasDangerousShellRef = shell.fileRefs.some(
        (r) => r.write || r.destructive || r.spBlockedKind || r.gitDangerousConfig || r.gitInitShadow,
      );
      if (
        isWriteTool || isMcpMergeTool || isWorkflowTool || isDelegationTool ||
        hasNonReadOnlyMcp || shell.hasShellMutation || hasDangerousShellRef || shell.actions.length > 0
      ) {
        return denyGate({
          host,
          eventName,
          mode: corruptMode,
          reason: `E33 (CORRUPT_CONTRACT): .stackpowers/contract.json is corrupt JSON (${primaryCorrupt.parseError}). All writes, shell mutations, and delegation tools are blocked until repaired.`,
          repoRoot: primaryCorrupt.repoRoot,
          contract: null,
        });
      }

      if (writeTargets.length > 0 || readTargets.length > 0 || shell.fileRefs.length > 0) {
        const { pathMatchesAllowed } = await import('../tools/lib/diff-core.mjs');
        for (const corrupt of corruptList) {
          const secretVerdict = checkE33SecretPaths({
            writeTargets,
            readTargets,
            fileRefs: shell.fileRefs,
            repoRoot: corrupt.repoRoot,
            contract: { id: 'corrupt-contract', endpoint: 'review', scope: {} },
            host,
            eventName,
            mode: corruptMode,
            insideRoot,
            canonicalizePath,
            resolveTargetWorktreeRoot,
            pathMatchesAllowed,
          });
          if (secretVerdict) return secretVerdict;
        }
      }

      if (commandEntries.length > 0) {
        const allSafeDiag = commandEntries.every((e) => isSafeCorruptDiagnosticCommand(e.command));
        if (allSafeDiag) {
          return formatCorruptDiagnosticAllow(host, eventName, primaryCorrupt);
        }
        return denyGate({
          host,
          eventName,
          mode: corruptMode,
          reason: `E33 (CORRUPT_CONTRACT): .stackpowers/contract.json is corrupt JSON (${primaryCorrupt.parseError}). Non-diagnostic shell command blocked until repaired; use read_file/Read/grep_search/Grep/Glob, "git status", "sp doctor", or "sp migrate --check".`,
          repoRoot: primaryCorrupt.repoRoot,
          contract: null,
        });
      }

      if (isReadTool) {
        return formatCorruptDiagnosticAllow(host, eventName, primaryCorrupt);
      }

      return denyGate({
        host,
        eventName,
        mode: corruptMode,
        reason: `E33 (CORRUPT_CONTRACT): .stackpowers/contract.json is corrupt JSON (${primaryCorrupt.parseError}). Tool "${toolName || 'unknown'}" is blocked until repaired.`,
        repoRoot: primaryCorrupt.repoRoot,
        contract: null,
      });
    }

    return allowPayload;
  }

  if (eventName === 'Stop') {
    if (baseCorrupt) {
      return denyGate({
        host,
        eventName,
        mode: rawMode,
        reason: `E33 (CORRUPT_CONTRACT): .stackpowers/contract.json is corrupt JSON (${baseCorrupt.parseError}). Repair .stackpowers/contract.json before stopping.`,
        repoRoot: baseCorrupt.repoRoot,
        contract: null,
      });
    }
    if (!baseContractHit) return allowPayload;
    const { contract, repoRoot } = baseContractHit;
    const contractMode = String(contract.gate_hook_mode || '').trim().toLowerCase();
    if (contractMode === 'off') return allowPayload;
    const mode = rawMode === 'warn' || contractMode === 'warn' ? 'warn' : 'block';

    if (isReadOnlyContract(contract)) {
      return allowPayload;
    }

    // A handoff can pause only its own task, never count as proof. Prefer
    // the canonical JSON even when invalid: an older Markdown twin may linger.
    const hasSurfaces = hasDeclaredSurfaces(contract);
    const hasDeclaredDriver =
      (typeof contract?.verification?.driver === 'string' && contract.verification.driver.trim().length > 0) ||
      hasSurfaces;
    const { loadCheckpoint, matchesCheckpointTask, matchesReceiptTask, parseHandoffJson } =
      await import('../tools/lib/checkpoint.mjs');
    const cpPath = path.join(repoRoot, '.stackpowers', 'checkpoint.json');
    const loaded = loadCheckpoint({
      filePath: fs.existsSync(cpPath) ? cpPath : path.join(repoRoot, '.stackpowers', 'checkpoint.md'),
    });
    if (!hasDeclaredDriver &&
        loaded.valid &&
        loaded.checkpoint.implementation_status.stage === 'blocked' &&
        matchesCheckpointTask(loaded.checkpoint.goal_intent, contract)) {
      return allowPayload;
    }

    const { isDagWaveBoundaryStopAllowed } = await import('./lib/dag-gate.mjs');
    if (await isDagWaveBoundaryStopAllowed(repoRoot, contract)) {
      return allowPayload;
    }

    const gateRepoDir = resolveTargetWorktreeRoot(effectiveCwd, repoRoot);
    if (hasSurfaces) {
      const { evaluateGateReceipts, loadReceiptSet } = await import('../tools/lib/gate.mjs');
      let receipts;
      try {
        receipts = loadSurfaceReceiptSet(gateRepoDir, repoRoot, loadReceiptSet);
      } catch (err) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E07/E31: Evidence receipt set is unreadable: ${err.message}`,
          repoRoot,
          contract,
        });
      }
      if (receipts.length === 0) {
        const spCli = resolveSpCliCommand(repoRoot, env);
        const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir });
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E07/E31: Active contract "${contract.id}" (endpoint=${contract.endpoint}) has no surface evidence receipts. Run "${verifyCmd}" or record honest BLOCKED surface receipts before stopping.`,
          repoRoot,
          contract,
        });
      }
      const gateRes = evaluateGateReceipts({
        contract,
        receipts,
        repoDir: gateRepoDir,
        baseDir: gateRepoDir,
      });
      if (gateRes.verdict === 'PASS') {
        const witnessVerdict = await checkSurfaceWitnesses(receipts, { host, eventName, mode, contract, repoRoot });
        if (witnessVerdict) return witnessVerdict;
        return allowPayload;
      }
      if (
        gateRes.verdict === 'BLOCKED' &&
        (gateRes.uncovered_surfaces || []).length === 0 &&
        Array.isArray(gateRes.surfaces) &&
        gateRes.surfaces.length > 0 &&
        gateRes.surfaces.every((s) => s.verdict === 'PASS' || s.verdict === 'BLOCKED') &&
        gateRes.surfaces.some((s) => s.verdict === 'BLOCKED')
      ) {
        const { matchesDeclaredBlockedDriver } = await import('../tools/lib/witness.mjs');
        const bySurface = new Map(receipts.map((entry) => [entry.receipt?.surface_id, entry]));
        for (const s of gateRes.surfaces) {
          if (s.verdict !== 'BLOCKED') continue;
          const entry = bySurface.get(s.surface_id);
          if (!entry || !matchesReceiptTask(entry.receipt, contract)) {
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E07/E31: Surface "${s.surface_id}" BLOCKED receipt is not bound to active contract "${contract.id || 'current'}".`,
              repoRoot,
              contract,
            });
          }
          if (!matchesDeclaredBlockedDriver(entry.receipt, contract, gateRepoDir)) {
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: `E07/E31: Surface "${s.surface_id}" BLOCKED receipt does not match declared surface driver for active contract "${contract.id || 'current'}".`,
              repoRoot,
              contract,
            });
          }
        }
        const witnessVerdict = await checkSurfaceWitnesses(receipts, { host, eventName, mode, contract, repoRoot });
        if (witnessVerdict) return witnessVerdict;
        return allowPayload;
      }
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      const spCli = resolveSpCliCommand(repoRoot, env);
      const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir, gateRes });
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E07/E31: Cannot close active contract "${contract.id}" with ${gateRes.verdict} surface gate (${codes}). Re-run verification on fresh HEAD via "${verifyCmd}" or emit honest BLOCKED surface receipts.`,
        repoRoot,
        contract,
      });
    }
    const receiptPath = findLatestReceiptPath(gateRepoDir) || (gateRepoDir !== repoRoot ? findLatestReceiptPath(repoRoot) : null);
    if (!receiptPath) {
      const spCli = resolveSpCliCommand(repoRoot, env);
      const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir });
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E07/E31: Active contract "${contract.id}" (endpoint=${contract.endpoint}) has no evidence receipt. Run "${verifyCmd}" or record an honest BLOCKED receipt before stopping.`,
        repoRoot,
        contract,
      });
    }

    let receipt;
    try {
      receipt = parseHandoffJson(fs.readFileSync(receiptPath, 'utf8'));
    } catch {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E07/E31: Evidence receipt at ${receiptPath} is unreadable JSON.`,
        repoRoot,
        contract,
      });
    }

    // An unavailable driver can itself be the blocker. Validate the record,
    // task binding, and declared verification.driver match without requiring PASS freshness.
    if (receipt?.verdict === 'BLOCKED') {
      const { validateReceipt } = await import('../tools/lib/evidence.mjs');
      const validation = validateReceipt(receipt, { baseDir: resolveReceiptBaseDir(receiptPath, gateRepoDir) });
      const witnessErr = validation.errors.find((e) => e.code === 'E31_EXECUTION_WITNESS_MISMATCH');
      if (witnessErr) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E31_EXECUTION_WITNESS_MISMATCH: ${witnessErr.message}`,
          repoRoot,
          contract,
        });
      }
      const taskValid = matchesReceiptTask(receipt, contract) && validation.valid;
      if (!taskValid) {
        return formatHookVerdict({
          host, eventName, mode,
          reason: 'E07/E31: Record a valid BLOCKED receipt or checkpoint for the active task and contract revision.',
          repoRoot,
          contract,
        });
      }
      const { matchesDeclaredBlockedDriver } = await import('../tools/lib/witness.mjs');
      if (!matchesDeclaredBlockedDriver(receipt, contract, gateRepoDir)) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E07/E31: BLOCKED receipt does not match declared verification.driver "${contract.verification.driver}" for active contract "${contract.id || 'current'}".`,
          repoRoot,
          contract,
        });
      }
      const witnessVerdict = await checkReceiptWitness(receipt, {
        host,
        eventName,
        mode,
        contract,
        repoRoot,
        label: 'BLOCKED receipt',
      });
      if (witnessVerdict) return witnessVerdict;
      return allowPayload;
    }

    const { evaluateGate } = await import('../tools/lib/gate.mjs');
    const gateRes = evaluateGate({
      contract,
      receipt,
      repoDir: gateRepoDir,
      baseDir: resolveReceiptBaseDir(receiptPath, gateRepoDir),
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      const spCli = resolveSpCliCommand(repoRoot, env);
      const verifyCmd = buildVerifyRunHint(spCli, contract, { repoRoot, gateRepoDir, gateRes });
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E07/E31: Cannot close active contract "${contract.id}" with ${gateRes.verdict} gate (${codes}). Re-run verification on fresh HEAD via "${verifyCmd}" or emit an honest BLOCKED receipt.`,
        repoRoot,
        contract,
      });
    }
    const witnessVerdict = await checkReceiptWitness(receipt, { host, eventName, mode, contract, repoRoot });
    if (witnessVerdict) return witnessVerdict;
    return allowPayload;
  }

  return allowPayload;
}

export async function main(argv = process.argv, env = process.env) {
  const host = detectHost(argv, env);
  let input;
  if (typeof globalThis.__STACKPOWERS_HOOK_STDIN__ === 'string') {
    const rawPreRead = globalThis.__STACKPOWERS_HOOK_STDIN__;
    delete globalThis.__STACKPOWERS_HOOK_STDIN__;
    try {
      input = rawPreRead.trim() ? JSON.parse(rawPreRead) : null;
    } catch {
      input = null;
    }
  } else {
    input = await readHookInput();
  }
  const eventName =
    parseEventFlag(argv) ||
    input?.hook_event_name ||
    input?.hookEventName ||
    input?.event;
  if (eventName !== 'PreToolUse' && eventName !== 'Stop') {
    process.stderr.write('Stackpowers: missing or unsupported hook event.\n');
    process.exitCode = 2;
    return;
  }

  writeAndExit(await evaluateGateHook({ eventName, input, host, env }));
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution || globalThis.__STACKPOWERS_AGY_GATE_HOOK__) {
  main();
}
