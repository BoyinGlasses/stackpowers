import fs from 'node:fs';
import path from 'node:path';
import { compileSafeRegex } from '../learn/regex-safety.mjs';
import {
  detectAuthGuardWeakening,
  extractExportsFromLines,
  findConsumersOfExport,
  isExemptStatePath,
  pathMatchesAllowed,
  readGitFileAtRef,
} from '../diff-core.mjs';

export const NON_GOAL_STOPWORDS = new Set([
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

export const INTENT_EXPANSION_NOUNS = [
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

export function extractDeferredItems(fileRecord, repoDir) {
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

export function splitIdentifierTokens(ident) {
  const spaced = String(ident || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ');
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function identifierMatchesNonGoalTerm(ident, term) {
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

export function extractNonGoalTerms(nonGoals = []) {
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

export function extractCamelIdentifiers(text) {
  const ids = new Set();
  const re = /\b([a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+)\b/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    ids.add(m[1]);
  }
  return [...ids];
}

// E20 Blast radius: broken exported consumer contracts & weakened access-control guards
export function evaluateBlastRadius({
  parsedFiles,
  contract,
  effectiveRepoRoot,
  effectiveBase,
  effectiveHead,
  gitRoot,
  diffText,
  isExplicitlyDenied,
  isMovedNonExemptToExempt,
}) {
  const blastRadius = [];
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
  return blastRadius;
}

// Optional repo invariants (.stackpowers/invariants.json) — zero-op when absent
export function evaluateRepoInvariants({ effectiveRepoRoot, parsedFiles, contract }) {
  const invariantViolations = [];
  if (!effectiveRepoRoot) return invariantViolations;
  const invPath = path.join(effectiveRepoRoot, '.stackpowers', 'invariants.json');
  const invStat = fs.lstatSync(invPath, { throwIfNoEntry: false });
  if (!invStat || !invStat.isFile() || invStat.isSymbolicLink()) return invariantViolations;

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
  if (!invariants || typeof invariants !== 'object') return invariantViolations;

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
  return invariantViolations;
}
