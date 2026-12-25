import path from 'node:path';
import { makeRelResolver } from './worktree-ctx.mjs';
import { formatHookVerdict } from './formatters.mjs';

export function isMcpToolName(toolName) {
  return /^mcp_+/i.test(String(toolName || '').trim());
}

export function isMcpMergeToolName(toolName) {
  const name = String(toolName || '').trim();
  return isMcpToolName(name) && /(?:^|_)(?:merge_pull_request|merge_mr|merge_pr|merge_branch|enable_auto_merge|auto_merge)$/i.test(name);
}

export function isMcpFileWriteToolName(toolName) {
  const name = String(toolName || '').trim();
  return isMcpToolName(name) && /(?:^|_)(?:write_file|edit_file|apply_edits|create_or_update_file|delete_file|move_file|rename_file|patch|push_files|create_file|update_file|replace)$/i.test(name);
}

const MCP_MUTATING_VERB_RE =
  /(?:^|_)(?:create|update|delete|remove|write|edit|patch|put|post|send|close|reopen|assign|label|comment|approve|reject|dismiss|push|commit|release|deploy|publish|exec|run|shell|eval|spawn|kill|trigger|cancel|rerun|dispatch|reset|revert|apply|save|init|revise)(?:_|$)/i;
const MCP_READ_ONLY_NAME_RE =
  /(?:^|_)(?:read|get|list|search|grep|glob|outline|slice|batch_search|read_slices|quick_outline|find|inspect|cat|stat|view|show|fetch|query|directory_tree|sp_doctor|sp_contract_status|sp_scope_review|sp_gate_evaluate|codex_consult)(?:_|$)/i;

export function isMcpReadOnlyToolName(toolName) {
  const name = String(toolName || '').trim();
  if (!isMcpToolName(name) || isMcpMergeToolName(name) || isMcpFileWriteToolName(name)) return false;
  if (MCP_MUTATING_VERB_RE.test(name)) return false;
  return MCP_READ_ONLY_NAME_RE.test(name);
}

export function isFileWriteToolName(toolName) {
  if (!toolName) return false;
  return (
    /^(?:Edit|MultiEdit|Write|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file|remove_file|move_file|rename_file|patch|apply_patch)$/i.test(
      toolName,
    ) || /apply_edits$/i.test(toolName)
  );
}

export const WRITE_PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file', 'notebook_path', 'notebookPath'];
// move/rename/delete tools name both ends; every end must be scope-checked.
// Edit tools reuse names like Target for replacement text, so scope these keys.
export const MOVE_PATH_KEYS = ['source', 'Source', 'old_path', 'oldPath', 'destination', 'Destination', 'new_path', 'newPath', 'target'];

export function extractTargetWritePaths(args, baseDir, toolName = '') {
  const paths = [];
  const keys = /(?:^|_)(?:move_file|rename_file|delete_file|remove_file)$/i.test(toolName)
    ? [...WRITE_PATH_KEYS, ...MOVE_PATH_KEYS]
    : WRITE_PATH_KEYS;
  for (const key of keys) {
    if (typeof args?.[key] === 'string' && args[key].trim()) {
      paths.push(path.resolve(baseDir, args[key].trim()));
    }
  }
  if (Array.isArray(args?.edits)) {
    for (const item of args.edits) {
      if (typeof item?.path === 'string' && item.path.trim()) {
        paths.push(path.resolve(baseDir, item.path.trim()));
      }
    }
  }
  if (Array.isArray(args?.files)) {
    for (const item of args.files) {
      const raw = typeof item === 'string' ? item : (item?.path ?? item?.file_path ?? item?.filePath);
      if (typeof raw === 'string' && raw.trim()) {
        paths.push(path.resolve(baseDir, raw.trim()));
      }
    }
  }
  return paths;
}

export const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
export const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
export const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

const READ_TOOL_EXACT_RE =
  /^(?:Read|read_file|view_file|Grep|Glob|grep_search|find_by_name|list_dir|view_file_outline|view_code_item|LS)$/i;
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
  const base = s.split('/').pop() || '';
  if (WILDCARD_ENV_BASENAME_RE.test(base)) {
    const dir = s.includes('/') ? s.slice(0, s.lastIndexOf('/')) : '';
    return dir ? `${dir}/.env` : '.env';
  }
  return s;
}

export function isFileReadToolName(toolName) {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (READ_TOOL_EXACT_RE.test(name)) return true;
  if (/^mcp_+/i.test(name) && MCP_READ_VERB_RE.test(name)) return true;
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
      pushGlob(q.glob);
      pushPatternIfSensitive(q.pattern, q.type === 'glob');
    }
  }
  const isSearchGlobTool = !toolName || SEARCH_GLOB_TOOL_RE.test(String(toolName || '').trim());
  if (isSearchGlobTool) {
    pushGlob(args.glob ?? args.Glob);
    pushGlob(args.include ?? args.Include);
    pushPatternIfSensitive(args.pattern ?? args.Pattern, false);
  }
  return [...new Set(raw.filter(Boolean).map((p) => resolveReadTargetPath(entryCwd, p)))];
}

export function isActiveContractFileRel(rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm === '.stackpowers/contract.json' || norm === '.stackpowers';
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

export function checkE33ContractTamper({ writeTargets, fileRefs, repoRoot, contract, host, eventName, mode, insideRoot, canonicalizePath, resolveTargetWorktreeRoot }) {
  const relFor = makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot);
  const contractWriteAttempt = [
    ...writeTargets.map((p) => ({ path: p, write: true })),
    ...fileRefs.filter((r) => r.write),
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
    });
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
        });
      }
    } else if (isDefaultSensitiveRefOutsideRepo(cand.path, contract, pathMatchesAllowed)) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E33 (SECRET_PATH): ${cand.kind === 'write' ? 'Write' : 'Access'} to sensitive path "${info.rel}" is denied by default secret policy (override via contract.scope.allow_sensitive_paths).`,
      });
    }
  }
  return null;
}
