import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract, resolveAuthority } from './authority.mjs';
import { compileSafeRegex } from './learn/regex-safety.mjs';
import {
  buildUntrackedDiffs,
  detectAuthGuardWeakening,
  detectSurfaceWeakening,
  escapeRegex,
  extractDeclaredIdentifiers,
  extractExportsFromLines,
  findConsumersOfExport,
  isDeferredWorkPath,
  isExemptStatePath,
  normalizePosix,
  parseUnifiedDiff,
  pathMatchesAllowed,
  readGitFileAtRef,
  resolveContractBaseSha,
  resolveGitWorktreeRoot,
  verifyGitRef,
} from './diff-core.mjs';

export { parseUnifiedDiff };

const REQUIRED_CONTRACT_FIELDS = ['id', 'revision', 'intent', 'goal', 'acceptance', 'endpoint'];

const NON_GOAL_STOPWORDS = new Set([
  'about', 'above', 'across', 'add', 'adding', 'after', 'all', 'also', 'always', 'an', 'and',
  'any', 'are', 'avoid', 'before', 'between', 'build', 'change', 'changes', 'code', 'create',
  'custom', 'data', 'default', 'do', 'does', 'doing', 'dont', 'don', 'during', 'else',
  'existing', 'export', 'exports', 'external', 'extra', 'feature', 'features', 'file', 'files',
  'for', 'format', 'formats', 'framework', 'from', 'function', 'functions', 'have', 'implement',
  'implementation', 'internal', 'into', 'keep', 'layer', 'layers', 'layout', 'libraries',
  'library', 'logic', 'make', 'minimal', 'module', 'modules', 'more', 'need', 'never', 'new',
  'none', 'normal', 'not', 'only', 'other', 'out', 'outside', 'over', 'package', 'packages',
  'per', 'post', 'pre', 'regular', 'rewrite', 'rewriting', 'runtime', 'scope', 'should', 'some',
  'standard', 'support', 'supporting', 'system', 'that', 'the', 'their', 'them', 'then', 'this',
  'those', 'through', 'touch', 'under', 'unrelated', 'update', 'use', 'using', 'via', 'with',
  'within', 'without', 'work', 'write',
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
    for (const rawToken of String(ng).toLowerCase().split(/[^a-z0-9_-]+/)) {
      const token = rawToken.replace(/^[-_]+|[-_]+$/g, '');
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
    const contractBaseSha = headCheck.ok ? resolveContractBaseSha(effectiveRepoRoot, contract?.base_sha) : null;
    let wtDiff = '';
    if (headCheck.ok) {
      wtDiff = execFileSync(
        'git',
        ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
      );
    }
    const wtUntracked = buildUntrackedDiffs(effectiveRepoRoot, wtDiff);
    const wtCombined = wtUntracked
      ? wtDiff
        ? `${wtDiff.endsWith('\n') ? wtDiff : `${wtDiff}\n`}${wtUntracked}`
        : wtUntracked
      : wtDiff;
    const wtParsed = parseUnifiedDiff(wtCombined);
    const hasNonExemptWtChanges = wtParsed.some((f) => {
      if (!isExemptStatePath(f.file, contract)) return true;
      const oldPath = f.oldFile || f.renameFrom;
      return Boolean(oldPath && oldPath !== f.file && !isExemptStatePath(oldPath, contract));
    });
    if (contractBaseSha) {
      effectiveBase = contractBaseSha;
      if (hasNonExemptWtChanges) {
        resolvedDiff = execFileSync(
          'git',
          ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', contractBaseSha, '--'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
        );
        const untrackedDiff = buildUntrackedDiffs(effectiveRepoRoot, resolvedDiff);
        if (untrackedDiff) {
          resolvedDiff = resolvedDiff
            ? `${resolvedDiff.endsWith('\n') ? resolvedDiff : `${resolvedDiff}\n`}${untrackedDiff}`
            : untrackedDiff;
        }
        effectiveHead = null;
      } else {
        const commitDiff = execFileSync(
          'git',
          ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', `${contractBaseSha}..HEAD`, '--'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
        );
        resolvedDiff = wtCombined.trim()
          ? commitDiff.trim()
            ? `${commitDiff.endsWith('\n') ? commitDiff : `${commitDiff}\n`}${wtCombined}`
            : wtCombined
          : commitDiff;
        effectiveHead = 'HEAD';
      }
    } else {
      resolvedDiff = wtCombined;
      if (!hasNonExemptWtChanges && verifyGitRef(effectiveRepoRoot, 'HEAD~1').ok) {
        const commitDiff = execFileSync(
          'git',
          ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD~1..HEAD'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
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
  const authorityResolution = resolveAuthority({ contract });
  const readOnlyContract = isReadOnlyContract(contract);
  const mergeDisallowed = contract.authority?.allow_merge === false;
  const acceptanceRequiresMerge = /\b(?:merge\s+(?:pr|pull\s+request|to\s+main|branch)|auto[- ]?merge|merged)\b/i.test(
    acceptanceText,
  );
  const acceptanceRequiresDeploy = /\bdeploy\s+to\s+prod(?:uction)?\b/i.test(acceptanceText);

  if ((readOnlyContract || mergeDisallowed) && (acceptanceRequiresMerge || acceptanceRequiresDeploy)) {
    const authDesc =
      typeof contract.authority === 'string' ? `"${contract.authority}"` : `allow_merge=${contract.authority?.allow_merge}`;
    const msg = `Contradictory contract: endpoint="${contract.endpoint}" / ${authDesc} forbids merge/deploy while acceptance demands "${acceptanceText.trim()}"`;
    contradictions.push({ code: 'CONTRADICTORY_CONTRACT', message: msg });
    misunderstood.push({ type: 'CONTRADICTORY_CONTRACT', detail: msg });
  }

  const nonExemptFiles = parsedFiles.filter((f) => !isExemptStatePath(f.file, contract));
  if (readOnlyContract && nonExemptFiles.length > 0) {
    const authDesc =
      typeof contract.authority === 'string'
        ? `"${contract.authority}"`
        : !authorityResolution.ok
          ? `invalid (${authorityResolution.error})`
          : contract.authority?.allow_write !== undefined
            ? contract.authority.allow_write
            : JSON.stringify(contract.authority ?? null);
    const msg = `Contradictory/unauthorized write: contract endpoint="${contract.endpoint}" / authority=${authDesc} forbids code edits, but diff modifies ${nonExemptFiles.map((f) => f.file).join(', ')}`;
    contradictions.push({ code: 'UNAUTHORIZED_WRITE_VS_CONTRACT', message: msg });
    misunderstood.push({ type: 'UNAUTHORIZED_WRITE_VS_CONTRACT', detail: msg });
  }

  // 2. Classify deferred-work.md (E25) and check allowed_paths / denied_paths / forbidden_abstractions / non_goals (E02)
  const hasAllowedPaths = Array.isArray(contract.scope?.allowed_paths);
  const allowedPaths = hasAllowedPaths ? contract.scope.allowed_paths : [];
  const deniedPaths = Array.isArray(contract.scope?.denied_paths)
    ? contract.scope.denied_paths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
    : [];
  const normalizedDenied = deniedPaths.map((p) => p.replace(/^!/, '').trim()).filter(Boolean);
  const evaluatePathScope = (relPath) => {
    if (normalizedDenied.length > 0 && pathMatchesAllowed(relPath, normalizedDenied)) {
      return { ok: false, reason: 'denied' };
    }
    if (hasAllowedPaths && !pathMatchesAllowed(relPath, allowedPaths, { deniedPatterns: deniedPaths })) {
      return { ok: false, reason: 'outside_allowed' };
    }
    return { ok: true, reason: null };
  };
  const forbiddenAbstractions = Array.isArray(contract.scope?.forbidden_abstractions)
    ? contract.scope.forbidden_abstractions
    : [];
  const nonGoalTerms = extractNonGoalTerms(contract.non_goals);

  const isExplicitlyDenied = (relPath) =>
    Boolean(relPath && normalizedDenied.length > 0 && pathMatchesAllowed(relPath, normalizedDenied));

  const isMovedNonExemptToExempt = (f) => {
    if (isExplicitlyDenied(f.file) || !isExemptStatePath(f.file, contract)) return false;
    const oldPath = f.oldFile || f.renameFrom;
    return Boolean(oldPath && oldPath !== f.file && (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract)));
  };

  for (const f of parsedFiles) {
    if (!isExplicitlyDenied(f.file) && isExemptStatePath(f.file, contract)) {
      if (isDeferredWorkPath(f.file)) {
        deferredSuggestions.push(...extractDeferredItems(f, effectiveRepoRoot));
      }
      const oldPath = f.oldFile || f.renameFrom;
      if (oldPath && oldPath !== f.file && (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract))) {
        const oldCheck = evaluatePathScope(oldPath);
        if (!oldCheck.ok) {
          extra.push({
            type: 'OUT_OF_SCOPE_PATH',
            file: oldPath,
            detail:
              oldCheck.reason === 'denied'
                ? `Renamed source path "${oldPath}" is explicitly denied by contract.scope.denied_paths`
                : `Renamed source path "${oldPath}" is outside contract.scope.allowed_paths`,
          });
        }
      }
      continue;
    }

    const fileCheck = evaluatePathScope(f.file);
    if (!fileCheck.ok) {
      extra.push({
        type: 'OUT_OF_SCOPE_PATH',
        file: f.file,
        detail:
          fileCheck.reason === 'denied'
            ? `Changed path "${f.file}" is explicitly denied by contract.scope.denied_paths`
            : `Changed path "${f.file}" is outside contract.scope.allowed_paths`,
      });
    }
    const oldPath = f.oldFile || f.renameFrom;
    if (oldPath && oldPath !== f.file && (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract))) {
      const oldCheck = evaluatePathScope(oldPath);
      if (!oldCheck.ok) {
        extra.push({
          type: 'OUT_OF_SCOPE_PATH',
          file: oldPath,
          detail:
            oldCheck.reason === 'denied'
              ? `Renamed source path "${oldPath}" is explicitly denied by contract.scope.denied_paths`
              : `Renamed source path "${oldPath}" is outside contract.scope.allowed_paths`,
        });
      }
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

    const addedExports = extractExportsFromLines(f.addedLines);
    const addedExportNames = [];
    for (const [sym, info] of addedExports.entries()) {
      if (sym !== 'default') addedExportNames.push(sym);
      if (info.defaultName) addedExportNames.push(info.defaultName);
      if (info.localName) addedExportNames.push(info.localName);
    }
    const addedDeclaredIds = extractDeclaredIdentifiers(f.addedLines, f.file);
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

    if (/(registry|queue|cache|plugin)/i.test((contract.non_goals || []).join(' '))) {
      for (const specMatch of addedText.matchAll(
        /\b(?:class|export\s+(?:class|const|function))\s+([A-Za-z_$][\w$]*(?:Registry|Queue|Cache|PluginManager))\b/g,
      )) {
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
      const implementedOutsideAllowed = nonExemptFiles.some(
        (f) => symRe.test(f.addedLines.join('\n')) && !evaluatePathScope(f.file).ok,
      );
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
  const weakening = detectSurfaceWeakening(resolvedDiff, {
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
    const oldPathStillPresent = (() => {
      if (!oldPath || oldPath === f.file) return true;
      if (gitRoot && typeof diffText !== 'string' && effectiveHead) {
        return readGitFileAtRef(effectiveRepoRoot, effectiveHead, oldPath) !== null;
      }
      if (effectiveRepoRoot) {
        try {
          return fs.existsSync(path.join(effectiveRepoRoot, oldPath));
        } catch {
          return false;
        }
      }
      return false;
    })();
    const renamedAway = Boolean(
      oldPath &&
        oldPath !== f.file &&
        (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract)) &&
        !oldPathStillPresent,
    );
    const exportsRemovedAtSource = movedIntoExempt || renamedAway;
    const targetFile = exportsRemovedAtSource ? oldPath : f.file;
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
    const currExports = exportsRemovedAtSource
      ? new Map()
      : currText !== null
        ? extractExportsFromLines(currText.split(/\r?\n/))
        : extractExportsFromLines(f.addedLines);
    const addedDiffExports = exportsRemovedAtSource ? new Map() : extractExportsFromLines(f.addedLines);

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

    const guardWeakness = detectAuthGuardWeakening({
      fileRecord: f,
      targetFile,
      prevText,
      currText,
    });
    if (guardWeakness) {
      blastRadius.push(guardWeakness);
    }
  }

  // 7. Optional repo invariants (.stackpowers/invariants.json) — zero-op when absent
  const invariantViolations = [];
  if (effectiveRepoRoot) {
    const invPath = path.join(effectiveRepoRoot, '.stackpowers', 'invariants.json');
    const invStat = fs.lstatSync(invPath, { throwIfNoEntry: false });
    if (invStat && invStat.isFile() && !invStat.isSymbolicLink()) {
      let invariants = null;
      try {
        invariants = JSON.parse(fs.readFileSync(invPath, 'utf8'));
      } catch (err) {
        invariantViolations.push({
          code: 'INVARIANT_INVALID_CONFIG',
          file: '.stackpowers/invariants.json',
          detail: `Invalid JSON in .stackpowers/invariants.json: ${err.message}`,
        });
      }
      if (invariants && typeof invariants === 'object') {
        const forbiddenPkgs = Array.isArray(invariants.forbidden_packages) ? invariants.forbidden_packages : [];
        const canonicalHelpers = Array.isArray(invariants.canonical_helpers) ? invariants.canonical_helpers : [];
        const layerBoundaries = Array.isArray(invariants.layer_boundaries) ? invariants.layer_boundaries : [];
        const forbiddenPatterns = Array.isArray(invariants.forbidden_patterns) ? invariants.forbidden_patterns : [];
        const reportedUnsafe = new Set();
        for (const f of parsedFiles) {
          if (f.status === 'deleted' || isExemptStatePath(f.file, contract)) continue;
          const addedLines = f.addedLines || [];
          const addedText = addedLines.join('\n');
          if (!addedText) continue;
          if (forbiddenPkgs.length > 0 && /(?:^|\/)package\.json$/i.test(f.file)) {
            for (const pkg of forbiddenPkgs) {
              if (typeof pkg !== 'string' || !pkg.trim()) continue;
              const escaped = pkg.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              if (new RegExp(`"${escaped}"\\s*:`).test(addedText)) {
                invariantViolations.push({
                  code: 'INVARIANT_FORBIDDEN_PACKAGE',
                  file: f.file,
                  package: pkg.trim(),
                  detail: `Added forbidden package "${pkg.trim()}" in ${f.file}`,
                });
              }
            }
          }
          for (const h of canonicalHelpers) {
            if (!h || typeof h.pattern !== 'string' || !h.pattern || h.pattern.length > 200) continue;
            if (typeof h.glob === 'string' && h.glob.trim() && !pathMatchesAllowed(f.file, [h.glob.trim()])) continue;
            const compiled = compileSafeRegex(h.pattern);
            if (!compiled.ok) continue;
            if (compiled.regex.test(addedText)) {
              invariantViolations.push({
                code: 'INVARIANT_CANONICAL_HELPER',
                ...(h.id ? { id: h.id } : {}),
                file: f.file,
                prefer: h.prefer,
                detail: h.message || `Use canonical helper "${h.prefer}" instead of "${h.pattern}" in ${f.file}`,
              });
            }
          }
          for (const lb of layerBoundaries) {
            if (!lb || typeof lb.from_glob !== 'string' || typeof lb.forbid_import !== 'string') continue;
            if (!pathMatchesAllowed(f.file, [lb.from_glob])) continue;
            const escImport = lb.forbid_import.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const importRe = new RegExp(`(?:from\\s+['"][^'"]*${escImport}|require\\s*\\(\\s*['"][^'"]*${escImport}|import\\s*\\(\\s*['"][^'"]*${escImport})`);
            if (importRe.test(addedText)) {
              invariantViolations.push({
                code: 'INVARIANT_LAYER_BOUNDARY',
                ...(lb.id ? { id: lb.id } : {}),
                file: f.file,
                forbid_import: lb.forbid_import,
                detail: lb.message || `Layer boundary forbids importing "${lb.forbid_import}" from ${f.file}`,
              });
            }
          }
          for (const fp of forbiddenPatterns) {
            if (!fp || typeof fp.pattern !== 'string' || !fp.pattern) continue;
            if (typeof fp.glob === 'string' && fp.glob.trim() && !pathMatchesAllowed(f.file, [fp.glob.trim()])) continue;
            const compiled = compileSafeRegex(fp.pattern);
            if (!compiled.ok) {
              if (!reportedUnsafe.has(fp.pattern)) {
                reportedUnsafe.add(fp.pattern);
                invariantViolations.push({
                  code: 'INVARIANT_UNSAFE_PATTERN',
                  ...(fp.id ? { id: fp.id } : {}),
                  file: '.stackpowers/invariants.json',
                  pattern: fp.pattern,
                  detail: compiled.error,
                });
              }
              continue;
            }
            if (addedLines.some((line) => compiled.regex.test(line))) {
              invariantViolations.push({
                code: 'INVARIANT_FORBIDDEN_PATTERN',
                ...(fp.id ? { id: fp.id } : {}),
                file: f.file,
                pattern: fp.pattern,
                detail: fp.message || `Added code matches forbidden pattern "${fp.pattern}" in ${f.file}`,
              });
            }
          }
        }
      }
    }
  }

  const hasFailures =
    missing.length > 0 ||
    extra.length > 0 ||
    misunderstood.length > 0 ||
    thresholdWeakening.length > 0 ||
    blastRadius.length > 0 ||
    contradictions.length > 0 ||
    invariantViolations.length > 0;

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
    invariant_violations: invariantViolations,
    deferred_suggestions: deferredSuggestions,
    contradictions,
    refactor_fair: !hasFailures,
    changed_files: parsedFiles.map((f) => f.file),
  };
}
