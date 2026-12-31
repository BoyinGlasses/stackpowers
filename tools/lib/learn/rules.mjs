import fs from 'node:fs';
import path from 'node:path';
import { resolveGitWorktreeRoot } from '../diff-core.mjs';
import { reviewScope } from '../scope/review.mjs';
import { checkReadOnlyActiveContract, guardCliWritePath } from '../verifier/out-path.mjs';
import { MAX_LEARN_PATTERN_LEN, validateRegexSafety } from './regex-safety.mjs';
import {
  ALLOWED_TOP_KEYS,
  LEARN_KINDS,
  calibrateLesson,
  isNonEmpty,
  loadInvariantsFile,
} from './calibrate.mjs';

export { LEARN_KINDS, calibrateLesson };

function upsertRule(doc, kind, rule) {
  let added = false;
  let deduplicated = false;

  if (kind === 'forbidden-package') {
    const list = Array.isArray(doc.forbidden_packages) ? [...doc.forbidden_packages] : [];
    if (list.includes(rule)) deduplicated = true;
    else {
      list.push(rule);
      added = true;
    }
    doc.forbidden_packages = list;
  } else if (kind === 'layer-boundary') {
    const list = Array.isArray(doc.layer_boundaries) ? [...doc.layer_boundaries] : [];
    const idx = list.findIndex((i) => i && i.from_glob === rule.from_glob && i.forbid_import === rule.forbid_import);
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...rule };
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.layer_boundaries = list;
  } else if (kind === 'canonical-helper') {
    const list = Array.isArray(doc.canonical_helpers) ? [...doc.canonical_helpers] : [];
    const idx = list.findIndex(
      (i) => i && i.pattern === rule.pattern && i.prefer === rule.prefer && (i.glob || null) === (rule.glob || null),
    );
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...rule };
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.canonical_helpers = list;
  } else if (kind === 'forbidden-pattern') {
    const list = Array.isArray(doc.forbidden_patterns) ? [...doc.forbidden_patterns] : [];
    const idx = list.findIndex((i) => i && i.pattern === rule.pattern && (i.glob || null) === (rule.glob || null));
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...rule };
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.forbidden_patterns = list;
  }

  return { added, deduplicated };
}

export function addLesson({
  repoDir = process.cwd(),
  kind,
  id = null,
  fromGlob = null,
  forbidImport = null,
  pkg = null,
  pattern = null,
  prefer = null,
  glob = null,
  message = null,
  positiveSample = null,
  negativeSample = null,
  dryRun = false,
} = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }

  const roCheck = checkReadOnlyActiveContract([absRepo], 'sp learn add');
  if (!roCheck.ok) return roCheck;

  if (!isNonEmpty(kind) || !LEARN_KINDS.has(kind.trim())) {
    return {
      ok: false,
      exitCode: 2,
      error: `Invalid --kind "${kind || ''}": expected layer-boundary|forbidden-package|canonical-helper|forbidden-pattern`,
    };
  }
  const normKind = kind.trim();

  if (glob !== null && glob !== undefined && (!isNonEmpty(glob) || glob.includes('\0'))) {
    return { ok: false, exitCode: 2, error: 'Invalid --glob: must be a non-empty string without NUL bytes' };
  }

  let rule = null;
  if (normKind === 'layer-boundary') {
    if (!isNonEmpty(fromGlob) || !isNonEmpty(forbidImport)) {
      return { ok: false, exitCode: 2, error: 'layer-boundary requires --from-glob <g> and --forbid-import <imp>' };
    }
    rule = {
      ...(isNonEmpty(id) ? { id: id.trim() } : {}),
      from_glob: fromGlob.trim(),
      forbid_import: forbidImport.trim(),
      ...(isNonEmpty(message) ? { message: message.trim() } : {}),
    };
  } else if (normKind === 'forbidden-package') {
    if (!isNonEmpty(pkg)) {
      return { ok: false, exitCode: 2, error: 'forbidden-package requires --package <pkg>' };
    }
    rule = pkg.trim();
  } else if (normKind === 'canonical-helper') {
    if (!isNonEmpty(pattern) || !isNonEmpty(prefer)) {
      return { ok: false, exitCode: 2, error: 'canonical-helper requires --pattern <re> and --prefer <helper>' };
    }
    const safety = validateRegexSafety(pattern);
    if (!safety.ok) return { ok: false, exitCode: 1, code: safety.code, error: safety.error };
    rule = {
      ...(isNonEmpty(id) ? { id: id.trim() } : {}),
      ...(isNonEmpty(glob) ? { glob: glob.trim() } : {}),
      pattern,
      prefer: prefer.trim(),
      ...(isNonEmpty(message) ? { message: message.trim() } : {}),
    };
  } else if (normKind === 'forbidden-pattern') {
    if (!isNonEmpty(pattern) || !isNonEmpty(message)) {
      return { ok: false, exitCode: 2, error: 'forbidden-pattern requires --pattern <re> and --message <m>' };
    }
    const safety = validateRegexSafety(pattern);
    if (!safety.ok) return { ok: false, exitCode: 1, code: safety.code, error: safety.error };
    rule = {
      ...(isNonEmpty(id) ? { id: id.trim() } : {}),
      ...(isNonEmpty(glob) ? { glob: glob.trim() } : {}),
      pattern,
      message: message.trim(),
    };
  }

  const calibration = calibrateLesson(normKind, rule, { positiveSample, negativeSample });
  if (!calibration.ok) {
    return {
      ok: false,
      exitCode: 1,
      code: calibration.code || 'CALIBRATION_FAILED',
      kind: normKind,
      rule,
      calibration,
      error: calibration.error,
    };
  }

  const loaded = loadInvariantsFile(absRepo);
  if (loaded.error) {
    return { ok: false, exitCode: 1, error: loaded.error, invariants_path: loaded.invPath };
  }

  const doc = { ...loaded.data };
  const { added, deduplicated } = upsertRule(doc, normKind, rule);

  if (!dryRun) {
    const guard = guardCliWritePath(loaded.invPath, {
      repoDir: absRepo,
      confineToStackpowers: true,
      toolName: 'sp learn add',
    });
    if (!guard.ok) return guard;
    fs.mkdirSync(path.dirname(loaded.invPath), { recursive: true });
    fs.writeFileSync(loaded.invPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }

  return {
    ok: true,
    exitCode: 0,
    kind: normKind,
    rule,
    calibration,
    invariants_path: loaded.invPath,
    added,
    deduplicated,
    dry_run: Boolean(dryRun),
  };
}

