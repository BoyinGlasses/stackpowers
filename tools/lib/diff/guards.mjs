import fs from 'node:fs';
import path from 'node:path';
import { escapeRegex, normalizePosix } from './parse.mjs';
import { stepDepthState, readBalancedParens } from './weakening.mjs';
import { stripCodeComments, isConstTruthyAtom } from './surface.mjs';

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
