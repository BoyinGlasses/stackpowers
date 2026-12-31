import path from 'node:path';
import { isReadOnlyContract } from '../../tools/lib/authority.mjs';
import { makeRelResolver } from './worktree-ctx.mjs';
import { formatHookVerdict } from './formatters.mjs';

export function normalizeMcpToolName(toolName) {
  return String(toolName || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/-/g, '_')
    .toLowerCase();
}

const OPENCODE_BUILTIN_TOOLS = new Set([
  'bash', 'shell', 'read', 'write', 'edit', 'patch', 'apply_patch',
  'list', 'glob', 'grep', 'webfetch', 'web_fetch', 'websearch', 'web_search',
  'todowrite', 'todoread', 'todo_write', 'todo_read',
  'task', 'skill', 'question', 'batch', 'lsp',
]);

export function isMcpToolName(toolName, host = '') {
  const raw = String(toolName || '').trim();
  if (!raw) return false;
  if (/^mcp_+/i.test(raw)) return true;
  if (String(host || '').trim().toLowerCase() === 'opencode') {
    const norm = normalizeMcpToolName(raw);
    if (OPENCODE_BUILTIN_TOOLS.has(norm) || OPENCODE_BUILTIN_TOOLS.has(raw.toLowerCase())) {
      return false;
    }
    return raw.includes('_') && /^[a-z0-9][a-z0-9.-]*_[a-z0-9._-]+$/i.test(raw);
  }
  return false;
}

export function isMcpMergeToolName(toolName, host = '') {
  const norm = normalizeMcpToolName(toolName);
  return isMcpToolName(toolName, host) && /(?:^|_)(?:merge_pull_request|merge_mr|merge_pr|merge_branch|enable_auto_merge|auto_merge)$/i.test(norm);
}

export function isMcpFileWriteToolName(toolName, host = '') {
  const norm = normalizeMcpToolName(toolName);
  return (
    isMcpToolName(toolName, host) &&
    /(?:^|_)(?:write_file|edit_file|apply_edits|create_or_update_file|delete_file|move_file|rename_file|patch|push_files|create_file|update_file|replace|sp_verify_run|sp_checkpoint_save|sp_init)$/i.test(
      norm,
    )
  );
}

export function isOptionalPathMcpWriteToolName(toolName, host = '') {
  const norm = normalizeMcpToolName(toolName);
  return isMcpToolName(toolName, host) && /(?:^|_)(?:sp_verify_run|sp_checkpoint_save|sp_init)$/i.test(norm);
}

const MCP_MUTATING_VERB_RE =
  /(?:^|_)(?:create|update|delete|remove|write|edit|patch|put|post|send|close|reopen|assign|label|comment|approve|reject|dismiss|push|commit|release|deploy|publish|exec|run|shell|eval|spawn|kill|trigger|cancel|rerun|dispatch|reset|revert|apply|save|init|revise)(?:_|$)/i;
const MCP_READ_ONLY_NAME_RE =
  /(?:^|_)(?:read|get|list|search|grep|glob|outline|slice|batch_search|read_slices|quick_outline|find|inspect|cat|stat|view|show|fetch|query|directory_tree|sp_doctor|sp_contract_status|sp_scope_review|sp_gate_evaluate|sp_ketchup|sp_checkpoint_reconcile|codex_consult)(?:_|$)/i;

export function isMcpReadOnlyToolName(toolName, host = '') {
  const norm = normalizeMcpToolName(toolName);
  if (!isMcpToolName(toolName, host) || isMcpMergeToolName(toolName, host) || isMcpFileWriteToolName(toolName, host)) {
    return false;
  }
  if (MCP_MUTATING_VERB_RE.test(norm)) return false;
  return MCP_READ_ONLY_NAME_RE.test(norm);
}

export function isFileWriteToolName(toolName) {
  if (!toolName) return false;
  return (
    /^(?:Edit|MultiEdit|Write|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file|remove_file|move_file|rename_file|patch|apply_patch)$/i.test(
      toolName,
    ) || /apply_edits$/i.test(toolName)
  );
}

export const WRITE_PATH_KEYS = [
  'file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file',
  'notebook_path', 'notebookPath', 'out_path', 'outPath', 'md_out_path', 'mdOutPath',
];
// move/rename/delete tools name both ends; every end must be scope-checked.
// Edit tools reuse names like Target for replacement text, so scope these keys.
export const MOVE_PATH_KEYS = ['source', 'Source', 'old_path', 'oldPath', 'destination', 'Destination', 'new_path', 'newPath', 'target'];

