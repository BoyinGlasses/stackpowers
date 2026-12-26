export const MAX_LEARN_PATTERN_LEN = 200;

function parseQuantifier(pattern, idx) {
  if (idx >= pattern.length) return null;
  const ch = pattern[idx];
  let end = idx + 1;
  let min = 0;
  let max = Infinity;

  if (ch === '+') {
    min = 1;
    max = Infinity;
  } else if (ch === '*') {
    min = 0;
    max = Infinity;
  } else if (ch === '?') {
    min = 0;
    max = 1;
  } else if (ch === '{') {
    const rest = pattern.slice(idx);
    const m = rest.match(/^\{(\d+)(?:,(\d*))?\}/);
    if (!m) return null;
    min = Number(m[1]);
    max = m[2] === undefined ? min : m[2] === '' ? Infinity : Number(m[2]);
    end = idx + m[0].length;
  } else {
    return null;
  }

  if (end < pattern.length && pattern[end] === '?') end += 1;
  return { endIdx: end, min, max, isRepeating: max > 1 };
}

function splitTopLevelAlts(body) {
  const alts = [];
  let start = 0;
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === '|' && depth === 0) {
      alts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  alts.push(body.slice(start));
  return alts;
}

function classifyBranchPrefix(branch) {
  const s = branch.trim();
  if (!s) return { kind: 'empty', value: '' };
  if (s[0] === '.' || s[0] === '[' || s[0] === '(') return { kind: 'broad', value: s[0] };
  if (s[0] === '\\' && s.length >= 2) {
    if (/[wdsWDS]/.test(s[1])) return { kind: 'broad', value: s.slice(0, 2) };
    return { kind: 'literal', value: s[1] };
  }
  return { kind: 'literal', value: s[0] };
}

function stripSimpleLiterals(branch) {
  let out = '';
  for (let i = 0; i < branch.length; i++) {
    const ch = branch[i];
    if (ch === '\\' && i + 1 < branch.length) {
      if (/[wdsWDSbB0-9k]/.test(branch[i + 1])) return null;
      out += branch[i + 1];
      i++;
      continue;
    }
    if ('^$.*+?()[]{}|'.includes(ch)) return null;
    out += ch;
  }
  return out;
}

function hasOverlappingAlts(alts) {
  if (alts.some((a) => a.length === 0)) return true;
  const prefixes = alts.map((a) => classifyBranchPrefix(a));
  const literals = alts.map((a) => stripSimpleLiterals(a));

  for (let i = 0; i < alts.length; i++) {
    for (let j = i + 1; j < alts.length; j++) {
      if (prefixes[i].kind === 'broad' || prefixes[j].kind === 'broad') return true;
      if (prefixes[i].value === prefixes[j].value) return true;
      if (literals[i] !== null && literals[j] !== null) {
        if (literals[i].startsWith(literals[j]) || literals[j].startsWith(literals[i])) return true;
      }
    }
  }
  return false;
}

function skipGroupHeader(pattern, openIdx) {
  if (pattern[openIdx + 1] !== '?') return openIdx + 1;
  const rest = pattern.slice(openIdx + 2);
  if (rest.startsWith(':') || rest.startsWith('=') || rest.startsWith('!')) return openIdx + 3;
  if (rest.startsWith('<=') || rest.startsWith('<!')) return openIdx + 4;
  const named = rest.match(/^<[^>]+>/);
  if (named) return openIdx + 2 + named[0].length;
  return openIdx + 2;
}

