import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { detectTestWeakening } from './gate.mjs';

const REQUIRED_CONTRACT_FIELDS = ['id', 'revision', 'intent', 'goal', 'acceptance', 'endpoint'];

const NON_GOAL_STOPWORDS = new Set([
  'about', 'above', 'across', 'add', 'adding', 'after', 'all', 'also', 'always', 'an', 'and',
  'any', 'are', 'avoid', 'before', 'build', 'change', 'changes', 'code', 'create', 'data',
  'do', 'does', 'doing', 'dont', 'don', 'else', 'existing', 'export', 'exports', 'extra',
  'feature', 'features', 'file', 'files', 'for', 'format', 'formats', 'framework', 'from',
  'function', 'functions', 'have', 'implement', 'implementation', 'into', 'keep', 'layer',
  'layers', 'logic', 'make', 'minimal', 'module', 'modules', 'more', 'need', 'never', 'new',
  'none', 'not', 'only', 'other', 'out', 'outside', 'rewrite', 'rewriting', 'scope', 'should',
  'some', 'support', 'supporting', 'system', 'that', 'the', 'their', 'them', 'then', 'this',
  'those', 'touch', 'unrelated', 'update', 'use', 'using', 'with', 'without', 'work', 'write',
]);

const INTENT_EXPANSION_NOUNS = [
  'audit',
  'telemetry',
  'analytics',
  'billing',
  'webhook',
  'multi-tenant',
  'multitenant',
  'tracking',
  'metrics',
  'notification',
  'notifications',
  'invoice',
  'subscription',
];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function unquoteGitPath(rawToken) {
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
      if (escMap[next] !== undefined) {
        bytes.push(escMap[next]);
      } else {
        for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
      }
      i += 2;
      continue;
    }
    const cp = s.codePointAt(i);
    const chFull = String.fromCodePoint(cp);
    for (const b of Buffer.from(chFull, 'utf8')) bytes.push(b);
    i += chFull.length;
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffHeaderPath(rawPath, prefixToStrip = null) {
  let decoded = unquoteGitPath(rawPath);
  if (prefixToStrip && decoded.startsWith(prefixToStrip)) {
    decoded = decoded.slice(prefixToStrip.length);
  }
  return normalizePosix(decoded);
}

function readGitDiffToken(str, startIdx) {
  let pos = startIdx;
  while (pos < str.length && /\s/.test(str[pos])) pos++;
  if (pos >= str.length) return null;
  if (str[pos] === '"') {
    let i = pos + 1;
    while (i < str.length) {
      if (str[i] === '\\') { i += 2; continue; }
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

function parseGitDiffHeaderPaths(rest) {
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

function isDeferredWorkPath(filePath) {
  const norm = normalizePosix(filePath);
  return (
    norm === '.stackpowers/deferred-work.md' ||
    norm === 'deferred-work.md' ||
    norm.endsWith('/.stackpowers/deferred-work.md')
  );
}

const READ_ONLY_AUTHORITY_VALUES = new Set(['explain', 'plan', 'review']);

function isReadOnlyAuthority(authority) {
  if (typeof authority === 'string') {
    return READ_ONLY_AUTHORITY_VALUES.has(authority.trim());
  }
  return authority?.allow_write === false;
}

function isReadOnlyEndpointValue(endpoint) {
  return typeof endpoint === 'string' && READ_ONLY_AUTHORITY_VALUES.has(endpoint.trim());
}

function isReadOnlyContract(contract) {
  return (
    isReadOnlyEndpointValue(contract?.endpoint) ||
    isReadOnlyAuthority(contract?.authority) ||
    contract?.scope?.forbidden_writes === true
  );
}

function isExemptStatePath(filePath, contract) {
  if (isReadOnlyContract(contract)) return false;
  if (isDeferredWorkPath(filePath)) return true;
  const norm = normalizePosix(filePath);
  return (
    norm === '.stackpowers/contract.json' ||
    norm === '.stackpowers/feature-map.json' ||
    norm === '.stackpowers/checkpoint.json' ||
    norm.startsWith('.stackpowers/runs/')
  );
}

function buildUntrackedDiffs(repoRoot, existingDiff = '') {
  let raw = '';
  try {
    raw = execFileSync(
      'git',
      ['-C', repoRoot, '-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      },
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
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) continue;
    const buf = fs.readFileSync(absFile);
    if (buf.includes(0)) {
      chunks.push(
        [
          `diff --git a/${norm} b/${norm}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${norm}`,
          `Binary files /dev/null and b/${norm} differ`,
          '',
        ].join('\n'),
      );
      continue;
    }
    const text = buf.toString('utf8');
    if (text.length === 0) {
      chunks.push(
        [
          `diff --git a/${norm} b/${norm}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${norm}`,
          '',
        ].join('\n'),
      );
      continue;
    }
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
    chunks.push(
      [
        `diff --git a/${norm} b/${norm}`,
        'new file mode 100644',
        '--- /dev/null',
        `+++ b/${norm}`,
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((l) => `+${l}`),
        '',
      ].join('\n'),
    );
  }
  return chunks.join('');
}

function globToRegex(pattern) {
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

function pathMatchesAllowed(filePath, allowedPatterns) {
  const norm = normalizePosix(filePath);
  return allowedPatterns.some((pat) => {
    const p = normalizePosix(pat);
    if (!p) return false;
    if (norm === p) return true;
    if (p.endsWith('/') && norm.startsWith(p)) return true;
    if (!p.includes('*') && norm.startsWith(`${p}/`)) return true;
    return globToRegex(p).test(norm);
  });
}

function resolveGitWorktreeRoot(dir) {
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

function readGitFileAtRef(repoRoot, ref, relFile) {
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

function verifyGitRef(repoDir, ref) {
  if (typeof ref !== 'string' || !ref.trim() || ref.trim().startsWith('-')) {
    return { ok: false, error: `Invalid git ref: ${String(ref)}` };
  }
  const trimmed = ref.trim();
  try {
    const sha = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', trimmed], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return { ok: true, ref: trimmed, sha };
  } catch (err) {
    const detail = (err.stderr ? String(err.stderr).trim() : '') || err.message || 'unknown revision';
    return { ok: false, error: `Invalid git ref "${trimmed}": ${detail}` };
  }
}

function readBalancedBraces(text, openIdx) {
  if (!text || text[openIdx] !== '{') return null;
  let braceDepth = 1;
  let quote = null;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        return { content: text.slice(openIdx + 1, i), endIdx: i };
      }
    }
  }
  return null;
}

function maskJsStringsSimple(text) {
  const s = String(text || '');
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && i + 1 < s.length) {
        out += '  ';
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function hasReturnedBooleanGuardExpr(text) {
  const s = String(text || '');
  for (const m of s.matchAll(/(?:\breturn\s+|=>\s*(?:\{\s*return\s+)?)\(?\s*Boolean\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1;
    const bal = readBalancedParens(s, openIdx);
    if (bal && bal.content.trim() && !isConstantOnlyExpr(bal.content)) {
      return true;
    }
  }
  return false;
}

function skipWsAndCommentsForGuard(text, idx, limit) {
  let i = idx;
  while (i < limit) {
    if (/\s/.test(text[i])) { i++; continue; }
    if (text[i] === '/' && text[i + 1] === '/') { while (i < limit && text[i] !== '\n') i++; continue; }
    if (text[i] === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 2 <= limit ? cl + 2 : limit;
      continue;
    }
    break;
  }
  return i;
}

function scanStringLiteralEndForGuard(text, openQuoteIdx) {
  const quote = text[openQuoteIdx];
  for (let j = openQuoteIdx + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\' && j + 1 < text.length) { j++; continue; }
    if (ch === quote) return j;
  }
  return text.length - 1;
}

function readBalancedBracketsForGuard(text, openIdx) {
  if (!text || text[openIdx] !== '[') return null;
  let parenDepth = 0;
  let bracketDepth = 1;
  let braceDepth = 0;
  let quote = null;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 ? cl + 1 : text.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) {
        return { content: text.slice(openIdx + 1, i), endIdx: i };
      }
    } else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
  }
  return null;
}

function extractObjectPropSpansForGuard(text, openBraceIdx, limitEnd) {
  if (!text || text[openBraceIdx] !== '{') return [];
  const props = [];
  let braceDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let propStart = openBraceIdx + 1;
  for (let i = openBraceIdx + 1; i < limitEnd; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '/') { while (i < limitEnd && text[i] !== '\n') i++; continue; }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 1 < limitEnd ? cl + 1 : limitEnd;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) {
        props.push({ start: propStart, end: i });
        return props;
      }
    } else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) {
      props.push({ start: propStart, end: i });
      propStart = i + 1;
    }
  }
  if (propStart < limitEnd) props.push({ start: propStart, end: limitEnd });
  return props;
}

function extractDelimitedSpansForGuard(text, openIdx, limitEnd, openChar, closeChar) {
  if (!text || text[openIdx] !== openChar) return [];
  const spans = [];
  let braceDepth = openChar === '{' ? 1 : 0;
  let parenDepth = openChar === '(' ? 1 : 0;
  let bracketDepth = openChar === '[' ? 1 : 0;
  let quote = null;
  let itemStart = openIdx + 1;
  for (let i = openIdx + 1; i < limitEnd; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '/') { while (i < limitEnd && text[i] !== '\n') i++; continue; }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 1 < limitEnd ? cl + 1 : limitEnd;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      if (openChar === '{' && braceDepth === 0) { spans.push({ start: itemStart, end: i }); return spans; }
      braceDepth = Math.max(0, braceDepth);
    } else if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (openChar === '(' && parenDepth === 0) { spans.push({ start: itemStart, end: i }); return spans; }
      parenDepth = Math.max(0, parenDepth);
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      bracketDepth--;
      if (openChar === '[' && bracketDepth === 0) { spans.push({ start: itemStart, end: i }); return spans; }
      bracketDepth = Math.max(0, bracketDepth);
    } else if (
      ch === ',' &&
      ((openChar === '{' && braceDepth === 1 && parenDepth === 0 && bracketDepth === 0) ||
        (openChar === '(' && parenDepth === 1 && braceDepth === 0 && bracketDepth === 0) ||
        (openChar === '[' && bracketDepth === 1 && parenDepth === 0 && braceDepth === 0))
    ) {
      spans.push({ start: itemStart, end: i });
      itemStart = i + 1;
    }
  }
  if (itemStart < limitEnd) spans.push({ start: itemStart, end: limitEnd });
  return spans;
}

function findBlockScopeRangesForGuard(text) {
  const scopes = [{ start: 0, end: text.length }];
  let quote = null;
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 ? cl + 1 : text.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') stack.push(i);
    else if (ch === '}' && stack.length > 0) {
      const openIdx = stack.pop();
      scopes.push({ start: openIdx, end: i + 1 });
    }
  }
  return scopes;
}

function enclosingScopeForOffsetForGuard(scopes, offset) {
  let best = scopes[0];
  for (const sc of scopes) {
    if (offset > sc.start && offset < sc.end && sc.end - sc.start < best.end - best.start) {
      best = sc;
    }
  }
  return best;
}

function findDeadShortCircuitOrTernarySpansForGuard(text) {
  if (!text) return [];
  const results = [];
  const scopeStack = [{ exprStart: 0, andOrStart: 0, orOnlyStart: 0 }];
  let quote = null;

  const findExprEnd = (startPos, stopOnOr) => {
    let p = 0;
    let b = 0;
    let c = 0;
    let q = null;
    for (let k = startPos; k < text.length; k++) {
      const ch = text[k];
      if (q) {
        if (ch === '\\') { k++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '/' && text[k + 1] === '/') { while (k < text.length && text[k] !== '\n') k++; continue; }
      if (ch === '/' && text[k + 1] === '*') {
        const cl = text.indexOf('*/', k + 2);
        k = cl >= 0 ? cl + 1 : text.length;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
      if (ch === '(') p++;
      else if (ch === ')') { if (p === 0) return k; p--; }
      else if (ch === '[') b++;
      else if (ch === ']') { if (b === 0) return k; b--; }
      else if (ch === '{') c++;
      else if (ch === '}') { if (c === 0) return k; c--; }
      else if (p === 0 && b === 0 && c === 0) {
        if (ch === ';' || ch === ',' || ch === ':') return k;
        if (stopOnOr && ((ch === '|' && text[k + 1] === '|') || (ch === '?' && text[k + 1] === '?'))) return k;
        if (ch === '\n') {
          const prev = text.slice(startPos, k).trimEnd();
          if (prev && !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) return k;
        }
      }
    }
    return text.length;
  };

  const findTernaryColonAndEnd = (qIdx) => {
    let p = 0;
    let b = 0;
    let c = 0;
    let ternDepth = 0;
    let q = null;
    let colonIdx = -1;
    for (let k = qIdx + 1; k < text.length; k++) {
      const ch = text[k];
      if (q) {
        if (ch === '\\') { k++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '/' && text[k + 1] === '/') { while (k < text.length && text[k] !== '\n') k++; continue; }
      if (ch === '/' && text[k + 1] === '*') {
        const cl = text.indexOf('*/', k + 2);
        k = cl >= 0 ? cl + 1 : text.length;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
      if (ch === '(') p++;
      else if (ch === ')') { if (p === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; p--; }
      else if (ch === '[') b++;
      else if (ch === ']') { if (b === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; b--; }
      else if (ch === '{') c++;
      else if (ch === '}') { if (c === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; c--; }
      else if (p === 0 && b === 0 && c === 0) {
        if (ch === '?' && text[k + 1] !== '.' && text[k + 1] !== '?' && text[k + 1] !== ':') ternDepth++;
        else if (ch === ':') {
          if (ternDepth === 0) {
            if (colonIdx < 0) colonIdx = k;
            else return { colonIdx, endIdx: k };
          } else ternDepth--;
        } else if (ch === ';' || ch === ',') {
          return colonIdx >= 0 ? { colonIdx, endIdx: k } : null;
        } else if (ch === '\n' && colonIdx >= 0) {
          const prev = text.slice(colonIdx + 1, k).trimEnd();
          if (prev && !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) return { colonIdx, endIdx: k };
        }
      }
    }
    return colonIdx >= 0 ? { colonIdx, endIdx: text.length } : null;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      const top = scopeStack[scopeStack.length - 1];
      if (scopeStack.length === 1) {
        top.exprStart = i + 1;
        top.andOrStart = i + 1;
        top.orOnlyStart = i + 1;
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 ? cl + 1 : text.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      scopeStack.push({ exprStart: i + 1, andOrStart: i + 1, orOnlyStart: i + 1 });
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (scopeStack.length > 1) scopeStack.pop();
      if (ch === '}') {
        const top = scopeStack[scopeStack.length - 1];
        top.exprStart = i + 1;
        top.andOrStart = i + 1;
        top.orOnlyStart = i + 1;
      }
      continue;
    }
    const top = scopeStack[scopeStack.length - 1];
    if (ch === ';' || ch === ',' || ch === ':') {
      top.exprStart = i + 1;
      top.andOrStart = i + 1;
      top.orOnlyStart = i + 1;
      continue;
    }
    if (ch === '=' && text[i + 1] === '>') {
      top.exprStart = i + 2;
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }
    if (
      ch === '=' &&
      text[i + 1] !== '=' &&
      text[i - 1] !== '=' &&
      text[i - 1] !== '!' &&
      text[i - 1] !== '<' &&
      text[i - 1] !== '>'
    ) {
      top.exprStart = i + 1;
      top.andOrStart = i + 1;
      top.orOnlyStart = i + 1;
      continue;
    }
    if (ch === '\n') {
      const prev = text.slice(top.exprStart, i).trimEnd();
      if (!prev || !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) {
        top.exprStart = i + 1;
        top.andOrStart = i + 1;
        top.orOnlyStart = i + 1;
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const prevCh = i > 0 ? text[i - 1] : '';
      if (prevCh !== '.' && !/[A-Za-z0-9_$]/.test(prevCh)) {
        const kwM = text.slice(i).match(/^(?:return|throw|case|yield|await|else)(?![A-Za-z0-9_$])/);
        if (kwM) {
          top.exprStart = i + kwM[0].length;
          top.andOrStart = i + kwM[0].length;
          top.orOnlyStart = i + kwM[0].length;
          i += kwM[0].length - 1;
          continue;
        }
      }
    }
    if (ch === '&' && text[i + 1] === '&' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.andOrStart, i).trim();
      const ev = evaluateConstantExpr(condSlice);
      if (ev.ok && !ev.value) {
        const rhsEnd = findExprEnd(i + 2, true);
        results.push({ startOffset: i + 2, endOffset: rhsEnd });
      }
      top.andOrStart = i + 2;
      i++;
      continue;
    }
    if (ch === '|' && text[i + 1] === '|' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.orOnlyStart, i).trim();
      const ev = evaluateConstantExpr(condSlice);
      if (ev.ok && Boolean(ev.value)) {
        const rhsEnd = findExprEnd(i + 2, false);
        results.push({ startOffset: i + 2, endOffset: rhsEnd });
      }
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }
    if (ch === '?' && text[i + 1] === '?' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.orOnlyStart, i).trim();
      const ev = evaluateConstantExpr(condSlice);
      if (ev.ok && ev.value !== null && ev.value !== undefined) {
        const rhsEnd = findExprEnd(i + 2, false);
        results.push({ startOffset: i + 2, endOffset: rhsEnd });
      }
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }
    if (ch === '?' && text[i + 1] !== '.' && text[i + 1] !== '?' && text[i + 1] !== ':') {
      const condSlice = text.slice(top.exprStart, i).trim();
      const ev = evaluateConstantExpr(condSlice);
      if (ev.ok) {
        const tern = findTernaryColonAndEnd(i);
        if (tern) {
          const deadStart = ev.value ? tern.colonIdx + 1 : i + 1;
          const deadEnd = ev.value ? tern.endIdx : tern.colonIdx;
          results.push({ startOffset: deadStart, endOffset: deadEnd });
        }
      }
      top.exprStart = i + 1;
      top.andOrStart = i + 1;
      top.orOnlyStart = i + 1;
    }
  }
  return results;
}

function pushUnreachableTailSkippingHoistedFnsForGuard(text, tailStart, tailEnd, outSpans) {
  if (tailStart >= tailEnd) return;
  let spanStart = tailStart;
  let quote = null;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = tailStart; i < tailEnd; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { while (i < tailEnd && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 1 < tailEnd ? cl + 1 : tailEnd;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const prevCh = i > tailStart ? text[i - 1] : '';
      if (prevCh !== '.' && !/[A-Za-z0-9_$]/.test(prevCh)) {
        const fnM = text.slice(i, tailEnd).match(/^(?:async\s+)?function(?:\s*\*)?\s+[A-Za-z_$][\w$]*\s*\(/);
        if (fnM) {
          const bal = readBalancedParens(text, i + fnM[0].length - 1);
          if (bal && bal.endIdx < tailEnd) {
            const bPos = skipWsAndCommentsForGuard(text, bal.endIdx + 1, tailEnd);
            if (text[bPos] === '{') {
              const brace = readBalancedBraces(text, bPos);
              if (brace && brace.endIdx < tailEnd) {
                if (i > spanStart) outSpans.push({ startOffset: spanStart, endOffset: i });
                spanStart = brace.endIdx + 1;
                i = brace.endIdx;
                continue;
              }
            }
          }
        }
      }
    }
  }
  if (spanStart < tailEnd) outSpans.push({ startOffset: spanStart, endOffset: tailEnd });
}

function collectUnreachableAfterExitSpansForGuard(text, startIdx, endIdx, outSpans) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let expectUnbracedHeaderBody = false;
  let pendingCondHeader = false;
  let condHeaderParenDepth = -1;
  let i = startIdx;

  while (i < endIdx) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') { while (i < endIdx && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 2 <= endIdx ? cl + 2 : endIdx;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        const look = skipWsAndCommentsForGuard(text, i + 1, endIdx);
        if (text[look] !== '{') expectUnbracedHeaderBody = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === '{') {
      const brace = readBalancedBraces(text, i);
      if (brace && brace.endIdx < endIdx) {
        collectUnreachableAfterExitSpansForGuard(text, i + 1, brace.endIdx, outSpans);
        if (parenDepth === 0 && bracketDepth === 0) expectUnbracedHeaderBody = false;
        i = brace.endIdx + 1;
        continue;
      }
      i++;
      continue;
    }
    if (ch === ';') {
      if (parenDepth === 0 && bracketDepth === 0) expectUnbracedHeaderBody = false;
      i++;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, endIdx).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > startIdx ? text[i - 1] : '';
        const afterWord = skipWsAndCommentsForGuard(text, i + word.length, endIdx);
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar) && text[afterWord] !== ':') {
          if (word === 'switch' && !expectUnbracedHeaderBody) {
            const switchM = text.slice(i, endIdx).match(/^switch\s*\(/);
            if (switchM) {
              const parsedSw = parseSwitchStatement(text, i, switchM[0].length);
              if (parsedSw && parsedSw.endIdx <= endIdx) {
                for (const cl of parsedSw.clauses) {
                  collectUnreachableAfterExitSpansForGuard(text, cl.bodyStartOffset, cl.endOffset, outSpans);
                }
                i = parsedSw.endIdx;
                continue;
              }
            }
          }
          if (word === 'if' || word === 'for' || word === 'while' || word === 'with' || word === 'catch') {
            if (text[afterWord] === '(') {
              pendingCondHeader = true;
              condHeaderParenDepth = parenDepth;
            }
          } else if (word === 'else') {
            if (text[afterWord] !== '{' && !/^if(?![A-Za-z0-9_$])/.test(text.slice(afterWord, endIdx))) {
              expectUnbracedHeaderBody = true;
            }
          } else if (
            (word === 'return' || word === 'throw' || word === 'break' || word === 'continue') &&
            !expectUnbracedHeaderBody
          ) {
            const stmt = parseBranchStatement(text, i);
            const afterStmt = stmt ? Math.min(stmt.endIdx, endIdx) : Math.min(i + word.length, endIdx);
            pushUnreachableTailSkippingHoistedFnsForGuard(text, afterStmt, endIdx, outSpans);
            break;
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbracedHeaderBody && parenDepth === 0 && bracketDepth === 0) {
      const prevNonWs = text.slice(startIdx, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) expectUnbracedHeaderBody = false;
    }
    i++;
  }
}

function findDeadAndUnreachableSpansForGuard(text) {
  if (!text || !text.trim()) return [];
  const deadSpans = [...findDeadShortCircuitOrTernarySpansForGuard(text)];
  const masked = maskJsStringsSimple(text);
  for (let i = 0; i < text.length; i++) {
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(text[i - 1]);
    const switchM = isBoundary ? masked.slice(i).match(/^switch\s*\(/) : null;
    if (switchM) {
      const parsedSw = parseSwitchStatement(text, i, switchM[0].length);
      if (parsedSw) {
        const discEv = evaluateConstantExpr(parsedSw.discExpr);
        if (discEv.ok) {
          for (const cl of analyzeConstSwitchClauses(parsedSw.clauses, discEv.value, evaluateConstantExpr)) {
            if (!cl.reachable && cl.endOffset > cl.bodyStartOffset) {
              deadSpans.push({ startOffset: cl.bodyStartOffset, endOffset: cl.endOffset });
            }
          }
        }
      }
      continue;
    }
    const whileM = isBoundary ? masked.slice(i).match(/^while\s*\(/) : null;
    if (whileM) {
      const balanced = readBalancedParens(text, i + whileM[0].length - 1);
      if (balanced) {
        const ev = evaluateConstantExpr(balanced.content);
        if (ev.ok && !ev.value) {
          const body = parseBranchStatement(text, balanced.endIdx + 1);
          if (body && body.endIdx > balanced.endIdx + 1) {
            deadSpans.push({ startOffset: balanced.endIdx + 1, endOffset: body.endIdx });
          }
        }
      }
      continue;
    }
    const forM = isBoundary ? masked.slice(i).match(/^for(?:\s+await)?\s*\(/) : null;
    if (forM) {
      const balanced = readBalancedParens(text, i + forM[0].length - 1);
      if (balanced && isDeadForLoopHeaderForGuard(balanced.content)) {
        const body = parseBranchStatement(text, balanced.endIdx + 1);
        if (body && body.endIdx > balanced.endIdx + 1) {
          deadSpans.push({ startOffset: balanced.endIdx + 1, endOffset: body.endIdx });
        }
      }
      continue;
    }
    const ifM = isBoundary ? masked.slice(i).match(/^if\s*\(/) : null;
    if (!ifM) continue;
    const balanced = readBalancedParens(text, i + ifM[0].length - 1);
    if (!balanced) continue;
    const ev = evaluateConstantExpr(balanced.content);
    if (!ev.ok) continue;
    const cons = parseBranchStatement(text, balanced.endIdx + 1);
    let elseBranch = null;
    let elseStart = -1;
    if (cons) {
      const afterCons = text.slice(cons.endIdx);
      const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
      if (elseM) {
        elseStart = cons.endIdx + elseM[0].length;
        elseBranch = parseBranchStatement(text, elseStart);
      }
    }
    if (!ev.value) {
      if (cons && cons.endIdx > balanced.endIdx + 1) {
        deadSpans.push({ startOffset: balanced.endIdx + 1, endOffset: cons.endIdx });
      }
    } else if (elseBranch && elseBranch.endIdx > elseStart) {
      deadSpans.push({ startOffset: elseStart, endOffset: elseBranch.endIdx });
    }
  }
  collectUnreachableAfterExitSpansForGuard(text, 0, text.length, deadSpans);
  return deadSpans;
}

function stripUncalledLocalFunctionsForGuard(text) {
  const s = String(text || '');
  if (!s.trim()) return s;
  const masked = maskJsStringsSimple(s);
  const scopes = findBlockScopeRangesForGuard(s);
  const candidates = [];
  const overwrites = [];
  const exportedNames = new Set();
  const ignoredIdOffsets = new Set();
  const varDeclScopes = [];
  const instanceBindings = [];
  const extraConciseCallables = [];
  const classStaticBlocks = [];
  const classBodyRanges = [];

  for (const exM of masked.matchAll(/\bexport\s+default\s+([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(exM[1]);
  }
  for (const exM of masked.matchAll(/\bexport\s+(?:async\s+)?(?:const|let|var|function(?:\s*\*)?|class)\s+([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(exM[1]);
  }
  for (const exM of masked.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of exM[1].split(',')) {
      const idM = part.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (idM) exportedNames.add(idM[1]);
    }
  }
  for (const modM of masked.matchAll(/\bmodule\s*\.\s*exports\s*=\s*([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(modM[1]);
  }
  for (const modM of masked.matchAll(/\bexports\s*\.\s*[A-Za-z_$][\w$]*\s*=\s*([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(modM[1]);
  }

  const isExportedBefore = (idx) => {
    const before = masked.slice(Math.max(0, idx - 64), idx).trimEnd();
    return /(?:^|[;{}\n])\s*export(?:\s+default)?$/.test(before);
  };

  const isStmtBoundary = (idx) => {
    const before = masked.slice(0, idx).trimEnd();
    if (!before) return true;
    const lastCh = before[before.length - 1];
    if (lastCh === ';' || lastCh === '{' || lastCh === '}') return true;
    if (/(?:^|[^A-Za-z0-9_$.])else$/.test(before)) return true;
    const lastNl = masked.slice(0, idx).lastIndexOf('\n');
    if (lastNl >= 0 && !masked.slice(lastNl + 1, idx).trim()) {
      if (!/[=([,:?&|+\-*/%!~<>^]$/.test(before) && !before.endsWith('=>')) return true;
    }
    return false;
  };

  const isUnconditionalInScope = (stmtStart, scope) => {
    const stmtScope = enclosingScopeForOffsetForGuard(scopes, stmtStart);
    if (stmtScope.start !== scope.start || stmtScope.end !== scope.end) return false;
    const before = masked
      .slice(scope.start, stmtStart)
      .replace(/\/\/[^\n]*(?=\n|$)|\/\*[\s\S]*?\*\//g, ' ')
      .trimEnd();
    if (!before) return true;
    const lastCh = before[before.length - 1];
    if (lastCh === ':') {
      const tailLine = before.slice(Math.max(0, before.lastIndexOf('\n') + 1)).trim();
      if (/^(?:case\b|default\s*:)/.test(tailLine)) return false;
    }
    if (/[A-Za-z0-9_$]/.test(lastCh)) {
      let wStart = before.length - 1;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(before[wStart - 1])) wStart--;
      const word = before.slice(wStart);
      const beforeW = wStart > 0 ? before[wStart - 1] : '';
      if (beforeW !== '.' && (word === 'else' || word === 'do')) return false;
    }
    if (lastCh === ')') {
      let d = 1;
      let k = before.length - 2;
      while (k >= 0 && d > 0) {
        if (before[k] === ')') d++;
        else if (before[k] === '(') d--;
        k--;
      }
      if (d === 0) {
        let kwEnd = k;
        while (kwEnd >= 0 && /\s/.test(before[kwEnd])) kwEnd--;
        if (kwEnd >= 0 && /[A-Za-z0-9_$]/.test(before[kwEnd])) {
          let kwStart = kwEnd;
          while (kwStart > 0 && /[A-Za-z0-9_$]/.test(before[kwStart - 1])) kwStart--;
          const kw = before.slice(kwStart, kwEnd + 1);
          const beforeKw = kwStart > 0 ? before[kwStart - 1] : '';
          if (beforeKw !== '.' && (kw === 'if' || kw === 'for' || kw === 'while' || kw === 'with')) return false;
        }
      }
    }
    return true;
  };

  const resolveVarScope = (name, offset) => {
    let best = null;
    for (const d of varDeclScopes) {
      if (d.name !== name) continue;
      if (offset >= d.scope.start && offset < d.scope.end) {
        if (!best || d.scope.end - d.scope.start <= best.end - best.start) best = d.scope;
      }
    }
    return best || enclosingScopeForOffsetForGuard(scopes, offset);
  };

  const parseCallableRhs = (rhsStart, rhsLimit) => {
    let rhsPos = skipWsAndCommentsForGuard(s, rhsStart, rhsLimit);
    let wrappedClose = -1;
    while (rhsPos < rhsLimit && s[rhsPos] === '(') {
      const wBal = readBalancedParens(s, rhsPos);
      if (!wBal || wBal.endIdx >= rhsLimit) break;
      const afterW = skipWsAndCommentsForGuard(s, wBal.endIdx + 1, rhsLimit);
      const afterCh = s[afterW] || '';
      const hasNewlineBetween = s.slice(wBal.endIdx + 1, afterW).includes('\n');
      if (
        afterW >= rhsLimit ||
        afterCh === '' ||
        afterCh === ';' ||
        afterCh === ',' ||
        afterCh === '\n' ||
        afterCh === '}' ||
        (hasNewlineBetween && !/^[.(?\[+\-*/%&|^!<>=]/.test(afterCh))
      ) {
        const innerStart = skipWsAndCommentsForGuard(s, rhsPos + 1, wBal.endIdx);
        if (/^(?:async\s+)?(?:function(?:\s*\*)?|\(|[A-Za-z_$][\w$]*\s*=>)/.test(s.slice(innerStart, wBal.endIdx))) {
          if (wrappedClose < 0) wrappedClose = wBal.endIdx;
          rhsPos = innerStart;
          rhsLimit = wBal.endIdx;
          continue;
        }
      }
      break;
    }
    let cPos = rhsPos;
    const asyncM = s.slice(cPos, rhsLimit).match(/^async(?![A-Za-z0-9_$])\s*/);
    if (asyncM) cPos = skipWsAndCommentsForGuard(s, cPos + asyncM[0].length, rhsLimit);
    let bodyStart = -1;
    let bodyEnd = -1;
    let exprEnd = -1;
    let paramOpenIdx = -1;
    let isConcise = false;
    const fnExprM = s.slice(cPos, rhsLimit).match(/^function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
    if (fnExprM) {
      paramOpenIdx = cPos + fnExprM[0].length - 1;
      const bal = readBalancedParens(s, paramOpenIdx);
      if (bal && bal.endIdx < rhsLimit) {
        const bPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, rhsLimit);
        if (s[bPos] === '{') {
          const brace = readBalancedBraces(s, bPos);
          if (brace && brace.endIdx < rhsLimit) {
            bodyStart = bPos + 1;
            bodyEnd = brace.endIdx;
            exprEnd = brace.endIdx + 1;
          }
        }
      }
    } else if (s[cPos] === '(') {
      const bal = readBalancedParens(s, cPos);
      if (bal && bal.endIdx < rhsLimit) {
        const aPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, rhsLimit);
        if (s.slice(aPos, aPos + 2) === '=>') {
          paramOpenIdx = cPos;
          const bPos = skipWsAndCommentsForGuard(s, aPos + 2, rhsLimit);
          if (s[bPos] === '{') {
            const brace = readBalancedBraces(s, bPos);
            if (brace && brace.endIdx < rhsLimit) {
              bodyStart = bPos + 1;
              bodyEnd = brace.endIdx;
              exprEnd = brace.endIdx + 1;
            }
          } else {
            bodyStart = bPos;
            bodyEnd = scanConciseExprEndForGuard(s, bPos, rhsLimit);
            exprEnd = bodyEnd;
            isConcise = true;
          }
        }
      }
    } else {
      const singleM = s.slice(cPos, rhsLimit).match(/^[A-Za-z_$][\w$]*\s*=>/);
      if (singleM) {
        const bPos = skipWsAndCommentsForGuard(s, cPos + singleM[0].length, rhsLimit);
        if (s[bPos] === '{') {
          const brace = readBalancedBraces(s, bPos);
          if (brace && brace.endIdx < rhsLimit) {
            bodyStart = bPos + 1;
            bodyEnd = brace.endIdx;
            exprEnd = brace.endIdx + 1;
          }
        } else {
          bodyStart = bPos;
          bodyEnd = scanConciseExprEndForGuard(s, bPos, rhsLimit);
          exprEnd = bodyEnd;
          isConcise = true;
        }
      }
    }
    if (bodyStart < 0 || bodyEnd < bodyStart || exprEnd < 0) return null;
    if (wrappedClose >= 0) exprEnd = wrappedClose + 1;
    const afterExpr = skipWsAndCommentsForGuard(s, exprEnd, s.length);
    if (s[afterExpr] === '(' || s[afterExpr] === '.' || s[afterExpr] === '?') return null;
    return { bodyStart, bodyEnd, exprEnd, paramOpenIdx, isConcise };
  };

  const parseObjectLiteralRhs = (rhsStart, rhsLimit) => {
    let pos = skipWsAndCommentsForGuard(s, rhsStart, rhsLimit);
    let wrappedClose = -1;
    while (pos < rhsLimit && s[pos] === '(') {
      const bal = readBalancedParens(s, pos);
      if (!bal) break;
      const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, rhsLimit);
      const afterCh = s[afterBal] || '';
      if (afterCh === '' || afterCh === ';' || afterCh === ',' || afterCh === '\n' || afterCh === '}') {
        const innerFirst = skipWsAndCommentsForGuard(s, pos + 1, bal.endIdx);
        if (s[innerFirst] === '{') {
          if (wrappedClose < 0) wrappedClose = bal.endIdx;
          pos = innerFirst;
          rhsLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }
    if (s[pos] !== '{') return null;
    const brace = readBalancedBraces(s, pos);
    if (!brace || brace.endIdx >= rhsLimit) return null;
    const exprEnd = wrappedClose >= 0 ? wrappedClose + 1 : brace.endIdx + 1;
    const afterExpr = skipWsAndCommentsForGuard(s, exprEnd, s.length);
    if (s[afterExpr] === '(' || s[afterExpr] === '.' || s[afterExpr] === '?' || s[afterExpr] === '[') return null;
    return { openBraceIdx: pos, closeBraceIdx: brace.endIdx, exprEnd };
  };

  const parsePropKeyToken = (startPos, limitEnd) => {
    const k = skipWsAndCommentsForGuard(s, startPos, limitEnd);
    if (k >= limitEnd) return null;
    const ch = s[k];
    if (ch === "'" || ch === '"' || ch === '`') {
      const qEnd = scanStringLiteralEndForGuard(s, k);
      if (qEnd >= limitEnd || s[qEnd] !== ch) return null;
      const rawKey = s.slice(k + 1, qEnd);
      if (ch === '`' && rawKey.includes('${')) return null;
      return { propName: rawKey, endIdx: qEnd + 1 };
    }
    if (ch === '[') {
      const br = readBalancedBracketsForGuard(s, k);
      if (!br || br.endIdx >= limitEnd) return null;
      const inner = br.content.trim();
      const q = inner[0];
      if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q) {
        const rawKey = inner.slice(1, -1);
        if (q === '`' && rawKey.includes('${')) return null;
        return { propName: rawKey, endIdx: br.endIdx + 1 };
      }
      return null;
    }
    const idM = s.slice(k, limitEnd).match(/^[A-Za-z_$][\w$]*/);
    if (idM) return { propName: idM[0], endIdx: k + idM[0].length };
    return null;
  };

  const parseArrayLiteralRhs = (rhsStart, rhsLimit) => {
    let pos = skipWsAndCommentsForGuard(s, rhsStart, rhsLimit);
    let wrappedClose = -1;
    while (pos < rhsLimit && s[pos] === '(') {
      const bal = readBalancedParens(s, pos);
      if (!bal) break;
      const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, rhsLimit);
      const afterCh = s[afterBal] || '';
      if (afterCh === '' || afterCh === ';' || afterCh === ',' || afterCh === '\n' || afterCh === '}') {
        const innerFirst = skipWsAndCommentsForGuard(s, pos + 1, bal.endIdx);
        if (s[innerFirst] === '[') {
          if (wrappedClose < 0) wrappedClose = bal.endIdx;
          pos = innerFirst;
          rhsLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }
    if (s[pos] !== '[') return null;
    const br = readBalancedBracketsForGuard(s, pos);
    if (!br || br.endIdx >= rhsLimit) return null;
    const exprEnd = wrappedClose >= 0 ? wrappedClose + 1 : br.endIdx + 1;
    const afterExpr = skipWsAndCommentsForGuard(s, exprEnd, s.length);
    if (s[afterExpr] === '(' || s[afterExpr] === '.' || s[afterExpr] === '?' || s[afterExpr] === '[') return null;
    return { openBracketIdx: pos, closeBracketIdx: br.endIdx, exprEnd };
  };

  const isUndefinedLiteralExpr = (startPos, limitEnd) => {
    let pos = skipWsAndCommentsForGuard(s, startPos, limitEnd);
    let lim = limitEnd;
    while (pos < lim && s[pos] === '(') {
      const bal = readBalancedParens(s, pos);
      if (!bal || bal.endIdx >= lim) break;
      const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, lim);
      if (afterBal < lim) break;
      pos = skipWsAndCommentsForGuard(s, pos + 1, bal.endIdx);
      lim = bal.endIdx;
    }
    if (pos >= lim) return false;
    const slice = s.slice(pos, lim);
    if (/^undefined(?![A-Za-z0-9_$])/.test(slice)) {
      return skipWsAndCommentsForGuard(s, pos + 9, lim) >= lim;
    }
    if (/^void(?![A-Za-z0-9_$])/.test(slice)) {
      const argPos = skipWsAndCommentsForGuard(s, pos + 4, lim);
      if (argPos >= lim) return false;
      if (s[argPos] === '(') {
        const bal = readBalancedParens(s, argPos);
        if (!bal || bal.endIdx >= lim) return false;
        return skipWsAndCommentsForGuard(s, bal.endIdx + 1, lim) >= lim;
      }
      const primM = s.slice(argPos, lim).match(/^(?:\d+|true|false|null|undefined|[A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])/);
      if (primM) {
        return skipWsAndCommentsForGuard(s, argPos + primM[0].length, lim) >= lim;
      }
      if (s[argPos] === "'" || s[argPos] === '"' || s[argPos] === '`') {
        const qEnd = scanStringLiteralEndForGuard(s, argPos);
        if (qEnd < lim && s[qEnd] === s[argPos]) {
          return skipWsAndCommentsForGuard(s, qEnd + 1, lim) >= lim;
        }
      }
    }
    return false;
  };

  const collectArrayCallableElements = (containerName, declStart, declEnd, openBracketIdx, closeBracketIdx, scope, propPrefix = []) => {
    const elems = extractDelimitedSpansForGuard(s, openBracketIdx, closeBracketIdx + 1, '[', ']');
    let hasSpreadBefore = false;
    for (let elemIdx = 0; elemIdx < elems.length; elemIdx++) {
      const el = elems[elemIdx];
      const eStart = skipWsAndCommentsForGuard(s, el.start, el.end);
      if (eStart >= el.end) continue;
      if (s.slice(eStart, eStart + 3) === '...') {
        hasSpreadBefore = true;
        continue;
      }
      const parsedRhs = parseCallableRhs(eStart, el.end);
      if (parsedRhs) {
        const fullPath = hasSpreadBefore ? null : [...propPrefix, String(elemIdx)];
        candidates.push({
          kind: 'method',
          containerKind: propPrefix.length > 0 ? 'object' : 'array',
          isStatic: false,
          isConstructor: false,
          name: `${containerName}${propPrefix.length ? '.' + propPrefix.join('.') : ''}[${elemIdx}]`,
          containerName,
          propName: String(elemIdx),
          propPath: fullPath,
          containerStart: declStart,
          containerEnd: declEnd,
          declStart: eStart,
          declEnd: parsedRhs.exprEnd,
          bodyStart: parsedRhs.bodyStart,
          bodyEnd: parsedRhs.bodyEnd,
          isConcise: parsedRhs.isConcise,
          paramOpenIdx: parsedRhs.paramOpenIdx,
          scopeStart: scope.start,
          scopeEnd: scope.end,
        });
      }
    }
  };

  const collectObjectCallableMembers = (containerName, declStart, declEnd, openBraceIdx, closeBraceIdx, scope, propPrefix = []) => {
    for (const prop of extractObjectPropSpansForGuard(s, openBraceIdx, closeBraceIdx + 1)) {
      const pStart = skipWsAndCommentsForGuard(s, prop.start, prop.end);
      if (pStart >= prop.end || s.slice(pStart, pStart + 3) === '...') continue;
      let cur = pStart;
      let isAsync = false;
      let isAccessor = false;
      const asyncM = s.slice(cur, prop.end).match(/^async(?![A-Za-z0-9_$])\s*/);
      if (asyncM) {
        const afterAsync = skipWsAndCommentsForGuard(s, cur + asyncM[0].length, prop.end);
        if (s[afterAsync] !== ':' && s[afterAsync] !== '(') { isAsync = true; cur = afterAsync; }
      }
      if (!isAsync) {
        const accM = s.slice(cur, prop.end).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
        if (accM) {
          const afterAcc = skipWsAndCommentsForGuard(s, cur + accM[0].length, prop.end);
          if (s[afterAcc] !== ':' && s[afterAcc] !== '(') { isAccessor = true; cur = afterAcc; }
        }
      }
      if (s[cur] === '*') cur = skipWsAndCommentsForGuard(s, cur + 1, prop.end);
      const keyTok = parsePropKeyToken(cur, prop.end);
      if (!keyTok) continue;
      const afterKey = skipWsAndCommentsForGuard(s, keyTok.endIdx, prop.end);
      const nextPrefix = [...propPrefix, keyTok.propName];
      const ovUncond = isUnconditionalInScope(declStart, scope);
      if (s[afterKey] === ':' && !isAsync && !isAccessor) {
        const parsedRhs = parseCallableRhs(afterKey + 1, prop.end);
        overwrites.push({
          kind: 'propAssign',
          containerName,
          propPath: nextPrefix,
          scope,
          start: pStart,
          rhsStart: afterKey + 1,
          end: parsedRhs ? parsedRhs.exprEnd : prop.end,
          isCallable: Boolean(parsedRhs),
          isUnconditional: ovUncond,
        });
        if (parsedRhs) {
          candidates.push({
            kind: 'method',
            containerKind: 'object',
            isStatic: false,
            isConstructor: false,
            name: `${containerName}.${nextPrefix.join('.')}`,
            containerName,
            propName: keyTok.propName,
            propPath: nextPrefix,
            containerStart: declStart,
            containerEnd: declEnd,
            declStart: pStart,
            declEnd: parsedRhs.exprEnd,
            bodyStart: parsedRhs.bodyStart,
            bodyEnd: parsedRhs.bodyEnd,
            isConcise: parsedRhs.isConcise,
            paramOpenIdx: parsedRhs.paramOpenIdx,
            scopeStart: scope.start,
            scopeEnd: scope.end,
          });
        } else {
          const subObj = parseObjectLiteralRhs(afterKey + 1, prop.end);
          if (subObj) {
            collectObjectCallableMembers(containerName, declStart, declEnd, subObj.openBraceIdx, subObj.closeBraceIdx, scope, nextPrefix);
          } else {
            const subArr = parseArrayLiteralRhs(afterKey + 1, prop.end);
            if (subArr) {
              collectArrayCallableElements(containerName, declStart, declEnd, subArr.openBracketIdx, subArr.closeBracketIdx, scope, nextPrefix);
            }
          }
        }
      } else if (s[afterKey] === '(') {
        const bal = readBalancedParens(s, afterKey);
        if (bal && bal.endIdx < prop.end) {
          const bPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, prop.end);
          if (s[bPos] === '{') {
            const brace = readBalancedBraces(s, bPos);
            if (brace && brace.endIdx < prop.end) {
              overwrites.push({
                kind: 'propAssign',
                containerName,
                propPath: nextPrefix,
                scope,
                start: pStart,
                rhsStart: pStart,
                end: brace.endIdx + 1,
                isCallable: true,
                isUnconditional: ovUncond,
              });
              candidates.push({
                kind: 'method',
                containerKind: 'object',
                isStatic: false,
                isConstructor: false,
                name: `${containerName}.${nextPrefix.join('.')}`,
                containerName,
                propName: keyTok.propName,
                propPath: nextPrefix,
                containerStart: declStart,
                containerEnd: declEnd,
                declStart: pStart,
                declEnd: brace.endIdx + 1,
                paramOpenIdx: afterKey,
                scopeStart: scope.start,
                scopeEnd: scope.end,
              });
            }
          }
        }
      } else {
        overwrites.push({
          kind: 'propAssign',
          containerName,
          propPath: nextPrefix,
          scope,
          start: pStart,
          rhsStart: pStart,
          end: prop.end,
          isCallable: false,
          isUnconditional: ovUncond,
        });
      }
    }
  };

  const parseClassAfterKeyword = (classKwIdx) => {
    let cur = skipWsAndCommentsForGuard(s, classKwIdx + 5, s.length);
    let innerNameOffset = -1;
    const nameM = s.slice(cur).match(/^([A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])/);
    if (nameM && nameM[1] !== 'extends') {
      innerNameOffset = cur;
      cur = skipWsAndCommentsForGuard(s, cur + nameM[0].length, s.length);
    }
    if (s.slice(cur).match(/^extends(?![A-Za-z0-9_$])/)) {
      cur += 7;
      let p = 0;
      let b = 0;
      let q = null;
      while (cur < s.length) {
        const ch = s[cur];
        if (q) {
          if (ch === '\\') { cur += 2; continue; }
          if (ch === q) q = null;
          cur++;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { q = ch; cur++; continue; }
        if (ch === '(') p++;
        else if (ch === ')') p = Math.max(0, p - 1);
        else if (ch === '[') b++;
        else if (ch === ']') b = Math.max(0, b - 1);
        else if (ch === '{' && p === 0 && b === 0) break;
        cur++;
      }
    }
    cur = skipWsAndCommentsForGuard(s, cur, s.length);
    if (s[cur] !== '{') return null;
    const brace = readBalancedBraces(s, cur);
    if (!brace) return null;
    return { innerNameOffset, openBraceIdx: cur, closeBraceIdx: brace.endIdx, endIdx: brace.endIdx + 1 };
  };

  const collectClassCallableMembers = (containerName, declStart, declEnd, openBraceIdx, closeBraceIdx, scope) => {
    classBodyRanges.push({ declStart, openBraceIdx, closeBraceIdx });
    let pos = openBraceIdx + 1;
    while (pos < closeBraceIdx) {
      pos = skipWsAndCommentsForGuard(s, pos, closeBraceIdx);
      if (pos >= closeBraceIdx) break;
      if (s[pos] === ';') { pos++; continue; }
      const memberStart = pos;
      let isStatic = false;
      let isAsync = false;
      let isAccessor = false;
      const staticM = s.slice(pos, closeBraceIdx).match(/^static(?![A-Za-z0-9_$])\s*/);
      if (staticM) {
        const afterStatic = skipWsAndCommentsForGuard(s, pos + staticM[0].length, closeBraceIdx);
        if (s[afterStatic] === '{') {
          const br = readBalancedBraces(s, afterStatic);
          if (br && br.endIdx < closeBraceIdx) {
            classStaticBlocks.push({ containerStart: declStart, start: memberStart, bodyStart: afterStatic + 1, end: br.endIdx + 1 });
            pos = br.endIdx + 1;
            continue;
          }
        } else if (s[afterStatic] !== '(' && s[afterStatic] !== '=') {
          isStatic = true;
          pos = afterStatic;
        }
      }
      const asyncM = s.slice(pos, closeBraceIdx).match(/^async(?![A-Za-z0-9_$])\s*/);
      if (asyncM) {
        const afterAsync = skipWsAndCommentsForGuard(s, pos + asyncM[0].length, closeBraceIdx);
        if (s[afterAsync] !== '(' && s[afterAsync] !== '=') { isAsync = true; pos = afterAsync; }
      }
      if (!isAsync) {
        const accM = s.slice(pos, closeBraceIdx).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
        if (accM) {
          const afterAcc = skipWsAndCommentsForGuard(s, pos + accM[0].length, closeBraceIdx);
          if (s[afterAcc] !== '(' && s[afterAcc] !== '=') { isAccessor = true; pos = afterAcc; }
        }
      }
      if (s[pos] === '*') pos = skipWsAndCommentsForGuard(s, pos + 1, closeBraceIdx);
      const keyTok = parsePropKeyToken(pos, closeBraceIdx);
      if (!keyTok) {
        const nextSemi = s.indexOf(';', pos);
        pos = nextSemi >= 0 && nextSemi < closeBraceIdx ? nextSemi + 1 : closeBraceIdx;
        continue;
      }
      if (keyTok.propName === containerName && !/^['"`\[]/.test(s[pos])) {
        ignoredIdOffsets.add(pos);
      }
      const afterKey = skipWsAndCommentsForGuard(s, keyTok.endIdx, closeBraceIdx);
      if (s[afterKey] === '(') {
        const bal = readBalancedParens(s, afterKey);
        if (bal && bal.endIdx < closeBraceIdx) {
          const bPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, closeBraceIdx);
          if (s[bPos] === '{') {
            const brace = readBalancedBraces(s, bPos);
            if (brace && brace.endIdx < closeBraceIdx) {
              candidates.push({
                kind: 'method',
                containerKind: 'class',
                isStatic,
                isConstructor: !isStatic && keyTok.propName === 'constructor',
                name: `${containerName}.${keyTok.propName}`,
                containerName,
                propName: keyTok.propName,
                containerStart: declStart,
                containerEnd: declEnd,
                declStart: memberStart,
                declEnd: brace.endIdx + 1,
                bodyStart: bPos + 1,
                paramOpenIdx: afterKey,
                scopeStart: scope.start,
                scopeEnd: scope.end,
              });
              pos = brace.endIdx + 1;
              continue;
            }
          }
        }
      } else if (s[afterKey] === '=' && !isAsync && !isAccessor) {
        const parsedRhs = parseCallableRhs(afterKey + 1, closeBraceIdx);
        if (parsedRhs) {
          let mEnd = parsedRhs.exprEnd;
          const afterSemi = skipWsAndCommentsForGuard(s, mEnd, closeBraceIdx);
          if (s[afterSemi] === ';') mEnd = afterSemi + 1;
          candidates.push({
            kind: 'method',
            containerKind: 'class',
            isStatic,
            isConstructor: false,
            name: `${containerName}.${keyTok.propName}`,
            containerName,
            propName: keyTok.propName,
            containerStart: declStart,
            containerEnd: declEnd,
            declStart: memberStart,
            declEnd: mEnd,
            bodyStart: parsedRhs.bodyStart,
            bodyEnd: parsedRhs.bodyEnd,
            isConcise: parsedRhs.isConcise,
            paramOpenIdx: parsedRhs.paramOpenIdx,
            scopeStart: scope.start,
            scopeEnd: scope.end,
          });
          pos = mEnd;
          continue;
        }
      }
      if (s[pos] === '{') {
        const br = readBalancedBraces(s, pos);
        if (br && br.endIdx < closeBraceIdx) { pos = br.endIdx + 1; continue; }
      }
      const nextEnd = scanConciseExprEndForGuard(s, afterKey, closeBraceIdx);
      pos = nextEnd > memberStart ? nextEnd : memberStart + 1;
    }
  };

  const handleAssignedRhs = (varName, declStart, rhsStart, scope) => {
    const parsedRhs = parseCallableRhs(rhsStart, s.length);
    if (parsedRhs) {
      let declEnd = parsedRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
      if (s[afterSemi] === ';') declEnd = afterSemi + 1;
      candidates.push({
        kind: 'fn',
        name: varName,
        declStart,
        declEnd,
        bodyStart: parsedRhs.bodyStart,
        bodyEnd: parsedRhs.bodyEnd,
        isConcise: parsedRhs.isConcise,
        paramOpenIdx: parsedRhs.paramOpenIdx,
        scopeStart: scope.start,
        scopeEnd: scope.end,
      });
      return declEnd;
    }
    const objRhs = parseObjectLiteralRhs(rhsStart, s.length);
    if (objRhs) {
      let declEnd = objRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
      if (s[afterSemi] === ';') declEnd = afterSemi + 1;
      collectObjectCallableMembers(varName, declStart, declEnd, objRhs.openBraceIdx, objRhs.closeBraceIdx, scope);
      return declEnd;
    }
    const arrRhs = parseArrayLiteralRhs(rhsStart, s.length);
    if (arrRhs) {
      let declEnd = arrRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
      if (s[afterSemi] === ';') declEnd = afterSemi + 1;
      collectArrayCallableElements(varName, declStart, declEnd, arrRhs.openBracketIdx, arrRhs.closeBracketIdx, scope);
      return declEnd;
    }
    const rhsFirst = skipWsAndCommentsForGuard(s, rhsStart, s.length);
    const objAssignM = s.slice(rhsFirst).match(/^Object\s*\.\s*assign\s*\(/);
    if (objAssignM) {
      const openIdx = rhsFirst + objAssignM[0].length - 1;
      const bal = readBalancedParens(s, openIdx);
      if (bal) {
        let declEnd = bal.endIdx + 1;
        const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
        if (s[afterSemi] === ';') declEnd = afterSemi + 1;
        const args = extractDelimitedSpansForGuard(s, openIdx, bal.endIdx + 1, '(', ')');
        if (args.length >= 1) {
          const arg0Obj = parseObjectLiteralRhs(args[0].start, args[0].end);
          if (arg0Obj) {
            for (const arg of args) {
              const srcObj = parseObjectLiteralRhs(arg.start, arg.end);
              if (srcObj) {
                collectObjectCallableMembers(varName, declStart, declEnd, srcObj.openBraceIdx, srcObj.closeBraceIdx, scope);
              }
            }
            return declEnd;
          }
        }
      }
    }
    if (/^class(?![A-Za-z0-9_$])/.test(s.slice(rhsFirst))) {
      const cls = parseClassAfterKeyword(rhsFirst);
      if (cls) {
        const afterCls = skipWsAndCommentsForGuard(s, cls.endIdx, s.length);
        if (s[afterCls] !== '(' && s[afterCls] !== '.' && s[afterCls] !== '?') {
          let declEnd = cls.endIdx;
          if (s[afterCls] === ';') declEnd = afterCls + 1;
          if (cls.innerNameOffset >= 0) ignoredIdOffsets.add(cls.innerNameOffset);
          collectClassCallableMembers(varName, declStart, declEnd, cls.openBraceIdx, cls.closeBraceIdx, scope);
          return declEnd;
        }
      }
    }
    let newPos = rhsFirst;
    let newLimit = s.length;
    let wrappedClose = -1;
    while (newPos < newLimit && s[newPos] === '(') {
      const bal = readBalancedParens(s, newPos);
      if (!bal || bal.endIdx >= newLimit) break;
      const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, newLimit);
      const afterCh = s[afterBal] || '';
      const hasNewlineBetween = s.slice(bal.endIdx + 1, afterBal).includes('\n');
      if (
        afterBal >= newLimit ||
        afterCh === '' ||
        afterCh === ';' ||
        afterCh === ',' ||
        afterCh === '}' ||
        (hasNewlineBetween && !/^[.(?\[+\-*/%&|^!<>=]/.test(afterCh))
      ) {
        const innerFirst = skipWsAndCommentsForGuard(s, newPos + 1, bal.endIdx);
        if (/^new(?![A-Za-z0-9_$])/.test(s.slice(innerFirst, bal.endIdx)) || s[innerFirst] === '(') {
          if (wrappedClose < 0) wrappedClose = bal.endIdx;
          newPos = innerFirst;
          newLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }
    const newKwM = s.slice(newPos, newLimit).match(/^new(?![A-Za-z0-9_$])/);
    if (newKwM) {
      const clsStart = skipWsAndCommentsForGuard(s, newPos + 3, newLimit);
      const clsM = s.slice(clsStart, newLimit).match(/^([A-Za-z_$][\w$]*)/);
      if (clsM) {
        const className = clsM[1];
        const afterNew = skipWsAndCommentsForGuard(s, clsStart + className.length, newLimit);
        let endOff = afterNew;
        if (afterNew < newLimit && s[afterNew] === '(') {
          const bal = readBalancedParens(s, afterNew);
          if (bal && bal.endIdx < newLimit) endOff = bal.endIdx + 1;
        }
        const insideTail = skipWsAndCommentsForGuard(s, endOff, newLimit);
        const validWrapped = wrappedClose < 0 || insideTail >= newLimit;
        if (validWrapped) {
          const outerEnd = wrappedClose >= 0 ? wrappedClose + 1 : endOff;
          const afterInst = skipWsAndCommentsForGuard(s, outerEnd, s.length);
          const afterCh = s[afterInst] || '';
          const hasNewlineBetween = s.slice(outerEnd, afterInst).includes('\n');
          if (
            afterInst >= s.length ||
            afterCh === ';' ||
            afterCh === ',' ||
            afterCh === '}' ||
            (hasNewlineBetween && !/^[.(?\[+\-*/%&|^!<>=]/.test(afterCh))
          ) {
            const declEnd = afterCh === ';' ? afterInst + 1 : outerEnd;
            instanceBindings.push({ varName, className, declStart, declEnd, scope });
            return declEnd;
          }
        }
      }
    }
    return -1;
  };

  const isRegexStartAtForGuard = (textStr, slashIdx) => {
    let i = slashIdx - 1;
    while (i >= 0) {
      if (/\s/.test(textStr[i])) { i--; continue; }
      if (i >= 1 && textStr[i] === '/' && textStr[i - 1] === '*') {
        const openIdx = textStr.lastIndexOf('/*', i - 2);
        if (openIdx >= 0) { i = openIdx - 1; continue; }
      }
      break;
    }
    if (i < 0) return true;
    const prev = textStr[i];
    if (prev === '+' && i > 0 && textStr[i - 1] === '+') return false;
    if (prev === '-' && i > 0 && textStr[i - 1] === '-') return false;
    if ('=([,{:;!?&|~^+-*/%<>}'.includes(prev)) return true;
    if (/[A-Za-z0-9_$]/.test(prev)) {
      let start = i;
      while (start > 0 && /[A-Za-z0-9_$]/.test(textStr[start - 1])) start--;
      if (start > 0 && textStr[start - 1] === '.') return false;
      const word = textStr.slice(start, i + 1);
      return /^(?:return|throw|case|yield|await|typeof|void|delete|in|instanceof|of|else|do|new|export|default)$/.test(word);
    }
    return false;
  };

  const scanConciseExprEndForGuard = (textStr, startIdx, endLimit) => {
    let p = 0;
    let b = 0;
    let c = 0;
    let q = null;
    let k = startIdx;
    while (k < endLimit && /\s/.test(textStr[k])) k++;
    const exprStart = k;
    for (; k < endLimit; k++) {
      const ch = textStr[k];
      if (q) {
        if (ch === '\\') { k++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '/' && textStr[k + 1] === '/') { while (k < endLimit && textStr[k] !== '\n') k++; continue; }
      if (ch === '/' && textStr[k + 1] === '*') {
        const cl = textStr.indexOf('*/', k + 2);
        k = cl >= 0 && cl + 2 <= endLimit ? cl + 1 : endLimit;
        continue;
      }
      if (ch === '/' && isRegexStartAtForGuard(textStr, k)) {
        const reEnd = scanRegexTokenEnd(textStr, k);
        if (reEnd >= 0 && reEnd < endLimit) { k = reEnd; continue; }
      }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
      if (ch === '(') p++;
      else if (ch === ')') { if (p === 0) return k; p--; }
      else if (ch === '[') b++;
      else if (ch === ']') { if (b === 0) return k; b--; }
      else if (ch === '{') c++;
      else if (ch === '}') { if (c === 0) return k; c--; }
      else if (p === 0 && b === 0 && c === 0) {
        if (ch === ';') return k + 1;
        if (ch === ',') return k;
        if (ch === '\n') {
          const prev = textStr.slice(exprStart, k).trimEnd();
          if (prev && !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) return k;
        }
      }
    }
    return endLimit;
  };

  const collectDiscardedCallables = (exprStart, exprEnd, scope) => {
    const pos = skipWsAndCommentsForGuard(s, exprStart, exprEnd);
    if (pos >= exprEnd) return;
    const fn = parseCallableRhs(pos, exprEnd);
    if (fn) {
      candidates.push({
        kind: 'fn',
        name: null,
        declStart: pos,
        declEnd: fn.exprEnd,
        scopeStart: scope.start,
        scopeEnd: scope.end,
      });
      return;
    }
    const obj = parseObjectLiteralRhs(pos, exprEnd);
    if (obj) {
      for (const rProp of extractObjectPropSpansForGuard(s, obj.openBraceIdx, obj.closeBraceIdx + 1)) {
        const rpStart = skipWsAndCommentsForGuard(s, rProp.start, rProp.end);
        if (rpStart >= rProp.end || s.slice(rpStart, rpStart + 3) === '...') continue;
        let rCur = rpStart;
        let rAsync = false;
        let rAcc = false;
        const am = s.slice(rCur, rProp.end).match(/^async(?![A-Za-z0-9_$])\s*/);
        if (am) {
          const aa = skipWsAndCommentsForGuard(s, rCur + am[0].length, rProp.end);
          if (s[aa] !== ':' && s[aa] !== '(') { rAsync = true; rCur = aa; }
        }
        if (!rAsync) {
          const acm = s.slice(rCur, rProp.end).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
          if (acm) {
            const aa = skipWsAndCommentsForGuard(s, rCur + acm[0].length, rProp.end);
            if (s[aa] !== ':' && s[aa] !== '(') { rAcc = true; rCur = aa; }
          }
        }
        if (s[rCur] === '*') rCur = skipWsAndCommentsForGuard(s, rCur + 1, rProp.end);
        const rKey = parsePropKeyToken(rCur, rProp.end);
        if (!rKey) continue;
        const rAfterKey = skipWsAndCommentsForGuard(s, rKey.endIdx, rProp.end);
        if (s[rAfterKey] === ':' && !rAsync && !rAcc) {
          collectDiscardedCallables(rAfterKey + 1, rProp.end, scope);
        } else if (s[rAfterKey] === '(') {
          const bal = readBalancedParens(s, rAfterKey);
          if (bal && bal.endIdx < rProp.end) {
            const bPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, rProp.end);
            if (s[bPos] === '{') {
              const br = readBalancedBraces(s, bPos);
              if (br && br.endIdx < rProp.end) {
                candidates.push({
                  kind: 'fn',
                  name: null,
                  declStart: rpStart,
                  declEnd: br.endIdx + 1,
                  scopeStart: scope.start,
                  scopeEnd: scope.end,
                });
              }
            }
          }
        }
      }
      return;
    }
    const arr = parseArrayLiteralRhs(pos, exprEnd);
    if (arr) {
      for (const el of extractDelimitedSpansForGuard(s, arr.openBracketIdx, arr.closeBracketIdx + 1, '[', ']')) {
        const es = skipWsAndCommentsForGuard(s, el.start, el.end);
        if (es >= el.end || s.slice(es, es + 3) === '...') continue;
        collectDiscardedCallables(es, el.end, scope);
      }
    }
  };

  const parseDestructuringPattern = (startPos, limitEnd, isDecl, scope, allowDefault = false) => {
    const pos = skipWsAndCommentsForGuard(s, startPos, limitEnd);
    if (pos >= limitEnd) return null;
    if (s[pos] === '{') {
      const patBrace = readBalancedBraces(s, pos);
      if (!patBrace || patBrace.endIdx >= limitEnd) return null;
      const props = [];
      let hasRest = false;
      let rest = null;
      for (const prop of extractObjectPropSpansForGuard(s, pos, patBrace.endIdx + 1)) {
        const ps = skipWsAndCommentsForGuard(s, prop.start, prop.end);
        if (ps >= prop.end) continue;
        if (s.slice(ps, ps + 3) === '...') {
          hasRest = true;
          const rs = skipWsAndCommentsForGuard(s, ps + 3, prop.end);
          const rm = s.slice(rs, prop.end).match(/^([A-Za-z_$][\w$]*)/);
          if (rm) {
            rest = { kind: 'ident', name: rm[1], offset: rs };
            ignoredIdOffsets.add(rs);
            if (isDecl) varDeclScopes.push({ name: rm[1], scope });
          }
          continue;
        }
        let keyName = null;
        let ak = -1;
        const keyTok = parsePropKeyToken(ps, prop.end);
        if (keyTok) {
          keyName = keyTok.propName;
          ak = skipWsAndCommentsForGuard(s, keyTok.endIdx, prop.end);
        } else if (s[ps] === '[') {
          const br = readBalancedBracketsForGuard(s, ps);
          if (br && br.endIdx < prop.end) {
            ak = skipWsAndCommentsForGuard(s, br.endIdx + 1, prop.end);
          }
        }
        if (ak < 0) continue;
        if (s[ak] === ':') {
          const vs = skipWsAndCommentsForGuard(s, ak + 1, prop.end);
          const sub = parseDestructuringPattern(vs, prop.end, isDecl, scope, true);
          if (sub) props.push({ keyName, target: sub.pat });
        } else if (keyName !== null && (ak >= prop.end || (s[ak] === '=' && s[ak + 1] !== '=' && s[ak + 1] !== '>'))) {
          ignoredIdOffsets.add(ps);
          if (isDecl) varDeclScopes.push({ name: keyName, scope });
          const defaultCallable = s[ak] === '=' ? parseCallableRhs(ak + 1, prop.end) : null;
          props.push({
            keyName,
            target: {
              kind: 'ident',
              name: keyName,
              offset: ps,
              defaultStart: s[ak] === '=' ? ak : -1,
              defaultExprStart: s[ak] === '=' ? ak + 1 : -1,
              defaultEnd: s[ak] === '=' ? prop.end : -1,
              defaultCallable,
            },
          });
        }
      }
      const afterPat = skipWsAndCommentsForGuard(s, patBrace.endIdx + 1, limitEnd);
      let defaultStart = -1;
      let defaultExprStart = -1;
      let defaultEnd = -1;
      let endIdx = afterPat;
      if (allowDefault && afterPat < limitEnd && s[afterPat] === '=' && s[afterPat + 1] !== '=' && s[afterPat + 1] !== '>') {
        defaultStart = afterPat;
        defaultExprStart = afterPat + 1;
        defaultEnd = limitEnd;
        endIdx = limitEnd;
      }
      return {
        pat: { kind: 'object', openIdx: pos, closeIdx: patBrace.endIdx, props, rest, hasRest, defaultStart, defaultExprStart, defaultEnd },
        endIdx,
      };
    }
    if (s[pos] === '[') {
      const patBr = readBalancedBracketsForGuard(s, pos);
      if (!patBr || patBr.endIdx >= limitEnd) return null;
      const elems = [];
      let hasRest = false;
      let rest = null;
      let restStartIdx = 0;
      const rawElems = extractDelimitedSpansForGuard(s, pos, patBr.endIdx + 1, '[', ']');
      for (let eIdx = 0; eIdx < rawElems.length; eIdx++) {
        const es = skipWsAndCommentsForGuard(s, rawElems[eIdx].start, rawElems[eIdx].end);
        if (es >= rawElems[eIdx].end) continue;
        if (s.slice(es, es + 3) === '...') {
          hasRest = true;
          restStartIdx = eIdx;
          const rs = skipWsAndCommentsForGuard(s, es + 3, rawElems[eIdx].end);
          const sub = parseDestructuringPattern(rs, rawElems[eIdx].end, isDecl, scope, false);
          if (sub) rest = sub.pat;
          break;
        }
        const sub = parseDestructuringPattern(es, rawElems[eIdx].end, isDecl, scope, true);
        if (sub) elems.push({ index: eIdx, target: sub.pat });
      }
      const afterPat = skipWsAndCommentsForGuard(s, patBr.endIdx + 1, limitEnd);
      let defaultStart = -1;
      let defaultExprStart = -1;
      let defaultEnd = -1;
      let endIdx = afterPat;
      if (allowDefault && afterPat < limitEnd && s[afterPat] === '=' && s[afterPat + 1] !== '=' && s[afterPat + 1] !== '>') {
        defaultStart = afterPat;
        defaultExprStart = afterPat + 1;
        defaultEnd = limitEnd;
        endIdx = limitEnd;
      }
      return {
        pat: { kind: 'array', openIdx: pos, closeIdx: patBr.endIdx, elems, rest, restStartIdx, hasRest, defaultStart, defaultExprStart, defaultEnd },
        endIdx,
      };
    }
    const idM = s.slice(pos, limitEnd).match(/^([A-Za-z_$][\w$]*)/);
    if (!idM) return null;
    const localName = idM[1];
    const afterId = skipWsAndCommentsForGuard(s, pos + localName.length, limitEnd);
    const hasDef = allowDefault && afterId < limitEnd && s[afterId] === '=' && s[afterId + 1] !== '=' && s[afterId + 1] !== '>';
    if (afterId < limitEnd && !hasDef) {
      if (
        !isDecl &&
        !/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class|this|super|exports|module)$/.test(localName)
      ) {
        let chainCur = afterId;
        const propPath = [];
        let isArrayRoot = false;
        let chainValid = true;
        while (chainCur < limitEnd) {
          const nextTok = skipWsAndCommentsForGuard(s, chainCur, limitEnd);
          if (nextTok >= limitEnd) break;
          if (s[nextTok] === '.' && s[nextTok + 1] !== '.') {
            const keyStart = skipWsAndCommentsForGuard(s, nextTok + 1, limitEnd);
            const keyM = s.slice(keyStart, limitEnd).match(/^([A-Za-z_$][\w$]*)/);
            if (!keyM) { chainValid = false; break; }
            propPath.push(keyM[1]);
            chainCur = keyStart + keyM[1].length;
          } else if (s[nextTok] === '[') {
            const keyTok = parsePropKeyToken(nextTok, limitEnd);
            if (keyTok) {
              propPath.push(keyTok.propName);
              chainCur = keyTok.endIdx;
            } else {
              const br = readBalancedBracketsForGuard(s, nextTok);
              if (br && br.endIdx < limitEnd && /^\d+$/.test(br.content.trim())) {
                if (propPath.length === 0) isArrayRoot = true;
                propPath.push(br.content.trim());
                chainCur = br.endIdx + 1;
              } else {
                chainValid = false;
                break;
              }
            }
          } else {
            break;
          }
        }
        if (chainValid && propPath.length > 0) {
          const afterTarget = skipWsAndCommentsForGuard(s, chainCur, limitEnd);
          const hasMemberDef = allowDefault && afterTarget < limitEnd && s[afterTarget] === '=' && s[afterTarget + 1] !== '=' && s[afterTarget + 1] !== '>';
          if (afterTarget >= limitEnd || hasMemberDef) {
            ignoredIdOffsets.add(pos);
            const defaultCallable = hasMemberDef ? parseCallableRhs(afterTarget + 1, limitEnd) : null;
            return {
              pat: {
                kind: 'member',
                rootName: localName,
                propPath,
                propName: propPath[propPath.length - 1],
                isArrayRoot,
                offset: pos,
                defaultStart: hasMemberDef ? afterTarget : -1,
                defaultExprStart: hasMemberDef ? afterTarget + 1 : -1,
                defaultEnd: hasMemberDef ? limitEnd : -1,
                defaultCallable,
              },
              endIdx: hasMemberDef ? limitEnd : afterTarget,
            };
          }
        }
      }
      return null;
    }
    ignoredIdOffsets.add(pos);
    if (isDecl) varDeclScopes.push({ name: localName, scope });
    const defaultCallable = hasDef ? parseCallableRhs(afterId + 1, limitEnd) : null;
    return {
      pat: {
        kind: 'ident',
        name: localName,
        offset: pos,
        defaultStart: hasDef ? afterId : -1,
        defaultExprStart: hasDef ? afterId + 1 : -1,
        defaultEnd: hasDef ? limitEnd : -1,
        defaultCallable,
      },
      endIdx: hasDef ? limitEnd : afterId,
    };
  };

  const inspectObjectLiteralPropsForPattern = (openBraceIdx, closeBraceIdx) => {
    const entries = [];
    for (const rProp of extractObjectPropSpansForGuard(s, openBraceIdx, closeBraceIdx + 1)) {
      const rpStart = skipWsAndCommentsForGuard(s, rProp.start, rProp.end);
      if (rpStart >= rProp.end) continue;
      if (s.slice(rpStart, rpStart + 3) === '...') {
        entries.push({ isSpread: true, rpStart, propEnd: rProp.end });
        continue;
      }
      let rCur = rpStart;
      let rAsync = false;
      let rAcc = false;
      const am = s.slice(rCur, rProp.end).match(/^async(?![A-Za-z0-9_$])\s*/);
      if (am) {
        const aa = skipWsAndCommentsForGuard(s, rCur + am[0].length, rProp.end);
        if (s[aa] !== ':' && s[aa] !== '(') { rAsync = true; rCur = aa; }
      }
      if (!rAsync) {
        const acm = s.slice(rCur, rProp.end).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
        if (acm) {
          const aa = skipWsAndCommentsForGuard(s, rCur + acm[0].length, rProp.end);
          if (s[aa] !== ':' && s[aa] !== '(') { rAcc = true; rCur = aa; }
        }
      }
      if (s[rCur] === '*') rCur = skipWsAndCommentsForGuard(s, rCur + 1, rProp.end);
      const rKey = parsePropKeyToken(rCur, rProp.end);
      if (!rKey) continue;
      const rAfterKey = skipWsAndCommentsForGuard(s, rKey.endIdx, rProp.end);
      let isUndefVal = false;
      let valStart = -1;
      let valEnd = -1;
      let methodFn = null;
      if (s[rAfterKey] === ':' && !rAsync && !rAcc) {
        valStart = rAfterKey + 1;
        valEnd = rProp.end;
        isUndefVal = isUndefinedLiteralExpr(valStart, valEnd);
      } else if (s[rAfterKey] === '(') {
        const bal = readBalancedParens(s, rAfterKey);
        if (bal && bal.endIdx < rProp.end) {
          const bPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, rProp.end);
          if (s[bPos] === '{') {
            const br = readBalancedBraces(s, bPos);
            if (br && br.endIdx < rProp.end) {
              methodFn = {
                declStart: rpStart,
                exprEnd: br.endIdx + 1,
                bodyStart: bPos + 1,
                bodyEnd: br.endIdx,
                isConcise: false,
                paramOpenIdx: rAfterKey,
              };
            }
          }
        }
      }
      entries.push({ isSpread: false, propName: rKey.propName, rpStart, propEnd: rProp.end, isUndefVal, valStart, valEnd, methodFn });
    }
    return entries;
  };

  const resolveRhsSpec = (valSpec) => {
    if (!valSpec || valSpec.kind === 'missing' || valSpec.kind === 'undefined' || valSpec.kind === 'unknown' || valSpec.kind === 'callable' || valSpec.kind === 'object' || valSpec.kind === 'array') {
      return valSpec || { kind: 'unknown' };
    }
    if (valSpec.kind === 'expr') {
      const pos = skipWsAndCommentsForGuard(s, valSpec.start, valSpec.end);
      if (pos >= valSpec.end) return { kind: 'missing' };
      if (isUndefinedLiteralExpr(pos, valSpec.end)) return { kind: 'undefined' };
      const obj = parseObjectLiteralRhs(pos, valSpec.end);
      if (obj) return { kind: 'object', ...obj };
      const arr = parseArrayLiteralRhs(pos, valSpec.end);
      if (arr) return { kind: 'array', ...arr };
      const fn = parseCallableRhs(pos, valSpec.end);
      if (fn) return { kind: 'callable', declStart: pos, ...fn };
      return { kind: 'unknown' };
    }
    return { kind: 'unknown' };
  };

  const matchPatternAgainstValue = (pat, valSpec, scope, stmtStart, declEnd, isDecl, parentMayBePartial = false, outList = candidates) => {
    const val = resolveRhsSpec(valSpec);
    if (pat.defaultStart >= 0) {
      if (val.kind === 'missing' || val.kind === 'undefined') {
        if (pat.kind === 'ident') {
          if (pat.defaultCallable) {
            const varScope = isDecl ? scope : resolveVarScope(pat.name, stmtStart);
            outList.push({
              kind: 'fn',
              name: pat.name,
              declStart: pat.defaultStart,
              declEnd: pat.defaultCallable.exprEnd,
              bodyStart: pat.defaultCallable.bodyStart,
              bodyEnd: pat.defaultCallable.bodyEnd,
              isConcise: pat.defaultCallable.isConcise,
              paramOpenIdx: pat.defaultCallable.paramOpenIdx,
              scopeStart: varScope.start,
              scopeEnd: varScope.end,
            });
          }
          return;
        }
        if (pat.kind === 'member') {
          const varScope = resolveVarScope(pat.rootName, stmtStart);
          if (pat.defaultCallable) {
            outList.push({
              kind: 'method',
              containerKind: pat.isArrayRoot ? 'array' : 'object',
              isStatic: false,
              isConstructor: false,
              name: pat.isArrayRoot ? `${pat.rootName}[${pat.propName}]` : `${pat.rootName}.${pat.propPath.join('.')}`,
              containerName: pat.rootName,
              propName: pat.propName,
              propPath: pat.propPath,
              containerStart: pat.offset,
              containerEnd: pat.defaultCallable.exprEnd,
              declStart: pat.offset,
              declEnd: pat.defaultCallable.exprEnd,
              bodyStart: pat.defaultCallable.bodyStart,
              bodyEnd: pat.defaultCallable.bodyEnd,
              isConcise: pat.defaultCallable.isConcise,
              paramOpenIdx: pat.defaultCallable.paramOpenIdx,
              scopeStart: varScope.start,
              scopeEnd: varScope.end,
            });
          } else if (!pat.isArrayRoot && outList === candidates) {
            const subObj = parseObjectLiteralRhs(pat.defaultExprStart, pat.defaultEnd);
            if (subObj) {
              collectObjectCallableMembers(pat.rootName, pat.offset, subObj.exprEnd, subObj.openBraceIdx, subObj.closeBraceIdx, varScope, pat.propPath);
            } else {
              const subArr = parseArrayLiteralRhs(pat.defaultExprStart, pat.defaultEnd);
              if (subArr) {
                collectArrayCallableElements(pat.rootName, pat.offset, subArr.exprEnd, subArr.openBracketIdx, subArr.closeBracketIdx, varScope, pat.propPath);
              }
            }
          }
          return;
        }
        matchPatternAgainstValue({ ...pat, defaultStart: -1 }, { kind: 'expr', start: pat.defaultExprStart, end: pat.defaultEnd }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
        return;
      }
      if (val.kind === 'unknown') {
        if (pat.kind === 'ident') {
          if (pat.defaultCallable) {
            const varScope = isDecl ? scope : resolveVarScope(pat.name, stmtStart);
            outList.push({
              kind: 'fn',
              name: pat.name,
              declStart: pat.defaultStart,
              declEnd: pat.defaultCallable.exprEnd,
              bodyStart: pat.defaultCallable.bodyStart,
              bodyEnd: pat.defaultCallable.bodyEnd,
              isConcise: pat.defaultCallable.isConcise,
              paramOpenIdx: pat.defaultCallable.paramOpenIdx,
              scopeStart: varScope.start,
              scopeEnd: varScope.end,
            });
          }
          return;
        }
        if (pat.kind === 'member') {
          const varScope = resolveVarScope(pat.rootName, stmtStart);
          if (pat.defaultCallable) {
            outList.push({
              kind: 'method',
              containerKind: pat.isArrayRoot ? 'array' : 'object',
              isStatic: false,
              isConstructor: false,
              name: pat.isArrayRoot ? `${pat.rootName}[${pat.propName}]` : `${pat.rootName}.${pat.propPath.join('.')}`,
              containerName: pat.rootName,
              propName: pat.propName,
              propPath: pat.propPath,
              containerStart: pat.offset,
              containerEnd: pat.defaultCallable.exprEnd,
              declStart: pat.offset,
              declEnd: pat.defaultCallable.exprEnd,
              bodyStart: pat.defaultCallable.bodyStart,
              bodyEnd: pat.defaultCallable.bodyEnd,
              isConcise: pat.defaultCallable.isConcise,
              paramOpenIdx: pat.defaultCallable.paramOpenIdx,
              scopeStart: varScope.start,
              scopeEnd: varScope.end,
            });
          } else if (!pat.isArrayRoot && outList === candidates) {
            const subObj = parseObjectLiteralRhs(pat.defaultExprStart, pat.defaultEnd);
            if (subObj) {
              collectObjectCallableMembers(pat.rootName, pat.offset, subObj.exprEnd, subObj.openBraceIdx, subObj.closeBraceIdx, varScope, pat.propPath);
            } else {
              const subArr = parseArrayLiteralRhs(pat.defaultExprStart, pat.defaultEnd);
              if (subArr) {
                collectArrayCallableElements(pat.rootName, pat.offset, subArr.exprEnd, subArr.openBracketIdx, subArr.closeBracketIdx, varScope, pat.propPath);
              }
            }
          }
          return;
        }
        matchPatternAgainstValue({ ...pat, defaultStart: -1 }, { kind: 'expr', start: pat.defaultExprStart, end: pat.defaultEnd }, scope, stmtStart, declEnd, isDecl, true, outList);
        return;
      }
      if (!parentMayBePartial) {
        if (pat.kind === 'ident' || pat.kind === 'member') {
          if (pat.defaultCallable) {
            outList.push({
              kind: 'fn',
              name: null,
              declStart: pat.defaultStart,
              declEnd: pat.defaultCallable.exprEnd,
              bodyStart: pat.defaultCallable.bodyStart,
              bodyEnd: pat.defaultCallable.bodyEnd,
              isConcise: pat.defaultCallable.isConcise,
              paramOpenIdx: pat.defaultCallable.paramOpenIdx,
              scopeStart: scope.start,
              scopeEnd: scope.end,
            });
          } else if (pat.kind === 'member') {
            const prevLen = candidates.length;
            collectDiscardedCallables(pat.defaultExprStart, pat.defaultEnd, scope);
            if (outList !== candidates && candidates.length > prevLen) {
              outList.push(...candidates.splice(prevLen));
            }
          }
        } else {
          const prevLen = candidates.length;
          collectDiscardedCallables(pat.defaultExprStart, pat.defaultEnd, scope);
          if (outList !== candidates && candidates.length > prevLen) {
            outList.push(...candidates.splice(prevLen));
          }
        }
      } else if (pat.kind !== 'ident' && pat.kind !== 'member') {
        matchPatternAgainstValue({ ...pat, defaultStart: -1 }, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, true, outList);
      } else if (pat.kind === 'member') {
        const varScope = resolveVarScope(pat.rootName, stmtStart);
        if (pat.defaultCallable) {
          outList.push({
            kind: 'method',
            containerKind: pat.isArrayRoot ? 'array' : 'object',
            isStatic: false,
            isConstructor: false,
            name: pat.isArrayRoot ? `${pat.rootName}[${pat.propName}]` : `${pat.rootName}.${pat.propPath.join('.')}`,
            containerName: pat.rootName,
            propName: pat.propName,
            propPath: pat.propPath,
            containerStart: pat.offset,
            containerEnd: pat.defaultCallable.exprEnd,
            declStart: pat.offset,
            declEnd: pat.defaultCallable.exprEnd,
            bodyStart: pat.defaultCallable.bodyStart,
            bodyEnd: pat.defaultCallable.bodyEnd,
            isConcise: pat.defaultCallable.isConcise,
            paramOpenIdx: pat.defaultCallable.paramOpenIdx,
            scopeStart: varScope.start,
            scopeEnd: varScope.end,
          });
        }
      } else if (pat.defaultCallable) {
        const varScope = isDecl ? scope : resolveVarScope(pat.name, stmtStart);
        outList.push({
          kind: 'fn',
          name: pat.name,
          declStart: pat.defaultStart,
          declEnd: pat.defaultCallable.exprEnd,
          bodyStart: pat.defaultCallable.bodyStart,
          bodyEnd: pat.defaultCallable.bodyEnd,
          isConcise: pat.defaultCallable.isConcise,
          paramOpenIdx: pat.defaultCallable.paramOpenIdx,
          scopeStart: varScope.start,
          scopeEnd: varScope.end,
        });
      }
      matchPatternAgainstValue({ ...pat, defaultStart: -1 }, val, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
      return;
    }

    if (pat.kind === 'ident') {
      const varScope = isDecl ? scope : resolveVarScope(pat.name, stmtStart);
      if (val.kind === 'callable') {
        outList.push({
          kind: 'fn',
          name: pat.name,
          declStart: val.declStart,
          declEnd: val.exprEnd,
          bodyStart: val.bodyStart,
          bodyEnd: val.bodyEnd,
          isConcise: val.isConcise,
          paramOpenIdx: val.paramOpenIdx ?? -1,
          scopeStart: varScope.start,
          scopeEnd: varScope.end,
        });
      } else if (val.kind === 'object' && outList === candidates) {
        collectObjectCallableMembers(pat.name, stmtStart, declEnd, val.openBraceIdx, val.closeBraceIdx, varScope);
      } else if (val.kind === 'array' && outList === candidates) {
        collectArrayCallableElements(pat.name, stmtStart, declEnd, val.openBracketIdx, val.closeBracketIdx, varScope);
      }
      return;
    }

    if (pat.kind === 'member') {
      const varScope = resolveVarScope(pat.rootName, stmtStart);
      if (val.kind === 'callable') {
        outList.push({
          kind: 'method',
          containerKind: pat.isArrayRoot ? 'array' : 'object',
          isStatic: false,
          isConstructor: false,
          name: pat.isArrayRoot ? `${pat.rootName}[${pat.propName}]` : `${pat.rootName}.${pat.propPath.join('.')}`,
          containerName: pat.rootName,
          propName: pat.propName,
          propPath: pat.propPath,
          containerStart: val.declStart,
          containerEnd: val.exprEnd,
          declStart: val.declStart,
          declEnd: val.exprEnd,
          bodyStart: val.bodyStart,
          bodyEnd: val.bodyEnd,
          isConcise: val.isConcise,
          paramOpenIdx: val.paramOpenIdx ?? -1,
          scopeStart: varScope.start,
          scopeEnd: varScope.end,
        });
      } else if (val.kind === 'object' && outList === candidates && !pat.isArrayRoot) {
        collectObjectCallableMembers(pat.rootName, stmtStart, declEnd, val.openBraceIdx, val.closeBraceIdx, varScope, pat.propPath);
      } else if (val.kind === 'array' && outList === candidates && !pat.isArrayRoot) {
        collectArrayCallableElements(pat.rootName, stmtStart, declEnd, val.openBracketIdx, val.closeBracketIdx, varScope, pat.propPath);
      }
      return;
    }

    if (pat.kind === 'object') {
      if (val.kind === 'object') {
        const entries = inspectObjectLiteralPropsForPattern(val.openBraceIdx, val.closeBraceIdx);
        const consumedEntryIdx = new Set();
        const effectiveByKey = new Map();
        const shadowedBySpread = new Set();
        let anySpread = false;
        for (let ei = entries.length - 1; ei >= 0; ei--) {
          const ent = entries[ei];
          if (ent.isSpread) { anySpread = true; continue; }
          if (anySpread) {
            if (!effectiveByKey.has(ent.propName)) shadowedBySpread.add(ent.propName);
            continue;
          }
          if (!effectiveByKey.has(ent.propName)) effectiveByKey.set(ent.propName, ei);
        }

        for (const propSpec of pat.props) {
          if (propSpec.keyName === null) {
            matchPatternAgainstValue(propSpec.target, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
            continue;
          }
          if (effectiveByKey.has(propSpec.keyName)) {
            const ei = effectiveByKey.get(propSpec.keyName);
            consumedEntryIdx.add(ei);
            const ent = entries[ei];
            const rhsVal = ent.methodFn
              ? { kind: 'callable', ...ent.methodFn }
              : ent.valStart >= 0
                ? { kind: 'expr', start: ent.valStart, end: ent.valEnd }
                : { kind: 'unknown' };
            matchPatternAgainstValue(propSpec.target, rhsVal, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
          } else if (shadowedBySpread.has(propSpec.keyName) || anySpread) {
            matchPatternAgainstValue(propSpec.target, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
          } else {
            matchPatternAgainstValue(propSpec.target, { kind: 'missing' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
          }
        }

        for (let ei = 0; ei < entries.length; ei++) {
          if (consumedEntryIdx.has(ei)) continue;
          const ent = entries[ei];
          if (ent.isSpread) continue;
          const isOverwritten = effectiveByKey.has(ent.propName) && effectiveByKey.get(ent.propName) !== ei;
          if (!isOverwritten && pat.hasRest && pat.rest && pat.rest.kind === 'ident' && outList === candidates) {
            const restScope = isDecl ? scope : resolveVarScope(pat.rest.name, stmtStart);
            if (ent.methodFn) {
              candidates.push({
                kind: 'method',
                containerKind: 'object',
                isStatic: false,
                isConstructor: false,
                name: `${pat.rest.name}.${ent.propName}`,
                containerName: pat.rest.name,
                propName: ent.propName,
                propPath: [ent.propName],
                containerStart: stmtStart,
                containerEnd: declEnd,
                declStart: ent.rpStart,
                declEnd: ent.methodFn.exprEnd,
                bodyStart: ent.methodFn.bodyStart,
                bodyEnd: ent.methodFn.bodyEnd,
                isConcise: false,
                paramOpenIdx: ent.methodFn.paramOpenIdx,
                scopeStart: restScope.start,
                scopeEnd: restScope.end,
              });
            } else if (ent.valStart >= 0) {
              const pr = parseCallableRhs(ent.valStart, ent.valEnd);
              if (pr) {
                candidates.push({
                  kind: 'method',
                  containerKind: 'object',
                  isStatic: false,
                  isConstructor: false,
                  name: `${pat.rest.name}.${ent.propName}`,
                  containerName: pat.rest.name,
                  propName: ent.propName,
                  propPath: [ent.propName],
                  containerStart: stmtStart,
                  containerEnd: declEnd,
                  declStart: ent.rpStart,
                  declEnd: pr.exprEnd,
                  bodyStart: pr.bodyStart,
                  bodyEnd: pr.bodyEnd,
                  isConcise: pr.isConcise,
                  paramOpenIdx: pr.paramOpenIdx,
                  scopeStart: restScope.start,
                  scopeEnd: restScope.end,
                });
              } else {
                const subObj = parseObjectLiteralRhs(ent.valStart, ent.valEnd);
                if (subObj) {
                  collectObjectCallableMembers(pat.rest.name, stmtStart, declEnd, subObj.openBraceIdx, subObj.closeBraceIdx, restScope, [ent.propName]);
                } else {
                  const subArr = parseArrayLiteralRhs(ent.valStart, ent.valEnd);
                  if (subArr) {
                    collectArrayCallableElements(pat.rest.name, stmtStart, declEnd, subArr.openBracketIdx, subArr.closeBracketIdx, restScope, [ent.propName]);
                  }
                }
              }
            }
          } else if (isOverwritten || !pat.hasRest) {
            if (ent.methodFn) {
              outList.push({
                kind: 'fn',
                name: null,
                declStart: ent.rpStart,
                declEnd: ent.methodFn.exprEnd,
                scopeStart: scope.start,
                scopeEnd: scope.end,
              });
            } else if (ent.valStart >= 0) {
              const prevLen = candidates.length;
              collectDiscardedCallables(ent.valStart, ent.valEnd, scope);
              if (outList !== candidates && candidates.length > prevLen) {
                outList.push(...candidates.splice(prevLen));
              }
            }
          }
        }
      } else {
        for (const propSpec of pat.props) {
          matchPatternAgainstValue(propSpec.target, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
        }
      }
      return;
    }

    if (pat.kind === 'array') {
      if (val.kind === 'array') {
        const rhsElems = extractDelimitedSpansForGuard(s, val.openBracketIdx, val.closeBracketIdx + 1, '[', ']');
        let spreadAt = Infinity;
        for (let rIdx = 0; rIdx < rhsElems.length; rIdx++) {
          const rs = skipWsAndCommentsForGuard(s, rhsElems[rIdx].start, rhsElems[rIdx].end);
          if (rs < rhsElems[rIdx].end && s.slice(rs, rs + 3) === '...') {
            spreadAt = rIdx;
            break;
          }
        }
        const consumedIndices = new Set();
        for (const elemSpec of pat.elems) {
          if (elemSpec.index < spreadAt) {
            if (elemSpec.index < rhsElems.length) {
              consumedIndices.add(elemSpec.index);
              const rs = skipWsAndCommentsForGuard(s, rhsElems[elemSpec.index].start, rhsElems[elemSpec.index].end);
              const rhsVal = rs >= rhsElems[elemSpec.index].end
                ? { kind: 'missing' }
                : { kind: 'expr', start: rs, end: rhsElems[elemSpec.index].end };
              matchPatternAgainstValue(elemSpec.target, rhsVal, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
            } else {
              matchPatternAgainstValue(elemSpec.target, { kind: 'missing' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
            }
          } else {
            matchPatternAgainstValue(elemSpec.target, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
          }
        }
        if (pat.hasRest && pat.rest && pat.rest.kind === 'array') {
          for (const subEl of pat.rest.elems) {
            const absIdx = pat.restStartIdx + subEl.index;
            if (absIdx < spreadAt) {
              if (absIdx < rhsElems.length) {
                consumedIndices.add(absIdx);
                const rs = skipWsAndCommentsForGuard(s, rhsElems[absIdx].start, rhsElems[absIdx].end);
                const rhsVal = rs >= rhsElems[absIdx].end ? { kind: 'missing' } : { kind: 'expr', start: rs, end: rhsElems[absIdx].end };
                matchPatternAgainstValue(subEl.target, rhsVal, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
              } else {
                matchPatternAgainstValue(subEl.target, { kind: 'missing' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
              }
            } else {
              matchPatternAgainstValue(subEl.target, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
            }
          }
        }
        for (let rIdx = 0; rIdx < rhsElems.length && rIdx < spreadAt; rIdx++) {
          if (consumedIndices.has(rIdx)) continue;
          const rs = skipWsAndCommentsForGuard(s, rhsElems[rIdx].start, rhsElems[rIdx].end);
          if (rs >= rhsElems[rIdx].end) continue;
          if (!pat.hasRest) {
            const prevLen = candidates.length;
            collectDiscardedCallables(rs, rhsElems[rIdx].end, scope);
            if (outList !== candidates && candidates.length > prevLen) {
              outList.push(...candidates.splice(prevLen));
            }
          }
        }
      } else {
        for (const elemSpec of pat.elems) {
          matchPatternAgainstValue(elemSpec.target, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
        }
        if (pat.rest) {
          matchPatternAgainstValue(pat.rest, { kind: 'unknown' }, scope, stmtStart, declEnd, isDecl, parentMayBePartial, outList);
        }
      }
    }
  };

  const scanDestructuringRhsAndMatch = (pat, rhsStart, scope, stmtStart, isDecl, rhsLimit = s.length) => {
    const objRhs = parseObjectLiteralRhs(rhsStart, rhsLimit);
    if (objRhs) {
      let declEnd = objRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
      if (s[afterSemi] === ';') declEnd = afterSemi + 1;
      matchPatternAgainstValue(pat, { kind: 'object', ...objRhs }, scope, stmtStart, declEnd, isDecl);
      return declEnd;
    }
    const arrRhs = parseArrayLiteralRhs(rhsStart, rhsLimit);
    if (arrRhs) {
      let declEnd = arrRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
      if (s[afterSemi] === ';') declEnd = afterSemi + 1;
      matchPatternAgainstValue(pat, { kind: 'array', ...arrRhs }, scope, stmtStart, declEnd, isDecl);
      return declEnd;
    }
    const exprEnd = scanConciseExprEndForGuard(s, rhsStart, rhsLimit);
    matchPatternAgainstValue(pat, { kind: 'expr', start: rhsStart, end: exprEnd }, scope, stmtStart, exprEnd, isDecl);
    return exprEnd;
  };

  const processedParamOpens = new Set();
  const pendingParamDefaults = [];
  const isIgnoredRefSimple = (sliceStr, matchPos, nameLen, absOffset) => {
    if (ignoredIdOffsets.has(absOffset)) return true;
    let prevIdx = matchPos - 1;
    while (prevIdx >= 0 && /\s/.test(sliceStr[prevIdx])) prevIdx--;
    const prevCh = prevIdx >= 0 ? sliceStr[prevIdx] : '';
    if (prevCh === '.') return true;
    let nextIdx = matchPos + nameLen;
    while (nextIdx < sliceStr.length && /\s/.test(sliceStr[nextIdx])) nextIdx++;
    const nextCh = nextIdx < sliceStr.length ? sliceStr[nextIdx] : '';
    if (nextCh === ':' && (prevCh === '{' || prevCh === ',')) return true;
    if (nextCh === '=' && sliceStr[nextIdx + 1] !== '=' && sliceStr[nextIdx + 1] !== '>' && !/[=!<>+\-*/%&|^?]/.test(prevCh)) return true;
    return false;
  };

  const isGroupingOpenParen = (sliceStr, openParenIdx) => {
    let bIdx = openParenIdx - 1;
    while (bIdx >= 0 && /\s/.test(sliceStr[bIdx])) bIdx--;
    if (bIdx < 0) return true;
    const bCh = sliceStr[bIdx];
    if (';{} (=?:,!|&+-*/%~^<>'.includes(bCh)) return true;
    if (/[A-Za-z0-9_$]/.test(bCh)) {
      let wStart = bIdx;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[wStart - 1])) wStart--;
      const word = sliceStr.slice(wStart, bIdx + 1);
      const beforeW = wStart > 0 ? sliceStr[wStart - 1] : '';
      if (
        beforeW !== '.' &&
        /^(?:void|typeof|return|throw|await|yield|case|delete|new|else|do)$/.test(word)
      ) {
        return true;
      }
    }
    return false;
  };

  const unwrapNewExprGroupingParens = (sliceStr, rawNewStart, rawAfterInstWs) => {
    let outerStart = rawNewStart;
    let outerEnd = rawAfterInstWs;
    while (outerEnd < sliceStr.length && sliceStr[outerEnd] === ')') {
      let pIdx = outerStart - 1;
      while (pIdx >= 0 && /\s/.test(sliceStr[pIdx])) pIdx--;
      if (pIdx < 0 || sliceStr[pIdx] !== '(' || !isGroupingOpenParen(sliceStr, pIdx)) break;
      outerStart = pIdx;
      outerEnd++;
      while (outerEnd < sliceStr.length && /\s/.test(sliceStr[outerEnd])) outerEnd++;
    }
    return { outerStart, outerEnd };
  };

  const isBlockOpenBrace = (sliceStr, openBraceIdx) => {
    let bIdx = openBraceIdx - 1;
    while (bIdx >= 0 && /\s/.test(sliceStr[bIdx])) bIdx--;
    if (bIdx < 0) return true;
    const bCh = sliceStr[bIdx];
    if (bCh === ';' || bCh === '{' || bCh === '}') return true;
    if (bCh === '>' && bIdx > 0 && sliceStr[bIdx - 1] === '=') return true;
    if (/[A-Za-z0-9_$]/.test(bCh)) {
      let wStart = bIdx;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[wStart - 1])) wStart--;
      const word = sliceStr.slice(wStart, bIdx + 1);
      const beforeW = wStart > 0 ? sliceStr[wStart - 1] : '';
      if (beforeW !== '.' && (word === 'else' || word === 'try' || word === 'finally' || word === 'do')) return true;
      return false;
    }
    if (bCh === ')') {
      let d = 1;
      let k = bIdx - 1;
      while (k >= 0 && d > 0) {
        if (sliceStr[k] === ')') d++;
        else if (sliceStr[k] === '(') d--;
        k--;
      }
      return d === 0;
    }
    return false;
  };

  const findEnclosingOpenDelimiter = (sliceStr, pos) => {
    let p = 0;
    let b = 0;
    let c = 0;
    for (let k = pos - 1; k >= 0; k--) {
      const ch = sliceStr[k];
      if (ch === ')') p++;
      else if (ch === '(') {
        if (p > 0) p--;
        else if (b === 0 && c === 0) return { ch: '(', idx: k };
        else return null;
      } else if (ch === ']') b++;
      else if (ch === '[') {
        if (b > 0) b--;
        else if (p === 0 && c === 0) return { ch: '[', idx: k };
        else return null;
      } else if (ch === '}') c++;
      else if (ch === '{') {
        if (c > 0) c--;
        else if (p === 0 && b === 0) return { ch: '{', idx: k };
        else return null;
      } else if (ch === ';' && p === 0 && b === 0 && c === 0) {
        return null;
      }
    }
    return null;
  };

  const isDiscardedNonEscapingRef = (sliceStr, refStart, refEnd) => {
    let nIdx = refEnd;
    while (nIdx < sliceStr.length && /\s/.test(sliceStr[nIdx])) nIdx++;
    const nCh = nIdx < sliceStr.length ? sliceStr[nIdx] : '';
    if (nCh === '(' || nCh === '.' || nCh === '[' || nCh === '`' || sliceStr.slice(nIdx, nIdx + 2) === '?.') {
      return false;
    }

    let coreStart = refStart;
    let coreEnd = refEnd;
    while (true) {
      let pIdx = coreStart - 1;
      while (pIdx >= 0 && /\s/.test(sliceStr[pIdx])) pIdx--;
      const pCh = pIdx >= 0 ? sliceStr[pIdx] : '';
      let qIdx = coreEnd;
      while (qIdx < sliceStr.length && /\s/.test(sliceStr[qIdx])) qIdx++;
      const qCh = qIdx < sliceStr.length ? sliceStr[qIdx] : '';

      if (pCh === '(' && qCh === ')' && isGroupingOpenParen(sliceStr, pIdx)) {
        coreStart = pIdx;
        coreEnd = qIdx + 1;
        let afterP = coreEnd;
        while (afterP < sliceStr.length && /\s/.test(sliceStr[afterP])) afterP++;
        const afterCh = afterP < sliceStr.length ? sliceStr[afterP] : '';
        if (afterCh === '(' || afterCh === '.' || afterCh === '[' || afterCh === '`' || sliceStr.slice(afterP, afterP + 2) === '?.') {
          return false;
        }
        continue;
      }

      if (qCh === ',' && (pCh === '(' || pCh === ',')) {
        const enc = pCh === '(' ? { ch: '(', idx: pIdx } : findEnclosingOpenDelimiter(sliceStr, coreStart);
        if (enc && enc.ch === '(' && isGroupingOpenParen(sliceStr, enc.idx)) {
          return true;
        }
      }

      if (pCh === ',' && qCh === ')') {
        const enc = findEnclosingOpenDelimiter(sliceStr, coreStart);
        if (enc && enc.ch === '(' && isGroupingOpenParen(sliceStr, enc.idx)) {
          coreStart = enc.idx;
          coreEnd = qIdx + 1;
          let afterP = coreEnd;
          while (afterP < sliceStr.length && /\s/.test(sliceStr[afterP])) afterP++;
          const afterCh = afterP < sliceStr.length ? sliceStr[afterP] : '';
          if (afterCh === '(' || afterCh === '.' || afterCh === '[' || afterCh === '`' || sliceStr.slice(afterP, afterP + 2) === '?.') {
            return false;
          }
          continue;
        }
      }

      break;
    }

    let pIdx = coreStart - 1;
    while (pIdx >= 0 && /\s/.test(sliceStr[pIdx])) pIdx--;
    const pCh = pIdx >= 0 ? sliceStr[pIdx] : '';
    let qIdx = coreEnd;
    while (qIdx < sliceStr.length && /\s/.test(sliceStr[qIdx])) qIdx++;
    const qCh = qIdx < sliceStr.length ? sliceStr[qIdx] : '';

    if (pIdx >= 0 && /[A-Za-z0-9_$]/.test(pCh)) {
      let wStart = pIdx;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[wStart - 1])) wStart--;
      const word = sliceStr.slice(wStart, pIdx + 1);
      const beforeW = wStart > 0 ? sliceStr[wStart - 1] : '';
      if (beforeW !== '.' && (word === 'void' || word === 'typeof')) {
        return true;
      }
    }

    let isLeftBoundary = false;
    if (pIdx < 0 || pCh === ';' || pCh === '}') {
      isLeftBoundary = true;
    } else if (pCh === '{') {
      isLeftBoundary = qCh === ';' || isBlockOpenBrace(sliceStr, pIdx);
    } else if (pCh === ')' && !sliceStr.slice(pIdx + 1, coreStart).includes('\n')) {
      let d = 1;
      let k = pIdx - 1;
      while (k >= 0 && d > 0) {
        if (sliceStr[k] === ')') d++;
        else if (sliceStr[k] === '(') d--;
        k--;
      }
      if (d === 0) {
        let kwEnd = k;
        while (kwEnd >= 0 && /\s/.test(sliceStr[kwEnd])) kwEnd--;
        if (kwEnd >= 0 && /[A-Za-z0-9_$]/.test(sliceStr[kwEnd])) {
          let kwStart = kwEnd;
          while (kwStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[kwStart - 1])) kwStart--;
          const kw = sliceStr.slice(kwStart, kwEnd + 1);
          if (kw === 'if' || kw === 'for' || kw === 'while' || kw === 'with') isLeftBoundary = true;
        }
      }
    } else if (pIdx >= 0 && /[A-Za-z0-9_$]/.test(pCh) && !sliceStr.slice(pIdx + 1, coreStart).includes('\n')) {
      let wStart = pIdx;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[wStart - 1])) wStart--;
      const word = sliceStr.slice(wStart, pIdx + 1);
      const beforeW = wStart > 0 ? sliceStr[wStart - 1] : '';
      if (beforeW !== '.' && (word === 'else' || word === 'do')) {
        isLeftBoundary = true;
      }
    } else if (sliceStr.slice(pIdx + 1, coreStart).includes('\n')) {
      const isContOp = '=([,:?&|+-*/%!~<>^.'.includes(pCh);
      let isPrefixKw = false;
      if (!isContOp && /[A-Za-z0-9_$]/.test(pCh)) {
        let wStart = pIdx;
        while (wStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[wStart - 1])) wStart--;
        const word = sliceStr.slice(wStart, pIdx + 1);
        const beforeW = wStart > 0 ? sliceStr[wStart - 1] : '';
        if (
          beforeW !== '.' &&
          /^(?:return|throw|yield|await|export|default|case|delete|new|typeof|void)$/.test(word)
        ) {
          isPrefixKw = true;
        }
      }
      if (!isContOp && !isPrefixKw) isLeftBoundary = true;
    }

    if (!isLeftBoundary) return false;

    if (qCh === ';' || qCh === '' || qCh === ',') return true;
    if (qCh === '}' && (pCh !== '{' || qCh === ';' || isBlockOpenBrace(sliceStr, pIdx))) return true;
    if (sliceStr.slice(coreEnd, qIdx).includes('\n') && !/^[([.`?:&|+\-*/%<>^=!\])]/.test(qCh)) {
      return true;
    }
    return false;
  };

  const queueParamDestructuringDefaults = (openParenIdx, bal, fnEnd, fnName, fnContainerScope, fnDeclStart, fnDeclEnd) => {
    if (processedParamOpens.has(openParenIdx)) return;
    processedParamOpens.add(openParenIdx);
    const paramSpans = extractDelimitedSpansForGuard(s, openParenIdx, bal.endIdx + 1, '(', ')');
    if (paramSpans.length === 0) return;
    const paramScope = { start: openParenIdx, end: fnEnd };
    const parsedParams = [];
    for (let pIdx = 0; pIdx < paramSpans.length; pIdx++) {
      let ps = skipWsAndCommentsForGuard(s, paramSpans[pIdx].start, paramSpans[pIdx].end);
      if (ps >= paramSpans[pIdx].end) continue;
      if (s.slice(ps, ps + 3) === '...') {
        ps = skipWsAndCommentsForGuard(s, ps + 3, paramSpans[pIdx].end);
      }
      const parsed = parseDestructuringPattern(ps, paramSpans[pIdx].end, true, paramScope, true);
      if (parsed) parsedParams.push({ pIdx, pat: parsed.pat });
    }
    if (parsedParams.length === 0) return;
    pendingParamDefaults.push({ openParenIdx, bal, fnEnd, fnName, fnContainerScope, fnDeclStart, fnDeclEnd, paramScope, parsedParams });
  };

  const isRebindingBraceScopeForGuard = (openBraceIdx) => {
    let k = openBraceIdx - 1;
    while (k >= 0) {
      if (/\s/.test(masked[k])) { k--; continue; }
      if (k >= 1 && masked[k] === '/' && masked[k - 1] === '*') {
        const openC = masked.lastIndexOf('/*', k - 2);
        if (openC >= 0) { k = openC - 1; continue; }
      }
      break;
    }
    if (k < 0) return false;
    if (masked[k] === '>' && k > 0 && masked[k - 1] === '=') return false;
    if (masked[k] !== ')') return false;
    let d = 1;
    let p = k - 1;
    while (p >= 0 && d > 0) {
      if (masked[p] === ')') d++;
      else if (masked[p] === '(') d--;
      p--;
    }
    if (d !== 0) return false;
    let wEnd = p;
    while (wEnd >= 0 && /\s/.test(masked[wEnd])) wEnd--;
    if (wEnd >= 0 && /[A-Za-z0-9_$]/.test(masked[wEnd])) {
      let wStart = wEnd;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(masked[wStart - 1])) wStart--;
      const word = masked.slice(wStart, wEnd + 1);
      const beforeW = wStart > 0 ? masked[wStart - 1] : '';
      if (beforeW !== '.' && /^(?:if|for|while|switch|with|catch)$/.test(word)) return false;
    }
    return true;
  };

  const isThisInStaticClassContext = (containerStart, absOffset) => {
    let innerCls = null;
    for (const cr of classBodyRanges) {
      if (absOffset >= cr.openBraceIdx && absOffset <= cr.closeBraceIdx) {
        if (!innerCls || cr.openBraceIdx > innerCls.openBraceIdx) innerCls = cr;
      }
    }
    if (!innerCls || innerCls.declStart !== containerStart) return null;

    let foundStatic = null;
    let spanStart = -1;
    let spanEnd = -1;
    for (const sb of classStaticBlocks) {
      if (sb.containerStart === containerStart && absOffset >= sb.start && absOffset < sb.end) {
        foundStatic = true;
        spanStart = sb.bodyStart;
        spanEnd = sb.end;
        break;
      }
    }
    if (foundStatic === null) {
      for (const m of candidates) {
        if (m.containerKind === 'class' && m.containerStart === containerStart && absOffset >= m.declStart && absOffset < m.declEnd) {
          foundStatic = Boolean(m.isStatic);
          spanStart = m.bodyStart ?? m.declStart;
          spanEnd = m.declEnd;
          break;
        }
      }
    }
    if (foundStatic === null) return null;
    for (const sc of scopes) {
      if (sc.start >= spanStart && sc.end <= spanEnd && absOffset > sc.start && absOffset < sc.end) {
        if (isRebindingBraceScopeForGuard(sc.start)) return null;
      }
    }
    return foundStatic;
  };

  const readClassMemberAccessProp = (sliceStr, baseOffset, startWsIdx, maxLimit) => {
    const ch = sliceStr[startWsIdx] || '';
    const isOpt = sliceStr.slice(startWsIdx, startWsIdx + 2) === '?.';
    if (!isOpt && ch !== '.' && ch !== '[') return null;
    if (ch === '.' && sliceStr[startWsIdx + 1] === '.') return null;
    const dotStep = isOpt ? 2 : ch === '.' ? 1 : 0;
    let mk = startWsIdx + dotStep;
    while (mk < sliceStr.length && /\s/.test(sliceStr[mk])) mk++;
    if (sliceStr[mk] === '[' && dotStep !== 1) {
      const kt = parsePropKeyToken(baseOffset + mk, maxLimit);
      if (kt) return { known: true, propName: kt.propName, endIdx: kt.endIdx - baseOffset };
      const br = readBalancedBracketsForGuard(s, baseOffset + mk);
      return { known: false, endIdx: br ? br.endIdx + 1 - baseOffset : mk + 1 };
    }
    if (dotStep > 0) {
      const memM = sliceStr.slice(mk).match(/^([A-Za-z_$][\w$]*)/);
      if (memM) return { known: true, propName: memM[1], endIdx: mk + memM[1].length };
      return { known: false, endIdx: mk };
    }
    return null;
  };

  const collectParamDestructuringDefaults = (
    { openParenIdx, bal, fnEnd, fnName, fnContainerScope, fnDeclStart, fnDeclEnd, paramScope, parsedParams },
    methodCandidate = null,
  ) => {

    const callSiteArgLists = [];
    let callSitesUnknown = true;

    const resolveMemberCallSites = (
      targetName,
      targetPropPath,
      searchScope,
      containerStart = -1,
      containerEnd = -1,
      allowThisInsideContainer = false,
      classStaticCtx = null,
    ) => {
      const scopeSlice = masked.slice(searchScope.start, searchScope.end);
      const idRe = new RegExp(String.raw`\b${escapeRegex(targetName)}\b`, 'g');
      for (const m of scopeSlice.matchAll(idRe)) {
        const absPos = searchScope.start + m.index;
        if (ignoredIdOffsets.has(absPos)) continue;
        let prevIdx = m.index - 1;
        while (prevIdx >= 0 && /\s/.test(scopeSlice[prevIdx])) prevIdx--;
        const prevCh = prevIdx >= 0 ? scopeSlice[prevIdx] : '';
        if (prevCh === '.') continue;
        let nextIdx = m.index + targetName.length;
        while (nextIdx < scopeSlice.length && /\s/.test(scopeSlice[nextIdx])) nextIdx++;
        if (scopeSlice[nextIdx] === ':' && (prevCh === '{' || prevCh === ',')) continue;
        if (
          scopeSlice[nextIdx] === '=' &&
          scopeSlice[nextIdx + 1] !== '=' &&
          scopeSlice[nextIdx + 1] !== '>' &&
          !/[=!<>+\-*/%&|^?]/.test(prevCh)
        ) {
          if (!(absPos >= containerStart && absPos < containerEnd)) {
            callSitesUnknown = true;
            return;
          }
          continue;
        }

        const accessed = [];
        let dynamicBracket = false;
        let cur = m.index + targetName.length;
        while (true) {
          while (cur < scopeSlice.length && /\s/.test(scopeSlice[cur])) cur++;
          if (scopeSlice.slice(cur).startsWith('?.')) {
            cur += 2;
            while (cur < scopeSlice.length && /\s/.test(scopeSlice[cur])) cur++;
            if (scopeSlice[cur] === '[') {
              const br = readBalancedBracketsForGuard(s, searchScope.start + cur);
              if (br) {
                const inner = br.content.trim();
                const q = inner[0];
                if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q && !(q === '`' && inner.includes('${'))) {
                  accessed.push(inner.slice(1, -1));
                  cur = br.endIdx + 1 - searchScope.start;
                  continue;
                }
                if (/^\d+$/.test(inner)) {
                  accessed.push(inner);
                  cur = br.endIdx + 1 - searchScope.start;
                  continue;
                }
              }
              dynamicBracket = true;
              break;
            }
            const memM = scopeSlice.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
            if (memM) { accessed.push(memM[1]); cur += memM[1].length; continue; }
            break;
          }
          if (scopeSlice[cur] === '.' && scopeSlice[cur + 1] !== '.') {
            cur += 1;
            while (cur < scopeSlice.length && /\s/.test(scopeSlice[cur])) cur++;
            const memM = scopeSlice.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
            if (memM) { accessed.push(memM[1]); cur += memM[1].length; continue; }
            break;
          }
          if (scopeSlice[cur] === '[') {
            const br = readBalancedBracketsForGuard(s, searchScope.start + cur);
            if (br) {
              const inner = br.content.trim();
              const q = inner[0];
              if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q && !(q === '`' && inner.includes('${'))) {
                accessed.push(inner.slice(1, -1));
                cur = br.endIdx + 1 - searchScope.start;
                continue;
              }
              if (/^\d+$/.test(inner)) {
                accessed.push(inner);
                cur = br.endIdx + 1 - searchScope.start;
                continue;
              }
            }
            dynamicBracket = true;
            break;
          }
          break;
        }
        if (!dynamicBracket && isDiscardedNonEscapingRef(scopeSlice, m.index, cur)) {
          continue;
        }
        if (dynamicBracket || accessed.length === 0) {
          callSitesUnknown = true;
          return;
        }
        let matchLen = 0;
        while (matchLen < accessed.length && matchLen < targetPropPath.length && accessed[matchLen] === targetPropPath[matchLen]) {
          matchLen++;
        }
        if (matchLen === targetPropPath.length && accessed.length === targetPropPath.length) {
          let callIdx = cur;
          while (callIdx < scopeSlice.length && /\s/.test(scopeSlice[callIdx])) callIdx++;
          if (scopeSlice.slice(callIdx, callIdx + 2) === '?.') callIdx += 2;
          while (callIdx < scopeSlice.length && /\s/.test(scopeSlice[callIdx])) callIdx++;
          if (scopeSlice[callIdx] === '(') {
            const callOpenAbs = searchScope.start + callIdx;
            const cBal = readBalancedParens(s, callOpenAbs);
            if (!cBal) { callSitesUnknown = true; return; }
            const args = extractDelimitedSpansForGuard(s, callOpenAbs, cBal.endIdx + 1, '(', ')');
            if (args.some((a) => s.slice(skipWsAndCommentsForGuard(s, a.start, a.end), a.end).startsWith('...'))) {
              callSitesUnknown = true;
              return;
            }
            callSiteArgLists.push(args);
          } else {
            callSitesUnknown = true;
            return;
          }
        } else if (matchLen === targetPropPath.length || (matchLen === accessed.length && accessed.length < targetPropPath.length)) {
          callSitesUnknown = true;
          return;
        }
      }
      if (allowThisInsideContainer && containerStart >= 0 && containerEnd > containerStart) {
        const contSlice = masked.slice(containerStart, containerEnd);
        const targetProp = targetPropPath[targetPropPath.length - 1];
        for (const tm of contSlice.matchAll(/\bthis\b/g)) {
          if (classStaticCtx) {
            const absThis = containerStart + tm.index;
            if (isThisInStaticClassContext(classStaticCtx.containerStart, absThis) !== classStaticCtx.isStatic) {
              continue;
            }
          }
          let cur = tm.index + 4;
          const accessed = [];
          let dynamicBracket = false;
          while (true) {
            while (cur < contSlice.length && /\s/.test(contSlice[cur])) cur++;
            if (contSlice.slice(cur).startsWith('?.')) {
              cur += 2;
              while (cur < contSlice.length && /\s/.test(contSlice[cur])) cur++;
              if (contSlice[cur] === '[') {
                const br = readBalancedBracketsForGuard(s, containerStart + cur);
                if (br) {
                  const inner = br.content.trim();
                  const q = inner[0];
                  if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q && !(q === '`' && inner.includes('${'))) {
                    accessed.push(inner.slice(1, -1));
                    cur = br.endIdx + 1 - containerStart;
                    continue;
                  }
                }
                dynamicBracket = true;
                break;
              }
              const memM = contSlice.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
              if (memM) { accessed.push(memM[1]); cur += memM[1].length; continue; }
              break;
            }
            if (contSlice[cur] === '.' && contSlice[cur + 1] !== '.') {
              cur += 1;
              while (cur < contSlice.length && /\s/.test(contSlice[cur])) cur++;
              const memM = contSlice.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
              if (memM) { accessed.push(memM[1]); cur += memM[1].length; continue; }
              break;
            }
            if (contSlice[cur] === '[') {
              const br = readBalancedBracketsForGuard(s, containerStart + cur);
              if (br) {
                const inner = br.content.trim();
                const q = inner[0];
                if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q && !(q === '`' && inner.includes('${'))) {
                  accessed.push(inner.slice(1, -1));
                  cur = br.endIdx + 1 - containerStart;
                  continue;
                }
              }
              dynamicBracket = true;
              break;
            }
            break;
          }
          if (!dynamicBracket && isDiscardedNonEscapingRef(contSlice, tm.index, cur)) continue;
          if (dynamicBracket || accessed.length === 0) {
            callSitesUnknown = true;
            return;
          }
          if (accessed[0] === targetProp) {
            if (accessed.length > 1) {
              callSitesUnknown = true;
              return;
            }
            let callIdx = cur;
            while (callIdx < contSlice.length && /\s/.test(contSlice[callIdx])) callIdx++;
            if (contSlice.slice(callIdx, callIdx + 2) === '?.') callIdx += 2;
            while (callIdx < contSlice.length && /\s/.test(contSlice[callIdx])) callIdx++;
            if (contSlice[callIdx] === '(') {
              const callOpenAbs = containerStart + callIdx;
              const cBal = readBalancedParens(s, callOpenAbs);
              if (!cBal) { callSitesUnknown = true; return; }
              const args = extractDelimitedSpansForGuard(s, callOpenAbs, cBal.endIdx + 1, '(', ')');
              if (args.some((a) => s.slice(skipWsAndCommentsForGuard(s, a.start, a.end), a.end).startsWith('...'))) {
                callSitesUnknown = true;
                return;
              }
              callSiteArgLists.push(args);
            } else {
              callSitesUnknown = true;
              return;
            }
          }
        }
      }
    };

    const afterFn = skipWsAndCommentsForGuard(s, fnEnd, s.length);
    if (s[afterFn] === '(') {
      const iifeBal = readBalancedParens(s, afterFn);
      if (iifeBal) {
        callSitesUnknown = false;
        callSiteArgLists.push(extractDelimitedSpansForGuard(s, afterFn, iifeBal.endIdx + 1, '(', ')'));
      }
    } else if (!fnName && !methodCandidate) {
      let pBack = fnDeclStart - 1;
      while (pBack >= 0 && /\s/.test(masked[pBack])) pBack--;
      if (pBack >= 0 && masked[pBack] === '(' && masked[afterFn] === ')') {
        const afterWrap = skipWsAndCommentsForGuard(s, afterFn + 1, s.length);
        if (s[afterWrap] === '(') {
          const iifeBal = readBalancedParens(s, afterWrap);
          if (iifeBal) {
            callSitesUnknown = false;
            callSiteArgLists.push(extractDelimitedSpansForGuard(s, afterWrap, iifeBal.endIdx + 1, '(', ')'));
          }
        }
      }
    } else if (methodCandidate && !exportedNames.has(methodCandidate.containerName)) {
      const mc = methodCandidate;
      const mcScope = { start: mc.scopeStart, end: mc.scopeEnd };
      if (mc.containerKind === 'object' || mc.containerKind === 'array') {
        const targetPath = mc.propPath !== undefined && mc.propPath !== null ? mc.propPath : [mc.propName];
        if (targetPath.length > 0) {
          callSitesUnknown = false;
          resolveMemberCallSites(
            mc.containerName,
            targetPath,
            mcScope,
            mc.containerStart,
            mc.containerEnd,
            mc.containerKind === 'object',
          );
        }
      } else if (mc.containerKind === 'class') {
        callSitesUnknown = false;
        const scopeSlice = masked.slice(mcScope.start, mcScope.end);
        const idRe = new RegExp(String.raw`\b${escapeRegex(mc.containerName)}\b`, 'g');
        for (const m of scopeSlice.matchAll(idRe)) {
          const pos = m.index;
          const absPos = mcScope.start + pos;
          if (ignoredIdOffsets.has(absPos)) continue;
          let prevIdx = pos - 1;
          while (prevIdx >= 0 && /\s/.test(scopeSlice[prevIdx])) prevIdx--;
          const prevCh = prevIdx >= 0 ? scopeSlice[prevIdx] : '';
          if (prevCh === '.') continue;
          let propKeyNextIdx = pos + mc.containerName.length;
          while (propKeyNextIdx < scopeSlice.length && /\s/.test(scopeSlice[propKeyNextIdx])) propKeyNextIdx++;
          if (scopeSlice[propKeyNextIdx] === ':' && (prevCh === '{' || prevCh === ',')) continue;
          const beforeStr = scopeSlice.slice(Math.max(0, pos - 32), pos).trimEnd();
          if (/\bnew$/.test(beforeStr) && (beforeStr.length === 3 || !/[A-Za-z0-9_$.]/.test(beforeStr[beforeStr.length - 4]))) {
            let afterName = pos + mc.containerName.length;
            while (afterName < scopeSlice.length && /\s/.test(scopeSlice[afterName])) afterName++;
            let afterInst = afterName;
            let ctorArgs = [];
            if (scopeSlice[afterName] === '(') {
              const balInst = readBalancedParens(s, mcScope.start + afterName);
              if (balInst) {
                ctorArgs = extractDelimitedSpansForGuard(s, mcScope.start + afterName, balInst.endIdx + 1, '(', ')');
                afterInst = balInst.endIdx + 1 - mcScope.start;
              }
            }
            if (mc.isConstructor) {
              if (ctorArgs.some((a) => s.slice(skipWsAndCommentsForGuard(s, a.start, a.end), a.end).startsWith('...'))) {
                callSitesUnknown = true;
                break;
              }
              callSiteArgLists.push(ctorArgs);
            }
            let afterInstWs = afterInst;
            while (afterInstWs < scopeSlice.length && /\s/.test(scopeSlice[afterInstWs])) afterInstWs++;
            const rawNewMatch = scopeSlice.slice(0, pos).match(/\bnew\s*$/);
            const rawNewStart = rawNewMatch ? rawNewMatch.index : pos;
            const { outerStart: newStartPos, outerEnd: unwrappedAfterInstWs } = unwrapNewExprGroupingParens(
              scopeSlice,
              rawNewStart,
              afterInstWs,
            );
            afterInstWs = unwrappedAfterInstWs;
            const nextCh = scopeSlice[afterInstWs] || '';
            const instAcc = readClassMemberAccessProp(scopeSlice, mcScope.start, afterInstWs, mcScope.end);
            if (instAcc) {
              if (!instAcc.known) {
                if (!mc.isStatic && !mc.isConstructor) {
                  callSitesUnknown = true;
                  break;
                }
                continue;
              }
              if (isDiscardedNonEscapingRef(scopeSlice, newStartPos, instAcc.endIdx)) continue;
              if (instAcc.propName === mc.propName && !mc.isStatic) {
                let callIdx = instAcc.endIdx;
                while (callIdx < scopeSlice.length && /\s/.test(scopeSlice[callIdx])) callIdx++;
                if (scopeSlice.slice(callIdx, callIdx + 2) === '?.') callIdx += 2;
                while (callIdx < scopeSlice.length && /\s/.test(scopeSlice[callIdx])) callIdx++;
                if (scopeSlice[callIdx] === '(') {
                  const callOpenAbs = mcScope.start + callIdx;
                  const cBal = readBalancedParens(s, callOpenAbs);
                  if (!cBal) { callSitesUnknown = true; break; }
                  const args = extractDelimitedSpansForGuard(s, callOpenAbs, cBal.endIdx + 1, '(', ')');
                  if (args.some((a) => s.slice(skipWsAndCommentsForGuard(s, a.start, a.end), a.end).startsWith('...'))) {
                    callSitesUnknown = true;
                    break;
                  }
                  callSiteArgLists.push(args);
                } else {
                  callSitesUnknown = true;
                  break;
                }
              }
              continue;
            }
            const matchingInst = instanceBindings.find(
              (ib) => ib.className === mc.containerName && absPos >= ib.declStart && absPos <= ib.declEnd,
            );
            if (matchingInst) {
              if (!mc.isStatic && !mc.isConstructor) {
                if (exportedNames.has(matchingInst.varName)) {
                  callSitesUnknown = true;
                  break;
                }
                resolveMemberCallSites(matchingInst.varName, [mc.propName], matchingInst.scope, matchingInst.declStart, matchingInst.declEnd, false);
                if (callSitesUnknown) break;
              }
              continue;
            }
            const beforeNewSlice = scopeSlice.slice(0, newStartPos).trimEnd();
            const prevNewCh = beforeNewSlice ? beforeNewSlice[beforeNewSlice.length - 1] : '';
            const isDiscardedStmt =
              (!beforeNewSlice || prevNewCh === ';' || prevNewCh === '{' || prevNewCh === '}') &&
              (nextCh === '' || nextCh === ';' || nextCh === '}');
            if (!isDiscardedStmt && !mc.isStatic && !mc.isConstructor) {
              callSitesUnknown = true;
              break;
            }
            continue;
          }
          let nextIdx = pos + mc.containerName.length;
          while (nextIdx < scopeSlice.length && /\s/.test(scopeSlice[nextIdx])) nextIdx++;
          const clsAcc = readClassMemberAccessProp(scopeSlice, mcScope.start, nextIdx, mcScope.end);
          if (clsAcc) {
            if (!clsAcc.known) {
              callSitesUnknown = true;
              break;
            }
            if (isDiscardedNonEscapingRef(scopeSlice, pos, clsAcc.endIdx)) continue;
            if (mc.isStatic && clsAcc.propName === mc.propName) {
              let callIdx = clsAcc.endIdx;
              while (callIdx < scopeSlice.length && /\s/.test(scopeSlice[callIdx])) callIdx++;
              if (scopeSlice.slice(callIdx, callIdx + 2) === '?.') callIdx += 2;
              while (callIdx < scopeSlice.length && /\s/.test(scopeSlice[callIdx])) callIdx++;
              if (scopeSlice[callIdx] === '(') {
                const callOpenAbs = mcScope.start + callIdx;
                const cBal = readBalancedParens(s, callOpenAbs);
                if (!cBal) { callSitesUnknown = true; break; }
                const args = extractDelimitedSpansForGuard(s, callOpenAbs, cBal.endIdx + 1, '(', ')');
                if (args.some((a) => s.slice(skipWsAndCommentsForGuard(s, a.start, a.end), a.end).startsWith('...'))) {
                  callSitesUnknown = true;
                  break;
                }
                callSiteArgLists.push(args);
              } else {
                callSitesUnknown = true;
                break;
              }
            } else if (!mc.isStatic && clsAcc.propName === 'prototype') {
              callSitesUnknown = true;
              break;
            }
            continue;
          }
          if (isDiscardedNonEscapingRef(scopeSlice, pos, pos + mc.containerName.length)) continue;
          callSitesUnknown = true;
          break;
        }
        if (!callSitesUnknown && !mc.isConstructor) {
          resolveMemberCallSites('__never__', [mc.propName], mcScope, mc.containerStart, mc.containerEnd, true, {
            containerStart: mc.containerStart,
            isStatic: mc.isStatic,
          });
        }
      }
    } else if (fnName && !exportedNames.has(fnName) && fnContainerScope) {
      callSitesUnknown = false;
      const scopeSlice = masked.slice(fnContainerScope.start, fnContainerScope.end);
      const idRe = new RegExp(String.raw`\b${escapeRegex(fnName)}\b`, 'g');
      for (const m of scopeSlice.matchAll(idRe)) {
        const absPos = fnContainerScope.start + m.index;
        if (absPos >= fnDeclStart && absPos < fnDeclEnd) continue;
        if (isIgnoredRefSimple(scopeSlice, m.index, fnName.length, absPos)) continue;
        let nextIdx = m.index + fnName.length;
        while (nextIdx < scopeSlice.length && /\s/.test(scopeSlice[nextIdx])) nextIdx++;
        if (scopeSlice.slice(nextIdx, nextIdx + 2) === '?.') nextIdx += 2;
        while (nextIdx < scopeSlice.length && /\s/.test(scopeSlice[nextIdx])) nextIdx++;
        if (scopeSlice[nextIdx] === '(') {
          const callOpenAbs = fnContainerScope.start + nextIdx;
          const cBal = readBalancedParens(s, callOpenAbs);
          if (!cBal) { callSitesUnknown = true; break; }
          const args = extractDelimitedSpansForGuard(s, callOpenAbs, cBal.endIdx + 1, '(', ')');
          if (args.some((a) => s.slice(skipWsAndCommentsForGuard(s, a.start, a.end), a.end).startsWith('...'))) {
            callSitesUnknown = true;
            break;
          }
          callSiteArgLists.push(args);
        } else {
          if (isDiscardedNonEscapingRef(scopeSlice, m.index, m.index + fnName.length)) continue;
          callSitesUnknown = true;
          break;
        }
      }
    }

    for (const { pIdx, pat } of parsedParams) {
      if (!callSitesUnknown && callSiteArgLists.length > 0) {
        const perCallCandidates = [];
        for (const args of callSiteArgLists) {
          const valSpec =
            pIdx < args.length
              ? { kind: 'expr', start: args[pIdx].start, end: args[pIdx].end }
              : { kind: 'missing' };
          const trial = [];
          matchPatternAgainstValue(pat, valSpec, paramScope, openParenIdx, fnEnd, true, false, trial);
          perCallCandidates.push(trial);
        }
        const byDeclStart = new Map();
        for (const trial of perCallCandidates) {
          for (const c of trial) {
            const existing = byDeclStart.get(c.declStart);
            if (!existing) {
              byDeclStart.set(c.declStart, { ...c });
            } else if (!existing.name && c.name) {
              existing.name = c.name;
            }
          }
        }
        for (const merged of byDeclStart.values()) {
          if (merged.declStart >= paramScope.start && merged.declEnd <= paramScope.end) {
            candidates.push(merged);
          }
        }
      } else if (pat.defaultStart >= 0 && callSiteArgLists.length === 0) {
        const defRes = resolveRhsSpec({ kind: 'expr', start: pat.defaultExprStart, end: pat.defaultEnd });
        if (defRes.kind === 'object' || defRes.kind === 'array') {
          const trial = [];
          matchPatternAgainstValue({ ...pat, defaultStart: -1 }, defRes, paramScope, openParenIdx, fnEnd, true, false, trial);
          for (const c of trial) {
            if (c.declStart >= paramScope.start && c.declEnd <= paramScope.end) {
              candidates.push(c);
            }
          }
        } else {
          matchPatternAgainstValue(pat, { kind: 'unknown' }, paramScope, openParenIdx, fnEnd, true);
        }
      } else {
        matchPatternAgainstValue(pat, { kind: 'unknown' }, paramScope, openParenIdx, fnEnd, true);
      }
    }
  };

  let quote = null;
  const depthStack = [{ paren: 0, bracket: 0 }];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === '/' && s[i + 1] === '*') {
      const cl = s.indexOf('*/', i + 2);
      i = cl >= 0 ? cl + 1 : s.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') {
      const top = depthStack[depthStack.length - 1];
      if (top.paren === 0 && top.bracket === 0) {
        depthStack.push({ paren: 0, bracket: 0 });
      } else {
        const prevB = masked.slice(Math.max(0, i - 48), i).trimEnd();
        const lastBCh = prevB ? prevB[prevB.length - 1] : '';
        const isBlockBrace =
          lastBCh === ')' ||
          prevB.endsWith('=>') ||
          /(?:^|[^A-Za-z0-9_$.])(?:static|else|try|finally|do)$/.test(prevB);
        depthStack.push(isBlockBrace ? { paren: 0, bracket: 0 } : { paren: top.paren, bracket: top.bracket });
      }
      continue;
    }
    if (ch === '}') { if (depthStack.length > 1) depthStack.pop(); continue; }
    const topDepth = depthStack[depthStack.length - 1];
    if (ch === '(') {
      if (topDepth.paren === 0 && topDepth.bracket === 0 && isStmtBoundary(i) && !isExportedBefore(i)) {
        const bal = readBalancedParens(s, i);
        const afterBalForDestr = bal ? skipWsAndCommentsForGuard(s, bal.endIdx + 1, s.length) : -1;
        if (bal && s.slice(afterBalForDestr, afterBalForDestr + 2) !== '=>') {
          const innerStart = skipWsAndCommentsForGuard(s, i + 1, bal.endIdx);
          if (s[innerStart] === '{' || s[innerStart] === '[') {
            const innerClose = s[innerStart] === '{'
              ? readBalancedBraces(s, innerStart)?.endIdx
              : readBalancedBracketsForGuard(s, innerStart)?.endIdx;
            if (innerClose !== undefined && innerClose >= 0 && innerClose < bal.endIdx) {
              const afterInner = skipWsAndCommentsForGuard(s, innerClose + 1, bal.endIdx);
              if (afterInner < bal.endIdx && s[afterInner] === '=' && s[afterInner + 1] !== '=' && s[afterInner + 1] !== '>') {
                const stmtScope = enclosingScopeForOffsetForGuard(scopes, i);
                const parsedPat = parseDestructuringPattern(innerStart, afterInner, false, stmtScope, false);
                if (parsedPat) {
                  scanDestructuringRhsAndMatch(parsedPat.pat, afterInner + 1, stmtScope, i, false, bal.endIdx);
                }
              }
            }
          }
        }
      }

      if (!processedParamOpens.has(i)) {
        const bal = readBalancedParens(s, i);
        if (bal) {
          const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, s.length);
          let fnEnd = -1;
          let isFnOrArrow = false;
          if (s.slice(afterBal, afterBal + 2) === '=>') {
            isFnOrArrow = true;
            const bPos = skipWsAndCommentsForGuard(s, afterBal + 2, s.length);
            if (s[bPos] === '{') {
              const brace = readBalancedBraces(s, bPos);
              if (brace) fnEnd = brace.endIdx + 1;
            } else {
              fnEnd = scanConciseExprEndForGuard(s, bPos, s.length);
            }
          } else if (s[afterBal] === '{') {
            const beforeParen = masked.slice(Math.max(0, i - 200), i).replace(/\/\/[^\n]*(?=\n|$)|\/\*[\s\S]*?\*\//g, ' ').trimEnd();
            const isCtrl = /(?:^|[^A-Za-z0-9_$.])(?:if|for|while|switch|catch|with)$/.test(beforeParen);
            if (!isCtrl && (/(?:^|[^A-Za-z0-9_$.])function(?:\s*\*|\s+[A-Za-z_$][\w$]*)?$/.test(beforeParen) || /[A-Za-z0-9_$\]'"`]$/.test(beforeParen))) {
              isFnOrArrow = true;
              const brace = readBalancedBraces(s, afterBal);
              if (brace) fnEnd = brace.endIdx + 1;
            }
          }
          if (isFnOrArrow && fnEnd > bal.endIdx) {
            const rawBeforeStart = Math.max(0, i - 120);
            const rawBefore = masked.slice(rawBeforeStart, i);
            const beforeParen = rawBefore.trimEnd();
            let fnName = null;
            let fnDeclStart = i;
            let fnDeclEnd = fnEnd;
            const fnNameM = beforeParen.match(/(?:^|[^A-Za-z0-9_$.])(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)$/);
            if (fnNameM) {
              fnName = fnNameM[1];
              fnDeclStart = rawBeforeStart + beforeParen.lastIndexOf('function');
            } else {
              const assignPre = beforeParen.match(/(?:^|[;{}\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?:(?:async\s+)?function(?:\s*\*)?|async)?$/);
              if (assignPre) {
                fnName = assignPre[1];
                const idRel = assignPre[0].search(/[A-Za-z_$]/);
                fnDeclStart = rawBeforeStart + (assignPre.index ?? 0) + (idRel >= 0 ? idRel : 0);
              }
            }
            const fnContainerScope = fnName ? resolveVarScope(fnName, fnDeclStart) : enclosingScopeForOffsetForGuard(scopes, i);
            queueParamDestructuringDefaults(i, bal, fnEnd, fnName, fnContainerScope, fnDeclStart, fnDeclEnd);
          }
        }
      }

      topDepth.paren++;
      continue;
    }
    if (ch === ')') { topDepth.paren = Math.max(0, topDepth.paren - 1); continue; }
    if (ch === '[') {
      if (topDepth.paren === 0 && topDepth.bracket === 0 && isStmtBoundary(i) && !isExportedBefore(i)) {
        const patBr = readBalancedBracketsForGuard(s, i);
        if (patBr) {
          const afterPat = skipWsAndCommentsForGuard(s, patBr.endIdx + 1, s.length);
          if (s[afterPat] === '=' && s[afterPat + 1] !== '=' && s[afterPat + 1] !== '>') {
            const stmtScope = enclosingScopeForOffsetForGuard(scopes, i);
            const parsedPat = parseDestructuringPattern(i, afterPat, false, stmtScope, false);
            if (parsedPat) {
              scanDestructuringRhsAndMatch(parsedPat.pat, afterPat + 1, stmtScope, i, false);
            }
          }
        }
      }
      topDepth.bracket++;
      continue;
    }
    if (ch === ']') { topDepth.bracket = Math.max(0, topDepth.bracket - 1); continue; }
    if (!/[A-Za-z_$]/.test(ch)) continue;
    const prevCh = i > 0 ? s[i - 1] : '';
    if (prevCh === '.' || /[A-Za-z0-9_$]/.test(prevCh)) continue;
    const slice = s.slice(i);

    const fnDeclM = slice.match(/^(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/);
    if (fnDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isStmtBoundary(i)) {
      const openParenIdx = i + fnDeclM[0].length - 1;
      const bal = readBalancedParens(s, openParenIdx);
      if (bal) {
        const bPos = skipWsAndCommentsForGuard(s, bal.endIdx + 1, s.length);
        if (s[bPos] === '{') {
          const brace = readBalancedBraces(s, bPos);
          if (brace) {
            const scope = enclosingScopeForOffsetForGuard(scopes, i);
            if (!isExportedBefore(i)) {
              candidates.push({
                kind: 'fn',
                isFnDecl: true,
                name: fnDeclM[1],
                declStart: i,
                declEnd: brace.endIdx + 1,
                bodyStart: bPos + 1,
                bodyEnd: brace.endIdx,
                paramOpenIdx: openParenIdx,
                scopeStart: scope.start,
                scopeEnd: scope.end,
              });
              overwrites.push({
                kind: 'fnDecl',
                name: fnDeclM[1],
                scope,
                start: i,
                rhsStart: i,
                end: brace.endIdx + 1,
                isCallable: true,
                isUnconditional: isUnconditionalInScope(i, scope),
              });
            }
            queueParamDestructuringDefaults(openParenIdx, bal, brace.endIdx + 1, fnDeclM[1], scope, i, brace.endIdx + 1);
            i = openParenIdx - 1;
            continue;
          }
        }
      }
    }

    const classDeclM = slice.match(/^class(?![A-Za-z0-9_$])\s+([A-Za-z_$][\w$]*)/);
    if (classDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isStmtBoundary(i) && !isExportedBefore(i)) {
      const cls = parseClassAfterKeyword(i);
      if (cls) {
        ignoredIdOffsets.add(i + classDeclM[0].length - classDeclM[1].length);
        const scope = enclosingScopeForOffsetForGuard(scopes, i);
        collectClassCallableMembers(classDeclM[1], i, cls.endIdx, cls.openBraceIdx, cls.closeBraceIdx, scope);
        i += classDeclM[0].length - 1;
        continue;
      }
    }
    if (/^class(?![A-Za-z0-9_$])/.test(slice)) {
      let prevNonWs = i - 1;
      while (prevNonWs >= 0 && /\s/.test(masked[prevNonWs])) prevNonWs--;
      if (prevNonWs < 0 || masked[prevNonWs] !== '.') {
        const cls = parseClassAfterKeyword(i);
        if (cls && !classBodyRanges.some((cr) => cr.openBraceIdx === cls.openBraceIdx)) {
          classBodyRanges.push({ declStart: -1, openBraceIdx: cls.openBraceIdx, closeBraceIdx: cls.closeBraceIdx });
        }
      }
    }

    const varDeclM = slice.match(/^(?:const|let|var)(?![A-Za-z0-9_$])\s+/);
    if (varDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isExportedBefore(i)) {
      const scope = enclosingScopeForOffsetForGuard(scopes, i);
      let cur = skipWsAndCommentsForGuard(s, i + varDeclM[0].length, s.length);
      const firstDeclCur = cur;
      while (cur < s.length) {
        if (s[cur] === '{' || s[cur] === '[') break;
        const nameM = s.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
        if (!nameM) break;
        const varName = nameM[1];
        const afterName = skipWsAndCommentsForGuard(s, cur + varName.length, s.length);
        if (s[afterName] === '=' && s[afterName + 1] !== '=' && s[afterName + 1] !== '>') {
          const rhsStart = afterName + 1;
          const declNodeStart = cur === firstDeclCur ? i : cur;
          const parsedRhs = parseCallableRhs(rhsStart, s.length);
          let exprEnd = parsedRhs ? parsedRhs.exprEnd : scanConciseExprEndForGuard(s, rhsStart, s.length);
          if (parsedRhs && parsedRhs.isConcise) {
            const afterSemi = skipWsAndCommentsForGuard(s, exprEnd, s.length);
            const declEnd = s[afterSemi] === ';' ? afterSemi + 1 : exprEnd;
            extraConciseCallables.push({
              kind: 'fn',
              name: varName,
              declStart: declNodeStart,
              declEnd,
              bodyStart: parsedRhs.bodyStart,
              bodyEnd: parsedRhs.bodyEnd,
              isConcise: true,
              paramOpenIdx: parsedRhs.paramOpenIdx,
              scopeStart: scope.start,
              scopeEnd: scope.end,
            });
            exprEnd = declEnd;
          }
          cur = skipWsAndCommentsForGuard(s, exprEnd, s.length);
        } else {
          cur = afterName;
        }
        if (s[cur] === ',') {
          cur = skipWsAndCommentsForGuard(s, cur + 1, s.length);
          continue;
        }
        break;
      }
      i += varDeclM[0].length - 1;
      continue;
    }
    if (varDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isStmtBoundary(i) && !isExportedBefore(i)) {
      const scope = enclosingScopeForOffsetForGuard(scopes, i);
      let cur = skipWsAndCommentsForGuard(s, i + varDeclM[0].length, s.length);
      const firstDeclCur = cur;
      while (cur < s.length) {
        if (s[cur] === '{' || s[cur] === '[') {
          const parsedPat = parseDestructuringPattern(cur, s.length, true, scope, false);
          if (!parsedPat) break;
          const afterPat = parsedPat.endIdx;
          if (s[afterPat] === '=' && s[afterPat + 1] !== '=' && s[afterPat + 1] !== '>') {
            const rhsStart = afterPat + 1;
            const declEnd = scanDestructuringRhsAndMatch(parsedPat.pat, rhsStart, scope, i, true);
            cur = skipWsAndCommentsForGuard(s, declEnd, s.length);
          } else {
            cur = afterPat;
          }
          if (cur === firstDeclCur) break;
          if (s[cur] === ',') { cur = skipWsAndCommentsForGuard(s, cur + 1, s.length); continue; }
          break;
        }
        const nameM = s.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
        if (!nameM) break;
        const varName = nameM[1];
        ignoredIdOffsets.add(cur);
        varDeclScopes.push({ name: varName, scope });
        const afterName = skipWsAndCommentsForGuard(s, cur + varName.length, s.length);
        if (s[afterName] === '=' && s[afterName + 1] !== '=' && s[afterName + 1] !== '>') {
          const rhsStart = afterName + 1;
          const declNodeStart = cur === firstDeclCur ? i : cur;
          const nextPos = handleAssignedRhs(varName, declNodeStart, rhsStart, scope);
          const exprEnd = nextPos >= 0 ? nextPos : scanConciseExprEndForGuard(s, rhsStart, s.length);
          const afterExprSemi = skipWsAndCommentsForGuard(s, exprEnd, s.length);
          const ovEnd = s[afterExprSemi] === ';' ? afterExprSemi + 1 : exprEnd;
          overwrites.push({
            kind: 'varAssign',
            name: varName,
            scope,
            start: declNodeStart,
            rhsStart,
            end: ovEnd,
            isCallable: Boolean(parseCallableRhs(rhsStart, s.length)),
            isUnconditional: isUnconditionalInScope(declNodeStart, scope),
          });
          cur = skipWsAndCommentsForGuard(s, exprEnd, s.length);
        } else {
          cur = afterName;
        }
        if (s[cur] === ',') {
          cur = skipWsAndCommentsForGuard(s, cur + 1, s.length);
          continue;
        }
        break;
      }
      i += varDeclM[0].length - 1;
      continue;
    }

    const assignM = slice.match(/^([A-Za-z_$][\w$]*)\s*=(?!=|>)/);
    if (
      assignM &&
      !ignoredIdOffsets.has(i) &&
      topDepth.paren === 0 &&
      topDepth.bracket === 0 &&
      isStmtBoundary(i) &&
      !isExportedBefore(i) &&
      !/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class)$/.test(assignM[1])
    ) {
      const varName = assignM[1];
      ignoredIdOffsets.add(i);
      const scope = resolveVarScope(varName, i);
      const rhsStart = i + assignM[0].length;
      const nextPos = handleAssignedRhs(varName, i, rhsStart, scope);
      const exprEnd = nextPos >= 0 ? nextPos : scanConciseExprEndForGuard(s, rhsStart, s.length);
      const afterExprSemi = skipWsAndCommentsForGuard(s, exprEnd, s.length);
      const ovEnd = s[afterExprSemi] === ';' ? afterExprSemi + 1 : exprEnd;
      overwrites.push({
        kind: 'varAssign',
        name: varName,
        scope,
        start: i,
        rhsStart,
        end: ovEnd,
        isCallable: Boolean(parseCallableRhs(rhsStart, s.length)),
        isUnconditional: isUnconditionalInScope(i, scope),
      });
      i += assignM[0].length - 1;
      continue;
    }

    const objAssignStmtM = slice.match(/^Object\s*\.\s*assign\s*\(/);
    if (objAssignStmtM && topDepth.paren === 0 && topDepth.bracket === 0 && isStmtBoundary(i) && !isExportedBefore(i)) {
      const openParenIdx = i + objAssignStmtM[0].length - 1;
      const bal = readBalancedParens(s, openParenIdx);
      if (bal) {
        const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, s.length);
        const afterCh = s[afterBal] || '';
        const prevNlLine = s.slice(bal.endIdx + 1, afterBal);
        if (afterCh === ';' || afterCh === '}' || afterCh === '' || prevNlLine.includes('\n')) {
          const args = extractDelimitedSpansForGuard(s, openParenIdx, bal.endIdx + 1, '(', ')');
          if (args.length >= 2) {
            const tStart = skipWsAndCommentsForGuard(s, args[0].start, args[0].end);
            const tRootM = s.slice(tStart, args[0].end).match(/^([A-Za-z_$][\w$]*)/);
            if (tRootM && !/^(?:this|super|exports|module)$/.test(tRootM[1])) {
              const targetRoot = tRootM[1];
              const targetPath = [];
              let tCur = tStart + targetRoot.length;
              let validTarget = true;
              while (tCur < args[0].end) {
                tCur = skipWsAndCommentsForGuard(s, tCur, args[0].end);
                if (tCur >= args[0].end) break;
                if (s[tCur] === '.' && s[tCur + 1] !== '.') {
                  const ks = skipWsAndCommentsForGuard(s, tCur + 1, args[0].end);
                  const km = s.slice(ks, args[0].end).match(/^([A-Za-z_$][\w$]*)/);
                  if (!km) { validTarget = false; break; }
                  targetPath.push(km[1]);
                  tCur = ks + km[1].length;
                } else if (s[tCur] === '[') {
                  const kt = parsePropKeyToken(tCur, args[0].end);
                  if (!kt) { validTarget = false; break; }
                  targetPath.push(kt.propName);
                  tCur = kt.endIdx;
                } else {
                  validTarget = false;
                  break;
                }
              }
              if (validTarget) {
                let declEnd = bal.endIdx + 1;
                if (s[afterBal] === ';') declEnd = afterBal + 1;
                const scope = resolveVarScope(targetRoot, i);
                let anyObjArg = false;
                for (let ai = 1; ai < args.length; ai++) {
                  const srcObj = parseObjectLiteralRhs(args[ai].start, args[ai].end);
                  if (srcObj) {
                    anyObjArg = true;
                    collectObjectCallableMembers(targetRoot, i, declEnd, srcObj.openBraceIdx, srcObj.closeBraceIdx, scope, targetPath);
                  }
                }
                if (anyObjArg) {
                  ignoredIdOffsets.add(tStart);
                  i = args[0].end;
                  continue;
                }
              }
            }
          }
        }
      }
    }

    const propAssignIdM = slice.match(/^([A-Za-z_$][\w$]*)/);
    if (
      propAssignIdM &&
      !ignoredIdOffsets.has(i) &&
      topDepth.paren === 0 &&
      topDepth.bracket === 0 &&
      isStmtBoundary(i) &&
      !isExportedBefore(i) &&
      !/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class|this|super|exports|module)$/.test(
        propAssignIdM[1],
      )
    ) {
      const containerName = propAssignIdM[1];
      let chainCur = i + containerName.length;
      const propPath = [];
      let isArrayRoot = false;
      while (chainCur < s.length) {
        const nextTok = skipWsAndCommentsForGuard(s, chainCur, s.length);
        if (s[nextTok] === '.' && s[nextTok + 1] !== '.') {
          const keyStart = skipWsAndCommentsForGuard(s, nextTok + 1, s.length);
          const keyM = s.slice(keyStart).match(/^([A-Za-z_$][\w$]*)/);
          if (!keyM) break;
          propPath.push(keyM[1]);
          chainCur = keyStart + keyM[1].length;
        } else if (s[nextTok] === '[') {
          const keyTok = parsePropKeyToken(nextTok, s.length);
          if (keyTok) {
            propPath.push(keyTok.propName);
            chainCur = keyTok.endIdx;
          } else {
            const br = readBalancedBracketsForGuard(s, nextTok);
            if (br && /^\d+$/.test(br.content.trim()) && propPath.length === 0) {
              isArrayRoot = true;
              propPath.push(br.content.trim());
              chainCur = br.endIdx + 1;
            } else {
              break;
            }
          }
        } else {
          break;
        }
      }
      if (propPath.length === 1 && !isArrayRoot && (propPath[0] === 'push' || propPath[0] === 'unshift')) {
        const callPos = skipWsAndCommentsForGuard(s, chainCur, s.length);
        if (s[callPos] === '(') {
          const bal = readBalancedParens(s, callPos);
          if (bal) {
            const afterBal = skipWsAndCommentsForGuard(s, bal.endIdx + 1, s.length);
            const afterCh = s[afterBal] || '';
            if (afterCh === ';' || afterCh === '}' || afterCh === '' || s.slice(bal.endIdx + 1, afterBal).includes('\n')) {
              const scope = resolveVarScope(containerName, i);
              let stmtEnd = bal.endIdx + 1;
              if (s[afterBal] === ';') stmtEnd = afterBal + 1;
              const args = extractDelimitedSpansForGuard(s, callPos, bal.endIdx + 1, '(', ')');
              let anyCallable = false;
              for (const arg of args) {
                const as = skipWsAndCommentsForGuard(s, arg.start, arg.end);
                const pr = parseCallableRhs(as, arg.end);
                if (pr) {
                  anyCallable = true;
                  candidates.push({
                    kind: 'method',
                    containerKind: 'array',
                    isStatic: false,
                    isConstructor: false,
                    name: `${containerName}.${propPath[0]}`,
                    containerName,
                    propName: propPath[0],
                    propPath: null,
                    containerStart: i,
                    containerEnd: stmtEnd,
                    declStart: as,
                    declEnd: pr.exprEnd,
                    paramOpenIdx: pr.paramOpenIdx,
                    scopeStart: scope.start,
                    scopeEnd: scope.end,
                  });
                }
              }
              if (anyCallable) {
                ignoredIdOffsets.add(i);
                i = callPos;
                continue;
              }
            }
          }
        }
      }
      if (propPath.length > 0) {
        const eqPos = skipWsAndCommentsForGuard(s, chainCur, s.length);
        if (s[eqPos] === '=' && s[eqPos + 1] !== '=' && s[eqPos + 1] !== '>') {
          const parsedRhs = parseCallableRhs(eqPos + 1, s.length);
          if (parsedRhs) {
            let declEnd = parsedRhs.exprEnd;
            const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
            if (s[afterSemi] === ';') declEnd = afterSemi + 1;
            ignoredIdOffsets.add(i);
            const scope = resolveVarScope(containerName, i);
            const propName = propPath[propPath.length - 1];
            candidates.push({
              kind: 'method',
              containerKind: isArrayRoot ? 'array' : 'object',
              isStatic: false,
              isConstructor: false,
              name: isArrayRoot ? `${containerName}[${propName}]` : `${containerName}.${propPath.join('.')}`,
              containerName,
              propName,
              propPath,
              containerStart: i,
              containerEnd: declEnd,
              declStart: i,
              declEnd,
              bodyStart: parsedRhs.bodyStart,
              bodyEnd: parsedRhs.bodyEnd,
              isConcise: parsedRhs.isConcise,
              paramOpenIdx: parsedRhs.paramOpenIdx,
              scopeStart: scope.start,
              scopeEnd: scope.end,
            });
            overwrites.push({
              kind: 'propAssign',
              containerName,
              propPath,
              scope,
              start: i,
              rhsStart: eqPos + 1,
              end: declEnd,
              isCallable: true,
              isUnconditional: isUnconditionalInScope(i, scope),
            });
            i = eqPos;
            continue;
          }
          if (!isArrayRoot) {
            const subObj = parseObjectLiteralRhs(eqPos + 1, s.length);
            if (subObj) {
              let declEnd = subObj.exprEnd;
              const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
              if (s[afterSemi] === ';') declEnd = afterSemi + 1;
              ignoredIdOffsets.add(i);
              const scope = resolveVarScope(containerName, i);
              collectObjectCallableMembers(containerName, i, declEnd, subObj.openBraceIdx, subObj.closeBraceIdx, scope, propPath);
              overwrites.push({
                kind: 'propAssign',
                containerName,
                propPath,
                scope,
                start: i,
                rhsStart: eqPos + 1,
                end: declEnd,
                isCallable: false,
                isUnconditional: isUnconditionalInScope(i, scope),
              });
              i = eqPos;
              continue;
            }
            const subArr = parseArrayLiteralRhs(eqPos + 1, s.length);
            if (subArr) {
              let declEnd = subArr.exprEnd;
              const afterSemi = skipWsAndCommentsForGuard(s, declEnd, s.length);
              if (s[afterSemi] === ';') declEnd = afterSemi + 1;
              ignoredIdOffsets.add(i);
              const scope = resolveVarScope(containerName, i);
              collectArrayCallableElements(containerName, i, declEnd, subArr.openBracketIdx, subArr.closeBracketIdx, scope, propPath);
              overwrites.push({
                kind: 'propAssign',
                containerName,
                propPath,
                scope,
                start: i,
                rhsStart: eqPos + 1,
                end: declEnd,
                isCallable: false,
                isUnconditional: isUnconditionalInScope(i, scope),
              });
              i = eqPos;
              continue;
            }
          }
          const rawEnd = scanConciseExprEndForGuard(s, eqPos + 1, s.length);
          const afterRawSemi = skipWsAndCommentsForGuard(s, rawEnd, s.length);
          const ovEnd = s[afterRawSemi] === ';' ? afterRawSemi + 1 : rawEnd;
          ignoredIdOffsets.add(i);
          const scope = resolveVarScope(containerName, i);
          overwrites.push({
            kind: 'propAssign',
            containerName,
            propPath,
            scope,
            start: i,
            rhsStart: eqPos + 1,
            end: ovEnd,
            isCallable: false,
            isUnconditional: isUnconditionalInScope(i, scope),
          });
        }
      }
    }
  }

  const methodByParamOpen = new Map();
  for (const c of candidates) {
    if (c.kind === 'method' && typeof c.paramOpenIdx === 'number' && c.paramOpenIdx >= 0 && !methodByParamOpen.has(c.paramOpenIdx)) {
      methodByParamOpen.set(c.paramOpenIdx, c);
    }
  }
  for (const [openParenIdx, mc] of methodByParamOpen.entries()) {
    if (!processedParamOpens.has(openParenIdx)) {
      const bal = readBalancedParens(s, openParenIdx);
      if (bal) {
        queueParamDestructuringDefaults(
          openParenIdx,
          bal,
          mc.declEnd,
          mc.name,
          { start: mc.scopeStart, end: mc.scopeEnd },
          mc.declStart,
          mc.declEnd,
        );
      }
    }
  }
  for (const job of pendingParamDefaults) {
    collectParamDestructuringDefaults(job, methodByParamOpen.get(job.openParenIdx) || null);
  }

  if (candidates.length === 0) return s;

  const deadCodeSpans = findDeadAndUnreachableSpansForGuard(s);
  const isIgnoredRef = (sliceStr, matchPos, nameLen, absOffset) => {
    if (ignoredIdOffsets.has(absOffset)) return true;
    let prevIdx = matchPos - 1;
    while (prevIdx >= 0 && /\s/.test(sliceStr[prevIdx])) prevIdx--;
    const prevCh = prevIdx >= 0 ? sliceStr[prevIdx] : '';
    if (prevCh === '.') return true;
    let nextIdx = matchPos + nameLen;
    while (nextIdx < sliceStr.length && /\s/.test(sliceStr[nextIdx])) nextIdx++;
    const nextCh = nextIdx < sliceStr.length ? sliceStr[nextIdx] : '';
    if (nextCh === ':' && (prevCh === '{' || prevCh === ',')) return true;
    if (nextCh === '=' && sliceStr[nextIdx + 1] !== '=' && sliceStr[nextIdx + 1] !== '>' && !/[=!<>+\-*/%&|^?]/.test(prevCh)) {
      return true;
    }
    if (isDiscardedNonEscapingRef(sliceStr, matchPos, matchPos + nameLen)) return true;
    return false;
  };

  const inspectMemberOrEscapeUse = (liveSlice, sliceBaseOffset, varName, propPathOrName, containerKind = 'object', refFilter = null) => {
    const propPath = Array.isArray(propPathOrName) ? propPathOrName : propPathOrName === null ? null : [propPathOrName];
    const idRe = new RegExp(String.raw`\b${escapeRegex(varName)}\b`, 'g');
    let anyExternalRef = false;
    let propUsed = false;
    let escaped = false;
    for (const m of liveSlice.matchAll(idRe)) {
      const pos = m.index;
      const absPos = sliceBaseOffset + pos;
      if (isIgnoredRef(liveSlice, pos, varName.length, absPos)) continue;
      if (refFilter && !refFilter(absPos)) continue;
      const accessed = [];
      let dynamicBracket = false;
      let cur = pos + varName.length;
      while (true) {
        while (cur < liveSlice.length && /\s/.test(liveSlice[cur])) cur++;
        if (liveSlice.slice(cur).startsWith('?.')) {
          cur += 2;
          while (cur < liveSlice.length && /\s/.test(liveSlice[cur])) cur++;
          if (liveSlice[cur] === '[') {
            const br = readBalancedBracketsForGuard(s, sliceBaseOffset + cur);
            if (br) {
              const inner = br.content.trim();
              const q = inner[0];
              if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q && !(q === '`' && inner.includes('${'))) {
                accessed.push(inner.slice(1, -1));
                cur = br.endIdx + 1 - sliceBaseOffset;
                continue;
              }
              if (/^\d+$/.test(inner)) {
                accessed.push(inner);
                cur = br.endIdx + 1 - sliceBaseOffset;
                continue;
              }
            }
            dynamicBracket = true;
            break;
          }
          const memM = liveSlice.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
          if (memM) { accessed.push(memM[1]); cur += memM[1].length; continue; }
          break;
        }
        if (liveSlice[cur] === '.' && liveSlice[cur + 1] !== '.') {
          cur += 1;
          while (cur < liveSlice.length && /\s/.test(liveSlice[cur])) cur++;
          const memM = liveSlice.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
          if (memM) { accessed.push(memM[1]); cur += memM[1].length; continue; }
          break;
        }
        if (liveSlice[cur] === '[') {
          const br = readBalancedBracketsForGuard(s, sliceBaseOffset + cur);
          if (br) {
            const inner = br.content.trim();
            const q = inner[0];
            if ((q === "'" || q === '"' || q === '`') && inner[inner.length - 1] === q && !(q === '`' && inner.includes('${'))) {
              accessed.push(inner.slice(1, -1));
              cur = br.endIdx + 1 - sliceBaseOffset;
              continue;
            }
            if (/^\d+$/.test(inner)) {
              accessed.push(inner);
              cur = br.endIdx + 1 - sliceBaseOffset;
              continue;
            }
          }
          dynamicBracket = true;
          break;
        }
        break;
      }

      if (!dynamicBracket && isDiscardedNonEscapingRef(liveSlice, pos, cur)) {
        continue;
      }
      anyExternalRef = true;

      if (containerKind === 'array') {
        if (accessed.length === 0 || dynamicBracket) { escaped = true; break; }
        const firstAcc = accessed[0];
        if (/^\d+$/.test(firstAcc)) {
          if (propPath === null || firstAcc === propPath[0]) { propUsed = true; break; }
          continue;
        }
        if (firstAcc === 'length' && accessed.length === 1) continue;
        if ((firstAcc === 'push' || firstAcc === 'unshift') && accessed.length === 1) continue;
        escaped = true;
        break;
      }

      if (propPath === null) { escaped = true; break; }
      let matchLen = 0;
      while (matchLen < accessed.length && matchLen < propPath.length && accessed[matchLen] === propPath[matchLen]) {
        matchLen++;
      }
      if (matchLen === propPath.length) { propUsed = true; break; }
      if (matchLen < accessed.length) continue;
      escaped = true;
      break;
    }
    return { anyExternalRef, propUsed, escaped };
  };

  const isCallableBraceScope = (openBraceIdx) => {
    let k = openBraceIdx - 1;
    while (k >= 0 && /\s/.test(masked[k])) k--;
    if (k < 0) return false;
    if (masked[k] === '>' && k > 0 && masked[k - 1] === '=') return true;
    if (masked[k] === ')') {
      let d = 1;
      let p = k - 1;
      while (p >= 0 && d > 0) {
        if (masked[p] === ')') d++;
        else if (masked[p] === '(') d--;
        p--;
      }
      if (d !== 0) return false;
      let wEnd = p;
      while (wEnd >= 0 && /\s/.test(masked[wEnd])) wEnd--;
      if (wEnd >= 0 && /[A-Za-z0-9_$]/.test(masked[wEnd])) {
        let wStart = wEnd;
        while (wStart > 0 && /[A-Za-z0-9_$]/.test(masked[wStart - 1])) wStart--;
        const word = masked.slice(wStart, wEnd + 1);
        const beforeW = wStart > 0 ? masked[wStart - 1] : '';
        if (beforeW !== '.' && /^(?:if|for|while|switch|with|catch)$/.test(word)) return false;
      }
      return true;
    }
    return false;
  };

  const getCallableBraceRangeForScope = (sc) => {
    let k = sc.start - 1;
    while (k >= 0 && /\s/.test(masked[k])) k--;
    let rangeStart = sc.start;
    if (k >= 1 && masked[k] === '>' && masked[k - 1] === '=') {
      k -= 2;
      while (k >= 0 && /\s/.test(masked[k])) k--;
    }
    if (k >= 0 && masked[k] === ')') {
      let d = 1;
      let p = k - 1;
      while (p >= 0 && d > 0) {
        if (masked[p] === ')') d++;
        else if (masked[p] === '(') d--;
        p--;
      }
      if (d === 0) rangeStart = p + 1;
    }
    return { start: rangeStart, end: sc.end, braceStart: sc.start };
  };

  const isDirectInvocationAt = (liveStr, absStart, idLen, allowMemberChain = false) => {
    if (absStart < 0 || idLen <= 0) return false;
    let prev = absStart - 1;
    while (prev >= 0 && /\s/.test(liveStr[prev])) prev--;
    if (prev >= 2 && liveStr.slice(prev - 2, prev + 1) === 'new') {
      const beforeNew = prev - 3 >= 0 ? liveStr[prev - 3] : '';
      if (!/[A-Za-z0-9_$.]/.test(beforeNew)) return true;
    }
    let cur = absStart + idLen;
    if (allowMemberChain) {
      while (cur < liveStr.length) {
        let ws = cur;
        while (ws < liveStr.length && /\s/.test(liveStr[ws])) ws++;
        if (liveStr.slice(ws).startsWith('?.')) {
          let afterOpt = ws + 2;
          while (afterOpt < liveStr.length && /\s/.test(liveStr[afterOpt])) afterOpt++;
          if (liveStr[afterOpt] === '(') return true;
          if (liveStr[afterOpt] === '[') {
            const br = readBalancedBracketsForGuard(s, afterOpt);
            if (!br) break;
            cur = br.endIdx + 1;
            continue;
          }
          const memM = liveStr.slice(afterOpt).match(/^[A-Za-z_$][\w$]*/);
          if (memM) { cur = afterOpt + memM[0].length; continue; }
          break;
        }
        if (liveStr[ws] === '.' && liveStr[ws + 1] !== '.') {
          let afterDot = ws + 1;
          while (afterDot < liveStr.length && /\s/.test(liveStr[afterDot])) afterDot++;
          const memM = liveStr.slice(afterDot).match(/^[A-Za-z_$][\w$]*/);
          if (memM) { cur = afterDot + memM[0].length; continue; }
          break;
        }
        if (liveStr[ws] === '[') {
          const br = readBalancedBracketsForGuard(s, ws);
          if (!br) break;
          cur = br.endIdx + 1;
          continue;
        }
        cur = ws;
        break;
      }
    } else {
      let ws = cur;
      while (ws < liveStr.length && /\s/.test(liveStr[ws])) ws++;
      if (liveStr[ws] === '.' && liveStr[ws + 1] !== '.') {
        let afterDot = ws + 1;
        while (afterDot < liveStr.length && /\s/.test(liveStr[afterDot])) afterDot++;
        const memM = liveStr.slice(afterDot).match(/^(call|apply)(?![A-Za-z0-9_$])/);
        if (memM) cur = afterDot + memM[0].length;
      } else if (liveStr.slice(ws).startsWith('?.')) {
        let afterOpt = ws + 2;
        while (afterOpt < liveStr.length && /\s/.test(liveStr[afterOpt])) afterOpt++;
        if (liveStr[afterOpt] === '(') return true;
        const memM = liveStr.slice(afterOpt).match(/^(call|apply)(?![A-Za-z0-9_$])/);
        if (memM) cur = afterOpt + memM[0].length;
      }
    }
    while (cur < liveStr.length && /\s/.test(liveStr[cur])) cur++;
    let parenCheck = cur;
    let openSearch = absStart - 1;
    while (parenCheck < liveStr.length && liveStr[parenCheck] === ')') {
      let balOpen = -1;
      let d = 1;
      let p = parenCheck - 1;
      while (p >= 0 && d > 0) {
        if (liveStr[p] === ')') d++;
        else if (liveStr[p] === '(') d--;
        if (d === 0) { balOpen = p; break; }
        p--;
      }
      if (balOpen < 0 || balOpen > openSearch) break;
      let beforeOpen = balOpen - 1;
      while (beforeOpen >= 0 && /\s/.test(liveStr[beforeOpen])) beforeOpen--;
      if (beforeOpen >= 0 && /[A-Za-z0-9_$)\]]/.test(liveStr[beforeOpen])) break;
      openSearch = balOpen - 1;
      parenCheck++;
      while (parenCheck < liveStr.length && /\s/.test(liveStr[parenCheck])) parenCheck++;
    }
    return liveStr[parenCheck] === '(' || liveStr.slice(parenCheck).startsWith('?.(') || s[parenCheck] === '`';
  };

  const isInvocationOrLiveAliasBefore = (refAbsOffset, scopeStart, scopeEnd, ovStart, liveMasked, depth, allowMemberChain = false, visited = new Map()) => {
    if (depth > 32) return false;
    const idM = liveMasked.slice(refAbsOffset).match(/^[A-Za-z_$][\w$]*/);
    if (!idM) return false;
    const idLen = idM[0].length;
    if (isDirectInvocationAt(liveMasked, refAbsOffset, idLen, allowMemberChain)) return true;

    let rhsEnd = refAbsOffset + idLen;
    if (allowMemberChain) {
      while (rhsEnd < liveMasked.length) {
        let ws = rhsEnd;
        while (ws < liveMasked.length && /\s/.test(liveMasked[ws])) ws++;
        if (liveMasked.slice(ws).startsWith('?.')) {
          let afterOpt = ws + 2;
          while (afterOpt < liveMasked.length && /\s/.test(liveMasked[afterOpt])) afterOpt++;
          if (liveMasked[afterOpt] === '[') {
            const br = readBalancedBracketsForGuard(s, afterOpt);
            if (!br) break;
            rhsEnd = br.endIdx + 1;
            continue;
          }
          const memM = liveMasked.slice(afterOpt).match(/^[A-Za-z_$][\w$]*/);
          if (memM) { rhsEnd = afterOpt + memM[0].length; continue; }
          break;
        }
        if (liveMasked[ws] === '.' && liveMasked[ws + 1] !== '.') {
          let afterDot = ws + 1;
          while (afterDot < liveMasked.length && /\s/.test(liveMasked[afterDot])) afterDot++;
          const memM = liveMasked.slice(afterDot).match(/^[A-Za-z_$][\w$]*/);
          if (memM) { rhsEnd = afterDot + memM[0].length; continue; }
          break;
        }
        if (liveMasked[ws] === '[') {
          const br = readBalancedBracketsForGuard(s, ws);
          if (!br) break;
          rhsEnd = br.endIdx + 1;
          continue;
        }
        break;
      }
    }
    let afterRhs = rhsEnd;
    while (afterRhs < ovStart && (liveMasked[afterRhs] === ' ' || liveMasked[afterRhs] === '\t')) afterRhs++;
    const termCh = liveMasked[afterRhs] || '';
    if (termCh !== ';' && termCh !== ',' && termCh !== '\n' && termCh !== '\r' && termCh !== '}') return false;

    let eqPos = refAbsOffset - 1;
    while (eqPos >= scopeStart && /\s/.test(liveMasked[eqPos])) eqPos--;
    if (eqPos < scopeStart || liveMasked[eqPos] !== '=' || liveMasked[eqPos + 1] === '=' || liveMasked[eqPos + 1] === '>') return false;
    const beforeEqCh = eqPos > scopeStart ? liveMasked[eqPos - 1] : '';
    if (/[=!<>+\-*/%&|^?]/.test(beforeEqCh)) return false;
    let lhsEnd = eqPos - 1;
    while (lhsEnd >= scopeStart && /\s/.test(liveMasked[lhsEnd])) lhsEnd--;
    if (lhsEnd < scopeStart || !/[A-Za-z0-9_$]/.test(liveMasked[lhsEnd])) return false;
    let lhsStart = lhsEnd;
    while (lhsStart > scopeStart && /[A-Za-z0-9_$]/.test(liveMasked[lhsStart - 1])) lhsStart--;
    const aliasName = liveMasked.slice(lhsStart, lhsEnd + 1);
    if (/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class)$/.test(aliasName)) {
      return false;
    }
    const beforeAlias = liveMasked.slice(scopeStart, lhsStart).trimEnd();
    const isDeclOrAssignLhs =
      !beforeAlias ||
      /(?:^|[;{}\n,])\s*(?:const|let|var)$/.test(beforeAlias) ||
      /[;{}\n,]$/.test(beforeAlias);
    if (!isDeclOrAssignLhs) return false;

    let searchLimit = ovStart;
    for (const ov of overwrites) {
      if (
        ov.kind === 'varAssign' &&
        ov.name === aliasName &&
        ov.scope.start === scopeStart &&
        ov.start > rhsEnd &&
        ov.start < searchLimit
      ) {
        searchLimit = ov.start;
      }
    }
    if (rhsEnd >= searchLimit) return false;
    const aliasSlice = liveMasked.slice(rhsEnd, searchLimit);
    const aliasRe = new RegExp(String.raw`\b${escapeRegex(aliasName)}\b`, 'g');
    for (const am of aliasSlice.matchAll(aliasRe)) {
      const absAlias = rhsEnd + am.index;
      if (isIgnoredRef(aliasSlice, am.index, aliasName.length, absAlias)) continue;
      if (isLiveBeforeOverwrite(absAlias, scopeStart, scopeEnd, ovStart, liveMasked, depth + 1, false, visited)) return true;
    }
    return false;
  };

  const isLiveBeforeOverwrite = (refAbsOffset, scopeStart, scopeEnd, ovStart, liveMasked, depth = 0, allowMemberChain = false, visited = new Map()) => {
    if (depth > 32) return false;
    const visitKey = `${refAbsOffset}:${allowMemberChain ? 1 : 0}`;
    const prevDepth = visited.get(visitKey);
    if (prevDepth !== undefined && prevDepth <= depth) return false;
    visited.set(visitKey, depth);
    let outerCallable = null;
    let outerCallableRange = null;
    for (const sc of scopes) {
      if (sc.start >= scopeStart && sc.end <= scopeEnd && (sc.start > scopeStart || sc.end < scopeEnd)) {
        if (isCallableBraceScope(sc.start)) {
          const r = getCallableBraceRangeForScope(sc);
          if (r.start >= scopeStart && refAbsOffset > r.start && refAbsOffset < r.end) {
            if (!outerCallableRange || r.end - r.start > outerCallableRange.end - outerCallableRange.start) {
              outerCallable = sc;
              outerCallableRange = r;
            }
          }
        }
      }
    }
    let outerConcise = null;
    let outerConciseSpan = null;
    const considerConcise = (cand) => {
      if (cand.declStart < scopeStart || cand.declEnd > scopeEnd) return;
      if (typeof cand.bodyStart !== 'number' || cand.bodyStart < 0 || typeof cand.bodyEnd !== 'number') return;
      const hasParamIdx = typeof cand.paramOpenIdx === 'number' && cand.paramOpenIdx >= 0;
      const inConciseBody = cand.isConcise && refAbsOffset >= cand.bodyStart && refAbsOffset < cand.bodyEnd;
      const inParamDefaults = hasParamIdx && refAbsOffset >= cand.paramOpenIdx && refAbsOffset < cand.bodyStart;
      if (!inConciseBody && !inParamDefaults) return;
      const activeStart = hasParamIdx ? Math.min(cand.paramOpenIdx, cand.bodyStart) : cand.bodyStart;
      const activeEnd = cand.bodyEnd;
      const cStart = cand.containerStart ?? cand.declStart;
      const cEnd = cand.containerEnd ?? cand.declEnd;
      const bestStart = outerConcise ? (outerConcise.containerStart ?? outerConcise.declStart) : 0;
      const bestEnd = outerConcise ? (outerConcise.containerEnd ?? outerConcise.declEnd) : 0;
      if (!outerConcise || cEnd - cStart > bestEnd - bestStart) {
        outerConcise = cand;
        outerConciseSpan = { start: activeStart, end: activeEnd };
      }
    };
    for (const cand of candidates) considerConcise(cand);
    for (const cand of extraConciseCallables) considerConcise(cand);
    const conciseEnclosesBrace =
      outerConcise &&
      outerConciseSpan &&
      (!outerCallableRange ||
        (outerConciseSpan.start <= outerCallableRange.start && outerCallableRange.end <= outerConciseSpan.end));
    if (conciseEnclosesBrace) {
      const cName = outerConcise.kind === 'method' ? outerConcise.containerName : outerConcise.name;
      const cDeclStart = outerConcise.containerStart ?? outerConcise.declStart;
      const cDeclEnd = outerConcise.containerEnd ?? outerConcise.declEnd;
      if (!cName || exportedNames.has(cName)) return false;
      const maskStart = Math.max(scopeStart, Math.min(cDeclStart, ovStart));
      const maskEnd = Math.max(maskStart, Math.min(cDeclEnd, ovStart));
      const preSlice =
        liveMasked.slice(scopeStart, maskStart) +
        liveMasked.slice(maskStart, maskEnd).replace(/[^\r\n]/g, ' ') +
        liveMasked.slice(maskEnd, ovStart);
      const callerRe = new RegExp(String.raw`\b${escapeRegex(cName)}\b`, 'g');
      const nextAllowMember = outerConcise.kind === 'method';
      for (const cm of preSlice.matchAll(callerRe)) {
        const absCall = scopeStart + cm.index;
        if (isIgnoredRef(preSlice, cm.index, cName.length, absCall)) continue;
        if (isLiveBeforeOverwrite(absCall, scopeStart, scopeEnd, ovStart, liveMasked, depth + 1, nextAllowMember, visited)) return true;
      }
      return false;
    }
    if (!outerCallable) {
      return isInvocationOrLiveAliasBefore(refAbsOffset, scopeStart, scopeEnd, ovStart, liveMasked, depth, allowMemberChain, visited);
    }
    const afterEnd = skipWsAndCommentsForGuard(s, outerCallable.end, scopeEnd);
    if (s[afterEnd] === '(') return true;
    if (s[afterEnd] === ')') {
      const afterClose = skipWsAndCommentsForGuard(s, afterEnd + 1, scopeEnd);
      if (s[afterClose] === '(') return true;
    }
    const prefix = masked.slice(Math.max(scopeStart, outerCallable.start - 160), outerCallable.start).trimEnd();
    let callerName = null;
    let callerDeclStart = outerCallable.start;
    const fnHeadM = prefix.match(/\bfunction(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\([^()]*\)$/);
    if (fnHeadM) {
      callerName = fnHeadM[1];
      callerDeclStart = Math.max(scopeStart, outerCallable.start - 160) + (fnHeadM.index ?? 0);
    } else {
      const beforeParenIdx = prefix.endsWith(')') ? (() => {
        let d = 1;
        let p = prefix.length - 2;
        while (p >= 0 && d > 0) {
          if (prefix[p] === ')') d++;
          else if (prefix[p] === '(') d--;
          p--;
        }
        return d === 0 ? p + 1 : -1;
      })() : prefix.endsWith('=>') ? (() => {
        const arrowBefore = prefix.slice(0, -2).trimEnd();
        if (arrowBefore.endsWith(')')) {
          let d = 1;
          let p = arrowBefore.length - 2;
          while (p >= 0 && d > 0) {
            if (arrowBefore[p] === ')') d++;
            else if (arrowBefore[p] === '(') d--;
            p--;
          }
          return d === 0 ? p + 1 : -1;
        }
        const idM = arrowBefore.match(/[A-Za-z_$][\w$]*$/);
        return idM ? idM.index : -1;
      })() : -1;
      if (beforeParenIdx >= 0) {
        const beforeArgs = prefix.slice(0, beforeParenIdx).trimEnd();
        const assignM2 = beforeArgs.match(/(?:^|[;{}\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?:(?:async\s+)?function(?:\s*\*)?|async)?$/);
        if (assignM2) {
          callerName = assignM2[1];
          callerDeclStart = Math.max(scopeStart, outerCallable.start - 160) + (assignM2.index ?? 0);
        } else {
          const fnArgsM = beforeArgs.match(/(?:^|[^A-Za-z0-9_$.])(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)$/);
          if (fnArgsM) {
            callerName = fnArgsM[1];
            callerDeclStart = Math.max(scopeStart, outerCallable.start - 160) + (fnArgsM.index ?? 0);
          }
        }
      }
    }
    if (!callerName || exportedNames.has(callerName)) return false;
    const preSlice =
      liveMasked.slice(scopeStart, callerDeclStart) +
      liveMasked.slice(callerDeclStart, outerCallable.end).replace(/[^\r\n]/g, ' ') +
      liveMasked.slice(outerCallable.end, ovStart);
    const callerRe = new RegExp(String.raw`\b${escapeRegex(callerName)}\b`, 'g');
    for (const cm of preSlice.matchAll(callerRe)) {
      const absCall = scopeStart + cm.index;
      if (isIgnoredRef(preSlice, cm.index, callerName.length, absCall)) continue;
      if (isLiveBeforeOverwrite(absCall, scopeStart, scopeEnd, ovStart, liveMasked, depth + 1, false, visited)) return true;
    }
    return false;
  };

  const findOverwriteForCandidate = (c) => {
    if (c.kind !== 'method') {
      if (c.isFnDecl) {
        for (const ov of overwrites) {
          if (
            ov.isUnconditional &&
            ov.kind === 'fnDecl' &&
            ov.name === c.name &&
            ov.scope.start === c.scopeStart &&
            ov.scope.end === c.scopeEnd &&
            ov.start > c.declStart
          ) {
            return { shadowedAtHoist: true, ov };
          }
        }
        let earliest = null;
        for (const ov of overwrites) {
          if (
            ov.isUnconditional &&
            ov.kind === 'varAssign' &&
            ov.name === c.name &&
            ov.scope.start === c.scopeStart &&
            ov.scope.end === c.scopeEnd &&
            ov.start !== c.declStart
          ) {
            if (!earliest || ov.start < earliest.start) earliest = ov;
          }
        }
        if (earliest) {
          return {
            shadowedAtHoist: false,
            ov: earliest,
            liveStart: c.scopeStart,
            liveEnd: Math.max(c.scopeStart, earliest.isCallable ? earliest.start : earliest.end),
          };
        }
        return null;
      }
      let earliest = null;
      for (const ov of overwrites) {
        if (
          ov.isUnconditional &&
          ov.kind === 'varAssign' &&
          ov.name === c.name &&
          ov.scope.start === c.scopeStart &&
          ov.scope.end === c.scopeEnd &&
          ov.start > c.declStart
        ) {
          if (!earliest || ov.start < earliest.start) earliest = ov;
        }
      }
      if (earliest) {
        return {
          shadowedAtHoist: false,
          ov: earliest,
          liveStart: c.declEnd,
          liveEnd: Math.max(c.declEnd, earliest.isCallable ? earliest.start : earliest.end),
        };
      }
      return null;
    }
    if (c.containerKind === 'object' || c.containerKind === 'array') {
      const cPath = Array.isArray(c.propPath) ? c.propPath : c.propPath === null ? null : [c.propName];
      let earliest = null;
      for (const ov of overwrites) {
        if (!ov.isUnconditional || ov.scope.start !== c.scopeStart || ov.scope.end !== c.scopeEnd) continue;
        const isContainerReassign = ov.kind === 'varAssign' && ov.name === c.containerName && ov.start > c.containerStart;
        const isPropOverwrite =
          ov.kind === 'propAssign' &&
          ov.containerName === c.containerName &&
          ov.start > c.declStart &&
          cPath !== null &&
          ov.propPath.length <= cPath.length &&
          ov.propPath.every((seg, segIdx) => seg === cPath[segIdx]);
        if (isContainerReassign || isPropOverwrite) {
          if (!earliest || ov.start < earliest.start) earliest = ov;
        }
      }
      if (earliest) {
        return {
          shadowedAtHoist: false,
          ov: earliest,
          liveStart: c.containerEnd,
          liveEnd: Math.max(c.containerEnd, earliest.isCallable ? earliest.start : earliest.end),
        };
      }
    }
    return null;
  };

  const deadIndices = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    const maskedChars = masked.split('');
    for (const sp of deadCodeSpans) {
      const lo = Math.max(0, sp.startOffset);
      const hi = Math.min(maskedChars.length, sp.endOffset);
      for (let k = lo; k < hi; k++) {
        if (maskedChars[k] !== '\n' && maskedChars[k] !== '\r') maskedChars[k] = ' ';
      }
    }
    for (const deadIdx of deadIndices) {
      const dc = candidates[deadIdx];
      for (let k = dc.declStart; k < dc.declEnd; k++) {
        if (maskedChars[k] !== '\n' && maskedChars[k] !== '\r') maskedChars[k] = ' ';
      }
    }
    const liveMasked = maskedChars.join('');

    for (let idx = 0; idx < candidates.length; idx++) {
      if (deadIndices.has(idx)) continue;
      const c = candidates[idx];
      if (!c.name) {
        deadIndices.add(idx);
        changed = true;
        continue;
      }
      if (c.kind !== 'method') {
        if (exportedNames.has(c.name)) continue;
        const ovInfo = findOverwriteForCandidate(c);
        if (ovInfo && ovInfo.shadowedAtHoist) {
          deadIndices.add(idx);
          changed = true;
          continue;
        }
        const winStart = ovInfo ? ovInfo.liveStart : c.scopeStart;
        const winEnd = ovInfo ? ovInfo.liveEnd : c.scopeEnd;
        const rawSlice = liveMasked.slice(winStart, winEnd);
        const maskLo = Math.max(0, c.declStart - winStart);
        const maskHi = Math.min(rawSlice.length, Math.max(maskLo, c.declEnd - winStart));
        const outside =
          rawSlice.slice(0, maskLo) +
          rawSlice.slice(maskLo, maskHi).replace(/[^\r\n]/g, ' ') +
          rawSlice.slice(maskHi);
        const idRe = new RegExp(String.raw`\b${escapeRegex(c.name)}\b`, 'g');
        let referenced = false;
        for (const m of outside.matchAll(idRe)) {
          const absRef = winStart + m.index;
          if (isIgnoredRef(outside, m.index, c.name.length, absRef)) continue;
          if (ovInfo && !isLiveBeforeOverwrite(absRef, c.scopeStart, c.scopeEnd, ovInfo.ov.start, liveMasked)) continue;
          referenced = true;
          break;
        }
        if (!referenced) {
          deadIndices.add(idx);
          changed = true;
        }
        continue;
      }

      if (exportedNames.has(c.containerName)) continue;
      const ovInfo = findOverwriteForCandidate(c);
      const winStart = ovInfo ? ovInfo.liveStart : c.scopeStart;
      const winEnd = ovInfo ? ovInfo.liveEnd : c.scopeEnd;
      const rawContainerSlice = liveMasked.slice(winStart, winEnd);
      const cMaskLo = Math.max(0, c.containerStart - winStart);
      const cMaskHi = Math.min(rawContainerSlice.length, Math.max(cMaskLo, c.containerEnd - winStart));
      const outsideContainer =
        rawContainerSlice.slice(0, cMaskLo) +
        rawContainerSlice.slice(cMaskLo, cMaskHi).replace(/[^\r\n]/g, ' ') +
        rawContainerSlice.slice(cMaskHi);

      let referenced = false;
      let containerHasLiveExternalRef = false;
      if (c.containerKind === 'object' || c.containerKind === 'array') {
        const use = inspectMemberOrEscapeUse(
          outsideContainer,
          winStart,
          c.containerName,
          c.propPath !== undefined ? c.propPath : c.propName,
          c.containerKind,
          ovInfo ? (absPos) => isLiveBeforeOverwrite(absPos, c.scopeStart, c.scopeEnd, ovInfo.ov.start, liveMasked, 0, true) : null,
        );
        containerHasLiveExternalRef = use.anyExternalRef;
        if (use.propUsed || use.escaped) referenced = true;
      } else {
        const inspectClassRefSlice = (sliceStr, sliceBaseOffset, sliceMaxLimit, allowInstBind) => {
          const idRe = new RegExp(String.raw`\b${escapeRegex(c.containerName)}\b`, 'g');
          for (const m of sliceStr.matchAll(idRe)) {
            const pos = m.index;
            const absPos = sliceBaseOffset + pos;
            if (isIgnoredRef(sliceStr, pos, c.containerName.length, absPos)) continue;
            const beforeStr = sliceStr.slice(Math.max(0, pos - 32), pos).trimEnd();
            if (/\bnew$/.test(beforeStr) && (beforeStr.length === 3 || !/[A-Za-z0-9_$.]/.test(beforeStr[beforeStr.length - 4]))) {
              containerHasLiveExternalRef = true;
              if (c.isConstructor) { referenced = true; break; }
              let afterName = pos + c.containerName.length;
              while (afterName < sliceStr.length && /\s/.test(sliceStr[afterName])) afterName++;
              let afterInst = afterName;
              if (sliceStr[afterName] === '(') {
                const bal = readBalancedParens(s, sliceBaseOffset + afterName);
                if (bal) afterInst = bal.endIdx + 1 - sliceBaseOffset;
              }
              let afterInstWs = afterInst;
              while (afterInstWs < sliceStr.length && /\s/.test(sliceStr[afterInstWs])) afterInstWs++;
              const rawNewMatch = sliceStr.slice(0, pos).match(/\bnew\s*$/);
              const rawNewStart = rawNewMatch ? rawNewMatch.index : pos;
              const { outerStart: newStartPos, outerEnd: unwrappedAfterInstWs } = unwrapNewExprGroupingParens(
                sliceStr,
                rawNewStart,
                afterInstWs,
              );
              afterInstWs = unwrappedAfterInstWs;
              const nextCh = sliceStr[afterInstWs] || '';
              const instAcc = readClassMemberAccessProp(sliceStr, sliceBaseOffset, afterInstWs, sliceMaxLimit);
              if (instAcc) {
                if (instAcc.known && isDiscardedNonEscapingRef(sliceStr, newStartPos, instAcc.endIdx)) continue;
                if (!instAcc.known) {
                  if (!c.isStatic) { referenced = true; break; }
                  continue;
                }
                if (instAcc.propName === c.propName && !c.isStatic) { referenced = true; break; }
                continue;
              }
              const matchingInst = allowInstBind
                ? instanceBindings.find((ib) => ib.className === c.containerName && absPos >= ib.declStart && absPos <= ib.declEnd)
                : null;
              if (matchingInst) {
                if (!c.isStatic) {
                  const instOutside =
                    liveMasked.slice(matchingInst.scope.start, matchingInst.declStart) +
                    liveMasked.slice(matchingInst.declStart, matchingInst.declEnd).replace(/[^\r\n]/g, ' ') +
                    liveMasked.slice(matchingInst.declEnd, matchingInst.scope.end);
                  const instUse = inspectMemberOrEscapeUse(instOutside, matchingInst.scope.start, matchingInst.varName, c.propName);
                  if (instUse.propUsed || instUse.escaped) { referenced = true; break; }
                }
                continue;
              }
              const beforeNewSlice = sliceStr.slice(0, newStartPos).trimEnd();
              const prevNewCh = beforeNewSlice ? beforeNewSlice[beforeNewSlice.length - 1] : '';
              const isDiscardedStmt =
                (!beforeNewSlice || prevNewCh === ';' || prevNewCh === '{' || prevNewCh === '}') &&
                (nextCh === '' || nextCh === ';' || nextCh === '}');
              if (!isDiscardedStmt && !c.isStatic) { referenced = true; break; }
              continue;
            }
            let nextIdx = pos + c.containerName.length;
            while (nextIdx < sliceStr.length && /\s/.test(sliceStr[nextIdx])) nextIdx++;
            const clsAcc = readClassMemberAccessProp(sliceStr, sliceBaseOffset, nextIdx, sliceMaxLimit);
            if (clsAcc) {
              if (clsAcc.known && isDiscardedNonEscapingRef(sliceStr, pos, clsAcc.endIdx)) continue;
              containerHasLiveExternalRef = true;
              if (!clsAcc.known) { referenced = true; break; }
              if (clsAcc.propName === c.propName && c.isStatic) { referenced = true; break; }
              if (!c.isStatic && clsAcc.propName === 'prototype') { referenced = true; break; }
              continue;
            }
            containerHasLiveExternalRef = true;
            referenced = true;
            break;
          }
        };
        inspectClassRefSlice(outsideContainer, c.scopeStart, c.scopeEnd, true);
      }

      if (!referenced && containerHasLiveExternalRef) {
        const containerSelfSlice =
          liveMasked.slice(c.containerStart, c.declStart) +
          liveMasked.slice(c.declStart, c.declEnd).replace(/[^\r\n]/g, ' ') +
          liveMasked.slice(c.declEnd, c.containerEnd);
        if (c.containerKind === 'class') {
          const idRe = new RegExp(String.raw`\b${escapeRegex(c.containerName)}\b`, 'g');
          for (const m of containerSelfSlice.matchAll(idRe)) {
            const pos = m.index;
            const absPos = c.containerStart + pos;
            if (isIgnoredRef(containerSelfSlice, pos, c.containerName.length, absPos)) continue;
            const beforeStr = containerSelfSlice.slice(Math.max(0, pos - 32), pos).trimEnd();
            if (/\bnew$/.test(beforeStr) && (beforeStr.length === 3 || !/[A-Za-z0-9_$.]/.test(beforeStr[beforeStr.length - 4]))) {
              if (c.isConstructor) { referenced = true; break; }
              let afterName = pos + c.containerName.length;
              while (afterName < containerSelfSlice.length && /\s/.test(containerSelfSlice[afterName])) afterName++;
              let afterInst = afterName;
              if (containerSelfSlice[afterName] === '(') {
                const bal = readBalancedParens(s, c.containerStart + afterName);
                if (bal) afterInst = bal.endIdx + 1 - c.containerStart;
              }
              let afterInstWs = afterInst;
              while (afterInstWs < containerSelfSlice.length && /\s/.test(containerSelfSlice[afterInstWs])) afterInstWs++;
              const rawNewMatch = containerSelfSlice.slice(0, pos).match(/\bnew\s*$/);
              const rawNewStart = rawNewMatch ? rawNewMatch.index : pos;
              const { outerStart: newStartPos, outerEnd: unwrappedAfterInstWs } = unwrapNewExprGroupingParens(
                containerSelfSlice,
                rawNewStart,
                afterInstWs,
              );
              afterInstWs = unwrappedAfterInstWs;
              const nextCh = containerSelfSlice[afterInstWs] || '';
              const instAcc = readClassMemberAccessProp(containerSelfSlice, c.containerStart, afterInstWs, c.containerEnd);
              if (instAcc) {
                if (instAcc.known && isDiscardedNonEscapingRef(containerSelfSlice, newStartPos, instAcc.endIdx)) continue;
                if (!instAcc.known) {
                  if (!c.isStatic) { referenced = true; break; }
                  continue;
                }
                if (instAcc.propName === c.propName && !c.isStatic) { referenced = true; break; }
                continue;
              }
              const matchingInst = instanceBindings.find(
                (ib) => ib.className === c.containerName && absPos >= ib.declStart && absPos <= ib.declEnd,
              );
              if (matchingInst) {
                if (!c.isStatic) {
                  const instOutside =
                    liveMasked.slice(matchingInst.scope.start, matchingInst.declStart) +
                    liveMasked.slice(matchingInst.declStart, matchingInst.declEnd).replace(/[^\r\n]/g, ' ') +
                    liveMasked.slice(matchingInst.declEnd, matchingInst.scope.end);
                  const instUse = inspectMemberOrEscapeUse(instOutside, matchingInst.scope.start, matchingInst.varName, c.propName);
                  if (instUse.propUsed || instUse.escaped) { referenced = true; break; }
                }
                continue;
              }
              const beforeNewSlice = containerSelfSlice.slice(0, newStartPos).trimEnd();
              const prevNewCh = beforeNewSlice ? beforeNewSlice[beforeNewSlice.length - 1] : '';
              const isDiscardedStmt =
                (!beforeNewSlice || prevNewCh === ';' || prevNewCh === '{' || prevNewCh === '}') &&
                (nextCh === '' || nextCh === ';' || nextCh === '}');
              if (!isDiscardedStmt && !c.isStatic) { referenced = true; break; }
              continue;
            }
            let nextIdx = pos + c.containerName.length;
            while (nextIdx < containerSelfSlice.length && /\s/.test(containerSelfSlice[nextIdx])) nextIdx++;
            const clsAcc = readClassMemberAccessProp(containerSelfSlice, c.containerStart, nextIdx, c.containerEnd);
            if (clsAcc) {
              if (clsAcc.known && isDiscardedNonEscapingRef(containerSelfSlice, pos, clsAcc.endIdx)) continue;
              if (!clsAcc.known) { referenced = true; break; }
              if (clsAcc.propName === c.propName && c.isStatic) { referenced = true; break; }
              if (!c.isStatic && clsAcc.propName === 'prototype') { referenced = true; break; }
              continue;
            }
            referenced = true;
            break;
          }
          if (!referenced) {
            for (const tm of containerSelfSlice.matchAll(/\bthis\b/g)) {
              const absThis = c.containerStart + tm.index;
              if (isThisInStaticClassContext(c.containerStart, absThis) !== c.isStatic) continue;
              let afterThis = tm.index + 4;
              while (afterThis < containerSelfSlice.length && /\s/.test(containerSelfSlice[afterThis])) afterThis++;
              const thisAcc = readClassMemberAccessProp(containerSelfSlice, c.containerStart, afterThis, c.containerEnd);
              if (thisAcc) {
                if (thisAcc.known && isDiscardedNonEscapingRef(containerSelfSlice, tm.index, thisAcc.endIdx)) continue;
                if (!thisAcc.known || thisAcc.propName === c.propName) {
                  referenced = true;
                  break;
                }
              }
            }
          }
        } else {
          for (const tm of containerSelfSlice.matchAll(/\bthis\b/g)) {
            let afterThis = tm.index + 4;
            while (afterThis < containerSelfSlice.length && /\s/.test(containerSelfSlice[afterThis])) afterThis++;
            const thisAcc = readClassMemberAccessProp(containerSelfSlice, c.containerStart, afterThis, c.containerEnd);
            if (thisAcc) {
              if (thisAcc.known && isDiscardedNonEscapingRef(containerSelfSlice, tm.index, thisAcc.endIdx)) continue;
              if (!thisAcc.known || thisAcc.propName === c.propName) {
                referenced = true;
                break;
              }
            }
          }
        }
      } else if (!referenced && c.containerKind === 'class') {
        const staticBlocks = classStaticBlocks.filter((sb) => sb.containerStart === c.containerStart);
        if (staticBlocks.length > 0) {
          const visitedDecls = new Set();
          const spanQueue = staticBlocks.map((sb) => ({ start: sb.start, end: sb.end, isStaticSpan: true }));
          const staticMembersByProp = new Map();
          const instanceMembersByProp = new Map();
          for (let mIdx = 0; mIdx < candidates.length; mIdx++) {
            if (deadIndices.has(mIdx)) continue;
            const mc = candidates[mIdx];
            if (mc.containerKind === 'class' && mc.containerStart === c.containerStart) {
              const targetMap = mc.isStatic ? staticMembersByProp : instanceMembersByProp;
              if (!targetMap.has(mc.propName)) targetMap.set(mc.propName, []);
              targetMap.get(mc.propName).push(mc);
            }
          }
          const enqueueStaticProp = (propName) => {
            const list = staticMembersByProp.get(propName);
            if (!list) return;
            for (const mc of list) {
              if (mc.declStart === c.declStart || visitedDecls.has(mc.declStart)) continue;
              visitedDecls.add(mc.declStart);
              spanQueue.push({ start: mc.declStart, end: mc.declEnd, isStaticSpan: true });
            }
          };
          const enqueueInstanceProp = (propName) => {
            const list = instanceMembersByProp.get(propName);
            if (!list) return;
            for (const mc of list) {
              if (mc.declStart === c.declStart || visitedDecls.has(mc.declStart)) continue;
              visitedDecls.add(mc.declStart);
              spanQueue.push({ start: mc.declStart, end: mc.declEnd, isStaticSpan: false });
            }
          };

          const idRe = new RegExp(String.raw`\b${escapeRegex(c.containerName)}\b`, 'g');
          while (spanQueue.length > 0 && !referenced) {
            const sp = spanQueue.shift();
            const spanStr = liveMasked.slice(sp.start, sp.end);
            for (const m of spanStr.matchAll(idRe)) {
              const pos = m.index;
              const absPos = sp.start + pos;
              if (isIgnoredRef(spanStr, pos, c.containerName.length, absPos)) continue;
              const beforeStr = spanStr.slice(Math.max(0, pos - 32), pos).trimEnd();
              if (/\bnew$/.test(beforeStr) && (beforeStr.length === 3 || !/[A-Za-z0-9_$.]/.test(beforeStr[beforeStr.length - 4]))) {
                if (c.isConstructor) { referenced = true; break; }
                enqueueInstanceProp('constructor');
                let afterName = pos + c.containerName.length;
                while (afterName < spanStr.length && /\s/.test(spanStr[afterName])) afterName++;
                let afterInst = afterName;
                if (spanStr[afterName] === '(') {
                  const bal = readBalancedParens(s, sp.start + afterName);
                  if (bal) afterInst = bal.endIdx + 1 - sp.start;
                }
                let afterInstWs = afterInst;
                while (afterInstWs < spanStr.length && /\s/.test(spanStr[afterInstWs])) afterInstWs++;
                const rawNewMatch = spanStr.slice(0, pos).match(/\bnew\s*$/);
                const rawNewStart = rawNewMatch ? rawNewMatch.index : pos;
                const { outerStart: newStartPos, outerEnd: unwrappedAfterInstWs } = unwrapNewExprGroupingParens(
                  spanStr,
                  rawNewStart,
                  afterInstWs,
                );
                afterInstWs = unwrappedAfterInstWs;
                const nextCh = spanStr[afterInstWs] || '';
                const instAcc = readClassMemberAccessProp(spanStr, sp.start, afterInstWs, sp.end);
                if (instAcc) {
                  if (instAcc.known && isDiscardedNonEscapingRef(spanStr, newStartPos, instAcc.endIdx)) continue;
                  if (!instAcc.known) {
                    if (!c.isStatic) { referenced = true; break; }
                    continue;
                  }
                  if (instAcc.propName === c.propName && !c.isStatic) { referenced = true; break; }
                  enqueueInstanceProp(instAcc.propName);
                  continue;
                }
                const matchingInst = instanceBindings.find(
                  (ib) => ib.className === c.containerName && absPos >= ib.declStart && absPos <= ib.declEnd,
                );
                if (matchingInst) {
                  const instOutside =
                    liveMasked.slice(matchingInst.scope.start, matchingInst.declStart) +
                    liveMasked.slice(matchingInst.declStart, matchingInst.declEnd).replace(/[^\r\n]/g, ' ') +
                    liveMasked.slice(matchingInst.declEnd, matchingInst.scope.end);
                  if (!c.isStatic) {
                    const instUse = inspectMemberOrEscapeUse(instOutside, matchingInst.scope.start, matchingInst.varName, c.propName);
                    if (instUse.propUsed || instUse.escaped) { referenced = true; break; }
                  }
                  for (const instProp of instanceMembersByProp.keys()) {
                    const pUse = inspectMemberOrEscapeUse(instOutside, matchingInst.scope.start, matchingInst.varName, instProp);
                    if (pUse.propUsed || pUse.escaped) enqueueInstanceProp(instProp);
                  }
                  continue;
                }
                const beforeNewSlice = spanStr.slice(0, newStartPos).trimEnd();
                const prevNewCh = beforeNewSlice ? beforeNewSlice[beforeNewSlice.length - 1] : '';
                const isDiscardedStmt =
                  (!beforeNewSlice || prevNewCh === ';' || prevNewCh === '{' || prevNewCh === '}') &&
                  (nextCh === '' || nextCh === ';' || nextCh === '}');
                if (!isDiscardedStmt && !c.isStatic) { referenced = true; break; }
                continue;
              }
              let nextIdx = pos + c.containerName.length;
              while (nextIdx < spanStr.length && /\s/.test(spanStr[nextIdx])) nextIdx++;
              const clsAcc = readClassMemberAccessProp(spanStr, sp.start, nextIdx, sp.end);
              if (clsAcc) {
                if (clsAcc.known && isDiscardedNonEscapingRef(spanStr, pos, clsAcc.endIdx)) continue;
                if (!clsAcc.known) { referenced = true; break; }
                if (clsAcc.propName === c.propName && c.isStatic) { referenced = true; break; }
                if (!c.isStatic && clsAcc.propName === 'prototype') { referenced = true; break; }
                enqueueStaticProp(clsAcc.propName);
                continue;
              }
              referenced = true;
              break;
            }
            if (referenced) break;
            for (const tm of spanStr.matchAll(/\bthis\b/g)) {
              const absThis = sp.start + tm.index;
              if (isThisInStaticClassContext(c.containerStart, absThis) !== sp.isStaticSpan) continue;
              let afterThis = tm.index + 4;
              while (afterThis < spanStr.length && /\s/.test(spanStr[afterThis])) afterThis++;
              const thisAcc = readClassMemberAccessProp(spanStr, sp.start, afterThis, sp.end);
              if (thisAcc) {
                if (thisAcc.known && isDiscardedNonEscapingRef(spanStr, tm.index, thisAcc.endIdx)) continue;
                if (!thisAcc.known) {
                  if (c.isStatic === sp.isStaticSpan) { referenced = true; break; }
                  continue;
                }
                if (c.isStatic === sp.isStaticSpan && thisAcc.propName === c.propName) { referenced = true; break; }
                if (sp.isStaticSpan) enqueueStaticProp(thisAcc.propName);
                else enqueueInstanceProp(thisAcc.propName);
              } else if (c.isStatic === sp.isStaticSpan && !isDiscardedNonEscapingRef(spanStr, tm.index, tm.index + 4)) {
                referenced = true;
                break;
              }
            }
          }
        }
      }

      if (!referenced) {
        deadIndices.add(idx);
        changed = true;
      }
    }
  }

  if (deadIndices.size === 0) return s;
  const outChars = s.split('');
  for (const deadIdx of deadIndices) {
    const dc = candidates[deadIdx];
    for (let k = dc.declStart; k < dc.declEnd; k++) {
      if (outChars[k] !== '\n' && outChars[k] !== '\r') outChars[k] = ' ';
    }
  }
  return outChars.join('');
}

function hasRealGuardEnforcement(cleanedText) {
  const strippedFull = maskJsStringsSimple(stripUncalledLocalFunctionsForGuard(cleanedText));
  const rawTrim = strippedFull.trimStart();
  const looksLikeSingleFn =
    /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function(?:\s*\*)?\b/.test(rawTrim) ||
    /^(?:export\s+(?:default\s+)?)?(?:(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*)?(?:async\s+)?(?:\(|[A-Za-z_$][\w$]*\s*=>)/.test(rawTrim);
  const extracted = looksLikeSingleFn ? extractFunctionBodyText(strippedFull) : null;
  let paramHeaderLive = '';
  if (extracted) {
    const firstParen = strippedFull.indexOf('(');
    if (firstParen >= 0) {
      const pBal = readBalancedParens(strippedFull, firstParen);
      if (pBal) {
        paramHeaderLive = maskJsStringsSimple(strippedFull.slice(firstParen + 1, pBal.endIdx));
      }
    }
  }
  const effectiveRaw = extracted ? extracted.body : strippedFull;
  const deadExprSpans = findDeadShortCircuitOrTernarySpansForGuard(effectiveRaw);
  let effectiveLive = effectiveRaw;
  if (deadExprSpans.length > 0) {
    const chars = effectiveRaw.split('');
    for (const sp of deadExprSpans) {
      const lo = Math.max(0, sp.startOffset);
      const hi = Math.min(chars.length, sp.endOffset);
      for (let k = lo; k < hi; k++) {
        if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
      }
    }
    effectiveLive = chars.join('');
  }
  const masked = maskJsStringsSimple(effectiveLive);
  const hasEnforcingEffects = (txt) =>
    /(?:^|[^A-Za-z0-9_$.])throw(?![A-Za-z0-9_$])/.test(txt) ||
    /\b(?:res|reply|response)\s*\.\s*(?:status|code|sendStatus|writeHead)\s*\(\s*[45]\d\d\b/i.test(txt) ||
    /\b(?:res|reply|response|ctx)\s*\.\s*(?:status|statusCode)\s*=\s*[45]\d\d\b/i.test(txt) ||
    /\breturn\s+(?:new\s+Response|Response\.json|NextResponse\.json)\b[\s\S]*?\bstatus\s*:\s*[45]\d\d\b/i.test(txt) ||
    /\b(?:next|reject)\s*\(\s*(?!(?:null|undefined)\s*\))[^)\s]/.test(txt) ||
    /\b(?:abort|deny|forbid)\s*\(/i.test(txt) ||
    /\bprocess\.exit\s*\(\s*[1-9]\d*\s*\)/.test(txt);
  if (
    hasEnforcingEffects(masked) ||
    (paramHeaderLive && hasEnforcingEffects(paramHeaderLive)) ||
    /\breturn\s+(?:false\b|!1\b)/.test(masked) ||
    hasReturnedBooleanGuardExpr(masked)
  ) {
    return true;
  }
  const deadAllSpans = findDeadAndUnreachableSpansForGuard(effectiveLive);
  let liveForHelpers = masked;
  if (deadAllSpans.length > 0) {
    const chars = masked.split('');
    for (const sp of deadAllSpans) {
      const lo = Math.max(0, sp.startOffset);
      const hi = Math.min(chars.length, sp.endOffset);
      for (let k = lo; k < hi; k++) {
        if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
      }
    }
    liveForHelpers = chars.join('');
  }
  const bodyToScan = extracted
    ? liveForHelpers + (paramHeaderLive ? '\n' + paramHeaderLive : '')
    : liveForHelpers.replace(/\b(?:async\s+)?function(?:\s*\*)?\s+[A-Za-z_$][\w$]*\s*\(/g, ' ');
  for (const m of bodyToScan.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (!isExternalGuardHelperName(m[1])) continue;
    const openIdx = m.index + m[0].length - 1;
    const bal = readBalancedParens(bodyToScan, openIdx);
    if (bal && /^\s*\{/.test(bodyToScan.slice(bal.endIdx + 1))) continue;
    return true;
  }
  return false;
}
const TRUTHY_NUM_LITERAL_SRC = String.raw`[+-]?(?:0[xX][0-9a-fA-F_]*[1-9a-fA-F][0-9a-fA-F_]*|0[bB][01_]*1[01_]*|0[oO][0-7_]*[1-7][0-7_]*|[1-9][\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?|0?\.(?:0*[1-9][\d_]*)(?:[eE][+-]?\d+)?)`;
const TRUTHY_STR_LITERAL_SRC = String.raw`'(?:\\.|[^'\\])+'|"(?:\\.|[^"\\])+"|` + '`(?:\\\\.|[^`$\\\\])+`';
const TRUTHY_CONST_ARG_SRC = String.raw`(?:true|!0|!false|!!1|!!true|${TRUTHY_NUM_LITERAL_SRC}|${TRUTHY_STR_LITERAL_SRC}|\[\s*\]|\{\s*\})`;
const TRUTHY_BARE_VAL_SRC = String.raw`(?:true|!0|!false|!!1|!!true|${TRUTHY_NUM_LITERAL_SRC}|${TRUTHY_STR_LITERAL_SRC}|\[\s*\]|\{\s*\}|Boolean\s*\(\s*${TRUTHY_CONST_ARG_SRC}\s*\))`;
const TRUTHY_RETURN_VAL_SRC = String.raw`(?:${TRUTHY_BARE_VAL_SRC}|\(\s*${TRUTHY_BARE_VAL_SRC}\s*\)|\(\s*\(\s*${TRUTHY_BARE_VAL_SRC}\s*\)\s*\))`;
const TRUTHY_ARROW_BARE_SRC = String.raw`(?:true|!0|!false|!!1|!!true|${TRUTHY_NUM_LITERAL_SRC}|${TRUTHY_STR_LITERAL_SRC}|\[\s*\]|Boolean\s*\(\s*${TRUTHY_CONST_ARG_SRC}\s*\))`;
const TRUTHY_ARROW_EXPR_SRC = String.raw`(?:${TRUTHY_ARROW_BARE_SRC}|\(\s*${TRUTHY_RETURN_VAL_SRC}\s*\))`;
const UNCONDITIONAL_ALLOW_RE = new RegExp(
  String.raw`\breturn\s+${TRUTHY_RETURN_VAL_SRC}(?:\s*;|\s*$|\s*\})|=>\s*(?:\{\s*return\s+${TRUTHY_RETURN_VAL_SRC}\s*;?\s*\}|${TRUTHY_ARROW_EXPR_SRC}(?:\s*;|\s*$|\s*\}))`,
);
const CONST_ATOM_SRC = String.raw`(?:(?:typeof|void)\s+|!+\s*)*(?:true|false|null|undefined|NaN|Infinity|0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?|'[^']*'|"[^"]*")`;
const CONST_CMP_RE = new RegExp(
  String.raw`(^|[=(!?,:&|\s])(${CONST_ATOM_SRC}\s*(?:===|!==|==|!=)\s*${CONST_ATOM_SRC})(?=$|[);,:\s&|])`,
  'g',
);

function isConstantOnlyExpr(expr) {
  const s = String(expr || '').trim();
  if (!s) return false;
  const withoutLiterals = s
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`$\\])*`/g, ' ')
    .replace(/\b(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+)?)\b/g, ' ')
    .replace(/\b(?:true|false|null|undefined|NaN|Infinity|Boolean|typeof|void)\b/g, ' ');
  return !/[A-Za-z_$]/.test(withoutLiterals);
}

function parseBranchStatement(str, startIdx) {
  let pos = startIdx;
  while (pos < str.length && /\s/.test(str[pos])) pos++;
  if (pos >= str.length) return null;

  if (str[pos] === '{') {
    const brace = readBalancedBraces(str, pos);
    if (!brace) return null;
    return { isBlock: true, inner: brace.content, raw: str.slice(pos, brace.endIdx + 1), endIdx: brace.endIdx + 1 };
  }

  const ifMatch = str.slice(pos).match(/^if\s*\(/);
  if (ifMatch && (pos === 0 || !/[A-Za-z0-9_$.]/.test(str[pos - 1]))) {
    const cond = readBalancedParens(str, pos + ifMatch[0].length - 1);
    if (cond) {
      const cons = parseBranchStatement(str, cond.endIdx + 1);
      if (cons) {
        let endIdx = cons.endIdx;
        const afterCons = str.slice(cons.endIdx);
        const elseMatch = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
        if (elseMatch) {
          const elseCons = parseBranchStatement(str, cons.endIdx + elseMatch[0].length);
          if (elseCons) endIdx = elseCons.endIdx;
        }
        return { isBlock: false, inner: str.slice(pos, endIdx), raw: str.slice(pos, endIdx), endIdx };
      }
    }
  }

  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  for (let i = pos; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        return { isBlock: false, inner: str.slice(pos, i), raw: str.slice(pos, i), endIdx: i };
      }
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ';') {
        return { isBlock: false, inner: str.slice(pos, i + 1), raw: str.slice(pos, i + 1), endIdx: i + 1 };
      }
      if (ch === '\n') {
        const beforeNl = str.slice(pos, i).trimEnd();
        if (beforeNl && !/[.+\-*/([,?:&|=!]$/.test(beforeNl)) {
          return { isBlock: false, inner: str.slice(pos, i), raw: str.slice(pos, i), endIdx: i };
        }
      }
    }
  }
  return { isBlock: false, inner: str.slice(pos), raw: str.slice(pos), endIdx: str.length };
}

function neutralizeThrowStatements(text) {
  const s = String(text || '');
  let out = '';
  let i = 0;
  let quote = null;

  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) {
        out += s[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(s[i - 1]);
    if (isBoundary && /^throw(?![A-Za-z0-9_$])/.test(s.slice(i))) {
      let j = i + 5;
      let p = 0;
      let b = 0;
      let c = 0;
      let q = null;
      let endedWithSemi = false;
      while (j < s.length) {
        const cj = s[j];
        if (q) {
          if (cj === '\\' && j + 1 < s.length) { j += 2; continue; }
          if (cj === q) q = null;
          j++;
          continue;
        }
        if (cj === "'" || cj === '"' || cj === '`') { q = cj; j++; continue; }
        if (cj === '(') p++;
        else if (cj === ')') p = Math.max(0, p - 1);
        else if (cj === '[') b++;
        else if (cj === ']') b = Math.max(0, b - 1);
        else if (cj === '{') c++;
        else if (cj === '}') {
          if (p === 0 && b === 0 && c === 0) break;
          c = Math.max(0, c - 1);
        } else if (p === 0 && b === 0 && c === 0) {
          if (cj === ';') {
            endedWithSemi = true;
            j++;
            break;
          }
          if (cj === '\n') {
            const prev = s.slice(i + 5, j).trimEnd();
            if (prev && !/[.+\-*/([,?:&|=!]$/.test(prev)) {
              break;
            }
          }
        }
        j++;
      }
      out += endedWithSemi ? '; ' : ' ';
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isNonSwallowingCatchBody(catchText) {
  const cleaned = String(catchText || '').trim();
  if (!cleaned) return false;
  if (/(?:^|[^A-Za-z0-9_$.])throw(?![A-Za-z0-9_$])/.test(cleaned)) return true;
  if (hasUnconditionalAllowInLines([cleaned])) return false;
  if (/\breturn\s+(?:false\b|!1\b|Boolean\s*\(\s*false\s*\))/.test(cleaned)) return true;
  if (/\b(?:res|reply|response)\s*\.\s*(?:status|code|sendStatus)\s*\(\s*[45]\d\d\b/i.test(cleaned)) return true;
  if (/\breturn\s+(?:new\s+Response|Response\.json|NextResponse\.json)\b[\s\S]*\bstatus\s*:\s*[45]\d\d\b/i.test(cleaned)) {
    return true;
  }
  if (/\b(?:next|reject)\s*\(\s*[^)\s]/.test(cleaned)) return true;
  if (/\b(?:abort|deny|forbid)\s*\(/i.test(cleaned)) return true;
  if (/\bprocess\.exit\s*\(\s*[1-9]\d*\s*\)/.test(cleaned)) return true;
  for (const m of cleaned.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (isExternalGuardHelperName(m[1])) return true;
  }
  return false;
}

function hasSideEffectGuardEnforcement(text) {
  const s = maskJsStringsSimple(String(text || '').trim());
  if (!s) return false;
  if (/\b(?:res|reply|response)\s*\.\s*(?:status|code|sendStatus|writeHead)\s*\(\s*[45]\d\d\b/i.test(s)) return true;
  if (/\b(?:res|reply|response|ctx)\s*\.\s*(?:status|statusCode)\s*=\s*[45]\d\d\b/i.test(s)) return true;
  if (/\b(?:next|reject)\s*\(\s*(?!(?:null|undefined)\s*\))[^)\s]/.test(s)) return true;
  if (/\b(?:abort|deny|forbid)\s*\(/i.test(s)) return true;
  if (/\bprocess\.exit\s*\(\s*[1-9]\d*\s*\)/.test(s)) return true;
  for (const m of s.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (isExternalGuardHelperName(m[1])) return true;
  }
  return false;
}

function hasNonThrowGuardEnforcement(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/\breturn\b/.test(s)) return true;
  if (hasSideEffectGuardEnforcement(s)) return true;
  if (hasBooleanGuardExpr(s)) return true;
  return false;
}

function stripVacuousIfsAndConstComparisons(text) {
  let s = String(text || '');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(s[i - 1]);

    const tryM = isBoundary ? rest.match(/^try(?![A-Za-z0-9_$])\s*\{/) : null;
    if (tryM) {
      const tryBrace = readBalancedBraces(s, i + tryM[0].length - 1);
      if (tryBrace) {
        let cursor = tryBrace.endIdx + 1;
        let catchBrace = null;
        let finallyBrace = null;
        const afterTry = s.slice(cursor);
        const catchHeadM = afterTry.match(/^\s*catch(?![A-Za-z0-9_$])\s*/);
        if (catchHeadM) {
          let cPos = cursor + catchHeadM[0].length;
          if (s[cPos] === '(') {
            const catchParam = readBalancedParens(s, cPos);
            if (catchParam) {
              cPos = catchParam.endIdx + 1;
              while (cPos < s.length && /\s/.test(s[cPos])) cPos++;
            }
          }
          if (s[cPos] === '{') {
            catchBrace = readBalancedBraces(s, cPos);
            if (catchBrace) cursor = catchBrace.endIdx + 1;
          }
        }
        const afterCatch = s.slice(cursor);
        const finallyM = afterCatch.match(/^\s*finally(?![A-Za-z0-9_$])\s*\{/);
        if (finallyM) {
          finallyBrace = readBalancedBraces(s, cursor + finallyM[0].length - 1);
          if (finallyBrace) cursor = finallyBrace.endIdx + 1;
        }

        if (catchBrace || finallyBrace) {
          const strippedTry = stripVacuousIfsAndConstComparisons(tryBrace.content);
          const strippedCatch = catchBrace ? stripVacuousIfsAndConstComparisons(catchBrace.content) : null;
          const strippedFinally = finallyBrace ? stripVacuousIfsAndConstComparisons(finallyBrace.content) : '';
          const finallyHasUncondReturn = Boolean(
            finallyBrace && scanScopeForEarlyReturnBeforeGuard(strippedFinally, 0, strippedFinally.length, true),
          );
          if (finallyHasUncondReturn) {
            out += ` ${strippedFinally} `;
          } else if (catchBrace && !isNonSwallowingCatchBody(strippedCatch)) {
            const neutralizedTry = stripVacuousIfsAndConstComparisons(neutralizeThrowStatements(strippedTry));
            const keptTry = hasNonThrowGuardEnforcement(neutralizedTry) ? neutralizedTry : '';
            out += ` ${keptTry} ${strippedFinally} `;
          } else {
            out += ` try { ${strippedTry} }${strippedCatch !== null ? ` catch { ${strippedCatch} }` : ''}${finallyBrace ? ` finally { ${strippedFinally} }` : ''} `;
          }
          i = cursor;
          continue;
        }
      }
    }

    const doM = isBoundary ? rest.match(/^do(?![A-Za-z0-9_$])/) : null;
    if (doM) {
      const afterDo = s.slice(i + 2);
      if (/^(?:\s|\{)/.test(afterDo)) {
        const body = parseBranchStatement(s, i + 2);
        if (body) {
          const afterBody = s.slice(body.endIdx);
          const whileTailM = afterBody.match(/^\s*while\s*\(/);
          if (whileTailM) {
            const condBal = readBalancedParens(s, body.endIdx + whileTailM[0].length - 1);
            if (condBal) {
              const innerStripped = stripVacuousIfsAndConstComparisons(body.isBlock ? body.inner : body.raw);
              const condEv = evaluateConstantExpr(condBal.content);
              if (condEv.ok && !condEv.value) {
                out += ' ' + innerStripped + ' ';
              } else {
                out += ` do { ${innerStripped} } while (${condBal.content})`;
              }
              i = condBal.endIdx + 1;
              continue;
            }
          }
        }
      }
    }

    const whileM = isBoundary ? rest.match(/^while\s*\(/) : null;
    if (whileM) {
      const openIdx = i + whileM[0].length - 1;
      const balanced = readBalancedParens(s, openIdx);
      if (balanced) {
        const constEv = evaluateConstantExpr(balanced.content);
        if (constEv.ok && !constEv.value) {
          const body = parseBranchStatement(s, balanced.endIdx + 1);
          if (body) {
            out += ' ';
            i = body.endIdx;
            continue;
          }
        }
      }
    }

    const forM = isBoundary ? rest.match(/^for(?:\s+await)?\s*\(/) : null;
    if (forM) {
      const openIdx = i + forM[0].length - 1;
      const balanced = readBalancedParens(s, openIdx);
      if (balanced && isDeadForLoopHeaderForGuard(balanced.content)) {
        const body = parseBranchStatement(s, balanced.endIdx + 1);
        if (body) {
          out += ' ';
          i = body.endIdx;
          continue;
        }
      }
    }

    const switchM = isBoundary ? rest.match(/^switch\s*\(/) : null;
    if (switchM) {
      const parsedSw = parseSwitchStatement(s, i, switchM[0].length);
      if (parsedSw) {
        const discEv = evaluateConstantExpr(parsedSw.discExpr);
        if (discEv.ok) {
          const reachableBodies = getReachableConstSwitchBodies(parsedSw.clauses, discEv.value, evaluateConstantExpr);
          out += ' ' + reachableBodies.map((b) => stripVacuousIfsAndConstComparisons(b)).join(' ') + ' ';
          i = parsedSw.endIdx;
          continue;
        }
      }
    }

    const m = isBoundary ? rest.match(/^if\s*\(/) : null;
    if (m) {
      const openIdx = i + m[0].length - 1;
      const balanced = readBalancedParens(s, openIdx);
      if (balanced) {
        const afterParen = s.slice(balanced.endIdx + 1);
        const emptyBlockMatch = afterParen.match(/^\s*\{/);
        if (emptyBlockMatch) {
          const braceOpenIdx = balanced.endIdx + 1 + emptyBlockMatch[0].length - 1;
          const brace = readBalancedBraces(s, braceOpenIdx);
          if (brace && /^[\s;]*$/.test(brace.content)) {
            const afterBrace = s.slice(brace.endIdx + 1);
            if (!/^\s*else\b/.test(afterBrace)) {
              out += ' ';
              i = brace.endIdx + 1;
              continue;
            }
          }
        } else if (/^\s*;/.test(afterParen) && !/^\s*;\s*else\b/.test(afterParen)) {
          const semiIdx = balanced.endIdx + 1 + afterParen.indexOf(';');
          out += ' ';
          i = semiIdx + 1;
          continue;
        }
        const constEv = evaluateConstantExpr(balanced.content);
        if (constEv.ok) {
          const cons = parseBranchStatement(s, balanced.endIdx + 1);
          if (cons) {
            const afterCons = s.slice(cons.endIdx);
            const elseMatch = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
            if (!constEv.value) {
              out += ' ';
              if (elseMatch) {
                const elseBranch = parseBranchStatement(s, cons.endIdx + elseMatch[0].length);
                if (elseBranch) {
                  out += stripVacuousIfsAndConstComparisons(elseBranch.isBlock ? elseBranch.inner : elseBranch.raw) + ' ';
                  i = elseBranch.endIdx;
                  continue;
                }
                i = cons.endIdx + elseMatch[0].length;
                continue;
              }
              i = cons.endIdx;
              continue;
            }
            out += ' ' + stripVacuousIfsAndConstComparisons(cons.isBlock ? cons.inner : cons.raw) + ' ';
            if (elseMatch) {
              const elseBranch = parseBranchStatement(s, cons.endIdx + elseMatch[0].length);
              if (elseBranch) {
                i = elseBranch.endIdx;
                continue;
              }
            }
            i = cons.endIdx;
            continue;
          }
        }
        if (isConstantOnlyExpr(balanced.content)) {
          out += ' ';
          i = balanced.endIdx + 1;
          continue;
        }
      }
    }
    out += s[i];
    i++;
  }
  let prev;
  do {
    prev = out;
    out = out.replace(CONST_CMP_RE, '$1 ');
  } while (out !== prev);
  return out;
}

function hasRealGuardInLines(lines) {
  const joined = Array.isArray(lines) ? lines.join('\n') : String(lines || '');
  return hasRealGuardEnforcement(stripVacuousIfsAndConstComparisons(joined));
}

const UNKNOWN_CONST_VAL = Symbol('UNKNOWN_CONST_VAL');

function scanTemplateTokenEnd(s, startIdx) {
  let i = startIdx + 1;
  let hasInterpolation = false;
  while (i < s.length) {
    if (s[i] === '\\' && i + 1 < s.length) { i += 2; continue; }
    if (s[i] === '`') return { endIdx: i, hasInterpolation };
    if (s[i] === '$' && s[i + 1] === '{') {
      hasInterpolation = true;
      let depth = 1;
      let q = null;
      i += 2;
      while (i < s.length && depth > 0) {
        const c = s[i];
        if (q) {
          if (c === '\\') { i += 2; continue; }
          if (c === q) q = null;
          i++;
          continue;
        }
        if (c === '`') {
          const inner = scanTemplateTokenEnd(s, i);
          if (!inner) return null;
          i = inner.endIdx + 1;
          continue;
        }
        if (c === "'" || c === '"') { q = c; i++; continue; }
        if (c === '{') depth++;
        else if (c === '}') depth--;
        i++;
      }
      if (depth !== 0) return null;
      continue;
    }
    i++;
  }
  return null;
}

function scanRegexTokenEnd(s, slashIdx) {
  let inClass = false;
  let i = slashIdx + 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '[') { inClass = true; i++; continue; }
    if (ch === ']') { inClass = false; i++; continue; }
    if (ch === '/' && !inClass) {
      let end = i;
      while (end + 1 < s.length && /[a-zA-Z]/.test(s[end + 1])) end++;
      return end;
    }
    i++;
  }
  return -1;
}

function isRegexStartAfterToken(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'op') {
    return prevToken.value !== '++' && prevToken.value !== '--';
  }
  if (prevToken.type === 'kw') return true;
  if (prevToken.type === 'punct') {
    return '([{,;?:'.includes(prevToken.value);
  }
  return false;
}

function tokenizeConstExpr(expr) {
  const s = String(expr || '');
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++;
      continue;
    }
    const ch = s[i];
    if (ch === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      const close = s.indexOf('*/', i + 2);
      i = close >= 0 ? close + 2 : s.length;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      let val = '';
      i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === q) {
          closed = true;
          i++;
          break;
        }
        val += s[i];
        i++;
      }
      if (!closed) return null;
      tokens.push({ type: 'literal', value: val });
      continue;
    }
    if (ch === '`') {
      const tpl = scanTemplateTokenEnd(s, i);
      if (!tpl) return null;
      if (!tpl.hasInterpolation) {
        const raw = s.slice(i + 1, tpl.endIdx).replace(/\\(.)/g, '$1');
        tokens.push({ type: 'literal', value: raw });
      } else {
        tokens.push({ type: 'unknown', value: '`' });
      }
      i = tpl.endIdx + 1;
      continue;
    }
    if (ch === '/' && isRegexStartAfterToken(tokens[tokens.length - 1] || null)) {
      const reEnd = scanRegexTokenEnd(s, i);
      if (reEnd >= 0) {
        tokens.push({ type: 'unknown', value: '/' });
        i = reEnd + 1;
        continue;
      }
    }
    const three = s.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '>>>') {
      tokens.push({ type: 'op', value: three });
      i += 3;
      continue;
    }
    const two = s.slice(i, i + 2);
    if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' ||
      two === '&&' || two === '||' || two === '??' || two === '?.' ||
      two === '=>' || two === '**' || two === '<<' || two === '>>' ||
      two === '++' || two === '--' || two === '+=' || two === '-=' ||
      two === '*=' || two === '/='
    ) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if ('!~+-*/%<>=&|^'.includes(ch)) {
      tokens.push({ type: 'op', value: ch });
      i++;
      continue;
    }
    if ('()[]{},.;?:'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch });
      i++;
      continue;
    }
    const numM = s.slice(i).match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+)?)(n?)/);
    if (numM) {
      if (numM[1] === 'n') {
        tokens.push({ type: 'unknown', value: numM[0] });
      } else {
        const cleaned = numM[0].replace(/_/g, '');
        tokens.push({ type: 'literal', value: Number(cleaned) });
      }
      i += numM[0].length;
      continue;
    }
    const idM = s.slice(i).match(/^[A-Za-z_$][\w$]*/);
    if (idM) {
      const word = idM[0];
      i += word.length;
      if (word === 'true') tokens.push({ type: 'literal', value: true });
      else if (word === 'false') tokens.push({ type: 'literal', value: false });
      else if (word === 'null') tokens.push({ type: 'literal', value: null });
      else if (word === 'undefined') tokens.push({ type: 'literal', value: undefined });
      else if (word === 'NaN') tokens.push({ type: 'literal', value: Number.NaN });
      else if (word === 'Infinity') tokens.push({ type: 'literal', value: Number.POSITIVE_INFINITY });
      else if (word === 'typeof' || word === 'void' || word === 'Boolean' || word === 'new' || word === 'delete' || word === 'await' || word === 'in' || word === 'instanceof') {
        tokens.push({ type: 'kw', value: word });
      } else {
        tokens.push({ type: 'ident', value: word });
      }
      continue;
    }
    tokens.push({ type: 'unknown', value: ch });
    i++;
  }
  return tokens;
}

function evaluateConstantExpr(expr, bindings = null) {
  const tokens = tokenizeConstExpr(expr);
  if (!tokens || tokens.length === 0) return { ok: false };
  let pos = 0;

  const peek = () => tokens[pos] || null;
  const consume = () => tokens[pos++];

  function skipAtPrecedence(level) {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let tern = 0;
    while (pos < tokens.length) {
      const t = tokens[pos];
      if (t.type === 'punct') {
        if (t.value === '(') { paren++; pos++; continue; }
        if (t.value === ')') {
          if (paren === 0) break;
          paren--;
          pos++;
          continue;
        }
        if (t.value === '[') { bracket++; pos++; continue; }
        if (t.value === ']') {
          if (bracket === 0) break;
          bracket--;
          pos++;
          continue;
        }
        if (t.value === '{') { brace++; pos++; continue; }
        if (t.value === '}') {
          if (brace === 0) break;
          brace--;
          pos++;
          continue;
        }
        if ((t.value === ';' || t.value === ',') && paren === 0 && bracket === 0 && brace === 0) {
          break;
        }
        if (paren === 0 && bracket === 0 && brace === 0) {
          if (t.value === '?') {
            if (level === 'ternary_true' || level === 'ternary_false') tern++;
            else break;
          } else if (t.value === ':') {
            if (tern === 0) break;
            tern--;
          }
        }
        pos++;
        continue;
      }
      if (paren === 0 && bracket === 0 && brace === 0 && tern === 0 && t.type === 'op') {
        if (level === 'and' && (t.value === '&&' || t.value === '||' || t.value === '??')) break;
        if (level === 'or' && (t.value === '||' || t.value === '??')) break;
        if ((t.value === '=' || t.value === '=>') && level !== 'ternary_true' && level !== 'ternary_false') break;
      }
      pos++;
    }
  }

  function skipBalancedPair(openVal, closeVal) {
    let depth = 1;
    while (pos < tokens.length && depth > 0) {
      const t = consume();
      if (t.type === 'punct') {
        if (t.value === openVal) depth++;
        else if (t.value === closeVal) depth--;
      }
    }
    if (depth !== 0) throw new Error('unbalanced');
  }

  function parseTernary() {
    let cond = parseOr();
    if (peek()?.type === 'punct' && peek().value === '?') {
      consume();
      if (cond !== UNKNOWN_CONST_VAL) {
        if (Boolean(cond)) {
          const tVal = parseTernary();
          const colon = consume();
          if (!colon || colon.value !== ':') throw new Error('expected :');
          skipAtPrecedence('ternary_false');
          return tVal;
        }
        skipAtPrecedence('ternary_true');
        const colon = consume();
        if (!colon || colon.value !== ':') throw new Error('expected :');
        return parseTernary();
      }
      skipAtPrecedence('ternary_true');
      const colon = consume();
      if (!colon || colon.value !== ':') throw new Error('expected :');
      skipAtPrecedence('ternary_false');
      return UNKNOWN_CONST_VAL;
    }
    return cond;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && (peek().value === '||' || peek().value === '??')) {
      const op = consume().value;
      if (op === '||') {
        if (left !== UNKNOWN_CONST_VAL && Boolean(left)) {
          skipAtPrecedence('or');
        } else if (left !== UNKNOWN_CONST_VAL && !left) {
          left = parseAnd();
        } else {
          skipAtPrecedence('or');
          left = UNKNOWN_CONST_VAL;
        }
      } else {
        if (left !== UNKNOWN_CONST_VAL && left !== null && left !== undefined) {
          skipAtPrecedence('or');
        } else if (left === null || left === undefined) {
          left = parseAnd();
        } else {
          skipAtPrecedence('or');
          left = UNKNOWN_CONST_VAL;
        }
      }
    }
    return left;
  }

  function parseAnd() {
    let left = parseEq();
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume();
      if (left !== UNKNOWN_CONST_VAL && !left) {
        skipAtPrecedence('and');
      } else if (left !== UNKNOWN_CONST_VAL && Boolean(left)) {
        left = parseEq();
      } else {
        skipAtPrecedence('and');
        left = UNKNOWN_CONST_VAL;
      }
    }
    return left;
  }

  function parseEq() {
    let left = parseRel();
    while (peek()?.type === 'op' && (peek().value === '===' || peek().value === '!==' || peek().value === '==' || peek().value === '!=')) {
      const op = consume().value;
      const right = parseRel();
      if (left === UNKNOWN_CONST_VAL || right === UNKNOWN_CONST_VAL) {
        left = UNKNOWN_CONST_VAL;
      } else if (op === '===') left = left === right;
      else if (op === '!==') left = left !== right;
      else if (op === '==') left = left == right; // eslint-disable-line eqeqeq
      else left = left != right; // eslint-disable-line eqeqeq
    }
    return left;
  }

  function parseRel() {
    let left = parseAdd();
    while (
      (peek()?.type === 'op' && (peek().value === '<' || peek().value === '>' || peek().value === '<=' || peek().value === '>=')) ||
      (peek()?.type === 'kw' && (peek().value === 'in' || peek().value === 'instanceof'))
    ) {
      const v = consume().value;
      const right = parseAdd();
      if (left === UNKNOWN_CONST_VAL || right === UNKNOWN_CONST_VAL || v === 'in' || v === 'instanceof') {
        left = UNKNOWN_CONST_VAL;
      } else if (v === '<') left = left < right;
      else if (v === '>') left = left > right;
      else if (v === '<=') left = left <= right;
      else left = left >= right;
    }
    return left;
  }

  function parseAdd() {
    let left = parseMul();
    while (peek()?.type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseMul();
      if (left === UNKNOWN_CONST_VAL || right === UNKNOWN_CONST_VAL) {
        left = UNKNOWN_CONST_VAL;
      } else {
        left = op === '+' ? left + right : left - right;
      }
    }
    return left;
  }

  function parseMul() {
    let left = parseUnary();
    while (peek()?.type === 'op' && (peek().value === '*' || peek().value === '/' || peek().value === '%' || peek().value === '**')) {
      const op = consume().value;
      const right = parseUnary();
      if (left === UNKNOWN_CONST_VAL || right === UNKNOWN_CONST_VAL) {
        left = UNKNOWN_CONST_VAL;
      } else if (op === '*') left = left * right;
      else if (op === '/') left = left / right;
      else if (op === '%') left = left % right;
      else left = left ** right;
    }
    return left;
  }

  function parseUnary() {
    const t = peek();
    if (t?.type === 'op' && (t.value === '!' || t.value === '+' || t.value === '-' || t.value === '~' || t.value === '++' || t.value === '--')) {
      consume();
      const v = parseUnary();
      if (v === UNKNOWN_CONST_VAL || t.value === '++' || t.value === '--') return UNKNOWN_CONST_VAL;
      if (t.value === '!') return !v;
      if (t.value === '~') return ~v;
      return t.value === '+' ? +v : -v;
    }
    if (t?.type === 'kw' && (t.value === 'typeof' || t.value === 'void' || t.value === 'delete' || t.value === 'await' || t.value === 'new')) {
      consume();
      const v = parseUnary();
      if (t.value === 'delete' || t.value === 'await' || t.value === 'new' || v === UNKNOWN_CONST_VAL) {
        return UNKNOWN_CONST_VAL;
      }
      return t.value === 'typeof' ? typeof v : undefined;
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let val = parsePrimary();
    while (peek()) {
      const t = peek();
      if ((t.type === 'punct' && t.value === '.') || (t.type === 'op' && t.value === '?.')) {
        consume();
        if (peek()?.type === 'punct' && peek().value === '[') {
          consume();
          skipBalancedPair('[', ']');
        } else if (peek()?.type === 'punct' && peek().value === '(') {
          consume();
          skipBalancedPair('(', ')');
        } else if (peek()) {
          consume();
        }
        val = UNKNOWN_CONST_VAL;
        continue;
      }
      if (t.type === 'punct' && t.value === '[') {
        consume();
        skipBalancedPair('[', ']');
        val = UNKNOWN_CONST_VAL;
        continue;
      }
      if (t.type === 'punct' && t.value === '(') {
        consume();
        skipBalancedPair('(', ')');
        val = UNKNOWN_CONST_VAL;
        continue;
      }
      if (t.type === 'op' && (t.value === '++' || t.value === '--')) {
        consume();
        val = UNKNOWN_CONST_VAL;
        continue;
      }
      break;
    }
    return val;
  }

  function parsePrimary() {
    const t = consume();
    if (!t) throw new Error('unexpected eof');
    if (t.type === 'literal') return t.value;
    if (t.type === 'ident') {
      if (bindings && bindings.has(t.value)) return bindings.get(t.value);
      return UNKNOWN_CONST_VAL;
    }
    if (t.type === 'unknown') return UNKNOWN_CONST_VAL;
    if (t.type === 'kw' && t.value === 'Boolean') {
      if (peek()?.type === 'punct' && peek().value === '(') {
        consume();
        const val = parseTernary();
        const close = consume();
        if (!close || close.value !== ')') throw new Error('expected )');
        return val === UNKNOWN_CONST_VAL ? UNKNOWN_CONST_VAL : Boolean(val);
      }
      return UNKNOWN_CONST_VAL;
    }
    if (t.type === 'punct' && t.value === '(') {
      const val = parseTernary();
      const close = consume();
      if (!close || close.value !== ')') throw new Error('expected )');
      return val;
    }
    if (t.type === 'punct' && t.value === '[') {
      if (peek()?.type === 'punct' && peek().value === ']') {
        consume();
        return [];
      }
      skipBalancedPair('[', ']');
      return UNKNOWN_CONST_VAL;
    }
    if (t.type === 'punct' && t.value === '{') {
      if (peek()?.type === 'punct' && peek().value === '}') {
        consume();
        return {};
      }
      skipBalancedPair('{', '}');
      return UNKNOWN_CONST_VAL;
    }
    throw new Error('unexpected token');
  }

  try {
    const value = parseTernary();
    if (pos !== tokens.length || value === UNKNOWN_CONST_VAL) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function parseSwitchStatement(str, switchIdx, headerLen) {
  const openParenIdx = switchIdx + headerLen - 1;
  const discBal = readBalancedParens(str, openParenIdx);
  if (!discBal) return null;
  const afterParen = str.slice(discBal.endIdx + 1);
  const braceM = afterParen.match(/^\s*\{/);
  if (!braceM) return null;
  const braceOpenIdx = discBal.endIdx + 1 + braceM[0].length - 1;
  const brace = readBalancedBraces(str, braceOpenIdx);
  if (!brace) return null;

  const content = brace.content;
  const baseOffset = braceOpenIdx + 1;
  const clauses = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let i = 0;

  while (i < content.length) {
    const ch = content[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && content[i + 1] === '*') {
      const cl = content.indexOf('*/', i + 2);
      i = cl >= 0 ? cl + 2 : content.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i++; continue; }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === '{') { braceDepth++; i++; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); i++; continue; }

    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = content.slice(i).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > 0 ? content[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'case' || word === 'default') {
            let k = i + word.length;
            let cParen = 0;
            let cBrack = 0;
            let cBrace = 0;
            let cTern = 0;
            let cQ = null;
            let colonIdx = -1;
            while (k < content.length) {
              const cc = content[k];
              if (cQ) {
                if (cc === '\\') { k += 2; continue; }
                if (cc === cQ) cQ = null;
                k++;
                continue;
              }
              if (cc === "'" || cc === '"' || cc === '`') { cQ = cc; k++; continue; }
              if (cc === '(') cParen++;
              else if (cc === ')') cParen = Math.max(0, cParen - 1);
              else if (cc === '[') cBrack++;
              else if (cc === ']') cBrack = Math.max(0, cBrack - 1);
              else if (cc === '{') cBrace++;
              else if (cc === '}') cBrace = Math.max(0, cBrace - 1);
              else if (cParen === 0 && cBrack === 0 && cBrace === 0) {
                if (cc === '?' && content[k + 1] !== '.' && content[k + 1] !== '?' && content[k + 1] !== ':') {
                  cTern++;
                } else if (cc === ':') {
                  if (cTern === 0) { colonIdx = k; break; }
                  cTern--;
                }
              }
              k++;
            }
            if (colonIdx >= 0) {
              const exprText = word === 'case' ? content.slice(i + word.length, colonIdx).trim() : null;
              if (clauses.length > 0) {
                const prev = clauses[clauses.length - 1];
                prev.endOffset = baseOffset + i;
                prev.bodyText = content.slice(prev.bodyLocalStart, i);
              }
              clauses.push({
                kind: word,
                exprText,
                label: word === 'case' ? `case ${exprText}` : 'default',
                startOffset: baseOffset + i,
                bodyLocalStart: colonIdx + 1,
                bodyStartOffset: baseOffset + colonIdx + 1,
                endOffset: baseOffset + content.length,
                bodyText: content.slice(colonIdx + 1),
              });
              i = colonIdx + 1;
              continue;
            }
          }
        }
        i += word.length;
        continue;
      }
    }
    i++;
  }

  return {
    discExpr: discBal.content,
    headerEndIdx: discBal.endIdx,
    braceOpenIdx,
    endIdx: brace.endIdx + 1,
    clauses,
  };
}

function hasUnconditionalSwitchExit(bodyText) {
  const s = String(bodyText || '');
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let expectUnbraced = false;
  let pendingCond = false;
  let condDepth = -1;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCond && parenDepth === condDepth) {
        pendingCond = false;
        condDepth = -1;
        let look = i + 1;
        while (look < s.length && /\s/.test(s[look])) look++;
        if (s[look] !== '{') expectUnbraced = true;
      }
      continue;
    }
    if (ch === '[') { bracketDepth++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); continue; }
    if (ch === '{') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && expectUnbraced) {
        expectUnbraced = false;
      }
      braceDepth++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectUnbraced = false;
      continue;
    }
    if (ch === ';') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) expectUnbraced = false;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth <= 1 && /[A-Za-z_$]/.test(ch)) {
      const idM = s.slice(i).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prev = i > 0 ? s[i - 1] : '';
        if (prev !== '.' && !/[A-Za-z0-9_$]/.test(prev)) {
          if (word === 'if' || word === 'for' || word === 'while' || word === 'with' || word === 'switch' || word === 'try' || word === 'catch') {
            if (word === 'try') {
              let look = i + word.length;
              while (look < s.length && /\s/.test(s[look])) look++;
              if (s[look] === '{') {
                const tb = readBalancedBraces(s, look);
                if (tb) { i = tb.endIdx; continue; }
              }
            }
            let k = i + word.length;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] === '(') {
              if (braceDepth === 0) {
                const bal = readBalancedParens(s, k);
                if (bal) {
                  const br = parseBranchStatement(s, bal.endIdx + 1);
                  if (br) { i = br.endIdx - 1; continue; }
                }
              }
              pendingCond = true;
              condDepth = parenDepth;
            }
          } else if (word === 'else') {
            let k = i + word.length;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] !== '{' && !s.slice(k).startsWith('if')) expectUnbraced = true;
          } else if (!expectUnbraced && (word === 'break' || word === 'return' || word === 'throw' || word === 'continue')) {
            return true;
          }
        }
        i += word.length - 1;
      }
    }
  }
  return false;
}

function analyzeConstSwitchClauses(clauses, discVal, evalFn) {
  let matchedIdx = -1;
  let defaultIdx = -1;
  let firstUnknownIdx = -1;
  const caseEvals = clauses.map((c, idx) => {
    if (c.kind === 'default') {
      if (defaultIdx < 0) defaultIdx = idx;
      return { kind: 'default' };
    }
    const ev = evalFn(c.exprText);
    if (matchedIdx < 0 && ev.ok && ev.value === discVal) {
      matchedIdx = idx;
    } else if (matchedIdx < 0 && !ev.ok && firstUnknownIdx < 0) {
      firstUnknownIdx = idx;
    }
    return { kind: 'case', ev };
  });

  const reachable = new Array(clauses.length).fill(false);
  if (matchedIdx >= 0) {
    for (let j = matchedIdx; j < clauses.length; j++) {
      reachable[j] = true;
      if (hasUnconditionalSwitchExit(clauses[j].bodyText)) break;
    }
  } else if (firstUnknownIdx < 0) {
    if (defaultIdx >= 0) {
      for (let j = defaultIdx; j < clauses.length; j++) {
        reachable[j] = true;
        if (hasUnconditionalSwitchExit(clauses[j].bodyText)) break;
      }
    }
  } else {
    let canFall = false;
    for (let j = 0; j < clauses.length; j++) {
      const info = caseEvals[j];
      const couldEnterDirect =
        j === defaultIdx || (info.kind === 'case' && !info.ev.ok);
      if (canFall || couldEnterDirect) {
        reachable[j] = true;
        canFall = !hasUnconditionalSwitchExit(clauses[j].bodyText);
      } else {
        canFall = false;
      }
    }
  }

  return clauses.map((c, idx) => ({ ...c, reachable: reachable[idx] }));
}

function getReachableConstSwitchBodies(clauses, discVal, evalFn) {
  return analyzeConstSwitchClauses(clauses, discVal, evalFn)
    .filter((c) => c.reachable)
    .map((c) => c.bodyText.replace(/\bbreak\s*;/g, ' '));
}

function splitTopLevelSemicolon(str) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function splitTopLevelComma(str) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (braceDepth === 0) {
        parts.push(str.slice(start, i).trim());
        return parts.filter(Boolean);
      }
      braceDepth--;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(str.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = str.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

function unwrapOuterParens(expr) {
  let s = String(expr || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const bal = readBalancedParens(s, 0);
    if (!bal || bal.endIdx !== s.length - 1) break;
    s = bal.content.trim();
  }
  return s;
}

function extractFunctionBodyText(fnText) {
  const s = String(fnText || '').trimEnd().replace(/;+\s*$/, '').trimEnd();
  if (!s) return null;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === '=' && s[i + 1] === '>') {
        const afterArrow = s.slice(i + 2).trim();
        if (afterArrow.startsWith('{')) {
          const brace = readBalancedBraces(afterArrow, 0);
          if (brace && brace.endIdx === afterArrow.length - 1) {
            return { isBlock: true, body: brace.content };
          }
        }
        return { isBlock: false, body: afterArrow };
      }
      if (ch === '{') {
        const brace = readBalancedBraces(s, i);
        if (brace && brace.endIdx === s.length - 1) {
          return { isBlock: true, body: brace.content };
        }
      }
    }
  }
  return null;
}

const VOID_OR_UNDEFINED_RE = /^(?:undefined|void\s+(?:0|'[^']*'|"[^"]*"|`[^`]*`|\(\s*0\s*\)))$/;

function isNoOpReturnExpr(expr) {
  const unwrapped = unwrapOuterParens(String(expr || '').trim());
  if (!unwrapped) return false;
  return VOID_OR_UNDEFINED_RE.test(unwrapped);
}

function isEmptyOrNoOpGuardBody(fnOrLines) {
  const fnText = Array.isArray(fnOrLines?.lines)
    ? fnOrLines.lines.join('\n')
    : Array.isArray(fnOrLines)
      ? fnOrLines.join('\n')
      : String(fnOrLines || '');
  const extracted = extractFunctionBodyText(fnText);
  if (!extracted) return false;
  const cleaned = stripVacuousIfsAndConstComparisons(extracted.body).trim();
  if (!extracted.isBlock) {
    return isNoOpReturnExpr(cleaned);
  }
  const statements = cleaned
    .split(/[\n;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (statements.length === 0) return true;
  return statements.every((stmt) => {
    if (stmt === 'return') return true;
    const retM = stmt.match(/^return\s+([\s\S]+)$/);
    return Boolean(retM && isNoOpReturnExpr(retM[1]));
  });
}

function isEmptyOrNoOpStatements(lines) {
  const joined = Array.isArray(lines) ? lines.join('\n') : String(lines || '');
  const cleaned = stripVacuousIfsAndConstComparisons(joined).trim();
  const statements = cleaned
    .split(/[\n;]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (statements.length === 0) return false;
  return statements.every((stmt) => {
    if (stmt === 'return' || stmt === '{}' || stmt === '}') return true;
    const retM = stmt.match(/^return\s+([\s\S]+)$/);
    return Boolean(retM && isNoOpReturnExpr(retM[1]));
  });
}

function hasUnconditionalAllowInLines(lines) {
  const list = Array.isArray(lines) ? lines : String(lines || '').split(/\r?\n/);
  if (list.some((l) => UNCONDITIONAL_ALLOW_RE.test(l))) return true;
  const joined = list.join('\n');
  const constTruthyVars = new Set();

  for (const m of joined.matchAll(/(?:^|[;{\n])[ \t]*(?:export\s+)?(?:const|let|var)\s+([^;\n]+)/g)) {
    for (const part of splitTopLevelComma(m[1])) {
      const assignM = part.match(/^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
      if (!assignM) continue;
      const [, id, rhs] = assignM;
      const ev = evaluateConstantExpr(rhs);
      if (ev.ok && Boolean(ev.value)) constTruthyVars.add(id);
      else constTruthyVars.delete(id);
    }
  }
  for (const m of joined.matchAll(/(?:^|[;{\n])[ \t]*([A-Za-z_$][\w$]*)\s*=(?!=)\s*([^;\n]+)/g)) {
    const [, id, rhs] = m;
    const ev = evaluateConstantExpr(rhs);
    if (ev.ok && Boolean(ev.value)) constTruthyVars.add(id);
    else constTruthyVars.delete(id);
  }

  for (const m of joined.matchAll(/(?:\breturn\s+|=>\s*(?:\{\s*return\s+)?)([^;\n}]+)/g)) {
    const rawExpr = m[1].trim();
    const unwrapped = unwrapOuterParens(rawExpr);
    if (/^[A-Za-z_$][\w$]*$/.test(unwrapped) && constTruthyVars.has(unwrapped)) {
      return true;
    }
    const ev = evaluateConstantExpr(rawExpr);
    if (ev.ok && Boolean(ev.value)) {
      return true;
    }
  }
  return false;
}

const DELEGATED_GUARD_CALL_PREFIX_RE = /^(?:assert|check|verify|require|authorize|validate|ensure|guard)[A-Z_][\w$]*$/;
const DELEGATED_GUARD_CALL_DOMAIN_RE = /(?:auth|admin|perm|role|acl|tenant|access)(?:Check|Verify|Guard|Validate|Require)/i;

function isExternalGuardHelperName(name) {
  if (!name) return false;
  return DELEGATED_GUARD_CALL_PREFIX_RE.test(name) || DELEGATED_GUARD_CALL_DOMAIN_RE.test(name);
}

function hasBooleanGuardExpr(text) {
  const s = String(text || '');
  for (const m of s.matchAll(/\bBoolean\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1;
    const bal = readBalancedParens(s, openIdx);
    if (bal && bal.content.trim() && !isConstantOnlyExpr(bal.content)) {
      return true;
    }
  }
  return false;
}

function hasDelegatedOrBooleanGuardText(text, currByName = null, visited = new Set()) {
  const cleanedRaw = stripVacuousIfsAndConstComparisons(String(text || '')).trim();
  const strippedUncalled = stripUncalledLocalFunctionsForGuard(cleanedRaw).trim();
  const deadSpans = findDeadAndUnreachableSpansForGuard(strippedUncalled);
  let cleaned = strippedUncalled;
  if (deadSpans.length > 0) {
    const chars = strippedUncalled.split('');
    for (const sp of deadSpans) {
      const lo = Math.max(0, sp.startOffset);
      const hi = Math.min(chars.length, sp.endOffset);
      for (let k = lo; k < hi; k++) {
        if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
      }
    }
    cleaned = chars.join('').trim();
  }
  if (!cleaned) return false;
  if (hasUnconditionalAllowInLines([cleaned])) return false;
  if (hasRealGuardEnforcement(cleaned)) return true;
  if (hasReturnedBooleanGuardExpr(cleaned)) return true;
  for (const m of cleaned.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
    const calleeName = m[1];
    if (CONTROL_FLOW_KEYWORDS.has(calleeName) || calleeName === 'Boolean') continue;
    if (currByName && currByName.has(calleeName)) {
      if (visited.has(calleeName)) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(calleeName);
      const calleeFn = currByName.get(calleeName);
      if (
        (hasRealGuardInLines(calleeFn.lines) && !hasEarlyReturnBeforeGuard(calleeFn)) ||
        hasDelegatedOrBooleanGuard(calleeFn, currByName, nextVisited)
      ) {
        return true;
      }
      continue;
    }
    if (isExternalGuardHelperName(calleeName)) {
      return true;
    }
  }
  return false;
}

function hasDelegatedOrBooleanGuard(fn, currByName = null, visited = new Set()) {
  const fnText = Array.isArray(fn?.lines) ? fn.lines.join('\n') : String(fn || '');
  const extracted = extractFunctionBodyText(fnText);
  if (!extracted) return false;
  if (hasUnconditionalAllowInLines(fn.lines || [fnText])) return false;
  if (isEmptyOrNoOpGuardBody(fn)) return false;
  return hasDelegatedOrBooleanGuardText(extracted.body, currByName, visited);
}

function isWeakenedGuardFn(fn, currByName = null) {
  if (!fn) return false;
  if (hasRealGuardInLines(fn.lines)) return false;
  if (hasUnconditionalAllowInLines(fn.lines) || isEmptyOrNoOpGuardBody(fn)) return true;
  return !hasDelegatedOrBooleanGuard(fn, currByName);
}

function isBareBlockStartForGuard(text, scanStart, braceIdx) {
  const before = text.slice(scanStart, braceIdx).trimEnd();
  if (!before) return true;
  const lastCh = before[before.length - 1];
  if (lastCh === ';' || lastCh === '}') return true;
  if (/[=([,:?&|+\-*/%!~<>^]/.test(lastCh)) return false;
  if (before.endsWith('=>')) return false;
  const kwM = before.match(/(?:^|[^A-Za-z0-9_$])([A-Za-z_$][\w$]*)$/);
  if (kwM) {
    const kw = kwM[1];
    if (
      ['return', 'throw', 'yield', 'await', 'else', 'do', 'try', 'finally', 'case', 'default', 'export', 'const', 'let', 'var', 'new', 'typeof', 'void', 'delete', 'in', 'instanceof'].includes(kw)
    ) {
      return false;
    }
  }
  if (lastCh === ')') return false;
  return true;
}

function findTopLevelForOfOrInForGuard(headerContent) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  for (let i = 0; i < headerContent.length; i++) {
    const ch = headerContent[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && headerContent[i + 1] === '/') {
      while (i < headerContent.length && headerContent[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && headerContent[i + 1] === '*') {
      const close = headerContent.indexOf('*/', i + 2);
      i = close >= 0 ? close + 1 : headerContent.length;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); continue; }
    if (ch === '[') { bracketDepth++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); continue; }
    if (ch === '{') { braceDepth++; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); continue; }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const prevCh = i > 0 ? headerContent[i - 1] : '';
      if (prevCh === '.' || /[A-Za-z0-9_$]/.test(prevCh)) continue;
      const kwM = headerContent.slice(i).match(/^(of|in)(?![A-Za-z0-9_$])/);
      if (kwM) {
        return { kind: kwM[1], rhs: headerContent.slice(i + kwM[1].length) };
      }
    }
  }
  return null;
}

function isEmptyLiteralCollectionForGuard(rawRhs, kind) {
  const rhs = unwrapOuterParens(String(rawRhs || '').trim());
  if (!rhs) return false;
  if (rhs.startsWith('[') && rhs.endsWith(']')) {
    const inner = stripJsCommentsFromLines(rhs.slice(1, -1).split(/\r?\n/)).text.trim();
    return inner.length === 0;
  }
  if (rhs === '""' || rhs === "''" || rhs === '``') return true;
  if (kind === 'in' && rhs.startsWith('{') && rhs.endsWith('}')) {
    const inner = stripJsCommentsFromLines(rhs.slice(1, -1).split(/\r?\n/)).text.trim();
    return inner.length === 0;
  }
  return false;
}

function isDeadForLoopHeaderForGuard(headerContent) {
  const raw = String(headerContent || '');
  const clauses = splitTopLevelSemicolon(raw);
  if (clauses.length === 3) {
    const condRaw = clauses[1].trim();
    if (!condRaw) return false;
    const directEv = evaluateConstantExpr(condRaw);
    if (directEv.ok) return !directEv.value;
    const initTrimmed = clauses[0].trim();
    if (!initTrimmed) return false;
    const isDecl = /^(?:let|var|const)\s+/.test(initTrimmed);
    const initClean = initTrimmed.replace(/^(?:let|var|const)\s+/, '');
    const bindings = new Map();
    let hadUnanalyzable = false;
    for (const part of splitTopLevelComma(initClean)) {
      const m = part.trim().match(/^([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([\s\S]+)$/);
      if (!m) {
        hadUnanalyzable = true;
        continue;
      }
      const evInit = evaluateConstantExpr(m[2].trim(), bindings);
      if (evInit.ok) {
        bindings.set(m[1], evInit.value);
      } else {
        bindings.delete(m[1]);
        hadUnanalyzable = true;
      }
    }
    if (!isDecl && hadUnanalyzable) return false;
    if (bindings.size === 0) return false;
    const ev = evaluateConstantExpr(condRaw, bindings);
    return ev.ok && !ev.value;
  }
  if (clauses.length === 1) {
    const forOfIn = findTopLevelForOfOrInForGuard(raw);
    if (forOfIn) {
      return isEmptyLiteralCollectionForGuard(forOfIn.rhs, forOfIn.kind);
    }
  }
  return false;
}

function isLoopGuaranteedToEnterForGuard(word, headerContent) {
  const raw = String(headerContent || '').trim();
  if (word === 'while') {
    const ev = evaluateConstantExpr(raw);
    return ev.ok && Boolean(ev.value);
  }
  if (word === 'for') {
    const clauses = splitTopLevelSemicolon(raw);
    if (clauses.length === 3) {
      const condRaw = clauses[1].trim();
      if (!condRaw) return true;
      const bindings = new Map();
      const initClean = clauses[0].trim().replace(/^(?:let|var|const)\s+/, '');
      for (const part of splitTopLevelComma(initClean)) {
        const m = part.trim().match(/^([A-Za-z_$][\w$]*)\s*=\s*([\s\S]+)$/);
        if (!m) continue;
        const evInit = evaluateConstantExpr(m[2].trim());
        if (evInit.ok) bindings.set(m[1], evInit.value);
      }
      let condSubst = condRaw;
      if (bindings.size > 0) {
        condSubst = condRaw.replace(/\b([A-Za-z_$][\w$]*)\b/g, (full, id, off) => {
          if (off > 0 && condRaw[off - 1] === '.') return full;
          if (!bindings.has(id)) return full;
          const v = bindings.get(id);
          return typeof v === 'string' ? JSON.stringify(v) : String(v);
        });
      }
      const evCond = evaluateConstantExpr(condSubst);
      return evCond.ok && Boolean(evCond.value);
    }
    const ofM = raw.match(/\bof\s+([\s\S]+)$/);
    if (ofM) {
      const rhs = ofM[1].trim();
      if (rhs.startsWith('[') && rhs.endsWith(']') && rhs.slice(1, -1).trim().length > 0) return true;
      if (/^(['"`])[^'"`]+\1$/.test(rhs)) return true;
    }
  }
  return false;
}

function switchClauseCanBreakOut(bodyText) {
  const raw = String(bodyText || '');
  const deadSpans = findDeadAndUnreachableSpansForGuard(raw);
  let s = raw;
  if (deadSpans.length > 0) {
    const chars = raw.split('');
    for (const sp of deadSpans) {
      const lo = Math.max(0, sp.startOffset);
      const hi = Math.min(chars.length, sp.endOffset);
      for (let k = lo; k < hi; k++) {
        if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
      }
    }
    s = chars.join('');
  }
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let expectUnbraced = false;
  let pendingCond = false;
  let condDepth = -1;
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === '/' && s[i + 1] === '*') { const cl = s.indexOf('*/', i + 2); i = cl >= 0 ? cl + 2 : s.length; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCond && parenDepth === condDepth) {
        pendingCond = false;
        condDepth = -1;
        let look = i + 1;
        while (look < s.length && /\s/.test(s[look])) look++;
        if (s[look] !== '{') expectUnbraced = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === '{') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && !expectUnbraced && isBareBlockStartForGuard(s, 0, i)) {
        const brace = readBalancedBraces(s, i);
        if (brace) {
          if (switchClauseCanBreakOut(s.slice(i + 1, brace.endIdx))) return true;
          if (hasUnconditionalThrowOrReturnInScope(s, i + 1, brace.endIdx)) return false;
          i = brace.endIdx + 1;
          continue;
        }
      }
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && expectUnbraced) expectUnbraced = false;
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectUnbraced = false;
      i++;
      continue;
    }
    if (ch === ';') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) expectUnbraced = false;
      i++;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = s.slice(i).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prev = i > 0 ? s[i - 1] : '';
        if (prev !== '.' && !/[A-Za-z0-9_$]/.test(prev)) {
          if (word === 'for' || word === 'while' || word === 'switch') {
            let k = i + word.length;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (word === 'for') {
              const awaitM = s.slice(k).match(/^await(?![A-Za-z0-9_$])\s*/);
              if (awaitM) k += awaitM[0].length;
            }
            if (s[k] === '(') {
              const bal = readBalancedParens(s, k);
              if (bal) {
                const br = parseBranchStatement(s, bal.endIdx + 1);
                if (br) { i = br.endIdx; continue; }
              }
            }
          } else if (word === 'do') {
            const doBody = parseBranchStatement(s, i + word.length);
            if (doBody) {
              const afterDo = s.slice(doBody.endIdx);
              const whileTail = afterDo.match(/^\s*while\s*\(/);
              if (whileTail) {
                const bal = readBalancedParens(s, doBody.endIdx + whileTail[0].length - 1);
                if (bal) { i = bal.endIdx + 1; continue; }
              }
            }
          } else if (word === 'function') {
            let k = i + word.length;
            while (k < s.length && s[k] !== '(') k++;
            if (s[k] === '(') {
              const bal = readBalancedParens(s, k);
              if (bal) {
                let b = bal.endIdx + 1;
                while (b < s.length && /\s/.test(s[b])) b++;
                if (s[b] === '{') {
                  const br = readBalancedBraces(s, b);
                  if (br) { i = br.endIdx + 1; continue; }
                }
              }
            }
          } else if (word === 'if' && braceDepth === 0 && !expectUnbraced) {
            let k = i + 2;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] === '(') {
              const bal = readBalancedParens(s, k);
              const cons = bal ? parseBranchStatement(s, bal.endIdx + 1) : null;
              if (cons) {
                const cs = cons.isBlock ? cons.endIdx - cons.inner.length - 1 : cons.endIdx - cons.raw.length;
                const ce = cons.isBlock ? cons.endIdx - 1 : cons.endIdx;
                if (switchClauseCanBreakOut(s.slice(cs, ce))) return true;
                const afterCons = s.slice(cons.endIdx);
                const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
                const alt = elseM ? parseBranchStatement(s, cons.endIdx + elseM[0].length) : null;
                if (elseM && alt) {
                  const as = alt.isBlock ? alt.endIdx - alt.inner.length - 1 : alt.endIdx - alt.raw.length;
                  const ae = alt.isBlock ? alt.endIdx - 1 : alt.endIdx;
                  if (switchClauseCanBreakOut(s.slice(as, ae))) return true;
                  if (hasUnconditionalThrowOrReturnInScope(s, cs, ce) && hasUnconditionalThrowOrReturnInScope(s, as, ae)) {
                    return false;
                  }
                  i = alt.endIdx;
                  continue;
                }
                i = cons.endIdx;
                continue;
              }
            }
          } else if (word === 'try' && braceDepth === 0 && !expectUnbraced) {
            let k = i + 3;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] === '{') {
              const tryBrace = readBalancedBraces(s, k);
              if (tryBrace) {
                if (switchClauseCanBreakOut(tryBrace.content)) return true;
                let cursor = tryBrace.endIdx + 1;
                let catchBrace = null;
                let finallyBrace = null;
                let cPos = skipWsAndCommentsForGuard(s, cursor, s.length);
                const catchHeadM = s.slice(cPos).match(/^catch(?![A-Za-z0-9_$])/);
                if (catchHeadM) {
                  cPos = skipWsAndCommentsForGuard(s, cPos + catchHeadM[0].length, s.length);
                  if (s[cPos] === '(') {
                    const catchParam = readBalancedParens(s, cPos);
                    if (catchParam) cPos = skipWsAndCommentsForGuard(s, catchParam.endIdx + 1, s.length);
                  }
                  if (s[cPos] === '{') {
                    catchBrace = readBalancedBraces(s, cPos);
                    if (catchBrace) {
                      if (switchClauseCanBreakOut(catchBrace.content)) return true;
                      cursor = catchBrace.endIdx + 1;
                    }
                  }
                }
                let fPos = skipWsAndCommentsForGuard(s, cursor, s.length);
                const finallyHeadM = s.slice(fPos).match(/^finally(?![A-Za-z0-9_$])/);
                if (finallyHeadM) {
                  fPos = skipWsAndCommentsForGuard(s, fPos + finallyHeadM[0].length, s.length);
                  if (s[fPos] === '{') {
                    finallyBrace = readBalancedBraces(s, fPos);
                    if (finallyBrace) {
                      if (switchClauseCanBreakOut(finallyBrace.content)) return true;
                      cursor = finallyBrace.endIdx + 1;
                    }
                  }
                }
                if (catchBrace || finallyBrace) {
                  if (hasUnconditionalThrowOrReturnInScope(s, i, cursor)) return false;
                  i = cursor;
                  continue;
                }
              }
            }
          } else if (word === 'if' || word === 'with' || word === 'catch') {
            let k = i + word.length;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] === '(') { pendingCond = true; condDepth = parenDepth; }
          } else if (word === 'else') {
            let k = i + word.length;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] !== '{' && !s.slice(k).startsWith('if')) expectUnbraced = true;
          } else if (braceDepth === 0 && !expectUnbraced && (word === 'return' || word === 'throw')) {
            return false;
          } else if (word === 'break' || word === 'continue') {
            return true;
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbraced && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      const prevNonWs = s.slice(0, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) expectUnbraced = false;
    }
    i++;
  }
  return false;
}

function hasUnconditionalThrowOrReturnInScope(text, startIdx, endIdx) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let expectUnbracedHeaderBody = false;
  let pendingCondHeader = false;
  let condHeaderParenDepth = -1;
  let i = startIdx;
  while (i < endIdx) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        let look = i + 1;
        while (look < endIdx && /\s/.test(text[look])) look++;
        if (text[look] !== '{') expectUnbracedHeaderBody = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (parenDepth === 0 && bracketDepth === 0 && ch === '{') {
      const brace = readBalancedBraces(text, i);
      if (!brace || brace.endIdx >= endIdx) { i++; continue; }
      const isBare = !expectUnbracedHeaderBody && isBareBlockStartForGuard(text, startIdx, i);
      expectUnbracedHeaderBody = false;
      if (isBare && hasUnconditionalThrowOrReturnInScope(text, i + 1, brace.endIdx)) return true;
      i = brace.endIdx + 1;
      continue;
    }
    if (ch === ';') {
      if (parenDepth === 0 && bracketDepth === 0) expectUnbracedHeaderBody = false;
      i++;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, endIdx).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > startIdx ? text[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'if' && !expectUnbracedHeaderBody) {
            let k = i + 2;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              const cons = bal && bal.endIdx < endIdx ? parseBranchStatement(text, bal.endIdx + 1) : null;
              if (cons && cons.endIdx <= endIdx) {
                const afterCons = text.slice(cons.endIdx, endIdx);
                const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
                const alt = elseM ? parseBranchStatement(text, cons.endIdx + elseM[0].length) : null;
                if (elseM && alt && alt.endIdx <= endIdx) {
                  const cs = cons.isBlock ? cons.endIdx - cons.inner.length - 1 : cons.endIdx - cons.raw.length;
                  const ce = cons.isBlock ? cons.endIdx - 1 : cons.endIdx;
                  const as = alt.isBlock ? alt.endIdx - alt.inner.length - 1 : alt.endIdx - alt.raw.length;
                  const ae = alt.isBlock ? alt.endIdx - 1 : alt.endIdx;
                  if (hasUnconditionalThrowOrReturnInScope(text, cs, ce) && hasUnconditionalThrowOrReturnInScope(text, as, ae)) {
                    return true;
                  }
                  i = alt.endIdx;
                  continue;
                }
                i = cons.endIdx;
                continue;
              }
            }
          } else if (word === 'switch' && !expectUnbracedHeaderBody) {
            const switchM = text.slice(i, endIdx).match(/^switch\s*\(/);
            if (switchM) {
              const parsedSw = parseSwitchStatement(text, i, switchM[0].length);
              if (parsedSw && parsedSw.endIdx <= endIdx) {
                const hasDefault = parsedSw.clauses.some((c) => c.kind === 'default');
                if (
                  hasDefault &&
                  parsedSw.clauses.length > 0 &&
                  parsedSw.clauses.every((c) => !switchClauseCanBreakOut(c.bodyText)) &&
                  hasUnconditionalThrowOrReturnInScope(
                    text,
                    parsedSw.clauses[parsedSw.clauses.length - 1].bodyStartOffset,
                    parsedSw.clauses[parsedSw.clauses.length - 1].endOffset,
                  )
                ) {
                  return true;
                }
                i = parsedSw.endIdx;
                continue;
              }
            }
          } else if (word === 'try' && !expectUnbracedHeaderBody) {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '{') {
              const tryBrace = readBalancedBraces(text, k);
              if (tryBrace && tryBrace.endIdx < endIdx) {
                let cursor = tryBrace.endIdx + 1;
                let catchBrace = null;
                let finallyBrace = null;
                let cPos = skipWsAndCommentsForGuard(text, cursor, endIdx);
                const catchHeadM = text.slice(cPos, endIdx).match(/^catch(?![A-Za-z0-9_$])/);
                if (catchHeadM) {
                  cPos = skipWsAndCommentsForGuard(text, cPos + catchHeadM[0].length, endIdx);
                  if (text[cPos] === '(') {
                    const catchParam = readBalancedParens(text, cPos);
                    if (catchParam && catchParam.endIdx < endIdx) {
                      cPos = skipWsAndCommentsForGuard(text, catchParam.endIdx + 1, endIdx);
                    }
                  }
                  if (text[cPos] === '{') {
                    catchBrace = readBalancedBraces(text, cPos);
                    if (catchBrace && catchBrace.endIdx < endIdx) cursor = catchBrace.endIdx + 1;
                  }
                }
                let fPos = skipWsAndCommentsForGuard(text, cursor, endIdx);
                const finallyHeadM = text.slice(fPos, endIdx).match(/^finally(?![A-Za-z0-9_$])/);
                if (finallyHeadM) {
                  fPos = skipWsAndCommentsForGuard(text, fPos + finallyHeadM[0].length, endIdx);
                  if (text[fPos] === '{') {
                    finallyBrace = readBalancedBraces(text, fPos);
                    if (finallyBrace && finallyBrace.endIdx < endIdx) cursor = finallyBrace.endIdx + 1;
                  }
                }
                if (catchBrace || finallyBrace) {
                  if (
                    finallyBrace &&
                    hasUnconditionalThrowOrReturnInScope(
                      text,
                      finallyBrace.endIdx - finallyBrace.content.length,
                      finallyBrace.endIdx,
                    )
                  ) {
                    return true;
                  }
                  const tryExits = hasUnconditionalThrowOrReturnInScope(text, k + 1, tryBrace.endIdx);
                  if (!catchBrace) {
                    if (tryExits) return true;
                  } else {
                    const catchOpen = catchBrace.endIdx - catchBrace.content.length;
                    if (tryExits && hasUnconditionalThrowOrReturnInScope(text, catchOpen, catchBrace.endIdx)) {
                      return true;
                    }
                  }
                  i = cursor;
                  continue;
                }
              }
            }
          } else if (word === 'for' || word === 'while' || word === 'with' || word === 'catch') {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '(') { pendingCondHeader = true; condHeaderParenDepth = parenDepth; }
          } else if (word === 'else') {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] !== '{' && !text.slice(k, endIdx).startsWith('if')) expectUnbracedHeaderBody = true;
          } else if (word === 'function') {
            let k = i + word.length;
            while (k < endIdx && text[k] !== '(') k++;
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              if (bal && bal.endIdx < endIdx) {
                let b = bal.endIdx + 1;
                while (b < endIdx && /\s/.test(text[b])) b++;
                if (text[b] === '{') {
                  const br = readBalancedBraces(text, b);
                  if (br && br.endIdx < endIdx) { i = br.endIdx + 1; continue; }
                }
              }
            }
          } else if ((word === 'return' || word === 'throw') && !expectUnbracedHeaderBody) {
            return true;
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbracedHeaderBody && parenDepth === 0 && bracketDepth === 0) {
      const prevNonWs = text.slice(startIdx, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) expectUnbracedHeaderBody = false;
    }
    i++;
  }
  return false;
}

function scanScopeForEarlyReturnBeforeGuard(text, startIdx, endIdx, hasSubsequentGuardInOuter) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let expectUnbracedHeaderBody = false;
  let pendingCondHeader = false;
  let condHeaderParenDepth = -1;
  let i = startIdx;

  while (i < endIdx) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        let look = i + 1;
        while (look < endIdx && /\s/.test(text[look])) look++;
        if (text[look] !== '{') expectUnbracedHeaderBody = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }

    if (parenDepth === 0 && bracketDepth === 0 && ch === '{') {
      const brace = readBalancedBraces(text, i);
      if (!brace || brace.endIdx >= endIdx) {
        i++;
        continue;
      }
      const isBare = !expectUnbracedHeaderBody && isBareBlockStartForGuard(text, startIdx, i);
      expectUnbracedHeaderBody = false;
      if (isBare) {
        const afterBlock = text.slice(brace.endIdx + 1, endIdx);
        const outerHasGuard = hasSubsequentGuardInOuter || hasRealGuardInLines([afterBlock]);
        if (scanScopeForEarlyReturnBeforeGuard(text, i + 1, brace.endIdx, outerHasGuard)) {
          return true;
        }
      }
      i = brace.endIdx + 1;
      continue;
    }

    if (ch === ';') {
      if (parenDepth === 0 && bracketDepth === 0) expectUnbracedHeaderBody = false;
      i++;
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, endIdx).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > startIdx ? text[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if ((word === 'for' || word === 'while') && !expectUnbracedHeaderBody) {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (word === 'for') {
              const awaitM = text.slice(k, endIdx).match(/^await(?![A-Za-z0-9_$])\s*/);
              if (awaitM) k += awaitM[0].length;
            }
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              if (bal && bal.endIdx < endIdx) {
                const loopBody = parseBranchStatement(text, bal.endIdx + 1);
                if (loopBody && loopBody.endIdx <= endIdx) {
                  const afterLoop = text.slice(loopBody.endIdx, endIdx);
                  const outerHasGuard = hasSubsequentGuardInOuter || hasRealGuardInLines([afterLoop]);
                  const bodyInner = loopBody.isBlock
                    ? text.slice(loopBody.endIdx - loopBody.inner.length - 1, loopBody.endIdx - 1)
                    : loopBody.raw;
                  if (
                    isLoopGuaranteedToEnterForGuard(word, bal.content) &&
                    !/\b(?:break|continue)\b/.test(maskJsStringsSimple(bodyInner)) &&
                    !hasRealGuardInLines([bodyInner])
                  ) {
                    const innerStart = loopBody.isBlock ? loopBody.endIdx - loopBody.inner.length - 1 : loopBody.endIdx - loopBody.raw.length;
                    const innerEnd = loopBody.isBlock ? loopBody.endIdx - 1 : loopBody.endIdx;
                    if (scanScopeForEarlyReturnBeforeGuard(text, innerStart, innerEnd, outerHasGuard)) {
                      return true;
                    }
                  }
                  i = loopBody.endIdx;
                  continue;
                }
              }
            }
          }
          if (word === 'if' && !expectUnbracedHeaderBody) {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              const cons = bal && bal.endIdx < endIdx ? parseBranchStatement(text, bal.endIdx + 1) : null;
              if (cons && cons.endIdx <= endIdx) {
                const afterCons = text.slice(cons.endIdx, endIdx);
                const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
                const alt = elseM ? parseBranchStatement(text, cons.endIdx + elseM[0].length) : null;
                const consStart = cons.isBlock ? cons.endIdx - cons.inner.length - 1 : cons.endIdx - cons.raw.length;
                const consEnd = cons.isBlock ? cons.endIdx - 1 : cons.endIdx;
                if (scanScopeForEarlyReturnBeforeGuard(text, consStart, consEnd, false)) {
                  return true;
                }
                if (elseM && alt && alt.endIdx <= endIdx) {
                  const altStart = alt.isBlock ? alt.endIdx - alt.inner.length - 1 : alt.endIdx - alt.raw.length;
                  const altEnd = alt.isBlock ? alt.endIdx - 1 : alt.endIdx;
                  if (scanScopeForEarlyReturnBeforeGuard(text, altStart, altEnd, false)) {
                    return true;
                  }
                  const afterIf = text.slice(alt.endIdx, endIdx);
                  const outerHasGuard = hasSubsequentGuardInOuter || hasRealGuardInLines([afterIf]);
                  if (
                    outerHasGuard &&
                    hasUnconditionalThrowOrReturnInScope(text, consStart, consEnd) &&
                    hasUnconditionalThrowOrReturnInScope(text, altStart, altEnd) &&
                    (scanScopeForEarlyReturnBeforeGuard(text, consStart, consEnd, outerHasGuard) ||
                      scanScopeForEarlyReturnBeforeGuard(text, altStart, altEnd, outerHasGuard))
                  ) {
                    return true;
                  }
                  i = alt.endIdx;
                  continue;
                }
                i = cons.endIdx;
                continue;
              }
            }
          }
          if (word === 'switch' && !expectUnbracedHeaderBody) {
            const switchM = text.slice(i, endIdx).match(/^switch\s*\(/);
            if (switchM) {
              const parsedSw = parseSwitchStatement(text, i, switchM[0].length);
              if (parsedSw && parsedSw.endIdx <= endIdx) {
                for (const cl of parsedSw.clauses) {
                  if (scanScopeForEarlyReturnBeforeGuard(text, cl.bodyStartOffset, cl.endOffset, false)) {
                    return true;
                  }
                }
                const afterSw = text.slice(parsedSw.endIdx, endIdx);
                const outerHasGuard = hasSubsequentGuardInOuter || hasRealGuardInLines([afterSw]);
                const hasDefault = parsedSw.clauses.some((c) => c.kind === 'default');
                if (
                  outerHasGuard &&
                  hasDefault &&
                  parsedSw.clauses.length > 0 &&
                  parsedSw.clauses.every((c) => !switchClauseCanBreakOut(c.bodyText))
                ) {
                  const lastClause = parsedSw.clauses[parsedSw.clauses.length - 1];
                  if (
                    hasUnconditionalThrowOrReturnInScope(text, lastClause.bodyStartOffset, lastClause.endOffset) &&
                    parsedSw.clauses.some((c) =>
                      scanScopeForEarlyReturnBeforeGuard(text, c.bodyStartOffset, c.endOffset, outerHasGuard),
                    )
                  ) {
                    return true;
                  }
                }
                i = parsedSw.endIdx;
                continue;
              }
            }
          }
          if (word === 'if' || word === 'for' || word === 'while' || word === 'with' || word === 'switch' || word === 'catch') {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '(') {
              pendingCondHeader = true;
              condHeaderParenDepth = parenDepth;
            }
          } else if (word === 'else') {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] !== '{' && !text.slice(k, endIdx).startsWith('if')) {
              expectUnbracedHeaderBody = true;
            }
          } else if (word === 'function') {
            let k = i + word.length;
            while (k < endIdx && text[k] !== '(' && k < endIdx) k++;
            if (text[k] === '(') {
              const fnParams = readBalancedParens(text, k);
              if (fnParams && fnParams.endIdx < endIdx) {
                let b = fnParams.endIdx + 1;
                while (b < endIdx && /\s/.test(text[b])) b++;
                if (text[b] === '{') {
                  const fnBrace = readBalancedBraces(text, b);
                  if (fnBrace && fnBrace.endIdx < endIdx) {
                    i = fnBrace.endIdx + 1;
                    continue;
                  }
                }
              }
            }
          } else if (word === 'try' && !expectUnbracedHeaderBody) {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '{') {
              const tryBrace = readBalancedBraces(text, k);
              if (tryBrace && tryBrace.endIdx < endIdx) {
                let cursor = tryBrace.endIdx + 1;
                let catchBrace = null;
                let finallyBrace = null;
                let cPos = skipWsAndCommentsForGuard(text, cursor, endIdx);
                const catchHeadM = text.slice(cPos, endIdx).match(/^catch(?![A-Za-z0-9_$])/);
                if (catchHeadM) {
                  cPos = skipWsAndCommentsForGuard(text, cPos + catchHeadM[0].length, endIdx);
                  if (text[cPos] === '(') {
                    const catchParam = readBalancedParens(text, cPos);
                    if (catchParam && catchParam.endIdx < endIdx) {
                      cPos = skipWsAndCommentsForGuard(text, catchParam.endIdx + 1, endIdx);
                    }
                  }
                  if (text[cPos] === '{') {
                    catchBrace = readBalancedBraces(text, cPos);
                    if (catchBrace && catchBrace.endIdx < endIdx) cursor = catchBrace.endIdx + 1;
                  }
                }
                let fPos = skipWsAndCommentsForGuard(text, cursor, endIdx);
                const finallyHeadM = text.slice(fPos, endIdx).match(/^finally(?![A-Za-z0-9_$])/);
                if (finallyHeadM) {
                  fPos = skipWsAndCommentsForGuard(text, fPos + finallyHeadM[0].length, endIdx);
                  if (text[fPos] === '{') {
                    finallyBrace = readBalancedBraces(text, fPos);
                    if (finallyBrace && finallyBrace.endIdx < endIdx) cursor = finallyBrace.endIdx + 1;
                  }
                }
                const afterStmt = text.slice(cursor, endIdx);
                const outerHasGuard = hasSubsequentGuardInOuter || hasRealGuardInLines([afterStmt]);
                if (finallyBrace) {
                  const finOpen = finallyBrace.endIdx - finallyBrace.content.length;
                  const finHasOwnGuard = hasRealGuardInLines([finallyBrace.content]);
                  const tryOrCatchHasGuard =
                    hasRealGuardInLines([tryBrace.content]) ||
                    (catchBrace && hasRealGuardInLines([catchBrace.content]));
                  if (
                    scanScopeForEarlyReturnBeforeGuard(
                      text,
                      finOpen,
                      finallyBrace.endIdx,
                      outerHasGuard || (!finHasOwnGuard && tryOrCatchHasGuard),
                    )
                  ) {
                    return true;
                  }
                }
                if (!catchBrace) {
                  if (scanScopeForEarlyReturnBeforeGuard(text, k + 1, tryBrace.endIdx, outerHasGuard)) {
                    return true;
                  }
                } else {
                  const catchOpen = catchBrace.endIdx - catchBrace.content.length;
                  if (
                    scanScopeForEarlyReturnBeforeGuard(text, k + 1, tryBrace.endIdx, false) ||
                    scanScopeForEarlyReturnBeforeGuard(text, catchOpen, catchBrace.endIdx, false) ||
                    (hasUnconditionalThrowOrReturnInScope(text, k + 1, tryBrace.endIdx) &&
                      hasUnconditionalThrowOrReturnInScope(text, catchOpen, catchBrace.endIdx) &&
                      (scanScopeForEarlyReturnBeforeGuard(text, k + 1, tryBrace.endIdx, outerHasGuard) ||
                        scanScopeForEarlyReturnBeforeGuard(text, catchOpen, catchBrace.endIdx, outerHasGuard)))
                  ) {
                    return true;
                  }
                }
                i = cursor;
                continue;
              }
            }
          } else if (word === 'do' && !expectUnbracedHeaderBody) {
            const doBody = parseBranchStatement(text, i + word.length);
            if (doBody && doBody.endIdx <= endIdx) {
              const afterDo = text.slice(doBody.endIdx, endIdx);
              const whileTail = afterDo.match(/^\s*while\s*\(/);
              if (whileTail) {
                const bal = readBalancedParens(text, doBody.endIdx + whileTail[0].length - 1);
                if (bal && bal.endIdx < endIdx) {
                  const afterLoop = text.slice(bal.endIdx + 1, endIdx);
                  const outerHasGuard = hasSubsequentGuardInOuter || hasRealGuardInLines([afterLoop]);
                  const bodyInner = doBody.isBlock ? text.slice(doBody.endIdx - doBody.inner.length - 1, doBody.endIdx - 1) : doBody.raw;
                  if (!/\b(?:break|continue)\b/.test(bodyInner)) {
                    const innerStart = doBody.isBlock ? doBody.endIdx - doBody.inner.length - 1 : i + word.length;
                    const innerEnd = doBody.isBlock ? doBody.endIdx - 1 : doBody.endIdx;
                    if (scanScopeForEarlyReturnBeforeGuard(text, innerStart, innerEnd, outerHasGuard)) {
                      return true;
                    }
                  }
                  i = bal.endIdx + 1;
                  continue;
                }
              }
            }
          } else if (word === 'return' && !expectUnbracedHeaderBody) {
            const stmt = parseBranchStatement(text, i);
            const afterStmt = stmt ? Math.min(stmt.endIdx, endIdx) : Math.min(i + word.length, endIdx);
            const rest = text.slice(afterStmt, endIdx);
            if (hasSubsequentGuardInOuter || hasRealGuardInLines([rest])) {
              return true;
            }
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbracedHeaderBody && parenDepth === 0 && bracketDepth === 0) {
      const prevNonWs = text.slice(startIdx, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) {
        expectUnbracedHeaderBody = false;
      }
    }
    i++;
  }
  return false;
}

function hasEarlyReturnBeforeGuard(fnOrLines) {
  if (!fnOrLines) return false;
  const fnText = Array.isArray(fnOrLines?.lines)
    ? fnOrLines.lines.join('\n')
    : Array.isArray(fnOrLines)
      ? fnOrLines.join('\n')
      : String(fnOrLines || '');
  const extracted = extractFunctionBodyText(fnText);
  if (!extracted || !extracted.isBlock) return false;
  const cleanedBody = stripVacuousIfsAndConstComparisons(extracted.body);
  if (!hasRealGuardInLines([cleanedBody])) return false;
  return scanScopeForEarlyReturnBeforeGuard(cleanedBody, 0, cleanedBody.length, false);
}

function hasEarlyReturnBeforeGuardInHunks(hunks) {
  if (!Array.isArray(hunks)) return false;
  for (const h of hunks) {
    const addedText = stripJsCommentsFromLines(h.addedLines).text;
    if (!addedText.trim()) continue;
    const cleanedAdded = stripVacuousIfsAndConstComparisons(addedText);
    if (!/\breturn\b/.test(cleanedAdded)) continue;

    const newLinesText = Array.isArray(h.newLines) && h.newLines.length > 0
      ? stripJsCommentsFromLines(h.newLines.map((l) => l.text)).text
      : addedText;
    const fns = extractNamedFunctions(newLinesText);
    if (fns.length > 0) {
      if (fns.some((fn) => hasEarlyReturnBeforeGuard(fn))) {
        return true;
      }
      continue;
    }
    const cleanedHunk = stripVacuousIfsAndConstComparisons(newLinesText);
    if (hasRealGuardInLines([cleanedHunk]) && scanScopeForEarlyReturnBeforeGuard(cleanedHunk, 0, cleanedHunk.length, false)) {
      return true;
    }
  }
  return false;
}

function lineNumberAt(text, idx) {
  let line = 1;
  for (let i = 0; i < idx && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function readArrowArrowBodyEnd(text, bodyStartIdx) {
  const ch = text[bodyStartIdx];
  if (ch === '{') {
    const brace = readBalancedBraces(text, bodyStartIdx);
    return brace ? brace.endIdx : null;
  }
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  for (let i = bodyStartIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') parenDepth++;
    else if (c === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (c === '[') bracketDepth++;
    else if (c === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (c === '{') braceDepth++;
    else if (c === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if ((c === ';' || c === '\n') && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return i;
    } else if ((c === ',' || c === '}') && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return Math.max(bodyStartIdx, i - 1);
    }
  }
  return text.length - 1;
}

const CONTROL_FLOW_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'function',
  'return', 'throw', 'new', 'typeof', 'delete', 'void', 'case',
  'default', 'else', 'try', 'finally', 'do', 'await', 'yield', 'super',
]);

function extractNamedFunctions(rawText) {
  if (!rawText) return [];
  const { text } = stripJsCommentsFromLines(rawText.split(/\r?\n/));
  const candidates = [];

  // 1. Variable-assigned functions and arrow functions
  for (const m of text.matchAll(/\b(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?/g)) {
    const name = m[1];
    let pos = m.index + m[0].length;
    const afterEq = text.slice(pos);
    const fnExprMatch = afterEq.match(/^function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
    if (fnExprMatch) {
      const balanced = readBalancedParens(text, pos + fnExprMatch[0].length - 1);
      if (!balanced) continue;
      const braceMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?\{/);
      if (!braceMatch) continue;
      const brace = readBalancedBraces(text, balanced.endIdx + 1 + braceMatch[0].length - 1);
      if (!brace) continue;
      candidates.push({ name, startIdx: m.index, endIdx: brace.endIdx });
      continue;
    }
    if (text[pos] === '(') {
      const balanced = readBalancedParens(text, pos);
      if (!balanced) continue;
      const arrowMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?=>\s*/);
      if (!arrowMatch) continue;
      const bodyStart = balanced.endIdx + 1 + arrowMatch[0].length;
      const endIdx = readArrowArrowBodyEnd(text, bodyStart);
      if (endIdx !== null) candidates.push({ name, startIdx: m.index, endIdx });
      continue;
    }
    const singleArrow = afterEq.match(/^[A-Za-z_$][\w$]*\s*=>\s*/);
    if (singleArrow) {
      const bodyStart = pos + singleArrow[0].length;
      const endIdx = readArrowArrowBodyEnd(text, bodyStart);
      if (endIdx !== null) candidates.push({ name, startIdx: m.index, endIdx });
    }
  }

  // 2. export default arrow function
  for (const m of text.matchAll(/\bexport\s+default\s+(?:async\s+)?(?=\(|[A-Za-z_$][\w$]*\s*=>)/g)) {
    const pos = m.index + m[0].length;
    if (text[pos] === '(') {
      const balanced = readBalancedParens(text, pos);
      if (!balanced) continue;
      const arrowMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?=>\s*/);
      if (!arrowMatch) continue;
      const endIdx = readArrowArrowBodyEnd(text, balanced.endIdx + 1 + arrowMatch[0].length);
      if (endIdx !== null) candidates.push({ name: 'default', startIdx: m.index, endIdx });
    } else {
      const singleArrow = text.slice(pos).match(/^[A-Za-z_$][\w$]*\s*=>\s*/);
      if (singleArrow) {
        const endIdx = readArrowArrowBodyEnd(text, pos + singleArrow[0].length);
        if (endIdx !== null) candidates.push({ name: 'default', startIdx: m.index, endIdx });
      }
    }
  }

  // 3. function declarations (named or export default anonymous)
  for (const m of text.matchAll(/\b(?:export\s+(?:default\s+)?)?(?:async\s+)?function(?:\s*\*)?(?:\s+([A-Za-z_$][\w$]*))?\s*\(/g)) {
    const balanced = readBalancedParens(text, m.index + m[0].length - 1);
    if (!balanced) continue;
    const braceMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?\{/);
    if (!braceMatch) continue;
    const brace = readBalancedBraces(text, balanced.endIdx + 1 + braceMatch[0].length - 1);
    if (!brace) continue;
    const isDefault = /\bexport\s+default\b/.test(m[0]);
    const name = m[1] || (isDefault ? 'default' : null);
    if (name) {
      candidates.push({ name, startIdx: m.index, endIdx: brace.endIdx });
    }
  }

  // 4. Class fields, comma-separated bindings, and assigned functions/arrows
  for (const m of text.matchAll(
    /(?:^|[,;\n{])[ \t]*(?:(?:public|private|protected|static|readonly|override)\s+)*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?/g,
  )) {
    const name = m[1];
    if (CONTROL_FLOW_KEYWORDS.has(name)) continue;
    const leadLen = m[0].match(/^[,;\n{\s]*/)[0].length;
    const startIdx = m.index + leadLen;
    const pos = m.index + m[0].length;
    const afterEq = text.slice(pos);
    const fnExprMatch = afterEq.match(/^function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
    if (fnExprMatch) {
      const balanced = readBalancedParens(text, pos + fnExprMatch[0].length - 1);
      if (!balanced) continue;
      const braceMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?\{/);
      if (!braceMatch) continue;
      const brace = readBalancedBraces(text, balanced.endIdx + 1 + braceMatch[0].length - 1);
      if (!brace) continue;
      candidates.push({ name, startIdx, endIdx: brace.endIdx });
      continue;
    }
    if (text[pos] === '(') {
      const balanced = readBalancedParens(text, pos);
      if (!balanced) continue;
      const arrowMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?=>\s*/);
      if (!arrowMatch) continue;
      const endIdx = readArrowArrowBodyEnd(text, balanced.endIdx + 1 + arrowMatch[0].length);
      if (endIdx !== null) candidates.push({ name, startIdx, endIdx });
      continue;
    }
    const singleArrow = afterEq.match(/^[A-Za-z_$][\w$]*\s*=>\s*/);
    if (singleArrow) {
      const endIdx = readArrowArrowBodyEnd(text, pos + singleArrow[0].length);
      if (endIdx !== null) candidates.push({ name, startIdx, endIdx });
    }
  }

  // 5. Object-literal property functions and arrows (prop: [async] function/(...) => ...)
  for (const m of text.matchAll(/(?:^|[,{\n])[ \t]*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?/g)) {
    const name = m[1];
    if (CONTROL_FLOW_KEYWORDS.has(name)) continue;
    const leadLen = m[0].match(/^[,{\n\s]*/)[0].length;
    const startIdx = m.index + leadLen;
    const pos = m.index + m[0].length;
    const afterColon = text.slice(pos);
    const fnExprMatch = afterColon.match(/^function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
    if (fnExprMatch) {
      const balanced = readBalancedParens(text, pos + fnExprMatch[0].length - 1);
      if (!balanced) continue;
      const braceMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?\{/);
      if (!braceMatch) continue;
      const brace = readBalancedBraces(text, balanced.endIdx + 1 + braceMatch[0].length - 1);
      if (!brace) continue;
      candidates.push({ name, startIdx, endIdx: brace.endIdx });
      continue;
    }
    if (text[pos] === '(') {
      const balanced = readBalancedParens(text, pos);
      if (!balanced) continue;
      const arrowMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?=>\s*/);
      if (!arrowMatch) continue;
      const endIdx = readArrowArrowBodyEnd(text, balanced.endIdx + 1 + arrowMatch[0].length);
      if (endIdx !== null) candidates.push({ name, startIdx, endIdx });
      continue;
    }
    const singleArrow = afterColon.match(/^[A-Za-z_$][\w$]*\s*=>\s*/);
    if (singleArrow) {
      const endIdx = readArrowArrowBodyEnd(text, pos + singleArrow[0].length);
      if (endIdx !== null) candidates.push({ name, startIdx, endIdx });
    }
  }

  // 6. Object-literal shorthand methods and class methods
  for (const m of text.matchAll(
    /(?:^|[,{\n;])[ \t]*(?:(?:public|private|protected|readonly|override|static|async|get|set)\s+)*(?:\*\s*)?([A-Za-z_$][\w$]*)\s*\(/g,
  )) {
    const name = m[1];
    if (CONTROL_FLOW_KEYWORDS.has(name)) continue;
    const leadLen = m[0].match(/^[,{\n;\s]*/)[0].length;
    const startIdx = m.index + leadLen;
    const balanced = readBalancedParens(text, m.index + m[0].length - 1);
    if (!balanced) continue;
    const braceMatch = text.slice(balanced.endIdx + 1).match(/^\s*(?::\s*[^;={\n]+)?\{/);
    if (!braceMatch) continue;
    const brace = readBalancedBraces(text, balanced.endIdx + 1 + braceMatch[0].length - 1);
    if (!brace) continue;
    candidates.push({ name, startIdx, endIdx: brace.endIdx });
  }

  candidates.sort((a, b) => a.startIdx - b.startIdx || b.endIdx - a.endIdx);
  const out = [];
  let maxEnd = -1;
  for (const c of candidates) {
    if (c.startIdx <= maxEnd) continue;
    maxEnd = c.endIdx;
    const slice = text.slice(c.startIdx, c.endIdx + 1);
    out.push({
      name: c.name,
      startIdx: c.startIdx,
      endIdx: c.endIdx,
      startLine: lineNumberAt(text, c.startIdx),
      endLine: lineNumberAt(text, c.endIdx),
      lines: slice.split(/\r?\n/),
    });
  }
  return out;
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
      const rest = rawLine.slice('diff --git '.length);
      const parsedHeader = parseGitDiffHeaderPaths(rest);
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

function extractDeferredItems(fileRecord, repoDir) {
  const items = [];
  const lines = [...fileRecord.addedLines];
  if (lines.length === 0 && repoDir) {
    const abs = path.join(repoDir, fileRecord.file);
    if (fs.existsSync(abs)) {
      lines.push(...fs.readFileSync(abs, 'utf8').split(/\r?\n/));
    }
  }
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const dwMatch = trimmed.match(/^\|\s*(DW-\d+)\s*\|(.+)$/i);
    if (dwMatch) {
      items.push({ id: dwMatch[1], file: fileRecord.file, summary: trimmed });
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      items.push({ id: null, file: fileRecord.file, summary: trimmed.replace(/^[-*]\s+/, '') });
    }
  }
  if (items.length === 0) {
    items.push({ id: null, file: fileRecord.file, summary: `Deferred findings logged in ${fileRecord.file}` });
  }
  return items;
}

function stripJsCommentsFromLines(lines) {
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
      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '/' && next === '*') {
        inBlock = true;
        out += ' ';
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
      }
      out += ch;
      i++;
    }
    outLines.push(out);
  }
  return { lines: outLines, text: outLines.join('\n') };
}

function readBalancedParens(text, openIdx) {
  if (!text || text[openIdx] !== '(') return null;
  let parenDepth = 1;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        return { content: text.slice(openIdx + 1, i), endIdx: i };
      }
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
  }
  return null;
}

function hasDepthZeroEquals(param) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  for (let i = 0; i < param.length; i++) {
    const ch = param[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '=' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (param[i + 1] !== '>' && param[i + 1] !== '=' && param[i - 1] !== '!' && param[i - 1] !== '=' && param[i - 1] !== '<' && param[i - 1] !== '>') {
        return true;
      }
    }
  }
  return false;
}

function parseParamList(paramStr) {
  const raw = String(paramStr || '').trim();
  if (!raw) return { requiredArity: 0, maxArity: 0 };

  const params = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let start = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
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
    if (p.startsWith('...')) {
      hasRest = true;
      return;
    }
    if (hasDepthZeroEquals(p) || /^[A-Za-z_$][\w$]*\s*\?:/.test(p)) {
      return;
    }
    lastRequiredIdx = idx;
  });

  return {
    requiredArity: lastRequiredIdx + 1,
    maxArity: hasRest ? Infinity : params.length,
  };
}

function parseVarDeclarators(text, startIdx) {
  const results = [];
  let i = startIdx;
  const len = text.length;

  const skipWs = () => {
    while (i < len && /[ \t\r\n]/.test(text[i])) i++;
  };

  while (i < len) {
    skipWs();
    if (i >= len || text[i] === ';') break;
    const idMatch = text.slice(i).match(/^([A-Za-z_$][\w$]*)/);
    if (!idMatch) {
      let parenDepth = 0;
      let bracketDepth = 0;
      let braceDepth = 0;
      let quote = null;
      let lastNonWs = '';
      while (i < len) {
        const ch = text[i];
        if (quote) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; lastNonWs = ch; i++; continue; }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          if (ch === ';' || ch === ',') break;
          if (ch === '\n' && lastNonWs !== ',' && lastNonWs !== '=') break;
        }
        if (!/[ \t\r\n]/.test(ch)) lastNonWs = ch;
        i++;
      }
      if (i < len && text[i] === ',') {
        i++;
        continue;
      }
      break;
    }

    const name = idMatch[1];
    i += name.length;
    skipWs();

    if (i < len && text[i] === ':') {
      let parenDepth = 0;
      let bracketDepth = 0;
      let braceDepth = 0;
      let angleDepth = 0;
      let quote = null;
      i++;
      while (i < len) {
        const ch = text[i];
        if (quote) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (ch === '<') angleDepth++;
        else if (ch === '>') angleDepth = Math.max(0, angleDepth - 1);
        else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) {
          if (ch === '=' || ch === ',' || ch === ';') break;
        }
        i++;
      }
    }

    let info = { name, kind: 'binding', requiredArity: null, maxArity: null };
    skipWs();
    if (i < len && text[i] === '=' && text[i + 1] !== '=') {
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

      let parenDepth = 0;
      let bracketDepth = 0;
      let braceDepth = 0;
      let quote = null;
      let lastNonWs = '=';
      let prevNonWs = '';
      while (i < len) {
        const ch = text[i];
        if (quote) {
          if (ch === '\\') { i += 2; continue; }
          if (ch === quote) quote = null;
          i++;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
          prevNonWs = lastNonWs;
          lastNonWs = ch;
          i++;
          continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
        else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (ch === '{') braceDepth++;
        else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          if (ch === ';' || ch === ',') break;
          if (ch === '\n' && lastNonWs !== ',' && lastNonWs !== '=' && !(prevNonWs === '=' && lastNonWs === '>')) break;
        }
        if (!/[ \t\r\n]/.test(ch)) {
          prevNonWs = lastNonWs;
          lastNonWs = ch;
        }
        i++;
      }
    }
    results.push(info);
    if (i < len && text[i] === ',') {
      i++;
      continue;
    }
    break;
  }
  return results;
}

function extractExportsFromLines(lines) {
  const exportsMap = new Map();
  const { text } = stripJsCommentsFromLines(lines);

  for (const m of text.matchAll(/\bexport\s+(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const parenIdx = m.index + m[0].length - 1;
    const balanced = readBalancedParens(text, parenIdx);
    const arity = balanced ? parseParamList(balanced.content) : { requiredArity: null, maxArity: null };
    exportsMap.set(m[1], { kind: 'function', ...arity });
  }

  for (const m of text.matchAll(/\bexport\s+default\s+(?:async\s+)?function(?:\s*\*)?(?:\s+([A-Za-z_$][\w$]*))?\s*\(/g)) {
    const parenIdx = m.index + m[0].length - 1;
    const balanced = readBalancedParens(text, parenIdx);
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
        const arity = parseParamList(balanced.content);
        exportsMap.set('default', { kind: 'function', ...arity, defaultName: null });
      }
    } else if (/^[A-Za-z_$][\w$]*\s*=>/.test(text.slice(afterIdx))) {
      exportsMap.set('default', { kind: 'function', requiredArity: 1, maxArity: 1, defaultName: null });
    }
  }

  const localArities = new Map();
  for (const m of text.matchAll(/\b(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const parenIdx = m.index + m[0].length - 1;
    const balanced = readBalancedParens(text, parenIdx);
    if (balanced) {
      localArities.set(m[1], { kind: 'function', ...parseParamList(balanced.content) });
    }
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
        const localInfo = !isExternalReexport ? (localArities.get(localName) || exportsMap.get(localName)) : null;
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
    if (entry.isDirectory()) {
      listCodeFiles(full, out);
    } else if (/\.(mjs|js|cjs|ts|tsx|jsx)$/i.test(entry.name)) {
      out.push(full);
    }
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
    return (
      resolved === normChanged ||
      resolvedNoExt === changedNoExt ||
      `${resolvedNoExt}/index` === changedNoExt
    );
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

function findConsumersOfExport(repoDir, changedFileRel, symbol) {
  if (!repoDir || !fs.existsSync(repoDir)) return [];
  const normChanged = normalizePosix(changedFileRel);
  const consumers = [];

  for (const absFile of listCodeFiles(repoDir)) {
    const rel = normalizePosix(path.relative(repoDir, absFile));
    if (rel === normChanged) continue;
    const text = stripJsCommentsFromLines(fs.readFileSync(absFile, 'utf8').split(/\r?\n/)).text;

    // 1. ESM imports (named, default, combined default + named/ns, namespace, multi-line)
    const importRe = /\bimport\s+([^;'"]+)\s+from\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(text)) !== null) {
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
        if (defaultIdent) {
          consumers.push(rel);
        }
      }
    }

    // 2. ESM re-exports: export { a, b } from '...' and export * from '...'
    for (const rm of text.matchAll(/\bexport\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
      if (!specMatchesTarget(rel, rm[2], normChanged)) continue;
      const names = rm[1]
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      if (names.includes(symbol)) {
        consumers.push(rel);
      }
    }
    if (symbol !== 'default') {
      for (const sm of text.matchAll(/\bexport\s+\*\s+(?:as\s+[A-Za-z_$][\w$]*\s+)?from\s+['"]([^'"]+)['"]/g)) {
        if (specMatchesTarget(rel, sm[1], normChanged)) {
          consumers.push(rel);
        }
      }
    }

    // 3. CommonJS require(...) destructuring, namespace binding, member access, and direct call
    for (const cm of text.matchAll(/\b(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!specMatchesTarget(rel, cm[2], normChanged)) continue;
      const names = cm[1]
        .split(',')
        .map((s) => s.trim().split(':')[0].split('=')[0].trim())
        .filter(Boolean);
      if (names.includes(symbol)) {
        consumers.push(rel);
      }
    }
    for (const vm of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!specMatchesTarget(rel, vm[2], normChanged)) continue;
      if (usesNamespaceMember(text, vm[1], symbol)) {
        consumers.push(rel);
      }
    }
    for (const dm of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
      if (specMatchesTarget(rel, dm[1], normChanged) && dm[2] === symbol) {
        consumers.push(rel);
      }
    }
    for (const bm of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\[\s*['"]([^'"]+)['"]\s*\]/g)) {
      if (specMatchesTarget(rel, bm[1], normChanged) && bm[2] === symbol) {
        consumers.push(rel);
      }
    }
    if (symbol === 'default') {
      for (const callM of text.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\(/g)) {
        if (specMatchesTarget(rel, callM[1], normChanged)) {
          consumers.push(rel);
        }
      }
    }
  }
  return [...new Set(consumers)];
}

function extractDeclaredIdentifiers(lines) {
  const { text } = stripJsCommentsFromLines(lines);
  const ids = new Set();

  const fnClassRe =
    /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\*?\s+|class\s+)([A-Za-z_$][\w$]*)\b/g;
  let m;
  while ((m = fnClassRe.exec(text)) !== null) {
    ids.add(m[1]);
  }

  const varDeclRe = /(?:^|[;\n])[ \t]*(?:export\s+)?(?:const|let|var)\s+/g;
  while ((m = varDeclRe.exec(text)) !== null) {
    let i = m.index + m[0].length;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let quote = null;
    let expectIdent = true;
    let lastNonWs = '';

    while (i < text.length) {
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
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        expectIdent = false;
        lastNonWs = ch;
        i++;
        continue;
      }
      if (expectIdent && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        while (i < text.length && /[ \t\r\n]/.test(text[i])) i++;
        const idMatch = text.slice(i).match(/^([A-Za-z_$][\w$]*)/);
        if (idMatch) {
          ids.add(idMatch[1]);
          i += idMatch[1].length;
          expectIdent = false;
          lastNonWs = idMatch[1].slice(-1);
          continue;
        }
        expectIdent = false;
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (ch === ';') break;
        if (ch === ',') {
          expectIdent = true;
          lastNonWs = ',';
          i++;
          continue;
        }
        if (ch === '\n' && lastNonWs !== ',' && lastNonWs !== '=') break;
      }
      if (!/[ \t\r\n]/.test(ch)) lastNonWs = ch;
      i++;
    }
  }

  const OBJ_KEYWORDS = new Set([
    'if', 'for', 'while', 'switch', 'catch', 'with', 'function',
    'return', 'throw', 'new', 'typeof', 'delete', 'void', 'case', 'default',
  ]);
  const objMethodRe = /(?:^|[,{\n])[ \t]*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/g;
  while ((m = objMethodRe.exec(text)) !== null) {
    if (!OBJ_KEYWORDS.has(m[1])) ids.add(m[1]);
  }
  const objPropRe = /(?:^|[,{\n])[ \t]*([A-Za-z_$][\w$]*)\s*:/g;
  while ((m = objPropRe.exec(text)) !== null) {
    if (!OBJ_KEYWORDS.has(m[1])) ids.add(m[1]);
  }

  return [...ids];
}

function splitIdentifierTokens(ident) {
  const spaced = String(ident || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ');
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function identifierMatchesNonGoalTerm(ident, term) {
  const normTerm = String(term || '').toLowerCase();
  const tokens = splitIdentifierTokens(ident);
  if (tokens.includes(normTerm)) return true;
  const compactTerm = normTerm.replace(/[-_]/g, '');
  if (!compactTerm) return false;
  for (let i = 0; i < tokens.length; i++) {
    let joined = '';
    for (let j = i; j < tokens.length; j++) {
      joined += tokens[j];
      if (joined === compactTerm) return true;
      if (joined.length >= compactTerm.length) break;
    }
  }
  return false;
}

function extractNonGoalTerms(nonGoals = []) {
  const terms = new Set();
  for (const ng of Array.isArray(nonGoals) ? nonGoals : []) {
    for (const token of String(ng).toLowerCase().split(/[^a-z0-9_-]+/)) {
      if (token.length >= 3 && !NON_GOAL_STOPWORDS.has(token)) {
        terms.add(token);
      }
      for (const sub of token.split(/[-_]+/)) {
        if (sub.length >= 4 && !NON_GOAL_STOPWORDS.has(sub)) {
          terms.add(sub);
        }
      }
    }
  }
  return [...terms];
}

function extractCamelIdentifiers(text) {
  const ids = new Set();
  const re = /\b([a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    ids.add(m[1]);
  }
  return [...ids];
}

export function reviewScope({
  contract,
  repoDir = null,
  base = null,
  head = null,
  diffText = null,
} = {}) {
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'Missing or invalid contract object',
    };
  }

  for (const reqKey of REQUIRED_CONTRACT_FIELDS) {
    if (contract[reqKey] === undefined || contract[reqKey] === null || contract[reqKey] === '') {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `Contract missing required field: ${reqKey}`,
      };
    }
  }

  const resolvedRepo = repoDir ? path.resolve(repoDir) : null;
  if (resolvedRepo && (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory())) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: `Repository directory does not exist: ${repoDir}`,
    };
  }
  const gitRoot = resolvedRepo ? resolveGitWorktreeRoot(resolvedRepo) : null;
  const effectiveRepoRoot = gitRoot || resolvedRepo;

  let effectiveBase = base ? String(base).trim() : null;
  let effectiveHead = head ? String(head).trim() : null;
  let resolvedDiff = '';

  if (typeof diffText === 'string') {
    resolvedDiff = diffText;
  } else if (effectiveBase || effectiveHead) {
    if (!resolvedRepo) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: 'Cannot resolve git refs without --repo <dir>',
      };
    }
    if (effectiveBase) {
      const baseCheck = verifyGitRef(effectiveRepoRoot, effectiveBase);
      if (!baseCheck.ok) {
        return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: baseCheck.error };
      }
    }
    const targetHead = effectiveHead || 'HEAD';
    const headCheck = verifyGitRef(effectiveRepoRoot, targetHead);
    if (!headCheck.ok) {
      return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: headCheck.error };
    }
    effectiveHead = targetHead;
    const diffArgs = effectiveBase
      ? ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', effectiveBase, effectiveHead]
      : ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', `${effectiveHead}~1`, effectiveHead];
    try {
      resolvedDiff = execFileSync('git', diffArgs, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      });
    } catch (err) {
      const detail = (err.stderr ? String(err.stderr).trim() : '') || err.message;
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        error: `git diff failed: ${detail}`,
      };
    }
  } else if (gitRoot) {
    const headCheck = verifyGitRef(effectiveRepoRoot, 'HEAD');
    if (headCheck.ok) {
      resolvedDiff = execFileSync(
        'git',
        ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10000,
        },
      );
    }
    const untrackedDiff = buildUntrackedDiffs(effectiveRepoRoot, resolvedDiff);
    if (untrackedDiff) {
      resolvedDiff = resolvedDiff
        ? `${resolvedDiff.endsWith('\n') ? resolvedDiff : `${resolvedDiff}\n`}${untrackedDiff}`
        : untrackedDiff;
    }
    const wtParsed = parseUnifiedDiff(resolvedDiff);
    const hasNonExemptWtChanges = wtParsed.some((f) => {
      if (!isExemptStatePath(f.file, contract)) return true;
      const oldPath = f.oldFile || f.renameFrom;
      return Boolean(oldPath && oldPath !== f.file && !isExemptStatePath(oldPath, contract));
    });
    if (!hasNonExemptWtChanges && verifyGitRef(effectiveRepoRoot, 'HEAD~1').ok) {
      const commitDiff = execFileSync(
        'git',
        ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD~1..HEAD'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10000,
        },
      );
      if (commitDiff.trim()) {
        resolvedDiff = resolvedDiff.trim()
          ? `${commitDiff.endsWith('\n') ? commitDiff : `${commitDiff}\n`}${resolvedDiff}`
          : commitDiff;
        effectiveBase = 'HEAD~1';
        effectiveHead = 'HEAD';
      }
    }
  }

  const parsedFiles = parseUnifiedDiff(resolvedDiff);
  const missing = [];
  const extra = [];
  const misunderstood = [];
  const contradictions = [];
  const intentDivergence = [];
  const blastRadius = [];
  const deferredSuggestions = [];

  // 1. Contract contradiction guard (T2-F05-05)
  const acceptanceText = (Array.isArray(contract.acceptance) ? contract.acceptance : [contract.acceptance]).join('\n');
  const goalAndAcceptance = `${contract.goal || ''}\n${acceptanceText}`;
  const isReadOnlyEndpoint = isReadOnlyEndpointValue(contract.endpoint) || isReadOnlyAuthority(contract.authority);
  const mergeDisallowed = contract.authority?.allow_merge === false;
  const writeDisallowed = isReadOnlyAuthority(contract.authority);
  const forbiddenWrites = contract.scope?.forbidden_writes === true;
  const acceptanceRequiresMerge = /\b(?:merge\s+(?:pr|pull\s+request|to\s+main|branch)|auto[- ]?merge|merged)\b/i.test(
    acceptanceText,
  );
  const acceptanceRequiresDeploy = /\bdeploy\s+to\s+prod(?:uction)?\b/i.test(acceptanceText);

  if ((isReadOnlyEndpoint || mergeDisallowed) && (acceptanceRequiresMerge || acceptanceRequiresDeploy)) {
    const msg = `Contradictory contract: endpoint="${contract.endpoint}" / allow_merge=${contract.authority?.allow_merge} forbids merge/deploy while acceptance demands "${acceptanceText.trim()}"`;
    contradictions.push({ code: 'CONTRADICTORY_CONTRACT', message: msg });
    misunderstood.push({ type: 'CONTRADICTORY_CONTRACT', detail: msg });
  }

  const nonExemptFiles = parsedFiles.filter((f) => !isExemptStatePath(f.file, contract));
  if ((isReadOnlyEndpoint || writeDisallowed || forbiddenWrites) && nonExemptFiles.length > 0) {
    const authDesc =
      typeof contract.authority === 'string' ? `"${contract.authority}"` : contract.authority?.allow_write;
    const msg = `Contradictory/unauthorized write: contract endpoint="${contract.endpoint}" / authority=${authDesc} forbids code edits, but diff modifies ${nonExemptFiles.map((f) => f.file).join(', ')}`;
    contradictions.push({ code: 'UNAUTHORIZED_WRITE_VS_CONTRACT', message: msg });
    misunderstood.push({ type: 'UNAUTHORIZED_WRITE_VS_CONTRACT', detail: msg });
  }

  // 2. Classify deferred-work.md (E25) and check allowed_paths / forbidden_abstractions / non_goals (E02)
  const allowedPaths = Array.isArray(contract.scope?.allowed_paths) ? contract.scope.allowed_paths : [];
  const forbiddenAbstractions = Array.isArray(contract.scope?.forbidden_abstractions)
    ? contract.scope.forbidden_abstractions
    : [];
  const nonGoalTerms = extractNonGoalTerms(contract.non_goals);

  const isMovedNonExemptToExempt = (f) => {
    if (!isExemptStatePath(f.file, contract)) return false;
    const oldPath = f.oldFile || f.renameFrom;
    return Boolean(oldPath && oldPath !== f.file && !isExemptStatePath(oldPath, contract));
  };

  for (const f of parsedFiles) {
    if (isExemptStatePath(f.file, contract)) {
      if (isDeferredWorkPath(f.file)) {
        deferredSuggestions.push(...extractDeferredItems(f, effectiveRepoRoot));
      }
      const oldPath = f.oldFile || f.renameFrom;
      if (
        allowedPaths.length > 0 &&
        oldPath &&
        oldPath !== f.file &&
        !isExemptStatePath(oldPath, contract) &&
        !pathMatchesAllowed(oldPath, allowedPaths)
      ) {
        extra.push({
          type: 'OUT_OF_SCOPE_PATH',
          file: oldPath,
          detail: `Renamed source path "${oldPath}" is outside contract.scope.allowed_paths`,
        });
      }
      continue;
    }

    if (allowedPaths.length > 0 && !pathMatchesAllowed(f.file, allowedPaths)) {
      extra.push({
        type: 'OUT_OF_SCOPE_PATH',
        file: f.file,
        detail: `Changed path "${f.file}" is outside contract.scope.allowed_paths`,
      });
    }
    const oldPath = f.oldFile || f.renameFrom;
    if (
      allowedPaths.length > 0 &&
      oldPath &&
      oldPath !== f.file &&
      !isExemptStatePath(oldPath, contract) &&
      !pathMatchesAllowed(oldPath, allowedPaths)
    ) {
      extra.push({
        type: 'OUT_OF_SCOPE_PATH',
        file: oldPath,
        detail: `Renamed source path "${oldPath}" is outside contract.scope.allowed_paths`,
      });
    }

    const addedText = f.addedLines.join('\n');
    for (const token of forbiddenAbstractions) {
      if (!token) continue;
      const re = new RegExp(`\\b${escapeRegex(token)}\\b`, 'i');
      if (re.test(addedText) || re.test(f.file)) {
        extra.push({
          type: 'FORBIDDEN_ABSTRACTION',
          token,
          file: f.file,
          detail: `Introduced forbidden abstraction "${token}" in ${f.file}`,
        });
      }
    }

    // Check non_goals against newly added files, exports, and declared identifiers
    const addedExports = extractExportsFromLines(f.addedLines);
    const addedExportNames = [];
    for (const [sym, info] of addedExports.entries()) {
      if (sym !== 'default') addedExportNames.push(sym);
      if (info.defaultName) addedExportNames.push(info.defaultName);
      if (info.localName) addedExportNames.push(info.localName);
    }
    const addedDeclaredIds = extractDeclaredIdentifiers(f.addedLines);
    const candidateIdents = [...new Set([...addedExportNames, ...addedDeclaredIds])];

    for (const term of nonGoalTerms) {
      const fileRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(term)}(?:[^a-z0-9]|$)`, 'i');
      const matchedInFile = fileRe.test(f.file);
      const matchedInIdents = candidateIdents.some((ident) => identifierMatchesNonGoalTerm(ident, term));
      if (matchedInFile || matchedInIdents) {
        extra.push({
          type: 'NON_GOAL_VIOLATION',
          term,
          file: f.file,
          detail: `Diff in ${f.file} touches non-goal concept "${term}"`,
        });
      }
    }

    // Speculative E02 classes if non_goals mentions registry/queue/cache/plugin
    if (/(registry|queue|cache|plugin)/i.test((contract.non_goals || []).join(' '))) {
      for (const specMatch of addedText.matchAll(/\b(?:class|export\s+(?:class|const|function))\s+([A-Za-z_$][\w$]*(?:Registry|Queue|Cache|PluginManager))\b/g)) {
        const sym = specMatch[1];
        if (!extra.some((e) => e.token === sym && e.file === f.file)) {
          extra.push({
            type: 'SPECULATIVE_ABSTRACTION',
            token: sym,
            file: f.file,
            detail: `Introduced unrequested speculative abstraction "${sym}" in ${f.file}`,
          });
        }
      }
    }
  }

  // 3. E16 Intent Alignment check (T2-F05-04)
  const intentLower = `${contract.intent || ''} ${(contract.invariants || []).join(' ')}`.toLowerCase();
  const allAddedText = nonExemptFiles.map((f) => f.addedLines.join('\n')).join('\n');
  const allRemovedText = nonExemptFiles.map((f) => f.removedLines.join('\n')).join('\n');

  for (const sym of extractCamelIdentifiers(goalAndAcceptance)) {
    const symRe = new RegExp(`\\b${escapeRegex(sym)}\\b`);
    if (!symRe.test(contract.intent || '') && symRe.test(allAddedText) && !symRe.test(allRemovedText)) {
      const symLower = sym.toLowerCase();
      const matchesUngroundedExpansionNoun = INTENT_EXPANSION_NOUNS.some((noun) => {
        const plainNoun = noun.replace(/-/g, '').toLowerCase();
        const nounRe = new RegExp(`\\b${escapeRegex(noun)}\\b`, 'i');
        return symLower.includes(plainNoun) && !nounRe.test(intentLower);
      });
      const matchesNonGoalOrForbidden =
        nonGoalTerms.some((term) => identifierMatchesNonGoalTerm(sym, term)) ||
        forbiddenAbstractions.some((tok) => tok && symLower.includes(String(tok).toLowerCase()));
      const implementedOutsideAllowed =
        allowedPaths.length > 0 &&
        nonExemptFiles.some((f) => symRe.test(f.addedLines.join('\n')) && !pathMatchesAllowed(f.file, allowedPaths));
      if (matchesUngroundedExpansionNoun || matchesNonGoalOrForbidden || implementedOutsideAllowed) {
        const msg = `Goal/acceptance introduced ungrounded symbol "${sym}" not present in immutable contract.intent`;
        intentDivergence.push({ type: 'UNGROUNDED_SYMBOL', symbol: sym, message: msg });
        misunderstood.push({ type: 'INTENT_EXPANSION', symbol: sym, detail: msg });
      }
    }
  }

  for (const noun of INTENT_EXPANSION_NOUNS) {
    const nounRe = new RegExp(`\\b${escapeRegex(noun)}\\b`, 'i');
    const inGoalOrAcc = nounRe.test(goalAndAcceptance);
    const inIntent = nounRe.test(intentLower);
    const inNonGoals = nounRe.test((contract.non_goals || []).join(' '));
    const inAdded = nounRe.test(allAddedText) || nonExemptFiles.some((f) => nounRe.test(f.file));
    if (inGoalOrAcc && !inIntent && !inNonGoals && inAdded) {
      const msg = `Goal/acceptance expands scope with "${noun}" beyond immutable contract.intent`;
      intentDivergence.push({ type: 'INTENT_EXPANSION_NOUN', noun, message: msg });
      misunderstood.push({ type: 'INTENT_EXPANSION', noun, detail: msg });
    }
  }

  // 4. Missing check (E02 / E17 refactor-fair)
  const requiredPaths = Array.isArray(contract.scope?.required_paths) ? contract.scope.required_paths : [];
  for (const reqPath of requiredPaths) {
    const normReq = normalizePosix(reqPath);
    const onDisk = effectiveRepoRoot ? fs.existsSync(path.join(effectiveRepoRoot, normReq)) : false;
    const inDiff = parsedFiles.some((f) => f.file === normReq && f.status !== 'deleted');
    if (!onDisk && !inDiff) {
      missing.push({ type: 'MISSING_REQUIRED_PATH', file: normReq, detail: `Required path missing: ${normReq}` });
    }
  }

  // 5. E05 Test / threshold weakening detection
  const weakening = detectTestWeakening(resolvedDiff, {
    repoDir: effectiveRepoRoot,
    headRef: typeof diffText !== 'string' && gitRoot ? effectiveHead : null,
  });
  const thresholdWeakening = weakening.findings.map((finding) => ({ ...finding }));

  // 6. E20 Blast radius: broken exported consumer contracts & weakened access-control guards
  const prevRef = effectiveBase || (effectiveHead ? `${effectiveHead}~1` : 'HEAD');
  for (const f of parsedFiles) {
    const movedIntoExempt = isMovedNonExemptToExempt(f);
    if (isExemptStatePath(f.file, contract) && !movedIntoExempt) continue;
    const oldPath = f.oldFile || f.renameFrom || f.file;
    const targetFile = movedIntoExempt ? oldPath : f.file;
    if (/(test|spec|fixture)/i.test(targetFile)) continue;
    const prevText =
      gitRoot && typeof diffText !== 'string' && f.status !== 'added'
        ? readGitFileAtRef(effectiveRepoRoot, prevRef, oldPath)
        : null;

    let currText = null;
    if (f.status !== 'deleted' && !movedIntoExempt) {
      if (gitRoot && typeof diffText !== 'string' && effectiveHead) {
        currText = readGitFileAtRef(effectiveRepoRoot, effectiveHead, f.file);
      } else if (effectiveRepoRoot) {
        const absChanged = path.join(effectiveRepoRoot, f.file);
        if (fs.existsSync(absChanged) && fs.statSync(absChanged).isFile()) {
          currText = fs.readFileSync(absChanged, 'utf8');
        }
      }
    }

    const prevExports =
      prevText !== null ? extractExportsFromLines(prevText.split(/\r?\n/)) : extractExportsFromLines(f.removedLines);
    const currExports =
      movedIntoExempt
        ? new Map()
        : currText !== null
          ? extractExportsFromLines(currText.split(/\r?\n/))
          : extractExportsFromLines(f.addedLines);
    const addedDiffExports = movedIntoExempt ? new Map() : extractExportsFromLines(f.addedLines);

    for (const [sym, prevInfo] of prevExports.entries()) {
      const currInfo = currExports.get(sym);
      const addedInfo = addedDiffExports.get(sym) || (currText !== null ? currInfo : null);
      const stillExported =
        currText !== null ? currExports.has(sym) : Boolean(addedDiffExports.get(sym)) || currExports.has(sym);
      const signatureBroken =
        addedInfo &&
        prevInfo.requiredArity !== null &&
        addedInfo.requiredArity !== null &&
        (addedInfo.requiredArity > prevInfo.requiredArity || addedInfo.maxArity < prevInfo.maxArity);

      if (!stillExported || signatureBroken) {
        const consumerSet = new Set(findConsumersOfExport(effectiveRepoRoot, targetFile, sym));
        if (oldPath && oldPath !== targetFile) {
          for (const c of findConsumersOfExport(effectiveRepoRoot, oldPath, sym)) {
            consumerSet.add(c);
          }
        }
        const consumers = [...consumerSet];
        if (consumers.length > 0) {
          blastRadius.push({
            type: 'BROKEN_CONSUMER_CONTRACT',
            file: targetFile,
            symbol: sym,
            consumers,
            detail: !stillExported
              ? `Removed export "${sym}" in ${targetFile} breaks consumer(s): ${consumers.join(', ')}`
              : `Changed signature of "${sym}" in ${targetFile} impacts consumer(s): ${consumers.join(', ')}`,
          });
        }
      }
    }

    const strippedRemoved = stripJsCommentsFromLines(f.removedLines);
    const strippedAdded = stripJsCommentsFromLines(f.addedLines);
    const isAuthFileOrFn =
      /(auth|acl|perm|role|tenant|guard|admin)/i.test(targetFile) ||
      /(require|verify|check|authorize)(?:Admin|Auth|Role|Perm|Access|Tenant)/i.test(
        `${strippedRemoved.text}\n${strippedAdded.text}`,
      );
    if (isAuthFileOrFn) {
      const removedHadGuard = hasRealGuardInLines(strippedRemoved.lines);
      const addedHasGuard = hasRealGuardInLines(strippedAdded.lines);
      const addedUnconditionalAllow = hasUnconditionalAllowInLines(strippedAdded.lines);

      let enclosingFnWeakened = false;
      let weaknessDetail = null;
      if (currText !== null) {
        const currFns = extractNamedFunctions(currText);
        const prevFns = prevText !== null ? extractNamedFunctions(prevText) : [];
        const currByName = new Map(currFns.map((fn) => [fn.name, fn]));
        if (prevFns.length > 0 && currFns.length > 0) {
          for (const prevFn of prevFns) {
            if (!hasRealGuardInLines(prevFn.lines)) continue;
            const currFn = currByName.get(prevFn.name);
            if (!currFn) continue;
            if (isWeakenedGuardFn(currFn, currByName)) {
              enclosingFnWeakened = true;
              break;
            }
            if (
              prevFn.lines.join('\n') !== currFn.lines.join('\n') &&
              hasEarlyReturnBeforeGuard(currFn) &&
              !hasEarlyReturnBeforeGuard(prevFn)
            ) {
              enclosingFnWeakened = true;
              weaknessDetail = `Access-control guard in ${targetFile} bypassed by unconditional early return in "${currFn.name}"`;
              break;
            }
          }
        }
        if (!enclosingFnWeakened && currFns.length > 0 && Array.isArray(f.hunks) && f.hunks.length > 0) {
          const prevByName = new Map(prevFns.map((fn) => [fn.name, fn]));
          for (const h of f.hunks) {
            const hunkRemoved = stripJsCommentsFromLines(h.removedLines).lines;
            const hunkAdded = stripJsCommentsFromLines(h.addedLines).lines;
            const modLines =
              Array.isArray(h.modifiedNewLines) && h.modifiedNewLines.length > 0 ? h.modifiedNewLines : null;
            const overlapping = modLines
              ? currFns.filter((fn) => modLines.some((ln) => ln >= fn.startLine && ln <= fn.endLine))
              : currFns.filter((fn) => {
                  const hEnd = typeof h.newEnd === 'number' ? h.newEnd : h.newStart;
                  return fn.endLine >= h.newStart && fn.startLine <= hEnd;
                });

            if (
              overlapping.some((fn) => {
                const prevFn = prevByName.get(fn.name);
                const hadGuardOrAuthFn =
                  (prevFn && hasRealGuardInLines(prevFn.lines)) ||
                  /(require|verify|check|authorize)(?:Admin|Auth|Role|Perm|Access|Tenant)/i.test(fn.name);
                return hadGuardOrAuthFn && hasEarlyReturnBeforeGuard(fn) && (!prevFn || !hasEarlyReturnBeforeGuard(prevFn));
              })
            ) {
              enclosingFnWeakened = true;
              weaknessDetail = `Access-control guard in ${targetFile} bypassed by unconditional early return`;
              break;
            }

            if (!hasRealGuardInLines(hunkRemoved) || hasRealGuardInLines(hunkAdded)) continue;
            if (overlapping.some((fn) => isWeakenedGuardFn(fn, currByName))) {
              enclosingFnWeakened = true;
              break;
            }
            if (overlapping.length === 0 && modLines) {
              const currAllLines = stripJsCommentsFromLines(currText.split(/\r?\n/)).lines;
              const minLn = Math.max(1, Math.min(...modLines) - 1);
              const maxLn = Math.min(currAllLines.length, Math.max(...modLines) + 4);
              const localSlice = currAllLines.slice(minLn - 1, maxLn);
              if (
                !hasRealGuardInLines(localSlice) &&
                (hasUnconditionalAllowInLines(localSlice) ||
                  isEmptyOrNoOpStatements(localSlice) ||
                  !hasDelegatedOrBooleanGuardText(localSlice.join('\n'), currByName))
              ) {
                enclosingFnWeakened = true;
                break;
              }
            }
          }
        } else if (removedHadGuard && !addedHasGuard && !enclosingFnWeakened && currFns.length === 0) {
          const currStripped = stripJsCommentsFromLines(currText.split(/\r?\n/));
          enclosingFnWeakened =
            !hasRealGuardInLines(currStripped.lines) &&
            (hasUnconditionalAllowInLines(currStripped.lines) ||
              isEmptyOrNoOpStatements(currStripped.lines) ||
              !hasDelegatedOrBooleanGuardText(currStripped.text, currByName));
        }
      } else if (currText === null) {
        if (hasEarlyReturnBeforeGuardInHunks(f.hunks)) {
          enclosingFnWeakened = true;
          weaknessDetail = `Access-control guard in ${targetFile} bypassed by unconditional early return`;
        } else if (strippedAdded.lines.some((l) => l.trim().length > 0)) {
          const addedFns = extractNamedFunctions(strippedAdded.text);
          const hunkFns = Array.isArray(f.hunks)
            ? f.hunks.flatMap((h) =>
                Array.isArray(h.newLines) && h.newLines.length > 0
                  ? extractNamedFunctions(stripJsCommentsFromLines(h.newLines.map((l) => l.text)).text)
                  : [],
              )
            : [];
          const candidateFns = hunkFns.length > 0 ? hunkFns : addedFns;
          const fnByName = new Map(candidateFns.map((fn) => [fn.name, fn]));
          const removedFnNames = new Set(extractNamedFunctions(strippedRemoved.text).map((fn) => fn.name));
          if (
            candidateFns.some(
              (fn) =>
                (removedFnNames.has(fn.name) ||
                  /(require|verify|check|authorize)(?:Admin|Auth|Role|Perm|Access|Tenant)/i.test(fn.name)) &&
                isWeakenedGuardFn(fn, fnByName),
            )
          ) {
            enclosingFnWeakened = true;
          } else if (removedHadGuard && !addedHasGuard) {
            if (addedFns.some((fn) => isWeakenedGuardFn(fn, fnByName))) {
              enclosingFnWeakened = true;
            } else if (isEmptyOrNoOpStatements(strippedAdded.lines)) {
              enclosingFnWeakened = true;
            } else if (
              strippedAdded.lines.some((l) => l.trim().length > 0) &&
              (stripVacuousIfsAndConstComparisons(strippedAdded.text).trim() === '' ||
                !hasDelegatedOrBooleanGuardText(strippedAdded.text, fnByName))
            ) {
              enclosingFnWeakened = true;
            }
          }
        }
      }

      if (enclosingFnWeakened || (removedHadGuard && !addedHasGuard && addedUnconditionalAllow)) {
        blastRadius.push({
          type: 'ACCESS_CONTROL_WEAKENED',
          file: targetFile,
          detail:
            weaknessDetail ||
            (addedUnconditionalAllow
              ? `Access-control guard in ${targetFile} replaced with unconditional return true`
              : `Access-control guard in ${targetFile} removed or replaced with no-op/bypass body`),
        });
      }
    }
  }

  const hasFailures =
    missing.length > 0 ||
    extra.length > 0 ||
    misunderstood.length > 0 ||
    thresholdWeakening.length > 0 ||
    blastRadius.length > 0 ||
    contradictions.length > 0;

  const verdict = hasFailures ? 'FAIL' : 'PASS';
  const exitCode = hasFailures ? 1 : 0;

  return {
    ok: !hasFailures,
    verdict,
    exitCode,
    contract_id: contract.id,
    base: effectiveBase,
    head: effectiveHead,
    missing,
    extra,
    misunderstood,
    intent_alignment: {
      aligned: intentDivergence.length === 0,
      divergence: intentDivergence,
    },
    intent_divergence: intentDivergence,
    threshold_weakening: thresholdWeakening,
    blast_radius: blastRadius,
    deferred_suggestions: deferredSuggestions,
    contradictions,
    refactor_fair: !hasFailures,
    changed_files: parsedFiles.map((f) => f.file),
  };
}
