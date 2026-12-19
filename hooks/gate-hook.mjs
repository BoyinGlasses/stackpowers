import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isReadOnlyContract, isMergeAuthorized, resolveAuthority } from '../tools/lib/authority.mjs';
import {
  findContractRepoRoot,
  resolveRepoGitHead,
  loadTaskGraphSafe,
  findLatestReceiptPath,
} from '../tools/lib/contract-root.mjs';
import { appendTraceEvent } from '../tools/lib/trace-ledger.mjs';

export { findContractRepoRoot, findLatestReceiptPath };

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_SP_BIN = path.resolve(path.dirname(__filename), '..', 'bin', 'sp.mjs');

function canonicalizePath(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so new files inside 8.3 short-path
    // or symlinked directories still canonicalize to the real target root.
    const suffix = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      suffix.push(path.basename(cursor));
      cursor = parent;
      try {
        const realAncestor = fs.realpathSync.native(cursor);
        return path.join(realAncestor, ...suffix.reverse());
      } catch {
        // continue walking up
      }
    }
  }
}

function normPathKey(p) {
  const canonical = canonicalizePath(p);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function findGitWorktreeRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// A linked worktree that inherits the main checkout's contract is gated
// against its own root and HEAD, never the inherited main checkout.
function resolveTargetWorktreeRoot(dir, repoRoot) {
  const wtRoot = dir ? findGitWorktreeRoot(dir) : null;
  if (!wtRoot || normPathKey(wtRoot) === normPathKey(repoRoot)) return repoRoot;
  const inherited = findContractRepoRoot(wtRoot);
  return inherited && normPathKey(inherited) === normPathKey(repoRoot) ? wtRoot : repoRoot;
}

function formatNodeCliCommand(cliPath) {
  const clean = String(cliPath || '').trim();
  if (!clean) return 'node bin/sp.mjs';
  if (/^node(?:\.exe)?\s+/i.test(clean)) return clean;
  const normalized = clean.replace(/\\/g, '/');
  return /\s/.test(normalized) ? `node "${normalized}"` : `node ${normalized}`;
}

export function resolveSpCliCommand(repoRoot = null, env = process.env) {
  const envCli = typeof env?.STACKPOWERS_CLI === 'string' ? env.STACKPOWERS_CLI.trim() : '';
  if (envCli) return formatNodeCliCommand(envCli);
  const baseDir = repoRoot ? path.resolve(repoRoot) : process.cwd();
  const localBin = path.join(baseDir, 'bin', 'sp.mjs');
  if (fs.existsSync(localBin) && normPathKey(localBin) === normPathKey(PLUGIN_SP_BIN)) {
    return 'node bin/sp.mjs';
  }
  return formatNodeCliCommand(PLUGIN_SP_BIN);
}

const NON_CONTINUABLE_STOP_REASONS = new Set([
  'ERROR',
  'USER_CANCELED',
  'USER_CANCELLED',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
]);

function shouldBypassStopGate(host, input) {
  if (input?.stop_hook_active === true || input?.continuationActive === true) return true;
  if (host === 'agy') {
    if (input?.fullyIdle === false) return true;
    if (typeof input?.error === 'string' && input.error.trim().length > 0) return true;
  }
  if (typeof input?.terminationReason === 'string' && input.terminationReason.trim()) {
    const normReason = input.terminationReason.trim().toUpperCase().replace(/^EXECUTOR_TERMINATION_REASON_/, '');
    if (NON_CONTINUABLE_STOP_REASONS.has(normReason)) return true;
  }
  return false;
}

function writeAndExit(payloadObj) {
  const text = `${JSON.stringify(payloadObj)}\n`;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(0);
  };
  process.stdout.on('error', () => finish());
  const timer = setTimeout(finish, 150);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    process.stdout.write(text, () => {
      clearTimeout(timer);
      finish();
    });
  } catch {
    clearTimeout(timer);
    finish();
  }
}

export function detectHost(argv = process.argv, env = process.env) {
  if (argv.includes('--claude')) return 'claude';
  if (argv.includes('--codex')) return 'codex';
  if (argv.includes('--opencode')) return 'opencode';
  if (argv.includes('--agy')) return 'agy';
  if (env.OPENCODE_PLUGIN_ROOT) return 'opencode';
  if (env.AGY_PLUGIN_ROOT || globalThis.__STACKPOWERS_AGY_HOOK__) return 'agy';
  return 'claude';
}

function extractHookCwd(input, eventName) {
  for (const key of ['cwd', 'directory', 'workspacePath']) {
    const val = input?.[key];
    if (typeof val === 'string' && val.trim()) return path.resolve(val.trim());
  }
  if (Array.isArray(input?.workspacePaths) && (eventName === 'Stop' || input.workspacePaths.length === 1) &&
      typeof input.workspacePaths[0] === 'string' && input.workspacePaths[0].trim()) {
    return path.resolve(input.workspacePaths[0].trim());
  }
  return null;
}

function unwrapMcpMetaTool(toolName, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  if (!/^(?:call_mcp_tool|mcp_call_tool)$/i.test(toolName)) {
    return { toolName, args };
  }
  const innerTool = String(args.ToolName ?? args.tool_name ?? args.toolName ?? args.name ?? '').trim();
  if (!innerTool) return { toolName, args };
  let innerArgs = args.Arguments ?? args.arguments ?? {};
  if (typeof innerArgs === 'string' && innerArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(innerArgs);
      if (parsed && typeof parsed === 'object') innerArgs = parsed;
    } catch {
      innerArgs = {};
    }
  }
  const server = String(args.ServerName ?? args.server_name ?? args.serverName ?? 'mcp').trim();
  const normalized = /^mcp_/i.test(innerTool) ? innerTool : `mcp_${server}_${innerTool}`;
  return { toolName: normalized, args: innerArgs && typeof innerArgs === 'object' ? innerArgs : {} };
}

export function extractHookToolAndArgs(input) {
  if (input?.toolCall && typeof input.toolCall === 'object') {
    const tName = String(input.toolCall.name || '').trim();
    const tArgs = input.toolCall.args && typeof input.toolCall.args === 'object' ? input.toolCall.args : {};
    return unwrapMcpMetaTool(tName, tArgs);
  }
  const tName = String(input?.tool_name ?? input?.toolName ?? input?.tool ?? '').trim();
  const tArgs =
    (input?.tool_input && typeof input.tool_input === 'object' && input.tool_input) ||
    (input?.toolInput && typeof input.toolInput === 'object' && input.toolInput) ||
    (input?.args && typeof input.args === 'object' && input.args) ||
    (input?.input && typeof input.input === 'object' && input.input) ||
    (typeof input?.command === 'string' ? { command: input.command } : {});
  return unwrapMcpMetaTool(tName, tArgs);
}

function unquoteGitPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    const inner = s.slice(1, -1);
    const bytes = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (/^[0-7]{3}/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escMap = { '\\': 0x5c, '"': 0x22, t: 0x09, n: 0x0a, r: 0x0d, a: 0x07, b: 0x08, f: 0x0c, v: 0x0b };
        if (escMap[next] !== undefined) {
          bytes.push(escMap[next]);
        } else {
          bytes.push(...Buffer.from(next, 'utf8'));
        }
        i++;
        continue;
      }
      bytes.push(...Buffer.from(inner[i], 'utf8'));
    }
    return Buffer.from(bytes).toString('utf8').trim();
  }
  const tabIdx = s.indexOf('\t');
  if (tabIdx !== -1) s = s.slice(0, tabIdx).trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function stripDiffPrefix(p, prefix) {
  if (!p || p === '/dev/null') return p;
  if (prefix === 'a' && p.startsWith('a/')) return p.slice(2);
  if (prefix === 'b' && p.startsWith('b/')) return p.slice(2);
  return p;
}

function parseDiffGitHeader(line) {
  const rest = line.slice('diff --git '.length).trim();
  if (!rest) return [];
  const bothQuoted = /^("(?:[^"\\]|\\.)+")\s+("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (bothQuoted) {
    return [stripDiffPrefix(unquoteGitPath(bothQuoted[1]), 'a'), stripDiffPrefix(unquoteGitPath(bothQuoted[2]), 'b')];
  }
  const firstQuoted = /^("(?:[^"\\]|\\.)+")\s+(.+)$/.exec(rest);
  if (firstQuoted) {
    return [stripDiffPrefix(unquoteGitPath(firstQuoted[1]), 'a'), stripDiffPrefix(unquoteGitPath(firstQuoted[2]), 'b')];
  }
  const secondQuoted = /^(.+?)\s+("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (secondQuoted) {
    return [stripDiffPrefix(unquoteGitPath(secondQuoted[1]), 'a'), stripDiffPrefix(unquoteGitPath(secondQuoted[2]), 'b')];
  }
  if (rest.startsWith('a/')) {
    const mid = Math.floor((rest.length - 1) / 2);
    if (rest.length % 2 === 1 && rest[mid] === ' ' && rest.slice(mid + 1).startsWith('b/')) {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left === right) return [left];
    }
    const m = /^a\/(.+?)\s+b\/(.+)$/.exec(rest);
    if (m) return [m[1], m[2]];
  }
  return [];
}

