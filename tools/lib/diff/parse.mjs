import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract, resolveAuthority } from '../authority.mjs';

export { isReadOnlyContract, resolveAuthority };

export function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizePosix(p) {
  const raw = String(p || '').replace(/\\/g, '/');
  if (!raw || raw === './') return '';
  return raw === '.' ? '.' : path.posix.normalize(raw).replace(/^\.\//, '').replace(/^\.$/, '');
}

export function unquoteGitPath(rawToken) {
  const s = String(rawToken || '').trim();
  if (!s.startsWith('"')) return s;
  const bytes = [];
  let i = 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') break;
    if (ch === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if (next >= '0' && next <= '7') {
        const octM = s.slice(i + 1, i + 4).match(/^[0-7]{1,3}/);
        if (octM) {
          bytes.push(parseInt(octM[0], 8));
          i += 1 + octM[0].length;
          continue;
        }
      }
      if (next === 'x' && /^[0-9a-fA-F]{2}/.test(s.slice(i + 2, i + 4))) {
        bytes.push(parseInt(s.slice(i + 2, i + 4), 16));
        i += 4;
        continue;
      }
      const escMap = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
      if (escMap[next] !== undefined) bytes.push(escMap[next]);
      else for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
      i += 2;
      continue;
    }
    const chFull = String.fromCodePoint(s.codePointAt(i));
    for (const b of Buffer.from(chFull, 'utf8')) bytes.push(b);
    i += chFull.length;
  }
  return Buffer.from(bytes).toString('utf8');
}

export function parseDiffHeaderPath(rawPath, prefixToStrip = null) {
  const decoded = unquoteGitPath(rawPath);
  return normalizePosix(prefixToStrip && decoded.startsWith(prefixToStrip) ? decoded.slice(prefixToStrip.length) : decoded);
}

function readGitDiffToken(str, startIdx) {
  let pos = startIdx;
  while (pos < str.length && /\s/.test(str[pos])) pos++;
  if (pos >= str.length) return null;
  if (str[pos] === '"') {
    let i = pos + 1;
    while (i < str.length) {
      if (str[i] === '\\') {
        i += 2;
        continue;
      }
      if (str[i] === '"') {
        return { token: str.slice(pos, i + 1), nextIdx: i + 1 };
      }
      i++;
    }
    return { token: str.slice(pos), nextIdx: str.length };
  }
  let end = pos;
  while (end < str.length && !/\s/.test(str[end])) end++;
  return { token: str.slice(pos, end), nextIdx: end };
}

export function parseGitDiffHeaderPaths(rest) {
  const s = String(rest || '').trim();
  if (!s) return null;
  if (s.startsWith('"')) {
    const first = readGitDiffToken(s, 0);
    if (!first) return null;
    const second = readGitDiffToken(s, first.nextIdx);
    if (!second) return null;
    return {
      oldFile: parseDiffHeaderPath(first.token, 'a/'),
      newFile: parseDiffHeaderPath(second.token, 'b/'),
    };
  }
  const qSplit = s.match(/^a\/(.+?)\s+("b\/.+")$/);
  if (qSplit) {
    return {
      oldFile: normalizePosix(qSplit[1]),
      newFile: parseDiffHeaderPath(qSplit[2], 'b/'),
    };
  }
  const m = s.match(/^a\/(.+?)\s+b\/(.+)$/);
  if (!m) return null;
  return {
    oldFile: normalizePosix(m[1]),
    newFile: normalizePosix(m[2]),
  };
}

