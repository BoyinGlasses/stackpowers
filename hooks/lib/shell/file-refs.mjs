import fs from 'node:fs';
import path from 'node:path';
import { normalizeFlagToken } from '../shell-tokens.mjs';
import { isDefaultSensitiveRel } from '../path-policy.mjs';
import {
  collectCurlFileRefs,
  collectWgetFileRefs,
  collectTarFileRefs,
  collectUnzipFileRefs,
  collectPsWebFileRefs,
  collectPsExpandArchiveRefs,
  collectPsCompressArchiveRefs,
  collectPsTeeFileRefs,
  splitPsFlagToken,
  isPsPathFlag,
  isPsDestFlag,
} from './network-and-archives.mjs';
import { collectSpCliFileRefs } from './sp-cli.mjs';

// E33: file operands a segment touches, so protected paths (the active
// contract, secret files) can be fenced. Over-approximates on purpose.
export const DESTRUCTIVE_SHELL_EXE_RE = /^(?:rm|del|erase|rmdir|mv|move|remove-item|move-item|rename-item|ri|mi|rni)$/i;
export const COPY_SHELL_EXE_RE = /^(?:cp|copy|copy-item|cpi|install|ln|mklink|rsync)$/i;
export const NON_PATH_ARG_EXES = new Set(['echo', 'printf', 'write-output', 'write-host', 'sp', 'git']);
export const INLINE_CODE_EXES = new Set(['node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'py', 'perl', 'ruby', 'php']);
export const INLINE_CODE_VALUE_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c', '-r', '-E']);
export const NON_PATH_INLINE_LITERALS = new Set([
  'fs', 'node:fs', 'fs/promises', 'node:fs/promises', 'path', 'node:path', 'os', 'node:os',
  'shutil', 'sys', 'io', 'utf8', 'utf-8', 'ascii', 'latin1', 'base64', 'hex',
  'w', 'a', 'x', 'r', 'wb', 'ab', 'xb', 'rb', 'r+', 'w+', 'a+', '{}', '[]',
]);
export const INLINE_WRITE_API_RE =
  /(?:write(?:alltext|allbytes|filesync|file)?|append(?:filesync|file)?|rename(?:sync)?|unlink(?:sync)?|rmdir(?:sync)?|rmSync|rmtree|mkdir(?:sync)?|makedirs|\brm\b|copy(?:filesync|file)?|cpSync|truncate|replace|move|symlink|createWriteStream|dump|reviseContract|createReceipt|closeContract|Set-Content|Out-File|fs\.promises\.(?:writeFile|appendFile|copyFile|rename|unlink|rm|mkdir))|open\s*\([^)]*['"](?:>>?|[wax])(?:b|\+|b\+|\+b)?['"]|['"][wax](?:b|\+|b\+|\+b)?['"]|['"]r\+b?['"]/i;
export const SEARCH_EXES = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ack', 'ag', 'findstr', 'select-string', 'sls']);

const SEARCH_VALUE_FLAGS = new Set([
  '-e', '--regexp', '-f', '--file', '-g', '--glob', '--iglob', '-t', '--type', '-T', '--type-not',
  '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context',
  '--color', '--colors', '--encoding', '-E', '--engine', '-j', '--threads', '--max-depth', '-d',
  '--max-filesize', '--include', '--exclude', '--exclude-dir', '--label', '--binary-files', '-D',
  '--devices', '--directories',
]);
const SECRET_SCAN_SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.stackpowers']);

export function stripOuterQuotes(val) {
  const s = String(val || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

export function unescapeRefPath(raw) {
  let s = String(raw || '');
  if (s.includes('`')) s = s.replace(/`(.)/g, '$1');
  if (!s.includes('\\')) return s;
  // Preserve Windows drive paths and obvious subdir paths unless escaping a dotfile/contract char.
  if (/^[A-Za-z]:\\/.test(s)) return s;
  if (/\.stackpowers\\[A-Za-z0-9._-]/i.test(s)) return s;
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

function isUnfilteredSecretSearch(exe, rest) {
  if (!SEARCH_EXES.has(exe) || !Array.isArray(rest)) return false;
  for (const raw of rest) {
    const t = normalizeFlagToken(raw);
    if (t === '--') break;
    if (exe === 'findstr') {
      if (/^\/[a-zA-Z]+$/.test(t) && /[sS]/.test(t.slice(1))) return true;
      if (t.startsWith('-') && !t.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && /[sS]/.test(t.slice(1))) return true;
      continue;
    }
    if (!t.startsWith('-') || t === '-') continue;
    const lower = t.toLowerCase();
    if (exe === 'rg') {
      if (lower === '--hidden' || lower === '--no-ignore' || lower === '--no-ignore-vcs' || lower === '--unrestricted' || t === '-.') {
        return true;
      }
      if (!t.startsWith('--') && /^-[a-zA-Z.]+$/.test(t) && (t.includes('u') || t.includes('.'))) return true;
    } else if (exe === 'grep' || exe === 'egrep' || exe === 'fgrep') {
      if (lower === '--recursive' || lower === '--dereference-recursive') return true;
      if (!t.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && (t.includes('r') || t.includes('R'))) return true;
    } else if (exe === 'ack' || exe === 'ag') {
      if (lower === '--hidden' || lower === '--unrestricted' || lower === '--all-types' || lower === '--recursive') {
        return true;
      }
      if (!t.startsWith('--') && /^-[a-zA-Z]+$/.test(t) && /[uarR]/.test(t)) return true;
    }
  }
  return false;
}

function collectSensitiveFilesInDir(dirAbs, push) {
  let visited = 0;
  let hits = 0;
  const MAX_ENTRIES = 400;
  const MAX_DEPTH = 3;
  const MAX_HITS = 20;
  const walk = (curDir, relPrefix, depth) => {
    if (visited >= MAX_ENTRIES || hits >= MAX_HITS || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (visited >= MAX_ENTRIES || hits >= MAX_HITS) return;
      visited++;
      const name = entry.name;
      if (entry.isDirectory() && SECRET_SCAN_SKIP_DIRS.has(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const full = path.join(curDir, name);
      if (isDefaultSensitiveRel(rel)) {
        push(full, false, false);
        hits++;
        continue;
      }
      if (entry.isDirectory() && depth < MAX_DEPTH) walk(full, rel, depth + 1);
    }
  };
  walk(dirAbs, '', 0);
}

function resolveWildcardScanDir(segDir, target) {
  const cleaned = unescapeRefPath(String(target || '').trim());
  let candidate = path.resolve(segDir, cleaned);
  while (/[*?]/.test(candidate)) {
    const parent = path.dirname(candidate);
    if (parent === candidate) return segDir;
    candidate = parent;
  }
  return candidate;
}

export function collectUnfilteredSearchSecretRefs(exe, rest, segDir, push) {
  const isPsSearch = exe === 'select-string' || exe === 'sls';
  const isFindstr = exe === 'findstr';
  const unfiltered = isUnfilteredSecretSearch(exe, rest);
  if (!unfiltered && !isPsSearch && !isFindstr) return;

  let hasExplicitPattern = false;
  const positionals = [];
  const explicitTargets = [];
  if (isFindstr) {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') { positionals.push(...rest.slice(i + 1)); break; }
      if (t.startsWith('/') || (t.startsWith('-') && t !== '-')) {
        const sw = /^[/-]([a-zA-Z]):(.+)$/.exec(t);
        if (sw) {
          const key = sw[1].toLowerCase();
          const val = stripOuterQuotes(sw[2]);
          if (key === 'c' || key === 'g') hasExplicitPattern = true;
          if (key === 'd' && val) {
            for (const d of val.split(';').map((s) => stripOuterQuotes(s)).filter(Boolean)) explicitTargets.push(d);
          }
        }
        continue;
      }
      positionals.push(rest[i]);
    }
  } else if (isPsSearch) {
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      if (t === '--') { positionals.push(...rest.slice(i + 1)); break; }
      const parsed = splitPsFlagToken(t);
      if (parsed && isPsPathFlag(parsed.flag)) {
        const val = parsed.attached !== null ? parsed.attached : (rest[i + 1] ? stripOuterQuotes(rest[++i]) : '');
        if (val) {
          const items = val.includes(',') ? val.split(',').map((s) => stripOuterQuotes(s)).filter(Boolean) : [val];
          explicitTargets.push(...items);
        }
        continue;
      }
      if (/^-pattern:/i.test(t)) { hasExplicitPattern = true; continue; }
      if (/^-pattern$/i.test(t)) { hasExplicitPattern = true; if (rest[i + 1]) i++; continue; }
      if (/^-(?:context|encoding|include|exclude)$/i.test(t)) { if (rest[i + 1]) i++; continue; }
      if (t.startsWith('-')) continue;
      positionals.push(t);
    }
  } else {
    for (let i = 0; i < rest.length; i++) {
      const t = normalizeFlagToken(rest[i]);
      if (t === '--') { positionals.push(...rest.slice(i + 1)); break; }
      if (t.startsWith('-') && t !== '-') {
        const eq = t.indexOf('=');
        const flag = eq > 0 ? t.slice(0, eq) : t;
        if (flag === '-e' || flag === '--regexp' || flag === '-f' || flag === '--file') hasExplicitPattern = true;
        if (eq < 0 && SEARCH_VALUE_FLAGS.has(flag)) i++;
        continue;
      }
      positionals.push(rest[i]);
    }
  }

  const posTargets = hasExplicitPattern ? positionals : positionals.slice(1);
  const scanned = new Set();
  const scanDir = (dirAbs) => {
    if (!dirAbs || scanned.has(dirAbs)) return;
    try {
      if (fs.existsSync(dirAbs) && fs.statSync(dirAbs).isDirectory()) {
        scanned.add(dirAbs);
        collectSensitiveFilesInDir(dirAbs, push);
      }
    } catch {
      // ignore unreadable dirs
    }
  };

  if (isFindstr && explicitTargets.length > 0) {
    const hasWildcardTarget = posTargets.some((t) => typeof t === 'string' && /[*?]/.test(t));
    if (unfiltered || hasWildcardTarget) {
      for (const dir of explicitTargets) {
        if (typeof dir !== 'string' || !dir.trim() || /\s/.test(dir)) continue;
        scanDir(path.resolve(segDir, unescapeRefPath(dir.trim())));
      }
    }
    return;
  }

  const allTargets = [...explicitTargets, ...posTargets];
  const dirs = allTargets.length > 0 ? allTargets : (unfiltered ? ['.'] : []);
  for (const target of dirs) {
    if (typeof target !== 'string' || !target.trim() || /\s/.test(target)) continue;
    const trimmed = target.trim();
    const isWildcard = /[*?]/.test(trimmed);
    if (!unfiltered && !isWildcard) continue;
    scanDir(isWildcard ? resolveWildcardScanDir(segDir, trimmed) : path.resolve(segDir, unescapeRefPath(trimmed)));
  }
}

export function collectSegmentFileRefs({ exe, rest, segDir, segMutating, fileRefs }) {
  const push = (raw, write, destructive = false, extra = null) => {
    if (typeof raw !== 'string' || !raw.trim() || /\s/.test(raw)) return;
    const cleaned = unescapeRefPath(raw.trim());
    fileRefs.push({ path: path.resolve(segDir, cleaned), write, destructive, ...(extra || {}) });
  };
  const spMutated = collectSpCliFileRefs(exe, rest, push);
  if (spMutated !== null) return spMutated;
  if (exe === 'curl') return collectCurlFileRefs(rest, push);
  if (exe === 'wget') return collectWgetFileRefs(rest, push);
  if (exe === 'tar') return collectTarFileRefs(rest, push);
  if (exe === 'unzip') return collectUnzipFileRefs(rest, push);
  if (exe === 'invoke-webrequest' || exe === 'iwr' || exe === 'invoke-restmethod' || exe === 'irm') {
    return collectPsWebFileRefs(rest, push);
  }
  if (exe === 'expand-archive') return collectPsExpandArchiveRefs(rest, push);
  if (exe === 'compress-archive') return collectPsCompressArchiveRefs(rest, push);
  if (exe === 'tee-object') return collectPsTeeFileRefs(rest, push);
  let inlineMutated = false;
  const skipIndices = new Set();
  if (exe.includes('::') && /::(?:writealltext|writeallbytes|appendalltext|appendalllines|writealllines|delete|move|copy)$/i.test(exe)) {
    inlineMutated = true;
  }
  if (INLINE_CODE_EXES.has(exe)) {
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i];
      const norm = normalizeFlagToken(tok);
      if (INLINE_CODE_VALUE_FLAGS.has(norm) && i + 1 < rest.length) {
        skipIndices.add(i + 1);
      } else if (norm.startsWith('--eval=')) {
        skipIndices.add(i);
      }
      if (!/\s/.test(tok) && !/['"`]/.test(tok)) continue;
      const writes = INLINE_WRITE_API_RE.test(tok);
      if (writes) inlineMutated = true;
      const folded = tok.replace(/(['"])((?:\\.|(?!\1)[^\\])*)\1\s*\+\s*(['"])((?:\\.|(?!\3)[^\\])*)\3/g, '$1$2$4$1');
      for (const lit of inlineCodeLiterals(tok)) {
        if (NON_PATH_INLINE_LITERALS.has(lit.toLowerCase())) continue;
        push(lit, writes);
      }
      if (/\bcreateReceipt\b/.test(folded)) {
        push(path.join('.stackpowers', 'receipt.json'), true, false, { spBlockedKind: 'evidence-create' });
      }
      if (/\bcloseContract\b/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true, false, { spBlockedKind: 'contract-close' });
      }
      if (/\breviseContract\b/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true, false, { contractRevise: true, spBlockedKind: 'contract-revise' });
      }
      if (writes && /\.stackpowers/.test(folded) && /contract\.json/.test(folded)) {
        push(path.join('.stackpowers', 'contract.json'), true);
      }
      if (writes && /rmtree|rmdir|rmSync/i.test(folded) && /\.stackpowers/.test(folded)) {
        push('.stackpowers', true, true);
      }
    }
  }
  if (exe === 'find' && rest.some((t) => /^-(?:delete|exec|execdir)$/i.test(t))) {
    for (const d of rest.filter((t) => !t.startsWith('-') && t !== ';')) push(d, true, true);
    return true;
  }
  if (NON_PATH_ARG_EXES.has(exe)) return inlineMutated;
  const isSearch = SEARCH_EXES.has(exe);
  const isPsSearch = exe === 'select-string' || exe === 'sls';
  const isCopy = COPY_SHELL_EXE_RE.test(exe);
  const destructive = DESTRUCTIVE_SHELL_EXE_RE.test(exe);
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    if (skipIndices.has(i)) continue;
    const tok = rest[i];
    if (tok === '--') continue;
    if (exe === 'dd' && /^(?:if|of)=/.test(tok)) {
      push(tok.slice(3), tok.startsWith('of='));
      continue;
    }
    if (exe === 'findstr' && tok.startsWith('/')) {
      const fsw = /^\/([fg]):(.+)$/i.exec(tok);
      if (fsw) push(stripOuterQuotes(fsw[2]), false, false);
      continue;
    }
    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=');
      const colon = tok.indexOf(':');
      const hasEq = eq > 1;
      const hasPsColon =
        !hasEq &&
        colon > 1 &&
        !(colon === 2 && /^[\\/]$/.test(tok[3] || '')) &&
        !/^-[a-zA-Z][A-Za-z]:[\\/]/.test(tok);
      const sepIdx = hasEq ? eq : hasPsColon ? colon : -1;
      if (sepIdx > 1) {
        const flagLower = normalizeFlagToken(tok.slice(0, sepIdx)).toLowerCase();
        if (isPsSearch && /^-(?:pattern|context|encoding|include|exclude)$/.test(flagLower)) continue;
        if (exe === 'findstr' && /^-[cd]$/.test(flagLower)) continue;
        const isCopySrc = isCopy && (isPsPathFlag(flagLower) || flagLower === '-source');
        const isCopyDst = isCopy && (isPsDestFlag(flagLower) || /^-(?:target|t)$/.test(flagLower) || flagLower === '--target-directory');
        const flagWrite = isCopy
          ? (isCopySrc ? false : isCopyDst ? true : (segMutating || inlineMutated))
          : (segMutating || inlineMutated);
        const rawVal = stripOuterQuotes(tok.slice(sepIdx + 1));
        const items = rawVal.includes(',')
          ? rawVal.split(',').map((s) => stripOuterQuotes(s)).filter(Boolean)
          : [rawVal];
        for (const item of items) push(item, flagWrite, destructive);
      }
      continue;
    }
    positionals.push({ tok, prev: rest[i - 1] || '' });
  }
  if (isSearch) collectUnfilteredSearchSecretRefs(exe, rest, segDir, push);
  const hasFindstrExplicitPattern = exe === 'findstr' && rest.some((t) => /^[/-][cg]:/i.test(t));
  positionals.forEach(({ tok, prev }, idx) => {
    const prevFlag = normalizeFlagToken(prev).toLowerCase();
    if (isPsSearch && /^-(?:pattern|context|encoding|include|exclude)$/i.test(prevFlag)) return;
    const isExplicitPsPath = isPsSearch && isPsPathFlag(prevFlag);
    // Skip the pattern argument for grep/rg/findstr so `grep .env README.md` does not false-positive.
    if (isSearch && !isExplicitPsPath && !hasFindstrExplicitPattern && idx === 0 && positionals.length > 1) return;
    const isDest =
      isPsDestFlag(prevFlag) ||
      /^-(?:target|t)$/i.test(prevFlag) ||
      prevFlag === '--target-directory' ||
      (!(isPsPathFlag(prevFlag) || prevFlag === '-source') && idx === positionals.length - 1);
    push(tok, isCopy ? isDest : (segMutating || inlineMutated), destructive);
  });
  return inlineMutated;
}
