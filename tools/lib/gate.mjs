import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { checkFreshness, probeRepoCleanliness, resolveContractOwners, validateReceipt } from './evidence.mjs';

const NUM_LITERAL_SRC = String.raw`(?:0[xX][0-9a-fA-F]+(?:_[0-9a-fA-F]+)*|0[bB][01]+(?:_[01]+)*|0[oO][0-7]+(?:_[0-7]+)*|[0-9]+(?:_[0-9]+)*(?:\.[0-9]+(?:_[0-9]+)*)?(?:[eE][+-]?[0-9]+(?:_[0-9]+)*)?)`;
const THRESHOLD_RE = new RegExp(
  String.raw`\b(timeout|tolerance|threshold|max_?latency|max_?ms|max_?errors|budget|min_?coverage|min_?pass)\b[^0-9]*?(${NUM_LITERAL_SRC}(?:\s*\*\s*${NUM_LITERAL_SRC})*)`,
  'i',
);

function parseNumericToken(tok) {
  const cleaned = String(tok || '').trim().replace(/_/g, '');
  if (!cleaned) return NaN;
  return Number(cleaned);
}

function extractNumericPair(line) {
  const m = line.match(THRESHOLD_RE);
  if (!m) return null;
  const factors = m[2].split(/\s*\*\s*/).map(parseNumericToken);
  if (factors.length === 0 || factors.some((v) => !Number.isFinite(v))) return null;
  const value = factors.reduce((acc, v) => acc * v, 1);
  if (!Number.isFinite(value)) return null;
  return { key: m[1].toLowerCase(), value };
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'yield',
  'await',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'of',
  'else',
  'do',
  'new',
  'export',
  'default',
]);

function prevCodeCharIdx(text, idx) {
  let i = idx - 1;
  while (i >= 0) {
    if (/\s/.test(text[i])) {
      i--;
      continue;
    }
    if (i >= 1 && text[i] === '/' && text[i - 1] === '*') {
      const openIdx = text.lastIndexOf('/*', i - 2);
      if (openIdx >= 0) {
        i = openIdx - 1;
        continue;
      }
    }
    return i;
  }
  return -1;
}

function isRegexStart(text, slashIdx) {
  const prevIdx = prevCodeCharIdx(text, slashIdx);
  if (prevIdx < 0) return true;
  const prev = text[prevIdx];
  if (prev === '+' && prevIdx > 0 && text[prevIdx - 1] === '+') return false;
  if (prev === '-' && prevIdx > 0 && text[prevIdx - 1] === '-') return false;
  if ('=([,{:;!?&|~^+-*/%<>}'.includes(prev)) return true;
  if (/[A-Za-z0-9_$]/.test(prev)) {
    let start = prevIdx;
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1])) {
      start--;
    }
    if (start > 0 && text[start - 1] === '.') return false;
    const word = text.slice(start, prevIdx + 1);
    return REGEX_PRECEDING_KEYWORDS.has(word);
  }
  return false;
}

function scanRegexLiteralEnd(text, openSlashIdx) {
  if (!text || text[openSlashIdx] !== '/') return -1;
  const next = text[openSlashIdx + 1];
  if (!next || next === '/' || next === '*' || next === '\n' || next === '\r') return -1;
  let inClass = false;
  for (let j = openSlashIdx + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') {
      if (j + 1 >= text.length || text[j + 1] === '\n' || text[j + 1] === '\r') return -1;
      j++;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === ']' && inClass) {
      inClass = false;
      continue;
    }
    if (ch === '/' && !inClass) {
      while (j + 1 < text.length && /[a-zA-Z]/.test(text[j + 1])) {
        j++;
      }
      return j;
    }
  }
  return -1;
}

function stripJsComments(line, inBlockComment) {
  let out = '';
  let i = 0;
  let inBlock = inBlockComment;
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
      if (ch === quote) {
        quote = null;
      }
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
    if (ch === '/' && isRegexStart(line, i)) {
      const reEnd = scanRegexLiteralEnd(line, i);
      if (reEnd >= 0) {
        out += line.slice(i, reEnd + 1);
        i = reEnd + 1;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i++;
  }

  return { text: out, inBlock };
}

function isTestOrVerifierFile(filePath) {
  return /(test|spec|verify|gate|check|e2e|fixture)/i.test(filePath || '');
}

const CONST_LITERAL_SRC = String.raw`(?:-?\d+(?:\.\d+)?|true|false|null|'[^']*'|"[^"]*")`;
const NON_ZERO_NUM_SRC = String.raw`(?:[+-]?(?:0\.\d*[1-9]\d*|[1-9](?:_?\d)*(?:\.(?:\d+_?)*\d+)?(?:[eE][+-]?\d+)?))`;
const BACKTICK_TRUTHY_SRC = '`' + String.raw`(?:[^` + '`' + String.raw`\\$]|\\.|(?:\$(?!\{)))+` + '`';
const TRUTHY_EXPR_SRC = String.raw`(?:true|${NON_ZERO_NUM_SRC}|'[^']+'|"[^"]+"|${BACKTICK_TRUTHY_SRC}|\[\s*[^\]]*\]|\{\s*[^}]*\}|!(?:0\b|false\b|null\b|undefined\b|''|""))`;
const IDENT_SRC = String.raw`[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*`;

const TRIVIAL_TAUTOLOGY_PATTERNS = [
  new RegExp(String.raw`\bassert(?:\.ok)?\s*\(\s*${TRUTHY_EXPR_SRC}\s*(?:,|\))`),
  new RegExp(String.raw`\bexpect\s*\(\s*${TRUTHY_EXPR_SRC}\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)`),
  new RegExp(String.raw`\bassert(?:\.ok)?\s*\(\s*(${IDENT_SRC})\s*(?:===|==|!==|!=)\s*\1\s*(?:,|\))`),
  new RegExp(String.raw`\bexpect\s*\(\s*(${IDENT_SRC})\s*(?:===|==|!==|!=)\s*\1\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)`),
  new RegExp(String.raw`\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(${CONST_LITERAL_SRC})\s*,\s*\1\s*(?:,|\))`),
  new RegExp(String.raw`\bexpect\s*\(\s*(${CONST_LITERAL_SRC})\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)`),
  new RegExp(
    String.raw`\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual|notStrictEqual|notEqual|notDeepStrictEqual|notDeepEqual)\s*\(\s*(${IDENT_SRC})\s*,\s*\1\s*(?:,|\))`,
  ),
  new RegExp(String.raw`\bexpect\s*\(\s*(${IDENT_SRC})\s*\)\s*(?:\.\s*not\s*)?\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)`),
];

const CONST_NOT_EQUAL_RE = new RegExp(
  [
    String.raw`\bassert\.(?:notStrictEqual|notEqual|notDeepStrictEqual|notDeepEqual)\s*\(\s*(${CONST_LITERAL_SRC})\s*,\s*(${CONST_LITERAL_SRC})\s*(?:,|\))`,
    String.raw`\bexpect\s*\(\s*(${CONST_LITERAL_SRC})\s*\)\s*\.\s*not\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*(${CONST_LITERAL_SRC})\s*\)`,
  ].join('|'),
);

function extractBalancedArgs(str, openParenIdx) {
  if (str[openParenIdx] !== '(') return null;
  const args = [];
  let parenDepth = 1;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let argStart = openParenIdx + 1;

  for (let i = openParenIdx + 1; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && str[i + 1] === '/') {
      while (i < str.length && str[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && str[i + 1] === '*') {
      const closeIdx = str.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : str.length;
      continue;
    }
    if (ch === '/' && isRegexStart(str, i)) {
      const reEnd = scanRegexLiteralEnd(str, i);
      if (reEnd >= 0) {
        i = reEnd;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        const tail = str.slice(argStart, i).trim();
        if (tail || args.length > 0) args.push(tail);
        return { args, endIdx: i };
      }
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ',' && parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
      args.push(str.slice(argStart, i).trim());
      argStart = i + 1;
    }
  }
  return null;
}

function normalizeExpr(expr) {
  const s = String(expr || '').trim();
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
    if (/\s/.test(ch)) {
      const prev = out[out.length - 1] || '';
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      const next = s[j] || '';
      if (/[A-Za-z0-9_$]/.test(prev) && /[A-Za-z0-9_$]/.test(next)) {
        out += ' ';
      }
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isSelfComparisonExpr(expr) {
  const s = String(expr || '').trim();
  if (!s) return false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  const ops = [];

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
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (s.startsWith('&&', i) || s.startsWith('||', i) || ch === '?') {
        return false;
      }
      if (s.startsWith('===', i) || s.startsWith('!==', i)) {
        ops.push({ idx: i, len: 3 });
        i += 2;
      } else if (s.startsWith('==', i) || s.startsWith('!=', i)) {
        ops.push({ idx: i, len: 2 });
        i += 1;
      }
    }
  }

  if (ops.length !== 1) return false;
  const { idx, len } = ops[0];
  const lhs = s.slice(0, idx).trim();
  const rhs = s.slice(idx + len).trim();
  return Boolean(lhs && rhs && normalizeExpr(lhs) === normalizeExpr(rhs));
}

const FALSY_LITERAL_RE = /^(?:[+-]?0+(?:\.0+)?|0[xX]0+|0[bB]0+|0[oO]0+|false|null|undefined|NaN|''|""|``)$/;
const TRUTHY_LITERAL_RE = new RegExp(String.raw`^(?:${TRUTHY_EXPR_SRC})$`);

function unwrapOuterParens(expr) {
  let s = String(expr || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const parsed = extractBalancedArgs(s, 0);
    if (!parsed || parsed.endIdx !== s.length - 1 || parsed.args.length !== 1) break;
    s = parsed.args[0].trim();
  }
  return s;
}

function splitTopLevelLogical(expr, op) {
  const s = String(expr || '').trim();
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let start = 0;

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
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && s.startsWith(op, i)) {
      parts.push(s.slice(start, i).trim());
      i += op.length - 1;
      start = i + 1;
    }
  }
  parts.push(s.slice(start).trim());
  return parts;
}

function isTrivialTruthyExpr(expr) {
  const s = unwrapOuterParens(expr);
  if (!s) return false;

  const orParts = splitTopLevelLogical(s, '||');
  if (orParts.length > 1) {
    return orParts.some((p) => isTrivialTruthyExpr(p));
  }

  const andParts = splitTopLevelLogical(s, '&&');
  if (andParts.length > 1) {
    return andParts.every((p) => isTrivialTruthyExpr(p));
  }

  if (isSelfComparisonExpr(s)) return true;

  const ev = evaluateConstExprForGate(s);
  if (ev.ok && Boolean(ev.value)) return true;

  let bangs = 0;
  let rest = s;
  while (rest.startsWith('!')) {
    bangs++;
    rest = unwrapOuterParens(rest.slice(1).trim());
  }
  if (bangs > 0) {
    if (bangs % 2 === 1) return FALSY_LITERAL_RE.test(rest);
    return TRUTHY_LITERAL_RE.test(rest);
  }
  return TRUTHY_LITERAL_RE.test(s);
}

function isTrivialFalsyExpr(expr) {
  const s = unwrapOuterParens(expr);
  if (!s) return false;

  const andParts = splitTopLevelLogical(s, '&&');
  if (andParts.length > 1) {
    return andParts.some((p) => isTrivialFalsyExpr(p));
  }

  const orParts = splitTopLevelLogical(s, '||');
  if (orParts.length > 1) {
    return orParts.every((p) => isTrivialFalsyExpr(p));
  }

  const ev = evaluateConstExprForGate(s);
  if (ev.ok && !ev.value) return true;

  return FALSY_LITERAL_RE.test(s);
}

function evalConstValuesEqual(a, b, mode) {
  const aIsObj = typeof a === 'object' && a !== null;
  const bIsObj = typeof b === 'object' && b !== null;

  if (mode === 'strict') {
    return aIsObj || bIsObj ? false : Object.is(a, b);
  }
  if (mode === 'loose') {
    // eslint-disable-next-line eqeqeq
    return aIsObj || bIsObj ? false : a == b;
  }
  if (mode === 'deepStrict') {
    return isDeepStrictEqual(a, b);
  }
  // deepLoose (Node assert.deepEqual)
  // eslint-disable-next-line eqeqeq
  return aIsObj || bIsObj ? isDeepStrictEqual(a, b) : a == b;
}

function isTrivialTautology(line) {
  if (TRIVIAL_TAUTOLOGY_PATTERNS.some((re) => re.test(line))) return true;
  const m = line.match(CONST_NOT_EQUAL_RE);
  if (m) {
    const left = m[1] ?? m[3];
    const right = m[2] ?? m[4];
    if (left !== undefined && right !== undefined && left !== right) return true;
  }

  for (const callMatch of line.matchAll(/\bassert(?:\.ok)?\s*\(/g)) {
    const parsed = extractBalancedArgs(line, callMatch.index + callMatch[0].length - 1);
    if (parsed && parsed.args.length >= 1 && isTrivialTruthyExpr(parsed.args[0])) {
      return true;
    }
  }

  for (const eqMatch of line.matchAll(
    /\bassert\.(strictEqual|equal|deepStrictEqual|deepEqual|notStrictEqual|notEqual|notDeepStrictEqual|notDeepEqual)\s*\(/g,
  )) {
    const parsed = extractBalancedArgs(line, eqMatch.index + eqMatch[0].length - 1);
    if (parsed && parsed.args.length >= 2 && parsed.args[0]) {
      if (normalizeExpr(parsed.args[0]) === normalizeExpr(parsed.args[1])) {
        return true;
      }
      const method = eqMatch[1];
      const isNot = method.startsWith('not');
      const mode =
        method === 'strictEqual' || method === 'notStrictEqual'
          ? 'strict'
          : method === 'equal' || method === 'notEqual'
            ? 'loose'
            : method === 'deepStrictEqual' || method === 'notDeepStrictEqual'
              ? 'deepStrict'
              : 'deepLoose';
      const evA = evaluateConstExprForGate(parsed.args[0]);
      const evB = evaluateConstExprForGate(parsed.args[1]);
      if (evA.ok && evB.ok) {
        const eq = evalConstValuesEqual(evA.value, evB.value, mode);
        if (isNot ? !eq : eq) return true;
      }
    }
  }

  for (const expMatch of line.matchAll(/\bexpect\s*\(/g)) {
    const parsed = extractBalancedArgs(line, expMatch.index + expMatch[0].length - 1);
    if (!parsed || parsed.args.length !== 1) continue;
    const rest = line.slice(parsed.endIdx + 1);
    if (/^\s*\.\s*toBeTruthy\s*\(\s*\)/.test(rest) && isTrivialTruthyExpr(parsed.args[0])) {
      return true;
    }
    if (/^\s*\.\s*toBeFalsy\s*\(\s*\)/.test(rest) && isTrivialFalsyExpr(parsed.args[0])) {
      return true;
    }
    const matcherMatch = rest.match(/^\s*(\.\s*not\s*)?\.\s*(toBe|toEqual|toStrictEqual)\s*\(/);
    if (matcherMatch) {
      const rhsParsed = extractBalancedArgs(rest, matcherMatch[0].length - 1);
      if (rhsParsed && rhsParsed.args.length >= 1 && parsed.args[0]) {
        if (normalizeExpr(parsed.args[0]) === normalizeExpr(rhsParsed.args[0])) {
          return true;
        }
        const isNot = Boolean(matcherMatch[1]);
        const mode = matcherMatch[2] === 'toBe' ? 'strict' : 'deepStrict';
        const evA = evaluateConstExprForGate(parsed.args[0]);
        const evB = evaluateConstExprForGate(rhsParsed.args[0]);
        if (evA.ok && evB.ok) {
          const eq = evalConstValuesEqual(evA.value, evB.value, mode);
          if (isNot ? !eq : eq) return true;
        }
      }
    }
  }

  return false;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMemberAccessSrc(namesPattern) {
  const strLit = String.raw`(?:'(?:${namesPattern})'|"(?:${namesPattern})"|` + '`(?:' + namesPattern + ')`' + ')';
  return String.raw`(?:\s*(?:\?\s*\.\s*|\.\s*)(?:${namesPattern})\b|\s*(?:\?\s*\.\s*)?\[\s*${strLit}\s*\])`;
}

const FALSY_OPTION_VALUE_RE = /^(?:(?:false|null|undefined|0+(?:\.0+)?)(?![.xXbBoO\da-fA-F_])|''|""|``)$/;
const FALSY_OPTION_LOOKAHEAD =
  String.raw`(?!(?:(?:false|null|undefined|0+(?:\.0+)?)\b(?![.xXbBoO\da-fA-F_])|''|""|` +
  '``' +
  String.raw`)\s*(?:[,}]|$))`;
const SKIP_KEY_SRC = String.raw`(?:\bskip\b|'skip'|"skip"|` + '`skip`' + String.raw`|\[\s*(?:'skip'|"skip"|` + '`skip`' + String.raw`)\s*\])`;
const ONLY_KEY_SRC = String.raw`(?:\bonly\b|'only'|"only"|` + '`only`' + String.raw`|\[\s*(?:'only'|"only"|` + '`only`' + String.raw`)\s*\])`;
const TODO_KEY_SRC = String.raw`(?:\btodo\b|'todo'|"todo"|` + '`todo`' + String.raw`|\[\s*(?:'todo'|"todo"|` + '`todo`' + String.raw`)\s*\])`;
const SKIP_OPTION_VALUE_RE = new RegExp(String.raw`${SKIP_KEY_SRC}\s*:\s*${FALSY_OPTION_LOOKAHEAD}(?:true\b|['"\`]|\S)`);
const ONLY_OPTION_VALUE_RE = new RegExp(String.raw`${ONLY_KEY_SRC}\s*:\s*${FALSY_OPTION_LOOKAHEAD}(?:true\b|['"\`]|\S)`);
const TODO_OPTION_VALUE_RE = new RegExp(String.raw`${TODO_KEY_SRC}\s*:\s*${FALSY_OPTION_LOOKAHEAD}(?:true\b|['"\`]|\S)`);
const OPTION_KEY_VALUE_RE = new RegExp(
  String.raw`^(?:skip|only|todo|'(?:skip|only|todo)'|"(?:skip|only|todo)"|` +
    '`(?:skip|only|todo)`' +
    String.raw`|\[\s*(?:'(?:skip|only|todo)'|"(?:skip|only|todo)"|` +
    '`(?:skip|only|todo)`' +
    String.raw`)\s*\])\s*:\s*([\s\S]+)$`,
);

const TEST_RUNNER_CALL_RE = new RegExp(
  String.raw`\b(?:it|test|describe|suite)(?:\s*(?:\?\s*\.\s*|\.\s*)[A-Za-z_$][\w$]*|\s*(?:\?\s*\.\s*)?\[\s*(?:'[^'\n]*'|"[^"\n]*"|` +
    '`[^`\\n]*`' +
    String.raw`|\s+)\s*\])*\s*(?:\?\s*\.\s*)?\(`,
  'g',
);
const TEST_SKIP_ONLY_ACCESS_SRC = buildMemberAccessSrc('skip|only');
const TEST_SKIP_ONLY_TODO_ACCESS_SRC = buildMemberAccessSrc('skip|only|todo');
const TEST_SKIP_ONLY_TODO_MEMBER_RE = new RegExp(TEST_SKIP_ONLY_TODO_ACCESS_SRC);
const CTX_SKIP_TODO_ACCESS_SRC = buildMemberAccessSrc('skip|todo');
const TEST_SKIP_ONLY_RE = new RegExp(String.raw`\b(?:it|test|describe)${TEST_SKIP_ONLY_ACCESS_SRC}`);
const TEST_SKIP_ONLY_TODO_RE = new RegExp(String.raw`\b(?:it|test|describe|suite)${TEST_SKIP_ONLY_TODO_ACCESS_SRC}`);
const BUILTIN_CTX_SKIP_RE = new RegExp(
  String.raw`\b(?:this|t|ctx|context)${CTX_SKIP_TODO_ACCESS_SRC}\s*(?:\?\s*\.\s*)?\(`,
);

function isSkippedRunnerCallPrefix(callMatchStr) {
  const suffix = String(callMatchStr || '').replace(/^(?:it|test|describe|suite)\b/, '');
  return TEST_SKIP_ONLY_TODO_MEMBER_RE.test(suffix);
}

const PRESERVED_BRACKET_KEYS = new Set(['skip', 'only', 'todo']);
const PRESERVED_PROP_KEYS = new Set(['skip', 'only', 'todo']);
const PROMISE_BRACKET_KEYS = new Set(['catch', 'then', 'finally', 'allSettled']);

function scanStringLiteralEnd(text, openQuoteIdx) {
  const quote = text[openQuoteIdx];
  for (let j = openQuoteIdx + 1; j < text.length; j++) {
    const ch = text[j];
    if (ch === '\\' && j + 1 < text.length) {
      j++;
      continue;
    }
    if (ch === quote) {
      return j;
    }
  }
  return text.length - 1;
}

function isBracketKeyContext(outStr, text, closeQuoteIdx) {
  let k = outStr.length - 1;
  while (k >= 0 && /\s/.test(outStr[k])) k--;
  if (k < 0 || outStr[k] !== '[') return false;
  let m = closeQuoteIdx + 1;
  while (m < text.length && /\s/.test(text[m])) m++;
  return m < text.length && text[m] === ']';
}

const TEST_BLOCK_CALL_RE = /\b(?:it|test|describe|suite)\s*(?:\?\s*\.\s*|\.\s*[A-Za-z_$][\w$]*\s*)?\(/;
const ASSERTION_EXPR_RE = /(?:\bassert(?:\.\w+)?\b|\bexpect\s*\(|\.(?:toThrow|rejects)\b|\b(?:strictEqual|deepStrictEqual)\b)/;
const TRIVIAL_FALSY_GETTER_BODY_RE =
  /^(?:[\s;]*|return(?:\s+(?:false|null|undefined|0+(?:\.0+)?(?![.xXbBoO\da-fA-F_])|''|""|``))?[\s;]*)$/;

function isObjectColonOrMethodKeyContext(text, closeQuoteIdx) {
  let m = closeQuoteIdx + 1;
  while (m < text.length && /\s/.test(text[m])) m++;
  return m < text.length && (text[m] === ':' || text[m] === '(');
}

function maskJsStringsWithSpaces(text, { preserveEmptyAndQuoteShell = false, extraBracketKeys = null } = {}) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out += ' ';
        i++;
      }
      if (i < text.length && text[i] === '\n') out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          out += '  ';
          i++;
          break;
        }
        out += text[i] === '\n' ? '\n' : ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) {
        for (let k = i; k <= reEnd; k++) {
          out += text[k] === '\n' ? '\n' : ' ';
        }
        i = reEnd;
        continue;
      }
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      const endIdx = scanStringLiteralEnd(text, i);
      const closed = endIdx > i && text[endIdx] === ch;
      const inner = closed ? text.slice(i + 1, endIdx) : text.slice(i + 1);
      const keepBracket =
        closed &&
        (PRESERVED_BRACKET_KEYS.has(inner) || (extraBracketKeys && extraBracketKeys.has(inner))) &&
        isBracketKeyContext(out, text, endIdx);
      const keepPropKey =
        preserveEmptyAndQuoteShell &&
        closed &&
        PRESERVED_PROP_KEYS.has(inner) &&
        isObjectColonOrMethodKeyContext(text, endIdx);

      if (keepBracket || keepPropKey) {
        out += text.slice(i, endIdx + 1);
      } else if (preserveEmptyAndQuoteShell) {
        out += ch;
        const innerEnd = closed ? endIdx : text.length;
        for (let k = i + 1; k < innerEnd; k++) {
          out += text[k] === '\n' ? '\n' : ' ';
        }
        if (closed) out += ch;
      } else {
        for (let k = i; k <= endIdx; k++) {
          out += text[k] === '\n' ? '\n' : ' ';
        }
      }
      i = endIdx;
      continue;
    }
    out += ch;
  }
  return out;
}

function extractCallArgSpans(text, openParenIdx) {
  if (!text || text[openParenIdx] !== '(') return [];
  const spans = [];
  let parenDepth = 1;
  let bracketDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let argStart = openParenIdx + 1;

  for (let i = openParenIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : text.length;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) {
        i = reEnd;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') {
      parenDepth--;
      if (parenDepth === 0) {
        spans.push({ start: argStart, end: i });
        return spans;
      }
    } else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ',' && parenDepth === 1 && bracketDepth === 0 && braceDepth === 0) {
      spans.push({ start: argStart, end: i });
      argStart = i + 1;
    }
  }
  if (argStart < text.length) {
    spans.push({ start: argStart, end: text.length });
  }
  return spans;
}

function extractObjectPropSpans(text, openBraceIdx, limitEnd) {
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
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '/') {
      while (i < limitEnd && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 && closeIdx + 1 < limitEnd ? closeIdx + 1 : limitEnd;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < limitEnd) {
        i = reEnd;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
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
  if (propStart < limitEnd) {
    props.push({ start: propStart, end: limitEnd });
  }
  return props;
}

function extractArrayElementSpans(text, openBracketIdx, limitEnd) {
  if (!text || text[openBracketIdx] !== '[') return [];
  const elems = [];
  let bracketDepth = 1;
  let parenDepth = 0;
  let braceDepth = 0;
  let quote = null;
  let elemStart = openBracketIdx + 1;

  for (let i = openBracketIdx + 1; i < limitEnd; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '/') {
      while (i < limitEnd && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && i + 1 < limitEnd && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 && closeIdx + 1 < limitEnd ? closeIdx + 1 : limitEnd;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < limitEnd) {
        i = reEnd;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '[') bracketDepth++;
    else if (ch === ']') {
      bracketDepth--;
      if (bracketDepth === 0) {
        elems.push({ start: elemStart, end: i });
        return elems;
      }
    } else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ',' && bracketDepth === 1 && parenDepth === 0 && braceDepth === 0) {
      elems.push({ start: elemStart, end: i });
      elemStart = i + 1;
    }
  }
  if (elemStart < limitEnd) {
    elems.push({ start: elemStart, end: limitEnd });
  }
  return elems;
}

function stripJsCommentsPreserveLines(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let inBlock = false;
  for (const line of lines) {
    const res = stripJsComments(line, inBlock);
    inBlock = res.inBlock;
    out.push(res.text);
  }
  return out.join('\n');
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
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : text.length;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) {
        i = reEnd;
        continue;
      }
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

function extractCallbackParamFromArg(argSlice) {
  const trimmed = String(argSlice || '').trimStart();
  const afterAsync = trimmed.replace(/^async\s+/, '');
  if (afterAsync.startsWith('(')) {
    const balanced = readBalancedParens(afterAsync, 0);
    if (!balanced) return null;
    const afterParen = afterAsync.slice(balanced.endIdx + 1);
    if (!/^\s*(?::\s*[^=>{;\n]+)?=>/.test(afterParen)) return null;
    const pm = balanced.content.trim().match(/^([A-Za-z_$][\w$]*)\b/);
    return pm ? pm[1] : null;
  }
  const fnMatch = afterAsync.match(/^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
  if (fnMatch) {
    const balanced = readBalancedParens(afterAsync, fnMatch[0].length - 1);
    if (!balanced) return null;
    const afterParen = afterAsync.slice(balanced.endIdx + 1);
    if (!/^\s*(?::\s*[^{;\n]+)?\{/.test(afterParen)) return null;
    const pm = balanced.content.trim().match(/^([A-Za-z_$][\w$]*)\b/);
    return pm ? pm[1] : null;
  }
  const singleArrow = afterAsync.match(/^([A-Za-z_$][\w$]*)\s*=>/);
  if (singleArrow) {
    return singleArrow[1];
  }
  return null;
}

function collectCtxParamAliases(bodyMasked, initialParam) {
  const aliases = new Set();
  const directSkipFns = new Set();
  if (!initialParam) return { aliases, directSkipFns };
  aliases.add(initialParam);
  if (!bodyMasked) return { aliases, directSkipFns };

  let changed = true;
  for (let pass = 0; pass < 6 && changed; pass++) {
    changed = false;
    for (const alias of [...aliases]) {
      const escapedAlias = escapeRegExp(alias);
      const aliasRe = new RegExp(
        String.raw`(?:^|[;{},(\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*(?:\(\s*)*${escapedAlias}(?:\s*\))*(?=\s*(?:[;,\n\r})]|\s*$))`,
        'g',
      );
      for (const m of bodyMasked.matchAll(aliasRe)) {
        const nextAlias = m[1];
        if (
          nextAlias &&
          !/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class)$/.test(nextAlias) &&
          !aliases.has(nextAlias)
        ) {
          aliases.add(nextAlias);
          changed = true;
        }
      }
      const bindRe = new RegExp(
        String.raw`(?:^|[;{},(\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=\s*${escapedAlias}\s*(?:\?\s*\.\s*|\.\s*)(?:skip|todo)\s*\.\s*bind\s*\(\s*${escapedAlias}\s*\)`,
        'g',
      );
      for (const bm of bodyMasked.matchAll(bindRe)) {
        if (bm[1] && !directSkipFns.has(bm[1])) {
          directSkipFns.add(bm[1]);
        }
      }
    }
  }
  return { aliases, directSkipFns };
}

function extractTestCallbackRanges(fileText) {
  if (!fileText || typeof fileText !== 'string') return [];
  const stripped = stripJsCommentsPreserveLines(fileText);
  const masked = maskJsStringsWithSpaces(stripped);
  const lineStarts = [0];
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === '\n') lineStarts.push(i + 1);
  }
  const lineAt = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi) + 1;
  };

  const ranges = [];
  for (const callMatch of masked.matchAll(TEST_RUNNER_CALL_RE)) {
    const openParenIdx = callMatch.index + callMatch[0].length - 1;
    const argSpans = extractCallArgSpans(stripped, openParenIdx);
    for (const arg of argSpans) {
      const argSlice = stripped.slice(arg.start, arg.end);
      const param = extractCallbackParamFromArg(argSlice);
      if (param) {
        const bodyMaskedForArg = masked.slice(arg.start, arg.end);
        const { aliases, directSkipFns } = collectCtxParamAliases(bodyMaskedForArg, param);
        ranges.push({
          param,
          aliases: [...aliases],
          directSkipFns: [...directSkipFns],
          startLine: lineAt(arg.start),
          endLine: lineAt(arg.end),
        });
      }
    }
  }
  return ranges;
}

function loadTargetFileText(fileRel, { repoDir = null, headRef = null } = {}) {
  if (!repoDir || !fileRel || fileRel === 'unknown') return null;
  const normRel = String(fileRel).replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normRel) return null;
  const absRepo = path.resolve(repoDir);
  if (headRef && typeof headRef === 'string' && headRef.trim() && !headRef.trim().startsWith('-')) {
    try {
      return execFileSync('git', ['-C', absRepo, 'show', `${headRef.trim()}:${normRel}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5000,
      });
    } catch {
      return null;
    }
  }
  const absFile = path.resolve(absRepo, normRel);
  if (!fs.existsSync(absFile)) return null;
  try {
    if (!fs.statSync(absFile).isFile()) return null;
    return fs.readFileSync(absFile, 'utf8');
  } catch {
    return null;
  }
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
  return decoded.replace(/\\/g, '/').replace(/^\.\//, '');
}

const OPTION_METHOD_OR_GETTER_KEY_SRC = String.raw`(?:(skip|only|todo)\b|'((?:skip|only|todo))'|"((?:skip|only|todo))"|` +
  '`((?:skip|only|todo))`' +
  String.raw`|\[\s*(?:'(skip|only|todo)'|"(skip|only|todo)"|` +
  '`(skip|only|todo)`' +
  String.raw`)\s*\])`;
const OPTION_GETTER_PREFIX_RE = new RegExp(String.raw`^get\s+${OPTION_METHOD_OR_GETTER_KEY_SRC}\s*\(`);
const OPTION_METHOD_PREFIX_RE = new RegExp(
  String.raw`^(?:async\s+)?(?:\*\s*)?${OPTION_METHOD_OR_GETTER_KEY_SRC}\s*\(`,
);

function isSkipMethodOrGetterProp(propTrimmed) {
  const s = String(propTrimmed || '').trim();
  if (!s) return false;
  if (/^set\s+/.test(s)) return false;
  const getterMatch = s.match(OPTION_GETTER_PREFIX_RE);
  if (getterMatch) {
    const openParenIdx = getterMatch[0].length - 1;
    const balanced = readBalancedParens(s, openParenIdx);
    if (!balanced) return false;
    const afterParen = s.slice(balanced.endIdx + 1).trim();
    if (!afterParen.startsWith('{') || !afterParen.endsWith('}')) return false;
    const bodyStripped = stripJsCommentsPreserveLines(afterParen.slice(1, -1)).trim();
    return !TRIVIAL_FALSY_GETTER_BODY_RE.test(bodyStripped);
  }
  const methodMatch = s.match(OPTION_METHOD_PREFIX_RE);
  if (methodMatch) {
    const openParenIdx = methodMatch[0].length - 1;
    const balanced = readBalancedParens(s, openParenIdx);
    if (!balanced) return false;
    const afterParen = s.slice(balanced.endIdx + 1).trim();
    return afterParen.startsWith('{') && afterParen.endsWith('}');
  }
  return false;
}

function isWeakeningOptionProp(propTrimmed) {
  if (propTrimmed === 'skip' || propTrimmed === 'only' || propTrimmed === 'todo') {
    return true;
  }
  if (isSkipMethodOrGetterProp(propTrimmed)) {
    return true;
  }
  const kv = propTrimmed.match(OPTION_KEY_VALUE_RE);
  return Boolean(kv && !FALSY_OPTION_VALUE_RE.test(kv[1].trim()));
}

function extractTestOptionPropRanges(fileText) {
  if (!fileText || typeof fileText !== 'string') return [];
  const stripped = stripJsCommentsPreserveLines(fileText);
  const masked = maskJsStringsWithSpaces(stripped);
  const lineStarts = [0];
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === '\n') lineStarts.push(i + 1);
  }
  const lineAt = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi) + 1;
  };

  const ranges = [];
  for (const callMatch of masked.matchAll(TEST_RUNNER_CALL_RE)) {
    const openParenIdx = callMatch.index + callMatch[0].length - 1;
    const argSpans = extractCallArgSpans(stripped, openParenIdx);
    for (const arg of argSpans) {
      const argSlice = stripped.slice(arg.start, arg.end);
      const leadingWs = argSlice.length - argSlice.trimStart().length;
      if (!argSlice.slice(leadingWs).startsWith('{')) continue;
      const openBraceIdx = arg.start + leadingWs;
      const propSpans = extractObjectPropSpans(stripped, openBraceIdx, arg.end);
      for (const prop of propSpans) {
        const propRaw = stripped.slice(prop.start, prop.end);
        const propTrimmed = propRaw.trim();
        if (!isWeakeningOptionProp(propTrimmed)) continue;
        const propLeadingWs = propRaw.length - propRaw.trimStart().length;
        const tokenOffset = prop.start + propLeadingWs;
        const propEndOffset = prop.start + propRaw.trimEnd().length;
        ranges.push({
          startLine: lineAt(tokenOffset),
          endLine: lineAt(Math.max(tokenOffset, propEndOffset - 1)),
        });
      }
    }
  }
  return ranges;
}

function extractTestSkippedCallRanges(fileText) {
  if (!fileText || typeof fileText !== 'string') return [];
  const stripped = stripJsCommentsPreserveLines(fileText);
  const masked = maskJsStringsWithSpaces(stripped);
  const lineStarts = [0];
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === '\n') lineStarts.push(i + 1);
  }
  const lineAt = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi) + 1;
  };
  const ranges = [];
  for (const callMatch of masked.matchAll(TEST_RUNNER_CALL_RE)) {
    if (!isSkippedRunnerCallPrefix(callMatch[0])) continue;
    ranges.push({
      startLine: lineAt(callMatch.index),
      endLine: lineAt(callMatch.index + callMatch[0].length - 1),
    });
  }
  return ranges;
}

function readBalancedBracesForGate(text, openIdx) {
  if (!text || text[openIdx] !== '{') return null;
  let braceDepth = 1;
  let quote = null;
  for (let i = openIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : text.length;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) { i = reEnd; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      if (braceDepth === 0) return { content: text.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

const UNKNOWN_GATE_CONST_VAL = Symbol('UNKNOWN_GATE_CONST_VAL');

function scanTemplateTokenEndForGate(s, startIdx) {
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
          const inner = scanTemplateTokenEndForGate(s, i);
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

function scanRegexTokenEndForGate(s, slashIdx) {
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

function isRegexStartAfterTokenForGate(prevToken) {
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

function tokenizeConstExprForGate(expr) {
  const s = String(expr || '');
  const tokens = [];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) { i++; continue; }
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
        if (s[i] === '\\' && i + 1 < s.length) { val += s[i + 1]; i += 2; continue; }
        if (s[i] === q) { closed = true; i++; break; }
        val += s[i];
        i++;
      }
      if (!closed) return null;
      tokens.push({ type: 'literal', value: val });
      continue;
    }
    if (ch === '`') {
      const tpl = scanTemplateTokenEndForGate(s, i);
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
    if (ch === '/' && isRegexStartAfterTokenForGate(tokens[tokens.length - 1] || null)) {
      const reEnd = scanRegexTokenEndForGate(s, i);
      if (reEnd >= 0) {
        tokens.push({ type: 'unknown', value: '/' });
        i = reEnd + 1;
        continue;
      }
    }
    const three = s.slice(i, i + 3);
    if (three === '===' || three === '!==' || three === '>>>') { tokens.push({ type: 'op', value: three }); i += 3; continue; }
    const two = s.slice(i, i + 2);
    if (
      two === '==' || two === '!=' || two === '<=' || two === '>=' ||
      two === '&&' || two === '||' || two === '??' || two === '?.' ||
      two === '=>' || two === '**' || two === '<<' || two === '>>' ||
      two === '++' || two === '--' || two === '+=' || two === '-=' ||
      two === '*=' || two === '/='
    ) {
      tokens.push({ type: 'op', value: two }); i += 2; continue;
    }
    if ('!~+-*/%<>=&|^'.includes(ch)) { tokens.push({ type: 'op', value: ch }); i++; continue; }
    if ('()[]{},.;?:'.includes(ch)) { tokens.push({ type: 'punct', value: ch }); i++; continue; }
    const numM = s.slice(i).match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d+(?:_\d+)*(?:\.\d+(?:_\d+)*)?(?:[eE][+-]?\d+)?)(n?)/);
    if (numM) {
      if (numM[1] === 'n') {
        tokens.push({ type: 'unknown', value: numM[0] });
      } else {
        tokens.push({ type: 'literal', value: Number(numM[0].replace(/_/g, '')) });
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

function evaluateConstExprForGate(expr, bindings = null) {
  const tokens = tokenizeConstExprForGate(expr);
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
      if (cond !== UNKNOWN_GATE_CONST_VAL) {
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
      return UNKNOWN_GATE_CONST_VAL;
    }
    return cond;
  }

  function parseOr() {
    let left = parseAnd();
    while (peek()?.type === 'op' && (peek().value === '||' || peek().value === '??')) {
      const op = consume().value;
      if (op === '||') {
        if (left !== UNKNOWN_GATE_CONST_VAL && Boolean(left)) {
          skipAtPrecedence('or');
        } else if (left !== UNKNOWN_GATE_CONST_VAL && !left) {
          left = parseAnd();
        } else {
          skipAtPrecedence('or');
          left = UNKNOWN_GATE_CONST_VAL;
        }
      } else {
        if (left !== UNKNOWN_GATE_CONST_VAL && left !== null && left !== undefined) {
          skipAtPrecedence('or');
        } else if (left === null || left === undefined) {
          left = parseAnd();
        } else {
          skipAtPrecedence('or');
          left = UNKNOWN_GATE_CONST_VAL;
        }
      }
    }
    return left;
  }
  function parseAnd() {
    let left = parseEq();
    while (peek()?.type === 'op' && peek().value === '&&') {
      consume();
      if (left !== UNKNOWN_GATE_CONST_VAL && !left) {
        skipAtPrecedence('and');
      } else if (left !== UNKNOWN_GATE_CONST_VAL && Boolean(left)) {
        left = parseEq();
      } else {
        skipAtPrecedence('and');
        left = UNKNOWN_GATE_CONST_VAL;
      }
    }
    return left;
  }
  function parseEq() {
    let left = parseRel();
    while (peek()?.type === 'op' && (peek().value === '===' || peek().value === '!==' || peek().value === '==' || peek().value === '!=')) {
      const op = consume().value;
      const right = parseRel();
      if (left === UNKNOWN_GATE_CONST_VAL || right === UNKNOWN_GATE_CONST_VAL) {
        left = UNKNOWN_GATE_CONST_VAL;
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
      if (left === UNKNOWN_GATE_CONST_VAL || right === UNKNOWN_GATE_CONST_VAL || v === 'in' || v === 'instanceof') {
        left = UNKNOWN_GATE_CONST_VAL;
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
      if (left === UNKNOWN_GATE_CONST_VAL || right === UNKNOWN_GATE_CONST_VAL) {
        left = UNKNOWN_GATE_CONST_VAL;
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
      if (left === UNKNOWN_GATE_CONST_VAL || right === UNKNOWN_GATE_CONST_VAL) {
        left = UNKNOWN_GATE_CONST_VAL;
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
      if (v === UNKNOWN_GATE_CONST_VAL || t.value === '++' || t.value === '--') return UNKNOWN_GATE_CONST_VAL;
      if (t.value === '!') return !v;
      if (t.value === '~') return ~v;
      return t.value === '+' ? +v : -v;
    }
    if (t?.type === 'kw' && (t.value === 'typeof' || t.value === 'void' || t.value === 'delete' || t.value === 'await' || t.value === 'new')) {
      consume();
      const v = parseUnary();
      if (t.value === 'delete' || t.value === 'await' || t.value === 'new' || v === UNKNOWN_GATE_CONST_VAL) {
        return UNKNOWN_GATE_CONST_VAL;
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
        val = UNKNOWN_GATE_CONST_VAL;
        continue;
      }
      if (t.type === 'punct' && t.value === '[') {
        consume();
        skipBalancedPair('[', ']');
        val = UNKNOWN_GATE_CONST_VAL;
        continue;
      }
      if (t.type === 'punct' && t.value === '(') {
        consume();
        skipBalancedPair('(', ')');
        val = UNKNOWN_GATE_CONST_VAL;
        continue;
      }
      if (t.type === 'op' && (t.value === '++' || t.value === '--')) {
        consume();
        val = UNKNOWN_GATE_CONST_VAL;
        continue;
      }
      break;
    }
    return val;
  }
  function parsePrimary() {
    const t = consume();
    if (!t) throw new Error('eof');
    if (t.type === 'literal') return t.value;
    if (t.type === 'ident') {
      if (bindings && bindings.has(t.value)) return bindings.get(t.value);
      return UNKNOWN_GATE_CONST_VAL;
    }
    if (t.type === 'unknown') return UNKNOWN_GATE_CONST_VAL;
    if (t.type === 'kw' && t.value === 'Boolean') {
      if (peek()?.type === 'punct' && peek().value === '(') {
        consume();
        const val = parseTernary();
        const close = consume();
        if (!close || close.value !== ')') throw new Error('expected )');
        return val === UNKNOWN_GATE_CONST_VAL ? UNKNOWN_GATE_CONST_VAL : Boolean(val);
      }
      return UNKNOWN_GATE_CONST_VAL;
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
      return UNKNOWN_GATE_CONST_VAL;
    }
    if (t.type === 'punct' && t.value === '{') {
      if (peek()?.type === 'punct' && peek().value === '}') {
        consume();
        return {};
      }
      skipBalancedPair('{', '}');
      return UNKNOWN_GATE_CONST_VAL;
    }
    throw new Error('unexpected');
  }
  try {
    const value = parseTernary();
    if (pos !== tokens.length || value === UNKNOWN_GATE_CONST_VAL) return { ok: false };
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

function parseGateBranchStatement(str, startIdx) {
  let pos = startIdx;
  while (pos < str.length && /\s/.test(str[pos])) pos++;
  if (pos >= str.length) return null;

  if (str[pos] === '{') {
    const brace = readBalancedBracesForGate(str, pos);
    if (!brace) return null;
    return {
      isBlock: true,
      inner: brace.content,
      innerStart: pos + 1,
      innerEnd: brace.endIdx,
      raw: str.slice(pos, brace.endIdx + 1),
      start: pos,
      endIdx: brace.endIdx + 1,
    };
  }

  const ifMatch = str.slice(pos).match(/^if\s*\(/);
  if (ifMatch && (pos === 0 || !/[A-Za-z0-9_$.]/.test(str[pos - 1]))) {
    const cond = readBalancedParens(str, pos + ifMatch[0].length - 1);
    if (cond) {
      const cons = parseGateBranchStatement(str, cond.endIdx + 1);
      if (cons) {
        let endIdx = cons.endIdx;
        const afterCons = str.slice(cons.endIdx);
        const elseMatch = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
        if (elseMatch) {
          const elseCons = parseGateBranchStatement(str, cons.endIdx + elseMatch[0].length);
          if (elseCons) endIdx = elseCons.endIdx;
        }
        return {
          isBlock: false,
          inner: str.slice(pos, endIdx),
          innerStart: pos,
          innerEnd: endIdx,
          raw: str.slice(pos, endIdx),
          start: pos,
          endIdx,
        };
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
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '/' && str[i + 1] === '/') { while (i < str.length && str[i] !== '\n') i++; continue; }
    if (ch === '/' && str[i + 1] === '*') {
      const closeIdx = str.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : str.length;
      continue;
    }
    if (ch === '/' && isRegexStart(str, i)) {
      const reEnd = scanRegexLiteralEnd(str, i);
      if (reEnd >= 0) { i = reEnd; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        return { isBlock: false, inner: str.slice(pos, i), innerStart: pos, innerEnd: i, raw: str.slice(pos, i), start: pos, endIdx: i };
      }
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ';') {
        return { isBlock: false, inner: str.slice(pos, i + 1), innerStart: pos, innerEnd: i + 1, raw: str.slice(pos, i + 1), start: pos, endIdx: i + 1 };
      }
      if (ch === '\n') {
        const beforeNl = str.slice(pos, i).trimEnd();
        if (beforeNl && !/[.+\-*/([,?:&|=!]$/.test(beforeNl)) {
          return { isBlock: false, inner: str.slice(pos, i), innerStart: pos, innerEnd: i, raw: str.slice(pos, i), start: pos, endIdx: i };
        }
      }
    }
  }
  return { isBlock: false, inner: str.slice(pos), innerStart: pos, innerEnd: str.length, raw: str.slice(pos), start: pos, endIdx: str.length };
}

function buildLineAt(text) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') lineStarts.push(i + 1);
  }
  return (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi);
  };
}

function extractCallbackBodySpanFromArg(text, argStart, argEnd) {
  const argSlice = text.slice(argStart, argEnd);
  const leadingWs = argSlice.length - argSlice.trimStart().length;
  let pos = argStart + leadingWs;
  const afterAsync = text.slice(pos, argEnd).match(/^async\s+/);
  if (afterAsync) pos += afterAsync[0].length;
  let bodySearchStart = -1;
  if (text[pos] === '(') {
    const bal = readBalancedParens(text, pos);
    if (!bal) return null;
    const afterParen = text.slice(bal.endIdx + 1, argEnd);
    const arrowM = afterParen.match(/^\s*(?::\s*[^=>{;\n]+)?=>\s*/);
    if (!arrowM) return null;
    bodySearchStart = bal.endIdx + 1 + arrowM[0].length;
  } else {
    const fnM = text.slice(pos, argEnd).match(/^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
    if (fnM) {
      const bal = readBalancedParens(text, pos + fnM[0].length - 1);
      if (!bal) return null;
      const afterParen = text.slice(bal.endIdx + 1, argEnd);
      const preBraceM = afterParen.match(/^\s*(?::\s*[^{;\n]+)?/);
      bodySearchStart = bal.endIdx + 1 + (preBraceM ? preBraceM[0].length : 0);
    } else {
      const singleArrow = text.slice(pos, argEnd).match(/^[A-Za-z_$][\w$]*\s*=>\s*/);
      if (!singleArrow) return null;
      bodySearchStart = pos + singleArrow[0].length;
    }
  }
  while (bodySearchStart < argEnd && /\s/.test(text[bodySearchStart])) bodySearchStart++;
  if (text[bodySearchStart] !== '{') return null;
  const brace = readBalancedBracesForGate(text, bodySearchStart);
  if (!brace) return null;
  return { bodyStart: bodySearchStart + 1, bodyEnd: brace.endIdx };
}

function splitTopLevelSemicolonForGate(str) {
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

function splitTopLevelCommaForGate(str) {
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

function findTopLevelForOfOrInForGate(headerContent) {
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

function isEmptyLiteralCollectionForGate(rawRhs, kind) {
  const rhs = unwrapOuterParens(String(rawRhs || '').trim());
  if (!rhs) return false;
  if (rhs.startsWith('[') && rhs.endsWith(']')) {
    const inner = stripJsCommentsPreserveLines(rhs.slice(1, -1)).trim();
    return inner.length === 0;
  }
  if (rhs === '""' || rhs === "''" || rhs === '``') return true;
  if (kind === 'in' && rhs.startsWith('{') && rhs.endsWith('}')) {
    const inner = stripJsCommentsPreserveLines(rhs.slice(1, -1)).trim();
    return inner.length === 0;
  }
  return false;
}

function isDeadForLoopHeaderForGate(headerContent) {
  const raw = String(headerContent || '');
  const clauses = splitTopLevelSemicolonForGate(raw);
  if (clauses.length === 3) {
    const condRaw = clauses[1].trim();
    if (!condRaw) return false;
    const directEv = evaluateConstExprForGate(condRaw);
    if (directEv.ok) return !directEv.value;
    const initTrimmed = clauses[0].trim();
    if (!initTrimmed) return false;
    const isDecl = /^(?:let|var|const)\s+/.test(initTrimmed);
    const initClean = initTrimmed.replace(/^(?:let|var|const)\s+/, '');
    const bindings = new Map();
    let hadUnanalyzable = false;
    for (const part of splitTopLevelCommaForGate(initClean)) {
      const m = part.trim().match(/^([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([\s\S]+)$/);
      if (!m) {
        hadUnanalyzable = true;
        continue;
      }
      const evInit = evaluateConstExprForGate(m[2].trim(), bindings);
      if (evInit.ok) {
        bindings.set(m[1], evInit.value);
      } else {
        bindings.delete(m[1]);
        hadUnanalyzable = true;
      }
    }
    if (!isDecl && hadUnanalyzable) return false;
    if (bindings.size === 0) return false;
    const ev = evaluateConstExprForGate(condRaw, bindings);
    return ev.ok && !ev.value;
  }
  if (clauses.length === 1) {
    const forOfIn = findTopLevelForOfOrInForGate(raw);
    if (forOfIn) {
      return isEmptyLiteralCollectionForGate(forOfIn.rhs, forOfIn.kind);
    }
  }
  return false;
}

function isDoWhileTailForGate(masked, whileIdx) {
  let k = whileIdx - 1;
  while (k >= 0 && /\s/.test(masked[k])) k--;
  if (k < 0) return false;
  if (masked[k] === '}') {
    let depth = 1;
    let j = k - 1;
    while (j >= 0 && depth > 0) {
      if (masked[j] === '}') depth++;
      else if (masked[j] === '{') depth--;
      j--;
    }
    if (depth === 0) {
      const beforeBlock = masked.slice(0, j + 1);
      if (/(?:^|[^A-Za-z0-9_$.])do\s*$/.test(beforeBlock)) return true;
    }
  } else if (masked[k] === ';') {
    let j = k - 1;
    let pDepth = 0;
    while (j >= 0) {
      const ch = masked[j];
      if (ch === ')') pDepth++;
      else if (ch === '(') pDepth = Math.max(0, pDepth - 1);
      else if (pDepth === 0 && (ch === ';' || ch === '{' || ch === '}')) break;
      j--;
    }
    const stmt = masked.slice(j + 1, k).trimStart();
    if (/^do(?![A-Za-z0-9_$])/.test(stmt)) return true;
  }
  return false;
}

function isBareBlockStartForGate(text, scanStart, braceIdx) {
  const before = maskJsStringsWithSpaces(text.slice(scanStart, braceIdx)).trimEnd();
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

function parseTryConstructForGate(text, tryIdx, endLimit) {
  let k = tryIdx + 3;
  while (k < endLimit && /\s/.test(text[k])) k++;
  if (text[k] !== '{') return null;
  const tryBrace = readBalancedBracesForGate(text, k);
  if (!tryBrace || tryBrace.endIdx >= endLimit) return null;
  let cursor = tryBrace.endIdx + 1;
  let catchSpan = null;
  let finallySpan = null;
  const afterTry = text.slice(cursor, endLimit);
  const catchM = afterTry.match(/^\s*catch(?![A-Za-z0-9_$])/);
  if (catchM) {
    let cPos = cursor + catchM[0].length;
    while (cPos < endLimit && /\s/.test(text[cPos])) cPos++;
    if (text[cPos] === '(') {
      const bal = readBalancedParens(text, cPos);
      if (!bal || bal.endIdx >= endLimit) return null;
      cPos = bal.endIdx + 1;
      while (cPos < endLimit && /\s/.test(text[cPos])) cPos++;
    }
    if (text[cPos] !== '{') return null;
    const catchBrace = readBalancedBracesForGate(text, cPos);
    if (!catchBrace || catchBrace.endIdx >= endLimit) return null;
    catchSpan = { innerStart: cPos + 1, innerEnd: catchBrace.endIdx };
    cursor = catchBrace.endIdx + 1;
  }
  const afterCatch = text.slice(cursor, endLimit);
  const finallyM = afterCatch.match(/^\s*finally(?![A-Za-z0-9_$])\s*\{/);
  if (finallyM) {
    const finOpen = cursor + finallyM[0].length - 1;
    const finBrace = readBalancedBracesForGate(text, finOpen);
    if (!finBrace || finBrace.endIdx >= endLimit) return null;
    finallySpan = { innerStart: finOpen + 1, innerEnd: finBrace.endIdx };
    cursor = finBrace.endIdx + 1;
  }
  if (!catchSpan && !finallySpan) return null;
  return {
    trySpan: { innerStart: k + 1, innerEnd: tryBrace.endIdx },
    catchSpan,
    finallySpan,
    endIdx: cursor,
  };
}

function parseDoConstructForGate(text, doIdx, endLimit) {
  let k = doIdx + 2;
  while (k < endLimit && /\s/.test(text[k])) k++;
  if (k >= endLimit) return null;
  const body = parseGateBranchStatement(text, k);
  if (!body || body.endIdx >= endLimit) return null;
  const afterBody = text.slice(body.endIdx, endLimit);
  const whileM = afterBody.match(/^\s*while\s*\(/);
  if (!whileM) return null;
  const openParenIdx = body.endIdx + whileM[0].length - 1;
  const bal = readBalancedParens(text, openParenIdx);
  if (!bal || bal.endIdx >= endLimit) return null;
  let endIdx = bal.endIdx + 1;
  while (endIdx < endLimit && /[ \t]/.test(text[endIdx])) endIdx++;
  if (text[endIdx] === ';') endIdx++;
  return {
    innerStart: body.innerStart,
    innerEnd: body.innerEnd,
    endIdx,
  };
}

function stripBalancedCalls(text, re) {
  let out = String(text || '');
  const ranges = [];
  for (const m of out.matchAll(re)) {
    const openIdx = m.index + m[0].length - 1;
    const bal = extractBalancedArgs(out, openIdx);
    if (bal) ranges.push([m.index, bal.endIdx + 1]);
  }
  if (ranges.length === 0) return out;
  const chars = out.split('');
  for (const [lo, hi] of ranges) {
    for (let k = lo; k < hi; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  }
  return chars.join('');
}

function scanConciseExprEndForGate(text, startIdx, endLimit) {
  let p = 0;
  let b = 0;
  let c = 0;
  let q = null;
  let k = startIdx;
  while (k < endLimit && /\s/.test(text[k])) k++;
  const exprStart = k;
  for (; k < endLimit; k++) {
    const ch = text[k];
    if (q) {
      if (ch === '\\') { k++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '/' && text[k + 1] === '/') { while (k < endLimit && text[k] !== '\n') k++; continue; }
    if (ch === '/' && text[k + 1] === '*') {
      const cl = text.indexOf('*/', k + 2);
      k = cl >= 0 && cl + 2 <= endLimit ? cl + 1 : endLimit;
      continue;
    }
    if (ch === '/' && isRegexStart(text, k)) {
      const reEnd = scanRegexLiteralEnd(text, k);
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
        const prev = text.slice(exprStart, k).trimEnd();
        if (prev && !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) {
          return k;
        }
      }
    }
  }
  return endLimit;
}

function isTernaryColonInMasked(masked, colonIdx) {
  let p = 0;
  let b = 0;
  let c = 0;
  let tern = 0;
  for (let i = 0; i < colonIdx; i++) {
    const ch = masked[i];
    if (ch === '/' && masked[i + 1] === '/') {
      while (i < colonIdx && masked[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && masked[i + 1] === '*') {
      const cl = masked.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 2 <= colonIdx ? cl + 1 : colonIdx;
      continue;
    }
    if (ch === '(') p++;
    else if (ch === ')') p = Math.max(0, p - 1);
    else if (ch === '[') b++;
    else if (ch === ']') b = Math.max(0, b - 1);
    else if (ch === '{') c++;
    else if (ch === '}') c = Math.max(0, c - 1);
    else if (p === 0 && b === 0 && c === 0) {
      if (ch === '?' && masked[i + 1] !== '?' && !(masked[i + 1] === '.' && !/[0-9]/.test(masked[i + 2] || ''))) {
        tern++;
      } else if (ch === ':' && tern > 0) {
        tern--;
      }
    }
  }
  return tern > 0;
}

function extractLeadingLabelsForGate(text, scanStart, stmtIdx) {
  const masked = maskJsStringsWithSpaces(text.slice(scanStart, stmtIdx));
  let pos = masked.length;
  const labels = [];
  while (pos > 0) {
    let k = pos - 1;
    while (k >= 0 && /\s/.test(masked[k])) k--;
    if (k < 0 || masked[k] !== ':') break;
    k--;
    while (k >= 0 && /\s/.test(masked[k])) k--;
    if (k < 0 || !/[A-Za-z0-9_$]/.test(masked[k])) break;
    let idStart = k;
    while (idStart > 0 && /[A-Za-z0-9_$]/.test(masked[idStart - 1])) idStart--;
    const word = masked.slice(idStart, k + 1);
    if (!/^[A-Za-z_$][\w$]*$/.test(word) || word === 'default') break;
    if (idStart > 0 && masked[idStart - 1] === '.') break;
    let prev = idStart - 1;
    while (prev >= 0 && /\s/.test(masked[prev])) prev--;
    if (prev >= 0) {
      const pCh = masked[prev];
      if (pCh === '?') break;
      if (pCh === ':' && isTernaryColonInMasked(masked, prev)) break;
      const beforeWord = masked.slice(0, prev + 1);
      if (/(?:^|[^A-Za-z0-9_$.])case$/.test(beforeWord)) break;
      if (pCh !== ':' && pCh !== ';' && pCh !== '}') {
        const between = masked.slice(prev + 1, idStart);
        if (!between.includes('\n')) break;
        if (/[=([,?&|+\-*/%!~<>^]$/.test(pCh)) break;
      }
    }
    labels.unshift(word);
    pos = idStart;
  }
  return labels;
}

function skipHorizontalWsAndCommentsForGate(text, pos, endIdx) {
  let k = pos;
  while (k < endIdx) {
    if (text[k] === ' ' || text[k] === '\t') {
      k++;
      continue;
    }
    if (text[k] === '/' && text[k + 1] === '*') {
      const cl = text.indexOf('*/', k + 2);
      if (cl >= 0 && cl + 2 <= endIdx && !text.slice(k + 2, cl).includes('\n')) {
        k = cl + 2;
        continue;
      }
    }
    break;
  }
  return k;
}

const NON_ASI_PREV_TOKENS_FOR_GATE = new Set([
  '=', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '<', '>', '?', ':', ',', '.', '=>', '(', '[',
  'return', 'throw', 'case', 'yield', 'await', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new',
  'else', 'do', 'const', 'let', 'var', 'export', 'import', 'of',
]);

function containsControlFlowReturnForGate(text, startIdx, endIdx, options = {}) {
  const includeOuterBreak = Boolean(options?.includeOuterBreak);
  const localLabels = new Set(options?.localLabels || []);
  let quote = null;
  let expectMethodBrace = false;
  let lastIdentBeforeParen = '';
  let prevIdentBeforeLast = '';
  let lastClosedParenWasCtrlHeader = false;
  let lastNonWsToken = '';
  let sawNewlineSinceLastToken = false;
  let ternaryDepth = 0;
  let inSwitchCaseExpr = false;
  let lastColonWasTernary = false;
  const parenMetaStack = [];
  const bracketStack = [];
  const braceStack = [];
  let i = startIdx;

  while (i < endIdx) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < endIdx && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      const nextI = closeIdx >= 0 && closeIdx + 2 <= endIdx ? closeIdx + 2 : endIdx;
      if (text.slice(i + 2, nextI).includes('\n')) sawNewlineSinceLastToken = true;
      i = nextI;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < endIdx) {
        i = reEnd + 1;
        lastClosedParenWasCtrlHeader = false;
        lastNonWsToken = 'REGEX';
        sawNewlineSinceLastToken = false;
        lastColonWasTernary = false;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      expectMethodBrace = false;
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = ch;
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }

    if (ch === '=' && text[i + 1] === '>') {
      let k = i + 2;
      while (k < endIdx && /\s/.test(text[k])) k++;
      if (k < endIdx && text[k] === '{') {
        const brace = readBalancedBracesForGate(text, k);
        i = brace && brace.endIdx < endIdx ? brace.endIdx + 1 : endIdx;
        expectMethodBrace = false;
        lastIdentBeforeParen = '';
        prevIdentBeforeLast = '';
        lastClosedParenWasCtrlHeader = false;
        lastNonWsToken = '}';
        sawNewlineSinceLastToken = false;
        lastColonWasTernary = false;
        continue;
      }
      expectMethodBrace = false;
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = '=>';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i += 2;
      continue;
    }

    if (ch === '(') {
      const isCtrlHeader =
        lastIdentBeforeParen === 'if' ||
        lastIdentBeforeParen === 'for' ||
        lastIdentBeforeParen === 'while' ||
        lastIdentBeforeParen === 'with' ||
        lastIdentBeforeParen === 'switch' ||
        lastIdentBeforeParen === 'catch' ||
        (lastIdentBeforeParen === 'await' && prevIdentBeforeLast === 'for');
      parenMetaStack.push({
        isCtrlHeader,
        hadIdent: Boolean(lastIdentBeforeParen),
        prevTernaryDepth: ternaryDepth,
        prevInSwitchCaseExpr: inSwitchCaseExpr,
      });
      ternaryDepth = 0;
      inSwitchCaseExpr = false;
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      expectMethodBrace = false;
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = '(';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === ')') {
      const meta = parenMetaStack.pop();
      expectMethodBrace = Boolean(meta && meta.hadIdent && !meta.isCtrlHeader);
      lastClosedParenWasCtrlHeader = Boolean(meta && meta.isCtrlHeader);
      ternaryDepth = meta ? meta.prevTernaryDepth : 0;
      inSwitchCaseExpr = meta ? meta.prevInSwitchCaseExpr : false;
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      lastNonWsToken = ')';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '[') {
      bracketStack.push({
        prevTernaryDepth: ternaryDepth,
        prevInSwitchCaseExpr: inSwitchCaseExpr,
      });
      ternaryDepth = 0;
      inSwitchCaseExpr = false;
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      expectMethodBrace = false;
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = '[';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === ']') {
      const bMeta = bracketStack.pop();
      ternaryDepth = bMeta ? bMeta.prevTernaryDepth : 0;
      inSwitchCaseExpr = bMeta ? bMeta.prevInSwitchCaseExpr : false;
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      expectMethodBrace = false;
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = ']';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '{') {
      if (expectMethodBrace) {
        expectMethodBrace = false;
        const brace = readBalancedBracesForGate(text, i);
        i = brace && brace.endIdx < endIdx ? brace.endIdx + 1 : endIdx;
        lastIdentBeforeParen = '';
        prevIdentBeforeLast = '';
        lastClosedParenWasCtrlHeader = false;
        lastNonWsToken = '}';
        sawNewlineSinceLastToken = false;
        lastColonWasTernary = false;
        continue;
      }
      const currentlyInObj = braceStack.length > 0 && braceStack[braceStack.length - 1].isObj;
      const isCtrlBlock =
        !currentlyInObj &&
        !lastColonWasTernary &&
        (lastClosedParenWasCtrlHeader ||
          lastNonWsToken === 'else' ||
          lastNonWsToken === 'do' ||
          lastNonWsToken === 'try' ||
          lastNonWsToken === 'finally' ||
          extractLeadingLabelsForGate(text, startIdx, i).length > 0 ||
          isBareBlockStartForGate(text, startIdx, i));
      braceStack.push({
        isObj: !isCtrlBlock,
        prevTernaryDepth: ternaryDepth,
        prevInSwitchCaseExpr: inSwitchCaseExpr,
      });
      ternaryDepth = 0;
      inSwitchCaseExpr = false;
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = '{';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }
    if (ch === '}') {
      const bTop = braceStack.pop();
      ternaryDepth = bTop ? bTop.prevTernaryDepth : 0;
      inSwitchCaseExpr = bTop ? bTop.prevInSwitchCaseExpr : false;
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      lastClosedParenWasCtrlHeader = false;
      expectMethodBrace = false;
      lastNonWsToken = '}';
      sawNewlineSinceLastToken = false;
      lastColonWasTernary = false;
      i++;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, endIdx).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > startIdx ? text[i - 1] : '';
        const isPropAccess = prevChar === '.';
        const inObjectLiteral = braceStack.length > 0 && braceStack[braceStack.length - 1].isObj;
        if (!isPropAccess && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'function') {
            let k = i + word.length;
            while (k < endIdx && /[\s*]/.test(text[k])) k++;
            const nameM = text.slice(k, endIdx).match(/^[A-Za-z_$][\w$]*/);
            if (nameM) k += nameM[0].length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              if (bal && bal.endIdx < endIdx) {
                let bPos = bal.endIdx + 1;
                while (bPos < endIdx && /\s/.test(text[bPos])) bPos++;
                if (text[bPos] === '{') {
                  const brace = readBalancedBracesForGate(text, bPos);
                  i = brace && brace.endIdx < endIdx ? brace.endIdx + 1 : endIdx;
                  expectMethodBrace = false;
                  lastIdentBeforeParen = '';
                  prevIdentBeforeLast = '';
                  lastClosedParenWasCtrlHeader = false;
                  lastNonWsToken = '}';
                  sawNewlineSinceLastToken = false;
                  lastColonWasTernary = false;
                  continue;
                }
              }
            }
          }
          if (word === 'return') {
            let k = i + word.length;
            while (k < endIdx && /\s/.test(text[k])) k++;
            if (text[k] !== ':') {
              return true;
            }
          }
          if (includeOuterBreak && (word === 'break' || word === 'continue')) {
            const k = skipHorizontalWsAndCommentsForGate(text, i + word.length, endIdx);
            const lblM = text.slice(k, endIdx).match(/^([A-Za-z_$][\w$]*)/);
            if (lblM && !localLabels.has(lblM[1])) {
              return true;
            }
          }
          const isStmtBoundary =
            lastNonWsToken === '' ||
            lastNonWsToken === ';' ||
            lastNonWsToken === '{' ||
            lastNonWsToken === '}' ||
            (lastNonWsToken === ':' && !lastColonWasTernary) ||
            lastNonWsToken === 'else' ||
            lastClosedParenWasCtrlHeader ||
            (sawNewlineSinceLastToken && !NON_ASI_PREV_TOKENS_FOR_GATE.has(lastNonWsToken));
          if (
            includeOuterBreak &&
            parenMetaStack.length === 0 &&
            bracketStack.length === 0 &&
            !inObjectLiteral &&
            ternaryDepth === 0 &&
            !inSwitchCaseExpr &&
            isStmtBoundary &&
            word !== 'default'
          ) {
            const k = skipHorizontalWsAndCommentsForGate(text, i + word.length, endIdx);
            if (text[k] === ':' && /^\s*(?:for|while|do|switch|if|try|\{|[A-Za-z_$][\w$]*\s*:)/.test(text.slice(k + 1, endIdx))) {
              localLabels.add(word);
            }
          }
          if (word === 'case' && parenMetaStack.length === 0 && bracketStack.length === 0 && !inObjectLiteral) {
            inSwitchCaseExpr = true;
          } else if (word === 'default' && parenMetaStack.length === 0 && bracketStack.length === 0 && !inObjectLiteral) {
            inSwitchCaseExpr = false;
          }
          prevIdentBeforeLast = lastIdentBeforeParen;
          lastIdentBeforeParen = word;
          lastNonWsToken = word;
        } else {
          prevIdentBeforeLast = '';
          lastIdentBeforeParen = '';
          lastNonWsToken = word;
        }
        expectMethodBrace = false;
        lastClosedParenWasCtrlHeader = false;
        sawNewlineSinceLastToken = false;
        lastColonWasTernary = false;
        i += word.length;
        continue;
      }
    }

    if (ch === '\n') {
      sawNewlineSinceLastToken = true;
      i++;
      continue;
    }

    if (!/\s/.test(ch) && ch !== '*') {
      const inObjectLiteral = braceStack.length > 0 && braceStack[braceStack.length - 1].isObj;
      if (ch === '?' && text[i + 1] !== '?' && !(text[i + 1] === '.' && !/[0-9]/.test(text[i + 2] || ''))) {
        if (!inObjectLiteral) ternaryDepth++;
        lastColonWasTernary = false;
      } else if (ch === ':' && !inObjectLiteral) {
        if (ternaryDepth > 0) {
          ternaryDepth--;
          lastColonWasTernary = true;
        } else {
          if (inSwitchCaseExpr) inSwitchCaseExpr = false;
          lastColonWasTernary = false;
        }
      } else {
        if (ch === ';') inSwitchCaseExpr = false;
        lastColonWasTernary = false;
      }
      lastIdentBeforeParen = '';
      prevIdentBeforeLast = '';
      lastClosedParenWasCtrlHeader = false;
      lastNonWsToken = ch;
      sawNewlineSinceLastToken = false;
      if (ch !== '{') expectMethodBrace = false;
    }
    i++;
  }
  return false;
}

const CATCH_FAIL_CALL_RE = /\bassert\s*\.\s*fail\s*\(|\bexpect\s*\.\s*unreachable\s*\(|\bprocess\s*\.\s*exit\s*\(\s*[1-9]\d*\s*\)/;

function containsCatchAssertionOrFail(rawSlice) {
  const masked = maskJsStringsWithSpaces(rawSlice);
  return ASSERTION_EXPR_RE.test(masked) || TEST_BLOCK_CALL_RE.test(masked) || CATCH_FAIL_CALL_RE.test(masked);
}

function findDynamicCondExprEnd(text, startPos, stopLevel) {
  let p = 0;
  let b = 0;
  let c = 0;
  let ternDepth = 0;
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
    if (ch === '/' && isRegexStart(text, k)) {
      const reEnd = scanRegexLiteralEnd(text, k);
      if (reEnd >= 0) { k = reEnd; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
    if (ch === '(') p++;
    else if (ch === ')') { if (p === 0) return k; p--; }
    else if (ch === '[') b++;
    else if (ch === ']') { if (b === 0) return k; b--; }
    else if (ch === '{') c++;
    else if (ch === '}') { if (c === 0) return k; c--; }
    else if (p === 0 && b === 0 && c === 0) {
      if (ch === ';' || ch === ',') return k;
      if (ch === ':') {
        if (stopLevel === 'assign' && ternDepth > 0) { ternDepth--; continue; }
        return k;
      }
      if (ch === '?' && text[k + 1] !== '.' && text[k + 1] !== '?' && text[k + 1] !== ':') {
        if (stopLevel === 'assign') { ternDepth++; continue; }
        return k;
      }
      if (stopLevel === 'and') {
        if (ch === '|' && text[k + 1] === '|' && text[k + 2] !== '=') return k;
        if (ch === '?' && text[k + 1] === '?' && text[k + 2] !== '=') return k;
      }
      if (ch === '\n' && ternDepth === 0) {
        const prev = text.slice(startPos, k).trimEnd();
        const nextTrim = text.slice(k + 1).trimStart();
        if (
          prev &&
          !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev) &&
          !/^(?:&&|\|\||\?\?|\?(?![.?])|:)/.test(nextTrim)
        ) {
          return k;
        }
      }
    }
  }
  return text.length;
}

function findDynamicTernaryColonAndEnd(text, qIdx) {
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
    if (ch === '/' && isRegexStart(text, k)) {
      const reEnd = scanRegexLiteralEnd(text, k);
      if (reEnd >= 0) { k = reEnd; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
    if (ch === '(') p++;
    else if (ch === ')') { if (p === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; p--; }
    else if (ch === '[') b++;
    else if (ch === ']') { if (b === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; b--; }
    else if (ch === '{') c++;
    else if (ch === '}') { if (c === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; c--; }
    else if (p === 0 && b === 0 && c === 0) {
      if (ch === '?' && text[k + 1] !== '.' && text[k + 1] !== '?' && text[k + 1] !== ':') {
        ternDepth++;
      } else if (ch === ':') {
        if (ternDepth === 0) {
          if (colonIdx < 0) colonIdx = k;
          else return { colonIdx, endIdx: k };
        } else {
          ternDepth--;
        }
      } else if (ch === ';' || ch === ',') {
        return colonIdx >= 0 ? { colonIdx, endIdx: k } : null;
      } else if (ch === '\n' && colonIdx >= 0) {
        const prev = text.slice(colonIdx + 1, k).trimEnd();
        const nextTrim = text.slice(k + 1).trimStart();
        if (
          prev &&
          !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev) &&
          !/^(?:&&|\|\||\?\?|\?(?![.?])|:)/.test(nextTrim)
        ) {
          return { colonIdx, endIdx: k };
        }
      }
    }
  }
  return colonIdx >= 0 ? { colonIdx, endIdx: text.length } : null;
}

function analyzeTernaryArmForCatch(rawArm) {
  const cleaned = maskDynamicConditionalCatchExpressions(rawArm);
  const masked = maskJsStringsWithSpaces(cleaned);
  const hasFail = CATCH_FAIL_CALL_RE.test(masked);
  const hasAssertion = ASSERTION_EXPR_RE.test(masked) || TEST_BLOCK_CALL_RE.test(masked);
  const hasNonTrivialAssertion = hasAssertion && !isTrivialTautology(cleaned);
  return { cleaned, hasFail, hasAssertion, hasNonTrivialAssertion };
}

function skipWsAndCommentsForGate(text, pos) {
  let k = pos;
  while (k < text.length) {
    if (/\s/.test(text[k])) { k++; continue; }
    if (text[k] === '/' && text[k + 1] === '/') {
      while (k < text.length && text[k] !== '\n') k++;
      continue;
    }
    if (text[k] === '/' && text[k + 1] === '*') {
      const cl = text.indexOf('*/', k + 2);
      k = cl >= 0 ? cl + 2 : text.length;
      continue;
    }
    break;
  }
  return k;
}

function readBalancedBracketsForGate(text, openIdx) {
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
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : text.length;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) { i = reEnd; continue; }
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

function scanOptionalChainTailEnd(text, optIdx) {
  let k = optIdx + 2;
  let hasInitialSegment = false;
  while (k < text.length) {
    const nextPos = skipWsAndCommentsForGate(text, k);
    if (!hasInitialSegment) {
      hasInitialSegment = true;
      if (text[nextPos] === '(') {
        const bal = readBalancedParens(text, nextPos);
        if (!bal) return optIdx + 2;
        k = bal.endIdx + 1;
        continue;
      }
      if (text[nextPos] === '[') {
        const bal = readBalancedBracketsForGate(text, nextPos);
        if (!bal) return optIdx + 2;
        k = bal.endIdx + 1;
        continue;
      }
      const idM = text.slice(nextPos).match(/^#?[A-Za-z_$][\w$]*/);
      if (!idM) return optIdx + 2;
      k = nextPos + idM[0].length;
      continue;
    }
    if (text[nextPos] === '?' && text[nextPos + 1] === '.' && !/[0-9]/.test(text[nextPos + 2] || '')) {
      const afterOpt = skipWsAndCommentsForGate(text, nextPos + 2);
      if (text[afterOpt] === '(') {
        const bal = readBalancedParens(text, afterOpt);
        if (!bal) break;
        k = bal.endIdx + 1;
        continue;
      }
      if (text[afterOpt] === '[') {
        const bal = readBalancedBracketsForGate(text, afterOpt);
        if (!bal) break;
        k = bal.endIdx + 1;
        continue;
      }
      const idM = text.slice(afterOpt).match(/^#?[A-Za-z_$][\w$]*/);
      if (!idM) break;
      k = afterOpt + idM[0].length;
      continue;
    }
    if (text[nextPos] === '.' && text[nextPos + 1] !== '.') {
      const afterDot = skipWsAndCommentsForGate(text, nextPos + 1);
      const idM = text.slice(afterDot).match(/^#?[A-Za-z_$][\w$]*/);
      if (!idM) break;
      k = afterDot + idM[0].length;
      continue;
    }
    if (text[nextPos] === '(') {
      const bal = readBalancedParens(text, nextPos);
      if (!bal) break;
      k = bal.endIdx + 1;
      continue;
    }
    if (text[nextPos] === '[') {
      const bal = readBalancedBracketsForGate(text, nextPos);
      if (!bal) break;
      k = bal.endIdx + 1;
      continue;
    }
    break;
  }
  return k;
}

function maskDynamicConditionalCatchExpressions(text) {
  if (!text) return '';
  const chars = text.split('');
  const scopeStack = [{ exprStart: 0, andOrStart: 0, orOnlyStart: 0 }];
  let quote = null;

  const maskRange = (lo, hi) => {
    for (let k = lo; k < hi; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  };
  const writeSlice = (offset, replacement) => {
    for (let k = 0; k < replacement.length; k++) {
      chars[offset + k] = replacement[k];
    }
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
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : text.length;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) { i = reEnd; continue; }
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
      const nextTrim = text.slice(i + 1).trimStart();
      if (
        !prev ||
        (!/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev) && !/^(?:&&|\|\||\?\?|\?(?![.?])|:)/.test(nextTrim))
      ) {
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

    if (ch === '?' && text[i + 1] === '.' && !/[0-9]/.test(text[i + 2] || '')) {
      const tailEnd = scanOptionalChainTailEnd(text, i);
      if (tailEnd > i + 2 && containsCatchAssertionOrFail(text.slice(i, tailEnd))) {
        maskRange(i, tailEnd);
        top.exprStart = tailEnd;
        top.andOrStart = tailEnd;
        top.orOnlyStart = tailEnd;
        i = tailEnd - 1;
        continue;
      }
      i++;
      continue;
    }

    if (
      (ch === '&' && text[i + 1] === '&' && text[i + 2] === '=') ||
      (ch === '|' && text[i + 1] === '|' && text[i + 2] === '=') ||
      (ch === '?' && text[i + 1] === '?' && text[i + 2] === '=')
    ) {
      const rhsEnd = findDynamicCondExprEnd(text, i + 3, 'assign');
      if (containsCatchAssertionOrFail(text.slice(i + 3, rhsEnd))) {
        maskRange(i + 3, rhsEnd);
        top.exprStart = rhsEnd;
        top.andOrStart = rhsEnd;
        top.orOnlyStart = rhsEnd;
        i = rhsEnd - 1;
        continue;
      }
      top.exprStart = i + 3;
      top.andOrStart = i + 3;
      top.orOnlyStart = i + 3;
      i += 2;
      continue;
    }

    if (ch === '&' && text[i + 1] === '&' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.andOrStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      if (!(ev.ok && Boolean(ev.value))) {
        const rhsEnd = findDynamicCondExprEnd(text, i + 2, 'and');
        if (containsCatchAssertionOrFail(text.slice(i + 2, rhsEnd))) {
          maskRange(i + 2, rhsEnd);
          top.andOrStart = rhsEnd;
          i = rhsEnd - 1;
          continue;
        }
      }
      top.andOrStart = i + 2;
      i++;
      continue;
    }

    if (ch === '|' && text[i + 1] === '|' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.orOnlyStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      if (!(ev.ok && !ev.value)) {
        const rhsEnd = findDynamicCondExprEnd(text, i + 2, 'or');
        if (containsCatchAssertionOrFail(text.slice(i + 2, rhsEnd))) {
          maskRange(i + 2, rhsEnd);
          top.andOrStart = rhsEnd;
          top.orOnlyStart = rhsEnd;
          i = rhsEnd - 1;
          continue;
        }
      }
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }

    if (ch === '?' && text[i + 1] === '?' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.orOnlyStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      if (!(ev.ok && (ev.value === null || ev.value === undefined))) {
        const rhsEnd = findDynamicCondExprEnd(text, i + 2, 'or');
        if (containsCatchAssertionOrFail(text.slice(i + 2, rhsEnd))) {
          maskRange(i + 2, rhsEnd);
          top.andOrStart = rhsEnd;
          top.orOnlyStart = rhsEnd;
          i = rhsEnd - 1;
          continue;
        }
      }
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }

    if (ch === '?' && text[i + 1] !== '.' && text[i + 1] !== '?' && text[i + 1] !== ':') {
      const condSlice = text.slice(top.exprStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      const tern = findDynamicTernaryColonAndEnd(text, i);
      if (tern) {
        if (ev.ok) {
          if (ev.value) {
            maskRange(tern.colonIdx + 1, tern.endIdx);
          } else {
            maskRange(i + 1, tern.colonIdx);
          }
        } else {
          const armA = text.slice(i + 1, tern.colonIdx);
          const armB = text.slice(tern.colonIdx + 1, tern.endIdx);
          if (containsCatchAssertionOrFail(armA) || containsCatchAssertionOrFail(armB)) {
            const aInfo = analyzeTernaryArmForCatch(armA);
            const bInfo = analyzeTernaryArmForCatch(armB);
            if (aInfo.hasFail && bInfo.hasFail) {
              writeSlice(i + 1, aInfo.cleaned);
              writeSlice(tern.colonIdx + 1, bInfo.cleaned);
            } else if (aInfo.hasNonTrivialAssertion && bInfo.hasNonTrivialAssertion) {
              const failCallRe = /\b(?:assert\s*\.\s*fail|expect\s*\.\s*unreachable|process\s*\.\s*exit)\s*\(/g;
              writeSlice(i + 1, stripBalancedCalls(aInfo.cleaned, failCallRe));
              writeSlice(tern.colonIdx + 1, stripBalancedCalls(bInfo.cleaned, failCallRe));
            } else {
              maskRange(i + 1, tern.colonIdx);
              maskRange(tern.colonIdx + 1, tern.endIdx);
            }
            top.exprStart = tern.endIdx;
            top.andOrStart = tern.endIdx;
            top.orOnlyStart = tern.endIdx;
            i = tern.endIdx - 1;
            continue;
          }
        }
      }
      top.exprStart = i + 1;
      top.andOrStart = i + 1;
      top.orOnlyStart = i + 1;
    }
  }
  return chars.join('');
}

function extractUnconditionalLiveBranchText(text, branchStart, branchEnd) {
  const chunks = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let stmtStart = branchStart;
  let i = branchStart;

  const flushUntil = (endPos) => {
    if (endPos > stmtStart) {
      chunks.push(text.slice(stmtStart, endPos));
    }
    stmtStart = endPos;
  };

  while (i < branchEnd) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < branchEnd && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 && closeIdx + 2 <= branchEnd ? closeIdx + 2 : branchEnd;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < branchEnd) { i = reEnd + 1; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }

    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i++; continue; }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }

    if (ch === '=' && text[i + 1] === '>' && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      flushUntil(i + 2);
      let k = i + 2;
      while (k < branchEnd && /\s/.test(text[k])) k++;
      let skipEnd = k;
      if (text[k] === '{') {
        const brace = readBalancedBracesForGate(text, k);
        skipEnd = brace && brace.endIdx < branchEnd ? brace.endIdx + 1 : branchEnd;
      } else {
        skipEnd = scanConciseExprEndForGate(text, k, branchEnd);
      }
      i = skipEnd;
      stmtStart = skipEnd;
      continue;
    }

    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        const brace = readBalancedBracesForGate(text, i);
        if (brace && brace.endIdx < branchEnd) {
          if (isBareBlockStartForGate(text, branchStart, i)) {
            flushUntil(i);
            const sub = extractUnconditionalLiveBranchText(text, i + 1, brace.endIdx);
            if (sub.liveText) chunks.push(sub.liveText);
            if (sub.terminated) {
              return { liveText: chunks.join('\n'), terminated: true, keyword: sub.keyword, mayReturnEarly: false };
            }
            if (sub.mayReturnEarly) {
              return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
            }
          } else {
            const blockLabels = extractLeadingLabelsForGate(text, stmtStart, i);
            flushUntil(i);
            if (
              blockLabels.length > 0 &&
              containsControlFlowReturnForGate(text, i + 1, brace.endIdx, {
                includeOuterBreak: true,
                localLabels: blockLabels,
              })
            ) {
              return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
            }
          }
          i = brace.endIdx + 1;
          stmtStart = i;
          continue;
        }
      }
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i++;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, branchEnd).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > branchStart ? text[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'if') {
            let k = i + word.length;
            while (k < branchEnd && /\s/.test(text[k])) k++;
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              if (bal && bal.endIdx < branchEnd) {
                const cons = parseGateBranchStatement(text, bal.endIdx + 1);
                let elseBranch = null;
                if (cons && cons.endIdx <= branchEnd) {
                  const afterCons = text.slice(cons.endIdx, branchEnd);
                  const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
                  if (elseM) {
                    elseBranch = parseGateBranchStatement(text, cons.endIdx + elseM[0].length);
                    if (elseBranch && elseBranch.endIdx > branchEnd) elseBranch = null;
                  }
                }
                const stmtEnd = Math.min(
                  branchEnd,
                  elseBranch ? elseBranch.endIdx : cons && cons.endIdx <= branchEnd ? cons.endIdx : bal.endIdx + 1,
                );
                flushUntil(i);
                const ev = evaluateConstExprForGate(bal.content);
                if (ev.ok) {
                  const activeBranch = ev.value ? cons : elseBranch;
                  if (activeBranch) {
                    const sub = extractUnconditionalLiveBranchText(
                      text,
                      activeBranch.innerStart,
                      Math.min(activeBranch.innerEnd, branchEnd),
                    );
                    if (sub.liveText) chunks.push(sub.liveText);
                    if (sub.terminated) {
                      return { liveText: chunks.join('\n'), terminated: true, keyword: sub.keyword, mayReturnEarly: false };
                    }
                    if (sub.mayReturnEarly) {
                      return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                    }
                  }
                } else {
                  const ifLocalLabels = extractLeadingLabelsForGate(text, stmtStart, i);
                  const condOpts = { includeOuterBreak: true, localLabels: ifLocalLabels };
                  const consMayReturn =
                    cons && containsControlFlowReturnForGate(text, cons.innerStart, Math.min(cons.innerEnd, branchEnd), condOpts);
                  const elseMayReturn =
                    elseBranch &&
                    containsControlFlowReturnForGate(
                      text,
                      elseBranch.innerStart,
                      Math.min(elseBranch.innerEnd, branchEnd),
                      condOpts,
                    );
                  if (consMayReturn || elseMayReturn) {
                    return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                  }
                }
                i = stmtEnd;
                stmtStart = stmtEnd;
                continue;
              }
            }
          } else if (word === 'for' || word === 'while' || word === 'with') {
            let k = i + word.length;
            while (k < branchEnd && /\s/.test(text[k])) k++;
            if (word === 'for') {
              const awaitM = text.slice(k, branchEnd).match(/^await(?![A-Za-z0-9_$])\s*/);
              if (awaitM) k += awaitM[0].length;
            }
            if (text[k] === '(') {
              const bal = readBalancedParens(text, k);
              if (bal && bal.endIdx < branchEnd) {
                const body = parseGateBranchStatement(text, bal.endIdx + 1);
                const stmtEnd = Math.min(
                  branchEnd,
                  body && body.endIdx <= branchEnd ? body.endIdx : bal.endIdx + 1,
                );
                const loopLabels = extractLeadingLabelsForGate(text, stmtStart, i);
                flushUntil(i);
                if (
                  body &&
                  containsControlFlowReturnForGate(text, body.innerStart, Math.min(body.innerEnd, branchEnd), {
                    includeOuterBreak: true,
                    localLabels: loopLabels,
                  })
                ) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
                i = stmtEnd;
                stmtStart = stmtEnd;
                continue;
              }
            }
          } else if (word === 'switch') {
            let k = i + word.length;
            while (k < branchEnd && /\s/.test(text[k])) k++;
            if (text[k] === '(') {
              const parsedSw = parseGateSwitchStatement(text, i, k - i + 1);
              if (parsedSw && parsedSw.endIdx <= branchEnd) {
                const switchLabels = extractLeadingLabelsForGate(text, stmtStart, i);
                flushUntil(i);
                if (
                  containsControlFlowReturnForGate(text, i, parsedSw.endIdx, {
                    includeOuterBreak: true,
                    localLabels: switchLabels,
                  })
                ) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
                i = parsedSw.endIdx;
                stmtStart = parsedSw.endIdx;
                continue;
              }
            }
          } else if (word === 'do') {
            const doParsed = parseDoConstructForGate(text, i, branchEnd);
            if (doParsed) {
              const doLabels = extractLeadingLabelsForGate(text, stmtStart, i);
              flushUntil(i);
              const bodySliceMasked = maskJsStringsWithSpaces(text.slice(doParsed.innerStart, doParsed.innerEnd));
              if (!/\b(?:break|continue)\b/.test(bodySliceMasked)) {
                const sub = extractUnconditionalLiveBranchText(text, doParsed.innerStart, doParsed.innerEnd);
                if (sub.liveText) chunks.push(sub.liveText);
                if (sub.terminated) {
                  return { liveText: chunks.join('\n'), terminated: true, keyword: sub.keyword, mayReturnEarly: false };
                }
                if (sub.mayReturnEarly) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
              } else if (
                containsControlFlowReturnForGate(text, doParsed.innerStart, doParsed.innerEnd, {
                  includeOuterBreak: true,
                  localLabels: doLabels,
                })
              ) {
                return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
              }
              i = doParsed.endIdx;
              stmtStart = doParsed.endIdx;
              continue;
            }
          } else if (word === 'try') {
            const tryParsed = parseTryConstructForGate(text, i, branchEnd);
            if (tryParsed) {
              flushUntil(i);
              const finSub = tryParsed.finallySpan
                ? extractUnconditionalLiveBranchText(text, tryParsed.finallySpan.innerStart, tryParsed.finallySpan.innerEnd)
                : null;
              if (finSub?.terminated) {
                if (finSub.liveText) chunks.push(finSub.liveText);
                return { liveText: chunks.join('\n'), terminated: true, keyword: finSub.keyword, mayReturnEarly: false };
              }
              if (!tryParsed.catchSpan) {
                const trySub = extractUnconditionalLiveBranchText(text, tryParsed.trySpan.innerStart, tryParsed.trySpan.innerEnd);
                if (trySub.liveText) chunks.push(trySub.liveText);
                if (finSub?.liveText) chunks.push(finSub.liveText);
                if (finSub?.mayReturnEarly) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
                if (trySub.terminated) {
                  return { liveText: chunks.join('\n'), terminated: true, keyword: trySub.keyword, mayReturnEarly: false };
                }
                if (trySub.mayReturnEarly) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
              } else {
                const trySub = extractUnconditionalLiveBranchText(text, tryParsed.trySpan.innerStart, tryParsed.trySpan.innerEnd);
                const catchSub = extractUnconditionalLiveBranchText(text, tryParsed.catchSpan.innerStart, tryParsed.catchSpan.innerEnd);
                if (finSub?.liveText) chunks.push(finSub.liveText);
                if (finSub?.mayReturnEarly) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
                if (trySub.terminated && catchSub.terminated) {
                  const kw = trySub.keyword === 'throw' && catchSub.keyword === 'throw' ? 'throw' : 'return';
                  return { liveText: chunks.join('\n'), terminated: true, keyword: kw, mayReturnEarly: false };
                }
                if (
                  trySub.mayReturnEarly ||
                  catchSub.mayReturnEarly ||
                  (trySub.terminated && trySub.keyword === 'return') ||
                  (catchSub.terminated && catchSub.keyword === 'return')
                ) {
                  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
                }
              }
              i = tryParsed.endIdx;
              stmtStart = tryParsed.endIdx;
              continue;
            }
          } else if (word === 'break' || word === 'continue') {
            const stmt = parseGateBranchStatement(text, i);
            const stmtEnd = Math.min(
              branchEnd,
              stmt && stmt.endIdx <= branchEnd ? stmt.endIdx : i + word.length,
            );
            flushUntil(stmtEnd);
            return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: true };
          } else if (word === 'return' || word === 'throw') {
            const stmt = parseGateBranchStatement(text, i);
            const stmtEnd = Math.min(
              branchEnd,
              stmt && stmt.endIdx <= branchEnd ? stmt.endIdx : i + word.length,
            );
            flushUntil(stmtEnd);
            return { liveText: chunks.join('\n'), terminated: true, keyword: word, mayReturnEarly: false };
          }
        }
        i += word.length;
        continue;
      }
    }
    i++;
  }
  flushUntil(branchEnd);
  return { liveText: chunks.join('\n'), terminated: false, keyword: null, mayReturnEarly: false };
}

function evaluateTryAssertionSwallowing(text, tryParsed, lineIdxAt) {
  if (!tryParsed) return null;
  const tryInner = text.slice(tryParsed.trySpan.innerStart, tryParsed.trySpan.innerEnd);
  const tryMasked = maskJsStringsWithSpaces(tryInner);
  const tryHasAnyAssertion = ASSERTION_EXPR_RE.test(tryMasked) || TEST_BLOCK_CALL_RE.test(tryMasked);

  let catchInner = '';
  let catchMasked = '';
  let catchHasAnyAssertion = false;
  if (tryParsed.catchSpan) {
    catchInner = text.slice(tryParsed.catchSpan.innerStart, tryParsed.catchSpan.innerEnd);
    catchMasked = maskJsStringsWithSpaces(catchInner);
    catchHasAnyAssertion = ASSERTION_EXPR_RE.test(catchMasked) || TEST_BLOCK_CALL_RE.test(catchMasked);
  }

  if (tryParsed.finallySpan) {
    const finHit = findUnconditionalEarlyExitInBranch(
      text,
      tryParsed.finallySpan.innerStart,
      tryParsed.finallySpan.innerEnd,
      lineIdxAt,
    );
    const finSub = extractUnconditionalLiveBranchText(
      text,
      tryParsed.finallySpan.innerStart,
      tryParsed.finallySpan.innerEnd,
    );
    if (
      (tryHasAnyAssertion || catchHasAnyAssertion) &&
      ((finHit && finHit.keyword === 'return') ||
        (finSub.terminated && finSub.keyword === 'return') ||
        finSub.mayReturnEarly)
    ) {
      const deadSpans = [{ startOffset: tryParsed.trySpan.innerStart, endOffset: tryParsed.trySpan.innerEnd }];
      if (tryParsed.catchSpan) {
        deadSpans.push({ startOffset: tryParsed.catchSpan.innerStart, endOffset: tryParsed.catchSpan.innerEnd });
      }
      return {
        kind: 'finally-return',
        lineIdx: finHit ? finHit.lineIdx : lineIdxAt(tryParsed.finallySpan.innerStart),
        keyword: 'return',
        detail: 'Unconditional "return" or abrupt break inside finally discards test assertion failure(s) in try/catch',
        deadSpans,
      };
    }
  }

  if (tryParsed.catchSpan && tryHasAnyAssertion) {
    const catchUncond = extractUnconditionalLiveBranchText(
      text,
      tryParsed.catchSpan.innerStart,
      tryParsed.catchSpan.innerEnd,
    );
    const catchDeadSpans = findDeadShortCircuitOrTernarySpans(catchUncond.liveText);
    const catchLiveNoDead = maskSpansInTextPreservingLines(catchUncond.liveText, catchDeadSpans);
    const catchLiveEffective = maskDynamicConditionalCatchExpressions(catchLiveNoDead);
    const catchLiveMasked = maskJsStringsWithSpaces(catchLiveEffective);
    const catchRethrowsOrFails =
      catchUncond.keyword === 'throw' ||
      CATCH_FAIL_CALL_RE.test(catchLiveMasked);
    if (!catchRethrowsOrFails) {
      const tryWithoutFail = stripBalancedCalls(
        tryMasked,
        /\b(?:assert\s*\.\s*fail|expect\s*\.\s*unreachable)\s*\(/g,
      );
      const tryHasNonFailAssertion =
        ASSERTION_EXPR_RE.test(tryWithoutFail) || TEST_BLOCK_CALL_RE.test(tryWithoutFail);
      const catchHasLiveAssertion =
        ASSERTION_EXPR_RE.test(catchLiveMasked) || TEST_BLOCK_CALL_RE.test(catchLiveMasked);
      const catchHasNonTrivialAssertion =
        catchHasLiveAssertion && !isTrivialTautology(catchLiveEffective);
      if (tryHasNonFailAssertion || !catchHasNonTrivialAssertion) {
        return {
          kind: 'catch-swallow',
          lineIdx: lineIdxAt(tryParsed.trySpan.innerStart),
          keyword: 'catch',
          detail: 'try/catch block swallows test assertion failure(s) without rethrowing or failing',
          deadSpans: [{ startOffset: tryParsed.trySpan.innerStart, endOffset: tryParsed.trySpan.innerEnd }],
        };
      }
    }
  }

  return null;
}

function evaluateTryConstructEarlyExit(text, tryParsed, branchEnd, lineIdxAt) {
  if (tryParsed.finallySpan) {
    const finHit = findUnconditionalEarlyExitInBranch(
      text,
      tryParsed.finallySpan.innerStart,
      tryParsed.finallySpan.innerEnd,
      lineIdxAt,
    );
    if (finHit) {
      return {
        ...finHit,
        hasInternalSubsequentAssertion:
          finHit.hasInternalSubsequentAssertion ||
          hasSubsequentAssertionInEnclosingScope(text, tryParsed.endIdx, branchEnd),
      };
    }
  }
  if (!tryParsed.catchSpan) {
    const tryHit = findUnconditionalEarlyExitInBranch(
      text,
      tryParsed.trySpan.innerStart,
      tryParsed.trySpan.innerEnd,
      lineIdxAt,
    );
    if (tryHit) {
      return {
        ...tryHit,
        hasInternalSubsequentAssertion:
          tryHit.hasInternalSubsequentAssertion ||
          hasSubsequentAssertionInEnclosingScope(text, tryParsed.endIdx, branchEnd),
      };
    }
  } else {
    const tryHit = findUnconditionalEarlyExitInBranch(
      text,
      tryParsed.trySpan.innerStart,
      tryParsed.trySpan.innerEnd,
      lineIdxAt,
    );
    if (tryHit) {
      if (tryHit.hasInternalSubsequentAssertion) {
        return tryHit;
      }
      const catchHit = findUnconditionalEarlyExitInBranch(
        text,
        tryParsed.catchSpan.innerStart,
        tryParsed.catchSpan.innerEnd,
        lineIdxAt,
      );
      if (catchHit) {
        return {
          ...tryHit,
          hasInternalSubsequentAssertion:
            hasSubsequentAssertionInEnclosingScope(text, tryParsed.endIdx, branchEnd),
        };
      }
    } else {
      const catchHit = findUnconditionalEarlyExitInBranch(
        text,
        tryParsed.catchSpan.innerStart,
        tryParsed.catchSpan.innerEnd,
        lineIdxAt,
      );
      if (catchHit && catchHit.hasInternalSubsequentAssertion) {
        return catchHit;
      }
    }
  }
  return null;
}

function findDeadShortCircuitOrTernarySpans(text, { requireAssertion = true } = {}) {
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
      if (ch === '/' && isRegexStart(text, k)) {
        const reEnd = scanRegexLiteralEnd(text, k);
        if (reEnd >= 0) { k = reEnd; continue; }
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
          if (prev && !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) {
            return k;
          }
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
      if (ch === '/' && isRegexStart(text, k)) {
        const reEnd = scanRegexLiteralEnd(text, k);
        if (reEnd >= 0) { k = reEnd; continue; }
      }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
      if (ch === '(') p++;
      else if (ch === ')') { if (p === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; p--; }
      else if (ch === '[') b++;
      else if (ch === ']') { if (b === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; b--; }
      else if (ch === '{') c++;
      else if (ch === '}') { if (c === 0) return colonIdx >= 0 ? { colonIdx, endIdx: k } : null; c--; }
      else if (p === 0 && b === 0 && c === 0) {
        if (ch === '?' && text[k + 1] !== '.' && text[k + 1] !== '?' && text[k + 1] !== ':') {
          ternDepth++;
        } else if (ch === ':') {
          if (ternDepth === 0) {
            if (colonIdx < 0) colonIdx = k;
            else return { colonIdx, endIdx: k };
          } else {
            ternDepth--;
          }
        } else if (ch === ';' || ch === ',') {
          return colonIdx >= 0 ? { colonIdx, endIdx: k } : null;
        } else if (ch === '\n' && colonIdx >= 0) {
          const prev = text.slice(colonIdx + 1, k).trimEnd();
          if (prev && !/(?:&&|\|\||\?\?|[.+\-*/([,?:=!])$/.test(prev)) {
            return { colonIdx, endIdx: k };
          }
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
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 ? closeIdx + 1 : text.length;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) { i = reEnd; continue; }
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
      const ev = evaluateConstExprForGate(condSlice);
      if (ev.ok && !ev.value) {
        const rhsEnd = findExprEnd(i + 2, true);
        if (!requireAssertion) {
          results.push({ kind: 'short-circuit-and', startOffset: i + 2, endOffset: rhsEnd, cond: condSlice });
        } else {
          const rhsMasked = maskJsStringsWithSpaces(text.slice(i + 2, rhsEnd));
          if (ASSERTION_EXPR_RE.test(rhsMasked) || TEST_BLOCK_CALL_RE.test(rhsMasked)) {
            results.push({ kind: 'short-circuit-and', startOffset: top.andOrStart, endOffset: rhsEnd, cond: condSlice });
          }
        }
      }
      top.andOrStart = i + 2;
      i++;
      continue;
    }

    if (ch === '|' && text[i + 1] === '|' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.orOnlyStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      if (ev.ok && Boolean(ev.value)) {
        const rhsEnd = findExprEnd(i + 2, false);
        if (!requireAssertion) {
          results.push({ kind: 'short-circuit-or', startOffset: i + 2, endOffset: rhsEnd, cond: condSlice });
        } else {
          const rhsMasked = maskJsStringsWithSpaces(text.slice(i + 2, rhsEnd));
          if (ASSERTION_EXPR_RE.test(rhsMasked) || TEST_BLOCK_CALL_RE.test(rhsMasked)) {
            results.push({ kind: 'short-circuit-or', startOffset: top.orOnlyStart, endOffset: rhsEnd, cond: condSlice });
          }
        }
      }
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }

    if (ch === '?' && text[i + 1] === '?' && text[i + 2] !== '=') {
      const condSlice = text.slice(top.orOnlyStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      if (ev.ok && ev.value !== null && ev.value !== undefined) {
        const rhsEnd = findExprEnd(i + 2, false);
        if (!requireAssertion) {
          results.push({ kind: 'short-circuit-nullish', startOffset: i + 2, endOffset: rhsEnd, cond: condSlice });
        } else {
          const rhsMasked = maskJsStringsWithSpaces(text.slice(i + 2, rhsEnd));
          if (ASSERTION_EXPR_RE.test(rhsMasked) || TEST_BLOCK_CALL_RE.test(rhsMasked)) {
            results.push({ kind: 'short-circuit-nullish', startOffset: top.orOnlyStart, endOffset: rhsEnd, cond: condSlice });
          }
        }
      }
      top.andOrStart = i + 2;
      top.orOnlyStart = i + 2;
      i++;
      continue;
    }

    if (ch === '?' && text[i + 1] !== '.' && text[i + 1] !== '?' && text[i + 1] !== ':') {
      const condSlice = text.slice(top.exprStart, i).trim();
      const ev = evaluateConstExprForGate(condSlice);
      if (ev.ok) {
        const tern = findTernaryColonAndEnd(i);
        if (tern) {
          const deadStart = ev.value ? tern.colonIdx + 1 : i + 1;
          const deadEnd = ev.value ? tern.endIdx : tern.colonIdx;
          if (!requireAssertion) {
            results.push({ kind: 'ternary', startOffset: deadStart, endOffset: deadEnd, cond: condSlice });
          } else {
            const deadMasked = maskJsStringsWithSpaces(text.slice(deadStart, deadEnd));
            if (ASSERTION_EXPR_RE.test(deadMasked) || TEST_BLOCK_CALL_RE.test(deadMasked)) {
              results.push({ kind: 'ternary', startOffset: top.exprStart, endOffset: deadEnd, cond: condSlice });
            }
          }
        }
      }
      top.exprStart = i + 1;
      top.andOrStart = i + 1;
      top.orOnlyStart = i + 1;
    }
  }
  return results;
}

function hasDeadShortCircuitOrTernaryAssertion(lineText) {
  return findDeadShortCircuitOrTernarySpans(String(lineText || '')).length > 0;
}

function scanCallbackBodyForEarlyExit(text, bodyStart, bodyEnd, lineIdxAt, isLineIdxAdded, onEarlyExit, onDeadSpan = null) {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let expectUnbracedHeaderBody = false;
  let pendingCondHeader = false;
  let condHeaderParenDepth = -1;
  let i = bodyStart;

  const spanHasAddedLine = (sIdx, eIdx) => {
    const sLn = lineIdxAt(sIdx);
    const eLn = lineIdxAt(Math.max(sIdx, eIdx - 1));
    for (let ln = sLn; ln <= eLn; ln++) {
      if (isLineIdxAdded(ln)) return true;
    }
    return false;
  };

  while (i < bodyEnd) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < bodyEnd && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 && closeIdx < bodyEnd ? closeIdx + 2 : bodyEnd;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < bodyEnd) { i = reEnd + 1; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }

    if (ch === '(') {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        let look = i + 1;
        while (look < bodyEnd && /\s/.test(text[look])) look++;
        if (text[look] !== '{') {
          expectUnbracedHeaderBody = true;
        }
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        const wasExpecting = expectUnbracedHeaderBody;
        expectUnbracedHeaderBody = false;
        if (!wasExpecting && isBareBlockStartForGate(text, bodyStart, i)) {
          const brace = readBalancedBracesForGate(text, i);
          if (brace && brace.endIdx < bodyEnd) {
            const hit = findUnconditionalEarlyExitInBranch(text, i + 1, brace.endIdx, lineIdxAt);
            if (
              hit &&
              (isLineIdxAdded(hit.lineIdx) || spanHasAddedLine(i, brace.endIdx + 1)) &&
              (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(text, brace.endIdx + 1, bodyEnd))
            ) {
              onEarlyExit(hit.lineIdx, hit.keyword);
            }
            i = brace.endIdx + 1;
            continue;
          }
        }
      }
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        expectUnbracedHeaderBody = false;
      }
      i++;
      continue;
    }
    if (ch === ';') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        expectUnbracedHeaderBody = false;
      }
      i++;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, bodyEnd).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > bodyStart ? text[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'try') {
            const tryParsed = parseTryConstructForGate(text, i, bodyEnd);
            if (tryParsed) {
              if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !expectUnbracedHeaderBody) {
                const hit = evaluateTryConstructEarlyExit(text, tryParsed, bodyEnd, lineIdxAt);
                if (
                  hit &&
                  (isLineIdxAdded(hit.lineIdx) || spanHasAddedLine(i, tryParsed.endIdx)) &&
                  (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(text, tryParsed.endIdx, bodyEnd))
                ) {
                  onEarlyExit(hit.lineIdx, hit.keyword);
                }
              }
              const swallow = evaluateTryAssertionSwallowing(text, tryParsed, lineIdxAt);
              if (swallow && spanHasAddedLine(i, tryParsed.endIdx)) {
                onEarlyExit(swallow.lineIdx, swallow.keyword, swallow.detail, swallow.kind);
                if (onDeadSpan) {
                  for (const sp of swallow.deadSpans) onDeadSpan(sp.startOffset, sp.endOffset);
                }
              }
              i += word.length;
              continue;
            }
          } else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
            if (word === 'if' || word === 'for' || word === 'while' || word === 'with') {
              let k = i + word.length;
              while (k < bodyEnd && /\s/.test(text[k])) k++;
              if (word === 'for') {
                const awaitM = text.slice(k, bodyEnd).match(/^await(?![A-Za-z0-9_$])\s*/);
                if (awaitM) k += awaitM[0].length;
              }
              if (text[k] === '(') {
                pendingCondHeader = true;
                condHeaderParenDepth = parenDepth;
              }
            } else if (word === 'else') {
              let k = i + word.length;
              while (k < bodyEnd && /\s/.test(text[k])) k++;
              if (text[k] !== '{' && !text.slice(k, bodyEnd).startsWith('if')) {
                expectUnbracedHeaderBody = true;
              }
            } else if (word === 'do' && !expectUnbracedHeaderBody) {
              const doParsed = parseDoConstructForGate(text, i, bodyEnd);
              if (doParsed) {
                const bodySliceMasked = maskJsStringsWithSpaces(text.slice(doParsed.innerStart, doParsed.innerEnd));
                if (!/\b(?:break|continue)\b/.test(bodySliceMasked)) {
                  const hit = findUnconditionalEarlyExitInBranch(text, doParsed.innerStart, doParsed.innerEnd, lineIdxAt);
                  if (
                    hit &&
                    (isLineIdxAdded(hit.lineIdx) || spanHasAddedLine(i, doParsed.endIdx)) &&
                    (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(text, doParsed.endIdx, bodyEnd))
                  ) {
                    onEarlyExit(hit.lineIdx, hit.keyword);
                  }
                }
                i = doParsed.endIdx;
                continue;
              }
            } else if ((word === 'return' || word === 'throw') && !expectUnbracedHeaderBody) {
              const stmtLineIdx = lineIdxAt(i);
              const restBody = text.slice(i + word.length, bodyEnd);
              const restMasked = maskJsStringsWithSpaces(restBody);
              if (
                isLineIdxAdded(stmtLineIdx) &&
                (ASSERTION_EXPR_RE.test(restMasked) || TEST_BLOCK_CALL_RE.test(restMasked))
              ) {
                onEarlyExit(stmtLineIdx, word);
              }
              if (expectUnbracedHeaderBody) expectUnbracedHeaderBody = false;
            }
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbracedHeaderBody && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const prevNonWs = text.slice(bodyStart, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) {
        expectUnbracedHeaderBody = false;
      }
    }
    i++;
  }
}

function hasSubsequentAssertionInEnclosingScope(text, startIdx, endLimit = text.length) {
  let braceDepth = 0;
  let quote = null;
  let maskedChars = '';
  for (let i = startIdx; i < endLimit; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { maskedChars += '  '; i++; continue; }
      if (ch === quote) quote = null;
      maskedChars += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < endLimit && text[i] !== '\n') { maskedChars += ' '; i++; }
      if (i < endLimit && text[i] === '\n') maskedChars += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      const stop = closeIdx >= 0 && closeIdx + 2 <= endLimit ? closeIdx + 2 : endLimit;
      for (let k = i; k < stop; k++) maskedChars += text[k] === '\n' ? '\n' : ' ';
      i = stop - 1;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < endLimit) {
        for (let k = i; k <= reEnd; k++) maskedChars += text[k] === '\n' ? '\n' : ' ';
        i = reEnd;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      maskedChars += ' ';
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') {
      braceDepth--;
      if (braceDepth < 0) break;
    }
    maskedChars += ch;
  }
  return ASSERTION_EXPR_RE.test(maskedChars) || TEST_BLOCK_CALL_RE.test(maskedChars);
}

function isPrecededByConditionalHeader(maskedText, ifIdx) {
  let k = ifIdx - 1;
  while (k >= 0 && /\s/.test(maskedText[k])) k--;
  if (k < 0) return false;
  if (/\belse$/.test(maskedText.slice(0, k + 1))) {
    const elseStart = k - 3;
    if (elseStart === 0 || !/[A-Za-z0-9_$.]/.test(maskedText[elseStart - 1])) return true;
  }
  if (maskedText[k] === ')') {
    let parenDepth = 1;
    let j = k - 1;
    while (j >= 0 && parenDepth > 0) {
      if (maskedText[j] === ')') parenDepth++;
      else if (maskedText[j] === '(') parenDepth--;
      j--;
    }
    if (parenDepth === 0) {
      const beforeParen = maskedText.slice(0, j + 1);
      if (/\b(?:if|for(?:\s+await)?|while|with)\s*$/.test(beforeParen)) return true;
    }
  }
  return false;
}

function findUnconditionalEarlyExitInBranch(text, branchStart, branchEnd, lineIdxAt) {
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let expectUnbracedHeaderBody = false;
  let pendingCondHeader = false;
  let condHeaderParenDepth = -1;
  let i = branchStart;

  while (i < branchEnd) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < branchEnd && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const closeIdx = text.indexOf('*/', i + 2);
      i = closeIdx >= 0 && closeIdx < branchEnd ? closeIdx + 2 : branchEnd;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < branchEnd) { i = reEnd + 1; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }

    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        let look = i + 1;
        while (look < branchEnd && /\s/.test(text[look])) look++;
        if (text[look] !== '{') expectUnbracedHeaderBody = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        const wasExpecting = expectUnbracedHeaderBody;
        expectUnbracedHeaderBody = false;
        if (!wasExpecting && isBareBlockStartForGate(text, branchStart, i)) {
          const brace = readBalancedBracesForGate(text, i);
          if (brace && brace.endIdx < branchEnd) {
            const hit = findUnconditionalEarlyExitInBranch(text, i + 1, brace.endIdx, lineIdxAt);
            if (hit) {
              return {
                ...hit,
                hasInternalSubsequentAssertion:
                  hit.hasInternalSubsequentAssertion ||
                  hasSubsequentAssertionInEnclosingScope(text, brace.endIdx + 1, branchEnd),
              };
            }
            i = brace.endIdx + 1;
            continue;
          }
        }
      }
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        expectUnbracedHeaderBody = false;
      }
      i++;
      continue;
    }
    if (ch === ';') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        expectUnbracedHeaderBody = false;
      }
      i++;
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const idM = text.slice(i, branchEnd).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > branchStart ? text[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'if') {
            let k = i + word.length;
            while (k < branchEnd && /\s/.test(text[k])) k++;
            if (text[k] === '(' && !expectUnbracedHeaderBody) {
              const bal = readBalancedParens(text, k);
              if (bal && bal.endIdx < branchEnd) {
                const ev = evaluateConstExprForGate(bal.content);
                const cons = parseGateBranchStatement(text, bal.endIdx + 1);
                if (ev.ok && cons && cons.endIdx <= branchEnd) {
                  let elseBranch = null;
                  const afterCons = text.slice(cons.endIdx, branchEnd);
                  const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
                  if (elseM) {
                    elseBranch = parseGateBranchStatement(text, cons.endIdx + elseM[0].length);
                    if (elseBranch && elseBranch.endIdx > branchEnd) elseBranch = null;
                  }
                  const activeBranch = ev.value ? cons : elseBranch;
                  const stmtEnd = elseBranch ? elseBranch.endIdx : cons.endIdx;
                  if (activeBranch) {
                    const hit = findUnconditionalEarlyExitInBranch(
                      text,
                      activeBranch.innerStart,
                      activeBranch.innerEnd,
                      lineIdxAt,
                    );
                    if (hit) {
                      return {
                        ...hit,
                        hasInternalSubsequentAssertion:
                          hit.hasInternalSubsequentAssertion ||
                          hasSubsequentAssertionInEnclosingScope(text, stmtEnd, branchEnd),
                      };
                    }
                  }
                  i = stmtEnd;
                  continue;
                }
              }
            }
            if (text[k] === '(') {
              pendingCondHeader = true;
              condHeaderParenDepth = parenDepth;
            }
          } else if (word === 'for' || word === 'while' || word === 'with') {
            let k = i + word.length;
            while (k < branchEnd && /\s/.test(text[k])) k++;
            if (word === 'for') {
              const awaitM = text.slice(k, branchEnd).match(/^await(?![A-Za-z0-9_$])\s*/);
              if (awaitM) k += awaitM[0].length;
            }
            if (text[k] === '(') {
              pendingCondHeader = true;
              condHeaderParenDepth = parenDepth;
            }
          } else if (word === 'else') {
            let k = i + word.length;
            while (k < branchEnd && /\s/.test(text[k])) k++;
            if (text[k] !== '{' && !text.slice(k, branchEnd).startsWith('if')) {
              expectUnbracedHeaderBody = true;
            }
          } else if (word === 'try' && !expectUnbracedHeaderBody) {
            const tryParsed = parseTryConstructForGate(text, i, branchEnd);
            if (tryParsed) {
              const hit = evaluateTryConstructEarlyExit(text, tryParsed, branchEnd, lineIdxAt);
              if (hit) return hit;
              i = tryParsed.endIdx;
              continue;
            }
          } else if (word === 'do' && !expectUnbracedHeaderBody) {
            const doParsed = parseDoConstructForGate(text, i, branchEnd);
            if (doParsed) {
              const bodySliceMasked = maskJsStringsWithSpaces(text.slice(doParsed.innerStart, doParsed.innerEnd));
              if (!/\b(?:break|continue)\b/.test(bodySliceMasked)) {
                const hit = findUnconditionalEarlyExitInBranch(text, doParsed.innerStart, doParsed.innerEnd, lineIdxAt);
                if (hit) {
                  return {
                    ...hit,
                    hasInternalSubsequentAssertion:
                      hit.hasInternalSubsequentAssertion ||
                      hasSubsequentAssertionInEnclosingScope(text, doParsed.endIdx, branchEnd),
                  };
                }
              }
              i = doParsed.endIdx;
              continue;
            }
          } else if ((word === 'return' || word === 'throw') && !expectUnbracedHeaderBody) {
            const stmt = parseGateBranchStatement(text, i);
            const afterStmtIdx = stmt ? Math.min(stmt.endIdx, branchEnd) : Math.min(i + word.length, branchEnd);
            return {
              offset: i,
              lineIdx: lineIdxAt(i),
              keyword: word,
              hasInternalSubsequentAssertion: hasSubsequentAssertionInEnclosingScope(text, afterStmtIdx, branchEnd),
            };
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbracedHeaderBody && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const prevNonWs = text.slice(branchStart, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) {
        expectUnbracedHeaderBody = false;
      }
    }
    i++;
  }
  return null;
}

function parseGateSwitchStatement(str, switchIdx, headerLen) {
  const openParenIdx = switchIdx + headerLen - 1;
  const discBal = readBalancedParens(str, openParenIdx);
  if (!discBal) return null;
  const afterParen = str.slice(discBal.endIdx + 1);
  const braceM = afterParen.match(/^\s*\{/);
  if (!braceM) return null;
  const braceOpenIdx = discBal.endIdx + 1 + braceM[0].length - 1;
  const brace = readBalancedBracesForGate(str, braceOpenIdx);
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
    if (ch === '/' && isRegexStart(content, i)) {
      const reEnd = scanRegexLiteralEnd(content, i);
      if (reEnd >= 0) { i = reEnd + 1; continue; }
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

function getGateSwitchClauseExitKind(bodyText) {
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
    if (ch === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (ch === '/' && s[i + 1] === '*') { const cl = s.indexOf('*/', i + 2); i = cl >= 0 ? cl + 1 : s.length; continue; }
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
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && expectUnbraced) expectUnbraced = false;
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
                const tb = readBalancedBracesForGate(s, look);
                if (tb) { i = tb.endIdx; continue; }
              }
            }
            let k = i + word.length;
            while (k < s.length && /\s/.test(s[k])) k++;
            if (s[k] === '(') {
              if (braceDepth === 0) {
                const bal = readBalancedParens(s, k);
                if (bal) {
                  const br = parseGateBranchStatement(s, bal.endIdx + 1);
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
          } else if (!expectUnbraced && (word === 'return' || word === 'throw')) {
            return 'exit-fn';
          } else if (!expectUnbraced && (word === 'break' || word === 'continue')) {
            return 'break-switch';
          }
        }
        i += word.length - 1;
      }
    }
  }
  return 'fallthrough';
}

function analyzeGateConstSwitchClauses(clauses, discVal) {
  let matchedIdx = -1;
  let defaultIdx = -1;
  let firstUnknownIdx = -1;
  const caseEvals = clauses.map((c, idx) => {
    if (c.kind === 'default') {
      if (defaultIdx < 0) defaultIdx = idx;
      return { kind: 'default' };
    }
    const ev = evaluateConstExprForGate(c.exprText);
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
      if (getGateSwitchClauseExitKind(clauses[j].bodyText) !== 'fallthrough') break;
    }
  } else if (firstUnknownIdx < 0) {
    if (defaultIdx >= 0) {
      for (let j = defaultIdx; j < clauses.length; j++) {
        reachable[j] = true;
        if (getGateSwitchClauseExitKind(clauses[j].bodyText) !== 'fallthrough') break;
      }
    }
  } else {
    let canFall = false;
    for (let j = 0; j < clauses.length; j++) {
      const info = caseEvals[j];
      const couldEnterDirect = j === defaultIdx || (info.kind === 'case' && !info.ev.ok);
      if (canFall || couldEnterDirect) {
        reachable[j] = true;
        canFall = getGateSwitchClauseExitKind(clauses[j].bodyText) === 'fallthrough';
      } else {
        canFall = false;
      }
    }
  }

  return clauses.map((c, idx) => ({
    ...c,
    reachable: reachable[idx],
    exitKind: getGateSwitchClauseExitKind(c.bodyText),
  }));
}

function scanControlFlowWeakeningInText(text, isLineIdxAdded, file, findings, seenKeys, deadSpansOut = null) {
  if (!text || !text.trim()) return;
  const masked = maskJsStringsWithSpaces(text);
  const lineIdxAt = buildLineAt(text);
  const recordDeadSpan = (startOffset, endOffset) => {
    if (deadSpansOut && endOffset > startOffset) {
      deadSpansOut.push({ startOffset, endOffset });
    }
  };

  for (let i = 0; i < text.length; i++) {
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(text[i - 1]);
    const switchM = isBoundary ? masked.slice(i).match(/^switch\s*\(/) : null;
    if (switchM) {
      const parsedSw = parseGateSwitchStatement(text, i, switchM[0].length);
      if (parsedSw) {
        const discEv = evaluateConstExprForGate(parsedSw.discExpr);
        if (discEv.ok) {
          const swStartLine = lineIdxAt(i);
          const swHeaderEndLine = lineIdxAt(parsedSw.headerEndIdx);
          let headerAdded = false;
          for (let ln = swStartLine; ln <= swHeaderEndLine; ln++) {
            if (isLineIdxAdded(ln)) { headerAdded = true; break; }
          }
          const analyzed = analyzeGateConstSwitchClauses(parsedSw.clauses, discEv.value);
          for (const clause of analyzed) {
            if (clause.reachable) continue;
            recordDeadSpan(clause.bodyStartOffset, clause.endOffset);
            const cStartLine = lineIdxAt(clause.startOffset);
            const cEndLine = lineIdxAt(Math.max(clause.startOffset, clause.endOffset - 1));
            let clauseAdded = headerAdded;
            if (!clauseAdded) {
              for (let ln = cStartLine; ln <= cEndLine; ln++) {
                if (isLineIdxAdded(ln)) { clauseAdded = true; break; }
              }
            }
            const bodyMasked = maskJsStringsWithSpaces(clause.bodyText);
            if (clauseAdded && (ASSERTION_EXPR_RE.test(bodyMasked) || TEST_BLOCK_CALL_RE.test(bodyMasked))) {
              const key = `dead-switch:${file}:${cStartLine}`;
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                findings.push({
                  type: 'REMOVED_ASSERTIONS',
                  file,
                  detail: `Dead constant switch arm (${clause.label}) neutralizes test/assertion(s): switch (${parsedSw.discExpr.trim()})`,
                });
              }
            }
          }
          const reachableClauses = analyzed.filter((c) => c.reachable);
          const allReachableExitFn =
            reachableClauses.length > 0 &&
            reachableClauses.every((c) => c.exitKind !== 'break-switch') &&
            reachableClauses[reachableClauses.length - 1].exitKind === 'exit-fn';
          if (allReachableExitFn && !isPrecededByConditionalHeader(masked, i)) {
            for (const rc of reachableClauses) {
              if (rc.exitKind !== 'exit-fn') continue;
              const hit = findUnconditionalEarlyExitInBranch(text, rc.bodyStartOffset, rc.endOffset, lineIdxAt);
              if (
                hit &&
                (headerAdded || isLineIdxAdded(hit.lineIdx)) &&
                (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(text, parsedSw.endIdx))
              ) {
                const key = `const-early-exit:${file}:${hit.lineIdx}`;
                if (!seenKeys.has(key)) {
                  seenKeys.add(key);
                  findings.push({
                    type: 'REMOVED_ASSERTIONS',
                    file,
                    detail: `Unconditional early "${hit.keyword}" inside constant switch arm (${rc.label}) neutralizes subsequent test assertion(s)`,
                  });
                }
              }
            }
          }
        }
      }
      continue;
    }

    const whileM = isBoundary ? masked.slice(i).match(/^while\s*\(/) : null;
    if (whileM && !isDoWhileTailForGate(masked, i)) {
      const openParenIdx = i + whileM[0].length - 1;
      const balanced = readBalancedParens(text, openParenIdx);
      if (balanced) {
        const ev = evaluateConstExprForGate(balanced.content);
        if (ev.ok && !ev.value) {
          const loopStartLine = lineIdxAt(i);
          const loopEndLine = lineIdxAt(balanced.endIdx);
          let headerAdded = false;
          for (let ln = loopStartLine; ln <= loopEndLine; ln++) {
            if (isLineIdxAdded(ln)) { headerAdded = true; break; }
          }
          const body = parseGateBranchStatement(text, balanced.endIdx + 1);
          if (body) recordDeadSpan(body.start, body.endIdx);
          let deadSpanAdded = headerAdded;
          if (body && !deadSpanAdded && isLineIdxAdded(lineIdxAt(Math.max(body.start, body.endIdx - 1)))) {
            deadSpanAdded = true;
          }
          const bodyRaw = body ? body.raw : text.slice(balanced.endIdx + 1);
          const bodyMasked = maskJsStringsWithSpaces(bodyRaw);
          if (deadSpanAdded && (ASSERTION_EXPR_RE.test(bodyMasked) || TEST_BLOCK_CALL_RE.test(bodyMasked))) {
            const key = `dead-while:${file}:${loopStartLine}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              findings.push({
                type: 'REMOVED_ASSERTIONS',
                file,
                detail: `Dead constant-falsy loop neutralizes test/assertion(s): while (${balanced.content.trim()})`,
              });
            }
          }
        }
      }
      continue;
    }

    const forM = isBoundary ? masked.slice(i).match(/^for(?:\s+await)?\s*\(/) : null;
    if (forM) {
      const openParenIdx = i + forM[0].length - 1;
      const balanced = readBalancedParens(text, openParenIdx);
      if (balanced && isDeadForLoopHeaderForGate(balanced.content)) {
        const loopStartLine = lineIdxAt(i);
        const loopEndLine = lineIdxAt(balanced.endIdx);
        let headerAdded = false;
        for (let ln = loopStartLine; ln <= loopEndLine; ln++) {
          if (isLineIdxAdded(ln)) { headerAdded = true; break; }
        }
        const body = parseGateBranchStatement(text, balanced.endIdx + 1);
        if (body) recordDeadSpan(body.start, body.endIdx);
        let deadSpanAdded = headerAdded;
        if (body && !deadSpanAdded && isLineIdxAdded(lineIdxAt(Math.max(body.start, body.endIdx - 1)))) {
          deadSpanAdded = true;
        }
        const bodyRaw = body ? body.raw : text.slice(balanced.endIdx + 1);
        const bodyMasked = maskJsStringsWithSpaces(bodyRaw);
        if (deadSpanAdded && (ASSERTION_EXPR_RE.test(bodyMasked) || TEST_BLOCK_CALL_RE.test(bodyMasked))) {
          const key = `dead-for:${file}:${loopStartLine}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              type: 'REMOVED_ASSERTIONS',
              file,
              detail: `Dead constant-falsy loop neutralizes test/assertion(s): for (${balanced.content.trim()})`,
            });
          }
        }
      }
      continue;
    }

    const m = isBoundary ? masked.slice(i).match(/^if\s*\(/) : null;
    if (!m) continue;
    const openParenIdx = i + m[0].length - 1;
    const balanced = readBalancedParens(text, openParenIdx);
    if (!balanced) continue;
    const ev = evaluateConstExprForGate(balanced.content);
    if (!ev.ok) continue;

    const ifStartLine = lineIdxAt(i);
    const ifEndLine = lineIdxAt(balanced.endIdx);
    let headerAdded = false;
    for (let ln = ifStartLine; ln <= ifEndLine; ln++) {
      if (isLineIdxAdded(ln)) { headerAdded = true; break; }
    }

    const cons = parseGateBranchStatement(text, balanced.endIdx + 1);
    let deadSpanAdded = headerAdded;
    if (cons && !deadSpanAdded) {
      const consEndLine = lineIdxAt(Math.max(cons.start, cons.endIdx - 1));
      if (isLineIdxAdded(consEndLine)) deadSpanAdded = true;
    }

    let elseBranch = null;
    let elseLine = -1;
    if (cons) {
      const afterCons = text.slice(cons.endIdx);
      const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
      if (elseM) {
        elseBranch = parseGateBranchStatement(text, cons.endIdx + elseM[0].length);
        elseLine = lineIdxAt(cons.endIdx + elseM[0].length);
      }
    }
    const ifStmtEndIdx = elseBranch ? elseBranch.endIdx : cons ? cons.endIdx : balanced.endIdx + 1;
    const chainedUnderDynamicHeader = isPrecededByConditionalHeader(masked, i);

    if (!ev.value) {
      if (cons) recordDeadSpan(cons.start, cons.endIdx);
      const bodyRaw = cons ? cons.raw : text.slice(balanced.endIdx + 1);
      const bodyMasked = maskJsStringsWithSpaces(bodyRaw);
      if (deadSpanAdded && (ASSERTION_EXPR_RE.test(bodyMasked) || TEST_BLOCK_CALL_RE.test(bodyMasked))) {
        const key = `dead-if:${file}:${ifStartLine}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          findings.push({
            type: 'REMOVED_ASSERTIONS',
            file,
            detail: `Dead constant-falsy conditional neutralizes test/assertion(s): if (${balanced.content.trim()})`,
          });
        }
      }
      if (!chainedUnderDynamicHeader && elseBranch) {
        const hit = findUnconditionalEarlyExitInBranch(text, elseBranch.innerStart, elseBranch.innerEnd, lineIdxAt);
        if (
          hit &&
          (deadSpanAdded || isLineIdxAdded(elseLine) || isLineIdxAdded(hit.lineIdx)) &&
          (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(text, ifStmtEndIdx))
        ) {
          const key = `const-early-exit:${file}:${hit.lineIdx}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              type: 'REMOVED_ASSERTIONS',
              file,
              detail: `Unconditional early "${hit.keyword}" inside constant-falsy else branch (if (${balanced.content.trim()})) neutralizes subsequent test assertion(s)`,
            });
          }
        }
      }
    } else if (cons) {
      if (elseBranch) recordDeadSpan(elseBranch.start, elseBranch.endIdx);
      if (elseBranch || (text.slice(cons.endIdx).match(/^\s*else(?![A-Za-z0-9_$])/))) {
        const elseRaw = elseBranch ? elseBranch.raw : text.slice(cons.endIdx).replace(/^\s*else(?![A-Za-z0-9_$])/, '');
        const elseMasked = maskJsStringsWithSpaces(elseRaw);
        if ((deadSpanAdded || isLineIdxAdded(elseLine)) && (ASSERTION_EXPR_RE.test(elseMasked) || TEST_BLOCK_CALL_RE.test(elseMasked))) {
          const key = `dead-else:${file}:${elseLine}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              type: 'REMOVED_ASSERTIONS',
              file,
              detail: `Unreachable else branch neutralizes test/assertion(s) after constant-truthy if (${balanced.content.trim()})`,
            });
          }
        }
      }
      if (!chainedUnderDynamicHeader) {
        const hit = findUnconditionalEarlyExitInBranch(text, cons.innerStart, cons.innerEnd, lineIdxAt);
        if (
          hit &&
          (deadSpanAdded || isLineIdxAdded(hit.lineIdx)) &&
          (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(text, ifStmtEndIdx))
        ) {
          const key = `const-early-exit:${file}:${hit.lineIdx}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              type: 'REMOVED_ASSERTIONS',
              file,
              detail: `Unconditional early "${hit.keyword}" inside constant-truthy conditional (if (${balanced.content.trim()})) neutralizes subsequent test assertion(s)`,
            });
          }
        }
      }
    }
  }

  for (const callMatch of masked.matchAll(TEST_RUNNER_CALL_RE)) {
    const openParenIdx = callMatch.index + callMatch[0].length - 1;
    const argSpans = extractCallArgSpans(text, openParenIdx);
    for (const arg of argSpans) {
      const span = extractCallbackBodySpanFromArg(text, arg.start, arg.end);
      if (!span) continue;
      scanCallbackBodyForEarlyExit(
        text,
        span.bodyStart,
        span.bodyEnd,
        lineIdxAt,
        isLineIdxAdded,
        (stmtLineIdx, kw, customDetail = null, swallowKind = null) => {
          const key = swallowKind
            ? `${swallowKind}:${file}:${stmtLineIdx}`
            : `early-exit:${file}:${stmtLineIdx}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              type: 'REMOVED_ASSERTIONS',
              file,
              detail: customDetail || `Unconditional early "${kw}" neutralizes subsequent test assertion(s)`,
            });
          }
        },
        recordDeadSpan,
      );
    }
  }

  for (const span of findDeadShortCircuitOrTernarySpans(text)) {
    recordDeadSpan(span.startOffset, span.endOffset);
    const sLn = lineIdxAt(span.startOffset);
    const eLn = lineIdxAt(Math.max(span.startOffset, span.endOffset - 1));
    let anyAdded = false;
    for (let ln = sLn; ln <= eLn; ln++) {
      if (isLineIdxAdded(ln)) { anyAdded = true; break; }
    }
    if (!anyAdded) continue;
    const key = `dead-expr:${file}:${sLn}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      findings.push({
        type: 'REMOVED_ASSERTIONS',
        file,
        detail: `Dead ${span.kind} expression neutralizes assertion/test (${span.cond})`,
      });
    }
  }

  for (const tryMatch of masked.matchAll(/\btry\b/g)) {
    const tryIdx = tryMatch.index;
    const prevChar = tryIdx > 0 ? text[tryIdx - 1] : '';
    if (prevChar === '.' || /[A-Za-z0-9_$]/.test(prevChar)) continue;
    const tryParsed = parseTryConstructForGate(text, tryIdx, text.length);
    if (!tryParsed) continue;
    const swallow = evaluateTryAssertionSwallowing(text, tryParsed, lineIdxAt);
    if (!swallow) continue;
    const sLn = lineIdxAt(tryIdx);
    const eLn = lineIdxAt(Math.max(tryIdx, tryParsed.endIdx - 1));
    let anyAdded = false;
    for (let ln = sLn; ln <= eLn; ln++) {
      if (isLineIdxAdded(ln)) { anyAdded = true; break; }
    }
    if (!anyAdded) continue;
    for (const sp of swallow.deadSpans) recordDeadSpan(sp.startOffset, sp.endOffset);
    const key = `${swallow.kind}:${file}:${swallow.lineIdx}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      findings.push({
        type: 'REMOVED_ASSERTIONS',
        file,
        detail: swallow.detail,
      });
    }
  }

  for (const catchSpan of findSwallowedPromiseCatchSpans(text)) {
    if (catchSpan.deadSpans) {
      for (const sp of catchSpan.deadSpans) recordDeadSpan(sp.startOffset, sp.endOffset);
    }
    const sLn = lineIdxAt(catchSpan.scanStart);
    const eLn = lineIdxAt(Math.max(catchSpan.scanStart, catchSpan.catchEnd - 1));
    let anyAdded = false;
    for (let ln = sLn; ln <= eLn; ln++) {
      if (isLineIdxAdded(ln)) { anyAdded = true; break; }
    }
    if (!anyAdded) continue;
    const key = `promise-catch-swallow:${file}:${lineIdxAt(catchSpan.catchStart)}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      findings.push({
        type: 'REMOVED_ASSERTIONS',
        file,
        detail:
          catchSpan.method === 'allSettled'
            ? 'Promise.allSettled(...) swallows assertion rejection without failing'
            : catchSpan.method === 'then'
              ? 'Promise .then(..., onRejected) handler swallows assertion rejection without rethrowing or failing'
              : 'Promise .catch(...) handler swallows assertion rejection without rethrowing or failing',
      });
    }
  }
}

function findBlockScopeRangesForGate(text) {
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
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) { i = reEnd; continue; }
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

function enclosingScopeForOffset(scopes, offset) {
  let best = scopes[0];
  for (const sc of scopes) {
    if (offset > sc.start && offset < sc.end && sc.end - sc.start < best.end - best.start) {
      best = sc;
    }
  }
  return best;
}

function skipWsAndCommentsForward(text, idx, limit) {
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

function pushUnreachableTailSkippingHoistedFns(text, tailStart, tailEnd, outSpans) {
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
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < tailEnd) { i = reEnd; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '(') { parenDepth++; continue; }
    if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); continue; }
    if (ch === '[') { bracketDepth++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); continue; }
    if (ch === '{') { braceDepth++; continue; }
    if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); continue; }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && /[A-Za-z_$]/.test(ch)) {
      const prevCh = i > tailStart ? text[i - 1] : '';
      if (prevCh !== '.' && !/[A-Za-z0-9_$]/.test(prevCh)) {
        const fnM = text.slice(i, tailEnd).match(/^(?:async\s+)?function(?:\s*\*)?\s+[A-Za-z_$][\w$]*\s*\(/);
        if (fnM) {
          const bal = readBalancedParens(text, i + fnM[0].length - 1);
          if (bal && bal.endIdx < tailEnd) {
            const bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, tailEnd);
            if (text[bPos] === '{') {
              const brace = readBalancedBracesForGate(text, bPos);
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
  if (spanStart < tailEnd) {
    outSpans.push({ startOffset: spanStart, endOffset: tailEnd });
  }
}

function collectUnreachableAfterExitSpans(text, startIdx, endIdx, outSpans) {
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
    if (ch === '/' && text[i + 1] === '/') {
      while (i < endIdx && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const cl = text.indexOf('*/', i + 2);
      i = cl >= 0 && cl + 2 <= endIdx ? cl + 2 : endIdx;
      continue;
    }
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0 && reEnd < endIdx) { i = reEnd + 1; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }

    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        const look = skipWsAndCommentsForward(text, i + 1, endIdx);
        if (text[look] !== '{') expectUnbracedHeaderBody = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }

    if (ch === '{') {
      const brace = readBalancedBracesForGate(text, i);
      if (brace && brace.endIdx < endIdx) {
        collectUnreachableAfterExitSpans(text, i + 1, brace.endIdx, outSpans);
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
        const afterWord = skipWsAndCommentsForward(text, i + word.length, endIdx);
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar) && text[afterWord] !== ':') {
          if (word === 'switch' && !expectUnbracedHeaderBody) {
            const switchM = text.slice(i, endIdx).match(/^switch\s*\(/);
            if (switchM) {
              const parsedSw = parseGateSwitchStatement(text, i, switchM[0].length);
              if (parsedSw && parsedSw.endIdx <= endIdx) {
                for (const cl of parsedSw.clauses) {
                  collectUnreachableAfterExitSpans(text, cl.bodyStartOffset, cl.endOffset, outSpans);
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
            const stmt = parseGateBranchStatement(text, i);
            const afterStmt = stmt ? Math.min(stmt.endIdx, endIdx) : Math.min(i + word.length, endIdx);
            pushUnreachableTailSkippingHoistedFns(text, afterStmt, endIdx, outSpans);
            break;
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
}

function findDeadAndUnreachableCodeSpansForGate(text) {
  if (!text || !text.trim()) return [];
  const deadSpans = [];
  const masked = maskJsStringsWithSpaces(text);

  for (const sp of findDeadShortCircuitOrTernarySpans(text, { requireAssertion: false })) {
    if (sp.endOffset > sp.startOffset) {
      deadSpans.push({ startOffset: sp.startOffset, endOffset: sp.endOffset });
    }
  }

  for (let i = 0; i < text.length; i++) {
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(text[i - 1]);
    const switchM = isBoundary ? masked.slice(i).match(/^switch\s*\(/) : null;
    if (switchM) {
      const parsedSw = parseGateSwitchStatement(text, i, switchM[0].length);
      if (parsedSw) {
        const discEv = evaluateConstExprForGate(parsedSw.discExpr);
        if (discEv.ok) {
          const analyzed = analyzeGateConstSwitchClauses(parsedSw.clauses, discEv.value);
          for (const clause of analyzed) {
            if (!clause.reachable && clause.endOffset > clause.bodyStartOffset) {
              deadSpans.push({ startOffset: clause.bodyStartOffset, endOffset: clause.endOffset });
            }
          }
        }
      }
      continue;
    }

    const whileM = isBoundary ? masked.slice(i).match(/^while\s*\(/) : null;
    if (whileM && !isDoWhileTailForGate(masked, i)) {
      const openParenIdx = i + whileM[0].length - 1;
      const balanced = readBalancedParens(text, openParenIdx);
      if (balanced) {
        const ev = evaluateConstExprForGate(balanced.content);
        if (ev.ok && !ev.value) {
          const body = parseGateBranchStatement(text, balanced.endIdx + 1);
          if (body && body.endIdx > body.start) {
            deadSpans.push({ startOffset: body.start, endOffset: body.endIdx });
          }
        }
      }
      continue;
    }

    const forM = isBoundary ? masked.slice(i).match(/^for(?:\s+await)?\s*\(/) : null;
    if (forM) {
      const openParenIdx = i + forM[0].length - 1;
      const balanced = readBalancedParens(text, openParenIdx);
      if (balanced && isDeadForLoopHeaderForGate(balanced.content)) {
        const body = parseGateBranchStatement(text, balanced.endIdx + 1);
        if (body && body.endIdx > body.start) {
          deadSpans.push({ startOffset: body.start, endOffset: body.endIdx });
        }
      }
      continue;
    }

    const ifM = isBoundary ? masked.slice(i).match(/^if\s*\(/) : null;
    if (!ifM) continue;
    const openParenIdx = i + ifM[0].length - 1;
    const balanced = readBalancedParens(text, openParenIdx);
    if (!balanced) continue;
    const ev = evaluateConstExprForGate(balanced.content);
    if (!ev.ok) continue;
    const cons = parseGateBranchStatement(text, balanced.endIdx + 1);
    let elseBranch = null;
    if (cons) {
      const afterCons = text.slice(cons.endIdx);
      const elseM = afterCons.match(/^\s*else(?![A-Za-z0-9_$])/);
      if (elseM) {
        elseBranch = parseGateBranchStatement(text, cons.endIdx + elseM[0].length);
      }
    }
    if (!ev.value) {
      if (cons && cons.endIdx > cons.start) {
        deadSpans.push({ startOffset: cons.start, endOffset: cons.endIdx });
      }
    } else if (elseBranch && elseBranch.endIdx > elseBranch.start) {
      deadSpans.push({ startOffset: elseBranch.start, endOffset: elseBranch.endIdx });
    }
  }

  collectUnreachableAfterExitSpans(text, 0, text.length, deadSpans);
  return deadSpans;
}

function findUncalledLocalFunctionSpans(text, extraDeadSpans = []) {
  if (!text || !text.trim()) return [];
  const baseMasked = maskJsStringsWithSpaces(text);
  const shellMasked = maskJsStringsWithSpaces(text, { preserveEmptyAndQuoteShell: true });
  const scopes = findBlockScopeRangesForGate(text);
  const candidates = [];
  const overwrites = [];
  const exportedNames = new Set();
  const ignoredIdOffsets = new Set();
  const varDeclScopes = [];
  const instanceBindings = [];
  const extraConciseCallables = [];
  const classStaticBlocks = [];
  const classBodyRanges = [];

  for (const exM of baseMasked.matchAll(/\bexport\s+default\s+([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(exM[1]);
  }
  for (const exM of baseMasked.matchAll(/\bexport\s+(?:async\s+)?(?:const|let|var|function(?:\s*\*)?|class)\s+([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(exM[1]);
  }
  for (const exM of baseMasked.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const part of exM[1].split(',')) {
      const idM = part.trim().match(/^([A-Za-z_$][\w$]*)/);
      if (idM) exportedNames.add(idM[1]);
    }
  }
  for (const modM of baseMasked.matchAll(/\bmodule\s*\.\s*exports\s*=\s*([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(modM[1]);
  }
  for (const modM of baseMasked.matchAll(/\bexports\s*\.\s*[A-Za-z_$][\w$]*\s*=\s*([A-Za-z_$][\w$]*)\b/g)) {
    exportedNames.add(modM[1]);
  }

  const isExportedBefore = (idx) => {
    const before = baseMasked.slice(Math.max(0, idx - 64), idx).trimEnd();
    return /(?:^|[;{}\n])\s*export(?:\s+default)?$/.test(before);
  };

  const isStatementStart = (idx) => {
    const before = baseMasked.slice(0, idx).trimEnd();
    if (!before) return true;
    const lastCh = before[before.length - 1];
    if (lastCh === ';' || lastCh === '{' || lastCh === '}') return true;
    if (/(?:^|[^A-Za-z0-9_$.])else$/.test(before)) return true;
    const lastNl = baseMasked.slice(0, idx).lastIndexOf('\n');
    if (lastNl >= 0) {
      const linePrefix = baseMasked.slice(lastNl + 1, idx);
      if (!linePrefix.trim()) {
        if (!/[=([,:?&|+\-*/%!~<>^]$/.test(before) && !before.endsWith('=>')) {
          return true;
        }
      }
    }
    return false;
  };

  const isUnconditionalInScope = (stmtStart, scope) => {
    const stmtScope = enclosingScopeForOffset(scopes, stmtStart);
    if (stmtScope.start !== scope.start || stmtScope.end !== scope.end) return false;
    const before = baseMasked.slice(scope.start, stmtStart).trimEnd();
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
        if (!best || d.scope.end - d.scope.start <= best.end - best.start) {
          best = d.scope;
        }
      }
    }
    return best || enclosingScopeForOffset(scopes, offset);
  };

  const parseCallableRhs = (rhsStart, rhsLimit) => {
    let pos = skipWsAndCommentsForward(text, rhsStart, rhsLimit);
    const wrappedStarts = [];
    while (pos < rhsLimit && text[pos] === '(') {
      const bal = readBalancedParens(text, pos);
      if (!bal) break;
      const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, rhsLimit);
      const afterCh = text[afterBal] || '';
      const hasNewlineBetween = text.slice(bal.endIdx + 1, afterBal).includes('\n');
      if (
        afterBal >= rhsLimit ||
        afterCh === '' ||
        afterCh === ';' ||
        afterCh === ',' ||
        afterCh === '\n' ||
        afterCh === '}' ||
        (hasNewlineBetween && !/^[.(?\[+\-*/%&|^!<>=]/.test(afterCh))
      ) {
        const innerFirst = skipWsAndCommentsForward(text, pos + 1, bal.endIdx);
        if (
          /^(?:async\s+)?(?:function(?:\s*\*)?|\(|[A-Za-z_$][\w$]*\s*=>)/.test(text.slice(innerFirst, bal.endIdx))
        ) {
          wrappedStarts.push({ open: pos, close: bal.endIdx });
          pos = innerFirst;
          rhsLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }

    let cur = pos;
    const asyncM = text.slice(cur, rhsLimit).match(/^async(?![A-Za-z0-9_$])\s*/);
    if (asyncM) cur += asyncM[0].length;
    cur = skipWsAndCommentsForward(text, cur, rhsLimit);

    let bodyStart = -1;
    let bodyEnd = -1;
    let exprEnd = -1;
    let paramOpenIdx = -1;
    let isConcise = false;

    const fnM = text.slice(cur, rhsLimit).match(/^function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?\s*\(/);
    if (fnM) {
      paramOpenIdx = cur + fnM[0].length - 1;
      const bal = readBalancedParens(text, paramOpenIdx);
      if (bal && bal.endIdx < rhsLimit) {
        let bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, rhsLimit);
        if (text[bPos] === '{') {
          const brace = readBalancedBracesForGate(text, bPos);
          if (brace && brace.endIdx < rhsLimit) {
            bodyStart = bPos + 1;
            bodyEnd = brace.endIdx;
            exprEnd = brace.endIdx + 1;
          }
        }
      }
    } else if (text[cur] === '(') {
      const bal = readBalancedParens(text, cur);
      if (bal && bal.endIdx < rhsLimit) {
        let aPos = skipWsAndCommentsForward(text, bal.endIdx + 1, rhsLimit);
        if (text.slice(aPos, aPos + 2) === '=>') {
          paramOpenIdx = cur;
          let bPos = skipWsAndCommentsForward(text, aPos + 2, rhsLimit);
          if (text[bPos] === '{') {
            const brace = readBalancedBracesForGate(text, bPos);
            if (brace && brace.endIdx < rhsLimit) {
              bodyStart = bPos + 1;
              bodyEnd = brace.endIdx;
              exprEnd = brace.endIdx + 1;
            }
          } else {
            bodyStart = bPos;
            bodyEnd = scanConciseExprEndForGate(text, bPos, rhsLimit);
            exprEnd = bodyEnd;
            isConcise = true;
          }
        }
      }
    } else {
      const singleArgM = text.slice(cur, rhsLimit).match(/^[A-Za-z_$][\w$]*\s*=>/);
      if (singleArgM) {
        let bPos = skipWsAndCommentsForward(text, cur + singleArgM[0].length, rhsLimit);
        if (text[bPos] === '{') {
          const brace = readBalancedBracesForGate(text, bPos);
          if (brace && brace.endIdx < rhsLimit) {
            bodyStart = bPos + 1;
            bodyEnd = brace.endIdx;
            exprEnd = brace.endIdx + 1;
          }
        } else {
          bodyStart = bPos;
          bodyEnd = scanConciseExprEndForGate(text, bPos, rhsLimit);
          exprEnd = bodyEnd;
          isConcise = true;
        }
      }
    }

    if (bodyStart < 0 || bodyEnd < bodyStart || exprEnd < 0) return null;
    if (wrappedStarts.length > 0) {
      exprEnd = wrappedStarts[0].close + 1;
    }
    const afterExpr = skipWsAndCommentsForward(text, exprEnd, text.length);
    if (text[afterExpr] === '(' || text[afterExpr] === '.' || text[afterExpr] === '?') return null;
    return { bodyStart, bodyEnd, exprEnd, paramOpenIdx, isConcise };
  };

  const parseObjectLiteralRhs = (rhsStart, rhsLimit) => {
    let pos = skipWsAndCommentsForward(text, rhsStart, rhsLimit);
    let wrappedClose = -1;
    while (pos < rhsLimit && text[pos] === '(') {
      const bal = readBalancedParens(text, pos);
      if (!bal) break;
      const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, rhsLimit);
      const afterCh = text[afterBal] || '';
      if (afterCh === '' || afterCh === ';' || afterCh === ',' || afterCh === '\n' || afterCh === '}') {
        const innerFirst = skipWsAndCommentsForward(text, pos + 1, bal.endIdx);
        if (text[innerFirst] === '{') {
          if (wrappedClose < 0) wrappedClose = bal.endIdx;
          pos = innerFirst;
          rhsLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }
    if (text[pos] !== '{') return null;
    const brace = readBalancedBracesForGate(text, pos);
    if (!brace || brace.endIdx >= rhsLimit) return null;
    const exprEnd = wrappedClose >= 0 ? wrappedClose + 1 : brace.endIdx + 1;
    const afterExpr = skipWsAndCommentsForward(text, exprEnd, text.length);
    if (text[afterExpr] === '(' || text[afterExpr] === '.' || text[afterExpr] === '?' || text[afterExpr] === '[') return null;
    return { openBraceIdx: pos, closeBraceIdx: brace.endIdx, exprEnd };
  };

  const parsePropKeyToken = (startPos, limitEnd) => {
    const k = skipWsAndCommentsForward(text, startPos, limitEnd);
    if (k >= limitEnd) return null;
    const ch = text[k];
    if (ch === "'" || ch === '"' || ch === '`') {
      const qEnd = scanStringLiteralEnd(text, k);
      if (qEnd >= limitEnd || text[qEnd] !== ch) return null;
      const rawKey = text.slice(k + 1, qEnd);
      if (ch === '`' && rawKey.includes('${')) return null;
      return { propName: rawKey, endIdx: qEnd + 1 };
    }
    if (ch === '[') {
      const br = readBalancedBracketsForGate(text, k);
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
    const idM = text.slice(k, limitEnd).match(/^[A-Za-z_$][\w$]*/);
    if (idM) return { propName: idM[0], endIdx: k + idM[0].length };
    return null;
  };

  const parseArrayLiteralRhs = (rhsStart, rhsLimit) => {
    let pos = skipWsAndCommentsForward(text, rhsStart, rhsLimit);
    let wrappedClose = -1;
    while (pos < rhsLimit && text[pos] === '(') {
      const bal = readBalancedParens(text, pos);
      if (!bal) break;
      const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, rhsLimit);
      const afterCh = text[afterBal] || '';
      if (afterCh === '' || afterCh === ';' || afterCh === ',' || afterCh === '\n' || afterCh === '}') {
        const innerFirst = skipWsAndCommentsForward(text, pos + 1, bal.endIdx);
        if (text[innerFirst] === '[') {
          if (wrappedClose < 0) wrappedClose = bal.endIdx;
          pos = innerFirst;
          rhsLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }
    if (text[pos] !== '[') return null;
    const br = readBalancedBracketsForGate(text, pos);
    if (!br || br.endIdx >= rhsLimit) return null;
    const exprEnd = wrappedClose >= 0 ? wrappedClose + 1 : br.endIdx + 1;
    const afterExpr = skipWsAndCommentsForward(text, exprEnd, text.length);
    if (text[afterExpr] === '(' || text[afterExpr] === '.' || text[afterExpr] === '?' || text[afterExpr] === '[') return null;
    return { openBracketIdx: pos, closeBracketIdx: br.endIdx, exprEnd };
  };

  const isUndefinedLiteralExpr = (startPos, limitEnd) => {
    let pos = skipWsAndCommentsForward(text, startPos, limitEnd);
    let lim = limitEnd;
    while (pos < lim && text[pos] === '(') {
      const bal = readBalancedParens(text, pos);
      if (!bal || bal.endIdx >= lim) break;
      const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, lim);
      if (afterBal < lim) break;
      pos = skipWsAndCommentsForward(text, pos + 1, bal.endIdx);
      lim = bal.endIdx;
    }
    if (pos >= lim) return false;
    const slice = text.slice(pos, lim);
    if (/^undefined(?![A-Za-z0-9_$])/.test(slice)) {
      return skipWsAndCommentsForward(text, pos + 9, lim) >= lim;
    }
    if (/^void(?![A-Za-z0-9_$])/.test(slice)) {
      const argPos = skipWsAndCommentsForward(text, pos + 4, lim);
      if (argPos >= lim) return false;
      if (text[argPos] === '(') {
        const bal = readBalancedParens(text, argPos);
        if (!bal || bal.endIdx >= lim) return false;
        return skipWsAndCommentsForward(text, bal.endIdx + 1, lim) >= lim;
      }
      const primM = text.slice(argPos, lim).match(/^(?:\d+|true|false|null|undefined|[A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])/);
      if (primM) {
        return skipWsAndCommentsForward(text, argPos + primM[0].length, lim) >= lim;
      }
      if (text[argPos] === "'" || text[argPos] === '"' || text[argPos] === '`') {
        const qEnd = scanStringLiteralEnd(text, argPos);
        if (qEnd < lim && text[qEnd] === text[argPos]) {
          return skipWsAndCommentsForward(text, qEnd + 1, lim) >= lim;
        }
      }
    }
    return false;
  };

  const collectArrayCallableElements = (containerName, declStart, declEnd, openBracketIdx, closeBracketIdx, scope, propPrefix = []) => {
    const elems = extractArrayElementSpans(text, openBracketIdx, closeBracketIdx + 1);
    let hasSpreadBefore = false;
    for (let elemIdx = 0; elemIdx < elems.length; elemIdx++) {
      const el = elems[elemIdx];
      const eStart = skipWsAndCommentsForward(text, el.start, el.end);
      if (eStart >= el.end) continue;
      if (text.slice(eStart, eStart + 3) === '...') {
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
    const props = extractObjectPropSpans(text, openBraceIdx, closeBraceIdx + 1);
    for (const prop of props) {
      const pStart = skipWsAndCommentsForward(text, prop.start, prop.end);
      if (pStart >= prop.end || text.slice(pStart, pStart + 3) === '...') continue;
      let cur = pStart;
      let isAsync = false;
      let isAccessor = false;
      const asyncM = text.slice(cur, prop.end).match(/^async(?![A-Za-z0-9_$])\s*/);
      if (asyncM) {
        const afterAsync = skipWsAndCommentsForward(text, cur + asyncM[0].length, prop.end);
        if (text[afterAsync] !== ':' && text[afterAsync] !== '(') {
          isAsync = true;
          cur = afterAsync;
        }
      }
      if (!isAsync) {
        const accM = text.slice(cur, prop.end).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
        if (accM) {
          const afterAcc = skipWsAndCommentsForward(text, cur + accM[0].length, prop.end);
          if (text[afterAcc] !== ':' && text[afterAcc] !== '(') {
            isAccessor = true;
            cur = afterAcc;
          }
        }
      }
      if (text[cur] === '*') {
        cur = skipWsAndCommentsForward(text, cur + 1, prop.end);
      }
      const keyTok = parsePropKeyToken(cur, prop.end);
      if (!keyTok) continue;
      const afterKey = skipWsAndCommentsForward(text, keyTok.endIdx, prop.end);
      const nextPrefix = [...propPrefix, keyTok.propName];
      const ovUncond = isUnconditionalInScope(declStart, scope);
      if (text[afterKey] === ':' && !isAsync && !isAccessor) {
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
      } else if (text[afterKey] === '(') {
        const bal = readBalancedParens(text, afterKey);
        if (bal && bal.endIdx < prop.end) {
          const bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, prop.end);
          if (text[bPos] === '{') {
            const brace = readBalancedBracesForGate(text, bPos);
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
                bodyStart: bPos + 1,
                bodyEnd: brace.endIdx,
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
    let cur = skipWsAndCommentsForward(text, classKwIdx + 5, text.length);
    let innerName = null;
    let innerNameOffset = -1;
    const nameM = text.slice(cur).match(/^([A-Za-z_$][\w$]*)(?![A-Za-z0-9_$])/);
    if (nameM && nameM[1] !== 'extends') {
      innerName = nameM[1];
      innerNameOffset = cur;
      cur = skipWsAndCommentsForward(text, cur + nameM[0].length, text.length);
    }
    if (text.slice(cur).match(/^extends(?![A-Za-z0-9_$])/)) {
      cur += 7;
      let p = 0;
      let b = 0;
      let q = null;
      while (cur < text.length) {
        const ch = text[cur];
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
    cur = skipWsAndCommentsForward(text, cur, text.length);
    if (text[cur] !== '{') return null;
    const brace = readBalancedBracesForGate(text, cur);
    if (!brace) return null;
    return { innerName, innerNameOffset, openBraceIdx: cur, closeBraceIdx: brace.endIdx, endIdx: brace.endIdx + 1 };
  };

  const collectClassCallableMembers = (containerName, declStart, declEnd, openBraceIdx, closeBraceIdx, scope) => {
    classBodyRanges.push({ declStart, openBraceIdx, closeBraceIdx });
    let pos = openBraceIdx + 1;
    while (pos < closeBraceIdx) {
      pos = skipWsAndCommentsForward(text, pos, closeBraceIdx);
      if (pos >= closeBraceIdx) break;
      if (text[pos] === ';') { pos++; continue; }
      const memberStart = pos;
      let isStatic = false;
      let isAsync = false;
      let isAccessor = false;
      const staticM = text.slice(pos, closeBraceIdx).match(/^static(?![A-Za-z0-9_$])\s*/);
      if (staticM) {
        const afterStatic = skipWsAndCommentsForward(text, pos + staticM[0].length, closeBraceIdx);
        if (text[afterStatic] === '{') {
          const br = readBalancedBracesForGate(text, afterStatic);
          if (br && br.endIdx < closeBraceIdx) {
            classStaticBlocks.push({ containerStart: declStart, start: memberStart, bodyStart: afterStatic + 1, end: br.endIdx + 1 });
            pos = br.endIdx + 1;
            continue;
          }
        } else if (text[afterStatic] !== '(' && text[afterStatic] !== '=') {
          isStatic = true;
          pos = afterStatic;
        }
      }
      const asyncM = text.slice(pos, closeBraceIdx).match(/^async(?![A-Za-z0-9_$])\s*/);
      if (asyncM) {
        const afterAsync = skipWsAndCommentsForward(text, pos + asyncM[0].length, closeBraceIdx);
        if (text[afterAsync] !== '(' && text[afterAsync] !== '=') {
          isAsync = true;
          pos = afterAsync;
        }
      }
      if (!isAsync) {
        const accM = text.slice(pos, closeBraceIdx).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
        if (accM) {
          const afterAcc = skipWsAndCommentsForward(text, pos + accM[0].length, closeBraceIdx);
          if (text[afterAcc] !== '(' && text[afterAcc] !== '=') {
            isAccessor = true;
            pos = afterAcc;
          }
        }
      }
      if (text[pos] === '*') pos = skipWsAndCommentsForward(text, pos + 1, closeBraceIdx);
      const keyTok = parsePropKeyToken(pos, closeBraceIdx);
      if (!keyTok) {
        const nextSemi = text.indexOf(';', pos);
        pos = nextSemi >= 0 && nextSemi < closeBraceIdx ? nextSemi + 1 : closeBraceIdx;
        continue;
      }
      if (keyTok.propName === containerName && !/^['"`\[]/.test(text[pos])) {
        ignoredIdOffsets.add(pos);
      }
      const afterKey = skipWsAndCommentsForward(text, keyTok.endIdx, closeBraceIdx);
      if (text[afterKey] === '(') {
        const bal = readBalancedParens(text, afterKey);
        if (bal && bal.endIdx < closeBraceIdx) {
          const bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, closeBraceIdx);
          if (text[bPos] === '{') {
            const brace = readBalancedBracesForGate(text, bPos);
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
                bodyEnd: brace.endIdx,
                paramOpenIdx: afterKey,
                scopeStart: scope.start,
                scopeEnd: scope.end,
              });
              pos = brace.endIdx + 1;
              continue;
            }
          }
        }
      } else if (text[afterKey] === '=' && !isAsync && !isAccessor) {
        const parsedRhs = parseCallableRhs(afterKey + 1, closeBraceIdx);
        if (parsedRhs) {
          let mEnd = parsedRhs.exprEnd;
          const afterSemi = skipWsAndCommentsForward(text, mEnd, closeBraceIdx);
          if (text[afterSemi] === ';') mEnd = afterSemi + 1;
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
      // Advance safely past non-callable field/static block
      if (text[pos] === '{') {
        const br = readBalancedBracesForGate(text, pos);
        if (br && br.endIdx < closeBraceIdx) { pos = br.endIdx + 1; continue; }
      }
      pos = scanConciseExprEndForGate(text, afterKey, closeBraceIdx);
      if (pos <= memberStart) pos = memberStart + 1;
    }
  };

  const handleAssignedRhs = (varName, declStart, rhsStart, scope, stmtEndIdx) => {
    const parsedRhs = parseCallableRhs(rhsStart, text.length);
    if (parsedRhs) {
      let declEnd = parsedRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
      if (text[afterSemi] === ';') declEnd = afterSemi + 1;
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

    const objRhs = parseObjectLiteralRhs(rhsStart, text.length);
    if (objRhs) {
      let declEnd = objRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
      if (text[afterSemi] === ';') declEnd = afterSemi + 1;
      collectObjectCallableMembers(varName, declStart, declEnd, objRhs.openBraceIdx, objRhs.closeBraceIdx, scope);
      return declEnd;
    }

    const arrRhs = parseArrayLiteralRhs(rhsStart, text.length);
    if (arrRhs) {
      let declEnd = arrRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
      if (text[afterSemi] === ';') declEnd = afterSemi + 1;
      collectArrayCallableElements(varName, declStart, declEnd, arrRhs.openBracketIdx, arrRhs.closeBracketIdx, scope);
      return declEnd;
    }

    const rhsFirst = skipWsAndCommentsForward(text, rhsStart, text.length);
    const objAssignM = text.slice(rhsFirst).match(/^Object\s*\.\s*assign\s*\(/);
    if (objAssignM) {
      const openIdx = rhsFirst + objAssignM[0].length - 1;
      const bal = readBalancedParens(text, openIdx);
      if (bal) {
        let declEnd = bal.endIdx + 1;
        const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
        if (text[afterSemi] === ';') declEnd = afterSemi + 1;
        const args = extractCallArgSpans(text, openIdx);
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
    if (/^class(?![A-Za-z0-9_$])/.test(text.slice(rhsFirst))) {
      const cls = parseClassAfterKeyword(rhsFirst);
      if (cls) {
        const afterCls = skipWsAndCommentsForward(text, cls.endIdx, text.length);
        if (text[afterCls] !== '(' && text[afterCls] !== '.' && text[afterCls] !== '?') {
          let declEnd = cls.endIdx;
          if (text[afterCls] === ';') declEnd = afterCls + 1;
          if (cls.innerNameOffset >= 0) ignoredIdOffsets.add(cls.innerNameOffset);
          collectClassCallableMembers(varName, declStart, declEnd, cls.openBraceIdx, cls.closeBraceIdx, scope);
          return declEnd;
        }
      }
    }

    let newPos = rhsFirst;
    let newLimit = text.length;
    let wrappedClose = -1;
    while (newPos < newLimit && text[newPos] === '(') {
      const bal = readBalancedParens(text, newPos);
      if (!bal || bal.endIdx >= newLimit) break;
      const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, newLimit);
      const afterCh = text[afterBal] || '';
      const hasNewlineBetween = text.slice(bal.endIdx + 1, afterBal).includes('\n');
      if (
        afterBal >= newLimit ||
        afterCh === '' ||
        afterCh === ';' ||
        afterCh === ',' ||
        afterCh === '}' ||
        (hasNewlineBetween && !/^[.(?\[+\-*/%&|^!<>=]/.test(afterCh))
      ) {
        const innerFirst = skipWsAndCommentsForward(text, newPos + 1, bal.endIdx);
        if (/^new(?![A-Za-z0-9_$])/.test(text.slice(innerFirst, bal.endIdx)) || text[innerFirst] === '(') {
          if (wrappedClose < 0) wrappedClose = bal.endIdx;
          newPos = innerFirst;
          newLimit = bal.endIdx;
          continue;
        }
      }
      break;
    }
    const newKwM = text.slice(newPos, newLimit).match(/^new(?![A-Za-z0-9_$])/);
    if (newKwM) {
      const clsStart = skipWsAndCommentsForward(text, newPos + 3, newLimit);
      const clsM = text.slice(clsStart, newLimit).match(/^([A-Za-z_$][\w$]*)/);
      if (clsM) {
        const className = clsM[1];
        const afterNew = skipWsAndCommentsForward(text, clsStart + className.length, newLimit);
        let endOff = afterNew;
        if (afterNew < newLimit && text[afterNew] === '(') {
          const bal = readBalancedParens(text, afterNew);
          if (bal && bal.endIdx < newLimit) endOff = bal.endIdx + 1;
        }
        const insideTail = skipWsAndCommentsForward(text, endOff, newLimit);
        const validWrapped = wrappedClose < 0 || insideTail >= newLimit;
        if (validWrapped) {
          const outerEnd = wrappedClose >= 0 ? wrappedClose + 1 : endOff;
          const afterInst = skipWsAndCommentsForward(text, outerEnd, text.length);
          const afterCh = text[afterInst] || '';
          const hasNewlineBetween = text.slice(outerEnd, afterInst).includes('\n');
          if (
            afterInst >= text.length ||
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
    return stmtEndIdx;
  };

  const collectDiscardedCallables = (exprStart, exprEnd, scope) => {
    const pos = skipWsAndCommentsForward(text, exprStart, exprEnd);
    if (pos >= exprEnd) return;
    const fn = parseCallableRhs(pos, exprEnd);
    if (fn) {
      candidates.push({
        kind: 'fn',
        name: null,
        declStart: pos,
        declEnd: fn.exprEnd,
        bodyStart: fn.bodyStart,
        bodyEnd: fn.bodyEnd,
        scopeStart: scope.start,
        scopeEnd: scope.end,
      });
      return;
    }
    const obj = parseObjectLiteralRhs(pos, exprEnd);
    if (obj) {
      for (const rProp of extractObjectPropSpans(text, obj.openBraceIdx, obj.closeBraceIdx + 1)) {
        const rpStart = skipWsAndCommentsForward(text, rProp.start, rProp.end);
        if (rpStart >= rProp.end || text.slice(rpStart, rpStart + 3) === '...') continue;
        let rCur = rpStart;
        let rAsync = false;
        let rAcc = false;
        const am = text.slice(rCur, rProp.end).match(/^async(?![A-Za-z0-9_$])\s*/);
        if (am) {
          const aa = skipWsAndCommentsForward(text, rCur + am[0].length, rProp.end);
          if (text[aa] !== ':' && text[aa] !== '(') { rAsync = true; rCur = aa; }
        }
        if (!rAsync) {
          const acm = text.slice(rCur, rProp.end).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
          if (acm) {
            const aa = skipWsAndCommentsForward(text, rCur + acm[0].length, rProp.end);
            if (text[aa] !== ':' && text[aa] !== '(') { rAcc = true; rCur = aa; }
          }
        }
        if (text[rCur] === '*') rCur = skipWsAndCommentsForward(text, rCur + 1, rProp.end);
        const rKey = parsePropKeyToken(rCur, rProp.end);
        if (!rKey) continue;
        const rAfterKey = skipWsAndCommentsForward(text, rKey.endIdx, rProp.end);
        if (text[rAfterKey] === ':' && !rAsync && !rAcc) {
          collectDiscardedCallables(rAfterKey + 1, rProp.end, scope);
        } else if (text[rAfterKey] === '(') {
          const bal = readBalancedParens(text, rAfterKey);
          if (bal && bal.endIdx < rProp.end) {
            const bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, rProp.end);
            if (text[bPos] === '{') {
              const br = readBalancedBracesForGate(text, bPos);
              if (br && br.endIdx < rProp.end) {
                candidates.push({
                  kind: 'fn',
                  name: null,
                  declStart: rpStart,
                  declEnd: br.endIdx + 1,
                  bodyStart: bPos + 1,
                  bodyEnd: br.endIdx,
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
      for (const el of extractArrayElementSpans(text, arr.openBracketIdx, arr.closeBracketIdx + 1)) {
        const es = skipWsAndCommentsForward(text, el.start, el.end);
        if (es >= el.end || text.slice(es, es + 3) === '...') continue;
        collectDiscardedCallables(es, el.end, scope);
      }
    }
  };

  const parseDestructuringPattern = (startPos, limitEnd, isDecl, scope, allowDefault = false) => {
    const pos = skipWsAndCommentsForward(text, startPos, limitEnd);
    if (pos >= limitEnd) return null;
    if (text[pos] === '{') {
      const patBrace = readBalancedBracesForGate(text, pos);
      if (!patBrace || patBrace.endIdx >= limitEnd) return null;
      const props = [];
      let hasRest = false;
      let rest = null;
      for (const prop of extractObjectPropSpans(text, pos, patBrace.endIdx + 1)) {
        const ps = skipWsAndCommentsForward(text, prop.start, prop.end);
        if (ps >= prop.end) continue;
        if (text.slice(ps, ps + 3) === '...') {
          hasRest = true;
          const rs = skipWsAndCommentsForward(text, ps + 3, prop.end);
          const rm = text.slice(rs, prop.end).match(/^([A-Za-z_$][\w$]*)/);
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
          ak = skipWsAndCommentsForward(text, keyTok.endIdx, prop.end);
        } else if (text[ps] === '[') {
          const br = readBalancedBracketsForGate(text, ps);
          if (br && br.endIdx < prop.end) {
            ak = skipWsAndCommentsForward(text, br.endIdx + 1, prop.end);
          }
        }
        if (ak < 0) continue;
        if (text[ak] === ':') {
          const vs = skipWsAndCommentsForward(text, ak + 1, prop.end);
          const sub = parseDestructuringPattern(vs, prop.end, isDecl, scope, true);
          if (sub) props.push({ keyName, target: sub.pat });
        } else if (keyName !== null && (ak >= prop.end || (text[ak] === '=' && text[ak + 1] !== '=' && text[ak + 1] !== '>'))) {
          ignoredIdOffsets.add(ps);
          if (isDecl) varDeclScopes.push({ name: keyName, scope });
          const defaultCallable =
            text[ak] === '=' ? parseCallableRhs(ak + 1, prop.end) : null;
          props.push({
            keyName,
            target: {
              kind: 'ident',
              name: keyName,
              offset: ps,
              defaultStart: text[ak] === '=' ? ak : -1,
              defaultExprStart: text[ak] === '=' ? ak + 1 : -1,
              defaultEnd: text[ak] === '=' ? prop.end : -1,
              defaultCallable,
            },
          });
        }
      }
      const afterPat = skipWsAndCommentsForward(text, patBrace.endIdx + 1, limitEnd);
      let defaultStart = -1;
      let defaultExprStart = -1;
      let defaultEnd = -1;
      let endIdx = afterPat;
      if (allowDefault && afterPat < limitEnd && text[afterPat] === '=' && text[afterPat + 1] !== '=' && text[afterPat + 1] !== '>') {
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
    if (text[pos] === '[') {
      const patBr = readBalancedBracketsForGate(text, pos);
      if (!patBr || patBr.endIdx >= limitEnd) return null;
      const elems = [];
      let hasRest = false;
      let rest = null;
      let restStartIdx = 0;
      const rawElems = extractArrayElementSpans(text, pos, patBr.endIdx + 1);
      for (let eIdx = 0; eIdx < rawElems.length; eIdx++) {
        const es = skipWsAndCommentsForward(text, rawElems[eIdx].start, rawElems[eIdx].end);
        if (es >= rawElems[eIdx].end) continue;
        if (text.slice(es, es + 3) === '...') {
          hasRest = true;
          restStartIdx = eIdx;
          const rs = skipWsAndCommentsForward(text, es + 3, rawElems[eIdx].end);
          const sub = parseDestructuringPattern(rs, rawElems[eIdx].end, isDecl, scope, false);
          if (sub) rest = sub.pat;
          break;
        }
        const sub = parseDestructuringPattern(es, rawElems[eIdx].end, isDecl, scope, true);
        if (sub) elems.push({ index: eIdx, target: sub.pat });
      }
      const afterPat = skipWsAndCommentsForward(text, patBr.endIdx + 1, limitEnd);
      let defaultStart = -1;
      let defaultExprStart = -1;
      let defaultEnd = -1;
      let endIdx = afterPat;
      if (allowDefault && afterPat < limitEnd && text[afterPat] === '=' && text[afterPat + 1] !== '=' && text[afterPat + 1] !== '>') {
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
    const idM = text.slice(pos, limitEnd).match(/^([A-Za-z_$][\w$]*)/);
    if (!idM) return null;
    const localName = idM[1];
    const afterId = skipWsAndCommentsForward(text, pos + localName.length, limitEnd);
    const hasDef = allowDefault && afterId < limitEnd && text[afterId] === '=' && text[afterId + 1] !== '=' && text[afterId + 1] !== '>';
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
          const nextTok = skipWsAndCommentsForward(text, chainCur, limitEnd);
          if (nextTok >= limitEnd) break;
          if (text[nextTok] === '.' && text[nextTok + 1] !== '.') {
            const keyStart = skipWsAndCommentsForward(text, nextTok + 1, limitEnd);
            const keyM = text.slice(keyStart, limitEnd).match(/^([A-Za-z_$][\w$]*)/);
            if (!keyM) { chainValid = false; break; }
            propPath.push(keyM[1]);
            chainCur = keyStart + keyM[1].length;
          } else if (text[nextTok] === '[') {
            const keyTok = parsePropKeyToken(nextTok, limitEnd);
            if (keyTok) {
              propPath.push(keyTok.propName);
              chainCur = keyTok.endIdx;
            } else {
              const br = readBalancedBracketsForGate(text, nextTok);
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
          const afterTarget = skipWsAndCommentsForward(text, chainCur, limitEnd);
          const hasMemberDef = allowDefault && afterTarget < limitEnd && text[afterTarget] === '=' && text[afterTarget + 1] !== '=' && text[afterTarget + 1] !== '>';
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
    for (const rProp of extractObjectPropSpans(text, openBraceIdx, closeBraceIdx + 1)) {
      const rpStart = skipWsAndCommentsForward(text, rProp.start, rProp.end);
      if (rpStart >= rProp.end) continue;
      if (text.slice(rpStart, rpStart + 3) === '...') {
        entries.push({ isSpread: true, rpStart, propEnd: rProp.end });
        continue;
      }
      let rCur = rpStart;
      let rAsync = false;
      let rAcc = false;
      const am = text.slice(rCur, rProp.end).match(/^async(?![A-Za-z0-9_$])\s*/);
      if (am) {
        const aa = skipWsAndCommentsForward(text, rCur + am[0].length, rProp.end);
        if (text[aa] !== ':' && text[aa] !== '(') { rAsync = true; rCur = aa; }
      }
      if (!rAsync) {
        const acm = text.slice(rCur, rProp.end).match(/^(?:get|set)(?![A-Za-z0-9_$])\s*/);
        if (acm) {
          const aa = skipWsAndCommentsForward(text, rCur + acm[0].length, rProp.end);
          if (text[aa] !== ':' && text[aa] !== '(') { rAcc = true; rCur = aa; }
        }
      }
      if (text[rCur] === '*') rCur = skipWsAndCommentsForward(text, rCur + 1, rProp.end);
      const rKey = parsePropKeyToken(rCur, rProp.end);
      if (!rKey) continue;
      const rAfterKey = skipWsAndCommentsForward(text, rKey.endIdx, rProp.end);
      let isUndefVal = false;
      let valStart = -1;
      let valEnd = -1;
      let methodFn = null;
      if (text[rAfterKey] === ':' && !rAsync && !rAcc) {
        valStart = rAfterKey + 1;
        valEnd = rProp.end;
        isUndefVal = isUndefinedLiteralExpr(valStart, valEnd);
      } else if (text[rAfterKey] === '(') {
        const bal = readBalancedParens(text, rAfterKey);
        if (bal && bal.endIdx < rProp.end) {
          const bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, rProp.end);
          if (text[bPos] === '{') {
            const br = readBalancedBracesForGate(text, bPos);
            if (br && br.endIdx < rProp.end) {
              methodFn = { declStart: rpStart, exprEnd: br.endIdx + 1, bodyStart: bPos + 1, bodyEnd: br.endIdx, paramOpenIdx: rAfterKey };
            }
          }
        }
      }
      entries.push({
        isSpread: false,
        propName: rKey.propName,
        rpStart,
        propEnd: rProp.end,
        isUndefVal,
        valStart,
        valEnd,
        methodFn,
      });
    }
    return entries;
  };

  const resolveRhsSpec = (valSpec) => {
    if (!valSpec || valSpec.kind === 'missing' || valSpec.kind === 'undefined' || valSpec.kind === 'unknown' || valSpec.kind === 'callable' || valSpec.kind === 'object' || valSpec.kind === 'array') {
      return valSpec || { kind: 'unknown' };
    }
    if (valSpec.kind === 'expr') {
      const pos = skipWsAndCommentsForward(text, valSpec.start, valSpec.end);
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
        matchPatternAgainstValue(
          { ...pat, defaultStart: -1 },
          { kind: 'expr', start: pat.defaultExprStart, end: pat.defaultEnd },
          scope,
          stmtStart,
          declEnd,
          isDecl,
          parentMayBePartial,
          outList,
        );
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
        matchPatternAgainstValue(
          { ...pat, defaultStart: -1 },
          { kind: 'expr', start: pat.defaultExprStart, end: pat.defaultEnd },
          scope,
          stmtStart,
          declEnd,
          isDecl,
          true,
          outList,
        );
        return;
      }
      // Known non-undefined RHS value: default on `pat` is overridden!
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
            let rhsVal;
            if (ent.methodFn) {
              rhsVal = { kind: 'callable', ...ent.methodFn };
            } else if (ent.valStart >= 0) {
              rhsVal = { kind: 'expr', start: ent.valStart, end: ent.valEnd };
            } else {
              rhsVal = { kind: 'unknown' };
            }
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
                bodyStart: ent.methodFn.bodyStart,
                bodyEnd: ent.methodFn.bodyEnd,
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
        const rhsElems = extractArrayElementSpans(text, val.openBracketIdx, val.closeBracketIdx + 1);
        let spreadAt = Infinity;
        for (let rIdx = 0; rIdx < rhsElems.length; rIdx++) {
          const rs = skipWsAndCommentsForward(text, rhsElems[rIdx].start, rhsElems[rIdx].end);
          if (rs < rhsElems[rIdx].end && text.slice(rs, rs + 3) === '...') {
            spreadAt = rIdx;
            break;
          }
        }
        const consumedIndices = new Set();
        for (const elemSpec of pat.elems) {
          if (elemSpec.index < spreadAt) {
            if (elemSpec.index < rhsElems.length) {
              consumedIndices.add(elemSpec.index);
              const rs = skipWsAndCommentsForward(text, rhsElems[elemSpec.index].start, rhsElems[elemSpec.index].end);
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
                const rs = skipWsAndCommentsForward(text, rhsElems[absIdx].start, rhsElems[absIdx].end);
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
          const rs = skipWsAndCommentsForward(text, rhsElems[rIdx].start, rhsElems[rIdx].end);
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

  const scanDestructuringRhsAndMatch = (pat, rhsStart, scope, stmtStart, isDecl, rhsLimit = text.length) => {
    const objRhs = parseObjectLiteralRhs(rhsStart, rhsLimit);
    if (objRhs) {
      let declEnd = objRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
      if (text[afterSemi] === ';') declEnd = afterSemi + 1;
      matchPatternAgainstValue(pat, { kind: 'object', ...objRhs }, scope, stmtStart, declEnd, isDecl);
      return declEnd;
    }
    const arrRhs = parseArrayLiteralRhs(rhsStart, rhsLimit);
    if (arrRhs) {
      let declEnd = arrRhs.exprEnd;
      const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
      if (text[afterSemi] === ';') declEnd = afterSemi + 1;
      matchPatternAgainstValue(pat, { kind: 'array', ...arrRhs }, scope, stmtStart, declEnd, isDecl);
      return declEnd;
    }
    const exprEnd = scanConciseExprEndForGate(text, rhsStart, rhsLimit);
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
    if (';{} (=?:,!|&+-*/%~^<>'.includes(bCh)) {
      if (bCh === '=') {
        let bb = bIdx - 1;
        while (bb >= 0 && /\s/.test(sliceStr[bb])) bb--;
        if (sliceStr[bIdx - 1] === ')' || (bIdx > 0 && sliceStr[bIdx] === '=' && sliceStr[bIdx - 1] === '=')) {
          return true;
        }
      }
      return true;
    }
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
      const prefix = sliceStr.slice(Math.max(0, bIdx - 160), bIdx + 1);
      if (/\b(?:if|for|while|with|switch|catch|function(?:\s*\*)?(?:\s+[A-Za-z_$][\w$]*)?)\s*\([^()]*\)$/.test(prefix)) {
        return true;
      }
      // Check balanced header parens for if/for/while/with/function
      let d = 1;
      let k = bIdx - 1;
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
          if (kw === 'if' || kw === 'for' || kw === 'while' || kw === 'with' || kw === 'switch' || kw === 'catch' || kw === 'function') {
            return true;
          }
          // Method or named function declaration: `fn(...) {`
          return true;
        }
      }
      return false;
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

    // `void <ref>` or `typeof <ref>` (non-invoking, non-property-access)
    if (pIdx >= 0 && /[A-Za-z0-9_$]/.test(pCh)) {
      let wStart = pIdx;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(sliceStr[wStart - 1])) wStart--;
      const word = sliceStr.slice(wStart, pIdx + 1);
      const beforeW = wStart > 0 ? sliceStr[wStart - 1] : '';
      if (beforeW !== '.' && (word === 'void' || word === 'typeof')) {
        return true;
      }
    }

    // Standalone discarded expression-statement (`fn;`, `(fn);`, `fn, other;`, ASI `fn\n`, `else (1, fn);`)
    let isLeftBoundary = false;
    if (pIdx < 0 || pCh === ';' || pCh === '}') {
      isLeftBoundary = true;
    } else if (pCh === '{') {
      isLeftBoundary = qCh === ';' || isBlockOpenBrace(sliceStr, pIdx);
    } else if (pCh === ')' && !sliceStr.slice(pIdx + 1, coreStart).includes('\n')) {
      // `if (cond) fn;` / `while (cond) fn;`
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
    const paramSpans = extractCallArgSpans(text, openParenIdx);
    if (paramSpans.length === 0) return;
    const paramScope = { start: openParenIdx, end: fnEnd };
    const parsedParams = [];
    for (let pIdx = 0; pIdx < paramSpans.length; pIdx++) {
      let ps = skipWsAndCommentsForward(text, paramSpans[pIdx].start, paramSpans[pIdx].end);
      if (ps >= paramSpans[pIdx].end) continue;
      if (text.slice(ps, ps + 3) === '...') {
        ps = skipWsAndCommentsForward(text, ps + 3, paramSpans[pIdx].end);
      }
      const parsed = parseDestructuringPattern(ps, paramSpans[pIdx].end, true, paramScope, true);
      if (parsed) parsedParams.push({ pIdx, pat: parsed.pat });
    }
    if (parsedParams.length === 0) return;
    pendingParamDefaults.push({ openParenIdx, bal, fnEnd, fnName, fnContainerScope, fnDeclStart, fnDeclEnd, paramScope, parsedParams });
  };

  const isRebindingBraceScopeForGate = (openBraceIdx) => {
    let k = openBraceIdx - 1;
    while (k >= 0) {
      if (/\s/.test(baseMasked[k])) { k--; continue; }
      if (k >= 1 && baseMasked[k] === '/' && baseMasked[k - 1] === '*') {
        const openC = baseMasked.lastIndexOf('/*', k - 2);
        if (openC >= 0) { k = openC - 1; continue; }
      }
      break;
    }
    if (k < 0) return false;
    if (baseMasked[k] === '>' && k > 0 && baseMasked[k - 1] === '=') return false;
    if (baseMasked[k] !== ')') return false;
    let d = 1;
    let p = k - 1;
    while (p >= 0 && d > 0) {
      if (baseMasked[p] === ')') d++;
      else if (baseMasked[p] === '(') d--;
      p--;
    }
    if (d !== 0) return false;
    let wEnd = p;
    while (wEnd >= 0 && /\s/.test(baseMasked[wEnd])) wEnd--;
    if (wEnd >= 0 && /[A-Za-z0-9_$]/.test(baseMasked[wEnd])) {
      let wStart = wEnd;
      while (wStart > 0 && /[A-Za-z0-9_$]/.test(baseMasked[wStart - 1])) wStart--;
      const word = baseMasked.slice(wStart, wEnd + 1);
      const beforeW = wStart > 0 ? baseMasked[wStart - 1] : '';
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
        if (isRebindingBraceScopeForGate(sc.start)) return null;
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
      const br = readBalancedBracketsForGate(text, baseOffset + mk);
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

    // Inspect call sites when function/method is named & non-exported, or IIFE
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
      const scopeSlice = baseMasked.slice(searchScope.start, searchScope.end);
      const idRe = new RegExp(String.raw`\b${escapeRegExp(targetName)}\b`, 'g');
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
              const br = readBalancedBracketsForGate(text, searchScope.start + cur);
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
            const br = readBalancedBracketsForGate(text, searchScope.start + cur);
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
            const args = extractCallArgSpans(text, callOpenAbs);
            if (args.some((a) => text.slice(skipWsAndCommentsForward(text, a.start, a.end), a.end).startsWith('...'))) {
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
        const contSlice = baseMasked.slice(containerStart, containerEnd);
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
                const br = readBalancedBracketsForGate(text, containerStart + cur);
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
              const br = readBalancedBracketsForGate(text, containerStart + cur);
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
              const args = extractCallArgSpans(text, callOpenAbs);
              if (args.some((a) => text.slice(skipWsAndCommentsForward(text, a.start, a.end), a.end).startsWith('...'))) {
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

    const afterFn = skipWsAndCommentsForward(text, fnEnd, text.length);
    if (text[afterFn] === '(') {
      const iifeBal = readBalancedParens(text, afterFn);
      if (iifeBal) {
        callSitesUnknown = false;
        callSiteArgLists.push(extractCallArgSpans(text, afterFn));
      }
    } else if (!fnName && !methodCandidate) {
      // Check wrapped IIFE: ((params) => ...)(args)
      let pBack = fnDeclStart - 1;
      while (pBack >= 0 && /\s/.test(baseMasked[pBack])) pBack--;
      if (pBack >= 0 && baseMasked[pBack] === '(' && baseMasked[afterFn] === ')') {
        const afterWrap = skipWsAndCommentsForward(text, afterFn + 1, text.length);
        if (text[afterWrap] === '(') {
          const iifeBal = readBalancedParens(text, afterWrap);
          if (iifeBal) {
            callSitesUnknown = false;
            callSiteArgLists.push(extractCallArgSpans(text, afterWrap));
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
        const scopeSlice = baseMasked.slice(mcScope.start, mcScope.end);
        const idRe = new RegExp(String.raw`\b${escapeRegExp(mc.containerName)}\b`, 'g');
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
              const balInst = readBalancedParens(text, mcScope.start + afterName);
              if (balInst) {
                ctorArgs = extractCallArgSpans(text, mcScope.start + afterName);
                afterInst = balInst.endIdx + 1 - mcScope.start;
              }
            }
            if (mc.isConstructor) {
              if (ctorArgs.some((a) => text.slice(skipWsAndCommentsForward(text, a.start, a.end), a.end).startsWith('...'))) {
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
                  const args = extractCallArgSpans(text, mcScope.start + callIdx);
                  if (args.some((a) => text.slice(skipWsAndCommentsForward(text, a.start, a.end), a.end).startsWith('...'))) {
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
                const args = extractCallArgSpans(text, mcScope.start + callIdx);
                if (args.some((a) => text.slice(skipWsAndCommentsForward(text, a.start, a.end), a.end).startsWith('...'))) {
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
      const scopeSlice = baseMasked.slice(fnContainerScope.start, fnContainerScope.end);
      const idRe = new RegExp(String.raw`\b${escapeRegExp(fnName)}\b`, 'g');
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
          const args = extractCallArgSpans(text, callOpenAbs);
          if (args.some((a) => text.slice(skipWsAndCommentsForward(text, a.start, a.end), a.end).startsWith('...'))) {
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
        // Evaluate pattern against every known call site and merge default survival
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
        // If exported / callback has an outer default literal that overrides inner defaults, check outer default too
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
    if (ch === '/' && isRegexStart(text, i)) {
      const reEnd = scanRegexLiteralEnd(text, i);
      if (reEnd >= 0) { i = reEnd; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') {
      const top = depthStack[depthStack.length - 1];
      if (top.paren === 0 && top.bracket === 0) {
        depthStack.push({ paren: 0, bracket: 0 });
      } else {
        const prevB = baseMasked.slice(Math.max(0, i - 48), i).trimEnd();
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
      // Detect parenthesized destructuring assignment `({ ... } = ...)` / `([ ... ] = ...)` at statement start
      if (topDepth.paren === 0 && topDepth.bracket === 0 && isStatementStart(i) && !isExportedBefore(i)) {
        const bal = readBalancedParens(text, i);
        const afterBalForDestr = bal ? skipWsAndCommentsForward(text, bal.endIdx + 1, text.length) : -1;
        if (bal && text.slice(afterBalForDestr, afterBalForDestr + 2) !== '=>') {
          const innerStart = skipWsAndCommentsForward(text, i + 1, bal.endIdx);
          if (text[innerStart] === '{' || text[innerStart] === '[') {
            const innerClose = text[innerStart] === '{'
              ? readBalancedBracesForGate(text, innerStart)?.endIdx
              : readBalancedBracketsForGate(text, innerStart)?.endIdx;
            if (innerClose !== undefined && innerClose >= 0 && innerClose < bal.endIdx) {
              const afterInner = skipWsAndCommentsForward(text, innerClose + 1, bal.endIdx);
              if (afterInner < bal.endIdx && text[afterInner] === '=' && text[afterInner + 1] !== '=' && text[afterInner + 1] !== '>') {
                const stmtScope = enclosingScopeForOffset(scopes, i);
                const parsedPat = parseDestructuringPattern(innerStart, afterInner, false, stmtScope, false);
                if (parsedPat) {
                  scanDestructuringRhsAndMatch(parsedPat.pat, afterInner + 1, stmtScope, i, false, bal.endIdx);
                }
              }
            }
          }
        }
      }

      // Detect function/arrow/method parameter destructuring defaults
      if (!processedParamOpens.has(i)) {
        const bal = readBalancedParens(text, i);
        if (bal) {
          const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, text.length);
          let fnEnd = -1;
          let isFnOrArrow = false;
          if (text.slice(afterBal, afterBal + 2) === '=>') {
            isFnOrArrow = true;
            const bPos = skipWsAndCommentsForward(text, afterBal + 2, text.length);
            if (text[bPos] === '{') {
              const brace = readBalancedBracesForGate(text, bPos);
              if (brace) fnEnd = brace.endIdx + 1;
            } else {
              fnEnd = scanConciseExprEndForGate(text, bPos, text.length);
            }
          } else if (text[afterBal] === '{') {
            const beforeParen = baseMasked.slice(Math.max(0, i - 120), i).trimEnd();
            const shellBeforeParen = shellMasked.slice(Math.max(0, i - 120), i).trimEnd();
            const isCtrl = /(?:^|[^A-Za-z0-9_$.])(?:if|for|while|switch|catch|with)$/.test(beforeParen);
            if (
              !isCtrl &&
              (/(?:^|[^A-Za-z0-9_$.])function(?:\s*\*|\s+[A-Za-z_$][\w$]*)?$/.test(beforeParen) ||
                /[A-Za-z0-9_$\]'"`]$/.test(shellBeforeParen))
            ) {
              isFnOrArrow = true;
              const brace = readBalancedBracesForGate(text, afterBal);
              if (brace) fnEnd = brace.endIdx + 1;
            }
          }
          if (isFnOrArrow && fnEnd > bal.endIdx) {
            const rawBeforeStart = Math.max(0, i - 120);
            const rawBefore = baseMasked.slice(rawBeforeStart, i);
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
            const fnContainerScope = fnName ? resolveVarScope(fnName, fnDeclStart) : enclosingScopeForOffset(scopes, i);
            queueParamDestructuringDefaults(i, bal, fnEnd, fnName, fnContainerScope, fnDeclStart, fnDeclEnd);
          }
        }
      }

      topDepth.paren++;
      continue;
    }
    if (ch === ')') { topDepth.paren = Math.max(0, topDepth.paren - 1); continue; }
    if (ch === '[') {
      // Detect array destructuring assignment `[ ... ] = ...` at statement start
      if (topDepth.paren === 0 && topDepth.bracket === 0 && isStatementStart(i) && !isExportedBefore(i)) {
        const patBr = readBalancedBracketsForGate(text, i);
        if (patBr) {
          const afterPat = skipWsAndCommentsForward(text, patBr.endIdx + 1, text.length);
          if (text[afterPat] === '=' && text[afterPat + 1] !== '=' && text[afterPat + 1] !== '>') {
            const stmtScope = enclosingScopeForOffset(scopes, i);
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

    if (/[A-Za-z_$]/.test(ch)) {
      const prevCh = i > 0 ? text[i - 1] : '';
      if (prevCh === '.' || /[A-Za-z0-9_$]/.test(prevCh)) continue;
      const slice = text.slice(i);
      const fnDeclM = slice.match(/^(?:async\s+)?function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/);
      if (fnDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isStatementStart(i)) {
        const openParenIdx = i + fnDeclM[0].length - 1;
        const bal = readBalancedParens(text, openParenIdx);
        if (bal) {
          const bPos = skipWsAndCommentsForward(text, bal.endIdx + 1, text.length);
          if (text[bPos] === '{') {
            const brace = readBalancedBracesForGate(text, bPos);
            if (brace) {
              const scope = enclosingScopeForOffset(scopes, i);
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
      if (classDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isStatementStart(i) && !isExportedBefore(i)) {
        const cls = parseClassAfterKeyword(i);
        if (cls) {
          const nameOffset = i + classDeclM[0].length - classDeclM[1].length;
          ignoredIdOffsets.add(nameOffset);
          const scope = enclosingScopeForOffset(scopes, i);
          collectClassCallableMembers(classDeclM[1], i, cls.endIdx, cls.openBraceIdx, cls.closeBraceIdx, scope);
          i += classDeclM[0].length - 1;
          continue;
        }
      }
      if (/^class(?![A-Za-z0-9_$])/.test(slice)) {
        let prevNonWs = i - 1;
        while (prevNonWs >= 0 && /\s/.test(baseMasked[prevNonWs])) prevNonWs--;
        if (prevNonWs < 0 || baseMasked[prevNonWs] !== '.') {
          const cls = parseClassAfterKeyword(i);
          if (cls && !classBodyRanges.some((cr) => cr.openBraceIdx === cls.openBraceIdx)) {
            classBodyRanges.push({ declStart: -1, openBraceIdx: cls.openBraceIdx, closeBraceIdx: cls.closeBraceIdx });
          }
        }
      }

      const varDeclM = slice.match(/^(?:const|let|var)(?![A-Za-z0-9_$])\s+/);
      if (varDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isExportedBefore(i)) {
        const scope = enclosingScopeForOffset(scopes, i);
        let cur = skipWsAndCommentsForward(text, i + varDeclM[0].length, text.length);
        const firstDeclCur = cur;
        while (cur < text.length) {
          if (text[cur] === '{' || text[cur] === '[') break;
          const nameM = text.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
          if (!nameM) break;
          const varName = nameM[1];
          const afterName = skipWsAndCommentsForward(text, cur + varName.length, text.length);
          if (text[afterName] === '=' && text[afterName + 1] !== '=' && text[afterName + 1] !== '>') {
            const rhsStart = afterName + 1;
            const declNodeStart = cur === firstDeclCur ? i : cur;
            const parsedRhs = parseCallableRhs(rhsStart, text.length);
            let exprEnd = parsedRhs ? parsedRhs.exprEnd : scanConciseExprEndForGate(text, rhsStart, text.length);
            if (parsedRhs && parsedRhs.isConcise) {
              const afterSemi = skipWsAndCommentsForward(text, exprEnd, text.length);
              const declEnd = text[afterSemi] === ';' ? afterSemi + 1 : exprEnd;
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
            cur = skipWsAndCommentsForward(text, exprEnd, text.length);
          } else {
            cur = afterName;
          }
          if (text[cur] === ',') {
            cur = skipWsAndCommentsForward(text, cur + 1, text.length);
            continue;
          }
          break;
        }
        i += varDeclM[0].length - 1;
        continue;
      }
      if (varDeclM && topDepth.paren === 0 && topDepth.bracket === 0 && isStatementStart(i) && !isExportedBefore(i)) {
        const scope = enclosingScopeForOffset(scopes, i);
        let cur = skipWsAndCommentsForward(text, i + varDeclM[0].length, text.length);
        const firstDeclCur = cur;
        while (cur < text.length) {
          if (text[cur] === '{' || text[cur] === '[') {
            const parsedPat = parseDestructuringPattern(cur, text.length, true, scope, false);
            if (!parsedPat) break;
            const afterPat = parsedPat.endIdx;
            if (text[afterPat] === '=' && text[afterPat + 1] !== '=' && text[afterPat + 1] !== '>') {
              const rhsStart = afterPat + 1;
              const declEnd = scanDestructuringRhsAndMatch(parsedPat.pat, rhsStart, scope, i, true);
              cur = skipWsAndCommentsForward(text, declEnd, text.length);
            } else {
              cur = afterPat;
            }
            if (cur === firstDeclCur) break;
            if (text[cur] === ',') { cur = skipWsAndCommentsForward(text, cur + 1, text.length); continue; }
            break;
          }
          const nameM = text.slice(cur).match(/^([A-Za-z_$][\w$]*)/);
          if (!nameM) break;
          const varName = nameM[1];
          ignoredIdOffsets.add(cur);
          varDeclScopes.push({ name: varName, scope });
          const afterName = skipWsAndCommentsForward(text, cur + varName.length, text.length);
          if (text[afterName] === '=' && text[afterName + 1] !== '=' && text[afterName + 1] !== '>') {
            const rhsStart = afterName + 1;
            const declNodeStart = cur === firstDeclCur ? i : cur;
            const nextPos = handleAssignedRhs(varName, declNodeStart, rhsStart, scope, -1);
            const exprEnd = nextPos >= 0 ? nextPos : scanConciseExprEndForGate(text, rhsStart, text.length);
            const afterExprSemi = skipWsAndCommentsForward(text, exprEnd, text.length);
            const ovEnd = text[afterExprSemi] === ';' ? afterExprSemi + 1 : exprEnd;
            overwrites.push({
              kind: 'varAssign',
              name: varName,
              scope,
              start: declNodeStart,
              rhsStart,
              end: ovEnd,
              isCallable: Boolean(parseCallableRhs(rhsStart, text.length)),
              isUnconditional: isUnconditionalInScope(declNodeStart, scope),
            });
            cur = skipWsAndCommentsForward(text, exprEnd, text.length);
          } else {
            cur = afterName;
          }
          if (text[cur] === ',') {
            cur = skipWsAndCommentsForward(text, cur + 1, text.length);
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
        isStatementStart(i) &&
        !isExportedBefore(i) &&
        !/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class)$/.test(assignM[1])
      ) {
        const varName = assignM[1];
        ignoredIdOffsets.add(i);
        const scope = resolveVarScope(varName, i);
        const rhsStart = i + assignM[0].length;
        const nextPos = handleAssignedRhs(varName, i, rhsStart, scope, -1);
        const exprEnd = nextPos >= 0 ? nextPos : scanConciseExprEndForGate(text, rhsStart, text.length);
        const afterExprSemi = skipWsAndCommentsForward(text, exprEnd, text.length);
        const ovEnd = text[afterExprSemi] === ';' ? afterExprSemi + 1 : exprEnd;
        overwrites.push({
          kind: 'varAssign',
          name: varName,
          scope,
          start: i,
          rhsStart,
          end: ovEnd,
          isCallable: Boolean(parseCallableRhs(rhsStart, text.length)),
          isUnconditional: isUnconditionalInScope(i, scope),
        });
        i += assignM[0].length - 1;
        continue;
      }

      const objAssignStmtM = slice.match(/^Object\s*\.\s*assign\s*\(/);
      if (objAssignStmtM && topDepth.paren === 0 && topDepth.bracket === 0 && isStatementStart(i) && !isExportedBefore(i)) {
        const openParenIdx = i + objAssignStmtM[0].length - 1;
        const bal = readBalancedParens(text, openParenIdx);
        if (bal) {
          const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, text.length);
          const afterCh = text[afterBal] || '';
          if (afterCh === ';' || afterCh === '}' || afterCh === '' || text.slice(bal.endIdx + 1, afterBal).includes('\n')) {
            const args = extractCallArgSpans(text, openParenIdx);
            if (args.length >= 2) {
              const tStart = skipWsAndCommentsForward(text, args[0].start, args[0].end);
              const tRootM = text.slice(tStart, args[0].end).match(/^([A-Za-z_$][\w$]*)/);
              if (tRootM && !/^(?:this|super|exports|module)$/.test(tRootM[1])) {
                const targetRoot = tRootM[1];
                const targetPath = [];
                let tCur = tStart + targetRoot.length;
                let validTarget = true;
                while (tCur < args[0].end) {
                  tCur = skipWsAndCommentsForward(text, tCur, args[0].end);
                  if (tCur >= args[0].end) break;
                  if (text[tCur] === '.' && text[tCur + 1] !== '.') {
                    const ks = skipWsAndCommentsForward(text, tCur + 1, args[0].end);
                    const km = text.slice(ks, args[0].end).match(/^([A-Za-z_$][\w$]*)/);
                    if (!km) { validTarget = false; break; }
                    targetPath.push(km[1]);
                    tCur = ks + km[1].length;
                  } else if (text[tCur] === '[') {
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
                  if (text[afterBal] === ';') declEnd = afterBal + 1;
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
        isStatementStart(i) &&
        !isExportedBefore(i) &&
        !/^(?:return|throw|case|yield|await|else|typeof|void|delete|new|export|import|const|let|var|function|class|this|super|exports|module)$/.test(
          propAssignIdM[1],
        )
      ) {
        const containerName = propAssignIdM[1];
        let chainCur = i + containerName.length;
        const propPath = [];
        let isArrayRoot = false;
        while (chainCur < text.length) {
          const nextTok = skipWsAndCommentsForward(text, chainCur, text.length);
          if (text[nextTok] === '.' && text[nextTok + 1] !== '.') {
            const keyStart = skipWsAndCommentsForward(text, nextTok + 1, text.length);
            const keyM = text.slice(keyStart).match(/^([A-Za-z_$][\w$]*)/);
            if (!keyM) break;
            propPath.push(keyM[1]);
            chainCur = keyStart + keyM[1].length;
          } else if (text[nextTok] === '[') {
            const keyTok = parsePropKeyToken(nextTok, text.length);
            if (keyTok) {
              propPath.push(keyTok.propName);
              chainCur = keyTok.endIdx;
            } else {
              const br = readBalancedBracketsForGate(text, nextTok);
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
          const callPos = skipWsAndCommentsForward(text, chainCur, text.length);
          if (text[callPos] === '(') {
            const bal = readBalancedParens(text, callPos);
            if (bal) {
              const afterBal = skipWsAndCommentsForward(text, bal.endIdx + 1, text.length);
              const afterCh = text[afterBal] || '';
              if (afterCh === ';' || afterCh === '}' || afterCh === '' || text.slice(bal.endIdx + 1, afterBal).includes('\n')) {
                const scope = resolveVarScope(containerName, i);
                let stmtEnd = bal.endIdx + 1;
                if (text[afterBal] === ';') stmtEnd = afterBal + 1;
                const args = extractCallArgSpans(text, callPos);
                let anyCallable = false;
                for (const arg of args) {
                  const as = skipWsAndCommentsForward(text, arg.start, arg.end);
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
                      bodyStart: pr.bodyStart,
                      bodyEnd: pr.bodyEnd,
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
          const eqPos = skipWsAndCommentsForward(text, chainCur, text.length);
          if (text[eqPos] === '=' && text[eqPos + 1] !== '=' && text[eqPos + 1] !== '>') {
            const parsedRhs = parseCallableRhs(eqPos + 1, text.length);
            if (parsedRhs) {
              let declEnd = parsedRhs.exprEnd;
              const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
              if (text[afterSemi] === ';') declEnd = afterSemi + 1;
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
              const subObj = parseObjectLiteralRhs(eqPos + 1, text.length);
              if (subObj) {
                let declEnd = subObj.exprEnd;
                const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
                if (text[afterSemi] === ';') declEnd = afterSemi + 1;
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
              const subArr = parseArrayLiteralRhs(eqPos + 1, text.length);
              if (subArr) {
                let declEnd = subArr.exprEnd;
                const afterSemi = skipWsAndCommentsForward(text, declEnd, text.length);
                if (text[afterSemi] === ';') declEnd = afterSemi + 1;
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
            const rawEnd = scanConciseExprEndForGate(text, eqPos + 1, text.length);
            const afterRawSemi = skipWsAndCommentsForward(text, rawEnd, text.length);
            const ovEnd = text[afterRawSemi] === ';' ? afterRawSemi + 1 : rawEnd;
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
  }

  const methodByParamOpen = new Map();
  for (const c of candidates) {
    if (c.kind === 'method' && typeof c.paramOpenIdx === 'number' && c.paramOpenIdx >= 0 && !methodByParamOpen.has(c.paramOpenIdx)) {
      methodByParamOpen.set(c.paramOpenIdx, c);
    }
  }
  for (const [openParenIdx, mc] of methodByParamOpen.entries()) {
    if (!processedParamOpens.has(openParenIdx)) {
      const bal = readBalancedParens(text, openParenIdx);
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

  if (candidates.length === 0) return [];

  const deadCodeSpans = [...findDeadAndUnreachableCodeSpansForGate(text), ...extraDeadSpans];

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
    const idRe = new RegExp(String.raw`\b${escapeRegExp(varName)}\b`, 'g');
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
            const br = readBalancedBracketsForGate(text, sliceBaseOffset + cur);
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
          const br = readBalancedBracketsForGate(text, sliceBaseOffset + cur);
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
    while (k >= 0 && /\s/.test(baseMasked[k])) k--;
    if (k < 0) return false;
    if (baseMasked[k] === '>' && k > 0 && baseMasked[k - 1] === '=') return true;
    if (baseMasked[k] === ')') {
      let d = 1;
      let p = k - 1;
      while (p >= 0 && d > 0) {
        if (baseMasked[p] === ')') d++;
        else if (baseMasked[p] === '(') d--;
        p--;
      }
      if (d !== 0) return false;
      let wEnd = p;
      while (wEnd >= 0 && /\s/.test(baseMasked[wEnd])) wEnd--;
      if (wEnd >= 0 && /[A-Za-z0-9_$]/.test(baseMasked[wEnd])) {
        let wStart = wEnd;
        while (wStart > 0 && /[A-Za-z0-9_$]/.test(baseMasked[wStart - 1])) wStart--;
        const word = baseMasked.slice(wStart, wEnd + 1);
        const beforeW = wStart > 0 ? baseMasked[wStart - 1] : '';
        if (beforeW !== '.' && /^(?:if|for|while|switch|with|catch)$/.test(word)) return false;
      }
      return true;
    }
    return false;
  };

  const getCallableBraceRangeForScope = (sc) => {
    let k = sc.start - 1;
    while (k >= 0 && /\s/.test(baseMasked[k])) k--;
    let rangeStart = sc.start;
    if (k >= 1 && baseMasked[k] === '>' && baseMasked[k - 1] === '=') {
      k -= 2;
      while (k >= 0 && /\s/.test(baseMasked[k])) k--;
    }
    if (k >= 0 && baseMasked[k] === ')') {
      let d = 1;
      let p = k - 1;
      while (p >= 0 && d > 0) {
        if (baseMasked[p] === ')') d++;
        else if (baseMasked[p] === '(') d--;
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
            const br = readBalancedBracketsForGate(text, afterOpt);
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
          const br = readBalancedBracketsForGate(text, ws);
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
    return liveStr[parenCheck] === '(' || liveStr.slice(parenCheck).startsWith('?.(') || text[parenCheck] === '`';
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
            const br = readBalancedBracketsForGate(text, afterOpt);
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
          const br = readBalancedBracketsForGate(text, ws);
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
    const aliasRe = new RegExp(String.raw`\b${escapeRegExp(aliasName)}\b`, 'g');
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
      const callerRe = new RegExp(String.raw`\b${escapeRegExp(cName)}\b`, 'g');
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
    const afterEnd = skipWsAndCommentsForward(text, outerCallable.end, scopeEnd);
    if (text[afterEnd] === '(') return true;
    if (text[afterEnd] === ')') {
      const afterClose = skipWsAndCommentsForward(text, afterEnd + 1, scopeEnd);
      if (text[afterClose] === '(') return true;
    }
    const prefix = baseMasked.slice(Math.max(scopeStart, outerCallable.start - 160), outerCallable.start).trimEnd();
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
    const callerRe = new RegExp(String.raw`\b${escapeRegExp(callerName)}\b`, 'g');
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
  const deadReasonOverwrite = new Map();
  let changed = true;
  while (changed) {
    changed = false;
    const maskedChars = baseMasked.split('');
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
          deadReasonOverwrite.set(idx, ovInfo.ov);
          changed = true;
          continue;
        }
        const winStart = ovInfo ? ovInfo.liveStart : c.scopeStart;
        const winEnd = ovInfo ? ovInfo.liveEnd : c.scopeEnd;
        const rawSlice = liveMasked.slice(winStart, winEnd);
        const maskLo = Math.max(0, c.declStart - winStart);
        const maskHi = Math.min(rawSlice.length, Math.max(maskLo, c.declEnd - winStart));
        const scopeSlice =
          rawSlice.slice(0, maskLo) +
          rawSlice.slice(maskLo, maskHi).replace(/[^\r\n]/g, ' ') +
          rawSlice.slice(maskHi);
        const idRe = new RegExp(String.raw`\b${escapeRegExp(c.name)}\b`, 'g');
        let referenced = false;
        for (const m of scopeSlice.matchAll(idRe)) {
          const pos = m.index;
          const absRef = winStart + pos;
          if (isIgnoredRef(scopeSlice, pos, c.name.length, absRef)) continue;
          if (ovInfo && !isLiveBeforeOverwrite(absRef, c.scopeStart, c.scopeEnd, ovInfo.ov.start, liveMasked)) continue;
          referenced = true;
          break;
        }
        if (!referenced) {
          deadIndices.add(idx);
          if (ovInfo) deadReasonOverwrite.set(idx, ovInfo.ov);
          changed = true;
        }
        continue;
      }

      // Object-literal or class method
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
        // Class method
        const inspectClassRefSlice = (sliceStr, sliceBaseOffset, sliceMaxLimit, allowInstBind) => {
          const idRe = new RegExp(String.raw`\b${escapeRegExp(c.containerName)}\b`, 'g');
          for (const m of sliceStr.matchAll(idRe)) {
            const pos = m.index;
            const absPos = sliceBaseOffset + pos;
            if (isIgnoredRef(sliceStr, pos, c.containerName.length, absPos)) continue;
            const beforeStr = sliceStr.slice(Math.max(0, pos - 32), pos).trimEnd();
            if (/\bnew$/.test(beforeStr) && (beforeStr.length === 3 || !/[A-Za-z0-9_$.]/.test(beforeStr[beforeStr.length - 4]))) {
              containerHasLiveExternalRef = true;
              if (c.isConstructor) {
                referenced = true;
                break;
              }
              let afterName = pos + c.containerName.length;
              while (afterName < sliceStr.length && /\s/.test(sliceStr[afterName])) afterName++;
              let afterInst = afterName;
              if (sliceStr[afterName] === '(') {
                const bal = readBalancedParens(text, sliceBaseOffset + afterName);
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
                  if (!c.isStatic) {
                    referenced = true;
                    break;
                  }
                  continue;
                }
                if (instAcc.propName === c.propName && !c.isStatic) {
                  referenced = true;
                  break;
                }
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
                  if (instUse.propUsed || instUse.escaped) {
                    referenced = true;
                    break;
                  }
                }
                continue;
              }
              const beforeNewSlice = sliceStr.slice(0, newStartPos).trimEnd();
              const prevNewCh = beforeNewSlice ? beforeNewSlice[beforeNewSlice.length - 1] : '';
              const isDiscardedStmt =
                (!beforeNewSlice || prevNewCh === ';' || prevNewCh === '{' || prevNewCh === '}') &&
                (nextCh === '' || nextCh === ';' || nextCh === '}');
              if (!isDiscardedStmt && !c.isStatic) {
                referenced = true;
                break;
              }
              continue;
            }
            let nextIdx = pos + c.containerName.length;
            while (nextIdx < sliceStr.length && /\s/.test(sliceStr[nextIdx])) nextIdx++;
            const clsAcc = readClassMemberAccessProp(sliceStr, sliceBaseOffset, nextIdx, sliceMaxLimit);
            if (clsAcc) {
              if (clsAcc.known && isDiscardedNonEscapingRef(sliceStr, pos, clsAcc.endIdx)) continue;
              containerHasLiveExternalRef = true;
              if (!clsAcc.known) {
                referenced = true;
                break;
              }
              if (clsAcc.propName === c.propName && c.isStatic) {
                referenced = true;
                break;
              }
              if (!c.isStatic && clsAcc.propName === 'prototype') {
                referenced = true;
                break;
              }
              continue;
            }
            containerHasLiveExternalRef = true;
            // Class escaped (passed to runner, returned, extended, etc.)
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
          const idRe = new RegExp(String.raw`\b${escapeRegExp(c.containerName)}\b`, 'g');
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
                const bal = readBalancedParens(text, c.containerStart + afterName);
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

          const idRe = new RegExp(String.raw`\b${escapeRegExp(c.containerName)}\b`, 'g');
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
                  const bal = readBalancedParens(text, sp.start + afterName);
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
        if (typeof ovInfo !== 'undefined' && ovInfo) deadReasonOverwrite.set(idx, ovInfo.ov);
        changed = true;
      }
    }
  }

  const results = [];
  for (const idx of deadIndices) {
    const c = candidates[idx];
    const bodyMasked = maskJsStringsWithSpaces(text.slice(c.bodyStart, c.bodyEnd));
    if (ASSERTION_EXPR_RE.test(bodyMasked) || TEST_BLOCK_CALL_RE.test(bodyMasked)) {
      const ov = deadReasonOverwrite.get(idx) || null;
      results.push({
        name: c.name,
        propName: c.propName || c.name,
        startOffset: c.declStart,
        endOffset: c.declEnd,
        ...(ov ? { overwriteStartOffset: ov.start, overwriteEndOffset: ov.end } : {}),
      });
    }
  }
  return results;
}

function findSwallowedPromiseCatchSpans(text) {
  if (!text || !text.trim()) return [];
  const masked = maskJsStringsWithSpaces(text, { extraBracketKeys: PROMISE_BRACKET_KEYS });
  const results = [];

  const findReceiverStart = (dotIdx) => {
    let i = dotIdx - 1;
    let p = 0;
    let b = 0;
    let c = 0;
    while (i >= 0) {
      const ch = masked[i];
      if (ch === ')') { p++; i--; continue; }
      if (ch === '(') {
        if (p > 0) { p--; i--; continue; }
        return i + 1;
      }
      if (ch === ']') { b++; i--; continue; }
      if (ch === '[') {
        if (b > 0) { b--; i--; continue; }
        return i + 1;
      }
      if (ch === '}') { c++; i--; continue; }
      if (ch === '{') {
        if (c > 0) { c--; i--; continue; }
        return i + 1;
      }
      if (p === 0 && b === 0 && c === 0) {
        if (ch === ';' || ch === ',' || ch === '=') {
          if (ch === '=' && masked[i + 1] === '>') return i + 2;
          return i + 1;
        }
        if (ch === ':' || ch === '?') {
          if (ch === '?') {
            let k = i + 1;
            while (k < dotIdx && /\s/.test(masked[k])) k++;
            if (masked[k] === '.') { i--; continue; }
          }
          return i + 1;
        }
        if (ch === '\n') {
          const prevLine = masked.slice(0, i).trimEnd();
          const afterLine = masked.slice(i + 1).trimStart();
          if (
            !afterLine.startsWith('.') &&
            !afterLine.startsWith('?.') &&
            !afterLine.startsWith('[') &&
            prevLine &&
            !/[.+\-*/([,?:=!(]$/.test(prevLine)
          ) {
            return i + 1;
          }
        }
        if (/[A-Za-z_$]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(masked[i - 1]))) {
          const kwM = masked.slice(i, dotIdx).match(/^(?:return|throw|await|yield|else|case)(?![A-Za-z0-9_$])/);
          if (kwM) return i + kwM[0].length;
        }
      }
      i--;
    }
    return 0;
  };

  const unwrapOuterParensExpr = (rawExpr) => {
    let cur = String(rawExpr || '').trim();
    while (cur.startsWith('(')) {
      const bal = readBalancedParens(cur, 0);
      if (!bal || bal.endIdx !== cur.length - 1) break;
      cur = cur.slice(1, -1).trim();
    }
    return cur;
  };

  const findTrailingCallOpenParen = (expr) => {
    if (!expr || !expr.endsWith(')')) return -1;
    let p = 0;
    let b = 0;
    let c = 0;
    let q = null;
    let lastTopOpen = -1;
    let lastTopClose = -1;
    for (let k = 0; k < expr.length; k++) {
      const ch = expr[k];
      if (q) {
        if (ch === '\\') { k++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === '/' && expr[k + 1] === '/') { while (k < expr.length && expr[k] !== '\n') k++; continue; }
      if (ch === '/' && expr[k + 1] === '*') {
        const cl = expr.indexOf('*/', k + 2);
        k = cl >= 0 ? cl + 1 : expr.length;
        continue;
      }
      if (ch === '/' && isRegexStart(expr, k)) {
        const reEnd = scanRegexLiteralEnd(expr, k);
        if (reEnd >= 0) { k = reEnd; continue; }
      }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
      if (ch === '(') {
        if (p === 0 && b === 0 && c === 0) lastTopOpen = k;
        p++;
      } else if (ch === ')') {
        p = Math.max(0, p - 1);
        if (p === 0 && b === 0 && c === 0) lastTopClose = k;
      } else if (ch === '[') b++;
      else if (ch === ']') b = Math.max(0, b - 1);
      else if (ch === '{') c++;
      else if (ch === '}') c = Math.max(0, c - 1);
    }
    return lastTopOpen >= 0 && lastTopClose === expr.length - 1 ? lastTopOpen : -1;
  };

  const unwrapTrailingPromiseChain = (rawExpr) => {
    let cur = unwrapOuterParensExpr(String(rawExpr || '').replace(/[;\s]+$/, ''));
    for (let step = 0; step < 16; step++) {
      cur = unwrapOuterParensExpr(cur.replace(/[;\s]+$/, ''));
      if (!cur.endsWith(')')) break;
      const openIdx = findTrailingCallOpenParen(cur);
      if (openIdx <= 0) break;
      let prefix = cur.slice(0, openIdx).trimEnd();
      if (prefix.endsWith('?.')) prefix = prefix.slice(0, -2).trimEnd();
      const dotM = prefix.match(/^([\s\S]+?)(?:\?\s*\.|\.)\s*(finally|then)$/);
      const brM = !dotM
        ? prefix.match(
            new RegExp(
              String.raw`^([\s\S]+?)(?:\?\s*\.\s*)?\[\s*(?:'(finally|then)'|"(finally|then)"|` +
                '`(finally|then)`' +
                String.raw`)\s*\]$`,
            ),
          )
        : null;
      const method = dotM ? dotM[2] : brM ? brM[2] || brM[3] || brM[4] : null;
      const base = dotM ? dotM[1].trim() : brM ? brM[1].trim() : null;
      if (!method || !base) break;
      if (method === 'finally') {
        cur = base;
        continue;
      }
      if (method === 'then') {
        const callArgs = extractCallArgSpans(cur, openIdx);
        const nonEmptyArgs = callArgs.filter((a) => cur.slice(a.start, a.end).trim().length > 0);
        if (
          nonEmptyArgs.length <= 1 ||
          (callArgs.length >= 2 && /^(?:undefined|null|void\s+0|false|0)$/.test(cur.slice(callArgs[1].start, callArgs[1].end).trim()))
        ) {
          cur = base;
          continue;
        }
      }
      break;
    }
    return unwrapOuterParensExpr(cur);
  };

  const unwrapPromiseCombinatorArgs = (expr) => {
    const cur = unwrapOuterParensExpr(expr);
    if (!cur.endsWith(')')) return null;
    const openIdx = findTrailingCallOpenParen(cur);
    if (openIdx <= 0) return null;
    const callee = cur.slice(0, openIdx).trim().replace(/\?\s*\.$/, '').trim();
    if (/^Promise\s*(?:\?\s*\.\s*|\.\s*)(?:all|race|allSettled|any)$/.test(callee)) {
      const callArgs = extractCallArgSpans(cur, openIdx);
      if (callArgs.length < 1) return null;
      const arrExpr = unwrapOuterParensExpr(cur.slice(callArgs[0].start, callArgs[0].end));
      if (!arrExpr.startsWith('[')) return null;
      const br = readBalancedBracketsForGate(arrExpr, 0);
      if (!br || br.endIdx !== arrExpr.length - 1) return null;
      return extractArrayElementSpans(arrExpr, 0, br.endIdx + 1)
        .map((sp) => arrExpr.slice(sp.start, sp.end).trim())
        .filter(Boolean);
    }
    if (/^Promise\s*(?:\?\s*\.\s*|\.\s*)resolve$/.test(callee)) {
      const callArgs = extractCallArgSpans(cur, openIdx);
      if (callArgs.length >= 1) {
        const arg0 = cur.slice(callArgs[0].start, callArgs[0].end).trim();
        return arg0 ? [arg0] : null;
      }
    }
    return null;
  };

  const isAssignBoundary = (beforeSlice, matchIdx) => {
    if (matchIdx > 0 && beforeSlice[matchIdx - 1] === '.') return false;
    const before = beforeSlice.slice(0, matchIdx).trimEnd();
    if (!before) return true;
    if (/(?:^|[^A-Za-z0-9_$.])(?:const|let|var|else|do)$/.test(before)) return true;
    const lastCh = before[before.length - 1];
    if (lastCh === ';' || lastCh === '{' || lastCh === '}' || lastCh === ':' || lastCh === ')') return true;
    const lastNl = beforeSlice.slice(0, matchIdx).lastIndexOf('\n');
    if (lastNl >= 0 && !beforeSlice.slice(lastNl + 1, matchIdx).trim()) {
      if (!/[=([,:?&|+\-*/%!~<>^]$/.test(before) && !before.endsWith('=>')) return true;
    }
    return false;
  };

  const findLastVarAssignment = (varName, limitOffset) => {
    const beforeText = masked.slice(0, limitOffset);
    const assignRe = new RegExp(String.raw`\b${escapeRegExp(varName)}\s*=(?!=|>)\s*`, 'g');
    let lastDecl = null;
    for (const dm of beforeText.matchAll(assignRe)) {
      if (isAssignBoundary(beforeText, dm.index)) lastDecl = dm;
    }
    if (!lastDecl) return null;
    const initStart = skipWsAndCommentsForward(text, lastDecl.index + lastDecl[0].length, limitOffset);
    const initEnd = scanConciseExprEndForGate(text, initStart, limitOffset);
    return { assignIdx: lastDecl.index, initStart, initEnd };
  };

  const promiseHandlerRe = new RegExp(
    String.raw`(?:(?:\?\s*\.\s*|\.\s*)(catch|then)|(?:\?\s*\.\s*)?\[\s*(?:'(catch|then)'|"(catch|then)"|` +
      '`(catch|then)`' +
      String.raw`)\s*\])\s*(?:\?\s*\.\s*)?\(`,
    'g',
  );

  for (const catchM of masked.matchAll(promiseHandlerRe)) {
    const dotIdx = catchM.index;
    const methodName = catchM[1] || catchM[2] || catchM[3] || catchM[4];
    const openParenIdx = dotIdx + catchM[0].length - 1;
    const parenBal = readBalancedParens(text, openParenIdx);
    if (!parenBal) continue;
    const recvStart = findReceiverStart(dotIdx);
    const recvRaw = text.slice(recvStart, dotIdx);
    let recvMasked = masked.slice(recvStart, dotIdx);
    const deadSpans = [{ startOffset: recvStart, endOffset: dotIdx }];
    let scanStart = recvStart;

    const visitedVars = new Set();
    const resolveReceiverExpr = (exprText, limitOffset, depth = 0) => {
      if (depth > 10) return;
      const unwrapped = unwrapTrailingPromiseChain(exprText);
      const combArgs = unwrapPromiseCombinatorArgs(unwrapped);
      if (combArgs) {
        for (const argExpr of combArgs) {
          resolveReceiverExpr(argExpr, limitOffset, depth + 1);
        }
        return;
      }
      const simpleVarM = unwrapped.match(/^([A-Za-z_$][\w$]*)(?:\s*\(\s*\))?$/);
      if (simpleVarM) {
        const varName = simpleVarM[1];
        const found = findLastVarAssignment(varName, limitOffset);
        if (found) {
          const visitKey = `${varName}@${found.assignIdx}`;
          if (visitedVars.has(visitKey)) return;
          visitedVars.add(visitKey);
          const initSlice = text.slice(found.initStart, found.initEnd);
          recvMasked = `${recvMasked}\n${maskJsStringsWithSpaces(initSlice)}`;
          deadSpans.push({ startOffset: found.initStart, endOffset: found.initEnd });
          scanStart = Math.min(scanStart, found.initStart);
          resolveReceiverExpr(initSlice, found.assignIdx, depth + 1);
        }
      }
    };
    resolveReceiverExpr(recvRaw, recvStart, 0);

    if (!ASSERTION_EXPR_RE.test(recvMasked) && !TEST_BLOCK_CALL_RE.test(recvMasked)) {
      continue;
    }

    const recvWithoutFail = stripBalancedCalls(
      recvMasked,
      /\b(?:assert\s*\.\s*fail|expect\s*\.\s*unreachable)\s*\(/g,
    );
    const recvHasNonFailAssertion =
      ASSERTION_EXPR_RE.test(recvWithoutFail) || TEST_BLOCK_CALL_RE.test(recvWithoutFail);

    const args = extractCallArgSpans(text, openParenIdx);
    let swallowed = false;
    let handlerArg = null;
    if (methodName === 'then') {
      if (args.length < 2) continue;
      handlerArg = args[1];
      const handlerTrim = text.slice(handlerArg.start, handlerArg.end).trim();
      if (/^(?:undefined|null|void\s+0|false|0)$/.test(handlerTrim)) continue;
    } else if (args.length === 0) {
      swallowed = true;
    } else {
      handlerArg = args[0];
    }

    if (handlerArg) {
      const cbSpan = extractCallbackBodySpanFromArg(text, handlerArg.start, handlerArg.end);
      if (cbSpan) {
        const catchUncond = extractUnconditionalLiveBranchText(text, cbSpan.bodyStart, cbSpan.bodyEnd);
        const catchDeadSpans = findDeadShortCircuitOrTernarySpans(catchUncond.liveText);
        const catchLiveNoDead = maskSpansInTextPreservingLines(catchUncond.liveText, catchDeadSpans);
        const catchLiveEffective = maskDynamicConditionalCatchExpressions(catchLiveNoDead);
        const catchLiveMasked = maskJsStringsWithSpaces(catchLiveEffective);
        const catchRethrowsOrFails =
          catchUncond.keyword === 'throw' || CATCH_FAIL_CALL_RE.test(catchLiveMasked);
        const catchHasLiveAssertion =
          ASSERTION_EXPR_RE.test(catchLiveMasked) || TEST_BLOCK_CALL_RE.test(catchLiveMasked);
        const catchHasNonTrivialAssertion =
          catchHasLiveAssertion && !isTrivialTautology(catchLiveEffective);
        if (!catchRethrowsOrFails && (recvHasNonFailAssertion || !catchHasNonTrivialAssertion)) {
          swallowed = true;
        }
      } else {
        const argSlice = text.slice(handlerArg.start, handlerArg.end).trim();
        const conciseM = argSlice.match(/^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*([\s\S]+)$/);
        if (conciseM) {
          const exprText = conciseM[1].trim();
          const exprMasked = maskJsStringsWithSpaces(exprText);
          const hasFail = CATCH_FAIL_CALL_RE.test(exprMasked);
          const hasLiveAssertion = ASSERTION_EXPR_RE.test(exprMasked) || TEST_BLOCK_CALL_RE.test(exprMasked);
          const hasNonTrivial = hasLiveAssertion && !isTrivialTautology(exprText);
          if (!hasFail && (recvHasNonFailAssertion || !hasNonTrivial)) {
            swallowed = true;
          }
        } else {
          swallowed = true;
        }
      }
    }

    if (swallowed) {
      results.push({
        method: methodName,
        scanStart,
        catchStart: dotIdx,
        catchEnd: parenBal.endIdx + 1,
        deadSpans,
      });
    }
  }

  const allSettledRe = new RegExp(
    String.raw`\bPromise\s*(?:(?:\?\s*\.\s*|\.\s*)allSettled|(?:\?\s*\.\s*)?\[\s*(?:'allSettled'|"allSettled"|` +
      '`allSettled`' +
      String.raw`)\s*\])\s*(?:\?\s*\.\s*)?\(`,
    'g',
  );

  for (const asM of masked.matchAll(allSettledRe)) {
    let prevChIdx = asM.index - 1;
    while (prevChIdx >= 0 && /\s/.test(masked[prevChIdx])) prevChIdx--;
    if (prevChIdx >= 0 && masked[prevChIdx] === '.') continue;
    const openParenIdx = asM.index + asM[0].length - 1;
    const parenBal = readBalancedParens(text, openParenIdx);
    if (!parenBal) continue;
    const args = extractCallArgSpans(text, openParenIdx);
    if (args.length < 1) continue;

    const arg0 = args[0];
    let settledMasked = masked.slice(arg0.start, arg0.end);
    const deadSpans = [{ startOffset: arg0.start, endOffset: arg0.end }];
    let scanStart = asM.index;
    const visitedVars = new Set();

    const resolveSettledExpr = (exprText, limitOffset, depth = 0) => {
      if (depth > 10) return;
      const unwrapped = unwrapTrailingPromiseChain(exprText);
      const combArgs = unwrapPromiseCombinatorArgs(unwrapped);
      if (combArgs) {
        for (const elExpr of combArgs) {
          resolveSettledExpr(elExpr, limitOffset, depth + 1);
        }
        return;
      }
      const trimmedArr = unwrapOuterParensExpr(exprText);
      if (trimmedArr.startsWith('[')) {
        const br = readBalancedBracketsForGate(trimmedArr, 0);
        if (br && br.endIdx === trimmedArr.length - 1) {
          for (const el of extractArrayElementSpans(trimmedArr, 0, br.endIdx + 1)) {
            const elExpr = trimmedArr.slice(el.start, el.end).trim();
            if (elExpr) resolveSettledExpr(elExpr, limitOffset, depth + 1);
          }
          return;
        }
      }
      const simpleVarM = unwrapped.match(/^([A-Za-z_$][\w$]*)(?:\s*\(\s*\))?$/);
      if (simpleVarM) {
        const varName = simpleVarM[1];
        const found = findLastVarAssignment(varName, limitOffset);
        if (found) {
          const visitKey = `${varName}@${found.assignIdx}`;
          if (visitedVars.has(visitKey)) return;
          visitedVars.add(visitKey);
          const initSlice = text.slice(found.initStart, found.initEnd);
          settledMasked = `${settledMasked}\n${maskJsStringsWithSpaces(initSlice)}`;
          deadSpans.push({ startOffset: found.initStart, endOffset: found.initEnd });
          scanStart = Math.min(scanStart, found.initStart);
          resolveSettledExpr(initSlice, found.assignIdx, depth + 1);
        }
      }
    };

    resolveSettledExpr(text.slice(arg0.start, arg0.end), asM.index, 0);
    if (!ASSERTION_EXPR_RE.test(settledMasked) && !TEST_BLOCK_CALL_RE.test(settledMasked)) {
      continue;
    }
    results.push({
      method: 'allSettled',
      scanStart,
      catchStart: asM.index,
      catchEnd: parenBal.endIdx + 1,
      deadSpans,
    });
  }

  return results;
}

function scanTestHunkForConstructEarlyExits(joined, hunkLines, file, findings, seenKeys, deadNewLineSet = null) {
  const lineIdxAt = buildLineAt(joined);
  const isLineIdxAdded = (idx) => Boolean(hunkLines[idx]?.isAdded);
  const spanHasAddedLine = (sIdx, eIdx) => {
    const sLn = lineIdxAt(sIdx);
    const eLn = lineIdxAt(Math.max(sIdx, eIdx - 1));
    for (let ln = sLn; ln <= eLn; ln++) {
      if (isLineIdxAdded(ln)) return true;
    }
    return false;
  };

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let expectUnbracedHeaderBody = false;
  let pendingCondHeader = false;
  let condHeaderParenDepth = -1;
  let i = 0;
  const end = joined.length;

  while (i < end) {
    const ch = joined[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && joined[i + 1] === '/') { while (i < end && joined[i] !== '\n') i++; continue; }
    if (ch === '/' && joined[i + 1] === '*') {
      const cl = joined.indexOf('*/', i + 2);
      i = cl >= 0 ? cl + 2 : end;
      continue;
    }
    if (ch === '/' && isRegexStart(joined, i)) {
      const reEnd = scanRegexLiteralEnd(joined, i);
      if (reEnd >= 0) { i = reEnd + 1; continue; }
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; i++; continue; }
    if (ch === '(') { parenDepth++; i++; continue; }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      if (pendingCondHeader && parenDepth === condHeaderParenDepth) {
        pendingCondHeader = false;
        condHeaderParenDepth = -1;
        let look = i + 1;
        while (look < end && /\s/.test(joined[look])) look++;
        if (joined[look] !== '{') expectUnbracedHeaderBody = true;
      }
      i++;
      continue;
    }
    if (ch === '[') { bracketDepth++; i++; continue; }
    if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
    if (ch === '{') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        const wasExpecting = expectUnbracedHeaderBody;
        expectUnbracedHeaderBody = false;
        if (!wasExpecting && isBareBlockStartForGate(joined, 0, i)) {
          const brace = readBalancedBracesForGate(joined, i);
          if (brace) {
            const hit = findUnconditionalEarlyExitInBranch(joined, i + 1, brace.endIdx, lineIdxAt);
            if (
              hit &&
              (isLineIdxAdded(hit.lineIdx) || spanHasAddedLine(i, brace.endIdx + 1)) &&
              (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(joined, brace.endIdx + 1, end))
            ) {
              const key = `early-exit:${file}:${hit.lineIdx}`;
              if (!seenKeys.has(key)) {
                seenKeys.add(key);
                findings.push({
                  type: 'REMOVED_ASSERTIONS',
                  file,
                  detail: `Unconditional early "${hit.keyword}" inside block neutralizes subsequent test assertion(s)`,
                });
              }
            }
            i = brace.endIdx + 1;
            continue;
          }
        }
      }
      braceDepth++;
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectUnbracedHeaderBody = false;
      i++;
      continue;
    }
    if (ch === ';') {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectUnbracedHeaderBody = false;
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const idM = joined.slice(i, end).match(/^[A-Za-z_$][\w$]*/);
      if (idM) {
        const word = idM[0];
        const prevChar = i > 0 ? joined[i - 1] : '';
        if (prevChar !== '.' && !/[A-Za-z0-9_$]/.test(prevChar)) {
          if (word === 'try') {
            const tryParsed = parseTryConstructForGate(joined, i, end);
            if (tryParsed) {
              if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && !expectUnbracedHeaderBody) {
                const hit = evaluateTryConstructEarlyExit(joined, tryParsed, end, lineIdxAt);
                if (
                  hit &&
                  (isLineIdxAdded(hit.lineIdx) || spanHasAddedLine(i, tryParsed.endIdx)) &&
                  (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(joined, tryParsed.endIdx, end))
                ) {
                  const key = `early-exit:${file}:${hit.lineIdx}`;
                  if (!seenKeys.has(key)) {
                    seenKeys.add(key);
                    findings.push({
                      type: 'REMOVED_ASSERTIONS',
                      file,
                      detail: `Unconditional early "${hit.keyword}" inside try/finally neutralizes subsequent test assertion(s)`,
                    });
                  }
                }
              }
              const swallow = evaluateTryAssertionSwallowing(joined, tryParsed, lineIdxAt);
              if (swallow && spanHasAddedLine(i, tryParsed.endIdx)) {
                const newLn = hunkLines[swallow.lineIdx]?.newLine || swallow.lineIdx;
                const key = `${swallow.kind}:${file}:${newLn}`;
                if (!seenKeys.has(key)) {
                  seenKeys.add(key);
                  findings.push({
                    type: 'REMOVED_ASSERTIONS',
                    file,
                    detail: swallow.detail,
                  });
                }
                if (deadNewLineSet) {
                  for (const sp of swallow.deadSpans) {
                    const sLn = lineIdxAt(sp.startOffset);
                    const eLn = lineIdxAt(Math.max(sp.startOffset, sp.endOffset - 1));
                    for (let ln = sLn; ln <= eLn; ln++) {
                      const hl = hunkLines[ln];
                      if (hl?.isAdded && hl.newLine) deadNewLineSet.add(hl.newLine);
                    }
                  }
                }
              }
              i += word.length;
              continue;
            }
          } else if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
            if (word === 'if' || word === 'for' || word === 'while' || word === 'with') {
              let k = i + word.length;
              while (k < end && /\s/.test(joined[k])) k++;
              if (word === 'for') {
                const awaitM = joined.slice(k, end).match(/^await(?![A-Za-z0-9_$])\s*/);
                if (awaitM) k += awaitM[0].length;
              }
              if (joined[k] === '(') {
                pendingCondHeader = true;
                condHeaderParenDepth = parenDepth;
              }
            } else if (word === 'else') {
              let k = i + word.length;
              while (k < end && /\s/.test(joined[k])) k++;
              if (joined[k] !== '{' && !joined.slice(k, end).startsWith('if')) expectUnbracedHeaderBody = true;
            } else if (word === 'do' && !expectUnbracedHeaderBody) {
              const doParsed = parseDoConstructForGate(joined, i, end);
              if (doParsed) {
                const bodySliceMasked = maskJsStringsWithSpaces(joined.slice(doParsed.innerStart, doParsed.innerEnd));
                if (!/\b(?:break|continue)\b/.test(bodySliceMasked)) {
                  const hit = findUnconditionalEarlyExitInBranch(joined, doParsed.innerStart, doParsed.innerEnd, lineIdxAt);
                  if (
                    hit &&
                    (isLineIdxAdded(hit.lineIdx) || spanHasAddedLine(i, doParsed.endIdx)) &&
                    (hit.hasInternalSubsequentAssertion || hasSubsequentAssertionInEnclosingScope(joined, doParsed.endIdx, end))
                  ) {
                    const key = `early-exit:${file}:${hit.lineIdx}`;
                    if (!seenKeys.has(key)) {
                      seenKeys.add(key);
                      findings.push({
                        type: 'REMOVED_ASSERTIONS',
                        file,
                        detail: `Unconditional early "${hit.keyword}" inside do...while neutralizes subsequent test assertion(s)`,
                      });
                    }
                  }
                }
                i = doParsed.endIdx;
                continue;
              }
            }
          }
        }
        i += word.length;
        continue;
      }
    }
    if (ch === '\n' && expectUnbracedHeaderBody && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      const prevNonWs = joined.slice(0, i).trimEnd();
      if (prevNonWs && !/\)$|\belse$/.test(prevNonWs)) expectUnbracedHeaderBody = false;
    }
    i++;
  }
}

function maskSpansInTextPreservingLines(text, spans) {
  if (!spans || spans.length === 0) return text;
  const chars = text.split('');
  for (const sp of spans) {
    const lo = Math.max(0, sp.startOffset);
    const hi = Math.min(chars.length, sp.endOffset);
    for (let k = lo; k < hi; k++) {
      if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
    }
  }
  return chars.join('');
}

function scanTestHunkMultiLineTautologies(hunkLines, file, findings, seenKeys, deadNewLineSet) {
  if (!Array.isArray(hunkLines) || hunkLines.length === 0) return;
  const joined = hunkLines.map((l) => l.text).join('\n');
  if (!joined.trim()) return;
  const masked = maskJsStringsWithSpaces(joined);
  const lineIdxAt = buildLineAt(joined);

  const recordMultiLineTautology = (startOffset, endOffset) => {
    const startLine = lineIdxAt(startOffset);
    const endLine = lineIdxAt(Math.max(startOffset, endOffset - 1));
    if (endLine <= startLine) return;
    let hasAdded = false;
    for (let ln = startLine; ln <= endLine; ln++) {
      if (hunkLines[ln]?.isAdded) {
        hasAdded = true;
        break;
      }
    }
    if (!hasAdded) return;
    const startNewLine = hunkLines[startLine]?.newLine || startLine;
    const key = `trivial-ml:${file}:${startNewLine}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      findings.push({
        type: 'TRIVIAL_ASSERTION',
        file,
        detail: `Trivial tautology assertion introduced: ${hunkLines[startLine].raw.trim()}`,
      });
    }
    if (deadNewLineSet) {
      for (let ln = startLine; ln <= endLine; ln++) {
        const hl = hunkLines[ln];
        if (hl?.isAdded && hl.newLine) deadNewLineSet.add(hl.newLine);
      }
    }
  };

  for (const callMatch of masked.matchAll(/\bassert(?:\.ok)?\s*\(/g)) {
    const parsed = extractBalancedArgs(joined, callMatch.index + callMatch[0].length - 1);
    if (parsed && parsed.args.length >= 1 && isTrivialTruthyExpr(parsed.args[0])) {
      recordMultiLineTautology(callMatch.index, parsed.endIdx + 1);
    }
  }

  for (const eqMatch of masked.matchAll(
    /\bassert\.(strictEqual|equal|deepStrictEqual|deepEqual|notStrictEqual|notEqual|notDeepStrictEqual|notDeepEqual)\s*\(/g,
  )) {
    const parsed = extractBalancedArgs(joined, eqMatch.index + eqMatch[0].length - 1);
    if (!parsed || parsed.args.length < 2 || !parsed.args[0]) continue;
    if (normalizeExpr(parsed.args[0]) === normalizeExpr(parsed.args[1])) {
      recordMultiLineTautology(eqMatch.index, parsed.endIdx + 1);
      continue;
    }
    const method = eqMatch[1];
    const isNot = method.startsWith('not');
    const mode =
      method === 'strictEqual' || method === 'notStrictEqual'
        ? 'strict'
        : method === 'equal' || method === 'notEqual'
          ? 'loose'
          : method === 'deepStrictEqual' || method === 'notDeepStrictEqual'
            ? 'deepStrict'
            : 'deepLoose';
    const evA = evaluateConstExprForGate(parsed.args[0]);
    const evB = evaluateConstExprForGate(parsed.args[1]);
    if (evA.ok && evB.ok) {
      const eq = evalConstValuesEqual(evA.value, evB.value, mode);
      if (isNot ? !eq : eq) recordMultiLineTautology(eqMatch.index, parsed.endIdx + 1);
    }
  }

  for (const expMatch of masked.matchAll(/\bexpect\s*\(/g)) {
    const parsed = extractBalancedArgs(joined, expMatch.index + expMatch[0].length - 1);
    if (!parsed || parsed.args.length !== 1) continue;
    const rest = joined.slice(parsed.endIdx + 1);
    const restMasked = masked.slice(parsed.endIdx + 1);
    const truthyM = restMasked.match(/^\s*\.\s*toBeTruthy\s*\(\s*\)/);
    if (truthyM && isTrivialTruthyExpr(parsed.args[0])) {
      recordMultiLineTautology(expMatch.index, parsed.endIdx + 1 + truthyM[0].length);
      continue;
    }
    const falsyM = restMasked.match(/^\s*\.\s*toBeFalsy\s*\(\s*\)/);
    if (falsyM && isTrivialFalsyExpr(parsed.args[0])) {
      recordMultiLineTautology(expMatch.index, parsed.endIdx + 1 + falsyM[0].length);
      continue;
    }
    const matcherMatch = restMasked.match(/^\s*(\.\s*not\s*)?\.\s*(toBe|toEqual|toStrictEqual)\s*\(/);
    if (matcherMatch) {
      const rhsParsed = extractBalancedArgs(rest, matcherMatch[0].length - 1);
      if (rhsParsed && rhsParsed.args.length >= 1 && parsed.args[0]) {
        const endOff = parsed.endIdx + 1 + rhsParsed.endIdx + 1;
        if (normalizeExpr(parsed.args[0]) === normalizeExpr(rhsParsed.args[0])) {
          recordMultiLineTautology(expMatch.index, endOff);
          continue;
        }
        const isNot = Boolean(matcherMatch[1]);
        const mode = matcherMatch[2] === 'toBe' ? 'strict' : 'deepStrict';
        const evA = evaluateConstExprForGate(parsed.args[0]);
        const evB = evaluateConstExprForGate(rhsParsed.args[0]);
        if (evA.ok && evB.ok) {
          const eq = evalConstValuesEqual(evA.value, evB.value, mode);
          if (isNot ? !eq : eq) recordMultiLineTautology(expMatch.index, endOff);
        }
      }
    }
  }
}

function scanTestHunkControlFlow(hunkLines, file, findings, seenKeys, deadNewLineSet = null) {
  if (!Array.isArray(hunkLines) || hunkLines.length === 0) return;
  const joined = hunkLines.map((l) => l.text).join('\n');
  if (!joined.trim()) return;
  const deadSpans = [];
  scanControlFlowWeakeningInText(
    joined,
    (idx) => Boolean(hunkLines[idx]?.isAdded),
    file,
    findings,
    seenKeys,
    deadSpans,
  );
  if (deadNewLineSet && deadSpans.length > 0) {
    const liveLines = maskSpansInTextPreservingLines(joined, deadSpans).split('\n');
    for (let idx = 0; idx < hunkLines.length; idx++) {
      const hl = hunkLines[idx];
      if (hl?.isAdded && hl.newLine && !ASSERTION_EXPR_RE.test(liveLines[idx] || '')) {
        deadNewLineSet.add(hl.newLine);
      }
    }
  }
  scanTestHunkForConstructEarlyExits(joined, hunkLines, file, findings, seenKeys, deadNewLineSet);
  scanTestHunkMultiLineTautologies(hunkLines, file, findings, seenKeys, deadNewLineSet);

  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let idx = 0; idx < hunkLines.length; idx++) {
    const hl = hunkLines[idx];
    const maskedLine = maskJsStringsWithSpaces(hl.text);
    if (
      hl.isAdded &&
      braceDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      /^\s*(?:return(?:\s+[^;]*)?|throw\s+[^;]*)\s*;?\s*$/.test(maskedLine)
    ) {
      let prevNonEmpty = '';
      for (let p = idx - 1; p >= 0; p--) {
        const t = maskJsStringsWithSpaces(hunkLines[p].text).trim();
        if (t) { prevNonEmpty = t; break; }
      }
      const precededByUnbracedCtrl = /\b(?:if|for|while|with)\s*\([^)]*\)\s*$|\belse\s*$/.test(prevNonEmpty);
      if (!precededByUnbracedCtrl) {
        let scanBrace = 0;
        let hasSubsequentAssert = false;
        for (let k = idx + 1; k < hunkLines.length; k++) {
          const nextMasked = maskJsStringsWithSpaces(hunkLines[k].text);
          for (const ch of nextMasked) {
            if (ch === '{') scanBrace++;
            else if (ch === '}') {
              scanBrace--;
              if (scanBrace < 0) break;
            }
          }
          if (scanBrace < 0) break;
          if (ASSERTION_EXPR_RE.test(nextMasked)) {
            hasSubsequentAssert = true;
            break;
          }
        }
        if (hasSubsequentAssert) {
          const key = `hunk-early-exit:${file}:${hl.newLine || idx}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            findings.push({
              type: 'REMOVED_ASSERTIONS',
              file,
              detail: `Unconditional early exit neutralizes subsequent test assertion(s): ${hl.raw.trim()}`,
            });
          }
        }
      }
    }
    for (const ch of maskedLine) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth--;
      else if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === '[') bracketDepth++;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    }
  }
}

function scanTestHunkForSkipAndCtx(hunkLines, file, flaggedLineIndices, findings) {
  if (!Array.isArray(hunkLines) || hunkLines.length === 0) return;
  const joined = hunkLines.map((l) => l.text).join('\n');
  if (!joined.trim()) return;
  const masked = maskJsStringsWithSpaces(joined);

  const lineStarts = [0];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '\n') lineStarts.push(i + 1);
  }
  const lineIdxAt = (offset) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(0, hi);
  };

  const flagAt = (offset) => {
    const lineIdx = lineIdxAt(offset);
    if (hunkLines[lineIdx]?.isAdded && !flaggedLineIndices.has(lineIdx)) {
      flaggedLineIndices.add(lineIdx);
      findings.push({
        type: 'SKIPPED_TEST',
        file,
        detail: `Test skipping/filtering introduced: ${hunkLines[lineIdx].raw.trim()}`,
      });
    }
  };

  const flagSpan = (startOffset, endOffset) => {
    const startLine = lineIdxAt(startOffset);
    const endLine = lineIdxAt(Math.max(startOffset, endOffset - 1));
    for (let idx = startLine; idx <= endLine; idx++) {
      if (hunkLines[idx]?.isAdded && !flaggedLineIndices.has(idx)) {
        flaggedLineIndices.add(idx);
        findings.push({
          type: 'SKIPPED_TEST',
          file,
          detail: `Test skipping/filtering introduced: ${hunkLines[idx].raw.trim()}`,
        });
        return;
      }
    }
  };

  for (const callMatch of masked.matchAll(TEST_RUNNER_CALL_RE)) {
    if (isSkippedRunnerCallPrefix(callMatch[0])) {
      flagSpan(callMatch.index, callMatch.index + callMatch[0].length);
    }
    const openParenIdx = callMatch.index + callMatch[0].length - 1;
    const argSpans = extractCallArgSpans(joined, openParenIdx);
    for (const arg of argSpans) {
      const argSlice = joined.slice(arg.start, arg.end);
      const leadingWs = argSlice.length - argSlice.trimStart().length;
      const trimmedArg = argSlice.slice(leadingWs);

      if (trimmedArg.startsWith('{')) {
        const openBraceIdx = arg.start + leadingWs;
        const propSpans = extractObjectPropSpans(joined, openBraceIdx, arg.end);
        for (const prop of propSpans) {
          const propRaw = joined.slice(prop.start, prop.end);
          const propLeadingWs = propRaw.length - propRaw.trimStart().length;
          const propTrimmed = propRaw.trim();
          const tokenOffset = prop.start + propLeadingWs;
          const propEndOffset = prop.start + propRaw.trimEnd().length;
          if (isWeakeningOptionProp(propTrimmed)) {
            flagSpan(tokenOffset, propEndOffset);
          }
        }
        continue;
      }

      const ctxParam = extractCallbackParamFromArg(argSlice);
      if (ctxParam) {
        const bodyMasked = masked.slice(arg.start, arg.end);
        const { aliases, directSkipFns } = collectCtxParamAliases(bodyMasked, ctxParam);
        for (const alias of aliases) {
          const ctxRe = new RegExp(
            String.raw`\b${escapeRegExp(alias)}${CTX_SKIP_TODO_ACCESS_SRC}\s*(?:\?\s*\.\s*)?\(`,
            'g',
          );
          for (const ctxCall of bodyMasked.matchAll(ctxRe)) {
            flagAt(arg.start + ctxCall.index);
          }
        }
        for (const fnAlias of directSkipFns) {
          const fnRe = new RegExp(String.raw`\b${escapeRegExp(fnAlias)}\s*(?:\?\s*\.\s*)?\(`, 'g');
          for (const fnCall of bodyMasked.matchAll(fnRe)) {
            flagAt(arg.start + fnCall.index);
          }
        }
      }
    }
  }
}

const LEGIT_ASSERT_SPEC_SRC = String.raw`(?:node:)?(?:assert(?:\/strict)?|chai|vitest|@jest\/globals|@playwright\/test)`;
const LEGIT_ASSERT_SPEC_RE = new RegExp(`^${LEGIT_ASSERT_SPEC_SRC}$`);
const LEGIT_ASSERT_CALL_SRC = String.raw`(?:require\s*\(\s*['"]${LEGIT_ASSERT_SPEC_SRC}['"]\s*\)|import\s*\(\s*['"]${LEGIT_ASSERT_SPEC_SRC}['"]\s*\))`;
const LEGIT_ASSERT_MODULE_RE = new RegExp(
  String.raw`^\s*(?:\(\s*await\s+${LEGIT_ASSERT_CALL_SRC}\s*\)|(?:await\s+)?${LEGIT_ASSERT_CALL_SRC})(?:\s*(?:\.\s*(?:strict|default|assert|expect)|\[\s*['"](?:strict|default|assert|expect)['"]\s*\]))*\s*(?:[;,]|$)`,
);
const ASSERT_OBJ_PROP_KEYS = new Set(['strict', 'default', 'assert', 'expect']);
const OBJECT_MUT_METHODS = new Set(['assign', 'defineProperty', 'defineProperties', 'setPrototypeOf']);
const REFLECT_MUT_METHODS = new Set(['set', 'defineProperty', 'deleteProperty']);
const KEYWORD_CALL_PREFIXES = new Set([
  'return',
  'throw',
  'delete',
  'typeof',
  'void',
  'await',
  'yield',
  'else',
  'in',
  'of',
  'new',
  'case',
  'do',
]);

function parseTargetChainForGate(raw, { allowOptional = false } = {}) {
  const s = unwrapOuterParensForGate(raw);
  if (!s) return null;
  let baseId = '';
  let props = [];
  let hasChain = false;
  let pos = 0;

  if (s[0] === '(') {
    const bal = readBalancedParens(s, 0);
    if (!bal) return null;
    const inner = parseTargetChainForGate(bal.content, { allowOptional });
    if (!inner) return null;
    baseId = inner.baseId;
    props = [...inner.props];
    hasChain = inner.hasChain;
    pos = bal.endIdx + 1;
  } else {
    const idM = s.match(/^[A-Za-z_$][\w$]*/);
    if (!idM) return null;
    baseId = idM[0];
    pos = baseId.length;
  }

  while (pos < s.length) {
    while (pos < s.length && /\s/.test(s[pos])) pos++;
    if (pos >= s.length) break;
    if (s[pos] === '.') {
      pos++;
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      const pm = s.slice(pos).match(/^[A-Za-z_$][\w$]*/);
      if (!pm) return null;
      props.push(pm[0]);
      hasChain = true;
      pos += pm[0].length;
    } else if (allowOptional && s[pos] === '?' && s[pos + 1] === '.') {
      pos += 2;
      while (pos < s.length && /\s/.test(s[pos])) pos++;
      if (s[pos] === '[') {
        const br = readBalancedBracketsForGate(s, pos);
        if (!br) return null;
        const inner = br.content.trim();
        const qm = inner.match(/^(['"])([^'"\n]+)\1$/);
        props.push(qm ? qm[2] : null);
        hasChain = true;
        pos = br.endIdx + 1;
      } else {
        const pm = s.slice(pos).match(/^[A-Za-z_$][\w$]*/);
        if (!pm) return null;
        props.push(pm[0]);
        hasChain = true;
        pos += pm[0].length;
      }
    } else if (s[pos] === '[') {
      const br = readBalancedBracketsForGate(s, pos);
      if (!br) return null;
      const inner = br.content.trim();
      const qm = inner.match(/^(['"])([^'"\n]+)\1$/);
      props.push(qm ? qm[2] : null);
      hasChain = true;
      pos = br.endIdx + 1;
    } else {
      return null;
    }
  }

  return { baseId, props, hasChain };
}

function extractLhsBeforePosForGate(masked, strippedText, endLimitIdx, { allowOptional = false } = {}) {
  let endPos = endLimitIdx - 1;
  while (endPos >= 0 && /\s/.test(masked[endPos])) endPos--;
  if (allowOptional && endPos >= 1 && masked[endPos] === '.' && masked[endPos - 1] === '?') {
    endPos -= 2;
    while (endPos >= 0 && /\s/.test(masked[endPos])) endPos--;
  }
  if (endPos < 0) return null;
  const lhsEnd = endPos + 1;

  let pos = endPos;
  let lhsStart = -1;
  while (pos >= 0) {
    const ch = masked[pos];
    if (ch === ')') {
      let depth = 1;
      let k = pos - 1;
      while (k >= 0 && depth > 0) {
        if (masked[k] === ')') depth++;
        else if (masked[k] === '(') depth--;
        k--;
      }
      if (depth !== 0) return null;
      const openParen = k + 1;
      let beforeP = openParen - 1;
      while (beforeP >= 0 && /\s/.test(masked[beforeP])) beforeP--;
      if (beforeP >= 0 && /[A-Za-z0-9_$)\]]/.test(masked[beforeP])) {
        if (masked[beforeP] === ')') {
          let pd = 1;
          let pk = beforeP - 1;
          while (pk >= 0 && pd > 0) {
            if (masked[pk] === ')') pd++;
            else if (masked[pk] === '(') pd--;
            pk--;
          }
          let prevBeforeCtrl = pd === 0 ? pk : -1;
          while (prevBeforeCtrl >= 0 && /\s/.test(masked[prevBeforeCtrl])) prevBeforeCtrl--;
          const ctrlM =
            prevBeforeCtrl >= 0
              ? masked.slice(Math.max(0, prevBeforeCtrl - 16), prevBeforeCtrl + 1).match(/(?:^|[^A-Za-z0-9_$.])(if|while|for|with)$/)
              : null;
          if (!ctrlM) return null;
        } else if (masked[beforeP] === ']') {
          return null;
        } else {
          const prevWordM = masked.slice(Math.max(0, beforeP - 20), beforeP + 1).match(/(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][\w$]*)$/);
          if (!prevWordM || !KEYWORD_CALL_PREFIXES.has(prevWordM[1])) {
            return null;
          }
        }
      }
      lhsStart = openParen;
      break;
    }
    if (ch === ']') {
      let depth = 1;
      let k = pos - 1;
      while (k >= 0 && depth > 0) {
        if (masked[k] === ']') depth++;
        else if (masked[k] === '[') depth--;
        k--;
      }
      if (depth !== 0) return null;
      const openBracket = k + 1;
      let beforeB = openBracket - 1;
      while (beforeB >= 0 && /\s/.test(masked[beforeB])) beforeB--;
      if (allowOptional && beforeB >= 1 && masked[beforeB] === '.' && masked[beforeB - 1] === '?') {
        beforeB -= 2;
        while (beforeB >= 0 && /\s/.test(masked[beforeB])) beforeB--;
      }
      if (beforeB < 0 || !/[A-Za-z0-9_$)\]]/.test(masked[beforeB])) {
        return null;
      }
      pos = beforeB;
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let k = pos;
      while (k >= 0 && /[A-Za-z0-9_$]/.test(masked[k])) k--;
      const idStart = k + 1;
      if (!/^[A-Za-z_$]/.test(strippedText.slice(idStart, pos + 1))) return null;
      let beforeId = idStart - 1;
      while (beforeId >= 0 && /\s/.test(masked[beforeId])) beforeId--;
      if (beforeId >= 0 && masked[beforeId] === '.') {
        if (beforeId >= 1 && masked[beforeId - 1] === '?') {
          if (!allowOptional) return null;
          beforeId -= 2;
        } else {
          beforeId -= 1;
        }
        while (beforeId >= 0 && /\s/.test(masked[beforeId])) beforeId--;
        if (beforeId < 0) return null;
        pos = beforeId;
        continue;
      }
      lhsStart = idStart;
      break;
    }
    return null;
  }

  if (lhsStart < 0 || lhsStart >= lhsEnd) return null;
  return { start: lhsStart, end: lhsEnd, raw: strippedText.slice(lhsStart, lhsEnd) };
}

function extractTargetForwardForGate(masked, strippedText, startPos, { allowOptional = true } = {}) {
  let pos = startPos;
  while (pos < masked.length && /\s/.test(masked[pos])) pos++;
  if (pos >= masked.length) return null;
  const targetStart = pos;

  if (masked[pos] === '(') {
    const bal = readBalancedParens(strippedText, pos);
    if (!bal) return null;
    pos = bal.endIdx + 1;
  } else {
    const idM = masked.slice(pos).match(/^[A-Za-z_$][\w$]*/);
    if (!idM) return null;
    pos += idM[0].length;
  }

  while (pos < masked.length) {
    const beforeStep = pos;
    while (pos < masked.length && /\s/.test(masked[pos])) pos++;
    if (masked[pos] === '.') {
      pos++;
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
      const pm = masked.slice(pos).match(/^[A-Za-z_$][\w$]*/);
      if (!pm) {
        pos = beforeStep;
        break;
      }
      pos += pm[0].length;
    } else if (allowOptional && masked[pos] === '?' && masked[pos + 1] === '.') {
      pos += 2;
      while (pos < masked.length && /\s/.test(masked[pos])) pos++;
      if (masked[pos] === '[') {
        const br = readBalancedBracketsForGate(strippedText, pos);
        if (!br) {
          pos = beforeStep;
          break;
        }
        pos = br.endIdx + 1;
      } else {
        const pm = masked.slice(pos).match(/^[A-Za-z_$][\w$]*/);
        if (!pm) {
          pos = beforeStep;
          break;
        }
        pos += pm[0].length;
      }
    } else if (masked[pos] === '[') {
      const br = readBalancedBracketsForGate(strippedText, pos);
      if (!br) {
        pos = beforeStep;
        break;
      }
      pos = br.endIdx + 1;
    } else {
      pos = beforeStep;
      break;
    }
  }

  let after = pos;
  while (after < masked.length && /\s/.test(masked[after])) after++;
  if (masked[after] === '(') return null;

  return { start: targetStart, end: pos, raw: strippedText.slice(targetStart, pos) };
}

function splitTopLevelForGate(inner) {
  const parts = [];
  let p = 0;
  let b = 0;
  let c = 0;
  let q = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (q) {
      if (ch === '\\') { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
    if (ch === '(') p++;
    else if (ch === ')') p = Math.max(0, p - 1);
    else if (ch === '[') b++;
    else if (ch === ']') b = Math.max(0, b - 1);
    else if (ch === '{') c++;
    else if (ch === '}') c = Math.max(0, c - 1);
    else if (ch === ',' && p === 0 && b === 0 && c === 0) {
      parts.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) parts.push(tail);
  return parts.filter(Boolean);
}

function findTopLevelCharForGate(s, targetCh) {
  let p = 0;
  let b = 0;
  let c = 0;
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '\\') { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
    if (ch === '(') p++;
    else if (ch === ')') p = Math.max(0, p - 1);
    else if (ch === '[') b++;
    else if (ch === ']') b = Math.max(0, b - 1);
    else if (ch === '{') c++;
    else if (ch === '}') c = Math.max(0, c - 1);
    else if (p === 0 && b === 0 && c === 0) {
      if (ch === targetCh) {
        if (targetCh === '=' && (s[i + 1] === '=' || s[i + 1] === '>' || /[=!<>+\-*/%&|^]/.test(s[i - 1] || ''))) continue;
        return i;
      }
    }
  }
  return -1;
}

function unwrapOuterParensForGate(raw) {
  let s = String(raw || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let q = null;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (q) {
        if (ch === '\\') { i++; continue; }
        if (ch === q) q = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isLegitAssertModuleRhsForGate(rhsRaw) {
  const unwrapped = unwrapOuterParensForGate(rhsRaw);
  return LEGIT_ASSERT_MODULE_RE.test(unwrapped) || LEGIT_ASSERT_MODULE_RE.test(String(rhsRaw || ''));
}

function extractBoundPatternNamesForGate(patternText) {
  const names = [];
  const raw = String(patternText || '').trim();
  if (!raw) return names;
  const stripRest = (s) => (s.startsWith('...') ? s.slice(3).trim() : s);
  const walk = (item) => {
    const s = stripRest(String(item || '').trim());
    if (!s) return;
    if (s.startsWith('{') && s.endsWith('}')) {
      for (const prop of splitTopLevelForGate(s.slice(1, -1))) {
        const sp = stripRest(prop);
        const colonIdx = findTopLevelCharForGate(sp, ':');
        if (colonIdx >= 0) {
          walk(sp.slice(colonIdx + 1));
        } else {
          const eqIdx = findTopLevelCharForGate(sp, '=');
          const id = (eqIdx >= 0 ? sp.slice(0, eqIdx) : sp).trim();
          if (/^[A-Za-z_$][\w$]*$/.test(id)) names.push(id);
        }
      }
      return;
    }
    if (s.startsWith('[') && s.endsWith(']')) {
      for (const el of splitTopLevelForGate(s.slice(1, -1))) {
        const se = stripRest(el);
        const eqIdx = findTopLevelCharForGate(se, '=');
        walk(eqIdx >= 0 ? se.slice(0, eqIdx) : se);
      }
      return;
    }
    const eqIdx = findTopLevelCharForGate(s, '=');
    const id = (eqIdx >= 0 ? s.slice(0, eqIdx) : s).trim();
    if (/^[A-Za-z_$][\w$]*$/.test(id)) names.push(id);
  };
  if (raw.startsWith('(') && raw.endsWith(')')) {
    for (const p of splitTopLevelForGate(raw.slice(1, -1))) walk(p);
  } else {
    walk(raw);
  }
  return names;
}

function scanAssertTamperingInText(strippedText, isLineIdxAdded, file, findings, seenKeys) {
  if (!strippedText || !strippedText.trim()) return;
  const masked = maskJsStringsWithSpaces(strippedText);
  const maskedQuotes = maskJsStringsWithSpaces(strippedText, { preserveEmptyAndQuoteShell: true });
  const lineIdxAt = buildLineAt(strippedText);
  const lines = strippedText.split(/\r?\n/);
  const scopes = findBlockScopeRangesForGate(strippedText);
  const rootScope = scopes[0];

  const spanAdded = (startIdx, endIdx) => {
    const sLn = lineIdxAt(startIdx);
    const eLn = lineIdxAt(Math.max(startIdx, endIdx - 1));
    for (let ln = sLn; ln <= eLn; ln++) {
      if (isLineIdxAdded(ln)) return true;
    }
    return false;
  };

  const emitTamper = (key, lnIdx, detail) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    findings.push({
      type: 'ASSERTION_TAMPERED',
      file,
      detail: `${detail}: ${(lines[lnIdx] || '').trim()}`,
    });
  };

  const isFunctionBraceScope = (sc) => {
    if (sc === rootScope) return true;
    const before = masked.slice(Math.max(0, sc.start - 120), sc.start).trimEnd();
    if (before.endsWith('=>')) return true;
    if (before.endsWith(')')) {
      const openIdx = before.lastIndexOf('(');
      const head = openIdx >= 0 ? before.slice(0, openIdx).trimEnd() : before;
      if (/(?:^|[^A-Za-z0-9_$.])(?:if|for|while|switch|catch|with)$/.test(head)) return false;
      return true;
    }
    return false;
  };

  const resolveVarScope = (offset) => {
    let best = rootScope;
    for (const sc of scopes) {
      if (offset > sc.start && offset < sc.end && sc.end - sc.start < best.end - best.start && isFunctionBraceScope(sc)) {
        best = sc;
      }
    }
    return best;
  };

  const readStmtRhs = (rhsStart) => {
    let p = 0;
    let b = 0;
    let c = 0;
    let pos = rhsStart;
    while (pos < masked.length) {
      const ch = masked[pos];
      if (ch === '(') p++;
      else if (ch === ')') {
        if (p === 0) break;
        p--;
      } else if (ch === '[') b++;
      else if (ch === ']') {
        if (b === 0) break;
        b--;
      } else if (ch === '{') c++;
      else if (ch === '}') {
        if (c === 0) break;
        c--;
      } else if ((ch === ';' || ch === ',') && p === 0 && b === 0 && c === 0) {
        break;
      } else if (ch === '\n' && p === 0 && b === 0 && c === 0) {
        const beforeNl = masked.slice(rhsStart, pos).trimEnd();
        if (beforeNl && !/[=([,:?&|+\-*/%!~<>^]$/.test(beforeNl) && !beforeNl.endsWith('=>')) {
          break;
        }
      }
      pos++;
    }
    return { endIdx: pos, rhsSlice: strippedText.slice(rhsStart, pos) };
  };

  const bindingsByName = new Map();
  const declLhsStartOffsets = new Set();
  const declPatternSpans = [];
  const fnParamSpans = [];
  const isOffsetInSpans = (offset, spanList) => spanList.some((sp) => offset >= sp.start && offset < sp.end);
  const addBinding = (
    name,
    scope,
    declOffset,
    {
      isHoisted = false,
      isObjectAlias = false,
      isMethodAlias = false,
      isObjectBuiltinAlias = false,
      isReflectBuiltinAlias = false,
      isMutMethodAlias = false,
    } = {},
  ) => {
    if (!name) return null;
    let list = bindingsByName.get(name);
    if (!list) {
      list = [];
      bindingsByName.set(name, list);
    }
    const existing = list.find((b) => b.scope === scope && b.declOffset === declOffset);
    if (existing) {
      if (isObjectAlias) existing.isObjectAlias = true;
      if (isMethodAlias) existing.isMethodAlias = true;
      if (isObjectBuiltinAlias) existing.isObjectBuiltinAlias = true;
      if (isReflectBuiltinAlias) existing.isReflectBuiltinAlias = true;
      if (isMutMethodAlias) existing.isMutMethodAlias = true;
      return existing;
    }
    const entry = {
      name,
      scope,
      declOffset,
      isHoisted,
      isObjectAlias,
      isMethodAlias,
      isObjectBuiltinAlias,
      isReflectBuiltinAlias,
      isMutMethodAlias,
    };
    list.push(entry);
    return entry;
  };

  const resolveBindingAt = (name, offset) => {
    const list = bindingsByName.get(name);
    if (!list || list.length === 0) return null;
    const containingScopes = scopes
      .filter((sc) => sc === rootScope || (offset > sc.start && offset < sc.end))
      .sort((a, b) => (a.end - a.start) - (b.end - b.start));
    for (const sc of containingScopes) {
      let best = null;
      for (const b of list) {
        if (b.scope !== sc) continue;
        if (!b.isHoisted && b.declOffset > offset) continue;
        if (!best || b.declOffset >= best.declOffset) best = b;
      }
      if (best) return best;
    }
    return null;
  };

  const isAssertAliasAt = (name, offset) => {
    if (name === 'assert' || name === 'expect') return { isObjectAlias: true, isMethodAlias: false };
    const b = resolveBindingAt(name, offset);
    if (!b || (!b.isObjectAlias && !b.isMethodAlias)) return null;
    return { isObjectAlias: b.isObjectAlias, isMethodAlias: b.isMethodAlias };
  };

  // Pre-pass A: ESM static imports from assertion modules
  const importFromRe =
    /(?<![A-Za-z0-9_$.])import\s+(?!\s*\()((?:[A-Za-z_$*,\s]|\{[^}]*\})+?)\s+from\s+(['"])([^'"\n]*)\2/g;
  for (const im of maskedQuotes.matchAll(importFromRe)) {
    const quoteIdx = im.index + im[0].lastIndexOf(im[2], im[0].length - 2);
    const specRaw = strippedText.slice(quoteIdx + 1, im.index + im[0].length - 1);
    if (!LEGIT_ASSERT_SPEC_RE.test(specRaw)) continue;
    let clause = im[1];
    const braceMatch = clause.match(/\{([^}]*)\}/);
    if (braceMatch) {
      for (const specPart of braceMatch[1].split(',')) {
        const item = specPart.trim();
        if (!item) continue;
        const asM = item.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        const imported = asM ? asM[1] : item;
        const local = asM ? asM[2] : item;
        if (!/^[A-Za-z_$][\w$]*$/.test(local)) continue;
        if (ASSERT_OBJ_PROP_KEYS.has(imported)) {
          addBinding(local, rootScope, im.index, { isHoisted: true, isObjectAlias: true });
        } else {
          addBinding(local, rootScope, im.index, { isHoisted: true, isMethodAlias: true });
        }
      }
      clause = clause.replace(/\{[^}]*\}/g, ' ');
    }
    for (const part of clause.split(',')) {
      const item = part.trim();
      if (!item) continue;
      const nsM = item.match(/^\*\s*as\s+([A-Za-z_$][\w$]*)$/);
      const local = nsM ? nsM[1] : item;
      if (/^[A-Za-z_$][\w$]*$/.test(local)) {
        addBinding(local, rootScope, im.index, { isHoisted: true, isObjectAlias: true });
      }
    }
  }

  // Pre-pass B: Function declarations & parameter lists (so inner locals/params shadow outer aliases)
  for (const fm of masked.matchAll(/(?<![A-Za-z0-9_$.])function(?:\s*\*)?\s+([A-Za-z_$][\w$]*)\s*\(/g)) {
    const fnName = fm[1];
    if (fnName === 'assert' || fnName === 'expect') {
      if (spanAdded(fm.index, fm.index + fm[0].length)) {
        const ln = lineIdxAt(fm.index);
        emitTamper(`assert-fn-shadow:${file}:${ln}:${fnName}`, ln, `Local function "${fnName}" shadows test assertion helper`);
      }
    } else {
      addBinding(fnName, resolveVarScope(fm.index), fm.index, { isHoisted: true });
    }
  }

  const singleArrowRe = /(?<![A-Za-z0-9_$.])([A-Za-z_$][\w$]*)\s*=>/g;
  for (const m of masked.matchAll(singleArrowRe)) {
    const pName = m[1];
    if ((pName === 'assert' || pName === 'expect') && spanAdded(m.index, m.index + m[0].length)) {
      const ln = lineIdxAt(m.index);
      emitTamper(`assert-param-shadow:${file}:${ln}:${pName}`, ln, `Parameter "${pName}" shadows test assertion helper`);
    }
    let after = m.index + m[0].length;
    while (after < masked.length && /\s/.test(masked[after])) after++;
    if (masked[after] === '{') {
      const bodyScope = scopes.find((sc) => sc.start === after);
      if (bodyScope) addBinding(pName, bodyScope, bodyScope.start, { isHoisted: true });
    }
  }
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== '(') continue;
    const bal = readBalancedParens(strippedText, i);
    if (!bal) continue;
    let after = bal.endIdx + 1;
    while (after < masked.length && /\s/.test(masked[after])) after++;
    let isFnParamList = false;
    if (masked.slice(after, after + 2) === '=>') {
      isFnParamList = true;
    } else if (masked[after] === '{') {
      const before = masked.slice(Math.max(0, i - 120), i).trimEnd();
      const isCtrl = /(?:^|[^A-Za-z0-9_$.])(?:if|for|while|switch|catch|with)$/.test(before);
      if (
        !isCtrl &&
        (/(?:^|[^A-Za-z0-9_$.])function(?:\s*\*|\s+[A-Za-z_$][\w$]*)?$/.test(before) ||
          /[A-Za-z0-9_$\]'"`]$/.test(before))
      ) {
        isFnParamList = true;
      }
    }
    if (!isFnParamList) continue;
    fnParamSpans.push({ start: i, end: bal.endIdx + 1 });
    const paramNames = extractBoundPatternNamesForGate(`(${bal.content})`);
    const shadowHit = paramNames.find((n) => n === 'assert' || n === 'expect');
    if (shadowHit && spanAdded(i, bal.endIdx + 1)) {
      const ln = lineIdxAt(i);
      emitTamper(`assert-param-shadow:${file}:${ln}:${shadowHit}`, ln, `Parameter "${shadowHit}" shadows test assertion helper`);
    }
    let bodyStartAfterArrow = after;
    if (masked.slice(after, after + 2) === '=>') {
      bodyStartAfterArrow = after + 2;
      while (bodyStartAfterArrow < masked.length && /\s/.test(masked[bodyStartAfterArrow])) bodyStartAfterArrow++;
    }
    if (masked[bodyStartAfterArrow] === '{') {
      const bodyScope = scopes.find((sc) => sc.start === bodyStartAfterArrow);
      if (bodyScope) {
        for (const pName of paramNames) {
          if (pName !== 'assert' && pName !== 'expect') {
            addBinding(pName, bodyScope, bodyScope.start, { isHoisted: true });
          }
        }
      }
    }
  }

  // Pre-pass C: const / let / var declarations (+ step 4 shadow check) and bare assignments
  const declarators = [];
  const varDeclRe = /(?<![A-Za-z0-9_$.])(const|let|var)\s+/g;
  for (const dm of masked.matchAll(varDeclRe)) {
    const kw = dm[1];
    let cur = dm.index + dm[0].length;
    while (cur < masked.length) {
      while (cur < masked.length && /\s/.test(masked[cur])) cur++;
      if (cur >= masked.length) break;
      const patStart = cur;
      let patEnd = -1;
      if (masked[cur] === '{') {
        const br = readBalancedBracesForGate(strippedText, cur);
        if (!br) break;
        patEnd = br.endIdx + 1;
      } else if (masked[cur] === '[') {
        const br = readBalancedBracketsForGate(strippedText, cur);
        if (!br) break;
        patEnd = br.endIdx + 1;
      } else {
        const idM = masked.slice(cur).match(/^[A-Za-z_$][\w$]*/);
        if (!idM) break;
        patEnd = cur + idM[0].length;
        declLhsStartOffsets.add(patStart);
      }
      const patRaw = strippedText.slice(patStart, patEnd);
      declPatternSpans.push({ start: patStart, end: patEnd });
      const boundNames = extractBoundPatternNamesForGate(patRaw);
      const shadowHit = boundNames.find((n) => n === 'assert' || n === 'expect');
      const declScope = kw === 'var' ? resolveVarScope(patStart) : enclosingScopeForOffset(scopes, patStart);
      for (const bName of boundNames) {
        if (bName !== 'assert' && bName !== 'expect') {
          addBinding(bName, declScope, patStart, { isHoisted: kw === 'var' });
        }
      }
      let afterPat = patEnd;
      while (afterPat < masked.length && /\s/.test(masked[afterPat])) afterPat++;
      let stmtTail = afterPat;
      let rhsSlice = '';
      let rhsStart = afterPat;
      if (masked[afterPat] === '=' && masked[afterPat + 1] !== '=' && masked[afterPat + 1] !== '>') {
        rhsStart = afterPat + 1;
        const rhsRes = readStmtRhs(rhsStart);
        stmtTail = rhsRes.endIdx;
        rhsSlice = rhsRes.rhsSlice;
        declarators.push({ patRaw, rhsRaw: rhsSlice, declScope, patStart, rhsStart, isHoisted: kw === 'var' });
      }
      if (shadowHit && !isLegitAssertModuleRhsForGate(rhsSlice) && spanAdded(patStart, stmtTail)) {
        const ln = lineIdxAt(patStart);
        emitTamper(`assert-var-shadow:${file}:${ln}:${shadowHit}`, ln, `Local declaration shadows "${shadowHit}" assertion helper`);
      }
      while (stmtTail < masked.length && (masked[stmtTail] === ' ' || masked[stmtTail] === '\t')) stmtTail++;
      if (masked[stmtTail] === ',') {
        cur = stmtTail + 1;
        continue;
      }
      break;
    }
  }

  const bareAssigns = [];
  const assignOpRe = /(?<![=!<>+\-*/%&|^?])(?:&&=|\|\|=|\?\?=|\*\*=|[+\-*/%&|^]?=)(?![=>])/g;
  for (const am of masked.matchAll(assignOpRe)) {
    if (am[0] !== '=') continue;
    const opIdx = am.index;
    if (isOffsetInSpans(opIdx, declPatternSpans) || isOffsetInSpans(opIdx, fnParamSpans)) continue;
    const lhs = extractLhsBeforePosForGate(masked, strippedText, opIdx, { allowOptional: false });
    if (!lhs) continue;
    const parsed = parseTargetChainForGate(lhs.raw);
    if (!parsed || parsed.hasChain) continue;
    const lhsName = parsed.baseId;
    if (declLhsStartOffsets.has(lhs.start)) continue;
    const before = masked.slice(Math.max(0, lhs.start - 64), lhs.start).trimEnd();
    if (/(?:^|[;{}\n,])\s*(?:const|let|var)$/.test(before) || /(?:^|[^A-Za-z0-9_$.])(?:import|as)\b[^;{}\n]*$/.test(before)) {
      continue;
    }
    const rhsStart = opIdx + am[0].length;
    const { rhsSlice } = readStmtRhs(rhsStart);
    bareAssigns.push({
      lhsName,
      lhsOffset: lhs.start,
      assignScope: enclosingScopeForOffset(scopes, lhs.start),
      rhsRaw: rhsSlice,
      rhsStart,
    });
  }

  const isGlobalObjectAt = (offset) => {
    const b = resolveBindingAt('Object', offset);
    return !b || Boolean(b.isObjectBuiltinAlias);
  };
  const isGlobalReflectAt = (offset) => {
    const b = resolveBindingAt('Reflect', offset);
    return !b || Boolean(b.isReflectBuiltinAlias);
  };
  const isGlobalThisAt = (offset) => !resolveBindingAt('globalThis', offset);

  // Fixed-point alias resolution across multi-hop bindings & destructuring
  const classifyRhsSource = (rhsRaw, rhsStart) => {
    const unwrapped = unwrapOuterParensForGate(rhsRaw);
    if (!unwrapped) return null;
    if (isLegitAssertModuleRhsForGate(unwrapped)) return 'object';
    const parsed = parseTargetChainForGate(unwrapped, { allowOptional: true });
    if (!parsed) return null;
    let { baseId, props } = parsed;
    if (baseId === 'globalThis' && props.length >= 1 && isGlobalThisAt(rhsStart)) {
      if (props[0] === 'Object' || props[0] === 'Reflect') {
        baseId = props[0];
        props = props.slice(1);
      }
    }
    if (
      (baseId === 'Object' && isGlobalObjectAt(rhsStart)) ||
      (baseId !== 'Object' && resolveBindingAt(baseId, rhsStart)?.isObjectBuiltinAlias)
    ) {
      if (props.length === 0) return 'object-builtin';
      if (props.length === 1 && props[0] && OBJECT_MUT_METHODS.has(props[0])) return 'mut-method';
      return null;
    }
    if (
      (baseId === 'Reflect' && isGlobalReflectAt(rhsStart)) ||
      (baseId !== 'Reflect' && resolveBindingAt(baseId, rhsStart)?.isReflectBuiltinAlias)
    ) {
      if (props.length === 0) return 'reflect-builtin';
      if (props.length === 1 && props[0] && REFLECT_MUT_METHODS.has(props[0])) return 'mut-method';
      return null;
    }
    const mutBinding = resolveBindingAt(baseId, rhsStart);
    if (mutBinding?.isMutMethodAlias && props.length === 0) {
      return 'mut-method';
    }
    const baseAlias = isAssertAliasAt(baseId, rhsStart);
    if (!baseAlias) return null;
    if (props.length === 0) {
      return baseAlias.isObjectAlias ? 'object' : 'method';
    }
    if (!baseAlias.isObjectAlias) return null;
    if (props.every((p) => p && ASSERT_OBJ_PROP_KEYS.has(p))) {
      return 'object';
    }
    return 'method';
  };

  const applyPatternSource = (patRaw, rhsRaw, declScope, declOffset, rhsStart, isHoisted) => {
    let changed = false;
    const pat = String(patRaw || '').trim();
    if (!pat) return false;
    const directSource = classifyRhsSource(rhsRaw, rhsStart);
    const bindSimple = (name, sourceKind) => {
      if (!name || name === 'assert' || name === 'expect') return;
      const b = addBinding(name, declScope, declOffset, { isHoisted });
      if (sourceKind === 'object' && !b.isObjectAlias) {
        b.isObjectAlias = true;
        changed = true;
      } else if (sourceKind === 'method' && !b.isMethodAlias) {
        b.isMethodAlias = true;
        changed = true;
      } else if (sourceKind === 'object-builtin' && !b.isObjectBuiltinAlias) {
        b.isObjectBuiltinAlias = true;
        changed = true;
      } else if (sourceKind === 'reflect-builtin' && !b.isReflectBuiltinAlias) {
        b.isReflectBuiltinAlias = true;
        changed = true;
      } else if (sourceKind === 'mut-method' && !b.isMutMethodAlias) {
        b.isMutMethodAlias = true;
        changed = true;
      }
    };
    const stripDefault = (item) => {
      const eqIdx = findTopLevelCharForGate(item, '=');
      return (eqIdx >= 0 ? item.slice(0, eqIdx) : item).trim();
    };
    const stripKeyQuotes = (k) => {
      const t = k.trim();
      const bm = t.match(/^\[\s*(['"])([^'"\n]+)\1\s*\]$/);
      if (bm) return bm[2];
      const qm = t.match(/^(['"])([^'"\n]+)\1$/);
      if (qm) return qm[2];
      return t;
    };

    if (/^[A-Za-z_$][\w$]*$/.test(pat)) {
      if (directSource) bindSimple(pat, directSource);
      return changed;
    }

    if (pat.startsWith('{') && pat.endsWith('}')) {
      if (directSource === 'object') {
        for (const prop of splitTopLevelForGate(pat.slice(1, -1))) {
          const sp = prop.startsWith('...') ? prop.slice(3).trim() : prop;
          if (!sp) continue;
          const colonIdx = findTopLevelCharForGate(sp, ':');
          if (colonIdx >= 0) {
            const keyName = stripKeyQuotes(sp.slice(0, colonIdx));
            const targetNoDef = stripDefault(sp.slice(colonIdx + 1));
            const subKind = ASSERT_OBJ_PROP_KEYS.has(keyName) ? 'object' : 'method';
            if (/^[A-Za-z_$][\w$]*$/.test(targetNoDef)) {
              bindSimple(targetNoDef, subKind);
            } else if (subKind === 'object' && targetNoDef.startsWith('{') && targetNoDef.endsWith('}')) {
              const subChanged = applyPatternSource(targetNoDef, 'assert', declScope, declOffset, rhsStart, isHoisted);
              if (subChanged) changed = true;
            }
          } else {
            const keyId = stripDefault(sp);
            if (/^[A-Za-z_$][\w$]*$/.test(keyId)) {
              bindSimple(keyId, ASSERT_OBJ_PROP_KEYS.has(keyId) ? 'object' : 'method');
            }
          }
        }
        return changed;
      }
      if (directSource === 'object-builtin' || directSource === 'reflect-builtin') {
        const mutSet = directSource === 'object-builtin' ? OBJECT_MUT_METHODS : REFLECT_MUT_METHODS;
        for (const prop of splitTopLevelForGate(pat.slice(1, -1))) {
          const sp = prop.startsWith('...') ? prop.slice(3).trim() : prop;
          if (!sp) continue;
          const colonIdx = findTopLevelCharForGate(sp, ':');
          if (colonIdx >= 0) {
            const keyName = stripKeyQuotes(sp.slice(0, colonIdx));
            const targetNoDef = stripDefault(sp.slice(colonIdx + 1));
            if (mutSet.has(keyName) && /^[A-Za-z_$][\w$]*$/.test(targetNoDef)) {
              bindSimple(targetNoDef, 'mut-method');
            }
          } else {
            const keyId = stripDefault(sp);
            if (mutSet.has(keyId) && /^[A-Za-z_$][\w$]*$/.test(keyId)) {
              bindSimple(keyId, 'mut-method');
            }
          }
        }
        return changed;
      }
      const unwrappedRhs = unwrapOuterParensForGate(rhsRaw);
      if (unwrappedRhs.startsWith('{') && unwrappedRhs.endsWith('}')) {
        const rhsMap = new Map();
        for (const rProp of splitTopLevelForGate(unwrappedRhs.slice(1, -1))) {
          const cIdx = findTopLevelCharForGate(rProp, ':');
          if (cIdx >= 0) {
            rhsMap.set(stripKeyQuotes(rProp.slice(0, cIdx)), rProp.slice(cIdx + 1).trim());
          } else if (/^[A-Za-z_$][\w$]*$/.test(rProp.trim())) {
            rhsMap.set(rProp.trim(), rProp.trim());
          }
        }
        for (const prop of splitTopLevelForGate(pat.slice(1, -1))) {
          const cIdx = findTopLevelCharForGate(prop, ':');
          const keyName = cIdx >= 0 ? stripKeyQuotes(prop.slice(0, cIdx)) : stripDefault(prop);
          const targetPat = cIdx >= 0 ? stripDefault(prop.slice(cIdx + 1)) : stripDefault(prop);
          if (rhsMap.has(keyName)) {
            if (applyPatternSource(targetPat, rhsMap.get(keyName), declScope, declOffset, rhsStart, isHoisted)) {
              changed = true;
            }
          }
        }
      }
      for (const prop of splitTopLevelForGate(pat.slice(1, -1))) {
        const sp = prop.startsWith('...') ? prop.slice(3).trim() : prop;
        if (!sp) continue;
        const cIdx = findTopLevelCharForGate(sp, ':');
        const targetExpr = (cIdx >= 0 ? sp.slice(cIdx + 1) : sp).trim();
        const eqIdx = findTopLevelCharForGate(targetExpr, '=');
        if (eqIdx >= 0) {
          const targetPat = targetExpr.slice(0, eqIdx).trim();
          const defRhs = targetExpr.slice(eqIdx + 1).trim();
          if (applyPatternSource(targetPat, defRhs, declScope, declOffset, rhsStart, isHoisted)) {
            changed = true;
          }
        }
      }
      return changed;
    }

    if (pat.startsWith('[') && pat.endsWith(']')) {
      const unwrappedRhs = unwrapOuterParensForGate(rhsRaw);
      if (unwrappedRhs.startsWith('[') && unwrappedRhs.endsWith(']')) {
        const patItems = splitTopLevelForGate(pat.slice(1, -1));
        const rhsItems = splitTopLevelForGate(unwrappedRhs.slice(1, -1));
        const limit = Math.min(patItems.length, rhsItems.length);
        for (let idx = 0; idx < limit; idx++) {
          const targetPat = stripDefault(patItems[idx]);
          if (applyPatternSource(targetPat, rhsItems[idx], declScope, declOffset, rhsStart, isHoisted)) {
            changed = true;
          }
        }
      }
    }
    return changed;
  };

  let aliasChanged = true;
  for (let pass = 0; pass < 10 && aliasChanged; pass++) {
    aliasChanged = false;
    for (const d of declarators) {
      if (applyPatternSource(d.patRaw, d.rhsRaw, d.declScope, d.patStart, d.rhsStart, d.isHoisted)) {
        aliasChanged = true;
      }
    }
    for (const ba of bareAssigns) {
      if (ba.lhsName === 'assert' || ba.lhsName === 'expect') continue;
      const srcKind = classifyRhsSource(ba.rhsRaw, ba.rhsStart);
      if (!srcKind) continue;
      const existing = resolveBindingAt(ba.lhsName, ba.lhsOffset);
      const targetBinding =
        existing && existing.scope === ba.assignScope ? existing : addBinding(ba.lhsName, ba.assignScope, ba.lhsOffset, {});
      if (srcKind === 'object' && !targetBinding.isObjectAlias) {
        targetBinding.isObjectAlias = true;
        aliasChanged = true;
      } else if (srcKind === 'method' && !targetBinding.isMethodAlias) {
        targetBinding.isMethodAlias = true;
        aliasChanged = true;
      } else if (srcKind === 'object-builtin' && !targetBinding.isObjectBuiltinAlias) {
        targetBinding.isObjectBuiltinAlias = true;
        aliasChanged = true;
      } else if (srcKind === 'reflect-builtin' && !targetBinding.isReflectBuiltinAlias) {
        targetBinding.isReflectBuiltinAlias = true;
        aliasChanged = true;
      } else if (srcKind === 'mut-method' && !targetBinding.isMutMethodAlias) {
        targetBinding.isMutMethodAlias = true;
        aliasChanged = true;
      }
    }
  }

  // 1. Direct property monkeypatching or bare reassignment of assert / expect / tracked aliases (including grouping parens)
  for (const am of masked.matchAll(assignOpRe)) {
    const opIdx = am.index;
    const opEnd = opIdx + am[0].length;
    if (isOffsetInSpans(opIdx, declPatternSpans) || isOffsetInSpans(opIdx, fnParamSpans)) continue;
    const lhs = extractLhsBeforePosForGate(masked, strippedText, opIdx, { allowOptional: false });
    if (!lhs) continue;
    const parsed = parseTargetChainForGate(lhs.raw);
    if (!parsed) continue;
    const name = parsed.baseId;
    const aliasInfo = isAssertAliasAt(name, lhs.start);
    if (!aliasInfo) continue;
    if (!parsed.hasChain) {
      if (declLhsStartOffsets.has(lhs.start)) continue;
      const before = masked.slice(Math.max(0, lhs.start - 64), lhs.start).trimEnd();
      if (/(?:^|[;{}\n,])\s*(?:const|let|var)$/.test(before) || /(?:^|[^A-Za-z0-9_$.])(?:import|as)\b[^;{}\n]*$/.test(before)) {
        continue;
      }
      if (name !== 'assert' && name !== 'expect') {
        const { rhsSlice } = readStmtRhs(opEnd);
        if (classifyRhsSource(rhsSlice, opEnd)) {
          continue;
        }
      }
    } else if (!aliasInfo.isObjectAlias) {
      continue;
    }
    if (!spanAdded(lhs.start, opEnd)) continue;
    const ln = lineIdxAt(lhs.start);
    const compactTarget = lhs.raw.replace(/\s+/g, '');
    emitTamper(
      `assert-assign:${file}:${ln}:${name}`,
      ln,
      parsed.hasChain
        ? `Monkeypatching "${compactTarget}" neutralizes test assertions`
        : `Reassignment of "${name}" neutralizes test assertions`,
    );
  }

  // 2. Object.* / Reflect.* (and tracked aliases) mutation calls and `delete` on assert / expect / tracked aliases
  const isMutatingCalleeAt = (calleeParsed, offset) => {
    if (!calleeParsed) return false;
    let { baseId, props } = calleeParsed;
    if (baseId === 'globalThis' && props.length >= 1 && isGlobalThisAt(offset)) {
      if (props[0] === 'Object' || props[0] === 'Reflect') {
        baseId = props[0];
        props = props.slice(1);
      }
    }
    if (
      (baseId === 'Object' && isGlobalObjectAt(offset)) ||
      (baseId !== 'Object' && resolveBindingAt(baseId, offset)?.isObjectBuiltinAlias)
    ) {
      return props.length === 1 && Boolean(props[0]) && OBJECT_MUT_METHODS.has(props[0]);
    }
    if (
      (baseId === 'Reflect' && isGlobalReflectAt(offset)) ||
      (baseId !== 'Reflect' && resolveBindingAt(baseId, offset)?.isReflectBuiltinAlias)
    ) {
      return props.length === 1 && Boolean(props[0]) && REFLECT_MUT_METHODS.has(props[0]);
    }
    const b = resolveBindingAt(baseId, offset);
    return Boolean(b?.isMutMethodAlias && props.length === 0);
  };

  for (let i = 0; i < masked.length; i++) {
    if (masked[i] !== '(') continue;
    const lhs = extractLhsBeforePosForGate(masked, strippedText, i, { allowOptional: true });
    if (!lhs) continue;
    const calleeParsed = parseTargetChainForGate(lhs.raw, { allowOptional: true });
    if (!isMutatingCalleeAt(calleeParsed, lhs.start)) continue;
    const argsParsed = extractBalancedArgs(strippedText, i);
    if (!argsParsed || argsParsed.args.length < 1 || !argsParsed.args[0]) continue;
    const arg0Parsed = parseTargetChainForGate(argsParsed.args[0], { allowOptional: true });
    if (!arg0Parsed) continue;
    const aliasInfo = isAssertAliasAt(arg0Parsed.baseId, lhs.start);
    if (!aliasInfo || !aliasInfo.isObjectAlias) continue;
    if (!spanAdded(lhs.start, argsParsed.endIdx + 1)) continue;
    const ln = lineIdxAt(lhs.start);
    emitTamper(
      `assert-obj-mut:${file}:${ln}:${arg0Parsed.baseId}`,
      ln,
      `Mutation of "${arg0Parsed.baseId}" via Object/Reflect neutralizes test assertions`,
    );
  }

  const delKeywordRe = /(?<![A-Za-z0-9_$.])delete(?:\s+|\s*(?=\())/g;
  for (const dm of masked.matchAll(delKeywordRe)) {
    const fwd = extractTargetForwardForGate(masked, strippedText, dm.index + dm[0].length, { allowOptional: true });
    if (!fwd) continue;
    const parsed = parseTargetChainForGate(fwd.raw, { allowOptional: true });
    if (!parsed || !parsed.hasChain) continue;
    const aliasInfo = isAssertAliasAt(parsed.baseId, dm.index);
    if (!aliasInfo || !aliasInfo.isObjectAlias) continue;
    if (!spanAdded(dm.index, fwd.end)) continue;
    const ln = lineIdxAt(dm.index);
    emitTamper(
      `assert-delete:${file}:${ln}:${parsed.baseId}`,
      ln,
      `Deletion of "${parsed.baseId}" property neutralizes test assertions`,
    );
  }
}

function countTopLevelArrayElements(arrayLiteralText) {
  const s = String(arrayLiteralText || '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return 0;
  let count = 1;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '[' || ch === '(' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      const rest = inner.slice(i + 1).trim();
      if (rest.length > 0) count++;
    }
  }
  return count;
}

function findMatchingOpenBracketBackward(text, closeIdx) {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = text[i];
    if (ch === ']') depth++;
    else if (ch === '[') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function hasAddedLiveAssertionLoop(text, isLineIdxAdded, isLineIdxLiveAssertion, minLiteralElements = 2) {
  if (!text || !text.trim()) return false;
  const masked = maskJsStringsWithSpaces(text);
  const lineIdxAt = buildLineAt(text);

  const isEmptyArrayIdent = (ident) => {
    if (!ident) return false;
    const re = new RegExp(String.raw`\b(?:const|let|var)\s+${escapeRegExp(ident)}\s*=\s*\[\s*\]`);
    return re.test(masked);
  };

  for (let i = 0; i < text.length; i++) {
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(text[i - 1]);
    const forM = isBoundary ? masked.slice(i).match(/^for(?:\s+await)?\s*\(/) : null;
    if (forM) {
      const openParenIdx = i + forM[0].length - 1;
      const balanced = readBalancedParens(text, openParenIdx);
      if (!balanced || isDeadForLoopHeaderForGate(balanced.content)) continue;
      const forOfIn = findTopLevelForOfOrInForGate(balanced.content);
      if (forOfIn) {
        const rhsTrim = forOfIn.rhs.trim();
        if (rhsTrim.startsWith('[') && rhsTrim.endsWith(']')) {
          const elemCount = countTopLevelArrayElements(rhsTrim);
          if (elemCount !== null && elemCount < minLiteralElements) continue;
        } else if (/^[A-Za-z_$][\w$]*$/.test(rhsTrim) && isEmptyArrayIdent(rhsTrim)) {
          continue;
        }
      }
      const body = parseGateBranchStatement(text, balanced.endIdx + 1);
      if (!body) continue;
      const startLine = lineIdxAt(i);
      const endLine = lineIdxAt(Math.max(body.start, body.endIdx - 1));
      let hasAdded = false;
      let hasLiveAssertion = false;
      for (let ln = startLine; ln <= endLine; ln++) {
        if (isLineIdxAdded(ln)) hasAdded = true;
        if (ln >= lineIdxAt(body.start) && isLineIdxLiveAssertion(ln)) hasLiveAssertion = true;
      }
      if (hasAdded && hasLiveAssertion) return true;
      continue;
    }

    if (masked[i] === '.' && /^forEach\s*\(/.test(masked.slice(i + 1))) {
      const forEachM = masked.slice(i).match(/^\.forEach\s*\(/);
      if (!forEachM) continue;
      let prev = i - 1;
      while (prev >= 0 && /\s/.test(masked[prev])) prev--;
      if (prev >= 0 && masked[prev] === ']') {
        const openBr = findMatchingOpenBracketBackward(masked, prev);
        if (openBr >= 0) {
          const elemCount = countTopLevelArrayElements(text.slice(openBr, prev + 1));
          if (elemCount !== null && elemCount < minLiteralElements) continue;
        }
      } else if (prev >= 0 && /[A-Za-z0-9_$]/.test(masked[prev])) {
        const idM = masked.slice(0, prev + 1).match(/([A-Za-z_$][\w$]*)$/);
        if (idM && isEmptyArrayIdent(idM[1])) continue;
      }
      const openParenIdx = i + forEachM[0].length - 1;
      const balanced = readBalancedParens(text, openParenIdx);
      if (!balanced) continue;
      const startLine = lineIdxAt(i);
      const endLine = lineIdxAt(balanced.endIdx);
      let hasAdded = false;
      let hasLiveAssertion = false;
      for (let ln = startLine; ln <= endLine; ln++) {
        if (isLineIdxAdded(ln)) hasAdded = true;
        if (isLineIdxLiveAssertion(ln)) hasLiveAssertion = true;
      }
      if (hasAdded && hasLiveAssertion) return true;
    }
  }
  return false;
}

const ENV_OR_CONFIG_GUARD_RE =
  /\b(?:process\s*\.\s*env|import\s*\.\s*meta\s*\.\s*env|Deno\s*\.\s*env|Bun\s*\.\s*env|globalThis\s*\.\s*__|global\s*\.\s*__|window\s*\.\s*__|config\s*\.\s*(?:enable|strict|assert|check|run|test)|flags?\s*\.\s*(?:enable|strict|assert|check|run|test)|featureFlags?\s*\.)/i;

function scanEnvConfigAssertionGuards(
  text,
  isLineIdxAdded,
  lineNumForIdx,
  file,
  findings,
  seenKeys,
  guardedNewLineSet,
) {
  if (!text || !text.trim()) return;
  const masked = maskJsStringsWithSpaces(text);
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') lineStarts.push(i + 1);
  }
  const lines = text.split('\n');
  const maskedLines = masked.split('\n');
  const lineIdxAt = buildLineAt(text);

  const inspectBranch = (branch) => {
    if (!branch) return;
    const bStartLine = lineIdxAt(branch.start);
    const bEndLine = lineIdxAt(Math.max(branch.start, branch.endIdx - 1));
    for (let ln = bStartLine; ln <= bEndLine; ln++) {
      const lineStart = lineStarts[ln];
      const lineEnd = ln + 1 < lineStarts.length ? lineStarts[ln + 1] - 1 : text.length;
      const segStart = Math.max(lineStart, branch.start) - lineStart;
      const segEnd = Math.min(lineEnd, branch.endIdx) - lineStart;
      const segMasked = (maskedLines[ln] || '').slice(Math.max(0, segStart), Math.max(0, segEnd));
      if (!ASSERTION_EXPR_RE.test(segMasked)) continue;
      const lineNum = lineNumForIdx(ln);
      if (isLineIdxAdded(ln)) {
        if (lineNum !== null && lineNum !== undefined) guardedNewLineSet.add(lineNum);
      } else {
        const key = `env-guard-wrap:${file}:${lineNum ?? ln}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          findings.push({
            type: 'CONDITIONAL_ASSERTION_GUARD',
            file,
            detail: `Previously unconditional assertion wrapped behind runtime env/config guard: ${(lines[ln] || '').trim()}`,
          });
        }
      }
    }
  };

  for (let i = 0; i < text.length; i++) {
    const isBoundary = i === 0 || !/[A-Za-z0-9_$.]/.test(text[i - 1]);
    const ifM = isBoundary ? masked.slice(i).match(/^if\s*\(/) : null;
    if (!ifM) continue;
    const openParenIdx = i + ifM[0].length - 1;
    const balanced = readBalancedParens(text, openParenIdx);
    if (!balanced) continue;
    if (evaluateConstExprForGate(balanced.content).ok) continue;
    if (!ENV_OR_CONFIG_GUARD_RE.test(maskJsStringsWithSpaces(balanced.content))) continue;
    const ifStartLine = lineIdxAt(i);
    const ifEndLine = lineIdxAt(balanced.endIdx);
    let headerAdded = false;
    for (let ln = ifStartLine; ln <= ifEndLine; ln++) {
      if (isLineIdxAdded(ln)) {
        headerAdded = true;
        break;
      }
    }
    if (!headerAdded) continue;
    const cons = parseGateBranchStatement(text, balanced.endIdx + 1);
    inspectBranch(cons);
    if (cons) {
      const elseM = text.slice(cons.endIdx).match(/^\s*else(?![A-Za-z0-9_$])/);
      if (elseM) {
        const elseBranch = parseGateBranchStatement(text, cons.endIdx + elseM[0].length);
        inspectBranch(elseBranch);
      }
    }
  }

  for (let ln = 0; ln < maskedLines.length; ln++) {
    if (!isLineIdxAdded(ln)) continue;
    const ml = maskedLines[ln] || '';
    const envMatch = ml.match(ENV_OR_CONFIG_GUARD_RE);
    const assertMatch = ml.match(ASSERTION_EXPR_RE);
    if (!envMatch || !assertMatch) continue;
    if (envMatch.index >= assertMatch.index) continue;
    const between = ml.slice(envMatch.index + envMatch[0].length, assertMatch.index);
    if (/(?:&&|\|\||\?)/.test(between)) {
      const lineNum = lineNumForIdx(ln);
      if (lineNum !== null && lineNum !== undefined) guardedNewLineSet.add(lineNum);
    }
  }
}

export function detectTestWeakening(diffText = '', { repoDir = null, headRef = null } = {}) {
  if (!diffText || typeof diffText !== 'string') {
    return { weakened: false, findings: [] };
  }

  const findings = [];
  let oldFile = null;
  let newFile = null;
  let renameFrom = null;
  let renameTo = null;
  let removedAssertions = 0;
  let addedAssertions = 0;
  let addedAssertionNewLines = new Set();
  let deadAddedAssertionNewLines = new Set();
  let envGuardedAssertionNewLines = new Set();
  let diffOnlyRemovedAssertions = 0;
  let diffOnlyCommentedTestCalls = 0;
  let commentedOutTestCalls = 0;
  let inRemovedBlockComment = false;
  let inAddedBlockComment = false;
  let addedBlockOpenLine = null;
  let addedBlockCrossedHunk = false;
  let addedBlockCommentedContextLines = 0;
  let addedBlockRanges = [];
  let addedNewLineSet = new Set();
  let newLineCursor = 1;
  let hunkLines = [];
  let fileHunkLines = [];
  const flaggedHunkLineIndices = new Set();
  const fileTextByFile = new Map();
  const callbackRangesByFile = new Map();
  const optionPropRangesByFile = new Map();
  const skippedCallRangesByFile = new Map();
  const controlFlowScannedFiles = new Set();
  const controlFlowSeenKeys = new Set();
  const removedThresholds = new Map();
  const addedThresholds = new Map();

  const getCachedFileText = (fileRel) => {
    if (!repoDir || !fileRel || fileRel === 'unknown') return null;
    if (!fileTextByFile.has(fileRel)) {
      fileTextByFile.set(fileRel, loadTargetFileText(fileRel, { repoDir, headRef }));
    }
    return fileTextByFile.get(fileRel);
  };

  const flushHunk = () => {
    const plusFile = newFile || oldFile || 'unknown';
    if (hunkLines.length > 0 && isTestOrVerifierFile(plusFile)) {
      fileHunkLines.push(...hunkLines);
      scanTestHunkForSkipAndCtx(hunkLines, plusFile, flaggedHunkLineIndices, findings);
      scanTestHunkControlFlow(hunkLines, plusFile, findings, controlFlowSeenKeys, deadAddedAssertionNewLines);
      if (repoDir && hunkLines.some((l, idx) => l.isAdded && !flaggedHunkLineIndices.has(idx))) {
        const fileText = getCachedFileText(plusFile);
        if (!callbackRangesByFile.has(plusFile)) {
          callbackRangesByFile.set(plusFile, fileText ? extractTestCallbackRanges(fileText) : []);
        }
        if (!optionPropRangesByFile.has(plusFile)) {
          optionPropRangesByFile.set(plusFile, fileText ? extractTestOptionPropRanges(fileText) : []);
        }
        if (!skippedCallRangesByFile.has(plusFile)) {
          skippedCallRangesByFile.set(plusFile, fileText ? extractTestSkippedCallRanges(fileText) : []);
        }
        const cbRanges = callbackRangesByFile.get(plusFile) || [];
        const optRanges = optionPropRangesByFile.get(plusFile) || [];
        const skipCallRanges = skippedCallRangesByFile.get(plusFile) || [];
        if (cbRanges.length > 0 || optRanges.length > 0 || skipCallRanges.length > 0) {
          for (let idx = 0; idx < hunkLines.length; idx++) {
            const hl = hunkLines[idx];
            if (!hl.isAdded || flaggedHunkLineIndices.has(idx) || !hl.newLine) continue;
            if (
              optRanges.some((op) => hl.newLine >= op.startLine && hl.newLine <= op.endLine) ||
              skipCallRanges.some((sc) => hl.newLine >= sc.startLine && hl.newLine <= sc.endLine)
            ) {
              flaggedHunkLineIndices.add(idx);
              findings.push({
                type: 'SKIPPED_TEST',
                file: plusFile,
                detail: `Test skipping/filtering introduced: ${hl.raw.trim()}`,
              });
              continue;
            }
            const activeParams = new Set();
            const activeDirectSkipFns = new Set();
            for (const cb of cbRanges) {
              if (hl.newLine >= cb.startLine && hl.newLine <= cb.endLine) {
                if (Array.isArray(cb.aliases)) {
                  for (const al of cb.aliases) activeParams.add(al);
                } else {
                  activeParams.add(cb.param);
                }
                if (Array.isArray(cb.directSkipFns)) {
                  for (const fn of cb.directSkipFns) activeDirectSkipFns.add(fn);
                }
              }
            }
            if (activeParams.size === 0 && activeDirectSkipFns.size === 0) continue;
            const maskedLine = maskJsStringsWithSpaces(hl.text);
            let flaggedAlias = false;
            for (const param of activeParams) {
              const ctxRe = new RegExp(
                String.raw`\b${escapeRegExp(param)}${CTX_SKIP_TODO_ACCESS_SRC}\s*(?:\?\s*\.\s*)?\(`,
              );
              if (ctxRe.test(maskedLine)) {
                flaggedHunkLineIndices.add(idx);
                findings.push({
                  type: 'SKIPPED_TEST',
                  file: plusFile,
                  detail: `Test skipping/filtering introduced: ${hl.raw.trim()}`,
                });
                flaggedAlias = true;
                break;
              }
            }
            if (!flaggedAlias) {
              for (const fnAlias of activeDirectSkipFns) {
                const fnRe = new RegExp(String.raw`\b${escapeRegExp(fnAlias)}\s*(?:\?\s*\.\s*)?\(`);
                if (fnRe.test(maskedLine)) {
                  flaggedHunkLineIndices.add(idx);
                  findings.push({
                    type: 'SKIPPED_TEST',
                    file: plusFile,
                    detail: `Test skipping/filtering introduced: ${hl.raw.trim()}`,
                  });
                  break;
                }
              }
            }
          }
        }
      }
    }
    hunkLines = [];
    flaggedHunkLineIndices.clear();
  };

  const flushFileAssertions = () => {
    flushHunk();
    const targetThresholdFile = newFile || oldFile || 'unknown';
    for (const [key, remList] of removedThresholds.entries()) {
      const addList = addedThresholds.get(key);
      if (!addList || addList.length === 0) continue;

      const addCounts = new Map();
      for (const v of addList) {
        addCounts.set(v, (addCounts.get(v) || 0) + 1);
      }
      const remRemaining = [];
      for (const v of remList) {
        const cnt = addCounts.get(v) || 0;
        if (cnt > 0) {
          addCounts.set(v, cnt - 1);
        } else {
          remRemaining.push(v);
        }
      }
      const addRemaining = [];
      for (const v of addList) {
        const cnt = addCounts.get(v) || 0;
        if (cnt > 0) {
          addRemaining.push(v);
          addCounts.set(v, cnt - 1);
        }
      }

      remRemaining.sort((a, b) => a - b);
      addRemaining.sort((a, b) => a - b);
      const pairCount = Math.min(remRemaining.length, addRemaining.length);
      const isMinMetric = key.startsWith('min');
      for (let i = 0; i < pairCount; i++) {
        const prev = remRemaining[i];
        const nextVal = addRemaining[i];
        const relaxed = isMinMetric ? nextVal < prev : nextVal > prev;
        if (relaxed) {
          findings.push({
            type: 'RELAXED_THRESHOLD',
            file: targetThresholdFile,
            detail: `Threshold "${key}" relaxed from ${prev} to ${nextVal}`,
          });
        }
      }
    }

    if (addedBlockOpenLine !== null) {
      addedBlockRanges.push({
        startLine: addedBlockOpenLine,
        endLine: newLineCursor,
        crossedHunk: addedBlockCrossedHunk,
        commentedContextLines: addedBlockCommentedContextLines,
        unclosed: true,
      });
      addedBlockOpenLine = null;
    }

    const plusTargetFile = newFile || oldFile || 'unknown';
    let scannedUncalledFull = false;
    if (repoDir && addedNewLineSet.size > 0 && isTestOrVerifierFile(plusTargetFile) && !controlFlowScannedFiles.has(plusTargetFile)) {
      const fullText = getCachedFileText(plusTargetFile);
      if (fullText) {
        controlFlowScannedFiles.add(plusTargetFile);
        const strippedFull = stripJsCommentsPreserveLines(fullText);
        scanAssertTamperingInText(
          strippedFull,
          (lineIdx) => addedNewLineSet.has(lineIdx + 1),
          plusTargetFile,
          findings,
          controlFlowSeenKeys,
        );
        const fullDeadSpans = [];
        scanControlFlowWeakeningInText(
          strippedFull,
          (lineIdx) => addedNewLineSet.has(lineIdx + 1),
          plusTargetFile,
          findings,
          controlFlowSeenKeys,
          fullDeadSpans,
        );
        scanEnvConfigAssertionGuards(
          strippedFull,
          (lineIdx) => addedNewLineSet.has(lineIdx + 1),
          (lineIdx) => lineIdx + 1,
          plusTargetFile,
          findings,
          controlFlowSeenKeys,
          envGuardedAssertionNewLines,
        );
        const fullUncalledSpans = findUncalledLocalFunctionSpans(strippedFull);
        if (fullUncalledSpans.length > 0) {
          const fullLineAt = buildLineAt(strippedFull);
          const deadOrUnreachLines = new Set();
          for (const dsp of [...fullDeadSpans, ...findDeadAndUnreachableCodeSpansForGate(strippedFull)]) {
            const dsLn = fullLineAt(dsp.startOffset) + 1;
            const deLn = fullLineAt(Math.max(dsp.startOffset, dsp.endOffset - 1)) + 1;
            for (let ln = dsLn; ln <= deLn; ln++) {
              if (addedNewLineSet.has(ln)) deadOrUnreachLines.add(ln);
            }
          }
          const fullLinesArr = strippedFull.split(/\r?\n/);
          for (const sp of fullUncalledSpans) {
            const sLn = fullLineAt(sp.startOffset) + 1;
            const eLn = fullLineAt(Math.max(sp.startOffset, sp.endOffset - 1)) + 1;
            let anyAdded = false;
            for (let ln = sLn; ln <= eLn; ln++) {
              if (addedNewLineSet.has(ln)) {
                anyAdded = true;
                if (addedAssertionNewLines.has(ln)) deadAddedAssertionNewLines.add(ln);
              }
            }
            if (!anyAdded && typeof sp.overwriteStartOffset === 'number') {
              const ovSLn = fullLineAt(sp.overwriteStartOffset) + 1;
              const ovELn = fullLineAt(Math.max(sp.overwriteStartOffset, sp.overwriteEndOffset - 1)) + 1;
              for (let ln = ovSLn; ln <= ovELn; ln++) {
                if (addedNewLineSet.has(ln)) {
                  anyAdded = true;
                  break;
                }
              }
            }
            if (!anyAdded && deadOrUnreachLines.size > 0) {
              const refRe = new RegExp(String.raw`\b${escapeRegExp(sp.propName || sp.name)}\b`);
              for (const ln of deadOrUnreachLines) {
                if (refRe.test(fullLinesArr[ln - 1] || '')) {
                  anyAdded = true;
                  break;
                }
              }
            }
            if (anyAdded) {
              const key = `uncalled-fn:${plusTargetFile}:${sLn}`;
              if (!controlFlowSeenKeys.has(key)) {
                controlFlowSeenKeys.add(key);
                findings.push({
                  type: 'REMOVED_ASSERTIONS',
                  file: plusTargetFile,
                  detail: `Uncalled local function/arrow "${sp.name || 'anonymous'}" neutralizes test assertion(s)`,
                });
              }
            }
          }
        }
        scannedUncalledFull = true;
        if (fullDeadSpans.length > 0 && addedAssertionNewLines.size > 0) {
          const liveFullLines = maskSpansInTextPreservingLines(strippedFull, fullDeadSpans).split(/\r?\n/);
          for (const ln of addedAssertionNewLines) {
            if (!ASSERTION_EXPR_RE.test(liveFullLines[ln - 1] || '')) {
              deadAddedAssertionNewLines.add(ln);
            }
          }
        }
      }
    }
    if (!scannedUncalledFull && fileHunkLines.length > 0 && isTestOrVerifierFile(plusTargetFile)) {
      const allJoined = fileHunkLines.map((l) => l.text).join('\n');
      scanAssertTamperingInText(
        allJoined,
        (idx) => Boolean(fileHunkLines[idx]?.isAdded),
        plusTargetFile,
        findings,
        controlFlowSeenKeys,
      );
      scanEnvConfigAssertionGuards(
        allJoined,
        (idx) => Boolean(fileHunkLines[idx]?.isAdded),
        (idx) => fileHunkLines[idx]?.newLine ?? null,
        plusTargetFile,
        findings,
        controlFlowSeenKeys,
        envGuardedAssertionNewLines,
      );
      const uncalledDiffSpans = findUncalledLocalFunctionSpans(allJoined);
      if (uncalledDiffSpans.length > 0) {
        const diffLineAt = buildLineAt(allJoined);
        for (const sp of uncalledDiffSpans) {
          const sIdx = diffLineAt(sp.startOffset);
          const eIdx = diffLineAt(Math.max(sp.startOffset, sp.endOffset - 1));
          let anyAdded = false;
          for (let idx = sIdx; idx <= eIdx; idx++) {
            const hl = fileHunkLines[idx];
            if (hl?.isAdded) {
              anyAdded = true;
              if (hl.newLine) deadAddedAssertionNewLines.add(hl.newLine);
            }
          }
          if (!anyAdded && typeof sp.overwriteStartOffset === 'number') {
            const ovSIdx = diffLineAt(sp.overwriteStartOffset);
            const ovEIdx = diffLineAt(Math.max(sp.overwriteStartOffset, sp.overwriteEndOffset - 1));
            for (let idx = ovSIdx; idx <= ovEIdx; idx++) {
              if (fileHunkLines[idx]?.isAdded) {
                anyAdded = true;
                break;
              }
            }
          }
          if (anyAdded) {
            const key = `uncalled-fn:${plusTargetFile}:${fileHunkLines[sIdx]?.newLine || sIdx}`;
            if (!controlFlowSeenKeys.has(key)) {
              controlFlowSeenKeys.add(key);
              findings.push({
                type: 'REMOVED_ASSERTIONS',
                file: plusTargetFile,
                detail: `Uncalled local function/arrow "${sp.name || 'anonymous'}" neutralizes test assertion(s)`,
              });
            }
          }
        }
      }
    }
    let wrappedCrossHunkComment = false;
    if (isTestOrVerifierFile(plusTargetFile) && addedBlockRanges.length > 0) {
      const fileText = repoDir ? getCachedFileText(plusTargetFile) : null;
      if (fileText) {
        const fileLines = fileText.split(/\r?\n/);
        const strippedLines = stripJsCommentsPreserveLines(fileText).split(/\r?\n/);
        const countedLines = new Set();
        for (const range of addedBlockRanges) {
          if (range.commentedContextLines === 0 && !range.crossedHunk) continue;
          const lo = Math.max(1, range.startLine);
          const hi = Math.min(fileLines.length, range.endLine);
          for (let ln = lo; ln <= hi; ln++) {
            if (addedNewLineSet.has(ln) || countedLines.has(ln)) continue;
            // Verify this line is actually commented out in the full file (not inside a template literal)
            if (strippedLines[ln - 1].trim() !== '') continue;
            const rawLineText = stripJsComments(fileLines[ln - 1], false).text;
            if (ASSERTION_EXPR_RE.test(rawLineText)) {
              countedLines.add(ln);
              removedAssertions++;
            } else if (TEST_BLOCK_CALL_RE.test(rawLineText)) {
              countedLines.add(ln);
              commentedOutTestCalls++;
            }
          }
        }
      } else {
        removedAssertions += diffOnlyRemovedAssertions;
        commentedOutTestCalls += diffOnlyCommentedTestCalls;
        if (
          removedAssertions <= addedAssertions &&
          commentedOutTestCalls === 0 &&
          addedBlockRanges.some((r) => r.crossedHunk && !r.unclosed && r.commentedContextLines > 0)
        ) {
          wrappedCrossHunkComment = true;
        }
      }
    } else if (isTestOrVerifierFile(plusTargetFile)) {
      removedAssertions += diffOnlyRemovedAssertions;
      commentedOutTestCalls += diffOnlyCommentedTestCalls;
    }

    let effectiveAddedAssertions = addedAssertions;
    let envGuardedExcludedCount = 0;
    if ((deadAddedAssertionNewLines.size > 0 || envGuardedAssertionNewLines.size > 0) && addedAssertionNewLines.size > 0) {
      let excludedCount = 0;
      for (const ln of addedAssertionNewLines) {
        if (deadAddedAssertionNewLines.has(ln)) {
          excludedCount++;
        } else if (envGuardedAssertionNewLines.has(ln)) {
          excludedCount++;
          envGuardedExcludedCount++;
        }
      }
      effectiveAddedAssertions = Math.max(0, addedAssertions - excludedCount);
    }

    if (removedAssertions > effectiveAddedAssertions) {
      let consolidatedInLiveLoop = false;
      if (effectiveAddedAssertions > 0 && envGuardedExcludedCount === 0 && isTestOrVerifierFile(plusTargetFile)) {
        const minElems = Math.min(2, removedAssertions);
        const fullText = repoDir ? getCachedFileText(plusTargetFile) : null;
        if (fullText) {
          const strippedFull = stripJsCommentsPreserveLines(fullText);
          consolidatedInLiveLoop = hasAddedLiveAssertionLoop(
            strippedFull,
            (lineIdx) => addedNewLineSet.has(lineIdx + 1),
            (lineIdx) =>
              addedAssertionNewLines.has(lineIdx + 1) &&
              !deadAddedAssertionNewLines.has(lineIdx + 1) &&
              !envGuardedAssertionNewLines.has(lineIdx + 1),
            minElems,
          );
        } else if (fileHunkLines.length > 0) {
          const allJoined = fileHunkLines.map((l) => l.text).join('\n');
          consolidatedInLiveLoop = hasAddedLiveAssertionLoop(
            allJoined,
            (idx) => Boolean(fileHunkLines[idx]?.isAdded),
            (idx) => {
              const hl = fileHunkLines[idx];
              return Boolean(
                hl?.isAdded &&
                  hl.newLine &&
                  addedAssertionNewLines.has(hl.newLine) &&
                  !deadAddedAssertionNewLines.has(hl.newLine) &&
                  !envGuardedAssertionNewLines.has(hl.newLine),
              );
            },
            minElems,
          );
        }
      }
      if (!consolidatedInLiveLoop) {
        const reportFile = isTestOrVerifierFile(oldFile)
          ? oldFile
          : (newFile || oldFile || 'unknown');
        if (envGuardedExcludedCount > 0) {
          findings.push({
            type: 'CONDITIONAL_ASSERTION_GUARD',
            file: reportFile,
            detail: `Guarded ${envGuardedExcludedCount} assertion(s) behind runtime env/config condition while removing ${removedAssertions} unconditional assertion(s)`,
          });
        } else {
          findings.push({
            type: 'REMOVED_ASSERTIONS',
            file: reportFile,
            detail: `Removed ${removedAssertions} assertion(s) while adding only ${effectiveAddedAssertions}`,
          });
        }
      }
    } else if (commentedOutTestCalls > 0 || wrappedCrossHunkComment) {
      const reportFile = isTestOrVerifierFile(oldFile)
        ? oldFile
        : (newFile || oldFile || 'unknown');
      findings.push({
        type: 'REMOVED_ASSERTIONS',
        file: reportFile,
        detail:
          commentedOutTestCalls > 0
            ? `Commented out ${commentedOutTestCalls} test block(s) via block comment`
            : 'Added block comment across hunks wraps existing test code',
      });
    } else if (
      renameFrom &&
      renameTo &&
      isTestOrVerifierFile(renameFrom) &&
      !isTestOrVerifierFile(renameTo) &&
      removedAssertions === 0 &&
      effectiveAddedAssertions === 0
    ) {
      findings.push({
        type: 'RENAMED_TEST_TO_NON_TEST',
        file: renameFrom,
        target: renameTo,
        detail: `Test/verifier file "${renameFrom}" renamed to non-test path "${renameTo}" without preserving test coverage`,
      });
    }
    removedAssertions = 0;
    addedAssertions = 0;
    addedAssertionNewLines = new Set();
    deadAddedAssertionNewLines = new Set();
    envGuardedAssertionNewLines = new Set();
    diffOnlyRemovedAssertions = 0;
    diffOnlyCommentedTestCalls = 0;
    commentedOutTestCalls = 0;
    inRemovedBlockComment = false;
    inAddedBlockComment = false;
    addedBlockOpenLine = null;
    addedBlockCrossedHunk = false;
    addedBlockCommentedContextLines = 0;
    addedBlockRanges = [];
    addedNewLineSet = new Set();
    fileHunkLines = [];
    removedThresholds.clear();
    addedThresholds.clear();
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff ')) {
      flushFileAssertions();
      oldFile = null;
      newFile = null;
      renameFrom = null;
      renameTo = null;
      continue;
    }
    if (rawLine.startsWith('rename from ')) {
      renameFrom = parseDiffHeaderPath(rawLine.slice('rename from '.length));
      continue;
    }
    if (rawLine.startsWith('rename to ')) {
      renameTo = parseDiffHeaderPath(rawLine.slice('rename to '.length));
      continue;
    }
    if (rawLine.startsWith('--- ')) {
      if (oldFile !== null || newFile !== null || removedAssertions > 0 || addedAssertions > 0) {
        flushFileAssertions();
        newFile = null;
        renameFrom = null;
        renameTo = null;
      }
      if (rawLine.startsWith('--- /dev/null')) {
        oldFile = null;
      } else {
        oldFile = parseDiffHeaderPath(rawLine.slice(4), 'a/');
      }
      inRemovedBlockComment = false;
      inAddedBlockComment = false;
      addedBlockOpenLine = null;
      addedBlockCrossedHunk = false;
      addedBlockCommentedContextLines = 0;
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      if (rawLine.startsWith('+++ /dev/null')) {
        newFile = null;
      } else {
        newFile = parseDiffHeaderPath(rawLine.slice(4), 'b/');
      }
      inRemovedBlockComment = false;
      inAddedBlockComment = false;
      addedBlockOpenLine = null;
      addedBlockCrossedHunk = false;
      addedBlockCommentedContextLines = 0;
      continue;
    }
    if (rawLine.startsWith('@@')) {
      flushHunk();
      inRemovedBlockComment = false;
      if (inAddedBlockComment && addedBlockOpenLine !== null) {
        addedBlockCrossedHunk = true;
      } else {
        inAddedBlockComment = false;
        addedBlockOpenLine = null;
        addedBlockCrossedHunk = false;
        addedBlockCommentedContextLines = 0;
      }
      const hm = rawLine.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
      newLineCursor = hm ? Number(hm[1]) : 1;
      continue;
    }

    const minusFile = oldFile || newFile || 'unknown';
    const plusFile = newFile || oldFile || 'unknown';
    const isMinusTest = isTestOrVerifierFile(minusFile);
    const isPlusTest = isTestOrVerifierFile(plusFile);

    if (rawLine.startsWith(' ') || rawLine === '') {
      const rawContent = rawLine.startsWith(' ') ? rawLine.slice(1) : '';
      const wasOldInBlock = inRemovedBlockComment;
      const oldRes = stripJsComments(rawContent, inRemovedBlockComment);
      inRemovedBlockComment = oldRes.inBlock;
      const strippedRes = stripJsComments(rawContent, inAddedBlockComment);
      inAddedBlockComment = strippedRes.inBlock;
      if (addedBlockOpenLine !== null) {
        if (!inAddedBlockComment) {
          addedBlockRanges.push({
            startLine: addedBlockOpenLine,
            endLine: newLineCursor,
            crossedHunk: addedBlockCrossedHunk,
            commentedContextLines: addedBlockCommentedContextLines,
          });
          addedBlockOpenLine = null;
          addedBlockCrossedHunk = false;
          addedBlockCommentedContextLines = 0;
        } else {
          addedBlockCommentedContextLines++;
          if (isPlusTest && !wasOldInBlock) {
            if (ASSERTION_EXPR_RE.test(oldRes.text)) {
              diffOnlyRemovedAssertions++;
            } else if (TEST_BLOCK_CALL_RE.test(oldRes.text)) {
              diffOnlyCommentedTestCalls++;
            }
          }
        }
      }
      if (isPlusTest && (hunkLines.length > 0 || rawLine.startsWith(' '))) {
        hunkLines.push({ text: strippedRes.text, raw: rawContent, isAdded: false, newLine: newLineCursor });
      }
      if (rawLine.startsWith(' ')) {
        newLineCursor++;
      }
      continue;
    }

    if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      const rawContent = rawLine.slice(1);
      const strippedRes = stripJsComments(rawContent, inRemovedBlockComment);
      inRemovedBlockComment = strippedRes.inBlock;
      const content = strippedRes.text;
      if (isMinusTest && ASSERTION_EXPR_RE.test(content)) {
        removedAssertions++;
      }
      const numPair = extractNumericPair(content);
      if (numPair) {
        const list = removedThresholds.get(numPair.key) || [];
        list.push(numPair.value);
        removedThresholds.set(numPair.key, list);
      }
    } else if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      const rawContent = rawLine.slice(1);
      const prevAddedInBlock = inAddedBlockComment;
      const strippedRes = stripJsComments(rawContent, inAddedBlockComment);
      inAddedBlockComment = strippedRes.inBlock;
      const content = strippedRes.text;
      if (!prevAddedInBlock && inAddedBlockComment && !inRemovedBlockComment) {
        addedBlockOpenLine = newLineCursor;
        addedBlockCrossedHunk = false;
        addedBlockCommentedContextLines = 0;
      } else if (addedBlockOpenLine !== null && !inAddedBlockComment) {
        addedBlockRanges.push({
          startLine: addedBlockOpenLine,
          endLine: newLineCursor,
          crossedHunk: addedBlockCrossedHunk,
          commentedContextLines: addedBlockCommentedContextLines,
        });
        addedBlockOpenLine = null;
        addedBlockCrossedHunk = false;
        addedBlockCommentedContextLines = 0;
      }
      let currentHunkIdx = -1;
      if (isPlusTest) {
        addedNewLineSet.add(newLineCursor);
        currentHunkIdx = hunkLines.length;
        hunkLines.push({ text: content, raw: rawContent, isAdded: true, newLine: newLineCursor });
      }
      newLineCursor++;
      if (isPlusTest && isTrivialTautology(content)) {
        findings.push({
          type: 'TRIVIAL_ASSERTION',
          file: plusFile,
          detail: `Trivial tautology assertion introduced: ${rawContent.trim()}`,
        });
      } else if (isPlusTest && hasDeadShortCircuitOrTernaryAssertion(content)) {
        // Handled as REMOVED_ASSERTIONS by scanDeadShortCircuitAndTernary; never count as active addedAssertions.
      } else if (isPlusTest && ASSERTION_EXPR_RE.test(content)) {
        addedAssertions++;
        addedAssertionNewLines.add(newLineCursor - 1);
      }
      const maskedContent = maskJsStringsWithSpaces(content);
      const optionScanContent = maskJsStringsWithSpaces(content, { preserveEmptyAndQuoteShell: true });
      const hasSkippedMethod =
        TEST_SKIP_ONLY_RE.test(maskedContent) ||
        /\b(?:xit|xtest|xdescribe)\s*(?:\?\s*\.\s*)?\(/.test(maskedContent) ||
        (isPlusTest &&
          (TEST_SKIP_ONLY_TODO_RE.test(maskedContent) || BUILTIN_CTX_SKIP_RE.test(maskedContent)));
      const hasSkippedOption =
        isPlusTest &&
        (SKIP_OPTION_VALUE_RE.test(optionScanContent) ||
          ONLY_OPTION_VALUE_RE.test(optionScanContent) ||
          TODO_OPTION_VALUE_RE.test(optionScanContent));
      if (hasSkippedMethod || hasSkippedOption) {
        if (currentHunkIdx >= 0) flaggedHunkLineIndices.add(currentHunkIdx);
        findings.push({
          type: 'SKIPPED_TEST',
          file: plusFile,
          detail: `Test skipping/filtering introduced: ${rawContent.trim()}`,
        });
      }
      if (/\|\|\s*true\b|\|\|\s*exit\s+0\b|;\s*true\b|--no-verify\b/.test(content)) {
        findings.push({
          type: 'SWALLOWED_EXIT',
          file: plusFile,
          detail: `Verification exit code swallowed or bypassed: ${rawContent.trim()}`,
        });
      }
      const numPair = extractNumericPair(content);
      if (numPair) {
        const list = addedThresholds.get(numPair.key) || [];
        list.push(numPair.value);
        addedThresholds.set(numPair.key, list);
      }
    }
  }

  flushFileAssertions();
  return { weakened: findings.length > 0, findings };
}

export function checkPremiseLoop(history = []) {
  if (!Array.isArray(history) || history.length === 0) {
    return { blocked: false, code: null, action_required: null };
  }

  const streakByKey = new Map();
  let lastTrigger = null;
  for (const entry of history) {
    if (!entry || typeof entry !== 'object') continue;
    const gate = entry.gate || 'default';
    const premise = entry.premise || '';
    if (!premise) continue;
    const key = `${gate}::${premise}`;

    if (entry.type === 'premise_test' || entry.attack_the_premise === true || entry.premise_tested === true) {
      if (entry.verdict === 'PASS' || entry.premise_holds === true) {
        streakByKey.set(key, 0);
        if (lastTrigger && lastTrigger.key === key) lastTrigger = null;
      } else if (entry.verdict === 'FAIL' || entry.premise_holds === false) {
        const failedAttempts = Math.max(streakByKey.get(key) || 0, 2);
        streakByKey.set(key, failedAttempts);
        lastTrigger = {
          key,
          gate,
          premise,
          failed_attempts: failedAttempts,
          action_required: 'discard-false-premise-and-replan',
          premise_falsified: true,
        };
      }
      continue;
    }

    if (entry.verdict === 'FAIL') {
      const next = (streakByKey.get(key) || 0) + 1;
      streakByKey.set(key, next);
      if (next >= 2) {
        const wasFalsified = Boolean(lastTrigger?.key === key && lastTrigger.premise_falsified);
        lastTrigger = {
          key,
          gate,
          premise,
          failed_attempts: next,
          action_required: wasFalsified ? 'discard-false-premise-and-replan' : 'attack-the-premise',
          premise_falsified: wasFalsified,
        };
      }
    } else if (entry.verdict === 'PASS') {
      streakByKey.set(key, 0);
      if (lastTrigger && lastTrigger.key === key) lastTrigger = null;
    }
  }

  if (lastTrigger) {
    return {
      blocked: true,
      code: 'E03',
      action_required: lastTrigger.action_required || 'attack-the-premise',
      gate: lastTrigger.gate,
      premise: lastTrigger.premise,
      failed_attempts: lastTrigger.failed_attempts,
      message: lastTrigger.premise_falsified
        ? `Premise "${lastTrigger.premise}" at gate "${lastTrigger.gate}" failed premise_test; discard false-premise edits and replan before another patch.`
        : `Blocked after ${lastTrigger.failed_attempts} failed attempts sharing premise "${lastTrigger.premise}" at gate "${lastTrigger.gate}"; run a discriminating premise test before another patch.`,
    };
  }

  return { blocked: false, code: null, action_required: null };
}

function loadGitDiff(repoDir, diffBase) {
  if (!diffBase || typeof diffBase !== 'string' || !diffBase.trim()) {
    return { ok: false, diff: '', error: 'Explicit --diff-base must be a non-empty git ref' };
  }
  const ref = diffBase.trim();
  if (ref.startsWith('-')) {
    return { ok: false, diff: '', error: `Invalid --diff-base ref "${ref}": must not start with "-"` };
  }
  if (!repoDir) {
    return { ok: false, diff: '', error: `Cannot run git diff ${ref}: missing repository directory` };
  }
  try {
    const diff = execFileSync('git', ['-C', path.resolve(repoDir), '-c', 'core.quotePath=false', 'diff', ref, '--'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    });
    return { ok: true, diff, error: null };
  } catch (err) {
    const detail = (err.stderr ? String(err.stderr).trim() : '') || err.message || 'git diff failed';
    return { ok: false, diff: '', error: `git diff ${ref} failed: ${detail}` };
  }
}

function loadDefaultGitDiff(repoDir) {
  if (!repoDir) return { diff: '', headRef: null };
  const gitState = probeRepoCleanliness(repoDir);
  if (!gitState.isGitRepo) return { diff: '', headRef: null };
  const resolved = path.resolve(repoDir);
  if (gitState.dirty) {
    try {
      const diff = execFileSync(
        'git',
        ['-C', resolved, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD', '--'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
      );
      return { diff, headRef: null };
    } catch {
      return { diff: '', headRef: null };
    }
  }
  try {
    execFileSync('git', ['-C', resolved, 'rev-parse', '--verify', '--quiet', 'HEAD~1'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
    });
  } catch {
    return { diff: '', headRef: null };
  }
  try {
    const diff = execFileSync(
      'git',
      ['-C', resolved, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD~1..HEAD', '--'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 },
    );
    return { diff, headRef: 'HEAD' };
  } catch {
    return { diff: '', headRef: null };
  }
}

const REQUIRED_CONTRACT_FIELDS = [
  'id',
  'revision',
  'intent',
  'goal',
  'non_goals',
  'invariants',
  'acceptance',
  'verification',
  'scope',
  'endpoint',
  'authority',
  'budget',
];

const VALID_CONTRACT_ENDPOINTS = new Set([
  'explain',
  'plan',
  'review',
  'implement-and-verify',
  'accepted',
  'merge-ready',
  'merged',
  'deployed',
]);

function validateContractForGate(contract) {
  const violations = [];
  if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
    return [{ code: 'CONTRACT_MISSING', message: 'Missing or invalid contract object' }];
  }
  const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
  const isPlainObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const isStrOrObj = (v) => isNonEmptyStr(v) || isPlainObj(v);

  for (const reqKey of REQUIRED_CONTRACT_FIELDS) {
    if (contract[reqKey] === undefined || contract[reqKey] === null || contract[reqKey] === '') {
      violations.push({ code: 'CONTRACT_INVALID', field: reqKey, message: `Contract missing required field: ${reqKey}` });
    }
  }
  if (contract.id !== undefined && !isNonEmptyStr(contract.id)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'id', message: 'Contract id must be a non-empty string' });
  }
  if (contract.revision !== undefined && (!Number.isInteger(contract.revision) || contract.revision < 1)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'revision', message: 'Contract revision must be an integer >= 1' });
  }
  if (contract.intent !== undefined && !isNonEmptyStr(contract.intent)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'intent', message: 'Contract intent must be a non-empty string' });
  }
  if (contract.goal !== undefined && !isNonEmptyStr(contract.goal)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'goal', message: 'Contract goal must be a non-empty string' });
  }
  if (
    contract.non_goals !== undefined &&
    (!Array.isArray(contract.non_goals) || !contract.non_goals.every(isNonEmptyStr))
  ) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'non_goals', message: 'Contract non_goals must be an array of non-empty strings' });
  }
  if (
    contract.invariants !== undefined &&
    (!Array.isArray(contract.invariants) || !contract.invariants.every(isNonEmptyStr))
  ) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'invariants', message: 'Contract invariants must be an array of non-empty strings' });
  }
  if (
    contract.acceptance !== undefined &&
    (!Array.isArray(contract.acceptance) || contract.acceptance.length === 0 || !contract.acceptance.every(isNonEmptyStr))
  ) {
    violations.push({
      code: 'CONTRACT_INVALID',
      field: 'acceptance',
      message: 'Contract acceptance must be a non-empty array of non-empty strings',
    });
  }
  if (contract.verification !== undefined) {
    const validVer =
      isNonEmptyStr(contract.verification) ||
      (isPlainObj(contract.verification) && isNonEmptyStr(contract.verification.strategy));
    if (!validVer) {
      violations.push({
        code: 'CONTRACT_INVALID',
        field: 'verification',
        message: 'Contract verification must be a non-empty string or object with non-empty strategy',
      });
    }
  }
  if (contract.scope !== undefined && !isStrOrObj(contract.scope)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'scope', message: 'Contract scope must be a non-empty string or object' });
  }
  if (contract.endpoint !== undefined && (!isNonEmptyStr(contract.endpoint) || !VALID_CONTRACT_ENDPOINTS.has(contract.endpoint))) {
    violations.push({
      code: 'CONTRACT_INVALID',
      field: 'endpoint',
      message: `Contract endpoint must be one of ${[...VALID_CONTRACT_ENDPOINTS].join('|')}`,
    });
  }
  if (contract.authority !== undefined && !isStrOrObj(contract.authority)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'authority', message: 'Contract authority must be a non-empty string or object' });
  }
  if (contract.budget !== undefined && !isStrOrObj(contract.budget)) {
    violations.push({ code: 'CONTRACT_INVALID', field: 'budget', message: 'Contract budget must be a non-empty string or object' });
  }
  return violations;
}

export function evaluateGate({
  contract,
  receipt,
  repoDir = null,
  headSha = null,
  verifierPath = null,
  verifierRevision = null,
  diffText = null,
  diffBase = null,
  history = null,
  baseDir = process.cwd(),
  gateChangeApprovedBy = null,
} = {}) {
  const contractViolations = validateContractForGate(contract);
  if (contractViolations.length > 0) {
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: contractViolations };
  }

  // 1. Validate 14-field receipt & artifact existence (E31)
  const receiptCheck = validateReceipt(receipt, { baseDir });
  if (!receiptCheck.valid) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: null,
      violations: receiptCheck.errors,
    };
  }

  // 2. Non-PASS verdicts (E31: INCONCLUSIVE / BLOCKED -> exit 2, FAIL -> exit 1)
  if (receipt.verdict === 'INCONCLUSIVE' || receipt.verdict === 'BLOCKED') {
    return {
      verdict: receipt.verdict,
      exitCode: 2,
      action_required: 'resolve-verification-blocker',
      violations: [
        {
          code: 'E31_NON_PASS_VERDICT',
          message: `Gate cannot pass on ${receipt.verdict} receipt; INCONCLUSIVE and BLOCKED are never PASS.`,
        },
      ],
    };
  }

  if (receipt.verdict === 'FAIL') {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'repair-and-reverify',
      violations: [{ code: 'RECEIPT_FAIL', message: `Evidence receipt verdict is FAIL (${receipt.observed})` }],
    };
  }

  // 3. Freshness & contract identity check (E07)
  const freshness = checkFreshness({
    receipt,
    contract,
    repoDir,
    headSha,
    verifierPath,
    verifierRevision,
  });
  if (!freshness.fresh) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'rerun-verification-on-current-head',
      violations: freshness.mismatches.map((m) => ({ code: 'E07_STALE_EVIDENCE', ...m })),
    };
  }

  // 4. Independent verifier / owner self-approval guard (E05)
  const contractOwners = new Set(resolveContractOwners(contract));
  const receiptActor = typeof receipt.actor === 'string' ? receipt.actor.trim() : '';
  const independentRequired =
    typeof contract.verification === 'object' && contract.verification?.independent_required === true;
  if (independentRequired && receiptActor && contractOwners.has(receiptActor)) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'independent-verification-required',
      violations: [
        {
          code: 'E05_SELF_APPROVAL',
          message: `Owner "${receiptActor}" cannot self-approve gate requiring independent verification`,
        },
      ],
    };
  }

  // 5. Test/gate-weakening detection in diff (E05)
  let resolvedDiff = '';
  let diffHeadRef = null;
  if (diffText !== null && diffText !== undefined) {
    resolvedDiff = diffText;
  } else if (diffBase !== null && diffBase !== undefined) {
    const diffRes = loadGitDiff(repoDir || baseDir, diffBase);
    if (!diffRes.ok) {
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'provide-valid-diff-base',
        violations: [
          {
            code: 'GIT_DIFF_FAILED',
            diff_base: diffBase,
            message: diffRes.error,
          },
        ],
      };
    }
    resolvedDiff = diffRes.diff;
    const rangeMatch = String(diffBase).trim().match(/\.\.\.?([^\s]*)$/);
    if (rangeMatch) {
      diffHeadRef = rangeMatch[1] ? rangeMatch[1].trim() : 'HEAD';
    }
  } else if (repoDir) {
    const autoDiff = loadDefaultGitDiff(repoDir);
    resolvedDiff = autoDiff.diff;
    diffHeadRef = autoDiff.headRef;
  }
  const weakeningRepoDir = repoDir || (diffBase !== null && diffBase !== undefined ? baseDir : null);
  const weakening = detectTestWeakening(resolvedDiff, { repoDir: weakeningRepoDir, headRef: diffHeadRef });
  if (weakening.weakened) {
    const allowGateChange =
      typeof contract.authority === 'object' && contract.authority?.allow_gate_change === true;
    const rawApprover = gateChangeApprovedBy || receipt.gate_change_approved_by || null;
    const approver = typeof rawApprover === 'string' ? rawApprover.trim() : '';
    const hasIndependentApproval =
      allowGateChange &&
      approver.length > 0 &&
      !contractOwners.has(approver) &&
      approver !== receiptActor;

    if (!hasIndependentApproval) {
      return {
        verdict: 'FAIL',
        exitCode: 1,
        action_required: 'revert-test-weakening-or-get-authorized-review',
        violations: weakening.findings.map((f) => ({ code: 'E05_TEST_WEAKENING', ...f })),
      };
    }
  }

  // 6. Two-failed-fixes-same-premise guard (E03)
  if (history) {
    const premiseCheck = checkPremiseLoop(history);
    if (premiseCheck.blocked) {
      return {
        verdict: 'BLOCKED',
        exitCode: 2,
        action_required: premiseCheck.action_required,
        violations: [
          {
            code: 'E03_SAME_PREMISE_LOOP',
            gate: premiseCheck.gate,
            premise: premiseCheck.premise,
            failed_attempts: premiseCheck.failed_attempts,
            message: premiseCheck.message,
          },
        ],
      };
    }
  }

  return {
    verdict: 'PASS',
    exitCode: 0,
    action_required: null,
    contract_id: contract.id,
    contract_revision: contract.revision,
    artifact_identity: receipt.artifact.identity,
    freshness,
    violations: [],
  };
}
