import fs from 'node:fs';
import path from 'node:path';
import { pathMatchesAllowed, resolveGitWorktreeRoot } from '../diff-core.mjs';
import { reviewScope } from '../scope-diff.mjs';
import { checkReadOnlyActiveContract, guardCliWritePath } from '../verifier/out-path.mjs';
import {
  MAX_LEARN_PATTERN_LEN,
  compileSafeRegex,
  synthesizePositiveSample,
  validateRegexSafety,
} from './regex-safety.mjs';

export const LEARN_KINDS = new Set([
  'layer-boundary',
  'forbidden-package',
  'canonical-helper',
  'forbidden-pattern',
]);

const ALLOWED_TOP_KEYS = new Set([
  'forbidden_packages',
  'canonical_helpers',
  'layer_boundaries',
  'forbidden_patterns',
]);

const DEFAULT_CLEAN_CODE = [
  'const okValue = 42;',
  'export function cleanExample(input) {',
  '  return Number(input) + okValue;',
  '}',
].join('\n');

function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function deriveSampleFileForGlob(glob) {
  if (!isNonEmpty(glob)) return 'src/sample.mjs';
  const cleaned = glob.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const replaced = cleaned
    .replace(/\*\*/g, 'nested')
    .replace(/\*/g, 'sample')
    .replace(/\?/g, 'x');
  return replaced.endsWith('/') ? `${replaced}sample.mjs` : replaced;
}

function loadInvariantsFile(repoDir) {
  const invPath = path.join(repoDir, '.stackpowers', 'invariants.json');
  const st = fs.lstatSync(invPath, { throwIfNoEntry: false });
  if (!st) return { exists: false, invPath, data: {}, error: null };
  if (st.isSymbolicLink() || !st.isFile()) {
    return { exists: true, invPath, data: null, error: 'Invariants file is not a regular file' };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(invPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, invPath, data: null, error: 'Invariants file must contain a JSON object' };
    }
    return { exists: true, invPath, data: parsed, error: null };
  } catch (err) {
    return { exists: true, invPath, data: null, error: `Invalid JSON in invariants file: ${err.message}` };
  }
}

