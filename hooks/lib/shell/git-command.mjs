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

const DANGEROUS_GIT_CONFIG_EXACT = new Set([
  'core.fsmonitor',
  'diff.external',
  'core.sshcommand',
  'core.hookspath',
  'core.askpass',
  'credential.helper',
  'protocol.ext.allow',
]);

function extractDangerousGitConfigKey(rawVal) {
  if (typeof rawVal !== 'string') return null;
  const eq = rawVal.indexOf('=');
  const key = (eq >= 0 ? rawVal.slice(0, eq) : rawVal).trim().toLowerCase();
  if (!key) return null;
  if (DANGEROUS_GIT_CONFIG_EXACT.has(key)) return key;
  if (key.startsWith('alias.') && key.length > 6) return key;
  if (key.startsWith('filter.') && key.length > 7) return key;
  if (key.startsWith('credential.') && key.endsWith('.helper')) return key;
  return null;
}

function extractPatchTargets(content) {
  const targets = new Set();
  for (const line of String(content || '').split(/\r?\n/)) {
    const m = /^(?:---|\+\+\+|rename (?:from|to)|copy (?:from|to))\s+(.+)$/.exec(line);
    if (!m) continue;
    let raw = m[1].trim();
    const tabIdx = raw.indexOf('\t');
    if (tabIdx >= 0) raw = raw.slice(0, tabIdx).trim();
    if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) raw = raw.slice(1, -1);
    if (!raw || raw === '/dev/null') continue;
    if (/^[ab]\//.test(raw)) raw = raw.slice(2);
    if (raw) targets.add(raw);
  }
  return [...targets];
}