export function extractTargetWritePaths(args, baseDir, toolName = '') {
  const paths = [];
  const normTool = normalizeMcpToolName(toolName);
  const effectiveBase =
    /(?:^|_)(?:sp_verify_run|sp_checkpoint_save|sp_init)$/i.test(normTool) &&
    typeof args?.repo_dir === 'string' &&
    args.repo_dir.trim()
      ? path.resolve(baseDir, args.repo_dir.trim())
      : baseDir;
  const keys = /(?:^|_)(?:move_file|rename_file|delete_file|remove_file)$/i.test(normTool)
    ? [...WRITE_PATH_KEYS, ...MOVE_PATH_KEYS]
    : WRITE_PATH_KEYS;
  for (const key of keys) {
    if (typeof args?.[key] === 'string' && args[key].trim()) {
      paths.push(path.resolve(effectiveBase, args[key].trim()));
    }
  }
  if (Array.isArray(args?.edits)) {
    for (const item of args.edits) {
      if (typeof item?.path === 'string' && item.path.trim()) {
        paths.push(path.resolve(effectiveBase, item.path.trim()));
      }
    }
  }
  if (Array.isArray(args?.files)) {
    for (const item of args.files) {
      const raw = typeof item === 'string' ? item : (item?.path ?? item?.file_path ?? item?.filePath);
      if (typeof raw === 'string' && raw.trim()) {
        paths.push(path.resolve(effectiveBase, raw.trim()));
      }
    }
  }
  if (/(?:^|_)sp_init$/i.test(normTool) && !args?.dry_run) {
    paths.push(path.join(effectiveBase, '.git', 'info', 'exclude'));
  }
  return paths;
}

export const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
export const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
export const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

const READ_TOOL_EXACT_RE =
  /^(?:Read|read_file|view_file|Grep|Glob|grep_search|find_by_name|list_dir|list|view_file_outline|view_code_item|LS)$/i;
const MCP_READ_VERB_RE =
  /(?:^|_)(?:read|get|list|search|grep|glob|outline|slice|batch_search|read_slices|quick_outline|find|inspect|cat|stat|view|directory_tree)(?:_|$)/i;
