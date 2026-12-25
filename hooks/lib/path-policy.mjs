import path from 'node:path';
import { makeRelResolver } from './worktree-ctx.mjs';
import { formatHookVerdict } from './formatters.mjs';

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
  const keys = /^(?:move_file|rename_file|delete_file|remove_file)$/i.test(toolName)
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
  return paths;
}

export const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
export const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
export const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

export function isFileReadToolName(toolName) {
  return /^(?:Read|read_file|view_file)$/i.test(String(toolName || '').trim());
}

export function extractTargetReadPaths(args, entryCwd) {
  if (!args || typeof args !== 'object') return [];
  const raw = [];
  for (const k of ['file_path', 'filePath', 'Path', 'path', 'AbsolutePath', 'target_file']) {
    if (typeof args[k] === 'string' && args[k].trim()) raw.push(args[k].trim());
  }
  return [...new Set(raw.map((p) => path.resolve(entryCwd, p)))];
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