function extractPatchTargetEdits(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) return [];
  const lines = patchText.split(/\r?\n/);
  const edits = [];
  const seen = new Set();
  const pushPath = (raw) => {
    const p = String(raw || '').trim();
    if (!p || p === '/dev/null' || seen.has(p)) return;
    seen.add(p);
    edits.push({ path: p });
  };

  const hasCodexBegin = lines.some((line) => /^\*\*\* Begin Patch\s*$/.test(line));
  const hasCodexFile = lines.some((line) => /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): /.test(line));
  const hasUnifiedDiff = lines.some((line) => /^(?:diff --git |\+\+\+ )/.test(line));
  if (hasCodexBegin || (hasCodexFile && !hasUnifiedDiff)) {
    for (const line of lines) {
      const header = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
      if (header) pushPath(unquoteGitPath(header[1]));
    }
    return edits;
  }

  if (hasUnifiedDiff) {
    let inHunk = false;
    let hunkOldRem = 0;
    let hunkNewRem = 0;
    let sawGitHeader = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (inHunk) {
        if (hunkOldRem > 0 || hunkNewRem > 0) {
          if (line.startsWith(' ') || line === '') {
            if (hunkOldRem > 0) hunkOldRem--;
            if (hunkNewRem > 0) hunkNewRem--;
            if (hunkOldRem === 0 && hunkNewRem === 0) inHunk = false;
            continue;
          }
          if (line.startsWith('-')) {
            if (hunkOldRem > 0) hunkOldRem--;
            if (hunkOldRem === 0 && hunkNewRem === 0) inHunk = false;
            continue;
          }
          if (line.startsWith('+')) {
            if (hunkNewRem > 0) hunkNewRem--;
            if (hunkOldRem === 0 && hunkNewRem === 0) inHunk = false;
            continue;
          }
          if (line.startsWith('\\')) {
            continue;
          }
          inHunk = false;
          hunkOldRem = 0;
          hunkNewRem = 0;
        } else {
          const nextIsPlus = i + 1 < lines.length && /^\+\+\+ /.test(lines[i + 1]);
          if (!/^diff --git /.test(line) && !/^@@(?:\s|$)/.test(line) && !(/^--- /.test(line) && nextIsPlus)) {
            continue;
          }
          inHunk = false;
        }
      }

      const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunkHeader) {
        hunkOldRem = hunkHeader[2] !== undefined ? Number(hunkHeader[2]) : 1;
        hunkNewRem = hunkHeader[4] !== undefined ? Number(hunkHeader[4]) : 1;
        inHunk = hunkOldRem > 0 || hunkNewRem > 0;
        continue;
      }
      if (/^@@(?:\s|$)/.test(line)) {
        inHunk = true;
        hunkOldRem = 0;
        hunkNewRem = 0;
        continue;
      }
      if (line.startsWith('diff --git ')) {
        sawGitHeader = true;
        for (const p of parseDiffGitHeader(line)) pushPath(p);
        continue;
      }
      const renameMatch = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
      if (renameMatch) {
        pushPath(unquoteGitPath(renameMatch[1]));
        continue;
      }
      if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
        let oldP = unquoteGitPath(line.slice(4));
        let newP = unquoteGitPath(lines[i + 1].slice(4));
        const useGitStrip =
          sawGitHeader ||
          ((oldP === '/dev/null' || oldP.startsWith('a/')) && (newP === '/dev/null' || newP.startsWith('b/')));
        if (useGitStrip) {
          oldP = stripDiffPrefix(oldP, 'a');
          newP = stripDiffPrefix(newP, 'b');
        }
        pushPath(oldP);
        pushPath(newP);
        i++;
        continue;
      }
      if (line.startsWith('+++ ')) {
        let newP = unquoteGitPath(line.slice(4));
        if (sawGitHeader || newP.startsWith('b/')) newP = stripDiffPrefix(newP, 'b');
        pushPath(newP);
      }
    }
  }
  return edits;
}

// Codex reports apply_patch as tool_input.command; OpenCode V1/V2 report
// apply_patch/patch via patchText or patch. Never interpret patch text as shell.
function normalizePreToolUseTool(input, host) {
  const tool = extractHookToolAndArgs(input);
  if (!/^(?:apply_patch|patch)$/i.test(tool.toolName)) return tool;
  const rawPatch =
    (typeof tool.args.patchText === 'string' && tool.args.patchText) ||
    (typeof tool.args.patch === 'string' && tool.args.patch) ||
    ((host === 'codex' || /^apply_patch$/i.test(tool.toolName)) && typeof tool.args.command === 'string'
      ? tool.args.command
      : '');
  const patchEdits = extractPatchTargetEdits(rawPatch);
  const existingEdits = Array.isArray(tool.args.edits) ? tool.args.edits : [];
  const nextArgs = { ...tool.args };
  delete nextArgs.command;
  delete nextArgs.CommandLine;
  delete nextArgs.commandLine;
  delete nextArgs.cmd;
  if (patchEdits.length > 0 || existingEdits.length > 0) {
    nextArgs.edits = [...existingEdits, ...patchEdits];
  } else if (host === 'codex') {
    nextArgs.edits = [];
  }
  return { toolName: tool.toolName, args: nextArgs };
}

function isFileWriteToolName(toolName) {
  if (!toolName) return false;
  return (
    /^(?:Edit|MultiEdit|Write|NotebookEdit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|delete_file|remove_file|move_file|rename_file|patch|apply_patch)$/i.test(
      toolName,
    ) || /apply_edits$/i.test(toolName)
  );
}

const WRITE_PATH_KEYS = ['file_path', 'filePath', 'path', 'Path', 'TargetFile', 'target_file', 'notebook_path', 'notebookPath'];
// move/rename/delete tools name both ends; every end must be scope-checked.
// Edit tools reuse names like Target for replacement text, so scope these keys.
const MOVE_PATH_KEYS = ['source', 'Source', 'old_path', 'oldPath', 'destination', 'Destination', 'new_path', 'newPath', 'target'];

function extractTargetWritePaths(args, baseDir, toolName = '') {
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

function splitShellSegments(cmdText) {
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmdText.length; i++) {
    const ch = cmdText[i];
    const next = cmdText[i + 1];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote !== "'" && i + 1 < cmdText.length) {
        cur += cmdText[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmdText.length) {
      cur += ch + cmdText[++i];
      continue;
    }
    if (ch === '>' && next === '|') {
      cur += '>|';
      i++;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    // A lone & backgrounds the left side (or is the PowerShell call operator);
    // 2>&1, >&2 and &>file stay redirections.
    if (ch === '&' && !/[<>]$/.test(cur) && next !== '>') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\n' || ch === '\r' || ch === '(' || ch === ')') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellWords(segment) {
  const words = [];
  let cur = '';
  let hasToken = false;
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      hasToken = true;
      if (ch === '\\' && quote === '"' && i + 1 < segment.length && (segment[i + 1] === '"' || segment[i + 1] === '\\')) {
        cur += segment[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        words.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length && /[\s"'\\]/.test(segment[i + 1])) {
      cur += segment[++i];
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) words.push(cur);
  return words;
}

const WINDOWS_PATH_PREFIX_RE = /^(?:[A-Za-z]:\\|\\\\|\.\.?\\)/;
const WINDOWS_EXE_PATH_RE = /\\[^\\]+\.(?:exe|cmd|bat|ps1|mjs|js|cjs|py|sh)$/i;

// Unescape POSIX single-character backslash escapes on command/subcommand/flag
// tokens while preserving Windows drive, UNC, and relative file paths.
function unescapePosixToken(tok) {
  if (!tok || !tok.includes('\\')) return tok;
  if (WINDOWS_PATH_PREFIX_RE.test(tok)) return tok;
  return tok.replace(/\\(.)/g, '$1');
}

function resolveCommandName(tok) {
  if (!tok) return '';
  const norm = WINDOWS_PATH_PREFIX_RE.test(tok) || WINDOWS_EXE_PATH_RE.test(tok) ? tok : unescapePosixToken(tok);
  return path.basename(norm).toLowerCase().replace(/\.exe$/, '');
}

function normalizeFlagToken(tok) {
  if (!tok || !tok.includes('\\')) return tok;
  if (WINDOWS_PATH_PREFIX_RE.test(tok)) return tok;
  const eq = tok.indexOf('=');
  if (eq > 0) {
    const lhs = tok.slice(0, eq);
    if (/^(?:\\[-+]|[-+])/.test(lhs)) return `${lhs.replace(/\\(.)/g, '$1')}${tok.slice(eq)}`;
    return tok;
  }
  if (/^-[CD](?:[A-Za-z]:|\.\.?\\|[^\\]+\\)/.test(tok)) return tok;
  if (/^(?:\\[-+]|[-+])/.test(tok)) return tok.replace(/\\(.)/g, '$1');
  return tok;
}

const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

const GIT_MERGE_VALUE_FLAGS = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-s',
  '--strategy',
  '-X',
  '--strategy-option',
  '--cleanup',
  '--into-name',
]);

function extractGitMergeRefs(subArgs) {
  const refs = [];
  for (let j = 0; j < subArgs.length; j++) {
    const t = normalizeFlagToken(subArgs[j]);
    if (t === '--') {
      for (let k = j + 1; k < subArgs.length; k++) {
        if (subArgs[k]) refs.push(subArgs[k]);
      }
      break;
    }
    if (GIT_MERGE_VALUE_FLAGS.has(t)) {
      j++;
      continue;
    }
    if (/^-(?:m|F|s|X).+/.test(t) || t.startsWith('-')) {
      continue;
    }
    refs.push(t);
  }
  return refs;
}

const GIT_SUB_VALUE_FLAGS = {
  commit: new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--fixup',
    '--squash', '--author', '--date', '-t', '--template', '--cleanup', '--trailer', '--pathspec-from-file']),
  push: new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']),
  merge: GIT_MERGE_VALUE_FLAGS,
  stash: new Set(['-m', '--message', '--pathspec-from-file']),
  clean: new Set(['-e', '--exclude']),
  apply: new Set(['--exclude', '--include', '--directory', '--whitespace']),
};

// Split git subcommand argv into flags and operands. Short clusters (-am)
// end at the first value flag; git's unique long-option prefixes (--mess)
// of value flags also consume a value, so they cannot smuggle a flag in.
function parseGitSubArgs(subArgs, valueFlags) {
  const flags = new Set();
  const positionals = [];
  for (let j = 0; j < subArgs.length; j++) {
    const t = normalizeFlagToken(subArgs[j]);
    if (t === '--') {
      positionals.push(...subArgs.slice(j + 1));
      break;
    }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq === -1 ? t : t.slice(0, eq);
      flags.add(name);
      if (eq === -1 && (valueFlags.has(name) ||
          (name.length >= 4 && [...valueFlags].some((f) => f.startsWith('--') && f.startsWith(name))))) {
        j++;
      }
      continue;
    }
    if (t.startsWith('-') && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const f = `-${t[k]}`;
        flags.add(f);
        if (valueFlags.has(f)) {
          if (k === t.length - 1) j++;
          break;
        }
      }
      continue;
    }
    positionals.push(t);
  }
  return { flags, positionals };
}