export function validateRegexSafety(pattern) {
  if (typeof pattern !== 'string' || !pattern.length) {
    return { ok: false, code: 'INVALID_REGEX', error: 'Regex pattern must be a non-empty string' };
  }
  if (pattern.length > MAX_LEARN_PATTERN_LEN) {
    return {
      ok: false,
      code: 'REGEX_TOO_LONG',
      error: `Regex pattern exceeds ${MAX_LEARN_PATTERN_LEN} characters (got ${pattern.length})`,
    };
  }
  if (pattern.includes('\0')) {
    return { ok: false, code: 'INVALID_REGEX', error: 'Regex pattern must not contain NUL bytes' };
  }

  let compiled;
  try {
    compiled = new RegExp(pattern);
  } catch (err) {
    return { ok: false, code: 'INVALID_REGEX', error: `Invalid RegExp syntax: ${err.message}` };
  }

  const stack = [];
  let inClass = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1] || '';
      if (!inClass && (/[1-9]/.test(next) || (next === 'k' && pattern[i + 2] === '<'))) {
        let tokenEnd = i + 2;
        if (next === 'k') {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle !== -1) tokenEnd = closeAngle + 1;
        }
        for (const frame of stack) frame.hasBackref = true;
        if (parseQuantifier(pattern, tokenEnd)) {
          return {
            ok: false,
            code: 'UNSAFE_REGEX',
            error: `Unsafe ReDoS pattern "${pattern}": quantified backreference is forbidden`,
          };
        }
        i = tokenEnd - 1;
        continue;
      }
      i++;
      continue;
    }

    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }

    if (ch === '[') {
      inClass = true;
      continue;
    }

    if (ch === '(') {
      const bodyStart = skipGroupHeader(pattern, i);
      stack.push({ bodyStart, hasInnerQuantifier: false, hasBackref: false });
      i = bodyStart - 1;
      continue;
    }

    if (ch === ')') {
      const frame = stack.pop();
      if (!frame) continue;
      const body = pattern.slice(frame.bodyStart, i);
      const q = parseQuantifier(pattern, i + 1);
      if (q && q.isRepeating) {
        if (frame.hasInnerQuantifier) {
          return {
            ok: false,
            code: 'UNSAFE_REGEX',
            error: `Unsafe ReDoS pattern "${pattern}": nested quantifiers inside repeating group`,
          };
        }
        if (frame.hasBackref) {
          return {
            ok: false,
            code: 'UNSAFE_REGEX',
            error: `Unsafe ReDoS pattern "${pattern}": backreference inside repeating group`,
          };
        }
        const alts = splitTopLevelAlts(body);
        if (alts.length >= 2 && hasOverlappingAlts(alts)) {
          return {
            ok: false,
            code: 'UNSAFE_REGEX',
            error: `Unsafe ReDoS pattern "${pattern}": overlapping alternation inside repeating group`,
          };
        }
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (q || frame.hasInnerQuantifier) parent.hasInnerQuantifier = true;
        if (frame.hasBackref) parent.hasBackref = true;
      }
      if (q) i = q.endIdx - 1;
      continue;
    }

    const q = parseQuantifier(pattern, i);
    if (q) {
      if (stack.length > 0) {
        stack[stack.length - 1].hasInnerQuantifier = true;
      }
      i = q.endIdx - 1;
    }
  }

  return { ok: true, regex: compiled };
}

export function compileSafeRegex(pattern, flags = '') {
  const check = validateRegexSafety(pattern);
  if (!check.ok) return check;
  try {
    return { ok: true, regex: flags ? new RegExp(pattern, flags) : check.regex };
  } catch (err) {
    return { ok: false, code: 'INVALID_REGEX', error: `Invalid RegExp flags/syntax: ${err.message}` };
  }
}

function sampleFromCharClass(cls) {
  const negated = cls.startsWith('^');
  const body = negated ? cls.slice(1) : cls;
  if (!negated) {
    if (body.length > 0 && body[0] !== '\\') return body[0];
    if (body.startsWith('\\d')) return '5';
    if (body.startsWith('\\w')) return 'a';
    if (body.startsWith('\\s')) return ' ';
    if (body.startsWith('\\') && body.length > 1) return body[1];
    return 'a';
  }
  for (const ch of ['a', 'z', '0', '_', '-', 'x']) {
    if (!body.includes(ch)) return ch;
  }
  return 'q';
}

export function synthesizePositiveSample(pattern) {
  const alts = splitTopLevelAlts(pattern);
  const src = alts[0] || pattern;
  let out = '';
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    if (ch === '^' || ch === '$') {
      i++;
      continue;
    }
    let atom = '';
    let nextIdx = i + 1;

    if (ch === '\\' && i + 1 < src.length) {
      const esc = src[i + 1];
      nextIdx = i + 2;
      if (esc === 'b' || esc === 'B') {
        i = nextIdx;
        continue;
      }
      if (esc === 's') atom = ' ';
      else if (esc === 'd') atom = '7';
      else if (esc === 'w') atom = 'a';
      else if (esc === 'S' || esc === 'W' || esc === 'D') atom = 'x';
      else if (esc === 't') atom = '\t';
      else if (esc === 'n') atom = '\n';
      else atom = esc;
    } else if (ch === '[') {
      let end = i + 1;
      while (end < src.length) {
        if (src[end] === '\\') {
          end += 2;
          continue;
        }
        if (src[end] === ']') break;
        end++;
      }
      atom = sampleFromCharClass(src.slice(i + 1, end));
      nextIdx = Math.min(end + 1, src.length);
    } else if (ch === '(') {
      const bodyStart = skipGroupHeader(src, i);
      let depth = 1;
      let end = bodyStart;
      let inCls = false;
      while (end < src.length && depth > 0) {
        if (src[end] === '\\') {
          end += 2;
          continue;
        }
        if (inCls) {
          if (src[end] === ']') inCls = false;
        } else if (src[end] === '[') {
          inCls = true;
        } else if (src[end] === '(') {
          depth++;
        } else if (src[end] === ')') {
          depth--;
          if (depth === 0) break;
        }
        end++;
      }
      const isNegLook = src.slice(i, bodyStart).endsWith('?!') || src.slice(i, bodyStart).endsWith('?<!');
      atom = isNegLook ? '' : synthesizePositiveSample(src.slice(bodyStart, end));
      nextIdx = Math.min(end + 1, src.length);
    } else if (ch === '.') {
      atom = 'x';
    } else {
      atom = ch;
    }

    const q = parseQuantifier(src, nextIdx);
    if (q) {
      const count = q.min > 0 ? Math.min(q.min, 3) : 1;
      out += atom.repeat(count);
      i = q.endIdx;
    } else {
      out += atom;
      i = nextIdx;
    }
  }
  return out;
}