export function calibrateLesson(kind, rule, { positiveSample = null, negativeSample = null } = {}) {
  if (kind === 'layer-boundary') {
    const sampleFile = deriveSampleFileForGlob(rule.from_glob);
    const globMatched = pathMatchesAllowed(sampleFile, [rule.from_glob]);
    const escImport = rule.forbid_import.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const importRe = new RegExp(
      `(?:from\\s+['"][^'"]*${escImport}|require\\s*\\(\\s*['"][^'"]*${escImport}|import\\s*\\(\\s*['"][^'"]*${escImport})`,
    );
    const pos = positiveSample !== null && positiveSample !== undefined
      ? String(positiveSample)
      : `import dep from "${rule.forbid_import}mod.mjs";`;
    const neg = negativeSample !== null && negativeSample !== undefined
      ? String(negativeSample)
      : 'import ok from "./safe-local-unit.mjs";';
    const posHit = globMatched && importRe.test(pos);
    const negHit = globMatched && importRe.test(neg);
    if (!posHit || negHit) {
      return {
        ok: false,
        kind,
        positive_matched: posHit,
        negative_matched: negHit,
        error: !globMatched
          ? `Calibration failed: from_glob "${rule.from_glob}" did not match derived sample path "${sampleFile}"`
          : !posHit
            ? `Calibration failed: layer-boundary rule did not trigger on positive sample`
            : `Calibration failed: layer-boundary rule falsely triggered on clean negative sample`,
      };
    }
    return { ok: true, kind, positive_matched: true, negative_matched: false, sample_file: sampleFile };
  }

  if (kind === 'forbidden-package') {
    const pkg = typeof rule === 'string' ? rule : '';
    const esc = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pkgRe = new RegExp(`"${esc}"\\s*:`);
    const pos = positiveSample !== null && positiveSample !== undefined
      ? String(positiveSample)
      : `{"dependencies": {"${pkg}": "^1.0.0"}}`;
    const neg = negativeSample !== null && negativeSample !== undefined
      ? String(negativeSample)
      : '{"dependencies": {"safe-unrelated-pkg-control": "^1.0.0"}}';
    const posHit = pkgRe.test(pos);
    const negHit = pkgRe.test(neg);
    if (!posHit || negHit) {
      return {
        ok: false,
        kind,
        positive_matched: posHit,
        negative_matched: negHit,
        error: !posHit
          ? `Calibration failed: forbidden-package "${pkg}" did not trigger on positive sample`
          : `Calibration failed: forbidden-package "${pkg}" falsely triggered on clean negative sample`,
      };
    }
    return { ok: true, kind, positive_matched: true, negative_matched: false };
  }

  if (kind === 'canonical-helper' || kind === 'forbidden-pattern') {
    const compiled = compileSafeRegex(rule.pattern);
    if (!compiled.ok) {
      return { ok: false, kind, code: compiled.code, positive_matched: false, negative_matched: false, error: compiled.error };
    }
    if (rule.glob) {
      const sampleFile = deriveSampleFileForGlob(rule.glob);
      if (!pathMatchesAllowed(sampleFile, [rule.glob])) {
        return {
          ok: false,
          kind,
          positive_matched: false,
          negative_matched: false,
          error: `Calibration failed: glob "${rule.glob}" did not match derived sample path "${sampleFile}"`,
        };
      }
    }
    const pos = positiveSample !== null && positiveSample !== undefined
      ? String(positiveSample)
      : synthesizePositiveSample(rule.pattern);
    const neg = negativeSample !== null && negativeSample !== undefined
      ? String(negativeSample)
      : DEFAULT_CLEAN_CODE;
    const posHit = compiled.regex.test(pos);
    const negHit = compiled.regex.test(neg);
    if (!posHit || negHit) {
      return {
        ok: false,
        kind,
        positive_matched: posHit,
        negative_matched: negHit,
        error: !posHit
          ? `Calibration failed: pattern "${rule.pattern}" did not match positive sample`
          : `Calibration failed: pattern "${rule.pattern}" is overbroad and matched clean negative sample`,
      };
    }
    return { ok: true, kind, positive_matched: true, negative_matched: false };
  }

  return { ok: false, kind, error: `Unsupported lesson kind: ${kind}` };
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
  let added = false;
  let deduplicated = false;

  if (normKind === 'forbidden-package') {
    const list = Array.isArray(doc.forbidden_packages) ? [...doc.forbidden_packages] : [];
    if (list.includes(rule)) {
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.forbidden_packages = list;
  } else if (normKind === 'layer-boundary') {
    const list = Array.isArray(doc.layer_boundaries) ? [...doc.layer_boundaries] : [];
    const idx = list.findIndex(
      (item) => item && item.from_glob === rule.from_glob && item.forbid_import === rule.forbid_import,
    );
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...rule };
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.layer_boundaries = list;
  } else if (normKind === 'canonical-helper') {
    const list = Array.isArray(doc.canonical_helpers) ? [...doc.canonical_helpers] : [];
    const idx = list.findIndex(
      (item) =>
        item &&
        item.pattern === rule.pattern &&
        item.prefer === rule.prefer &&
        (item.glob || null) === (rule.glob || null),
    );
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...rule };
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.canonical_helpers = list;
  } else if (normKind === 'forbidden-pattern') {
    const list = Array.isArray(doc.forbidden_patterns) ? [...doc.forbidden_patterns] : [];
    const idx = list.findIndex(
      (item) =>
        item &&
        item.pattern === rule.pattern &&
        (item.glob || null) === (rule.glob || null),
    );
    if (idx !== -1) {
      list[idx] = { ...list[idx], ...rule };
      deduplicated = true;
    } else {
      list.push(rule);
      added = true;
    }
    doc.forbidden_patterns = list;
  }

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

  const issues = [];
  const calibrationResults = [];
  let checked = 0;

  for (const key of Object.keys(loaded.data)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      issues.push({ code: 'SCHEMA_UNKNOWN_PROPERTY', key, detail: `Unknown invariants property "${key}"` });
    }
  }

  const validateArray = (key) => {
    if (loaded.data[key] === undefined) return [];
    if (!Array.isArray(loaded.data[key])) {
      issues.push({ code: 'SCHEMA_TYPE_ERROR', key, detail: `"${key}" must be an array` });
      return [];
    }
    return loaded.data[key];
  };

  for (const pkg of validateArray('forbidden_packages')) {
    checked++;
    if (!isNonEmpty(pkg)) {
      issues.push({ code: 'SCHEMA_INVALID_ITEM', key: 'forbidden_packages', detail: 'forbidden_packages item must be non-empty string' });
      continue;
    }
    const cal = calibrateLesson('forbidden-package', pkg);
    calibrationResults.push(cal);
    if (!cal.ok) issues.push({ code: 'CALIBRATION_FAILED', kind: 'forbidden-package', detail: cal.error });
  }

  for (const lb of validateArray('layer_boundaries')) {
    checked++;
    if (!lb || typeof lb !== 'object' || !isNonEmpty(lb.from_glob) || !isNonEmpty(lb.forbid_import)) {
      issues.push({ code: 'SCHEMA_INVALID_ITEM', key: 'layer_boundaries', detail: 'layer_boundaries item requires from_glob and forbid_import' });
      continue;
    }
    const cal = calibrateLesson('layer-boundary', lb);
    calibrationResults.push(cal);
    if (!cal.ok) issues.push({ code: 'CALIBRATION_FAILED', kind: 'layer-boundary', detail: cal.error });
  }

  for (const ch of validateArray('canonical_helpers')) {
    checked++;
    if (!ch || typeof ch !== 'object' || !isNonEmpty(ch.pattern) || !isNonEmpty(ch.prefer)) {
      issues.push({ code: 'SCHEMA_INVALID_ITEM', key: 'canonical_helpers', detail: 'canonical_helpers item requires pattern and prefer' });
      continue;
    }
    if (ch.pattern.length > MAX_LEARN_PATTERN_LEN) {
      issues.push({ code: 'REGEX_TOO_LONG', kind: 'canonical-helper', detail: `pattern exceeds ${MAX_LEARN_PATTERN_LEN} chars` });
      continue;
    }
    const cal = calibrateLesson('canonical-helper', ch);
    calibrationResults.push(cal);
    if (!cal.ok) issues.push({ code: cal.code || 'CALIBRATION_FAILED', kind: 'canonical-helper', detail: cal.error });
  }

  for (const fp of validateArray('forbidden_patterns')) {
    checked++;
    if (!fp || typeof fp !== 'object' || !isNonEmpty(fp.pattern) || !isNonEmpty(fp.message)) {
      issues.push({ code: 'SCHEMA_INVALID_ITEM', key: 'forbidden_patterns', detail: 'forbidden_patterns item requires pattern and message' });
      continue;
    }
    if (fp.pattern.length > MAX_LEARN_PATTERN_LEN) {
      issues.push({ code: 'REGEX_TOO_LONG', kind: 'forbidden-pattern', detail: `pattern exceeds ${MAX_LEARN_PATTERN_LEN} chars` });
      continue;
    }
    const cal = calibrateLesson('forbidden-pattern', fp);
    calibrationResults.push(cal);
    if (!cal.ok) issues.push({ code: cal.code || 'CALIBRATION_FAILED', kind: 'forbidden-pattern', detail: cal.error });
  }

  let scopeViolations = [];
  const gitRoot = resolveGitWorktreeRoot(absRepo);
  if (gitRoot || contractPath) {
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
    const scopeRes = reviewScope({
      contract,
      repoDir: absRepo,
      base: diffBase || null,
      head: diffBase ? 'HEAD' : null,
    });
    if (Array.isArray(scopeRes.invariant_violations)) {
      scopeViolations = scopeRes.invariant_violations;
    }
    // Also inspect working-tree uncommitted changes when diffBase was given
    if (diffBase) {
      const wtRes = reviewScope({ contract, repoDir: absRepo });
      if (Array.isArray(wtRes.invariant_violations)) {
        const seen = new Set(scopeViolations.map((v) => `${v.code}:${v.file}:${v.detail}`));
        for (const v of wtRes.invariant_violations) {
          const key = `${v.code}:${v.file}:${v.detail}`;
          if (!seen.has(key)) {
            seen.add(key);
            scopeViolations.push(v);
          }
        }
      }
    }
  }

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