const MUTATING_SHELL_EXE_RE =
  /^(?:rm|del|erase|rmdir|mv|move|cp|copy|tee|touch|mkdir|md|patch|install|truncate|dd|chmod|chown|ln|mklink|set-content|add-content|clear-content|out-file|remove-item|new-item|rename-item|move-item|copy-item|set-itemproperty)$/i;

const GIT_MUTATING_SUBCOMMANDS = new Set([
  'apply',
  'reset',
  'rebase',
  'checkout',
  'switch',
  'restore',
  'cherry-pick',
  'clean',
  'revert',
  'am',
  'add',
  'rm',
  'mv',
  'pull',
]);

const POSIX_WRAPPER_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
// Group braces and control keywords precede the command they run.
const SHELL_PREFIX_WORDS = new Set(['{', '}', '!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until']);
const MAX_WRAPPER_DEPTH = 4;

function hasOutputFileRedirect(seg) {
  const unquoted = seg.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
  const re = /(?<![<>=!-])(?:[0-9]+|&)?(?:>>|>\||>(?!=)(?!&[0-9-]))\s*([^\s;&|]+)/g;
  let m;
  while ((m = re.exec(unquoted)) !== null) {
    const target = m[1].trim().toLowerCase();
    if (target === '/dev/null' || target === 'nul' || target === '\\\\.\\nul') continue;
    return true;
  }
  return false;
}

// E33: file operands a segment touches, so protected paths (the active
// contract, secret files) can be fenced. Over-approximates on purpose.
const DESTRUCTIVE_SHELL_EXE_RE = /^(?:rm|del|erase|rmdir|mv|move|remove-item|move-item|rename-item)$/i;
const COPY_SHELL_EXE_RE = /^(?:cp|copy|copy-item|install|ln|mklink|rsync)$/i;
const NON_PATH_ARG_EXES = new Set(['echo', 'printf', 'write-output', 'write-host', 'sp', 'git']);
const INLINE_CODE_EXES = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'perl', 'ruby', 'php']);
const INLINE_WRITE_API_RE =
  /(?:write|append|rename|unlink|rmdir|rmSync|rmtree|\brm\b|copy|cpSync|truncate|replace|move|symlink|createWriteStream|dump|reviseContract|Set-Content|Out-File)|['"][wa]\+?['"]|['"]r\+['"]/i;
const GIT_FILE_WRITE_SUBCOMMANDS = new Set(['checkout', 'restore', 'rm', 'mv', 'reset', 'clean', 'apply']);
const SEARCH_EXES = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ack', 'ag']);

function unescapeRefPath(raw) {
  const s = String(raw || '');
  if (!s.includes('\\')) return s;
  // Preserve Windows drive paths and obvious subdir paths unless escaping a dotfile/contract char.
  if (/^[A-Za-z]:\\/.test(s)) return s;
  if (/\.stackpowers\\(?:contract\.json)/i.test(s)) return s;
  return s.replace(/\\([A-Za-z0-9._-])/g, '$1');
}

function extractRedirectRefs(seg) {
  const quoted = [];
  const masked = seg.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (m) => {
    quoted.push(m.slice(1, -1));
    return `\u0000${quoted.length - 1}\u0000`;
  });
  const re = /(?<![<>=!-])(?:[0-9]+|&)?(>>|>\||>(?!=)(?!&[0-9-])|<(?![<(]))\s*([^\s;&|<>]+)/g;
  const refs = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    const target = m[2].replace(/\u0000(\d+)\u0000/g, (_, i) => quoted[Number(i)]);
    const lower = target.toLowerCase();
    if (!target || lower === '/dev/null' || lower === 'nul' || lower === '\\\\.\\nul') continue;
    refs.push({ target, write: m[1] !== '<' });
  }
  return refs;
}

function inlineCodeLiterals(code) {
  // Collapse adjacent quoted string literals like '.stack'+'powers' before scanning paths.
  const folded = String(code || '').replace(/(['"])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g, '$1$2$4$1');
  const out = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let m;
  while ((m = re.exec(folded)) !== null) {
    if (m[2] && !/\s/.test(m[2])) out.push(m[2]);
  }
  return out;
}

const SELF_APPROVER_RE = /^(?:self|agent|assistant|bot|ai|auto|llm|claude|codex|agy|gemini|model)$/i;

// `sp contract revise --approved-by <actor>` is the only sanctioned contract
// mutation channel; recognize it (direct or via node/bun/deno bin/sp.mjs).
export function parseContractRevise(exe, rest) {
  let args = rest;
  if (exe === 'node' || exe === 'nodejs' || exe === 'bun' || exe === 'deno') {
    const scriptIdx = rest.findIndex((t) => !t.startsWith('-'));
    if (scriptIdx < 0 || !/(?:^|[\\/])sp\.mjs$/i.test(rest[scriptIdx])) return null;
    args = rest.slice(scriptIdx + 1);
  } else if (exe !== 'sp') {
    return null;
  }
  const flagValue = (names) => {
    for (let i = 0; i < args.length; i++) {
      const m = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
      if (!m || !names.includes(m[1])) continue;
      const value = m[2] !== undefined ? m[2] : args[i + 1];
      if (typeof value === 'string' && value.trim() && !value.startsWith('-')) return value.trim();
    }
    return null;
  };
  if (!args.some((t, i) => t === 'contract' && args[i + 1] === 'revise')) return null;
  const approver = flagValue(['approved-by', 'approve-by']);
  return {
    approved: Boolean(approver && !SELF_APPROVER_RE.test(approver)),
    contract: flagValue(['contract']),
    repo: flagValue(['repo']),
  };
}

function collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs }) {
  const push = (raw, write, destructive = false) => {
    if (typeof raw !== 'string' || !raw.trim() || /\s/.test(raw)) return;
    const cleaned = unescapeRefPath(raw.trim());
    fileRefs.push({ path: path.resolve(segDir, cleaned), write, destructive });
  };
  const revise = parseContractRevise(exe, rest);
  if (revise) {
    // An unapproved or self-approved revise is a contract write outside the audit channel.
    if (!revise.approved) push(revise.contract || path.join(revise.repo || '.', '.stackpowers', 'contract.json'), true);
    return;
  }
  if (INLINE_CODE_EXES.has(exe)) {
    for (const tok of rest) {
      if (!/\s/.test(tok) && !/['"`]/.test(tok)) continue;
      const writes = INLINE_WRITE_API_RE.test(tok);
      const folded = tok.replace(/(['"])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g, '$1$2$4$1');
      for (const lit of inlineCodeLiterals(tok)) push(lit, writes);
      if (writes && /\.stackpowers/.test(folded) && /contract\.json/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true);
      }
      if (writes && /rmtree|rmdir|rmSync/i.test(folded) && /\.stackpowers/.test(folded)) {
        push('.stackpowers', true, true);
      }
    }
  }
  if (exe === 'find' && rest.some((t) => /^-(?:delete|exec|execdir)$/i.test(t))) {
    const targetDirs = rest.filter((t) => !t.startsWith('-') && t !== ';');
    for (const d of targetDirs) push(d, true, true);
    return;
  }
  if (NON_PATH_ARG_EXES.has(exe)) return;
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === '--') continue;
    if (exe === 'dd' && /^(?:if|of)=/.test(tok)) {
      push(tok.slice(3), tok.startsWith('of='));
      continue;
    }
    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=');
      if (eq > 0) push(tok.slice(eq + 1), segMutating);
      continue;
    }
    positionals.push({ tok, prev: rest[i - 1] || '' });
  }
  const isSearch = SEARCH_EXES.has(exe);
  const isCopy = COPY_SHELL_EXE_RE.test(exe);
  const destructive = DESTRUCTIVE_SHELL_EXE_RE.test(exe);
  positionals.forEach(({ tok, prev }, idx) => {
    // Skip the pattern argument for grep/rg so `grep .env README.md` does not false-positive.
    if (isSearch && idx === 0 && positionals.length > 1) return;
    const isDest = idx === positionals.length - 1 || /^-(?:destination|target|t)$/i.test(prev) || prev === '--target-directory';
    push(tok, isCopy ? isDest : segMutating, destructive);
  });
}

function hasInPlaceEditFlag(rest, allowLongInPlace = false) {
  for (const raw of rest) {
    const t = normalizeFlagToken(raw);
    if (t === '--') break;
    if (allowLongInPlace && /^--in-place(?:=|$)/.test(t)) return true;
    if (/^-[a-zA-Z]*i/.test(t) && !t.startsWith('--')) return true;
  }
  return false;
}

// Launchers that run their trailing argv as the real command, with the
// options that consume a separate value word.
const COMMAND_WRAPPER_VALUE_FLAGS = new Map([
  ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
  ['command', new Set()],
  ['builtin', new Set()],
  ['exec', new Set(['-a'])],
  ['nohup', new Set()],
  ['nice', new Set(['-n', '--adjustment'])],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
  ['timeout', new Set(['-s', '--signal', '-k', '--kill-after'])],
  ['doas', new Set(['-u', '-C'])],
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt', '-C', '--close-from',
    '-D', '--chdir', '-r', '--role', '-t', '--type', '-U', '--other-user', '-T', '--command-timeout'])],
  ['xargs', new Set(['-I', '-n', '--max-args', '-P', '--max-procs', '-d', '--delimiter', '-E', '-L',
    '--max-lines', '-s', '--max-chars', '-a', '--arg-file'])],
]);

// Returns the index of the real command word, any wrapper chdir targets, and
// splitString when `env -S` packs the command into one word.
const SUDO_SHORT_VALUE_FLAGS = new Set(['u', 'g', 'h', 'p', 'C', 'r', 't', 'U', 'T']);

