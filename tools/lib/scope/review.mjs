import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isReadOnlyContract, resolveAuthority } from '../authority.mjs';
import { isGitUnavailableError, probeGitBinary, probeRepoCleanliness } from '../evidence/git-digest.mjs';
import {
  buildUntrackedDiffs,
  detectSurfaceWeakening,
  escapeRegex,
  extractDeclaredIdentifiers,
  extractExportsFromLines,
  isDeferredWorkPath,
  isExemptStatePath,
  normalizePosix,
  parseUnifiedDiff,
  pathMatchesAllowed,
  resolveContractBaseSha,
  resolveGitWorktreeRoot,
  verifyGitRef,
} from '../diff-core.mjs';
import {
  INTENT_EXPANSION_NOUNS,
  evaluateBlastRadius,
  evaluateRepoInvariants,
  extractCamelIdentifiers,
  extractDeferredItems,
  extractNonGoalTerms,
  identifierMatchesNonGoalTerm,
} from './invariants.mjs';

const REQUIRED_CONTRACT_FIELDS = ['id', 'revision', 'intent', 'goal', 'acceptance', 'endpoint'];

function resolveCommitSha(repoRoot, ref) {
  if (!repoRoot || typeof ref !== 'string') return null;
  const clean = ref.trim();
  if (!clean || clean.startsWith('-')) return null;
  try {
    const sha = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', `${clean}^{commit}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function isCommitAncestor(repoRoot, ancestorRef, descendantRef) {
  if (!repoRoot || !ancestorRef || !descendantRef) return false;
  try {
    execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', ancestorRef, descendantRef], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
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
  if (resolvedRepo && typeof diffText !== 'string') {
    const gitProbe = probeRepoCleanliness(resolvedRepo);
    if (gitProbe.gitUnavailable) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        code: 'E10_GIT_UNAVAILABLE',
        error: gitProbe.error,
      };
    }
    if ((effectiveBase || effectiveHead) && !gitProbe.isGitRepo) {
      const bin = probeGitBinary();
      if (!bin.available) {
        return {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E10_GIT_UNAVAILABLE',
          error: `E10_GIT_UNAVAILABLE: Cannot resolve git refs because git executable is unavailable on PATH (${bin.error}).`,
        };
      }
    }
  }
  const gitRoot = resolvedRepo ? resolveGitWorktreeRoot(resolvedRepo) : null;
  const effectiveRepoRoot = gitRoot || resolvedRepo;

  const explicitGitRange = typeof diffText !== 'string' && Boolean(effectiveBase || effectiveHead);
  const isExemptDiffFile = (f) =>
    isExemptStatePath(f.file, contract, { status: f.status, tracked: Boolean(f.oldFile || f.renameFrom) });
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
      if (isGitUnavailableError(err)) {
        return {
          ok: false,
          verdict: 'BLOCKED',
          exitCode: 2,
          code: 'E10_GIT_UNAVAILABLE',
          error: `E10_GIT_UNAVAILABLE: git diff failed because git executable is unavailable on PATH (${detail})`,
        };
      }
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
      if (!isExemptDiffFile(f)) return true;
      const oldPath = f.oldFile || f.renameFrom;
      return Boolean(oldPath && oldPath !== f.file && !isExemptStatePath(oldPath, contract, { status: f.status, tracked: true }));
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
  const deferredSuggestions = [];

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

  const nonExemptFiles = parsedFiles.filter((f) => !isExemptDiffFile(f));
  const contractBaseCommit =
    readOnlyContract && explicitGitRange && gitRoot && effectiveHead
      ? resolveCommitSha(effectiveRepoRoot, contract?.base_sha)
      : null;
  const isPreContractReadOnlyInspection = Boolean(
    contractBaseCommit && isCommitAncestor(effectiveRepoRoot, effectiveHead, contractBaseCommit),
  );
  let unauthorizedReadOnlyFiles = nonExemptFiles;
  if (isPreContractReadOnlyInspection) {
    // Historical PR commits at or before contract.base_sha are pre-existing; only working-tree writes violate E15.
    unauthorizedReadOnlyFiles = [];
    if (verifyGitRef(effectiveRepoRoot, 'HEAD').ok) {
      const wtDiff = execFileSync(
        'git',
        ['-C', effectiveRepoRoot, '-c', 'core.quotePath=false', 'diff', '--find-renames', 'HEAD'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
      );
      const wtUntracked = buildUntrackedDiffs(effectiveRepoRoot, wtDiff);
      const wtCombined = wtUntracked
        ? wtDiff
          ? `${wtDiff.endsWith('\n') ? wtDiff : `${wtDiff}\n`}${wtUntracked}`
          : wtUntracked
        : wtDiff;
      unauthorizedReadOnlyFiles = parseUnifiedDiff(wtCombined).filter((f) => !isExemptDiffFile(f));
    }
  }
  if (readOnlyContract && unauthorizedReadOnlyFiles.length > 0) {
    const authDesc =
      typeof contract.authority === 'string'
        ? `"${contract.authority}"`
        : !authorityResolution.ok
          ? `invalid (${authorityResolution.error})`
          : contract.authority?.allow_write !== undefined
            ? contract.authority.allow_write
            : JSON.stringify(contract.authority ?? null);
    const msg = `Contradictory/unauthorized write: contract endpoint="${contract.endpoint}" / authority=${authDesc} forbids code edits, but diff modifies ${unauthorizedReadOnlyFiles.map((f) => f.file).join(', ')}`;
    contradictions.push({ code: 'UNAUTHORIZED_WRITE_VS_CONTRACT', message: msg });
    misunderstood.push({ type: 'UNAUTHORIZED_WRITE_VS_CONTRACT', detail: msg });
  }

  // 2. Classify deferred-work.md (E25) and check allowed_paths / denied_paths / forbidden_abstractions / non_goals (E02)
  const hasAllowedPaths =
    Array.isArray(contract.scope?.allowed_paths) &&
    !(isPreContractReadOnlyInspection && contract.scope.allowed_paths.length === 0);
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
    if (isExplicitlyDenied(f.file) || !isExemptDiffFile(f)) return false;
    const oldPath = f.oldFile || f.renameFrom;
    return Boolean(oldPath && oldPath !== f.file && (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract, { status: f.status, tracked: true })));
  };

  for (const f of parsedFiles) {
    if (!isExplicitlyDenied(f.file) && isExemptDiffFile(f)) {
      if (isDeferredWorkPath(f.file)) {
        deferredSuggestions.push(...extractDeferredItems(f, effectiveRepoRoot));
      }
      const oldPath = f.oldFile || f.renameFrom;
      if (oldPath && oldPath !== f.file && (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract, { status: f.status, tracked: true }))) {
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
    if (oldPath && oldPath !== f.file && (isExplicitlyDenied(oldPath) || !isExemptStatePath(oldPath, contract, { status: f.status, tracked: true }))) {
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

  // 6. E20 Blast radius & 7. Optional repo invariants (.stackpowers/invariants.json)
  const blastRadius = evaluateBlastRadius({
    parsedFiles,
    contract,
    effectiveRepoRoot,
    effectiveBase,
    effectiveHead,
    gitRoot,
    diffText,
    isExplicitlyDenied,
    isMovedNonExemptToExempt,
  });
  const invariantViolations = evaluateRepoInvariants({ effectiveRepoRoot, parsedFiles, contract });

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
