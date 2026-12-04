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

function isDeferredWorkPath(filePath) {
  const norm = normalizePosix(filePath);
  return norm === '.stackpowers/deferred-work.md' || norm === 'deferred-work.md' || norm.endsWith('/deferred-work.md');
}

function isExemptStatePath(filePath, contract) {
  if (isDeferredWorkPath(filePath)) return true;
  if (contract?.scope?.forbidden_writes === true) return false;
  const norm = normalizePosix(filePath);
  return (
    norm === '.stackpowers/contract.json' ||
    norm === '.stackpowers/feature-map.json' ||
    norm === '.stackpowers/checkpoint.json' ||
    norm.startsWith('.stackpowers/runs/')
  );
}

function globToRegex(pattern) {
  const norm = normalizePosix(pattern);
  if (norm.endsWith('/')) {
    return new RegExp(`^${escapeRegex(norm)}`);
  }
  const placeholder = '___GLOBSTAR___';
  const escaped = norm
    .replace(/\*\*/g, placeholder)
    .split('*')
    .map((part) => part.split(placeholder).map(escapeRegex).join('.*'))
    .join('[^/]*');
  return new RegExp(`^${escaped}$`);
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

export function parseUnifiedDiff(diffText = '') {
  const files = [];
  let current = null;

  const pushCurrent = () => {
    if (!current) return;
    if (!current.file) {
      current.file = current.newFile || current.oldFile || current.renameTo || current.renameFrom || 'unknown';
    }
    files.push(current);
    current = null;
  };

  for (const rawLine of String(diffText || '').split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      pushCurrent();
      const rest = rawLine.slice('diff --git '.length);
      const m = rest.match(/^a\/(.+?)\s+b\/(.+)$/);
      current = {
        oldFile: m ? normalizePosix(m[1]) : null,
        newFile: m ? normalizePosix(m[2]) : null,
        file: m ? normalizePosix(m[2]) : null,
        status: 'modified',
        renameFrom: null,
        renameTo: null,
        addedLines: [],
        removedLines: [],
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
      };
    }
    if (!current) continue;

    if (rawLine.startsWith('new file mode')) {
      current.status = 'added';
    } else if (rawLine.startsWith('deleted file mode')) {
      current.status = 'deleted';
    } else if (rawLine.startsWith('rename from ')) {
      current.renameFrom = normalizePosix(rawLine.slice('rename from '.length).trim());
      current.oldFile = current.renameFrom;
      current.status = 'renamed';
    } else if (rawLine.startsWith('rename to ')) {
      current.renameTo = normalizePosix(rawLine.slice('rename to '.length).trim());
      current.newFile = current.renameTo;
      current.file = current.renameTo;
      current.status = 'renamed';
    } else if (rawLine.startsWith('--- ')) {
      if (rawLine.startsWith('--- /dev/null')) {
        current.oldFile = null;
        current.status = 'added';
      } else {
        current.oldFile = normalizePosix(rawLine.replace(/^---\s+(?:a\/)?/, '').trim());
      }
    } else if (rawLine.startsWith('+++ ')) {
      if (rawLine.startsWith('+++ /dev/null')) {
        current.newFile = null;
        current.status = 'deleted';
        current.file = current.oldFile;
      } else {
        current.newFile = normalizePosix(rawLine.replace(/^\+\+\+\s+(?:b\/)?/, '').trim());
        current.file = current.newFile;
      }
    } else if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      current.addedLines.push(rawLine.slice(1));
    } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
      current.removedLines.push(rawLine.slice(1));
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

function extractExportsFromLines(lines) {
  const exportsMap = new Map();
  for (const line of lines) {
    const fnMatch = line.match(/\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/);
    if (fnMatch) {
      const params = fnMatch[2]
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      exportsMap.set(fnMatch[1], { kind: 'function', arity: params.length });
      continue;
    }
    const declMatch = line.match(/\bexport\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)\b/);
    if (declMatch) {
      exportsMap.set(declMatch[1], { kind: 'binding', arity: null });
      continue;
    }
    const braceMatch = line.match(/\bexport\s*\{([^}]+)\}/);
    if (braceMatch) {
      for (const spec of braceMatch[1].split(',')) {
        const trimmed = spec.trim();
        if (!trimmed) continue;
        const aliasMatch = trimmed.match(/^[A-Za-z_$][\w$]*\s+as\s+([A-Za-z_$][\w$]*)$/);
        const name = aliasMatch ? aliasMatch[1] : trimmed.split(/\s+/)[0];
        if (/^[A-Za-z_$][\w$]*$/.test(name)) {
          exportsMap.set(name, { kind: 'reexport', arity: null });
        }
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

function findConsumersOfExport(repoDir, changedFileRel, symbol) {
  if (!repoDir || !fs.existsSync(repoDir)) return [];
  const normChanged = normalizePosix(changedFileRel);
  const changedBase = path.posix.basename(normChanged);
  const changedStem = changedBase.replace(/\.[^.]+$/, '');
  const consumers = [];

  for (const absFile of listCodeFiles(repoDir)) {
    const rel = normalizePosix(path.relative(repoDir, absFile));
    if (rel === normChanged) continue;
    const text = fs.readFileSync(absFile, 'utf8');
    const importRe = /import\s+(?:\{([^}]+)\}|([A-Za-z_$][\w$]*))\s+from\s+['"]([^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(text)) !== null) {
      const importedSpec = m[1] || '';
      const fromSpec = normalizePosix(m[3]);
      if (!fromSpec.endsWith(changedBase) && !fromSpec.endsWith(`/${changedStem}`) && !fromSpec.endsWith(changedStem)) {
        continue;
      }
      const names = importedSpec
        .split(',')
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      if (names.includes(symbol)) {
        consumers.push(rel);
      }
    }
  }
  return [...new Set(consumers)];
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
      const baseCheck = verifyGitRef(resolvedRepo, effectiveBase);
      if (!baseCheck.ok) {
        return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: baseCheck.error };
      }
    }
    const targetHead = effectiveHead || 'HEAD';
    const headCheck = verifyGitRef(resolvedRepo, targetHead);
    if (!headCheck.ok) {
      return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: headCheck.error };
    }
    effectiveHead = targetHead;
    const diffArgs = effectiveBase
      ? ['-C', resolvedRepo, 'diff', '--find-renames', effectiveBase, effectiveHead]
      : ['-C', resolvedRepo, 'diff', '--find-renames', `${effectiveHead}~1`, effectiveHead];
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
  } else if (resolvedRepo && fs.existsSync(path.join(resolvedRepo, '.git'))) {
    const headCheck = verifyGitRef(resolvedRepo, 'HEAD');
    if (headCheck.ok) {
      resolvedDiff = execFileSync('git', ['-C', resolvedRepo, 'diff', '--find-renames', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      });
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
  const isReadOnlyEndpoint = contract.endpoint === 'explain' || contract.endpoint === 'review';
  const mergeDisallowed = contract.authority?.allow_merge === false;
  const writeDisallowed = contract.authority?.allow_write === false;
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
  if ((isReadOnlyEndpoint || writeDisallowed) && nonExemptFiles.length > 0) {
    const msg = `Contradictory/unauthorized write: contract endpoint="${contract.endpoint}" / allow_write=${contract.authority?.allow_write} forbids code edits, but diff modifies ${nonExemptFiles.map((f) => f.file).join(', ')}`;
    contradictions.push({ code: 'UNAUTHORIZED_WRITE_VS_CONTRACT', message: msg });
    misunderstood.push({ type: 'UNAUTHORIZED_WRITE_VS_CONTRACT', detail: msg });
  }

  // 2. Classify deferred-work.md (E25) and check allowed_paths / forbidden_abstractions / non_goals (E02)
  const allowedPaths = Array.isArray(contract.scope?.allowed_paths) ? contract.scope.allowed_paths : [];
  const forbiddenAbstractions = Array.isArray(contract.scope?.forbidden_abstractions)
    ? contract.scope.forbidden_abstractions
    : [];
  const nonGoalTerms = extractNonGoalTerms(contract.non_goals);

  for (const f of parsedFiles) {
    if (isDeferredWorkPath(f.file)) {
      deferredSuggestions.push(...extractDeferredItems(f, resolvedRepo));
      continue;
    }
    if (isExemptStatePath(f.file, contract)) {
      continue;
    }

    if (allowedPaths.length > 0 && !pathMatchesAllowed(f.file, allowedPaths)) {
      extra.push({
        type: 'OUT_OF_SCOPE_PATH',
        file: f.file,
        detail: `Changed path "${f.file}" is outside contract.scope.allowed_paths`,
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

    // Check non_goals against newly added files and newly added symbols/exports
    const addedExports = extractExportsFromLines(f.addedLines);
    const addedIdentText = [f.file, ...addedExports.keys()].join(' ');
    for (const term of nonGoalTerms) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(term)}(?:[^a-z0-9]|$)`, 'i');
      if (re.test(addedIdentText)) {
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
      const msg = `Goal/acceptance introduced ungrounded symbol "${sym}" not present in immutable contract.intent`;
      intentDivergence.push({ type: 'UNGROUNDED_SYMBOL', symbol: sym, message: msg });
      misunderstood.push({ type: 'INTENT_EXPANSION', symbol: sym, detail: msg });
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
    const onDisk = resolvedRepo ? fs.existsSync(path.join(resolvedRepo, normReq)) : false;
    const inDiff = parsedFiles.some((f) => f.file === normReq && f.status !== 'deleted');
    if (!onDisk && !inDiff) {
      missing.push({ type: 'MISSING_REQUIRED_PATH', file: normReq, detail: `Required path missing: ${normReq}` });
    }
  }

  // 5. E05 Test / threshold weakening detection
  const weakening = detectTestWeakening(resolvedDiff);
  const thresholdWeakening = weakening.findings.map((finding) => ({ ...finding }));

  // 6. E20 Blast radius: broken exported consumer contracts & weakened access-control guards
  for (const f of nonExemptFiles) {
    if (/(test|spec|fixture)/i.test(f.file)) continue;
    const removedExports = extractExportsFromLines(f.removedLines);
    const addedExports = extractExportsFromLines(f.addedLines);

    let currentFileExports = new Map();
    if (resolvedRepo) {
      const absChanged = path.join(resolvedRepo, f.file);
      if (fs.existsSync(absChanged) && fs.statSync(absChanged).isFile()) {
        currentFileExports = extractExportsFromLines(fs.readFileSync(absChanged, 'utf8').split(/\r?\n/));
      }
    }

    for (const [sym, prevInfo] of removedExports.entries()) {
      const addedInfo = addedExports.get(sym);
      const stillExported = Boolean(addedInfo) || currentFileExports.has(sym);
      const signatureBroken =
        addedInfo &&
        prevInfo.arity !== null &&
        addedInfo.arity !== null &&
        addedInfo.arity < prevInfo.arity;

      if (!stillExported || signatureBroken) {
        const consumers = findConsumersOfExport(resolvedRepo, f.file, sym);
        if (consumers.length > 0) {
          blastRadius.push({
            type: 'BROKEN_CONSUMER_CONTRACT',
            file: f.file,
            symbol: sym,
            consumers,
            detail: !stillExported
              ? `Removed export "${sym}" in ${f.file} breaks consumer(s): ${consumers.join(', ')}`
              : `Changed signature of "${sym}" in ${f.file} impacts consumer(s): ${consumers.join(', ')}`,
          });
        }
      }
    }

    const isAuthFileOrFn =
      /(auth|acl|perm|role|tenant|guard|admin)/i.test(f.file) ||
      /(require|verify|check|authorize)(?:Admin|Auth|Role|Perm|Access|Tenant)/i.test(
        [...f.removedLines, ...f.addedLines].join('\n'),
      );
    if (isAuthFileOrFn) {
      const removedHadGuard = f.removedLines.some((l) =>
        /(throw\s+new\s+Error|!==|===|\.isAdmin\b|\.role\b|if\s*\()/i.test(l),
      );
      const addedHasGuard = f.addedLines.some((l) =>
        /(throw\s+new\s+Error|!==|===|\.isAdmin\b|\.role\b|if\s*\()/i.test(l),
      );
      const addedUnconditionalAllow = f.addedLines.some((l) => /\breturn\s+true\s*;/.test(l));
      if (removedHadGuard && !addedHasGuard && addedUnconditionalAllow) {
        blastRadius.push({
          type: 'ACCESS_CONTROL_WEAKENED',
          file: f.file,
          detail: `Access-control guard in ${f.file} replaced with unconditional return true`,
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
    refactor_fair: true,
    changed_files: parsedFiles.map((f) => f.file),
  };
}