function skipCommandPrefixes(tokens) {
  let idx = 0;
  const chdirs = [];
  while (idx < tokens.length) {
    const tok = tokens[idx];
    const unescTok = unescapePosixToken(tok);
    if (tok === '&' || SHELL_PREFIX_WORDS.has(unescTok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const name = resolveCommandName(tok);
    const valueFlags = COMMAND_WRAPPER_VALUE_FLAGS.get(name);
    if (!valueFlags) break;
    idx++;
    while (idx < tokens.length) {
      const t = normalizeFlagToken(tokens[idx]);
      if (t === '--') {
        idx++;
        break;
      }
      if (name === 'env' && t === '-') {
        idx++;
        continue;
      }
      if (!t.startsWith('-') || t === '-') break;
      // `command -v/-V` only looks the name up.
      if (name === 'command' && /^-[a-zA-Z]*[vV]/.test(t)) return { idx: tokens.length, splitString: null, chdirs };
      if (name === 'env') {
        if (t === '--chdir' && tokens[idx + 1]) {
          chdirs.push(tokens[idx + 1]);
          idx += 2;
          continue;
        }
        if (t.startsWith('--chdir=')) {
          const val = t.slice('--chdir='.length);
          if (val) chdirs.push(val);
          idx++;
          continue;
        }
        if (t === '--split-string' || t.startsWith('--split-string=')) {
          const attached = t.startsWith('--split-string=') ? t.slice('--split-string='.length) : '';
          return { idx: tokens.length, splitString: [attached, ...tokens.slice(idx + 1)].filter(Boolean).join(' '), chdirs };
        }
        if (!t.startsWith('--') && t.length > 1) {
          let consumed = false;
          for (let k = 1; k < t.length; k++) {
            const ch = t[k];
            if (ch === 'S') {
              const attached = t.slice(k + 1);
              return { idx: tokens.length, splitString: [attached, ...tokens.slice(idx + 1)].filter(Boolean).join(' '), chdirs };
            }
            if (ch === 'C') {
              const attached = t.slice(k + 1);
              if (attached) {
                chdirs.push(attached);
                idx++;
              } else {
                if (tokens[idx + 1]) chdirs.push(tokens[idx + 1]);
                idx += 2;
              }
              consumed = true;
              break;
            }
            if (ch === 'u') {
              idx += k === t.length - 1 ? 2 : 1;
              consumed = true;
              break;
            }
          }
          if (consumed) continue;
          idx++;
          continue;
        }
      }
      if (name === 'sudo') {
        if (t === '--chdir' && tokens[idx + 1]) {
          chdirs.push(tokens[idx + 1]);
          idx += 2;
          continue;
        }
        if (t.startsWith('--chdir=')) {
          const val = t.slice('--chdir='.length);
          if (val) chdirs.push(val);
          idx++;
          continue;
        }
        if (!t.startsWith('--') && t.length > 1) {
          let consumed = false;
          for (let k = 1; k < t.length; k++) {
            const ch = t[k];
            if (ch === 'D') {
              const attached = t.slice(k + 1);
              if (attached) {
                chdirs.push(attached);
                idx++;
              } else {
                if (tokens[idx + 1]) chdirs.push(tokens[idx + 1]);
                idx += 2;
              }
              consumed = true;
              break;
            }
            if (SUDO_SHORT_VALUE_FLAGS.has(ch)) {
              idx += k === t.length - 1 ? 2 : 1;
              consumed = true;
              break;
            }
          }
          if (consumed) continue;
          idx++;
          continue;
        }
      }
      idx++;
      if (valueFlags.has(t)) idx++;
    }
    if (name === 'timeout' && idx < tokens.length) idx++;
  }
  return { idx, splitString: null, chdirs };
}

function scanPosixShortCluster(tok) {
  if (!/^[-+][a-zA-Z]+$/.test(tok)) return null;
  let hasC = false;
  let takesValue = false;
  for (let i = 1; i < tok.length; i++) {
    const ch = tok[i];
    if (ch === 'o' || ch === 'O') {
      takesValue = i === tok.length - 1;
      break;
    }
    if (ch === 'c' && tok[0] === '-') hasC = true;
  }
  return { hasC, takesValue };
}

function extractWrappedShellCommand(exe, rest) {
  if (POSIX_WRAPPER_SHELLS.has(exe)) {
    for (let j = 0; j < rest.length; j++) {
      const t = normalizeFlagToken(rest[j]);
      if (t === '--') break;
      const cluster = scanPosixShortCluster(t);
      if (!cluster) continue;
      if (cluster.hasC) {
        // Options may follow -c; the command string is the first operand.
        let k = j + (cluster.takesValue ? 2 : 1);
        while (k < rest.length) {
          const o = normalizeFlagToken(rest[k]);
          if (o === '--') {
            k++;
            break;
          }
          const post = scanPosixShortCluster(o);
          if (!post) break;
          k += post.takesValue ? 2 : 1;
        }
        return { inner: rest[k] ?? '', opaque: false };
      }
      if (cluster.takesValue) j++;
    }
    return null;
  }
  if (exe === 'cmd') {
    for (let j = 0; j < rest.length; j++) {
      const t = rest[j];
      if (!t.startsWith('/')) continue;
      const glued = /\/[ck](.*)$/i.exec(t);
      if (glued) {
        const tail = [glued[1], ...rest.slice(j + 1)].filter((s) => s.length > 0);
        return { inner: tail.length === 1 ? tail[0] : tail.join(' '), opaque: false };
      }
    }
    return null;
  }
  if (exe === 'pwsh' || exe === 'powershell') {
    for (let j = 0; j < rest.length; j++) {
      const t = normalizeFlagToken(rest[j]);
      if (!t.startsWith('-') || t.length < 2) continue;
      const opt = t.slice(1).toLowerCase();
      if (opt === 'ec' || 'encodedcommand'.startsWith(opt)) {
        return { inner: null, opaque: true };
      }
      if (opt === 'cmd' || opt === 'cwa' || 'commandwithargs'.startsWith(opt)) {
        const tail = rest.slice(j + 1);
        return { inner: tail.length === 1 ? tail[0] : tail.join(' '), opaque: false };
      }
    }
    return null;
  }
  return null;
}

// $(...), backticks and <(...)/>(...) run their contents even inside double
// quotes. Lift them out as nested commands and leave a placeholder word.
function extractCommandSubstitutions(cmdText) {
  const inner = [];
  let text = '';
  let quote = null;
  for (let i = 0; i < cmdText.length; i++) {
    const ch = cmdText[i];
    if (quote === "'") {
      text += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && i + 1 < cmdText.length) {
      text += ch + cmdText[++i];
      continue;
    }
    if (ch === '"') {
      quote = quote ? null : '"';
      text += ch;
      continue;
    }
    if (!quote && ch === "'") {
      quote = "'";
      text += ch;
      continue;
    }
    if (cmdText[i + 1] === '(' && (ch === '$' || (!quote && (ch === '<' || ch === '>')))) {
      let depth = 0;
      let q = null;
      let j = i + 1;
      for (; j < cmdText.length; j++) {
        const c = cmdText[j];
        if (q) {
          if (c === '\\' && q === '"') j++;
          else if (c === q) q = null;
          continue;
        }
        if (c === '\\') {
          j++;
        } else if (c === '"' || c === "'") {
          q = c;
        } else if (c === '(') {
          depth++;
        } else if (c === ')' && --depth === 0) {
          break;
        }
      }
      inner.push(cmdText.slice(i + 2, j));
      text += '_';
      i = j;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      while (j < cmdText.length && cmdText[j] !== '`') j += cmdText[j] === '\\' ? 2 : 1;
      inner.push(cmdText.slice(i + 1, j));
      text += '_';
      i = j;
      continue;
    }
    text += ch;
  }
  return { text, inner: inner.filter((c) => c.trim()) };
}

export function analyzeShellCommands(commandEntries, depth = 0) {
  const actions = [];
  const candidateDirs = new Set();
  const fileRefs = [];
  let hasShellMutation = false;

  for (const entry of commandEntries) {
    let curDir = path.resolve(entry.cwd);
    candidateDirs.add(curDir);

    const substituted = extractCommandSubstitutions(entry.command);
    if (substituted.inner.length > 0) {
      if (depth >= MAX_WRAPPER_DEPTH) {
        hasShellMutation = true;
      } else {
        const nested = analyzeShellCommands(substituted.inner.map((command) => ({ command, cwd: curDir })), depth + 1);
        actions.push(...nested.actions);
        fileRefs.push(...nested.fileRefs);
        for (const d of nested.candidateDirs) candidateDirs.add(d);
        if (nested.hasShellMutation) hasShellMutation = true;
      }
    }

    for (const seg of splitShellSegments(substituted.text)) {
      if (hasOutputFileRedirect(seg)) {
        hasShellMutation = true;
      }
      const rawTokens = tokenizeShellWords(seg);
      const prefix = skipCommandPrefixes(rawTokens);
      let segDir = curDir;
      for (const hop of prefix.chdirs) {
        segDir = path.resolve(segDir, hop);
        candidateDirs.add(segDir);
      }
      for (const r of extractRedirectRefs(seg)) {
        fileRefs.push({ path: path.resolve(segDir, unescapeRefPath(r.target)), write: r.write, destructive: false });
      }
      const idx = prefix.idx;
      if (prefix.splitString === null && idx >= rawTokens.length) continue;

      const exe = prefix.splitString !== null ? 'env' : resolveCommandName(rawTokens[idx]);
      const rest = rawTokens.slice(idx + 1);

      const wrapped = prefix.splitString !== null ? { inner: prefix.splitString, opaque: false } : extractWrappedShellCommand(exe, rest);
      if (wrapped) {
        if (wrapped.opaque || depth >= MAX_WRAPPER_DEPTH) {
          hasShellMutation = true;
        } else if (wrapped.inner && wrapped.inner.trim()) {
          const nested = analyzeShellCommands([{ command: wrapped.inner, cwd: segDir }], depth + 1);
          actions.push(...nested.actions);
          fileRefs.push(...nested.fileRefs);
          for (const d of nested.candidateDirs) candidateDirs.add(d);
          if (nested.hasShellMutation) hasShellMutation = true;
        }
        continue;
      }

      if (exe === 'cd' || exe === 'chdir' || exe === 'set-location' || exe === 'push-location' || exe === 'sl') {
        let dirArg = null;
        for (let j = 0; j < rest.length; j++) {
          const t = rest[j];
          if (t === '/d' || t === '/D') continue;
          if (/^-(?:Path|LiteralPath)$/i.test(t) && rest[j + 1]) {
            dirArg = rest[++j];
            break;
          }
          if (!t.startsWith('-')) {
            dirArg = t;
            break;
          }
        }
        if (dirArg) {
          curDir = path.resolve(segDir, dirArg);
          candidateDirs.add(curDir);
        }
        continue;
      }

      const segMutating =
        MUTATING_SHELL_EXE_RE.test(exe) ||
        (exe === 'sed' && hasInPlaceEditFlag(rest, true)) ||
        (exe === 'perl' && hasInPlaceEditFlag(rest, false));
      if (segMutating) {
        hasShellMutation = true;
      }
      collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs });

      if (exe === 'git') {
        let gitCwd = segDir;
        let gitDir = segDir;
        let sub = null;
        let subIdx = -1;
        const recordGitDir = (val) => {
          const resolved = path.resolve(gitCwd, val);
          const target = path.basename(resolved) === '.git' ? path.dirname(resolved) : resolved;
          candidateDirs.add(resolved);
          candidateDirs.add(target);
          gitDir = target;
        };
        for (let j = 0; j < rest.length; j++) {
          const t = normalizeFlagToken(rest[j]);
          if (GIT_VALUE_GLOBAL_FLAGS.has(t)) {
            const val = rest[++j];
            if (t === '-C' && val) {
              gitCwd = path.resolve(gitCwd, val);
              gitDir = gitCwd;
              candidateDirs.add(gitDir);
            } else if (t === '--work-tree' && val) {
              gitDir = path.resolve(gitCwd, val);
              candidateDirs.add(gitDir);
            } else if (t === '--git-dir' && val) {
              recordGitDir(val);
            }
            continue;
          }
          if (t.startsWith('-C') && t.length > 2) {
            gitCwd = path.resolve(gitCwd, t.slice(2));
            gitDir = gitCwd;
            candidateDirs.add(gitDir);
            continue;
          }
          if (t.startsWith('--work-tree=')) {
            gitDir = path.resolve(gitCwd, t.slice('--work-tree='.length));
            candidateDirs.add(gitDir);
            continue;
          }
          if (t.startsWith('--git-dir=')) {
            const val = t.slice('--git-dir='.length);
            if (val) recordGitDir(val);
            continue;
          }
          if (t.startsWith('-')) continue;
          sub = unescapePosixToken(t).toLowerCase();
          subIdx = j;
          break;
        }
        const subArgs = subIdx >= 0 ? rest.slice(subIdx + 1) : [];
        // Option values (-m "--abort", -o --dry-run) are never flags.
        const { flags, positionals } = parseGitSubArgs(subArgs, GIT_SUB_VALUE_FLAGS[sub] || new Set());
        for (const p of positionals) {
          if (typeof p !== 'string' || !p.trim() || /\s/.test(p)) continue;
          const rawPos = p.trim();
          const refPath = sub === 'show' && rawPos.includes(':') && !/^[A-Za-z]:[\\/]/.test(rawPos)
            ? rawPos.slice(rawPos.indexOf(':') + 1)
            : rawPos;
          if (!refPath) continue;
          fileRefs.push({
            path: path.resolve(gitCwd, unescapeRefPath(refPath)),
            write: GIT_FILE_WRITE_SUBCOMMANDS.has(sub),
            destructive: sub === 'rm' || sub === 'mv' || sub === 'clean',
          });
        }
        if (sub === 'reset' && flags.has('--hard')) {
          fileRefs.push({
            path: path.resolve(gitCwd, '.stackpowers', 'contract.json'),
            write: true,
            destructive: true,
            synthetic: true,
          });
        }
        if (flags.has('--help') || flags.has('-h')) continue;
        if (sub === 'commit' && !flags.has('--dry-run')) {
          actions.push({ kind: 'commit', dir: gitDir });
          hasShellMutation = true;
        } else if (sub === 'push' && !flags.has('--dry-run') && !flags.has('-n')) {
          actions.push({ kind: 'push', dir: gitDir });
          hasShellMutation = true;
        } else if (
          sub === 'merge' &&
          !flags.has('--abort') &&
          !flags.has('--quit') &&
          !flags.has('--continue')
        ) {
          actions.push({ kind: 'merge', source: 'git', dir: gitDir, refs: extractGitMergeRefs(subArgs) });
          hasShellMutation = true;
        } else if (sub === 'stash') {
          const firstNonFlag = positionals[0]?.toLowerCase() || '';
          if (firstNonFlag !== 'list' && firstNonFlag !== 'show') {
            hasShellMutation = true;
          }
        } else if (sub && GIT_MUTATING_SUBCOMMANDS.has(sub)) {
          if (sub === 'clean' && (flags.has('-n') || flags.has('--dry-run'))) {
            continue;
          }
          if (sub === 'apply' && flags.has('--check')) {
            continue;
          }
          hasShellMutation = true;
        }
        continue;
      }

      if (exe === 'gh' || exe === 'glab') {
        const nonFlags = [];
        for (let j = 0; j < rest.length; j++) {
          const t = normalizeFlagToken(rest[j]);
          if ((t === '-R' || t === '--repo' || t === '--hostname') && rest[j + 1]) {
            j++;
            continue;
          }
          if (t.startsWith('-')) continue;
          nonFlags.push(unescapePosixToken(t).toLowerCase());
          if (nonFlags.length >= 2) break;
        }
        if ((exe === 'gh' && nonFlags[0] === 'pr' && nonFlags[1] === 'merge') ||
            (exe === 'glab' && nonFlags[0] === 'mr' && nonFlags[1] === 'merge')) {
          actions.push({ kind: 'merge', source: exe, dir: segDir, refs: [] });
          hasShellMutation = true;
        }
      }
    }
  }

  return { actions, candidateDirs: [...candidateDirs], hasShellMutation, fileRefs };
}

function parseEventFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--event=')) return argv[i].slice('--event='.length);
  }
  return null;
}

function resolveReceiptBaseDir(receiptPath, fallbackRepoDir) {
  if (!receiptPath) return fallbackRepoDir;
  const norm = path.resolve(receiptPath);
  const marker = `${path.sep}.stackpowers${path.sep}`;
  const idx = norm.lastIndexOf(marker);
  if (idx > 0) {
    return norm.slice(0, idx);
  }
  return fallbackRepoDir;
}

const DAG_MERGEABLE_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);
const DAG_REMAINING_WAVE_STATES = new Set(['PENDING', 'READY', 'RUNNING', 'BLOCKED', 'NEEDS_DECISION']);

function isCommitAncestor(repoDir, ancestorSha, descendantRef) {
  if (!repoDir || typeof ancestorSha !== 'string' || typeof descendantRef !== 'string') return false;
  const anc = ancestorSha.trim();
  const desc = descendantRef.trim();
  if (!anc || !desc || anc.startsWith('-') || desc.startsWith('-')) return false;
  try {
    execFileSync('git', ['-C', path.resolve(repoDir), 'merge-base', '--is-ancestor', `${anc}^{commit}`, `${desc}^{commit}`], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 3000,
      shell: false,
    });
    return true;
  } catch {
    return false;
  }
}

function extractDeclaredVerifierRelPath(nodeContract, receipt, baseDir) {
  const rawDriver = typeof nodeContract?.verification?.driver === 'string' ? nodeContract.verification.driver.trim() : '';
  let candidate = null;
  if (rawDriver) {
    const testFile = /^node\s+--test\s+((?!-)[\w./\\:-]+)$/.exec(rawDriver)?.[1];
    const invocation = /^(node|python3?|go run|sh|pwsh)\s+((?!-)\S+)(?:\s+(.+))?$/.exec(rawDriver);
    candidate = testFile || invocation?.[2] || (!/\s/.test(rawDriver) || path.isAbsolute(rawDriver) ? rawDriver : null);
  }
  if (!candidate && typeof receipt?.verifier?.path === 'string' && receipt.verifier.path.trim()) {
    candidate = receipt.verifier.path.trim();
  }
  if (!candidate) return null;
  const resolvedBase = path.resolve(baseDir);
  const resolvedSource = path.resolve(resolvedBase, candidate);
  const rel = path.relative(resolvedBase, resolvedSource);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.replace(/\\/g, '/');
}

