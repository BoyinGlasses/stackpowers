import fs from 'node:fs';
import path from 'node:path';
import {
  splitShellSegments, tokenizeShellWords, unescapePosixToken, resolveCommandName, normalizeFlagToken,
  GIT_VALUE_GLOBAL_FLAGS, extractGitMergeRefs, GIT_SUB_VALUE_FLAGS, parseGitSubArgs,
  MUTATING_SHELL_EXE_RE, GIT_MUTATING_SUBCOMMANDS, MAX_WRAPPER_DEPTH, hasOutputFileRedirect,
  hasInPlaceEditFlag, skipCommandPrefixes, extractWrappedShellCommand, extractCommandSubstitutions,
} from './shell-tokens.mjs';

// E33: file operands a segment touches, so protected paths (the active
// contract, secret files) can be fenced. Over-approximates on purpose.
export const DESTRUCTIVE_SHELL_EXE_RE = /^(?:rm|del|erase|rmdir|mv|move|remove-item|move-item|rename-item)$/i;
export const COPY_SHELL_EXE_RE = /^(?:cp|copy|copy-item|install|ln|mklink|rsync)$/i;
export const NON_PATH_ARG_EXES = new Set(['echo', 'printf', 'write-output', 'write-host', 'sp', 'git']);
export const INLINE_CODE_EXES = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'perl', 'ruby', 'php']);
export const INLINE_WRITE_API_RE =
  /(?:write|append|rename|unlink|rmdir|rmSync|rmtree|\brm\b|copy|cpSync|truncate|replace|move|symlink|createWriteStream|dump|reviseContract|Set-Content|Out-File)|['"][wa]\+?['"]|['"]r\+['"]/i;
export const GIT_FILE_WRITE_SUBCOMMANDS = new Set(['checkout', 'restore', 'rm', 'mv', 'reset', 'clean', 'apply']);
export const SEARCH_EXES = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ack', 'ag']);

export function unescapeRefPath(raw) {
  const s = String(raw || '');
  if (!s.includes('\\')) return s;
  // Preserve Windows drive paths and obvious subdir paths unless escaping a dotfile/contract char.
  if (/^[A-Za-z]:\\/.test(s)) return s;
  if (/\.stackpowers\\(?:contract\.json)/i.test(s)) return s;
  return s.replace(/\\([A-Za-z0-9._-])/g, '$1');
}

export function extractRedirectRefs(seg) {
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

export function inlineCodeLiterals(code) {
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

export const SELF_APPROVER_RE = /^(?:self|agent|assistant|bot|ai|auto|llm|claude|codex|agy|gemini|model)$/i;

// `sp contract revise` is out-of-band only: recognize every invocation
// (direct or via node/nodejs/bun/deno bin/sp.mjs) so PreToolUse denies it.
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
      const m = /^--([a-z-]+)(?:=(.*))?$/.exec(normalizeFlagToken(args[i]));
      if (!m || !names.includes(m[1])) continue;
      const value = m[2] !== undefined ? m[2] : args[i + 1];
      if (typeof value === 'string' && value.trim() && !value.startsWith('-')) return value.trim();
    }
    return null;
  };
  const normArgs = args.map((t) => unescapePosixToken(t).toLowerCase());
  if (!normArgs.some((t, i) => t === 'contract' && normArgs[i + 1] === 'revise')) return null;
  return {
    approved: false,
    contract: flagValue(['contract']),
    repo: flagValue(['repo']),
  };
}

export function collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs }) {
  const push = (raw, write, destructive = false, extra = null) => {
    if (typeof raw !== 'string' || !raw.trim() || /\s/.test(raw)) return;
    const cleaned = unescapeRefPath(raw.trim());
    fileRefs.push({ path: path.resolve(segDir, cleaned), write, destructive, ...(extra || {}) });
  };
  const revise = parseContractRevise(exe, rest);
  if (revise) {
    const target = revise.contract
      ? (revise.repo && !path.isAbsolute(revise.contract) ? path.join(revise.repo, revise.contract) : revise.contract)
      : path.join(revise.repo || '.', '.stackpowers', 'contract.json');
    push(target, true, false, { contractRevise: true });
    return true;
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
      if (collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs })) {
        hasShellMutation = true;
      }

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
        const ddIdx = subArgs.findIndex((t) => normalizeFlagToken(t) === '--');
        const preDash = ddIdx >= 0 ? subArgs.slice(0, ddIdx) : subArgs;
        const postDash = ddIdx >= 0 ? subArgs.slice(ddIdx + 1) : [];
        // Option values (-m "--abort", -o --dry-run) are never flags.
        const { flags, positionals: prePositionals } = parseGitSubArgs(preDash, GIT_SUB_VALUE_FLAGS[sub] || new Set());
        const positionals = [...prePositionals, ...postDash];
        const isNonMutatingGit =
          flags.has('--help') ||
          flags.has('-h') ||
          (sub === 'clean' && (flags.has('-n') || flags.has('--dry-run'))) ||
          (sub === 'apply' && flags.has('--check'));
        const isRefOrPathSub = sub === 'checkout' || sub === 'reset';
        const pushGitPositional = (p, fromDashDash) => {
          if (typeof p !== 'string' || !p.trim() || /\s/.test(p)) return;
          const rawPos = p.trim();
          const refPath = sub === 'show' && rawPos.includes(':') && !/^[A-Za-z]:[\\/]/.test(rawPos)
            ? rawPos.slice(rawPos.indexOf(':') + 1)
            : rawPos;
          if (!refPath) return;
          const resolved = path.resolve(gitCwd, unescapeRefPath(refPath));
          // Avoid treating branch/commit refs (e.g. `git checkout main`) as file writes.
          if (isRefOrPathSub && !fromDashDash && !fs.existsSync(resolved)) return;
          fileRefs.push({
            path: resolved,
            write: !isNonMutatingGit && GIT_FILE_WRITE_SUBCOMMANDS.has(sub),
            destructive: !isNonMutatingGit && (sub === 'rm' || sub === 'mv' || sub === 'clean'),
          });
        };
        for (const p of prePositionals) pushGitPositional(p, false);
        for (const p of postDash) pushGitPositional(p, true);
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
