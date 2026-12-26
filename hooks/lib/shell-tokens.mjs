import path from 'node:path';

export function splitShellSegments(cmdText) {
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

export function tokenizeShellWords(segment) {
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
export function unescapePosixToken(tok) {
  if (!tok || !tok.includes('\\')) return tok;
  if (WINDOWS_PATH_PREFIX_RE.test(tok)) return tok;
  return tok.replace(/\\(.)/g, '$1');
}

export function resolveCommandName(tok) {
  if (!tok) return '';
  const stripped = tok.includes('`') ? tok.replace(/`(.)/g, '$1') : tok;
  const norm = WINDOWS_PATH_PREFIX_RE.test(stripped) || WINDOWS_EXE_PATH_RE.test(stripped) ? stripped : unescapePosixToken(stripped);
  return path.basename(norm).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

export function normalizeFlagToken(tok) {
  if (!tok) return tok;
  let cur = tok;
  if (cur.includes('`') && /^(?:`?[-+])/.test(cur)) {
    cur = cur.replace(/`(.)/g, '$1');
  }
  if (!cur.includes('\\')) return cur;
  if (WINDOWS_PATH_PREFIX_RE.test(cur)) return cur;
  const eq = cur.indexOf('=');
  if (eq > 0) {
    const lhs = cur.slice(0, eq);
    if (/^(?:\\[-+]|[-+])/.test(lhs)) return `${lhs.replace(/\\(.)/g, '$1')}${cur.slice(eq)}`;
    return cur;
  }
  const colon = cur.indexOf(':');
  if (colon > 1 && !(colon === 2 && /^[\\/]$/.test(cur[3] || '')) && !/^-[a-zA-Z][A-Za-z]:[\\/]/.test(cur)) {
    const lhs = cur.slice(0, colon);
    if (/^(?:\\[-+]|[-+])/.test(lhs)) return `${lhs.replace(/\\(.)/g, '$1')}${cur.slice(colon)}`;
    return cur;
  }
  if (/^-[CD](?:[A-Za-z]:|\.\.?\\|[^\\]+\\)/.test(cur)) return cur;
  if (/^(?:\\[-+]|[-+])/.test(cur)) return cur.replace(/\\(.)/g, '$1');
  return cur;
}

export const GIT_VALUE_GLOBAL_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

export const GIT_MERGE_VALUE_FLAGS = new Set([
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

export function extractGitMergeRefs(subArgs) {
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

export const GIT_SUB_VALUE_FLAGS = {
  commit: new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--fixup',
    '--squash', '--author', '--date', '-t', '--template', '--cleanup', '--trailer', '--pathspec-from-file']),
  push: new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']),
  merge: GIT_MERGE_VALUE_FLAGS,
  stash: new Set(['-m', '--message', '--pathspec-from-file']),
  clean: new Set(['-e', '--exclude']),
  apply: new Set(['--exclude', '--include', '--directory', '--whitespace']),
  checkout: new Set(['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file']),
  restore: new Set(['-s', '--source', '--pathspec-from-file']),
  rm: new Set(['--pathspec-from-file']),
  add: new Set(['--pathspec-from-file']),
  reset: new Set(['--pathspec-from-file']),
  init: new Set(['-b', '--initial-branch', '--template', '--separate-git-dir', '--object-format', '--ref-format']),
  clone: new Set(['-b', '--branch', '-o', '--origin', '--depth', '--reference', '--reference-if-able',
    '--separate-git-dir', '--template', '--config', '-c', '--jobs', '-j', '--filter', '--upload-pack', '-u']),
  pull: new Set(['-s', '--strategy', '-X', '--strategy-option', '-o', '--server-option', '--depth',
    '--shallow-since', '--shallow-exclude', '--upload-pack', '--cleanup']),
  log: new Set(['--output']),
  diff: new Set(['--output']),
  show: new Set(['--output']),
  archive: new Set(['-o', '--output', '--format', '--prefix', '--remote', '--exec']),
  'format-patch': new Set(['-o', '--output-directory']),
  am: new Set(['--output-directory']),
  config: new Set(['-f', '--file']),
  bundle: new Set(['--version']),
  worktree: new Set(['-b', '-B', '--orphan', '--reason']),
};

// Split git subcommand argv into flags and operands. Short clusters (-am)
// end at the first value flag; git's unique long-option prefixes (--mess)
// of value flags also consume a value, so they cannot smuggle a flag in.
export function parseGitSubArgs(subArgs, valueFlags) {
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

export const MUTATING_SHELL_EXE_RE =
  /^(?:rm|del|erase|rmdir|mv|move|cp|copy|tee|tee-object|touch|mkdir|md|patch|install|truncate|dd|chmod|chown|ln|mklink|set-content|add-content|clear-content|out-file|remove-item|new-item|rename-item|move-item|copy-item|set-itemproperty|expand-archive|compress-archive|ri|ac|clc|ni|cpi|mi|rni|sc)$/i;

export const GIT_MUTATING_SUBCOMMANDS = new Set([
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
  'init',
  'clone',
  'notes',
  'fast-import',
  'checkout-index',
  'worktree',
]);

export const PKG_MANAGER_MUTATING_SUBCOMMANDS = new Map([
  ['npm', new Set(['install', 'i', 'ci', 'update', 'up', 'uninstall', 'remove', 'rm', 'add', 'link', 'publish'])],
  ['pnpm', new Set(['add', 'install', 'i', 'remove', 'rm', 'update', 'up', 'link', 'publish'])],
  ['yarn', new Set(['add', 'install', 'remove', 'upgrade', 'publish'])],
  ['bun', new Set(['add', 'install', 'i', 'remove', 'rm', 'update'])],
  ['pip', new Set(['install', 'uninstall'])],
  ['pip3', new Set(['install', 'uninstall'])],
  ['uv', new Set(['add', 'remove', 'sync'])],
  ['cargo', new Set(['add', 'remove', 'install'])],
  ['go', new Set(['get', 'install'])],
]);

const PKG_MANAGER_LEADING_VALUE_FLAGS = new Map([
  ['npm', new Set(['--prefix', '-C', '--userconfig', '--cache', '--registry', '--workspace', '-w'])],
  ['pnpm', new Set(['-C', '--dir', '--filter', '-F'])],
  ['yarn', new Set(['--cwd'])],
  ['bun', new Set(['--cwd', '--config', '-c'])],
  ['pip', new Set(['--python', '--log', '--proxy', '--cert', '--client-cert', '--cache-dir', '-c'])],
  ['pip3', new Set(['--python', '--log', '--proxy', '--cert', '--client-cert', '--cache-dir', '-c'])],
  ['uv', new Set(['--directory', '--project', '--cache-dir', '--config-file', '--python', '-p'])],
  ['cargo', new Set(['--manifest-path', '-C', '--config', '--target-dir'])],
  ['go', new Set(['-C'])],
]);

export function isMutatingPackageManagerCommand(exe, rest) {
  const subs = PKG_MANAGER_MUTATING_SUBCOMMANDS.get(exe);
  if (!subs) {
    if ((exe === 'python' || exe === 'python3' || exe === 'py') && Array.isArray(rest)) {
      for (let i = 0; i < rest.length; i++) {
        const t = normalizeFlagToken(rest[i]);
        if (t === '-m' && rest[i + 1] && unescapePosixToken(rest[i + 1]).toLowerCase() === 'pip') {
          return isMutatingPackageManagerCommand('pip', rest.slice(i + 2));
        }
        if (t === '-mpip') {
          return isMutatingPackageManagerCommand('pip', rest.slice(i + 1));
        }
      }
    }
    return false;
  }
  if (!Array.isArray(rest) || rest.length === 0) return false;
  if (rest.some((r) => {
    const f = normalizeFlagToken(r);
    return f === '--help' || f === '-h';
  })) {
    return false;
  }
  const valueFlags = PKG_MANAGER_LEADING_VALUE_FLAGS.get(exe) || new Set();
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const t = normalizeFlagToken(rest[i]);
    if (t === '--') break;
    if (exe === 'cargo' && t.startsWith('+') && positionals.length === 0) continue;
    if (t.startsWith('-')) {
      if (!t.includes('=') && valueFlags.has(t)) i++;
      continue;
    }
    positionals.push(unescapePosixToken(t).toLowerCase());
    if (positionals.length >= 2) break;
  }
  const sub = positionals[0] || '';
  if (!sub) return false;
  if (subs.has(sub)) return true;
  if (exe === 'uv' && sub === 'pip' && (positionals[1] === 'install' || positionals[1] === 'uninstall')) {
    return true;
  }
  return false;
}

export const POSIX_WRAPPER_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
// Group braces and control keywords precede the command they run.
export const SHELL_PREFIX_WORDS = new Set(['{', '}', '!', 'if', 'then', 'elif', 'else', 'do', 'while', 'until']);
export const MAX_WRAPPER_DEPTH = 4;

export function hasOutputFileRedirect(seg) {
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

export function hasInPlaceEditFlag(rest, allowLongInPlace = false) {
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
export const COMMAND_WRAPPER_VALUE_FLAGS = new Map([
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
export const SUDO_SHORT_VALUE_FLAGS = new Set(['u', 'g', 'h', 'p', 'C', 'r', 't', 'U', 'T']);

export function skipCommandPrefixes(tokens) {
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

export function scanPosixShortCluster(tok) {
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

export function extractWrappedShellCommand(exe, rest) {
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
    const psValueFlags = new Set([
      'executionpolicy', 'ep', 'windowstyle', 'w', 'workingdirectory', 'wd',
      'configurationname', 'configurationfile', 'inputformat', 'if',
      'outputformat', 'of', 'settingsfile', 'psconsolefile', 'custompipename',
      'version', 'v',
    ]);
    const isPsValueFlag = (opt) =>
      psValueFlags.has(opt) ||
      (opt.length >= 2 && (
        'executionpolicy'.startsWith(opt) ||
        'windowstyle'.startsWith(opt) ||
        'workingdirectory'.startsWith(opt) ||
        'configurationname'.startsWith(opt) ||
        'configurationfile'.startsWith(opt) ||
        'inputformat'.startsWith(opt) ||
        'outputformat'.startsWith(opt) ||
        'settingsfile'.startsWith(opt) ||
        'psconsolefile'.startsWith(opt) ||
        'custompipename'.startsWith(opt)
      ));
    for (let j = 0; j < rest.length; j++) {
      const t = normalizeFlagToken(rest[j]);
      if (t === '--') {
        const tail = rest.slice(j + 1);
        return tail.length > 0 ? { inner: tail.length === 1 ? tail[0] : tail.join(' '), opaque: false } : null;
      }
      if (!t.startsWith('-')) {
        const tail = rest.slice(j);
        return { inner: tail.length === 1 ? tail[0] : tail.join(' '), opaque: false };
      }
      if (t.length < 2) continue;
      const rawOpt = t.slice(1);
      const sepIdx = rawOpt.search(/[:=]/);
      const opt = (sepIdx >= 0 ? rawOpt.slice(0, sepIdx) : rawOpt).toLowerCase();
      if (opt === 'ec' || 'encodedcommand'.startsWith(opt)) {
        return { inner: null, opaque: true };
      }
      if (opt === 'cmd' || opt === 'cwa' || 'commandwithargs'.startsWith(opt)) {
        const tail = rest.slice(j + 1);
        return { inner: tail.length === 1 ? tail[0] : tail.join(' '), opaque: false };
      }
      if (opt === 'f' || 'file'.startsWith(opt)) {
        return null;
      }
      if (sepIdx < 0 && isPsValueFlag(opt)) {
        j++;
      }
    }
    return null;
  }
  return null;
}

function isPowerShellBacktickEscape(cmdText, i, j) {
  if (j >= cmdText.length) return true;
  const body = cmdText.slice(i + 1, j);
  if (body.length === 0) return true;
  const prev = i > 0 ? cmdText[i - 1] : '';
  const after = j + 1 < cmdText.length ? cmdText[j + 1] : '';
  if (!/\s/.test(body)) {
    if (body.length === 1 || body.startsWith('.')) return true;
    if (/[A-Za-z0-9._/\\-]/.test(prev) || /[A-Za-z0-9._/\\-]/.test(after)) return true;
    return false;
  }
  const beforeClose = cmdText[j - 1];
  if (/[A-Za-z0-9.]/.test(after) && (/\s/.test(beforeClose) || /[\\/.=-]/.test(beforeClose))) {
    return true;
  }
  return false;
}

// $(...), backticks and <(...)/>(...) run their contents even inside double
// quotes. Lift them out as nested commands and leave a placeholder word.
export function extractCommandSubstitutions(cmdText) {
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
      if (isPowerShellBacktickEscape(cmdText, i, j)) {
        text += ch;
        if (i + 1 < cmdText.length) text += cmdText[++i];
        continue;
      }
      inner.push(cmdText.slice(i + 1, j));
      text += '_';
      i = j;
      continue;
    }
    text += ch;
  }
  return { text, inner: inner.filter((c) => c.trim()) };
}
