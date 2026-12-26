import path from 'node:path';
import {
  splitShellSegments,
  tokenizeShellWords,
  unescapePosixToken,
  resolveCommandName,
  normalizeFlagToken,
  MUTATING_SHELL_EXE_RE,
  MAX_WRAPPER_DEPTH,
  hasOutputFileRedirect,
  hasInPlaceEditFlag,
  skipCommandPrefixes,
  extractWrappedShellCommand,
  extractCommandSubstitutions,
  isMutatingPackageManagerCommand,
} from './shell-tokens.mjs';
import { isRemoteMergeApiCall, splitPsFlagToken, isPsPathFlag } from './shell/network-and-archives.mjs';
import {
  stripOuterQuotes,
  unescapeRefPath,
  extractRedirectRefs,
  collectSegmentFileRefs,
} from './shell/file-refs.mjs';
import { analyzeGitSegment } from './shell/git-command.mjs';

export {
  DESTRUCTIVE_SHELL_EXE_RE,
  COPY_SHELL_EXE_RE,
  NON_PATH_ARG_EXES,
  INLINE_CODE_EXES,
  INLINE_CODE_VALUE_FLAGS,
  NON_PATH_INLINE_LITERALS,
  INLINE_WRITE_API_RE,
  SEARCH_EXES,
  unescapeRefPath,
  extractRedirectRefs,
  inlineCodeLiterals,
  collectSegmentFileRefs,
} from './shell/file-refs.mjs';
export {
  SELF_APPROVER_RE,
  inspectSpCliCommand,
  parseContractRevise,
} from './shell/sp-cli.mjs';
export { GIT_FILE_WRITE_SUBCOMMANDS } from './shell/git-command.mjs';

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

      const wrapped = prefix.splitString !== null
        ? { inner: prefix.splitString, opaque: false }
        : extractWrappedShellCommand(exe, rest);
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
          const parsed = splitPsFlagToken(t);
          if (parsed && isPsPathFlag(parsed.flag)) {
            dirArg = parsed.attached !== null ? parsed.attached : (rest[j + 1] ? stripOuterQuotes(rest[++j]) : null);
            if (dirArg) break;
            continue;
          }
          if (!t.startsWith('-')) { dirArg = t; break; }
        }
        if (dirArg) {
          curDir = path.resolve(segDir, dirArg);
          candidateDirs.add(curDir);
        }
        continue;
      }

      const segMutating =
        MUTATING_SHELL_EXE_RE.test(exe) ||
        isMutatingPackageManagerCommand(exe, rest) ||
        (exe === 'sed' && hasInPlaceEditFlag(rest, true)) ||
        (exe === 'perl' && hasInPlaceEditFlag(rest, false));
      if (segMutating) hasShellMutation = true;
      if (collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs })) hasShellMutation = true;

      if (exe === 'git') {
        if (analyzeGitSegment({ rest, segDir, candidateDirs, fileRefs, actions })) hasShellMutation = true;
        continue;
      }

      if (exe === 'gh' || exe === 'glab') {
        const nonFlags = [];
        for (let j = 0; j < rest.length; j++) {
          const t = normalizeFlagToken(rest[j]);
          if ((t === '-R' || t === '--repo' || t === '--hostname') && rest[j + 1]) { j++; continue; }
          if (t.startsWith('-')) continue;
          nonFlags.push(unescapePosixToken(t).toLowerCase());
          if (nonFlags.length >= 2) break;
        }
        if ((exe === 'gh' && nonFlags[0] === 'pr' && nonFlags[1] === 'merge') ||
            (exe === 'glab' && nonFlags[0] === 'mr' && nonFlags[1] === 'merge')) {
          actions.push({ kind: 'merge', source: exe, dir: segDir, refs: [] });
          hasShellMutation = true;
          continue;
        }
      }
      if (isRemoteMergeApiCall(exe, rest)) {
        actions.push({ kind: 'merge', source: exe, dir: segDir, refs: [] });
        hasShellMutation = true;
      }
    }
  }

  if (fileRefs.some((r) => r.write || r.destructive)) {
    hasShellMutation = true;
  }
  return { actions, candidateDirs: [...candidateDirs], hasShellMutation, fileRefs };
}
