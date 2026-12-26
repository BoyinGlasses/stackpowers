import fs from 'node:fs';
import path from 'node:path';
import { pathMatchesAllowed } from '../diff-core.mjs';
import { compileSafeRegex, synthesizePositiveSample } from './regex-safety.mjs';

export const LEARN_KINDS = new Set([
  'layer-boundary',
  'forbidden-package',
  'canonical-helper',
  'forbidden-pattern',
]);

export const ALLOWED_TOP_KEYS = new Set([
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

export function isNonEmpty(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function deriveSampleFileForGlob(glob) {
  if (!isNonEmpty(glob)) return 'src/sample.mjs';
  const cleaned = glob.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const replaced = cleaned
    .replace(/\*\*/g, 'nested')
    .replace(/\*/g, 'sample')
    .replace(/\?/g, 'x');
  return replaced.endsWith('/') ? `${replaced}sample.mjs` : replaced;
}

export function loadInvariantsFile(repoDir) {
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
            ? 'Calibration failed: layer-boundary rule did not trigger on positive sample'
            : 'Calibration failed: layer-boundary rule falsely triggered on clean negative sample',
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