export function parseUnifiedDiff(diffText = '') {
  const files = [];
  let current = null;
  let currentHunk = null;
  let oldLineCursor = 1;
  let newLineCursor = 1;

  const pushCurrent = () => {
    if (!current) return;
    if (!current.file) {
      current.file = current.newFile || current.oldFile || current.renameTo || current.renameFrom || 'unknown';
    }
    files.push(current);
    current = null;
    currentHunk = null;
  };

  for (const rawLine of String(diffText || '').split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      pushCurrent();
      const parsedHeader = parseGitDiffHeaderPaths(rawLine.slice('diff --git '.length));
      current = {
        oldFile: parsedHeader ? parsedHeader.oldFile : null,
        newFile: parsedHeader ? parsedHeader.newFile : null,
        file: parsedHeader ? parsedHeader.newFile : null,
        status: 'modified',
        renameFrom: null,
        renameTo: null,
        addedLines: [],
        removedLines: [],
        hunks: [],
      };
      continue;
    }

    if (!current && rawLine.startsWith('--- ')) {
      current = {
        oldFile: null,
        newFile: null,
        file: null,
        status: 'modified',
        renameFrom: null,
        renameTo: null,
        addedLines: [],
        removedLines: [],
        hunks: [],
      };
    }
    if (!current) continue;

    if (rawLine.startsWith('@@')) {
      const hm = rawLine.match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
      const oldStart = hm ? Number(hm[1]) : 1;
      const oldCount = hm && hm[2] !== undefined ? Number(hm[2]) : 1;
      const newStart = hm ? Number(hm[3]) : 1;
      const newCount = hm && hm[4] !== undefined ? Number(hm[4]) : 1;
      oldLineCursor = oldStart;
      newLineCursor = newStart;
      currentHunk = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        newEnd: newStart + Math.max(0, newCount - 1),
        addedLines: [],
        removedLines: [],
        modifiedNewLines: [],
        newLines: [],
      };
      current.hunks.push(currentHunk);
      continue;
    }

    if (rawLine.startsWith('new file mode')) {
      current.status = 'added';
    } else if (rawLine.startsWith('deleted file mode')) {
      current.status = 'deleted';
    } else if (rawLine.startsWith('rename from ')) {
      current.renameFrom = parseDiffHeaderPath(rawLine.slice('rename from '.length));
      current.oldFile = current.renameFrom;
      current.status = 'renamed';
    } else if (rawLine.startsWith('rename to ')) {
      current.renameTo = parseDiffHeaderPath(rawLine.slice('rename to '.length));
      current.newFile = current.renameTo;
      current.file = current.renameTo;
      current.status = 'renamed';
    } else if (rawLine.startsWith('--- ')) {
      if (rawLine.startsWith('--- /dev/null')) {
        current.oldFile = null;
        current.status = 'added';
      } else {
        current.oldFile = parseDiffHeaderPath(rawLine.slice(4), 'a/');
      }
    } else if (rawLine.startsWith('+++ ')) {
      if (rawLine.startsWith('+++ /dev/null')) {
        current.newFile = null;
        current.status = 'deleted';
        current.file = current.oldFile;
      } else {
        current.newFile = parseDiffHeaderPath(rawLine.slice(4), 'b/');
        current.file = current.newFile;
      }
    } else if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      const added = rawLine.slice(1);
      current.addedLines.push(added);
      if (currentHunk) {
        currentHunk.addedLines.push(added);
        currentHunk.modifiedNewLines.push(newLineCursor);
        currentHunk.newLines.push({ text: added, isAdded: true });
        newLineCursor++;
      }
    } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      const removed = rawLine.slice(1);
      current.removedLines.push(removed);
      if (currentHunk) {
        currentHunk.removedLines.push(removed);
        currentHunk.modifiedNewLines.push(newLineCursor);
        oldLineCursor++;
      }
    } else if (rawLine.startsWith(' ')) {
      if (currentHunk) {
        currentHunk.newLines.push({ text: rawLine.slice(1), isAdded: false });
        oldLineCursor++;
        newLineCursor++;
      }
    }
  }

  pushCurrent();
  return files;
}

export function isDeferredWorkPath(filePath) {
  const norm = normalizePosix(filePath);
  return (
    norm === '.stackpowers/deferred-work.md' ||
    norm === 'deferred-work.md' ||
    norm.endsWith('/.stackpowers/deferred-work.md')
  );
}

const EXEMPT_STATE_DATA_RE = /^\.stackpowers\/.+\.(?:json|diff|patch|log|txt|md|ya?ml|tsv)$/i;
const EXEMPT_RUNS_DATA_RE = /^\.stackpowers\/runs\/.+\.(?:jsonl?|diff|patch|log|txt|md|ya?ml|tsv)$/i;
const EXEMPT_VERIFIER_RE = /^\.stackpowers\/(?:verify|verifiers)\/.+$/i;
const EXEMPT_CONTRACT_PATH_RE = /^\.stackpowers\/contract\.json$/i;