export function listLessons({ repoDir = process.cwd() } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }
  const loaded = loadInvariantsFile(absRepo);
  if (loaded.error) {
    return { ok: false, exitCode: 1, error: loaded.error, invariants_path: loaded.invPath };
  }

  const rules = {
    layer_boundaries: Array.isArray(loaded.data.layer_boundaries) ? loaded.data.layer_boundaries : [],
    forbidden_packages: Array.isArray(loaded.data.forbidden_packages) ? loaded.data.forbidden_packages : [],
    canonical_helpers: Array.isArray(loaded.data.canonical_helpers) ? loaded.data.canonical_helpers : [],
    forbidden_patterns: Array.isArray(loaded.data.forbidden_patterns) ? loaded.data.forbidden_patterns : [],
  };
  const lessons = [
    ...rules.layer_boundaries.map((r) => ({ kind: 'layer-boundary', rule: r })),
    ...rules.forbidden_packages.map((r) => ({ kind: 'forbidden-package', rule: r })),
    ...rules.canonical_helpers.map((r) => ({ kind: 'canonical-helper', rule: r })),
    ...rules.forbidden_patterns.map((r) => ({ kind: 'forbidden-pattern', rule: r })),
  ];

  return {
    ok: true,
    exitCode: 0,
    exists: loaded.exists,
    invariants_path: loaded.invPath,
    total: lessons.length,
    rules,
    lessons,
  };
}

function collectScopeInvariantViolations(absRepo, diffBase, contractPath) {
  const gitRoot = resolveGitWorktreeRoot(absRepo);
  if (!gitRoot && !contractPath) return [];
  let contract = null;
  if (contractPath && fs.existsSync(path.resolve(contractPath))) {
    try {
      contract = JSON.parse(fs.readFileSync(path.resolve(contractPath), 'utf8'));
    } catch {
      contract = null;
    }
  }
  if (!contract) {
    contract = {
      id: 'learn-verify',
      revision: 1,
      intent: 'Verify learned invariants against repository diff',
      goal: 'Verify learned invariants',
      non_goals: [],
      invariants: ['Honor .stackpowers/invariants.json'],
      acceptance: ['Zero invariant violations'],
      endpoint: 'implement-and-verify',
      authority: { allow_write: true, allow_merge: false, allow_deploy: false },
      scope: { allowed_paths: ['**'], forbidden_writes: false },
    };
  }
  const violations = [];
  const seen = new Set();
  const pushAll = (list) => {
    for (const v of Array.isArray(list) ? list : []) {
      const key = `${v.code}:${v.file}:${v.detail}`;
      if (!seen.has(key)) {
        seen.add(key);
        violations.push(v);
      }
    }
  };
  pushAll(reviewScope({ contract, repoDir: absRepo, base: diffBase || null, head: diffBase ? 'HEAD' : null }).invariant_violations);
  if (diffBase) {
    pushAll(reviewScope({ contract, repoDir: absRepo }).invariant_violations);
  }
  return violations;
}

