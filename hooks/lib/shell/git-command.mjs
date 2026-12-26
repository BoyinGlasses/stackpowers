import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeFlagToken,
  unescapePosixToken,
  GIT_VALUE_GLOBAL_FLAGS,
  extractGitMergeRefs,
  GIT_SUB_VALUE_FLAGS,
  parseGitSubArgs,
  GIT_MUTATING_SUBCOMMANDS,
} from '../shell-tokens.mjs';
import { NULL_SINK_RE } from './network-and-archives.mjs';
import { unescapeRefPath } from './file-refs.mjs';

export const GIT_FILE_WRITE_SUBCOMMANDS = new Set([
  'checkout', 'restore', 'rm', 'mv', 'reset', 'clean', 'apply',
]);

function consumeShortFlagValue(preDash, j, t, shortChar, subValueFlags) {
  const flag = `-${shortChar}`;
  if (t === flag) return { val: preDash[j + 1], nextJ: j + 1, consumedOnly: false };
  if (t.startsWith(`${flag}=`)) return { val: t.slice(3), nextJ: j, consumedOnly: false };
  if (t.startsWith(flag) && t.length > 2 && !t.startsWith('--')) {
    return { val: t.slice(2), nextJ: j, consumedOnly: false };
  }
  if (t.startsWith('-') && !t.startsWith('--') && t.length > 1) {
    for (let k = 1; k < t.length; k++) {
      if (t[k] === shortChar) {
        const attached = t.slice(k + 1);
        const val = attached ? (attached.startsWith('=') ? attached.slice(1) : attached) : preDash[j + 1];
        return { val, nextJ: attached ? j : j + 1, consumedOnly: false };
      }
      if (subValueFlags.has(`-${t[k]}`)) {
        return { val: undefined, nextJ: k === t.length - 1 ? j + 1 : j, consumedOnly: true };
      }
    }
  }
  return null;
}

