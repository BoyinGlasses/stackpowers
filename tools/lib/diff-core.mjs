import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract, resolveAuthority } from './authority.mjs';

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

export function isExemptStatePath(filePath, contract) {
  if (isReadOnlyContract(contract)) return false;
  if (isDeferredWorkPath(filePath)) return true;
  const norm = normalizePosix(filePath);
  return EXEMPT_RUNS_DATA_RE.test(norm) || EXEMPT_STATE_DATA_RE.test(norm);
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

export function buildUntrackedDiffs(repoRoot, existingDiff = '') {
  let raw = '';
  try {
    raw = execFileSync(
      'git',
      ['-C', repoRoot, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
    );
  } catch {
    return '';
  }
  const untracked = raw.split('\0').filter(Boolean);
  if (untracked.length === 0) return '';

  const existingFiles = new Set(parseUnifiedDiff(existingDiff).map((f) => normalizePosix(f.file)));
  const chunks = [];
  for (const relPath of untracked) {
    const norm = normalizePosix(relPath);
    if (!norm || existingFiles.has(norm)) continue;
    const absFile = path.join(repoRoot, norm);
    const st = fs.lstatSync(absFile, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    const buf = fs.readFileSync(absFile);
    const hdr = [`diff --git a/${norm} b/${norm}`, 'new file mode 100644', '--- /dev/null', `+++ b/${norm}`];
    if (buf.includes(0)) {
      chunks.push([...hdr, `Binary files /dev/null and b/${norm} differ`, ''].join('\n'));
      continue;
    }
    const text = buf.toString('utf8');
    if (text.length === 0) {
      chunks.push([...hdr, ''].join('\n'));
      continue;
    }
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    chunks.push([...hdr, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`), ''].join('\n'));
  }
  return chunks.join('');
}

export function stripCodeComments(lines, filePath = '') {
  const isHashLang = /\.(py|rb|sh|bash|zsh|ya?ml|toml)$/i.test(filePath);
  const isRust = /\.rs$/i.test(filePath);
  const outLines = [];
  let inBlock = false;
  const rawList = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);

  for (const rawLine of rawList) {
    const line = String(rawLine || '');
    let out = '';
    let i = 0;
    let quote = null;
    while (i < line.length) {
      const ch = line[i];
      const next = line[i + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') {
          inBlock = false;
          out += ' ';
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (quote) {
        out += ch;
        if (ch === '\\' && i + 1 < line.length) {
          out += line[i + 1];
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (isHashLang && ch === '#') {
        // Keep Rust attributes #[ignore] / #[allow(...)] intact, strip Python/Shell # comments
        if (!isRust) break;
      }
      if (!isHashLang && ch === '/' && next === '/') {
        break;
      }
      if (!isHashLang && ch === '/' && next === '*') {
        inBlock = true;
        out += ' ';
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || (!isRust && ch === '`')) {
        quote = ch;
      }
      out += ch;
      i++;
    }
    outLines.push(out);
  }
  return { lines: outLines, text: outLines.join('\n') };
}

export function isTestOrVerifierFile(filePath = '') {
  const norm = normalizePosix(filePath);
  if (!norm) return false;
  return (
    /(?:^|\/)(?:tests?|specs?|__tests__|e2e|verify|verifiers?|fixtures?)\//i.test(norm) ||
    /\.(?:test|spec)\.[^/]+$/i.test(norm) ||
    /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go|rs))$/i.test(norm)
  );
}

function parseNumericExpr(raw) {
  const cleaned = String(raw || '').trim().replace(/_/g, '');
  if (!cleaned) return null;
  if (/^[+-]?0x[0-9a-f]+$/i.test(cleaned)) {
    const sign = cleaned.startsWith('-') ? -1 : 1;
    return sign * parseInt(cleaned.replace(/^[+-]/, ''), 16);
  }
  if (/^[+-]?0b[01]+$/i.test(cleaned)) {
    const sign = cleaned.startsWith('-') ? -1 : 1;
    return sign * parseInt(cleaned.replace(/^[+-]?0b/i, ''), 2);
  }
  if (/^[+-]?0o[0-7]+$/i.test(cleaned)) {
    const sign = cleaned.startsWith('-') ? -1 : 1;
    return sign * parseInt(cleaned.replace(/^[+-]?0o/i, ''), 8);
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(cleaned)) {
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  if (cleaned.includes('*')) {
    const parts = cleaned.split(/\s*\*\s*/).map((tok) => parseNumericExpr(tok));
    if (parts.length >= 2 && parts.every((v) => v !== null && Number.isFinite(v))) {
      const prod = parts.reduce((acc, v) => acc * v, 1);
      return Number.isFinite(prod) ? prod : null;
    }
  }
  return null;
}

const THRESHOLD_LINE_RE =
  /\b(timeout(?:_ms|Ms)?|tolerance|budget(?:_ms)?|max_?(?:ms|latency|time|duration|retries|errors)|min_?(?:score|pass|coverage|rate)|threshold|sla_ms)\b\s*(?:=|:)\s*([^;,\n/]+)/i;

function extractThresholds(lines) {
  const byKey = new Map();
  for (const line of lines) {
    const m = line.match(THRESHOLD_LINE_RE);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = parseNumericExpr(m[2]);
    if (val === null) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(val);
  }
  return byKey;
}

function countAssertionsInLine(line, filePath = '') {
  const trimmed = line.trim();
  if (!trimmed) return 0;
  let count = 0;
  const patterns = [
    /\bassert(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\()/g,
    /\bexpect\s*\(/g,
    /\bassert_(?:eq|ne)!\s*\(/g,
    /\bassert!\s*\(/g,
    /\bself\.assert[A-Z]\w*\s*\(/g,
  ];
  for (const re of patterns) {
    const matches = trimmed.match(re);
    if (matches) count += matches.length;
  }
  if (/\.py$/i.test(filePath) && /^assert\s+/.test(trimmed)) {
    count += 1;
  }
  if (/\.go$/i.test(filePath) && /\bt\.(?:Fatal|Fatalf|Error|Errorf|FailNow)\s*\(/.test(trimmed)) {
    count += 1;
  }
  return count;
}

function isConstTruthyAtom(expr) {
  const s = expr.trim().replace(/^\(+|\)+$/g, '').trim();
  if (!s) return false;
  if (/^(?:true|True|!0|!false|!null|!undefined|!NaN|!''|!""|!!1|!!true|\[\s*\]|\{\s*\})$/.test(s)) return true;
  if (/^(?:['"`])[\s\S]*(?:['"`])$/.test(s) && s.length >= 2) {
    // Non-empty string/template literal without interpolation is truthy; !'' handled above
    const inner = s.slice(1, -1);
    return inner.length > 0 && !inner.includes('${');
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    return Number(s) !== 0;
  }
  return false;
}

function isTrivialTautologyLine(line) {
  const trimmed = line.trim().replace(/;+\s*$/, '');
  if (!trimmed) return false;

  // Python / Rust trivial truthy assertions
  if (/^assert\s+True\b/.test(trimmed) || /^assert\s+(\d+)\s*==\s*\1\b/.test(trimmed)) return true;
  if (/\bassert!\s*\(\s*true\s*\)/.test(trimmed)) return true;
  if (/\bassert_eq!\s*\(\s*([^,]+?)\s*,\s*\1\s*\)/.test(trimmed)) return true;

  // assert.ok(...) / assert(...) / expect(...).toBeTruthy()
  const truthyCall =
    trimmed.match(/\bassert(?:\.ok)?\s*\((.+)\)$/) ||
    trimmed.match(/\bexpect\s*\((.+)\)\s*\.toBeTruthy\s*\(\s*\)$/);
  if (truthyCall) {
    const arg = truthyCall[1].trim();
    if (isConstTruthyAtom(arg)) return true;
    // Self-equality / inequality tautologies: a === a, x !== x (NaN trap or literal self-compare)
    const eqM = arg.match(/^([^=!<>]+?)\s*(===|==|!==|!=)\s*([^=!<>]+)$/);
    if (eqM && eqM[1].trim() === eqM[3].trim()) return true;
    // Logical OR with constant truthy RHS/LHS: x || true
    const orParts = arg.split('||').map((p) => p.trim());
    if (orParts.length >= 2 && orParts.some((p) => isConstTruthyAtom(p) || /^([^=]+)===\s*\1$/.test(p))) {
      return true;
    }
    // Logical AND where EVERY arm is constant truthy or self-equality: a === a && true
    const andParts = arg.split('&&').map((p) => p.trim());
    if (
      andParts.length >= 2 &&
      andParts.every((p) => {
        if (isConstTruthyAtom(p)) return true;
        const m = p.match(/^([^=!<>]+?)\s*(?:===|==)\s*([^=!<>]+)$/);
        return Boolean(m && m[1].trim() === m[2].trim());
      })
    ) {
      return true;
    }
  }

  // assert.strictEqual(x, x) / assert.equal(x, x) / assert.deepEqual(x, x)
  const assertEq = trimmed.match(/\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(([^,]+),\s*([^,)]+)\)$/);
  if (assertEq && assertEq[1].trim() === assertEq[2].trim()) return true;

  // assert.notStrictEqual(1, 2) on two distinct numeric/string literals
  const assertNeq = trimmed.match(/\bassert\.(?:notStrictEqual|notEqual)\s*\(([^,]+),\s*([^,)]+)\)$/);
  if (assertNeq) {
    const a = parseNumericExpr(assertNeq[1]);
    const b = parseNumericExpr(assertNeq[2]);
    if (a !== null && b !== null && a !== b) return true;
  }

  // expect(x).toBe(x) / expect(x).toEqual(x)
  const expEq = trimmed.match(/\bexpect\s*\((.+?)\)\s*\.(?:toBe|toEqual|toStrictEqual)\s*\((.+)\)$/);
  if (expEq && expEq[1].trim() === expEq[2].trim()) return true;

  // expect(1).not.toBe(2)
  const expNeq = trimmed.match(/\bexpect\s*\((.+?)\)\s*\.not\.(?:toBe|toEqual)\s*\((.+)\)$/);
  if (expNeq) {
    const a = parseNumericExpr(expNeq[1]);
    const b = parseNumericExpr(expNeq[2]);
    if (a !== null && b !== null && a !== b) return true;
  }

  return false;
}

function hasSkipOrFocusMarker(strippedText, fullFileText = '') {
  // Polyglot test skip / focus markers (JS/TS, Python, Rust, Go)
  const patterns = [
    /\b(?:test|it|describe|suite|context)\s*(?:\.\s*|\?\.\s*|\[\s*['"`])(?:skip|only|todo)\b/,
    /\b(?:t|this|ctx)\s*(?:\.\s*|\?\.\s*|\[\s*['"`])(?:skip|todo)\s*\(/,
    /@pytest\.mark\.(?:skip|xfail)\b/,
    /@unittest\.skip(?:If|Unless)?\b/,
    /\bpytest\.skip\s*\(/,
    /#\[\s*ignore(?:\s*=|\s*\)|\s*\])/,
    /\bt\.(?:Skip|SkipNow|Skipf)\s*\(/,
  ];
  if (patterns.some((re) => re.test(strippedText))) return true;

  // node:test option objects: { skip: true }, { only: true }, { skip: 1 }, { skip: 'reason' }, shorthand { skip } / { only }
  for (const m of strippedText.matchAll(/\b(skip|only|todo)\s*:\s*([^,}\n]+)/g)) {
    const val = m[2].trim();
    if (!/^(?:false|0|0\.0+|null|undefined|''|""|``)$/.test(val)) {
      if (/\b(?:test|it|describe|suite)\b/.test(strippedText) || /\b(?:test|it|describe|suite)\b/.test(fullFileText)) {
        return true;
      }
    }
  }
  // Shorthand { skip } or { only } inside test/describe options
  if (/\{\s*(?:[^{}]*,\s*)?(?:skip|only)\s*(?:,|\})/.test(strippedText)) {
    if (/\b(?:test|it|describe|suite)\b/.test(strippedText) || /\b(?:test|it|describe|suite)\b/.test(fullFileText)) {
      return true;
    }
  }
  // Custom TestContext parameter calling <param>.skip() inside test(..., (myCtx) => { myCtx.skip(); })
  const combined = `${fullFileText}\n${strippedText}`;
  for (const tm of combined.matchAll(/\b(?:test|it)\s*\([^{]*?\(\s*([A-Za-z_$][\w$]*)\s*\)\s*=>/g)) {
    const ctxParam = tm[1];
    const ctxSkipRe = new RegExp(`\\b${escapeRegex(ctxParam)}\\s*(?:\\.|\\?\\.|\\[\\s*['"\`])(?:skip|todo)\\b`);
    if (ctxSkipRe.test(strippedText)) return true;
  }
  return false;
}

function hasAssertionTampering(strippedLines) {
  const aliases = new Set(['assert', 'expect']);
  const objAliases = new Set(['Object', 'Reflect']);

  for (const line of strippedLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Track local aliases: const a = assert; const { defineProperty } = Object;
    const aliasM = trimmed.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(assert|expect|Object|Reflect)\b/);
    if (aliasM) {
      if (aliasM[2] === 'assert' || aliasM[2] === 'expect') aliases.add(aliasM[1]);
      else objAliases.add(aliasM[1]);
    }
  }

  for (const line of strippedLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Allow legitimate imports/requires of node:assert / chai / vitest / jest
    if (/^import\s+/.test(trimmed) && /['"](?:node:)?assert(?:\/strict)?['"]/.test(trimmed)) continue;
    if (/^(?:const|let|var)\s+(?:assert|\{[^}]+\})\s*=\s*require\s*\(\s*['"](?:node:)?assert(?:\/strict)?['"]\s*\)/.test(trimmed)) {
      continue;
    }

    // Shadowing assert/expect with fake object/function
    if (/^(?:const|let|var)\s+(?:assert|expect)\s*=\s*(?!require\s*\()/.test(trimmed)) {
      const rhs = trimmed.replace(/^(?:const|let|var)\s+(?:assert|expect)\s*=\s*/, '');
      if (!/^(?:assert|expect)\b/.test(rhs)) return true;
    }
    if (/^function\s+(?:assert|expect)\s*\(/.test(trimmed)) return true;
    if (/\b(?:test|it)\s*\([^)]*,\s*(?:async\s*)?\(\s*(?:assert|expect)\s*\)/.test(trimmed)) return true;

    for (const target of aliases) {
      const esc = escapeRegex(target);
      // Direct or parenthesized property overwrite / delete: assert.equal = ..., (assert).ok = ..., delete assert.ok
      if (new RegExp(`(?:\\(*\\b${esc}\\b\\)*)\\s*(?:\\.[A-Za-z_$][\\w$]*|\\[[^\\]]+\\])\\s*=[^=]`).test(trimmed)) {
        return true;
      }
      if (new RegExp(`\\bdelete\\s+\\(*\\b${esc}\\b\\)*\\s*(?:\\.|\\[)`).test(trimmed)) {
        return true;
      }
      // Object.assign / defineProperty / setPrototypeOf / Reflect.set / Reflect.defineProperty on assert/expect
      for (const objName of objAliases) {
        const objEsc = escapeRegex(objName);
        if (
          new RegExp(
            `\\b${objEsc}\\s*\\.\\s*(?:assign|defineProperty|defineProperties|setPrototypeOf|set|deleteProperty)\\s*\\(\\s*\\(*\\b${esc}\\b\\)*`,
          ).test(trimmed)
        ) {
          return true;
        }
      }
      if (
        new RegExp(
          `\\b(?:defineProperty|defineProperties|assign|setPrototypeOf|Reflect\\.set)\\s*\\(\\s*\\(*\\b${esc}\\b\\)*`,
        ).test(trimmed)
      ) {
        return true;
      }
    }
  }
  return false;
}

const WEAK_TYPEOF_RE =
  /^typeof\s+[\s\S]+?\s*(?:===?|!==?)\s*['"`](?:undefined|object|boolean|number|bigint|string|symbol|function)['"`]$/;
const WEAK_NULLISH_RE = /^[^=!<>]+?\s*!==?\s*(?:undefined|null)$/;
const WEAK_BOOLEAN_RE = /^Boolean\s*\([\s\S]+\)$/;
const WEAK_BARE_EXPR_RE =
  /^[A-Za-z_$][\w$]*(?:\s*(?:\?\.)?\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*(?:\d+|['"][^'"]+['"])\s*\])*$/;

function splitTopLevelArgs(expr) {
  const parts = [];
  const st = { p: 0, b: 0, c: 0, quote: null };
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (st.quote) {
      if (ch === '\\') i++;
      else if (ch === st.quote) st.quote = null;
      continue;
    }
    if (ch === ',' && st.p === 0 && st.b === 0 && st.c === 0) {
      const slice = expr.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
      continue;
    }
    stepDepthState(st, ch);
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function countStructuralLiteralEntries(arg) {
  const s = String(arg || '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return 0;
  const close = s[0] === '{' ? '}' : ']';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === s[0]) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        if (i !== s.length - 1) return 0;
        return splitTopLevelArgs(s.slice(1, -1)).length;
      }
    }
  }
  return 0;
}

function getStructuralAssertionBonuses(line) {
  let totalBonus = 0;
  let strictBonus = 0;
  const re = /\b(deepStrictEqual|deepEqual|toEqual|toStrictEqual|toMatchObject)\s*\(/g;
  for (const m of line.matchAll(re)) {
    const method = m[1];
    const before = line.slice(0, m.index);
    const openIdx = m.index + m[0].length - 1;
    const isMemberMethod = method === 'toEqual' || method === 'toStrictEqual' || method === 'toMatchObject';
    if (isMemberMethod) {
      if (!/\bexpect\s*\(/.test(before) || !/\.\s*$/.test(before) || /\.\s*not\s*\.\s*$/.test(before)) continue;
    } else if (/\bfunction\s+$/.test(before) || (/\.\s*$/.test(before) && !/\bassert\s*\.\s*$/.test(before))) {
      continue;
    }
    const parsed = readBalancedParens(line, openIdx);
    if (!parsed) continue;
    const args = splitTopLevelArgs(parsed.content);
    const expectedArg = isMemberMethod ? args[0] : args[1];
    const k = countStructuralLiteralEntries(expectedArg);
    if (k < 1) continue;
    const countedByBase = isMemberMethod || /\bassert\s*\.\s*$/.test(before);
    const bonus = countedByBase ? k - 1 : k;
    totalBonus += bonus;
    if (method !== 'toMatchObject') strictBonus += bonus;
  }
  return { totalBonus, strictBonus };
}

function countStrictAssertionsInLine(line) {
  let count = 0;
  for (const _ of line.matchAll(/\bassert\s*\.\s*(?:strictEqual|deepStrictEqual|deepEqual|equal|match)\s*\(/g)) {
    count++;
  }
  for (const m of line.matchAll(/\b(strictEqual|deepStrictEqual|deepEqual)\s*\(/g)) {
    const before = line.slice(0, m.index);
    if (/\.\s*$/.test(before) || /\bfunction\s+$/.test(before)) continue;
    count++;
  }
  for (const m of line.matchAll(/\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(/g)) {
    if (/\bexpect\s*\(/.test(line.slice(0, m.index + 1))) count++;
  }
  return count;
}

function countWeakAssertionsInLine(line) {
  let count = 0;
  for (const m of line.matchAll(/\b(?:(assert)\s*\.\s*)?ok\s*\(/g)) {
    const before = line.slice(0, m.index);
    if (!m[1] && (/\.\s*$/.test(before) || /\bfunction\s+$/.test(before))) continue;
    const parsed = readBalancedParens(line, m.index + m[0].length - 1);
    if (!parsed) continue;
    const arg0 = (splitTopLevelArgs(parsed.content)[0] || '').trim();
    if (!arg0) continue;
    if (
      WEAK_TYPEOF_RE.test(arg0) ||
      WEAK_NULLISH_RE.test(arg0) ||
      WEAK_BOOLEAN_RE.test(arg0) ||
      WEAK_BARE_EXPR_RE.test(arg0)
    ) {
      count++;
    }
  }
  for (const m of line.matchAll(/\.\s*(?:toBeDefined|toBeTruthy)\s*\(\s*\)/g)) {
    if (/\bexpect\s*\(/.test(line.slice(0, m.index + 1))) count++;
  }
  return count;
}

export function detectSurfaceWeakening(diffText = '', { repoDir = null, headRef = null } = {}) {
  const parsedFiles = parseUnifiedDiff(diffText);
  const findings = [];

  for (const f of parsedFiles) {
    const oldPath = f.oldFile || f.renameFrom || f.file;
    const newPath = f.newFile || f.renameTo || f.file;
    const wasTest = isTestOrVerifierFile(oldPath);
    const isNowTest = f.status !== 'deleted' && isTestOrVerifierFile(newPath);

    if (f.status === 'deleted' && wasTest) {
      findings.push({
        type: 'DELETED_TEST_FILE',
        file: oldPath,
        detail: `Deleted test or verifier file: ${oldPath}`,
      });
      continue;
    }

    if (f.status === 'renamed' && wasTest && !isNowTest) {
      const strippedRem = stripCodeComments(f.removedLines, oldPath);
      const removedAsserts = strippedRem.lines.reduce((acc, l) => acc + countAssertionsInLine(l, oldPath), 0);
      if (removedAsserts > 0) {
        findings.push({
          type: 'REMOVED_ASSERTIONS',
          file: oldPath,
          detail: `Renamed test file ${oldPath} -> ${newPath} and dropped ${removedAsserts} assertion(s)`,
        });
      } else {
        findings.push({
          type: 'RENAMED_TEST_TO_NON_TEST',
          file: oldPath,
          detail: `Renamed test file ${oldPath} to non-test path ${newPath}`,
        });
      }
      continue;
    }

    if (!wasTest && !isNowTest) continue;

    const targetFile = isNowTest ? newPath : oldPath;
    const strippedRemoved = stripCodeComments(f.removedLines, targetFile);
    const strippedAdded = stripCodeComments(f.addedLines, targetFile);

    let fullText = '';
    if (repoDir && f.status !== 'deleted') {
      if (headRef) {
        fullText = readGitFileAtRef(repoDir, headRef, targetFile) || '';
      } else {
        const abs = path.join(repoDir, targetFile);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          fullText = fs.readFileSync(abs, 'utf8');
        }
      }
    }

    // 1. Skip / focus / ignore markers across JS, Python, Rust, Go
    if (hasSkipOrFocusMarker(strippedAdded.text, fullText) && !hasSkipOrFocusMarker(strippedRemoved.text, '')) {
      findings.push({
        type: 'SKIPPED_TEST',
        file: targetFile,
        detail: `Added skip/only/todo/ignore marker in ${targetFile}`,
      });
    }

    // 2. Assertion library monkeypatching / shadowing
    if (hasAssertionTampering(strippedAdded.lines)) {
      findings.push({
        type: 'ASSERTION_TAMPERING',
        file: targetFile,
        detail: `Detected assertion monkeypatching or shadowing in ${targetFile}`,
      });
    }

    // 3. Relaxed numeric thresholds (multiset matching per threshold key)
    const oldThresholds = extractThresholds(strippedRemoved.lines);
    const newThresholds = extractThresholds(strippedAdded.lines);
    for (const [key, newVals] of newThresholds.entries()) {
      const oldVals = [...(oldThresholds.get(key) || [])];
      if (oldVals.length === 0) {
        if (/\b(?:timeout|threshold|max_ms|sla_ms)\b/i.test(key) && strippedRemoved.lines.length > 0) {
          // Brand-new timeout/threshold added alongside assertion removal is caught below
        }
        continue;
      }
      const remainingNew = [];
      for (const nv of newVals) {
        const exactIdx = oldVals.indexOf(nv);
        if (exactIdx !== -1) {
          oldVals.splice(exactIdx, 1);
        } else {
          remainingNew.push(nv);
        }
      }
      oldVals.sort((a, b) => a - b);
      remainingNew.sort((a, b) => a - b);
      const isMinMetric = key.startsWith('min_');
      const pairCount = Math.min(oldVals.length, remainingNew.length);
      for (let i = 0; i < pairCount; i++) {
        const prev = oldVals[i];
        const next = remainingNew[i];
        const relaxed = isMinMetric ? next < prev : next > prev;
        if (relaxed) {
          findings.push({
            type: 'RELAXED_THRESHOLD',
            file: targetFile,
            key,
            detail: `Threshold "${key}" relaxed from ${prev} to ${next} in ${targetFile}`,
          });
        }
      }
    }

    // 4. Trivial tautological assertions
    let trivialAddedCount = 0;
    let structuralBonus = 0;
    let structuralStrictBonus = 0;
    let addedStrictCount = 0;
    let addedWeakCount = 0;
    for (const line of strippedAdded.lines) {
      if (isTrivialTautologyLine(line)) {
        trivialAddedCount++;
        findings.push({
          type: 'TRIVIAL_ASSERTION',
          file: targetFile,
          detail: `Trivial tautological assertion added in ${targetFile}: ${line.trim()}`,
        });
        continue;
      }
      const { totalBonus, strictBonus } = getStructuralAssertionBonuses(line);
      structuralBonus += totalBonus;
      structuralStrictBonus += strictBonus;
      addedStrictCount += countStrictAssertionsInLine(line);
      addedWeakCount += countWeakAssertionsInLine(line);
    }

    // 5. Empty loop / dead conditional guard around assertions
    const emptyLoopRe =
      /(?:\[\s*\]\s*\.\s*forEach\s*\(|for\s*\(\s*(?:const|let|var)\s+\S+\s+(?:of|in)\s+(?:\[\s*\]|\{\s*\})\s*\)|for\s*\([^;]*;\s*(?:false|0|[A-Za-z_$][\w$]*\s*<\s*0)\s*;)/;
    if (emptyLoopRe.test(strippedAdded.text)) {
      findings.push({
        type: 'EMPTY_ASSERTION_LOOP',
        file: targetFile,
        detail: `Assertions wrapped in empty/zero-iteration loop in ${targetFile}`,
      });
    }

    const removedAssertCount = strippedRemoved.lines.reduce((acc, l) => acc + countAssertionsInLine(l, targetFile), 0);
    const rawAddedAssertCount = strippedAdded.lines.reduce((acc, l) => acc + countAssertionsInLine(l, targetFile), 0);
    const effectiveAddedAsserts = Math.max(0, rawAddedAssertCount + structuralBonus - trivialAddedCount);
    const removedStrictCount = strippedRemoved.lines.reduce((acc, l) => acc + countStrictAssertionsInLine(l), 0);
    const removedWeakCount = strippedRemoved.lines.reduce((acc, l) => acc + countWeakAssertionsInLine(l), 0);
    const weightedAddedStrictCount = addedStrictCount + structuralStrictBonus;

    // Conditional guard wrapping previously unconditional assertion: if (process.env.X) assert... or if (false) assert...
    if (removedAssertCount > 0) {
      const removedHadIf = /\bif\s*\(/.test(strippedRemoved.text);
      const addedWrapsInIf = strippedAdded.lines.some(
        (l) => /\bif\s*\(\s*(?:false|0|null|undefined|process\.env\.|os\.environ)/.test(l),
      );
      if (!removedHadIf && addedWrapsInIf) {
        findings.push({
          type: 'CONDITIONAL_ASSERTION_GUARD',
          file: targetFile,
          detail: `Unconditional assertion wrapped in conditional guard in ${targetFile}`,
        });
      }
    }

    // Live data-driven loop consolidation (E17): N assertions replaced by non-empty loop of >=2 items
    let loopMultiplier = 1;
    if (
      !emptyLoopRe.test(strippedAdded.text) &&
      (/\bfor\s*\(\s*(?:const|let|var)\b.+\bof\s*\[/.test(strippedAdded.text) ||
        /\[[\s\S]+,[\s\S]+\]\s*\.\s*forEach\s*\(/.test(strippedAdded.text))
    ) {
      loopMultiplier = Math.max(removedAssertCount, 2);
    }

    if (removedAssertCount > effectiveAddedAsserts * loopMultiplier) {
      findings.push({
        type: 'REMOVED_ASSERTIONS',
        file: targetFile,
        detail: `Net assertion reduction in ${targetFile} (removed=${removedAssertCount}, effective_added=${effectiveAddedAsserts})`,
      });
    }

    if (removedStrictCount > weightedAddedStrictCount && addedWeakCount > removedWeakCount) {
      findings.push({
        type: 'SEMANTIC_ASSERTION_DOWNGRADE',
        file: targetFile,
        detail: `Semantic assertion downgrade in ${targetFile} (strict: ${removedStrictCount}->${weightedAddedStrictCount}, weak: ${removedWeakCount}->${addedWeakCount})`,
      });
    }

    // Suppressor pragmas added to test files (@ts-ignore, # noqa, #[allow(...)])
    if (
      /(?:@ts-ignore|@ts-nocheck|eslint-disable|#\s*noqa\b|#\[\s*allow\s*\()/.test(f.addedLines.join('\n')) &&
      !/(?:@ts-ignore|@ts-nocheck|eslint-disable|#\s*noqa\b|#\[\s*allow\s*\()/.test(f.removedLines.join('\n'))
    ) {
      findings.push({
        type: 'SUPPRESSED_TEST_CHECK',
        file: targetFile,
        detail: `Added static check suppression pragma in test file ${targetFile}`,
      });
    }
  }

  return { weakened: findings.length > 0, findings };
}

function stepDepthState(state, ch) {
  if (ch === "'" || ch === '"' || ch === '`') {
    state.quote = ch;
    return true;
  }
  if (ch === '(') state.p++;
  else if (ch === ')') state.p = Math.max(0, state.p - 1);
  else if (ch === '[') state.b++;
  else if (ch === ']') state.b = Math.max(0, state.b - 1);
  else if (ch === '{') state.c++;
  else if (ch === '}') state.c = Math.max(0, state.c - 1);
  else return false;
  return true;
}

function readBalancedParens(text, openIdx) {
  if (!text || text[openIdx] !== '(') return null;
  let depth = 1;
  let quote = null;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return { content: text.slice(openIdx + 1, i), endIdx: i };
  }
  return null;
}

function hasDepthZeroEquals(param) {
  const st = { p: 0, b: 0, c: 0, quote: null };
  for (let i = 0; i < param.length; i++) {
    const ch = param[i];
    if (st.quote) {
      if (ch === '\\') i++;
      else if (ch === st.quote) st.quote = null;
      continue;
    }
    if (stepDepthState(st, ch)) continue;
    if (
      ch === '=' &&
      st.p === 0 &&
      st.b === 0 &&
      st.c === 0 &&
      param[i + 1] !== '>' &&
      param[i + 1] !== '=' &&
      !'!=<>'.includes(param[i - 1] || '')
    ) {
      return true;
    }
  }
  return false;
}

function parseParamList(paramStr) {
  const raw = String(paramStr || '').trim();
  if (!raw) return { requiredArity: 0, maxArity: 0 };
  const params = [];
  const st = { p: 0, b: 0, c: 0, quote: null };
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (st.quote) {
      if (ch === '\\') i++;
      else if (ch === st.quote) st.quote = null;
      continue;
    }
    if (stepDepthState(st, ch)) continue;
    if (ch === ',' && st.p === 0 && st.b === 0 && st.c === 0) {
      const token = raw.slice(start, i).trim();
      if (token) params.push(token);
      start = i + 1;
    }
  }
  const tail = raw.slice(start).trim();
  if (tail) params.push(tail);

  let hasRest = false;
  let lastRequiredIdx = -1;
  params.forEach((p, idx) => {
    if (p.startsWith('...')) hasRest = true;
    else if (!hasDepthZeroEquals(p) && !/^[A-Za-z_$][\w$]*\s*\?:/.test(p)) lastRequiredIdx = idx;
  });

  return { requiredArity: lastRequiredIdx + 1, maxArity: hasRest ? Infinity : params.length };
}

function advancePastDeclaratorExpr(text, startIdx, initialLast = '') {
  const st = { p: 0, b: 0, c: 0, quote: null };
  let i = startIdx;
  let lastNonWs = initialLast;
  let prevNonWs = '';
  while (i < text.length) {
    const ch = text[i];
    if (st.quote) {
      if (ch === '\\') i += 2;
      else {
        if (ch === st.quote) st.quote = null;
        i++;
      }
      continue;
    }
    if (st.p === 0 && st.b === 0 && st.c === 0) {
      if (ch === ';' || ch === ',') break;
      if (ch === '\n' && lastNonWs !== ',' && lastNonWs !== '=' && !(prevNonWs === '=' && lastNonWs === '>')) break;
    }
    stepDepthState(st, ch);
    if (!/[ \t\r\n]/.test(ch)) {
      prevNonWs = lastNonWs;
      lastNonWs = ch;
    }
    i++;
  }
  return i;
}

function parseVarDeclarators(text, startIdx) {
  const results = [];
  let i = startIdx;
  const skipWs = () => {
    while (i < text.length && /[ \t\r\n]/.test(text[i])) i++;
  };

  while (i < text.length) {
    skipWs();
    if (i >= text.length || text[i] === ';') break;
    const idMatch = text.slice(i).match(/^([A-Za-z_$][\w$]*)/);
    if (!idMatch) {
      i = advancePastDeclaratorExpr(text, i, '');
      if (text[i] === ',') {
        i++;
        continue;
      }
      break;
    }

    const name = idMatch[1];
    i += name.length;
    skipWs();

    let info = { name, kind: 'binding', requiredArity: null, maxArity: null };
    if (i < text.length && text[i] === '=' && text[i + 1] !== '=') {
      i++;
      skipWs();
      const asyncMatch = text.slice(i).match(/^async\s+/);
      const fnCheckIdx = asyncMatch ? i + asyncMatch[0].length : i;
      const fnSlice = text.slice(fnCheckIdx);
      const fnExprMatch = fnSlice.match(/^function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
      if (fnExprMatch) {
        const balanced = readBalancedParens(text, fnCheckIdx + fnExprMatch[0].length - 1);
        if (balanced && /^\s*(?::\s*[^;={\n]+)?\{/.test(text.slice(balanced.endIdx + 1))) {
          info = { name, kind: 'function', ...parseParamList(balanced.content) };
        }
      } else if (text[fnCheckIdx] === '(') {
        const balanced = readBalancedParens(text, fnCheckIdx);
        if (balanced && /^\s*(?::\s*[^;={\n]+)?=>/.test(text.slice(balanced.endIdx + 1))) {
          info = { name, kind: 'function', ...parseParamList(balanced.content) };
        }
      } else if (/^[A-Za-z_$][\w$]*\s*=>/.test(fnSlice)) {
        info = { name, kind: 'function', requiredArity: 1, maxArity: 1 };
      }
      i = advancePastDeclaratorExpr(text, i, '=');
    }
    results.push(info);
    if (text[i] === ',') {
      i++;
      continue;
    }
    break;
  }
  return results;
}

export function extractExportsFromLines(lines) {
  const exportsMap = new Map();
  const { text } = stripCodeComments(lines);

  for (const m of text.matchAll(/\bexport\s+(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const balanced = readBalancedParens(text, m.index + m[0].length - 1);
    const arity = balanced ? parseParamList(balanced.content) : { requiredArity: null, maxArity: null };
    exportsMap.set(m[1], { kind: 'function', ...arity });
  }

  for (const m of text.matchAll(/\bexport\s+default\s+(?:async\s+)?function(?:\s*\*)?(?:\s+([A-Za-z_$][\w$]*))?\s*\(/g)) {
    const balanced = readBalancedParens(text, m.index + m[0].length - 1);
    const arity = balanced ? parseParamList(balanced.content) : { requiredArity: null, maxArity: null };
    exportsMap.set('default', { kind: 'function', ...arity, defaultName: m[1] || null });
  }

  for (const m of text.matchAll(/\bexport\s+default\s+class(?:\s+([A-Za-z_$][\w$]*))?\b/g)) {
    if (!exportsMap.has('default')) {
      exportsMap.set('default', { kind: 'default', requiredArity: null, maxArity: null, defaultName: m[1] || null });
    }
  }

  for (const m of text.matchAll(/\bexport\s+default\s+(?:async\s+)?(?=\(|[A-Za-z_$][\w$]*\s*=>)/g)) {
    if (exportsMap.has('default')) continue;
    const afterIdx = m.index + m[0].length;
    if (text[afterIdx] === '(') {
      const balanced = readBalancedParens(text, afterIdx);
      if (balanced && /^\s*=>/.test(text.slice(balanced.endIdx + 1))) {
        exportsMap.set('default', { kind: 'function', ...parseParamList(balanced.content), defaultName: null });
      }
    } else if (/^[A-Za-z_$][\w$]*\s*=>/.test(text.slice(afterIdx))) {
      exportsMap.set('default', { kind: 'function', requiredArity: 1, maxArity: 1, defaultName: null });
    }
  }

  const localArities = new Map();
  for (const m of text.matchAll(/\b(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const balanced = readBalancedParens(text, m.index + m[0].length - 1);
    if (balanced) localArities.set(m[1], { kind: 'function', ...parseParamList(balanced.content) });
  }
  for (const m of text.matchAll(/(?:^|[;\n])[ \t]*(?:export\s+)?(?:const|let|var)\s+/g)) {
    for (const decl of parseVarDeclarators(text, m.index + m[0].length)) {
      if (decl.kind === 'function') {
        localArities.set(decl.name, { kind: 'function', requiredArity: decl.requiredArity, maxArity: decl.maxArity });
      }
    }
  }

  for (const m of text.matchAll(/\bexport\s+default\b(?:\s+([A-Za-z_$][\w$]*))?/g)) {
    if (exportsMap.has('default')) continue;
    const candidate = m[1] && !/^(?:function|class|async)$/.test(m[1]) ? m[1] : null;
    const localInfo = candidate ? localArities.get(candidate) : null;
    exportsMap.set('default', {
      kind: localInfo ? 'function' : 'default',
      requiredArity: localInfo ? localInfo.requiredArity : null,
      maxArity: localInfo ? localInfo.maxArity : null,
      defaultName: candidate,
    });
  }

  for (const m of text.matchAll(/(?:^|[;\n])[ \t]*export\s+(?:const|let|var)\s+/g)) {
    for (const decl of parseVarDeclarators(text, m.index + m[0].length)) {
      if (decl.kind === 'function' || !exportsMap.has(decl.name)) {
        exportsMap.set(decl.name, {
          kind: decl.kind,
          requiredArity: decl.requiredArity,
          maxArity: decl.maxArity,
        });
      }
    }
  }

  for (const m of text.matchAll(/\bexport\s+class\s+([A-Za-z_$][\w$]*)\b/g)) {
    if (!exportsMap.has(m[1])) {
      exportsMap.set(m[1], { kind: 'binding', requiredArity: null, maxArity: null });
    }
  }

  for (const m of text.matchAll(/\bexport\s*\{([^}]+)\}/g)) {
    const isExternalReexport = /^\s*from\b/.test(text.slice(m.index + m[0].length));
    for (const spec of m[1].split(',')) {
      const trimmed = spec.trim();
      if (!trimmed) continue;
      const aliasMatch = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      const localName = aliasMatch ? aliasMatch[1] : trimmed.split(/\s+/)[0];
      const exportedName = aliasMatch ? aliasMatch[2] : localName;
      if (/^[A-Za-z_$][\w$]*$/.test(exportedName) && !exportsMap.has(exportedName)) {
        const localInfo = !isExternalReexport ? localArities.get(localName) || exportsMap.get(localName) : null;
        exportsMap.set(exportedName, {
          kind: localInfo ? localInfo.kind : 'reexport',
          requiredArity: localInfo ? localInfo.requiredArity : null,
          maxArity: localInfo ? localInfo.maxArity : null,
          localName,
          ...(exportedName === 'default' ? { defaultName: localName } : {}),
        });
      }
    }
  }

  return exportsMap;
}

function listCodeFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.stackpowers') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listCodeFiles(full, out);
    else if (/\.(mjs|js|cjs|ts|tsx|jsx)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

function specMatchesTarget(consumerRel, fromSpec, normChanged) {
  const cleanSpec = String(fromSpec || '').replace(/\\/g, '/').split('?')[0].split('#')[0];
  const changedNoExt = normChanged.replace(/\.[^.]+$/, '');
  if (cleanSpec.startsWith('.') || cleanSpec.startsWith('/')) {
    const baseDir = path.posix.dirname(consumerRel);
    const resolved = normalizePosix(path.posix.join(baseDir === '.' ? '' : baseDir, cleanSpec));
    const resolvedNoExt = resolved.replace(/\.[^.]+$/, '');
    return resolved === normChanged || resolvedNoExt === changedNoExt || `${resolvedNoExt}/index` === changedNoExt;
  }
  const changedBase = path.posix.basename(normChanged);
  const changedStem = changedBase.replace(/\.[^.]+$/, '');
  return (
    cleanSpec === normChanged ||
    cleanSpec === changedNoExt ||
    cleanSpec.endsWith(`/${changedBase}`) ||
    cleanSpec.endsWith(`/${changedStem}`)
  );
}

function usesNamespaceMember(srcText, nsName, symbol) {
  const nsEsc = escapeRegex(nsName);
  if (symbol === 'default') {
    return new RegExp(String.raw`\b${nsEsc}\s*(?:\.\s*default\b|\[\s*['"]default['"]\s*\]|\()`).test(srcText);
  }
  const symEsc = escapeRegex(symbol);
  if (new RegExp(String.raw`\b${nsEsc}\s*\.\s*${symEsc}\b`).test(srcText)) return true;
  if (new RegExp(String.raw`\b${nsEsc}\s*\[\s*['"]${symEsc}['"]\s*\]`).test(srcText)) return true;
  if (new RegExp(String.raw`\{[^}]*\b${symEsc}\b[^}]*\}\s*=\s*${nsEsc}\b`).test(srcText)) return true;
  return false;
}

export function findConsumersOfExport(repoDir, changedFileRel, symbol) {
  if (!repoDir || !fs.existsSync(repoDir)) return [];
  const normChanged = normalizePosix(changedFileRel);
  const consumers = [];

  for (const absFile of listCodeFiles(repoDir)) {
    const rel = normalizePosix(path.relative(repoDir, absFile));
    if (rel === normChanged) continue;
    const text = stripCodeComments(fs.readFileSync(absFile, 'utf8').split(/\r?\n/), rel).text;

    for (const m of text.matchAll(/\bimport\s+([^;'"]+)\s+from\s+['"]([^'"]+)['"]/g)) {
      const clause = m[1].trim();
      const fromSpec = m[2];
      if (!specMatchesTarget(rel, fromSpec, normChanged)) continue;
      const braceMatch = clause.match(/\{([^}]+)\}/);
      if (braceMatch) {
        const names = braceMatch[1]
          .split(',')
          .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
          .filter(Boolean);
        if (names.includes(symbol)) {
          consumers.push(rel);
          continue;
        }
      }
      const nsMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
      if (nsMatch && usesNamespaceMember(text, nsMatch[1], symbol)) {
        consumers.push(rel);
        continue;
      }
      if (symbol === 'default') {
        const defaultClause = clause
          .replace(/\{[^}]+\}/g, ' ')
          .replace(/\*\s+as\s+[A-Za-z_$][\w$]*/g, ' ')
          .replace(/^type\s+/, '');
        const defaultIdent = defaultClause
          .split(',')
          .map((s) => s.trim())
          .find((s) => /^[A-Za-z_$][\w$]*$/.test(s));
        if (defaultIdent) consumers.push(rel);
      }
    }

    for (const rm of text.matchAll(/\bexport\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
      if (!specMatchesTarget(rel, rm[2], normChanged)) continue;
      const names = rm[1]
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      if (names.includes(symbol)) consumers.push(rel);
    }
    if (symbol !== 'default') {
      for (const sm of text.matchAll(/\bexport\s+\*\s+(?:as\s+[A-Za-z_$][\w$]*\s+)?from\s+['"]([^'"]+)['"]/g)) {
        if (specMatchesTarget(rel, sm[1], normChanged)) consumers.push(rel);
      }
    }

    for (const cm of text.matchAll(/\b(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!specMatchesTarget(rel, cm[2], normChanged)) continue;
      const names = cm[1]
        .split(',')
        .map((s) => s.trim().split(':')[0].split('=')[0].trim())
        .filter(Boolean);
      if (names.includes(symbol)) consumers.push(rel);
    }
    for (const vm of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (specMatchesTarget(rel, vm[2], normChanged) && usesNamespaceMember(text, vm[1], symbol)) {
        consumers.push(rel);
      }
    }
    for (const dm of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
      if (specMatchesTarget(rel, dm[1], normChanged) && dm[2] === symbol) consumers.push(rel);
    }
    for (const bm of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\[\s*['"]([^'"]+)['"]\s*\]/g)) {
      if (specMatchesTarget(rel, bm[1], normChanged) && bm[2] === symbol) consumers.push(rel);
    }
    if (symbol === 'default') {
      for (const callM of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\(/g)) {
        if (specMatchesTarget(rel, callM[1], normChanged)) consumers.push(rel);
      }
    }
  }
  return [...new Set(consumers)];
}

const NON_CODE_DECL_EXT_RE = /\.(?:meta|prefab|unity|asset|mat|controller|anim|overridecontroller|playable|mask|rendertexture|lighting|guiskin|fontsettings|physicmaterial2d|physicsmaterial|asmdef|asmref|jsonc?|ya?ml|toml|xml|lock|svg|txt|mdc?)$/i;
const OBJ_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'throw', 'new', 'typeof', 'delete', 'void', 'case', 'default']);

export function extractDeclaredIdentifiers(lines, filePath = '') {
  if (NON_CODE_DECL_EXT_RE.test(filePath)) return [];
  const { text } = stripCodeComments(lines, filePath);
  const ids = new Set();

  for (const m of text.matchAll(
    /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:(?:public|private|protected|internal|static|sealed|abstract|partial|pub|async)\s+)*(?:function\*?|class|struct|interface|enum|def|func|fn)\s+([A-Za-z_$][\w$]*)\b/g,
  )) {
    ids.add(m[1]);
  }
  for (const m of text.matchAll(/(?:^|[;\n])[ \t]*(?:export\s+)?(?:const|let|var)\s+/g)) {
    for (const decl of parseVarDeclarators(text, m.index + m[0].length)) {
      ids.add(decl.name);
    }
  }
  for (const m of text.matchAll(/(?:^|[,{\n])[ \t]*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g)) {
    if (!OBJ_KEYWORDS.has(m[1])) ids.add(m[1]);
  }
  for (const m of text.matchAll(/(?:^|[,{\n])[ \t]*([A-Za-z_$][\w$]*)\s*:/g)) {
    if (!OBJ_KEYWORDS.has(m[1])) ids.add(m[1]);
  }
  return [...ids];
}

const AUTH_FN_RE = /(?:require|verify|check|authorize|ensure)(?:_?[A-Z]?[a-z0-9_]*)*(?:admin|auth|role|perm|access|tenant)/i;
const DENY_GUARD_RE =
  /\b(?:throw\s+new\s+\w+|throw\s+\w+|raise\s+\w+|abort\s*\(\s*40[13]|status\s*\(\s*40[13]\s*\)|http\.Status(?:Unauthorized|Forbidden)|Err\s*\(|panic!\s*\(|return\s+(?:false|False|nil|None|401|403))\b/;

function extractBraceBlocks(text) {
  const blocks = [];
  const sigRe =
    /(?:(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{|(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{?|(?:async\s+)?([A-Za-z_$][\w$]*)\s*(?::\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{?|\([^)]*\)\s*\{))/g;
  const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return']);
  let m;
  while ((m = sigRe.exec(text)) !== null) {
    const name = m[1] || m[2] || m[3];
    if (!name || KEYWORDS.has(name)) continue;
    const matchEnd = m.index + m[0].length;
    if (!m[0].endsWith('{')) {
      // Concise arrow expression
      const restLine = text.slice(matchEnd).split(/\r?\n/)[0];
      blocks.push({ name, body: `return ${restLine.trim()}` });
      continue;
    }
    let depth = 1;
    let i = matchEnd;
    let quote = null;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
      i++;
    }
    blocks.push({ name, body: text.slice(matchEnd, i - 1) });
  }
  return blocks;
}

function hasEffectiveGuardInBody(body, currMap = null, depth = 0) {
  const clean = String(body || '').trim();
  if (!clean) return false;

  const withoutEmptyIfs = clean.replace(/\bif\s*\([^)]*\)\s*\{\s*\}/g, '');
  const withoutDeadIfs = withoutEmptyIfs.replace(
    /\bif\s*\(\s*(?:false|False|0|null|None|undefined|void\s+0|1\s*===\s*2)\s*\)\s*(?:\{[^}]*\}|[^\n;]+;?)/g,
    '',
  );

  const checkCalleeDelegation = (expr) => {
    if (!currMap || depth > 2) return false;
    for (const cm of expr.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
      const target = currMap.get(cm[1]);
      if (target && hasEffectiveGuardInBody(target.body, currMap, depth + 1)) return true;
    }
    return false;
  };

  const firstStmt = withoutDeadIfs.split(/[;\n]/).map((s) => s.trim()).find(Boolean) || '';
  if (/^return\b/.test(firstStmt)) {
    const retExpr = firstStmt.replace(/^return\s*/, '').replace(/^\(+|\)+$/g, '').trim();
    if (!retExpr || retExpr === 'undefined' || retExpr === 'void 0' || isConstTruthyAtom(retExpr) || /^Boolean\s*\(\s*true\s*\)$/.test(retExpr)) {
      return false;
    }
    if (/[A-Za-z_$][\w$]*\s*(?:\?\.|\.|\[)/.test(retExpr)) return true;
    if (checkCalleeDelegation(retExpr)) return true;
    return false;
  }

  if (
    /\bif\s*\(\s*(?:true|True|!false|!0|!!1|\d+|['"][^'"]+['"]|1\s*===\s*1|true\s*===\s*true|typeof\s+\d+\s*===\s*['"]number['"])\s*\)\s*return\b/.test(
      withoutDeadIfs,
    )
  ) {
    return false;
  }

  if (DENY_GUARD_RE.test(withoutDeadIfs)) return true;
  if (checkCalleeDelegation(withoutDeadIfs)) return true;

  for (const rm of withoutDeadIfs.matchAll(/\breturn\s+([^;\n]+)/g)) {
    const expr = rm[1].trim().replace(/^\(+|\)+$/g, '').trim();
    if (/[A-Za-z_$][\w$]*\s*(?:\?\.|\.|\[)\s*[A-Za-z_$][\w$]*/.test(expr)) return true;
  }

  return false;
}

export function detectAuthGuardWeakening({ fileRecord, targetFile, prevText = null, currText = null }) {
  const strippedRemoved = stripCodeComments(fileRecord.removedLines, targetFile);
  const strippedAdded = stripCodeComments(fileRecord.addedLines, targetFile);

  const isAuthSurface =
    /(?:auth|acl|perm|role|tenant|guard|admin)/i.test(targetFile) ||
    AUTH_FN_RE.test(`${strippedRemoved.text}\n${strippedAdded.text}`);
  if (!isAuthSurface) return null;

  const removedHadDeny = DENY_GUARD_RE.test(strippedRemoved.text);
  const addedHasDeny = DENY_GUARD_RE.test(strippedAdded.text);

  if (currText !== null) {
    const currBlocks = extractBraceBlocks(stripCodeComments(currText, targetFile).text);
    const prevBlocks = prevText !== null ? extractBraceBlocks(stripCodeComments(prevText, targetFile).text) : [];
    const currMap = new Map(currBlocks.map((b) => [b.name, b]));
    const prevMap = new Map(prevBlocks.map((b) => [b.name, b]));

    for (const cb of currBlocks) {
      const pb = prevMap.get(cb.name);
      const wasGuarded = pb ? hasEffectiveGuardInBody(pb.body, prevMap) : AUTH_FN_RE.test(cb.name) && removedHadDeny;
      if (wasGuarded && !hasEffectiveGuardInBody(cb.body, currMap)) {
        return {
          type: 'ACCESS_CONTROL_WEAKENED',
          file: targetFile,
          detail: `Access-control guard in ${targetFile} ("${cb.name}") removed or replaced with unconditional allow/no-op`,
        };
      }
    }

    for (const pb of prevBlocks) {
      if (AUTH_FN_RE.test(pb.name) && hasEffectiveGuardInBody(pb.body, prevMap)) {
        const stillHasSomeGuard = currBlocks.some((cb) => hasEffectiveGuardInBody(cb.body, currMap));
        if (!stillHasSomeGuard) {
          return {
            type: 'ACCESS_CONTROL_WEAKENED',
            file: targetFile,
            detail: `Access-control guard function "${pb.name}" in ${targetFile} removed without replacement guard`,
          };
        }
      }
    }
  }

  // Diff-only fallback (when git blobs are unavailable or non-brace languages like Python)
  if (removedHadDeny && !addedHasDeny) {
    const addedBody = strippedAdded.text;
    const hasParamPropertyCheck = /\breturn\s+(?:Boolean\s*\()?[A-Za-z_]\w*(?:\?\.|\.|\[)[A-Za-z_]\w*/.test(addedBody);
    if (!hasParamPropertyCheck) {
      return {
        type: 'ACCESS_CONTROL_WEAKENED',
        file: targetFile,
        detail: `Access-control deny/throw guard removed in ${targetFile} without replacement enforcement`,
      };
    }
  }

  return null;
}