function collectPathspecFileRefs(psFile, gitCwd, nulDelim, destructive, fileRefs) {
  const fallback = () => fileRefs.push({ path: gitCwd, write: true, destructive, archiveExtract: true });
  const trimmed = typeof psFile === 'string' ? psFile.trim() : '';
  if (!trimmed || trimmed === '-') { fallback(); return; }
  const resolved = path.resolve(gitCwd, unescapeRefPath(trimmed));
  fileRefs.push({ path: resolved, write: false, destructive: false });
  try {
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size > 262144) { fallback(); return; }
    const raw = fs.readFileSync(resolved, 'utf8');
    const entries = raw
      .split(nulDelim ? '\0' : /\r?\n/)
      .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
      .filter(Boolean);
    if (entries.length === 0) { fallback(); return; }
    for (const entry of entries) {
      const target = entry === ':/' ? gitCwd : path.resolve(gitCwd, unescapeRefPath(entry));
      const wide = target === gitCwd || entry === '.' || entry === './' || entry === ':/';
      fileRefs.push({ path: target, write: true, destructive, ...(wide ? { archiveExtract: true } : {}) });
    }
  } catch {
    fallback();
  }
}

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
  const dangerousConfigKeys = [];
  const recordDangerousConfig = (rawVal) => {
    const key = extractDangerousGitConfigKey(rawVal);
    if (key) dangerousConfigKeys.push(key);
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
      } else if ((t === '-c' || t === '--config-env') && val) {
        recordDangerousConfig(val);
      }
      continue;
    }
    if (t.startsWith('-c') && t.length > 2) {
      recordDangerousConfig(t.slice(2));
      continue;
    }
    if (t.startsWith('--config-env=')) {
      recordDangerousConfig(t.slice('--config-env='.length));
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

  for (const key of dangerousConfigKeys) {
    fileRefs.push({ path: path.resolve(gitDir, '.git', 'config'), write: true, destructive: false, gitDangerousConfig: key });
    hasShellMutation = true;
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
    if (sub === 'init' || sub === 'clone' || sub === 'apply') return;
    if (typeof p !== 'string' || !p.trim() || /\s/.test(p)) return;
    const rawPos = p.trim();
    const refPath = sub === 'show' && rawPos.includes(':') && !/^[A-Za-z]:[\\/]/.test(rawPos)
      ? rawPos.slice(rawPos.indexOf(':') + 1)
      : rawPos;
    if (!refPath) return;
    const isTopMagic = refPath === ':/';
    const resolved = isTopMagic ? gitDir : path.resolve(gitCwd, unescapeRefPath(refPath));
    // Avoid treating branch/commit refs (e.g. `git checkout main`) as file writes.
    if (isRefOrPathSub && !fromDashDash && !isTopMagic && !fs.existsSync(resolved)) return;
    const isWrite = !isNonMutatingGit && GIT_FILE_WRITE_SUBCOMMANDS.has(sub);
    const isRootWide = isWrite && (resolved === gitCwd || rawPos === '.' || rawPos === './' || isTopMagic);
    fileRefs.push({
      path: resolved,
      write: isWrite,
      destructive: !isNonMutatingGit && (sub === 'rm' || sub === 'mv' || sub === 'clean'),
      ...(isRootWide ? { archiveExtract: true } : {}),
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
  if (flags.has('--help') || flags.has('-h')) return hasShellMutation;

  const pushGitWrite = (rawPath, destructive = false, extra = null) => {
    if (typeof rawPath !== 'string') return;
    const trimmed = rawPath.trim();
    if (!trimmed || NULL_SINK_RE.test(trimmed)) return;
    const resolved = path.resolve(gitCwd, unescapeRefPath(trimmed));
    fileRefs.push({ path: resolved, write: true, destructive, ...(extra || {}) });
    hasShellMutation = true;
  };

  let hasFormatPatchOutDir = false;
  let applyDir = null;
  const pathspecFiles = [];
  const configFiles = [];
  for (let j = 0; j < preDash.length; j++) {
    const t = normalizeFlagToken(preDash[j]);
    if (t === '--output') { pushGitWrite(preDash[++j]); continue; }
    if (t.startsWith('--output=')) { pushGitWrite(t.slice('--output='.length)); continue; }
    if (t === '--pathspec-from-file') { pathspecFiles.push(preDash[++j] ?? ''); continue; }
    if (t.startsWith('--pathspec-from-file=')) { pathspecFiles.push(t.slice('--pathspec-from-file='.length)); continue; }
    if (sub === 'apply') {
      if (t === '--directory') { applyDir = preDash[++j] ?? null; continue; }
      if (t.startsWith('--directory=')) { applyDir = t.slice('--directory='.length); continue; }
    }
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

  if (pathspecFiles.length > 0 && !isNonMutatingGit && (GIT_FILE_WRITE_SUBCOMMANDS.has(sub) || sub === 'add')) {
    const nulDelim = flags.has('--pathspec-file-nul');
    for (const psFile of pathspecFiles) {
      collectPathspecFileRefs(psFile, gitCwd, nulDelim, sub === 'rm', fileRefs);
    }
    hasShellMutation = true;
  }

  if (sub === 'init') {
    const initTarget = positionals[0] ? path.resolve(gitCwd, unescapeRefPath(positionals[0])) : gitCwd;
    fileRefs.push({ path: initTarget, write: true, destructive: false, gitInitShadow: true });
    hasShellMutation = true;
  } else if (sub === 'clone') {
    hasShellMutation = true;
    const rawDest = positionals[1] || (positionals[0] ? positionals[0].replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/i, '') : '');
    if (rawDest) pushGitWrite(rawDest);
  } else if (sub === 'apply') {
    const baseDir = applyDir ? path.resolve(gitCwd, unescapeRefPath(applyDir)) : gitCwd;
    for (const p of positionals) {
      if (typeof p === 'string' && p.trim() && p.trim() !== '-') {
        fileRefs.push({ path: path.resolve(gitCwd, unescapeRefPath(p.trim())), write: false, destructive: false });
      }
    }
    if (!isNonMutatingGit) {
      hasShellMutation = true;
      if (positionals.length === 0) {
        fileRefs.push({ path: baseDir, write: true, destructive: false, archiveExtract: true });
      } else {
        for (const p of positionals) {
          const trimmed = typeof p === 'string' ? p.trim() : '';
          if (!trimmed || trimmed === '-') {
            fileRefs.push({ path: baseDir, write: true, destructive: false, archiveExtract: true });
            continue;
          }
          const patchPath = path.resolve(gitCwd, unescapeRefPath(trimmed));
          let parsed = [];
          try {
            const st = fs.statSync(patchPath);
            if (st.isFile() && st.size <= 524288) parsed = extractPatchTargets(fs.readFileSync(patchPath, 'utf8'));
          } catch {
            parsed = [];
          }
          if (parsed.length === 0) {
            fileRefs.push({ path: baseDir, write: true, destructive: false, archiveExtract: true });
          } else {
            for (const relTarget of parsed) {
              fileRefs.push({ path: path.resolve(baseDir, relTarget), write: true, destructive: false });
            }
          }
        }
      }
    }
  } else if (sub === 'clean' && !isNonMutatingGit && positionals.length === 0) {
    fileRefs.push({ path: gitCwd, write: true, destructive: true, archiveExtract: true });
    hasShellMutation = true;
  } else if (sub === 'format-patch' && !flags.has('--stdout') && !hasFormatPatchOutDir) {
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
  } else if (sub === 'merge' && !flags.has('--abort') && !flags.has('--quit')) {
    actions.push({ kind: 'merge', source: 'git', dir: gitDir, refs: extractGitMergeRefs(subArgs) });
    hasShellMutation = true;
  } else if (sub === 'pull') {
    actions.push({ kind: 'merge', source: 'git', dir: gitDir, refs: positionals });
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