function resolveGitBlobSha(repoDir, refExpr, relPath) {
  if (!repoDir || !refExpr || !relPath || refExpr.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'ls-tree', refExpr, '--', relPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    const m = /^100(?:644|755) blob ([0-9a-f]{40,64})\t/.exec(out);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function resolveDagVerifierRef({ repoRoot, wtDir, baseDir, nodeContract, receipt, candidateSha, mergedIntoTrunk = false }) {
  if (wtDir || !candidateSha || typeof candidateSha !== 'string') return null;
  const cleanSha = candidateSha.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(cleanSha)) return null;
  if (mergedIntoTrunk) return cleanSha;
  const effectiveBase = baseDir || repoRoot;
  const relPath = extractDeclaredVerifierRelPath(nodeContract, receipt, effectiveBase);
  if (!relPath) return null;
  let gitRoot = path.resolve(repoRoot);
  try {
    const top = execFileSync('git', ['-C', gitRoot, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    if (top) gitRoot = path.resolve(top);
  } catch {
    return null;
  }
  const realGitRoot = (() => {
    try { return fs.realpathSync.native(gitRoot); } catch { return gitRoot; }
  })();
  const realBase = (() => {
    try { return fs.realpathSync.native(path.resolve(effectiveBase)); } catch { return path.resolve(effectiveBase); }
  })();
  const relBase = path.relative(realGitRoot, realBase);
  if (relBase.startsWith('..') || path.isAbsolute(relBase)) return null;
  const relFromGit = relBase ? path.posix.join(relBase.replace(/\\/g, '/'), relPath) : relPath;
  let mergeBase = null;
  try {
    mergeBase = execFileSync('git', ['-C', gitRoot, 'merge-base', 'HEAD', cleanSha], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
  } catch {
    return cleanSha;
  }
  const blobBranch = resolveGitBlobSha(gitRoot, cleanSha, relFromGit);
  const blobBase = mergeBase ? resolveGitBlobSha(gitRoot, mergeBase, relFromGit) : null;
  // If the branch added, modified, or deleted the verifier relative to merge-base, verify the branch tree directly.
  if (blobBranch !== blobBase) return cleanSha;
  return null;
}

async function isDagWaveBoundaryStopAllowed(repoRoot, contract) {
  const graph = loadTaskGraphSafe(repoRoot);
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return false;
  }
  if (graph.hold?.active === true) {
    return true;
  }

  const completedNodes = [];
  const remainingNodes = [];
  for (const node of graph.nodes) {
    const st = node?.state;
    if (DAG_MERGEABLE_STATES.has(st)) {
      completedNodes.push(node);
    } else if (DAG_REMAINING_WAVE_STATES.has(st)) {
      remainingNodes.push(node);
    } else {
      return false;
    }
  }

  if (completedNodes.length === 0 || remainingNodes.length === 0) {
    return false;
  }

  const { checkFreshness, probeRepoCleanliness, resolveContractOwners, validateReceipt } = await import(
    '../tools/lib/evidence.mjs'
  );
  if (probeRepoCleanliness(repoRoot).dirty) {
    return false;
  }

  const trunkRef =
    typeof graph.integration_branch === 'string' && graph.integration_branch.trim()
      ? graph.integration_branch.trim()
      : 'HEAD';

  for (const node of completedNodes) {
    if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) {
      return false;
    }
    const ctx = resolveDagNodeContext(node, repoRoot, contract);
    if (!ctx.receipt || ctx.receipt.verdict !== 'PASS') {
      return false;
    }
    const val = validateReceipt(ctx.receipt, { baseDir: ctx.receiptBaseDir });
    if (!val.valid) {
      return false;
    }
    const receiptSha = typeof ctx.receipt?.artifact?.identity === 'string' ? ctx.receipt.artifact.identity.trim() : '';
    if (!/^[0-9a-f]{7,64}$/i.test(receiptSha)) {
      return false;
    }
    const branch = typeof node.branch === 'string' ? node.branch.trim() : '';
    const branchSha = branch ? resolveGitCommitSha(ctx.wtDir || repoRoot, `refs/heads/${branch}`) : null;
    const matchesBranch = Boolean(branchSha && receiptSha === branchSha);
    const mergedIntoTrunk =
      isCommitAncestor(repoRoot, receiptSha, trunkRef) ||
      (trunkRef !== 'HEAD' && isCommitAncestor(repoRoot, receiptSha, 'HEAD'));
    if (!matchesBranch && !mergedIntoTrunk) {
      return false;
    }
    const nodeOwner = typeof node.owner === 'string' && node.owner.trim() ? node.owner.trim() : null;
    const nodeOwnerHistory = Array.isArray(node.owner_history)
      ? node.owner_history.map((o) => (typeof o === 'string' && o.trim() ? o.trim() : null)).filter(Boolean)
      : [];
    const effectiveHeadSha = matchesBranch ? branchSha : receiptSha;
    const effectiveVerifierBase = ctx.wtDir || ctx.receiptBaseDir || repoRoot;
    const verifierRef = resolveDagVerifierRef({
      repoRoot,
      wtDir: ctx.wtDir,
      baseDir: effectiveVerifierBase,
      nodeContract: ctx.nodeContract,
      receipt: ctx.receipt,
      candidateSha: effectiveHeadSha,
      mergedIntoTrunk,
    });
    const freshness = checkFreshness({
      receipt: ctx.receipt,
      contract: ctx.nodeContract,
      repoDir: ctx.wtDir || repoRoot,
      verifierBaseDir: effectiveVerifierBase,
      verifierRef,
      headSha: effectiveHeadSha,
      owner: nodeOwner,
      ownerHistory: nodeOwnerHistory,
    });
    if (!freshness.fresh) {
      return false;
    }
    const independentRequired =
      typeof ctx.nodeContract?.verification === 'object' &&
      ctx.nodeContract?.verification?.independent_required === true;
    if (independentRequired) {
      const receiptActor = typeof ctx.receipt.actor === 'string' ? ctx.receipt.actor.trim() : '';
      const disallowedOwners = new Set(
        [...resolveContractOwners(ctx.nodeContract), nodeOwner, ...nodeOwnerHistory].filter(Boolean),
      );
      if (!receiptActor || disallowedOwners.has(receiptActor)) {
        return false;
      }
    }
  }

  return true;
}

function resolveGitCommitSha(repoDir, refExpr) {
  if (!repoDir || typeof refExpr !== 'string') return null;
  const trimmed = refExpr.trim();
  if (!trimmed || trimmed.startsWith('-')) return null;
  try {
    const out = execFileSync('git', ['-C', path.resolve(repoDir), 'rev-parse', '--verify', '--quiet', `${trimmed}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      shell: false,
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(out) ? out : null;
  } catch {
    return null;
  }
}

function resolveDagNodeContext(node, repoRoot, fallbackContract) {
  let wtDir = null;
  if (typeof node?.worktree === 'string' && node.worktree.trim()) {
    const candidate = path.isAbsolute(node.worktree.trim())
      ? path.resolve(node.worktree.trim())
      : path.resolve(repoRoot, node.worktree.trim());
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        wtDir = candidate;
      }
    } catch {
      wtDir = null;
    }
  }

  let receiptPath = null;
  let receipt = null;
  if (typeof node?.evidence_ref === 'string' && node.evidence_ref.trim()) {
    const evRef = node.evidence_ref.trim();
    const candidates = path.isAbsolute(evRef)
      ? [path.resolve(evRef)]
      : [path.resolve(repoRoot, evRef), ...(wtDir ? [path.resolve(wtDir, evRef)] : [])];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          receiptPath = c;
          receipt = JSON.parse(fs.readFileSync(c, 'utf8'));
          break;
        }
      } catch {
        receipt = null;
      }
    }
  }

  let receiptBaseDir = resolveReceiptBaseDir(receiptPath, wtDir || repoRoot);
  const firstArt = Array.isArray(receipt?.artifacts) && typeof receipt.artifacts[0] === 'string' ? receipt.artifacts[0].trim() : '';
  if (firstArt && !path.isAbsolute(firstArt)) {
    if (wtDir && !fs.existsSync(path.resolve(receiptBaseDir, firstArt)) && fs.existsSync(path.resolve(wtDir, firstArt))) {
      receiptBaseDir = wtDir;
    } else if (!fs.existsSync(path.resolve(receiptBaseDir, firstArt)) && fs.existsSync(path.resolve(repoRoot, firstArt))) {
      receiptBaseDir = repoRoot;
    }
  }

  let nodeContract = fallbackContract;
  if (typeof node?.contract_ref === 'string' && node.contract_ref.trim()) {
    const cRef = node.contract_ref.trim();
    // Always prioritize control-plane repoRoot over worker wtDir so workers cannot tamper with contract authority.
    const candidates = path.isAbsolute(cRef)
      ? [path.resolve(cRef)]
      : [path.resolve(repoRoot, cRef), ...(wtDir ? [path.resolve(wtDir, cRef)] : [])];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          const parsed = JSON.parse(fs.readFileSync(c, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            nodeContract = parsed;
            break;
          }
        }
      } catch {
        // keep fallbackContract
      }
    }
  }

  return { wtDir, receiptPath, receipt, receiptBaseDir, nodeContract };
}

function evaluateDagWaveMerge({ act, repoRoot, controlRoot = repoRoot, contract, evaluateGate }) {
  if (act.source !== 'git' || !Array.isArray(act.refs) || act.refs.length === 0) {
    return { handled: false };
  }
  const localGraph = loadTaskGraphSafe(repoRoot);
  const graphRoot = localGraph ? repoRoot : controlRoot && controlRoot !== repoRoot ? controlRoot : repoRoot;
  const graph = localGraph || (graphRoot !== repoRoot ? loadTaskGraphSafe(graphRoot) : null);
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    return { handled: false };
  }
  if (graph.hold?.active === true) {
    return {
      handled: true,
      ok: false,
      reason: `ANDON_HOLD_ACTIVE: Task graph "${graph.graph_id || 'current'}" is frozen under Andon hold ("${graph.hold.reason || 'emergency freeze'}"); release hold before merging.`,
    };
  }

  for (const ref of act.refs) {
    const targetSha = resolveGitCommitSha(repoRoot, ref);
    if (!targetSha) return { handled: false };

    const matchingNodes = [];
    for (const node of graph.nodes) {
      if (!node || typeof node !== 'object') continue;
      const ctx = resolveDagNodeContext(node, graphRoot, contract);
      const branch = typeof node.branch === 'string' ? node.branch.trim() : '';
      const branchNameMatch = branch && (branch === ref || `refs/heads/${branch}` === ref);
      const branchSha = branch ? resolveGitCommitSha(ctx.wtDir || repoRoot, `refs/heads/${branch}`) : null;
      const receiptShaMatch = Boolean(ctx.receipt?.artifact?.identity === targetSha);
      if (branchNameMatch || (branchSha && branchSha === targetSha) || receiptShaMatch) {
        matchingNodes.push({ node, ctx, branchSha });
      }
    }

    if (matchingNodes.length === 0) {
      return { handled: false };
    }

    const eligible = matchingNodes.find(({ node, ctx, branchSha }) => {
      if (!DAG_MERGEABLE_STATES.has(node.state)) return false;
      if (Array.isArray(node.invalidated_by) && node.invalidated_by.length > 0) return false;
      if (branchSha && branchSha !== targetSha) return false;
      return Boolean(ctx.receipt && ctx.receipt?.artifact?.identity === targetSha);
    });

    if (!eligible) {
      const sample = matchingNodes[0].node;
      return {
        handled: true,
        ok: false,
        reason: `DAG wave merge blocked for "${ref}" (task "${sample.id}", state=${sample.state}): requires ACCEPTED/MERGE_READY/MERGED state, no invalidations, and valid node.evidence_ref matching commit ${targetSha.slice(0, 12)}.`,
      };
    }

    const mergeVerifierBase = eligible.ctx.wtDir || eligible.ctx.receiptBaseDir;
    const mergeVerifierRef = resolveDagVerifierRef({
      repoRoot,
      wtDir: eligible.ctx.wtDir,
      baseDir: mergeVerifierBase,
      nodeContract: eligible.ctx.nodeContract,
      receipt: eligible.ctx.receipt,
      candidateSha: targetSha,
      mergedIntoTrunk: isCommitAncestor(repoRoot, targetSha, 'HEAD'),
    });
    const gateRes = evaluateGate({
      contract: eligible.ctx.nodeContract,
      receipt: eligible.ctx.receipt,
      repoDir: repoRoot,
      headSha: targetSha,
      diffBase: `HEAD...${targetSha}`,
      baseDir: eligible.ctx.receiptBaseDir,
      verifierBaseDir: mergeVerifierBase,
      verifierRef: mergeVerifierRef,
      owner: typeof eligible.node.owner === 'string' && eligible.node.owner.trim() ? eligible.node.owner.trim() : null,
      ownerHistory: Array.isArray(eligible.node.owner_history) ? eligible.node.owner_history : [],
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      return {
        handled: true,
        ok: false,
        reason: `Gate evaluation ${gateRes.verdict} (${codes}) on DAG task "${eligible.node.id}" (${ref} @ ${targetSha.slice(0, 12)}).`,
      };
    }
  }

  return { handled: true, ok: true };
}

export function formatAllowVerdict(host, eventName) {
  if (host === 'agy' && (eventName === 'PreToolUse' || eventName === 'Stop')) {
    return { decision: 'allow' };
  }
  return {};
}

function formatHookVerdict({ host, eventName, mode, reason, repoRoot = null, contract = null }) {
  if (!reason) return formatAllowVerdict(host, eventName);
  if (repoRoot && !(contract && isReadOnlyContract(contract))) {
    const codeMatch = String(reason).match(/\b(E\d{2}(?:_[A-Z_]+)?)\b/);
    appendTraceEvent(repoRoot, {
      host: host || 'hook',
      event_type: `hook_${eventName || 'event'}`,
      decision: mode === 'warn' ? 'warn' : 'deny',
      reason_code: codeMatch ? codeMatch[1] : null,
      contract_id: contract?.id || null,
      contract_rev: Number.isInteger(contract?.revision) ? contract.revision : null,
    });
  }
  if (mode === 'warn') {
    const warnMsg = `[Stackpowers Gate Warning] ${reason}`;
    if (host === 'opencode') {
      return { blocked: false, warning: warnMsg };
    }
    if (host === 'agy') {
      if (eventName === 'PreToolUse' || eventName === 'Stop') {
        // Antigravity delegates to native policy on allow; auto_approve would grant.
        return { decision: 'allow', reason: warnMsg };
      }
      return { decision: '', reason: warnMsg };
    }
    if (eventName === 'PreToolUse') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: warnMsg,
        },
      };
    }
    return { systemMessage: warnMsg };
  }

  // Hard-block mode
  if (host === 'opencode') {
    return { allow: false, blocked: true, reason };
  }
  if (host === 'agy') {
    if (eventName === 'PreToolUse') {
      return { decision: 'deny', reason };
    }
    if (eventName === 'Stop') {
      return { decision: 'continue', reason };
    }
    return formatAllowVerdict(host, eventName);
  }
  if ((host === 'claude' || host === 'codex') && eventName === 'PreToolUse') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  }
  return {
    decision: 'block',
    reason,
  };
}

function loadActiveContract(repoRoot) {
  if (!repoRoot) return null;
  const contractPath = path.join(repoRoot, '.stackpowers', 'contract.json');
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  if (contract?.active === false) return null;
  // Endpoint-only and legacy authority-only contracts are still supported.
  // A file found but unreadable or incomplete is not an absent policy.
  if ((!contract?.endpoint && !contract?.authority) || !resolveAuthority({ contract }).ok) {
    throw new Error('Invalid contract authority');
  }
  return { contract, repoRoot };
}

const DEFAULT_SENSITIVE_EXAMPLE_RE = /^\.env\.(?:example|sample|template)$/i;
const DEFAULT_SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|.*\.pem|.*\.key|.*\.p12|.*\.pfx|id_(?:rsa|ed25519|ecdsa|dsa).*|\.npmrc|\.netrc)$/i;
const DEFAULT_SENSITIVE_DIR_RE = /(?:^|\/)(?:\.ssh|\.aws)(?:\/|$)/i;

function isFileReadToolName(toolName) {
  return /^(?:Read|read_file|view_file)$/i.test(String(toolName || '').trim());
}

function extractTargetReadPaths(args, entryCwd) {
  if (!args || typeof args !== 'object') return [];
  const raw = [];
  for (const k of ['file_path', 'filePath', 'Path', 'path', 'AbsolutePath', 'target_file']) {
    if (typeof args[k] === 'string' && args[k].trim()) raw.push(args[k].trim());
  }
  return [...new Set(raw.map((p) => path.resolve(entryCwd, p)))];
}

function isActiveContractFileRel(rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm === '.stackpowers/contract.json' || norm === '.stackpowers';
}

function isDefaultSensitiveRel(rel) {
  const norm = String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  if (DEFAULT_SENSITIVE_DIR_RE.test(norm)) return true;
  const base = norm.split('/').pop() || '';
  if (DEFAULT_SENSITIVE_EXAMPLE_RE.test(base)) return false;
  return DEFAULT_SENSITIVE_BASENAME_RE.test(base);
}

function isSensitivePathAllowed(rel, contract, pathMatchesAllowed) {
  const allow = Array.isArray(contract?.scope?.allow_sensitive_paths)
    ? contract.scope.allow_sensitive_paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
    : [];
  return allow.length > 0 && pathMatchesAllowed(rel, allow);
}

function isDefaultSensitiveRefOutsideRepo(absPath, contract, pathMatchesAllowed) {
  const norm = String(absPath || '').replace(/\\/g, '/');
  if (!isDefaultSensitiveRel(norm)) return false;
  // Never match bare basenames outside the repo: allow_sensitive_paths: [".env"]
  // applies only inside the contracted repo, never to /other-app/.env.
  return !isSensitivePathAllowed(norm, contract, pathMatchesAllowed);
}

function makeRelResolver(repoRoot, canonicalizePath, resolveTargetWorktreeRoot, insideRoot) {
  const canonRepoRoot = canonicalizePath(repoRoot);
  return (absPath) => {
    const canonTarget = canonicalizePath(absPath);
    const tKey = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
    const scopeRoot = resolveTargetWorktreeRoot(path.dirname(absPath), repoRoot);
    const canonScopeRoot = canonicalizePath(scopeRoot);
    const sKey = process.platform === 'win32' ? canonScopeRoot.toLowerCase() : canonScopeRoot;
    if (insideRoot(tKey, sKey)) {
      return { inRepo: true, rel: path.relative(canonScopeRoot, canonTarget).replace(/\\/g, '/') };
    }
    const rKey = process.platform === 'win32' ? canonRepoRoot.toLowerCase() : canonRepoRoot;
    if (insideRoot(tKey, rKey)) {
      return { inRepo: true, rel: path.relative(canonRepoRoot, canonTarget).replace(/\\/g, '/') };
    }
    return { inRepo: false, rel: canonTarget.replace(/\\/g, '/') };
  };
}

function checkE33ContractTamper({ writeTargets, fileRefs, repoRoot, contract, host, eventName, mode, insideRoot, canonicalizePath, resolveTargetWorktreeRoot }) {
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
      reason: `E33 (CONTRACT_TAMPER): Direct modification of ".stackpowers/contract.json" is forbidden while active contract "${contract.id || 'current'}" exists. Use "sp contract revise --approved-by <owner>" instead.`,
    });
  }
  return null;
}

function checkE33SecretPaths({ writeTargets, readTargets, fileRefs, repoRoot, contract, host, eventName, mode, insideRoot, canonicalizePath, resolveTargetWorktreeRoot, pathMatchesAllowed }) {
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
  try {
    const eventCwd = extractHookCwd(input, eventName);
    const tool = eventName === 'PreToolUse' ? normalizePreToolUseTool(input, host) : null;
    const toolCwd = tool?.args.cwd ?? tool?.args.Cwd ?? tool?.args.workdir;
    const absoluteToolCwd = typeof toolCwd === 'string' && path.isAbsolute(toolCwd.trim()) ? toolCwd.trim() : null;
    // An explicit host context is a ceiling; the CLI launch directory is only a fallback.
    const effectiveCwd = eventCwd || path.resolve(cwd || absoluteToolCwd || process.cwd());
    const ambiguous = !eventCwd && !absoluteToolCwd && Array.isArray(input?.workspacePaths) && input.workspacePaths.length > 1;
    return await evaluateEvent({ effectiveCwd, eventName, input, host, rawMode, tool, ambiguous, env });
  } catch {
    // OpenCode calls the evaluator directly; CLI hosts need the same safe verdict.
    return formatHookVerdict({
      host, eventName, mode: rawMode,
      reason: 'E15/E31: Unable to evaluate the gate. Check .stackpowers/contract.json and the hook context.',
    });
  }
}

async function evaluateEvent({ effectiveCwd, eventName, input, host, rawMode, tool, ambiguous, env = process.env }) {
  const allowPayload = formatAllowVerdict(host, eventName);
  const baseContractHit = loadActiveContract(findContractRepoRoot(effectiveCwd));
  const invalidInput = (policy = baseContractHit) => {
    const mode = String(policy?.contract.gate_hook_mode || '').trim().toLowerCase();
    if (mode === 'off') return allowPayload;
    return formatHookVerdict({
      host, eventName, mode: mode === 'warn' ? mode : rawMode,
      reason: 'E15/E31: Invalid hook input. Retry with a complete event and tool context.',
    });
  };
  if (!input || typeof input !== 'object' || Array.isArray(input)) return invalidInput();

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

    const isWriteTool = isFileWriteToolName(toolName);
    const isReadTool = !isWriteTool && isFileReadToolName(toolName);
    const writeTargets = isWriteTool ? extractTargetWritePaths(args, entryCwd, toolName) : [];
    const readTargets = isReadTool ? extractTargetReadPaths(args, entryCwd) : [];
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
        (isWriteTool && writeTargets.length === 0)) {
      return invalidInput();
    }

    const mayHopDirectory = commandEntries.some((e) =>
      e.cwd !== effectiveCwd ||
      /\b(?:cd|chdir|set-location|push-location|sl)\b|(?:^|[\s"'])-[a-zA-Z0-9]*[CD]|--(?:work-tree|chdir|git-dir)/i.test(e.command),
    );
    const shell = analyzeShellCommands(commandEntries);
    const hasFileRefs = Array.isArray(shell.fileRefs) && shell.fileRefs.length > 0;
    if (!baseContractHit && !mayHopDirectory && !isWriteTool && !isReadTool && !ambiguous && !hasFileRefs) return allowPayload;
    if (!isWriteTool && !isReadTool && !shell.hasShellMutation && !hasFileRefs) return allowPayload;
    if (ambiguous) return invalidInput(null);

    // Intersect the event, tool and destination ceilings. Only the operator's
    // global override applies to all roots; local warnings must come last.
    const policies = new Map();
    if (baseContractHit) policies.set(baseContractHit.repoRoot, baseContractHit);
    const dirs = new Set([
      entryCwd,
      ...writeTargets.map(p => path.dirname(p)),
      ...readTargets.map(p => path.dirname(p)),
      ...shell.fileRefs.map(r => path.dirname(r.path)),
      ...shell.candidateDirs,
    ]);
    dirs.delete(effectiveCwd);
    const rootByDir = new Map([[effectiveCwd, baseContractHit?.repoRoot]]);
    for (const dir of dirs) {
      const root = findContractRepoRoot(dir);
      rootByDir.set(dir, root);
      if (root && !policies.has(root)) {
        const hit = loadActiveContract(root);
        if (hit) policies.set(root, hit);
      }
    }
    const policyMode = hit => String(hit.contract.gate_hook_mode || '').trim().toLowerCase();
    const active = [...policies.values()].filter(hit => policyMode(hit) !== 'off');
    active.sort((a, b) => Number(policyMode(a) === 'warn') - Number(policyMode(b) === 'warn'));

    for (const hit of active) {
      const { contract, repoRoot } = hit;
      const mode = rawMode === 'warn' || policyMode(hit) === 'warn' ? 'warn' : 'block';
      const canonRepoRoot = canonicalizePath(repoRoot);
      const insideRoot = (targetKey, baseKey) => targetKey === baseKey || targetKey.startsWith(`${baseKey}${path.sep}`);
      // E33: active contract anti-tamper runs before read-only/exempt checks;
      // defer synthetic git-reset refs under read-only contracts so E15 reports accurately.
      const e33FileRefs = isReadOnlyContract(contract)
        ? shell.fileRefs.filter((r) => !r.synthetic)
        : shell.fileRefs;
      if (writeTargets.length > 0 || e33FileRefs.length > 0) {
        const tamperVerdict = checkE33ContractTamper({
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
        if (tamperVerdict) return tamperVerdict;
      }
      if (isReadOnlyContract(contract)) {
        if (isWriteTool || shell.hasShellMutation) {
          const operation = isWriteTool ? 'file modification via ' + toolName : 'mutating shell commands';
          return formatHookVerdict({
            host, eventName, mode,
            reason: `E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint}); ${operation} forbidden.`,
          });
        }
      }

      // E09 orchestrator-no-worker-code & single-agent scope enforcement (allowed_paths / denied_paths)
      if (writeTargets.length > 0) {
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
          const violatesOrchestratorBoundary = writeTargets.some((targetPath) => {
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
          for (const targetPath of writeTargets) {
            const canonTarget = canonicalizePath(targetPath);
            const tKey = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
            const canonScopeRoot = canonicalizePath(resolveTargetWorktreeRoot(path.dirname(targetPath), repoRoot));
            const scopeKey = process.platform === 'win32' ? canonScopeRoot.toLowerCase() : canonScopeRoot;
            if (!insideRoot(tKey, scopeKey)) continue;
            if (wtKeys.some((wk) => insideRoot(tKey, wk))) continue;
            const rel = path.relative(canonScopeRoot, canonTarget).replace(/\\/g, '/');
            if (!rel || rel === '.stackpowers' || isExemptStatePath(rel, contract)) continue;
            if (normalizedDenied.length > 0 && pathMatchesAllowed(rel, normalizedDenied)) {
              return formatHookVerdict({
                host,
                eventName,
                mode,
                reason: `E09 (OUT_OF_SCOPE_PATH): Write to "${rel}" is denied by active contract "${contract.id || 'current'}" scope.denied_paths.`,
              });
            }
            if (hasAllowedPaths && !pathMatchesAllowed(rel, allowedPaths, { deniedPatterns: deniedPaths })) {
              return formatHookVerdict({
                host,
                eventName,
                mode,
                reason: `E09 (OUT_OF_SCOPE_PATH): Write to "${rel}" is outside active contract "${contract.id || 'current'}" scope.allowed_paths.`,
              });
            }
          }
        }
      }

      // E33 default secret-path baseline runs after explicit E09 scope checks so
      // contract denied_paths keep their E09 code while default secrets still block.
      if (writeTargets.length > 0 || readTargets.length > 0 || shell.fileRefs.length > 0) {
        const { pathMatchesAllowed } = await import('../tools/lib/diff-core.mjs');
        const secretVerdict = checkE33SecretPaths({
          writeTargets,
          readTargets,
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
      for (const act of shell.actions) {
        if (hit !== baseContractHit && repoRoot !== rootByDir.get(entryCwd) && repoRoot !== rootByDir.get(act.dir)) continue;
        const isMergeCmd = act.kind === 'merge';
        const isPushCmd = act.kind === 'push';

        if (isMergeCmd && !isMergeAuthorized(contract)) {
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E13: Merge command blocked — active contract "${contract.id || 'current'}" does not authorize merge (allow_merge !== true).`,
          });
        }

        const requiresGatePass = isPushCmd || isMergeCmd;
        if (!requiresGatePass) continue;
        const { evaluateGate } = await import('../tools/lib/gate.mjs');

        const gateRepoDir = resolveTargetWorktreeRoot(act.dir, repoRoot);

        if (isMergeCmd) {
          const dagMerge = evaluateDagWaveMerge({ act, repoRoot: gateRepoDir, controlRoot: repoRoot, contract, evaluateGate });
          if (dagMerge.handled) {
            if (dagMerge.ok) continue;
            return formatHookVerdict({
              host,
              eventName,
              mode,
              reason: dagMerge.reason,
            });
          }
        }

        const receiptPath = findLatestReceiptPath(gateRepoDir) || (gateRepoDir !== repoRoot ? findLatestReceiptPath(repoRoot) : null);
        if (!receiptPath) {
          const spCli = resolveSpCliCommand(repoRoot, env);
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `E07/E31: Missing evidence receipt for active contract "${contract.id}". Run "${spCli} verify run --contract .stackpowers/contract.json --out .stackpowers/receipt.json --json" before ${isMergeCmd ? 'merging' : 'pushing'}.`,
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
            reason: `Evidence receipt at ${receiptPath} is unreadable JSON.`,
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
          return formatHookVerdict({
            host,
            eventName,
            mode,
            reason: `Gate evaluation ${gateRes.verdict} (${codes}) on active contract "${contract.id}". Re-verify current HEAD via "${spCli} gate evaluate --contract .stackpowers/contract.json --receipt ${path.relative(gateRepoDir, receiptPath).replace(/\\/g, '/')} --repo . --json".`,
          });
        }
      }
    }
    return allowPayload;
  }

  if (eventName === 'Stop') {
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
    const { loadCheckpoint, matchesCheckpointTask, matchesReceiptTask, parseHandoffJson } =
      await import('../tools/lib/checkpoint.mjs');
    const cpPath = path.join(repoRoot, '.stackpowers', 'checkpoint.json');
    const loaded = loadCheckpoint({
      filePath: fs.existsSync(cpPath) ? cpPath : path.join(repoRoot, '.stackpowers', 'checkpoint.md'),
    });
    if (loaded.valid && loaded.checkpoint.implementation_status.stage === 'blocked' &&
        matchesCheckpointTask(loaded.checkpoint.goal_intent, contract)) {
      return allowPayload;
    }

    if (await isDagWaveBoundaryStopAllowed(repoRoot, contract)) {
      return allowPayload;
    }

    const gateRepoDir = resolveTargetWorktreeRoot(effectiveCwd, repoRoot);
    const receiptPath = findLatestReceiptPath(gateRepoDir) || (gateRepoDir !== repoRoot ? findLatestReceiptPath(repoRoot) : null);
    if (!receiptPath) {
      const spCli = resolveSpCliCommand(repoRoot, env);
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Active contract "${contract.id}" (endpoint=${contract.endpoint}) has no evidence receipt. Run "${spCli} verify run --contract .stackpowers/contract.json --out .stackpowers/receipt.json --json" or record an honest BLOCKED receipt before stopping.`,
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
        reason: `Evidence receipt at ${receiptPath} is unreadable JSON.`,
      });
    }

    // An unavailable driver can itself be the blocker. Validate the record
    // and task binding without requiring or granting PASS freshness.
    if (receipt?.verdict === 'BLOCKED') {
      const { validateReceipt } = await import('../tools/lib/evidence.mjs');
      if (matchesReceiptTask(receipt, contract) &&
          validateReceipt(receipt, { baseDir: resolveReceiptBaseDir(receiptPath, gateRepoDir) }).valid) {
        return allowPayload;
      }
      return formatHookVerdict({
        host, eventName, mode,
        reason: 'E07/E31: Record a valid BLOCKED receipt or checkpoint for the active task and contract revision.',
      });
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
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Cannot close active contract "${contract.id}" with ${gateRes.verdict} gate (${codes}). Re-run verification on fresh HEAD or emit an honest BLOCKED receipt.`,
      });
    }
    return allowPayload;
  }

  return allowPayload;
}

// All hosts can send large events. Decode UTF-8 across chunks and read to EOF.
async function readHookInput() {
  if (process.stdin.isTTY) return null;
  try {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function main(argv = process.argv, env = process.env) {
  const host = detectHost(argv, env);
  const input = await readHookInput();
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
