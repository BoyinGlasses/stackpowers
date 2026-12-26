// Assertion-weighting and semantic-downgrade helpers for detectSurfaceWeakening.

const WEAK_TYPEOF_RE =
  /^typeof\s+[\s\S]+?\s*(?:===?|!==?)\s*['"`](?:undefined|object|boolean|number|bigint|string|symbol|function)['"`]$/;
const WEAK_NULLISH_RE = /^[^=!<>]+?\s*!==?\s*(?:undefined|null)$/;
const WEAK_BOOLEAN_RE = /^Boolean\s*\([\s\S]+\)$/;
const WEAK_BARE_EXPR_RE =
  /^[A-Za-z_$][\w$]*(?:\s*(?:\?\.)?\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*(?:\d+|['"][^'"]+['"])\s*\])*$/;
const EMPTY_LITERAL_LOOP_RE =
  /(?:\[\s*\]\s*\.\s*forEach\s*\(|for\s*\(\s*(?:const|let|var)\s+[^)]+?\s+(?:of|in)\s+(?:\[\s*\]|\{\s*\})\s*\)|for\s*\([^;]*;\s*(?:false|0|[A-Za-z_$][\w$]*\s*<\s*0)\s*;)/;
const REAL_ASSERT_RE =
  /\b(?:assert(?:\s*\.\s*(?!fail\b)[A-Za-z_$][\w$]*|\s*\()|expect\s*\(|strictEqual\s*\(|deepStrictEqual\s*\(|deepEqual\s*\(|assert_(?:eq|ne)?!\s*\()/;
const ANY_ASSERT_RE =
  /\b(?:assert(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\()|expect\s*\(|strictEqual\s*\(|deepStrictEqual\s*\(|deepEqual\s*\(|assert_(?:eq|ne)?!\s*\()/;
const RETHROW_OR_FAIL_RE =
  /\bthrow\b|\bassert\s*\.\s*fail\s*\(|\bexpect\s*\.\s*fail\s*\(|\bt\s*\.\s*(?:Fatal|Fatalf|Error|Errorf|Fail|FailNow)\s*\(|\bprocess\s*\.\s*exit\s*\(\s*[1-9]|\bPromise\s*\.\s*reject\s*\(|\bpytest\s*\.\s*fail\s*\(/;

export function stepDepthState(state, ch) {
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

export function readBalancedDelimiter(text, openIdx, openCh, closeCh) {
  if (!text || text[openIdx] !== openCh) return null;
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
    else if (ch === openCh) depth++;
    else if (ch === closeCh && --depth === 0) return { content: text.slice(openIdx + 1, i), endIdx: i };
  }
  return null;
}

export function readBalancedParens(text, openIdx) {
  return readBalancedDelimiter(text, openIdx, '(', ')');
}

export function readBalancedBrackets(text, openIdx) {
  return readBalancedDelimiter(text, openIdx, '[', ']');
}

export function readBalancedBraces(text, openIdx) {
  return readBalancedDelimiter(text, openIdx, '{', '}');
}

export function splitTopLevelArgs(expr) {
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

function findTopLevelColon(entry) {
  const st = { p: 0, b: 0, c: 0, quote: null };
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (st.quote) {
      if (ch === '\\') i++;
      else if (ch === st.quote) st.quote = null;
      continue;
    }
    if (ch === ':' && st.p === 0 && st.b === 0 && st.c === 0) return i;
    stepDepthState(st, ch);
  }
  return -1;
}

export function countStructuralLiteralEntries(arg) {
  const s = String(arg || '').trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return 0;
  const isObj = s[0] === '{';
  const parsed = isObj ? readBalancedBraces(s, 0) : readBalancedBrackets(s, 0);
  if (!parsed || parsed.endIdx !== s.length - 1) return 0;
  const entries = splitTopLevelArgs(parsed.content);
  let total = 0;
  for (const entry of entries) {
    let val = entry;
    if (isObj) {
      const colonIdx = findTopLevelColon(entry);
      if (colonIdx !== -1) val = entry.slice(colonIdx + 1).trim();
    }
    const nested = countStructuralLiteralEntries(val);
    total += nested > 0 ? nested : 1;
  }
  return total;
}

export function getStructuralAssertionBonuses(line) {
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

export function countStrictAssertionsInText(text) {
  let count = 0;
  for (const _ of text.matchAll(/\bassert\s*\.\s*(?:strictEqual|deepStrictEqual|deepEqual|equal|match)\s*\(/g)) {
    count++;
  }
  for (const m of text.matchAll(/\b(strictEqual|deepStrictEqual|deepEqual)\s*\(/g)) {
    const before = text.slice(0, m.index);
    if (/\.\s*$/.test(before) || /\bfunction\s+$/.test(before)) continue;
    count++;
  }
  for (const m of text.matchAll(/\bexpect\s*\(/g)) {
    const parsed = readBalancedParens(text, m.index + m[0].length - 1);
    if (!parsed) continue;
    if (/^\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(/.test(text.slice(parsed.endIdx + 1))) count++;
  }
  return count;
}

export function countStrictAssertionsInLine(line) {
  return countStrictAssertionsInText(line);
}

export function countWeakAssertionsInText(text) {
  let count = 0;
  for (const m of text.matchAll(/\b(?:(assert)\s*\.\s*)?ok\s*\(/g)) {
    const before = text.slice(0, m.index);
    if (!m[1] && (/\.\s*$/.test(before) || /\bfunction\s+$/.test(before))) continue;
    const parsed = readBalancedParens(text, m.index + m[0].length - 1);
    if (!parsed) continue;
    const arg0 = (splitTopLevelArgs(parsed.content)[0] || '').trim().replace(/\s+/g, ' ');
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
  for (const m of text.matchAll(/\bexpect\s*\(/g)) {
    const parsed = readBalancedParens(text, m.index + m[0].length - 1);
    if (!parsed) continue;
    if (/^\s*\.\s*(?:toBeDefined|toBeTruthy)\s*\(\s*\)/.test(text.slice(parsed.endIdx + 1))) count++;
  }
  return count;
}

export function countWeakAssertionsInLine(line) {
  return countWeakAssertionsInText(line);
}

export function extractMultilineTrivialAssertions(text, isTrivialLineFn) {
  const matches = [];
  const spans = [];
  for (const m of text.matchAll(/\bassert(?:\s*\.\s*(?:ok|strictEqual|equal|deepStrictEqual|deepEqual|notStrictEqual|notEqual))?\s*\(/g)) {
    const openIdx = m.index + m[0].length - 1;
    const parsed = readBalancedParens(text, openIdx);
    if (!parsed) continue;
    const raw = text.slice(m.index, parsed.endIdx + 1);
    if (!raw.includes('\n')) continue;
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (isTrivialLineFn(normalized)) {
      matches.push(normalized);
      spans.push([m.index, parsed.endIdx + 1]);
    }
  }
  for (const m of text.matchAll(/\bexpect\s*\(/g)) {
    const parsed = readBalancedParens(text, m.index + m[0].length - 1);
    if (!parsed) continue;
    const tail = text.slice(parsed.endIdx + 1);
    const matcher = tail.match(/^\s*\.\s*(?:not\s*\.\s*)?(?:toBeTruthy|toBe|toEqual|toStrictEqual)\s*\(/);
    if (!matcher) continue;
    const matcherOpen = parsed.endIdx + 1 + matcher[0].length - 1;
    const matcherParsed = readBalancedParens(text, matcherOpen);
    if (!matcherParsed) continue;
    const raw = text.slice(m.index, matcherParsed.endIdx + 1);
    if (!raw.includes('\n')) continue;
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (isTrivialLineFn(normalized)) {
      matches.push(normalized);
      spans.push([m.index, matcherParsed.endIdx + 1]);
    }
  }
  if (spans.length === 0) return { matches, cleanedText: text };
  spans.sort((a, b) => a[0] - b[0]);
  let cleanedText = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start < cursor) continue;
    cleanedText += text.slice(cursor, start);
    cleanedText += ' '.repeat(end - start);
    cursor = end;
  }
  cleanedText += text.slice(cursor);
  return { matches, cleanedText };
}

function findArrayLiteralLengthForIdent(ident, sources) {
  const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declRe = new RegExp(`\\b(?:const|let|var)\\s+${escaped}(?:\\s*:\\s*[^=]+)?\\s*=\\s*\\[`, 'g');
  for (const src of sources) {
    if (!src) continue;
    let lastMatch = null;
    for (const m of src.matchAll(declRe)) lastMatch = m;
    if (!lastMatch) continue;
    const openIdx = lastMatch.index + lastMatch[0].length - 1;
    const parsed = readBalancedBrackets(src, openIdx);
    if (parsed) return splitTopLevelArgs(parsed.content).length;
  }
  return null;
}

export function analyzeAssertionLoops(addedText, fullStrippedText = '') {
  let hasEmptyLoop = EMPTY_LITERAL_LOOP_RE.test(addedText);
  let hasDataDrivenLoop = false;

  for (const m of addedText.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+[^)]+?\bof\s*\[/g)) {
    const openIdx = m.index + m[0].length - 1;
    const parsed = readBalancedBrackets(addedText, openIdx);
    if (!parsed) continue;
    const count = splitTopLevelArgs(parsed.content).length;
    if (count === 0) hasEmptyLoop = true;
    else if (count >= 2) hasDataDrivenLoop = true;
  }
  if (/\[[\s\S]+,[\s\S]+\]\s*\.\s*forEach\s*\(/.test(addedText)) {
    hasDataDrivenLoop = true;
  }

  const refIdents = new Set();
  for (const m of addedText.matchAll(/\bfor\s*\(\s*(?:const|let|var)\s+[^)]+?\bof\s+([A-Za-z_$][\w$]*)\s*\)/g)) {
    refIdents.add(m[1]);
  }
  for (const m of addedText.matchAll(/\b([A-Za-z_$][\w$]*)\s*\.\s*forEach\s*\(/g)) {
    refIdents.add(m[1]);
  }
  const sources = [addedText, fullStrippedText];
  for (const ident of refIdents) {
    const len = findArrayLiteralLengthForIdent(ident, sources);
    if (len === 0) hasEmptyLoop = true;
    else if (len !== null && len >= 2) hasDataDrivenLoop = true;
  }

  return { hasEmptyLoop, hasDataDrivenLoop };
}

function countPythonSwallowedTryExcept(text) {
  const lines = String(text || '').split(/\r?\n/);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const tryM = lines[i].match(/^(\s*)try\s*:/);
    if (!tryM) continue;
    const indent = tryM[1].length;
    const tryBody = [];
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j];
      if (!l.trim()) { j++; continue; }
      const lIndent = l.match(/^(\s*)/)[1].length;
      if (lIndent <= indent) break;
      tryBody.push(l);
      j++;
    }
    if (j >= lines.length || !new RegExp(`^\\s{${indent}}except\\b`).test(lines[j])) continue;
    const exceptBody = [];
    let k = j + 1;
    while (k < lines.length) {
      const l = lines[k];
      if (!l.trim()) { k++; continue; }
      const lIndent = l.match(/^(\s*)/)[1].length;
      if (lIndent <= indent) break;
      exceptBody.push(l);
      k++;
    }
    const tryJoined = tryBody.join('\n');
    const exceptJoined = exceptBody.join('\n');
    if (/\bassert\b|\bself\.assert[A-Z]\w*\s*\(/.test(tryJoined)) {
      if (!/\braise\b|\bpytest\.fail\s*\(|\bself\.fail\s*\(/.test(exceptJoined)) count++;
    }
  }
  return count;
}

export function countSwallowedAssertionTryCatch(text, filePath = '') {
  if (!text) return 0;
  if (/\.py$/i.test(filePath)) return countPythonSwallowedTryExcept(text);
  let count = 0;
  for (const m of text.matchAll(/\btry\s*\{/g)) {
    const tryOpen = m.index + m[0].length - 1;
    const tryBlock = readBalancedBraces(text, tryOpen);
    if (!tryBlock) continue;
    const afterTry = text.slice(tryBlock.endIdx + 1);
    const catchM = afterTry.match(/^\s*catch\b/);
    if (!catchM) continue;
    let cursor = tryBlock.endIdx + 1 + catchM[0].length;
    while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    if (text[cursor] === '(') {
      const catchParam = readBalancedParens(text, cursor);
      if (!catchParam) continue;
      cursor = catchParam.endIdx + 1;
      while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
    }
    if (text[cursor] !== '{') continue;
    const catchBlock = readBalancedBraces(text, cursor);
    if (!catchBlock) continue;
    if (!ANY_ASSERT_RE.test(tryBlock.content)) continue;
    if (RETHROW_OR_FAIL_RE.test(catchBlock.content)) continue;
    const hasNonFailAssert = REAL_ASSERT_RE.test(tryBlock.content);
    if (!hasNonFailAssert && REAL_ASSERT_RE.test(catchBlock.content)) continue;
    count++;
  }
  return count;
}

export function parseNumericExpr(raw) {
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

export function extractThresholds(lines) {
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

export function isConstTruthyAtom(expr) {
  const s = expr.trim().replace(/^\(+|\)+$/g, '').trim();
  if (!s) return false;
  if (/^(?:true|True|!0|!false|!null|!undefined|!NaN|!''|!""|!!1|!!true|\[\s*\]|\{\s*\})$/.test(s)) return true;
  if (/^(?:['"`])[\s\S]*(?:['"`])$/.test(s) && s.length >= 2) {
    const inner = s.slice(1, -1);
    return inner.length > 0 && !inner.includes('${');
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    return Number(s) !== 0;
  }
  return false;
}

export function isTrivialTautologyLine(line) {
  const trimmed = line.trim().replace(/;+\s*$/, '');
  if (!trimmed) return false;

  if (/^assert\s+True\b/.test(trimmed) || /^assert\s+(\d+)\s*==\s*\1\b/.test(trimmed)) return true;
  if (/\bassert!\s*\(\s*true\s*\)/.test(trimmed)) return true;
  if (/\bassert_eq!\s*\(\s*([^,]+?)\s*,\s*\1\s*\)/.test(trimmed)) return true;

  const truthyCall =
    trimmed.match(/\bassert(?:\.ok)?\s*\((.+)\)$/) ||
    trimmed.match(/\bexpect\s*\((.+)\)\s*\.toBeTruthy\s*\(\s*\)$/);
  if (truthyCall) {
    const arg = truthyCall[1].trim();
    if (isConstTruthyAtom(arg)) return true;
    const eqM = arg.match(/^([^=!<>]+?)\s*(===|==|!==|!=)\s*([^=!<>]+)$/);
    if (eqM && eqM[1].trim() === eqM[3].trim()) return true;
    const orParts = arg.split('||').map((p) => p.trim());
    if (orParts.length >= 2 && orParts.some((p) => isConstTruthyAtom(p) || /^([^=]+)===\s*\1$/.test(p))) {
      return true;
    }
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

  const assertEq = trimmed.match(/\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(([^,]+),\s*([^,)]+)\)$/);
  if (assertEq && assertEq[1].trim() === assertEq[2].trim()) return true;

  const assertNeq = trimmed.match(/\bassert\.(?:notStrictEqual|notEqual)\s*\(([^,]+),\s*([^,)]+)\)$/);
  if (assertNeq) {
    const a = parseNumericExpr(assertNeq[1]);
    const b = parseNumericExpr(assertNeq[2]);
    if (a !== null && b !== null && a !== b) return true;
  }

  const expEq = trimmed.match(/\bexpect\s*\((.+?)\)\s*\.(?:toBe|toEqual|toStrictEqual)\s*\((.+)\)$/);
  if (expEq && expEq[1].trim() === expEq[2].trim()) return true;

  const expNeq = trimmed.match(/\bexpect\s*\((.+?)\)\s*\.not\.(?:toBe|toEqual)\s*\((.+)\)$/);
  if (expNeq) {
    const a = parseNumericExpr(expNeq[1]);
    const b = parseNumericExpr(expNeq[2]);
    if (a !== null && b !== null && a !== b) return true;
  }

  return false;
}