const READ_FLAT_KEYS = [
  'file_path', 'filePath', 'Path', 'path', 'AbsolutePath', 'target_file',
  'SearchPath', 'SearchDirectory', 'DirectoryPath', 'dir', 'directory', 'root', 'uri',
];
const SENSITIVE_HINT_RE =
  /(?:^|[\\/*])(?:\.env(?:[.*?_a-z0-9-]|$)|\.ssh(?:[\\/]|$)|\.aws(?:[\\/]|$)|id_(?:rsa|ed25519|ecdsa|dsa)[^\\/]*$|\.npmrc$|\.netrc$)|\.(?:pem|key|p12|pfx)(?:$|[\\/])/i;
const WILDCARD_ENV_BASENAME_RE = /^(?:\*+\.env[*?]*|\.env[*?]+)$/i;
const SEARCH_GLOB_TOOL_RE = /^(?:Glob|Grep|find_by_name|grep_search)$/i;
const GLOB_PATTERN_TOOL_RE = /^(?:Glob|find_by_name)$/i;
const SENSITIVE_GLOB_PROBES = [
  '.env',
  '.env.local',
  '.env.production',
  'secret.pem',
  'secret.key',
  'secret.p12',
  'secret.pfx',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.netrc',
  '.ssh',
  '.aws',
];

function globSegmentToRegex(seg) {
  let re = '^';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else if (ch === '{') {
      const end = seg.indexOf('}', i + 1);
      if (end > i + 1 && !seg.slice(i + 1, end).includes('{')) {
        const alts = seg
          .slice(i + 1, end)
          .split(',')
          .map((part) => part.replace(/[.+^$|()\\[\]]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]'));
        re += `(?:${alts.join('|')})`;
        i = end;
      } else {
        re += '\\{';
      }
    } else if (ch === '[') {
      const end = seg.indexOf(']', i + 1);
      if (end > i + 1) {
        let body = seg.slice(i + 1, end);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        re += `[${body.replace(/\\/g, '\\\\')}]`;
        i = end;
      } else {
        re += '\\[';
      }
    } else if (/[.+^$|()\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  try {
    return new RegExp(re, 'i');
  } catch {
    return null;
  }
}

function matchSensitiveProbeForGlobSegment(seg) {
  if (!seg || seg === '*' || seg === '**' || seg === '*.*') return null;
  if (!/[*?[{]/.test(seg)) return null;
  const re = globSegmentToRegex(seg);
  if (!re) return null;
  for (const probe of SENSITIVE_GLOB_PROBES) {
    if (re.test(probe)) return probe;
  }
  return null;
}

function stripGlobDirWildcards(dir) {
  if (!dir) return '';
  const parts = dir.split('/').filter((part) => part && part !== '**' && part !== '*');
  return parts.join('/');
}

function normalizeFileUri(raw) {
  const s = String(raw || '').trim();
  if (!/^file:\/\//i.test(s)) return s;
  let body = s.slice('file://'.length);
  try {
    body = decodeURIComponent(body);
  } catch {
    // keep raw URI body if malformed percent-encoding
  }
  if (/^\/[A-Za-z]:[\\/]/.test(body)) return body.slice(1);
  return body;
}

function stripLineRangeSuffix(raw) {
  const s = String(raw || '').trim();
  const m = /^([A-Za-z]:)?(.*)$/.exec(s);
  if (!m) return s;
  const body = m[2].replace(/:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/, '');
  return `${m[1] || ''}${body}`;
}

function normalizeGlobOrPatternCandidate(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  const segments = s.split('/');
  const base = segments[segments.length - 1] || '';
  const rawDir = segments.length > 1 ? segments.slice(0, -1).join('/') : '';
  const cleanDir = stripGlobDirWildcards(rawDir);

  if (WILDCARD_ENV_BASENAME_RE.test(base)) {
    return cleanDir ? `${cleanDir}/.env` : '.env';
  }
  // Check intermediate directory segments for sensitive dirs or globs targeting them.
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const lower = seg.toLowerCase();
    if (lower === '.ssh' || lower === '.aws') {
      const prefix = stripGlobDirWildcards(segments.slice(0, i).join('/'));
      return prefix ? `${prefix}/${lower}` : lower;
    }
    const segProbe = matchSensitiveProbeForGlobSegment(seg);
    if (segProbe === '.ssh' || segProbe === '.aws') {
      const prefix = stripGlobDirWildcards(segments.slice(0, i).join('/'));
      return prefix ? `${prefix}/${segProbe}` : segProbe;
    }
  }
  const baseProbe = matchSensitiveProbeForGlobSegment(base);
  if (baseProbe) {
    return cleanDir ? `${cleanDir}/${baseProbe}` : baseProbe;
  }
  return s;
}

export function isFileReadToolName(toolName, host = '') {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (READ_TOOL_EXACT_RE.test(name)) return true;
  const norm = normalizeMcpToolName(name);
  if (isMcpToolName(name, host) && MCP_READ_VERB_RE.test(norm)) return true;
  return false;
}

function resolveReadTargetPath(entryCwd, targetPath) {
  if (/^[A-Za-z]:[\\/]/.test(targetPath)) return path.win32.normalize(targetPath);
  return path.resolve(entryCwd, targetPath);
}

export function extractTargetReadPaths(args, entryCwd, toolName = '') {
  if (!args || typeof args !== 'object') return [];
  const raw = [];
  const pushStr = (val) => {
    if (typeof val === 'string' && val.trim()) raw.push(normalizeFileUri(val.trim()));
  };
  const pushGlob = (val) => {
    if (typeof val !== 'string' || !val.trim()) return;
    const norm = normalizeGlobOrPatternCandidate(val.trim());
    if (norm) raw.push(norm);
  };
  const pushPatternIfSensitive = (val, forceGlob = false) => {
    if (typeof val !== 'string' || !val.trim()) return;
    const s = val.trim();
    if (forceGlob || SENSITIVE_HINT_RE.test(s) || /^\*+\.env$/i.test(s.split(/[\\/]/).pop() || '')) {
      pushGlob(s);
    }
  };
  for (const k of READ_FLAT_KEYS) {
    pushStr(args[k]);
  }
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) pushStr(item);
  }
  if (Array.isArray(args.outlines)) {
    for (const item of args.outlines) {
      if (typeof item === 'string') pushStr(item);
      else if (item && typeof item === 'object') pushStr(item.path ?? item.file_path ?? item.filePath);
    }
  }
  if (Array.isArray(args.files)) {
    for (const item of args.files) {
      if (typeof item === 'string') pushStr(item);
      else if (item && typeof item === 'object') pushStr(item.path ?? item.file_path ?? item.filePath);
    }
  }
  if (Array.isArray(args.slices)) {
    for (const item of args.slices) {
      if (typeof item === 'string') pushStr(item);
      else if (item && typeof item === 'object') pushStr(item.path ?? item.file_path ?? item.filePath);
    }
  }
  if (Array.isArray(args.lineRanges)) {
    for (const item of args.lineRanges) {
      if (typeof item === 'string' && item.trim()) raw.push(stripLineRangeSuffix(normalizeFileUri(item.trim())));
    }
  }
  if (Array.isArray(args.queries)) {
    for (const q of args.queries) {
      if (!q || typeof q !== 'object') continue;
      pushStr(q.path ?? q.file_path ?? q.filePath);
      pushGlob(q.glob ?? q.Glob);
      pushGlob(q.include ?? q.Include);
      if (Array.isArray(q.includes ?? q.Includes)) {
        for (const inc of q.includes ?? q.Includes) pushGlob(inc);
      }
      pushPatternIfSensitive(q.pattern ?? q.Pattern, q.type === 'glob');
    }
  }
  const trimmedTool = String(toolName || '').trim();
  const isSearchGlobTool = !trimmedTool || SEARCH_GLOB_TOOL_RE.test(trimmedTool);
  if (isSearchGlobTool) {
    pushGlob(args.glob ?? args.Glob);
    pushGlob(args.include ?? args.Include);
    if (Array.isArray(args.includes ?? args.Includes)) {
      for (const inc of args.includes ?? args.Includes) pushGlob(inc);
    }
    if (GLOB_PATTERN_TOOL_RE.test(trimmedTool)) {
      pushGlob(args.pattern ?? args.Pattern);
    } else {
      pushPatternIfSensitive(args.pattern ?? args.Pattern, false);
    }
  }
  return [...new Set(raw.filter(Boolean).map((p) => resolveReadTargetPath(entryCwd, p)))];
}

const AGENT_WRITABLE_STATE_FILES = new Set([
  '.stackpowers/deferred-work.md',
  '.stackpowers/design.md',
  '.stackpowers/plan.json',
]);
const AGENT_WRITABLE_VERIFIER_RE = /^\.stackpowers\/verifiers\/[^/]+\.mjs$/;
const AUTHORIZED_SP_MCP_STATE_FILES = new Set([
  '.stackpowers/receipt.json',
  '.stackpowers/checkpoint.json',
  '.stackpowers/checkpoint.md',
]);

function normalizeStateRel(rel) {
  const raw = String(rel || '').replace(/\\/g, '/').trim();
  if (!raw) return '';
  return path.posix.normalize(raw).replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
}

function isStackpowersStateRel(rel) {
  const norm = normalizeStateRel(rel);
  return norm === '.stackpowers' || norm.startsWith('.stackpowers/');
}

function isAuthorizedSpMcpTargetRel(rel) {
  const norm = normalizeStateRel(rel);
  if (AUTHORIZED_SP_MCP_STATE_FILES.has(norm)) return true;
  return norm.startsWith('.stackpowers/runs/') && norm.length > '.stackpowers/runs/'.length;
}

export function isActiveContractFileRel(rel) {
  const norm = normalizeStateRel(rel);
  return norm === '.stackpowers/contract.json' || norm === '.stackpowers';
}

export function isAllowedAgentStateWriteRel(rel, contract) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) return false;
  if (isReadOnlyContract(contract)) return false;
  const norm = normalizeStateRel(rel);
  return AGENT_WRITABLE_STATE_FILES.has(norm) || AGENT_WRITABLE_VERIFIER_RE.test(norm);
}

export function isDefaultSensitiveRel(rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  if (DEFAULT_SENSITIVE_DIR_RE.test(norm)) return true;
  const base = norm.split('/').pop() || '';
  if (DEFAULT_SENSITIVE_EXAMPLE_RE.test(base)) return false;
  return DEFAULT_SENSITIVE_BASENAME_RE.test(base);
}

export function isSensitivePathAllowed(rel, contract, pathMatchesAllowed) {
  const allow = Array.isArray(contract?.scope?.allow_sensitive_paths)
    ? contract.scope.allow_sensitive_paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
    : [];
  return allow.length > 0 && pathMatchesAllowed(rel, allow);
}

export function isDefaultSensitiveRefOutsideRepo(absPath, contract, pathMatchesAllowed) {
  const norm = String(absPath || '').replace(/\\/g, '/');
  if (!isDefaultSensitiveRel(norm)) return false;
  // Never match bare basenames outside the repo: allow_sensitive_paths: [".env"]
  // applies only inside the contracted repo, never to /other-app/.env.
  return !isSensitivePathAllowed(norm, contract, pathMatchesAllowed);
}

export function checkE33ContractTamper({ writeTargets = [], fileRefs = [], repoRoot, contract, host, eventName, mode, insideRoot, canonicalizePath, resolveTargetWorktreeRoot }) {
  const relFor = makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot);
  const contractWriteAttempt = [
    ...writeTargets.map((p) => ({ path: p, write: true })),
    ...fileRefs.filter((r) => r && (r.write || r.destructive)),
  ].find((r) => {
    const info = relFor(r.path);
    return info.inRepo && isActiveContractFileRel(info.rel);
  });
  if (contractWriteAttempt) {
    return formatHookVerdict({
      host,
      eventName,
      mode,
      reason: `E33 (CONTRACT_TAMPER): Direct modification of ".stackpowers/contract.json" is forbidden while active contract "${contract.id || 'current'}" exists. Contract revision must be executed out-of-band by the human owner outside agent tool calls (e.g. "sp contract revise --approved-by <owner>").`,
      repoRoot,
      contract,
    });
  }
  return null;
}

export function checkE33StateTamper({
  writeTargets = [],
  fileRefs = [],
  repoRoot,
  contract,
  host,
  eventName,
  mode,
  insideRoot,
  canonicalizePath,
  resolveTargetWorktreeRoot,
  isAuthorizedSpMcpWrite = false,
}) {
  const contractVerdict = checkE33ContractTamper({
    writeTargets,
    fileRefs,
    repoRoot,
    contract,
    host,
    eventName,
    mode,
    insideRoot,
    canonicalizePath,
    resolveTargetWorktreeRoot,
  });
  if (contractVerdict) return contractVerdict;

  const relFor = makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot);
  const stateDenial = (rel) =>
    formatHookVerdict({
      host,
      eventName,
      mode,
      reason: `E33 (STATE_TAMPER): Direct modification of "${rel}" is forbidden while active contract "${contract?.id || 'current'}" exists. Only Stackpowers CLI/MCP tools may mutate control-plane state under ".stackpowers/".`,
      repoRoot,
      contract,
    });

  for (const target of writeTargets) {
    const info = relFor(target);
    if (!info.inRepo || !isStackpowersStateRel(info.rel)) continue;
    if (isAllowedAgentStateWriteRel(info.rel, contract)) continue;
    if (isAuthorizedSpMcpWrite && isAuthorizedSpMcpTargetRel(info.rel)) continue;
    return stateDenial(info.rel);
  }

  for (const ref of fileRefs) {
    if (!ref || (!ref.write && !ref.destructive)) continue;
    const info = relFor(ref.path);
    if (!info.inRepo || !isStackpowersStateRel(info.rel)) continue;
    if (isAllowedAgentStateWriteRel(info.rel, contract)) continue;
    if (!ref.spBlockedKind && (ref.spAuthorized || ref.spCliWrite || ref.authorizedSpWrite || ref.spCliKind)) {
      continue;
    }
    return stateDenial(info.rel);
  }

  return null;
}

export function checkE33SecretPaths({ writeTargets, readTargets, fileRefs, repoRoot, contract, host, eventName, mode, insideRoot, canonicalizePath, resolveTargetWorktreeRoot, pathMatchesAllowed }) {
  const relFor = makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot);
  const secretCandidates = [
    ...writeTargets.map((p) => ({ path: p, kind: 'write' })),
    ...readTargets.map((p) => ({ path: p, kind: 'read' })),
    ...fileRefs.map((r) => ({ path: r.path, kind: r.write ? 'write' : 'read' })),
  ];
  for (const cand of secretCandidates) {
    const info = relFor(cand.path);
    if (info.inRepo) {
      if (isDefaultSensitiveRel(info.rel) && !isSensitivePathAllowed(info.rel, contract, pathMatchesAllowed)) {
        return formatHookVerdict({
          host,
          eventName,
          mode,
          reason: `E33 (SECRET_PATH): ${cand.kind === 'write' ? 'Write' : 'Access'} to sensitive path "${info.rel}" is denied by default secret policy (override via contract.scope.allow_sensitive_paths).`,
          repoRoot,
          contract,
        });
      }
    } else if (isDefaultSensitiveRefOutsideRepo(cand.path, contract, pathMatchesAllowed)) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E33 (SECRET_PATH): ${cand.kind === 'write' ? 'Write' : 'Access'} to sensitive path "${info.rel}" is denied by default secret policy (override via contract.scope.allow_sensitive_paths).`,
        repoRoot,
        contract,
      });
    }
  }
  return null;
}
