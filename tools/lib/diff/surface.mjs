import fs from 'node:fs';
import path from 'node:path';
import { escapeRegex, normalizePosix, parseUnifiedDiff, readGitFileAtRef } from './parse.mjs';
import {
  getStructuralAssertionBonuses,
  countStrictAssertionsInLine,
  countWeakAssertionsInLine,
} from './weakening.mjs';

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

export function isConstTruthyAtom(expr) {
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
    let addedStrictCount = 0;
    let addedWeakCount = 0;
    const nonTrivialAddedLines = [];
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
      nonTrivialAddedLines.push(line);
      addedStrictCount += countStrictAssertionsInLine(line);
      addedWeakCount += countWeakAssertionsInLine(line);
    }
    const { totalBonus: structuralBonus, strictBonus: structuralStrictBonus } =
      getStructuralAssertionBonuses(nonTrivialAddedLines.join('\n'));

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