export function validateInvariantsData(data) {
  const issues = [];
  const calibrationResults = [];
  let checked = 0;

  for (const key of Object.keys(data)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      issues.push({ code: 'SCHEMA_UNKNOWN_PROPERTY', key, detail: `Unknown invariants property "${key}"` });
    }
  }

  const readArr = (key) => {
    if (data[key] === undefined) return [];
    if (!Array.isArray(data[key])) {
      issues.push({ code: 'SCHEMA_TYPE_ERROR', key, detail: `"${key}" must be an array` });
      return [];
    }
    return data[key];
  };

  for (const pkg of readArr('forbidden_packages')) {
    checked++;
    if (!isNonEmpty(pkg)) {
      issues.push({ code: 'SCHEMA_INVALID_ITEM', key: 'forbidden_packages', detail: 'forbidden_packages item must be non-empty string' });
      continue;
    }
    const cal = calibrateLesson('forbidden-package', pkg);
    calibrationResults.push(cal);
    if (!cal.ok) issues.push({ code: 'CALIBRATION_FAILED', kind: 'forbidden-package', detail: cal.error });
  }

  for (const lb of readArr('layer_boundaries')) {
    checked++;
    if (!lb || typeof lb !== 'object' || !isNonEmpty(lb.from_glob) || !isNonEmpty(lb.forbid_import)) {
      issues.push({ code: 'SCHEMA_INVALID_ITEM', key: 'layer_boundaries', detail: 'layer_boundaries item requires from_glob and forbid_import' });
      continue;
    }
    const cal = calibrateLesson('layer-boundary', lb);
    calibrationResults.push(cal);
    if (!cal.ok) issues.push({ code: 'CALIBRATION_FAILED', kind: 'layer-boundary', detail: cal.error });
  }

  for (const [key, kind, req2] of [
    ['canonical_helpers', 'canonical-helper', 'prefer'],
    ['forbidden_patterns', 'forbidden-pattern', 'message'],
  ]) {
    for (const item of readArr(key)) {
      checked++;
      if (!item || typeof item !== 'object' || !isNonEmpty(item.pattern) || !isNonEmpty(item[req2])) {
        issues.push({ code: 'SCHEMA_INVALID_ITEM', key, detail: `${key} item requires pattern and ${req2}` });
        continue;
      }
      if (item.pattern.length > MAX_LEARN_PATTERN_LEN) {
        issues.push({ code: 'REGEX_TOO_LONG', kind, detail: `pattern exceeds ${MAX_LEARN_PATTERN_LEN} chars` });
        continue;
      }
      const cal = calibrateLesson(kind, item);
      calibrationResults.push(cal);
      if (!cal.ok) issues.push({ code: cal.code || 'CALIBRATION_FAILED', kind, detail: cal.error });
    }
  }

  return { checked, issues, calibration_results: calibrationResults };
}

export function verifyLessons({ repoDir = process.cwd(), diffBase = null, contractPath = null } = {}) {
  const absRepo = path.resolve(repoDir || process.cwd());
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return { ok: false, verdict: 'BLOCKED', exitCode: 2, error: `Repository directory does not exist: ${repoDir}` };
  }

  const loaded = loadInvariantsFile(absRepo);
  if (loaded.error) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      exists: loaded.exists,
      invariants_path: loaded.invPath,
      checked: 0,
      issues: [{ code: 'INVARIANT_INVALID_CONFIG', detail: loaded.error }],
      calibration_results: [],
      scope_violations: [],
    };
  }
  if (!loaded.exists) {
    return {
      ok: true,
      verdict: 'PASS',
      exitCode: 0,
      exists: false,
      invariants_path: loaded.invPath,
      checked: 0,
      issues: [],
      calibration_results: [],
      scope_violations: [],
    };
  }

  const { checked, issues, calibration_results: calibrationResults } = validateInvariantsData(loaded.data);
  const scopeViolations = collectScopeInvariantViolations(absRepo, diffBase, contractPath);
  const ok = issues.length === 0 && scopeViolations.length === 0;
  return {
    ok,
    verdict: ok ? 'PASS' : 'FAIL',
    exitCode: ok ? 0 : 1,
    exists: true,
    invariants_path: loaded.invPath,
    checked,
    issues,
    calibration_results: calibrationResults,
    scope_violations: scopeViolations,
  };
}