export function analyzeGitSegment({ rest, segDir, candidateDirs, fileRefs, actions }) {
  let hasShellMutation = false;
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
  const subValueFlags = GIT_SUB_VALUE_FLAGS[sub] || new Set();
  const { flags, positionals: prePositionals } = parseGitSubArgs(preDash, subValueFlags);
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
  if (flags.has('--help') || flags.has('-h')) return false;

  const pushGitWrite = (rawPath, destructive = false, extra = null) => {
    if (typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (!trimmed || NULL_SINK_RE.test(trimmed)) return;
    const resolved = path.resolve(gitCwd, unescapeRefPath(trimmed));
    fileRefs.push({ path: resolved, write: true, destructive, ...(extra || {}) });
    hasShellMutation = true;
  };

  let hasFormatPatchOutDir = false;
  const configFiles = [];
  for (let j = 0; j < preDash.length; j++) {
    const t = normalizeFlagToken(preDash[j]);
    if (t === '--output') { pushGitWrite(preDash[++j]); continue; }
    if (t.startsWith('--output=')) { pushGitWrite(t.slice('--output='.length)); continue; }
    if (sub === 'format-patch' || sub === 'am') {
      if (t === '--output-directory') {
        hasFormatPatchOutDir = true;
        pushGitWrite(preDash[++j], false, { archiveExtract: true });
        continue;
      }
      if (t.startsWith('--output-directory=')) {
        hasFormatPatchOutDir = true;
        pushGitWrite(t.slice('--output-directory='.length), false, { archiveExtract: true });
        continue;
      }
    }
    if (sub === 'archive' || sub === 'format-patch') {
      const outExtra = sub === 'format-patch' ? { archiveExtract: true } : null;
      const m = consumeShortFlagValue(preDash, j, t, 'o', subValueFlags);
      if (m) {
        j = m.nextJ;
        if (!m.consumedOnly) {
          if (sub === 'format-patch') hasFormatPatchOutDir = true;
          pushGitWrite(m.val, false, outExtra);
        }
        continue;
      }
    }
    if (sub === 'config') {
      if (t === '--file') { configFiles.push(preDash[++j]); continue; }
      if (t.startsWith('--file=')) { configFiles.push(t.slice('--file='.length)); continue; }
      const m = consumeShortFlagValue(preDash, j, t, 'f', subValueFlags);
      if (m) {
        j = m.nextJ;
        if (!m.consumedOnly) configFiles.push(m.val);
        continue;
      }
    }
    if (t.startsWith('--') && !t.includes('=')) {
      if (subValueFlags.has(t) || (t.length >= 4 && [...subValueFlags].some((f) => f.startsWith('--') && f.startsWith(t)))) {
        j++;
      }
      continue;
    }
    if (t.startsWith('-') && !t.startsWith('--') && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        if (subValueFlags.has(`-${t[k]}`)) {
          if (k === t.length - 1) j++;
          break;
        }
      }
    }
  }

  if (sub === 'format-patch' && !flags.has('--stdout') && !hasFormatPatchOutDir) {
    fileRefs.push({ path: gitCwd, write: true, destructive: false, archiveExtract: true });
    hasShellMutation = true;
  } else if (sub === 'bundle') {
    if (positionals[0]?.toLowerCase() === 'create' && positionals[1]) pushGitWrite(positionals[1]);
  } else if (sub === 'config') {
    const firstPos = positionals[0]?.toLowerCase() || '';
    const explicitRead =
      flags.has('--get') || flags.has('--get-all') || flags.has('--get-regexp') ||
      flags.has('--get-urlmatch') || flags.has('--list') || flags.has('-l') ||
      firstPos === 'get' || firstPos === 'list';
    const hasReadFlag = explicitRead || flags.has('--show-origin') || flags.has('--show-scope');
    const hasMutatingFlag =
      flags.has('--add') || flags.has('--replace-all') || flags.has('--unset') ||
      flags.has('--unset-all') || flags.has('--remove-section') || flags.has('--rename-section') ||
      firstPos === 'set' || firstPos === 'unset';
    const isReadOnlyConfig = hasReadFlag && !hasMutatingFlag && (positionals.length < 2 || explicitRead);
    for (const rawCfg of configFiles) {
      if (typeof rawCfg !== 'string') continue;
      const trimmed = rawCfg.trim();
      if (!trimmed || NULL_SINK_RE.test(trimmed)) continue;
      fileRefs.push({ path: path.resolve(gitCwd, unescapeRefPath(trimmed)), write: !isReadOnlyConfig, destructive: false });
    }
    if (!isReadOnlyConfig) hasShellMutation = true;
  } else if (sub === 'worktree') {
    const subAct = positionals[0]?.toLowerCase() || '';
    if (subAct === 'add' && positionals[1]) {
      pushGitWrite(positionals[1]);
    } else if (['remove', 'move', 'prune', 'repair', 'lock', 'unlock'].includes(subAct)) {
      hasShellMutation = true;
      for (const wp of positionals.slice(1)) pushGitWrite(wp, subAct === 'remove');
    }
  }

  if (sub === 'commit' && !flags.has('--dry-run')) {
    actions.push({ kind: 'commit', dir: gitDir });
    hasShellMutation = true;
  } else if (sub === 'push' && !flags.has('--dry-run') && !flags.has('-n')) {
    actions.push({ kind: 'push', dir: gitDir });
    hasShellMutation = true;
  } else if (sub === 'merge' && !flags.has('--abort') && !flags.has('--quit') && !flags.has('--continue')) {
    actions.push({ kind: 'merge', source: 'git', dir: gitDir, refs: extractGitMergeRefs(subArgs) });
    hasShellMutation = true;
  } else if (sub === 'stash') {
    const firstNonFlag = positionals[0]?.toLowerCase() || '';
    if (firstNonFlag !== 'list' && firstNonFlag !== 'show') hasShellMutation = true;
  } else if (sub && GIT_MUTATING_SUBCOMMANDS.has(sub)) {
    if (sub === 'clean' && (flags.has('-n') || flags.has('--dry-run'))) return hasShellMutation;
    if (sub === 'apply' && flags.has('--check')) return hasShellMutation;
    hasShellMutation = true;
  }
  return hasShellMutation;
}