export function isExemptStatePath(filePath, contract, options = null) {
  const norm = normalizePosix(filePath);
  if (isReadOnlyContract(contract)) {
    // Allow newly saved (untracked/added) .stackpowers/contract.json from --save-readonly
    // and untracked/added starter verifiers (.stackpowers/verify/* or verifiers/*),
    // while still failing tracked modifications/deletions/renames (contract/verifier tampering).
    if (EXEMPT_CONTRACT_PATH_RE.test(norm) || EXEMPT_VERIFIER_RE.test(norm)) {
      if (options && (options.tracked === true || (options.status && options.status !== 'added'))) {
        return false;
      }
      return true;
    }
    return false;
  }
  if (isDeferredWorkPath(filePath)) return true;
  return EXEMPT_RUNS_DATA_RE.test(norm) || EXEMPT_STATE_DATA_RE.test(norm) || EXEMPT_VERIFIER_RE.test(norm);
}

export function globToRegex(pattern) {
  const norm = normalizePosix(pattern);
  if (norm.endsWith('/') && !norm.includes('*')) {
    return new RegExp(`^${escapeRegex(norm)}`);
  }
  const body = norm.replace(/\*\*\/|\*\*|\*|[^*]+/g, (tok) => {
    if (tok === '**/') return '(?:.*/)?';
    if (tok === '**') return '.*';
    if (tok === '*') return '[^/]*';
    return escapeRegex(tok);
  });
  return new RegExp(`^${body}$`);
}

export function pathMatchesAllowed(filePath, allowedPatterns, { caseInsensitive = process.platform === 'win32', deniedPatterns = [] } = {}) {
  if (!Array.isArray(allowedPatterns) || !allowedPatterns.length) return false;
  const norm = normalizePosix(filePath);
  if (!norm || norm === '..' || norm.startsWith('../') || norm.startsWith('/') || /^[a-zA-Z]:(?:\/|$)/.test(norm)) return false;
  const cmp = caseInsensitive ? norm.toLowerCase() : norm;
  const hit = (raw) => {
    const p = normalizePosix(raw);
    const pCmp = caseInsensitive ? p.toLowerCase() : p;
    return Boolean(p) && (cmp === pCmp || (pCmp.endsWith('/') && cmp.startsWith(pCmp)) || (!pCmp.includes('*') && cmp.startsWith(`${pCmp}/`)) || globToRegex(pCmp).test(cmp));
  };
  const clean = (arr) => (Array.isArray(arr) ? arr : []).filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
  const items = clean(allowedPatterns);
  const pos = items.filter((s) => !s.startsWith('!'));
  const neg = [...items.filter((s) => s.startsWith('!')).map((s) => s.slice(1).trim()), ...clean(deniedPatterns).map((s) => s.replace(/^!/, '').trim())].filter(Boolean);
  return pos.length > 0 && !neg.some(hit) && pos.some(hit);
}

export function resolveGitWorktreeRoot(dir) {
  if (!dir) return null;
  try {
    const inside = execFileSync('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    if (inside !== 'true') return null;
    const top = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

export function verifyGitRef(repoRoot, ref) {
  if (!ref || typeof ref !== 'string' || !ref.trim()) {
    return { ok: false, error: 'Empty git ref' };
  }
  const clean = ref.trim();
  if (clean.startsWith('-')) {
    return { ok: false, error: `Invalid git ref "${clean}": must not start with "-"` };
  }
  try {
    execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${clean}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return { ok: true };
  } catch {
    return { ok: false, error: `Invalid or unknown git ref: ${clean}` };
  }
}

export function resolveContractBaseSha(repoRoot, rawBaseSha) {
  if (!repoRoot || typeof rawBaseSha !== 'string') return null;
  const clean = rawBaseSha.trim();
  if (!clean || clean.startsWith('-')) return null;
  try {
    const sha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${clean}^{commit}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(sha)) return null;
    execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', sha, 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    });
    return sha;
  } catch { return null; }
}

export function readGitFileAtRef(repoRoot, ref, relFile) {
  if (!repoRoot || !ref || !relFile) return null;
  const norm = normalizePosix(relFile);
  try {
    return execFileSync('git', ['-C', repoRoot, 'show', `${ref}:${norm}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
  } catch {
    return null;
  }
}
