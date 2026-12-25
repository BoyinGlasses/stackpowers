// Assertion-weighting and semantic-downgrade helpers for detectSurfaceWeakening.

const WEAK_TYPEOF_RE =
  /^typeof\s+[\s\S]+?\s*(?:===?|!==?)\s*['"`](?:undefined|object|boolean|number|bigint|string|symbol|function)['"`]$/;
const WEAK_NULLISH_RE = /^[^=!<>]+?\s*!==?\s*(?:undefined|null)$/;
const WEAK_BOOLEAN_RE = /^Boolean\s*\([\s\S]+\)$/;
const WEAK_BARE_EXPR_RE =
  /^[A-Za-z_$][\w$]*(?:\s*(?:\?\.)?\s*\.\s*[A-Za-z_$][\w$]*|\s*\[\s*(?:\d+|['"][^'"]+['"])\s*\])*$/;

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

export function readBalancedParens(text, openIdx) {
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

export function countStructuralLiteralEntries(arg) {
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

export function countStrictAssertionsInLine(line) {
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

export function countWeakAssertionsInLine(line) {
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
