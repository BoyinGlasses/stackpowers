import fs from 'node:fs';
import path from 'node:path';
import { declaredSurfaces, surfaceContract } from '../verifier-runner.mjs';
import { evaluateGate, validateContractForGate } from './evaluate.mjs';

function isRegularNonSymlinkDir(dirPath) {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
}

function listRegularReceiptFiles(dirPath, matcher) {
  if (!isRegularNonSymlinkDir(dirPath)) return [];
  const files = [];
  for (const name of fs.readdirSync(dirPath).sort()) {
    if (!matcher(name)) continue;
    const full = path.join(dirPath, name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      files.push({ path: full, mtimeMs: st.mtimeMs });
    }
  }
  return files;
}

function findLatestRunReceiptFiles(runsDir, { surfacesOnly = false } = {}) {
  if (!isRegularNonSymlinkDir(runsDir)) return [];
  let best = null;
  for (const name of fs.readdirSync(runsDir).sort()) {
    if (name === '.stackpowers') continue;
    const subDir = path.join(runsDir, name);
    if (!isRegularNonSymlinkDir(subDir)) continue;
    let entries = listRegularReceiptFiles(path.join(subDir, 'surfaces'), (f) => f.endsWith('.receipt.json'));
    if (!entries.length && !surfacesOnly) {
      entries = listRegularReceiptFiles(subDir, (f) => f.includes('receipt') && f.endsWith('.json'));
    }
    if (!entries.length) continue;
    const newestMtime = Math.max(...entries.map((e) => e.mtimeMs));
    if (!best || newestMtime > best.newestMtime || (newestMtime === best.newestMtime && name.localeCompare(best.name) > 0)) {
      best = { name, newestMtime, files: entries.map((e) => e.path) };
    }
  }
  return best ? best.files : [];
}

function discoverReceiptFilesInDir(dirPath, allowStackpowersRecurse = true) {
  if (!isRegularNonSymlinkDir(dirPath)) return [];
  // 1. <dir>/surfaces/*.receipt.json
  const fromSurfaces = listRegularReceiptFiles(path.join(dirPath, 'surfaces'), (f) => f.endsWith('.receipt.json'));
  if (fromSurfaces.length) return fromSurfaces.map((e) => e.path);
  // 2. <dir>/*.receipt.json (explicit named surface receipts)
  const fromNamedDirect = listRegularReceiptFiles(dirPath, (f) => f.endsWith('.receipt.json'));
  if (fromNamedDirect.length) return fromNamedDirect.map((e) => e.path);
  // 3. <dir>/runs/<latest-run>/surfaces/*.receipt.json wins over a bare <dir>/receipt.json
  //    so a stale single-driver receipt.json cannot shadow fresh multi-surface runs.
  const runsDir = path.join(dirPath, 'runs');
  const fromRunSurfaces = findLatestRunReceiptFiles(runsDir, { surfacesOnly: true });
  if (fromRunSurfaces.length) return fromRunSurfaces;
  // 4. <dir>/receipt.json or fallback <dir>/runs/<latest-run>/*receipt*.json
  const fromBare = listRegularReceiptFiles(dirPath, (f) => f === 'receipt.json');
  if (fromBare.length) return fromBare.map((e) => e.path);
  const fromRuns = findLatestRunReceiptFiles(runsDir);
  if (fromRuns.length) return fromRuns;
  // 5. <dir>/.stackpowers (recursing with steps 1-4 if present)
  if (allowStackpowersRecurse) {
    const spDir = path.join(dirPath, '.stackpowers');
    if (isRegularNonSymlinkDir(spDir)) {
      const fromSp = discoverReceiptFilesInDir(spDir, false);
      if (fromSp.length) return fromSp;
    }
  }
  // When caller passes a runs/ directory directly (e.g. --receipts .stackpowers/runs)
  if (path.basename(dirPath) === 'runs') {
    return findLatestRunReceiptFiles(dirPath);
  }
  return [];
}

// Load a claim-indexed receipt set from a directory (recursing across surfaces/,
// direct receipts, latest runs/<run>/, or .stackpowers/) or a comma-separated
// list of receipt files. Paths are sorted so input order never changes the result.
export function loadReceiptSet(spec, cwd = process.cwd()) {
  const raw = String(spec ?? '').trim();
  if (!raw) throw new Error('--receipts requires a directory or comma-separated receipt paths');
  const first = path.resolve(cwd, raw);
  let files;
  const firstStat = fs.lstatSync(first, { throwIfNoEntry: false });
  if (!raw.includes(',') && firstStat?.isDirectory() && !firstStat.isSymbolicLink()) {
    files = discoverReceiptFilesInDir(first, true);
  } else {
    files = raw.split(',').map((p) => p.trim()).filter(Boolean).map((p) => path.resolve(cwd, p));
  }
  return [...new Set(files)].sort().map((file) => {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) throw new Error(`Receipt file not found: ${file}`);
    if (st.isSymbolicLink() || !st.isFile()) throw new Error(`Refusing non-regular or symlinked receipt path: ${file}`);
    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`Invalid JSON in receipt file: ${file}`);
    }
    return { path: file, receipt };
  });
}

// Gate a claim-indexed receipt set: every declared surface needs exactly one
// fresh, passing receipt, and all receipts must bind the same artifact and
// contract revision. Each receipt is still judged by evaluateGate on its own.
export function evaluateGateReceipts({ contract, receipts = [], baseDir = null, ...options } = {}) {
  const contractViolations = validateContractForGate(contract);
  if (contractViolations.length > 0) {
    return { verdict: 'FAIL', exitCode: 1, action_required: null, violations: contractViolations };
  }
  const { surfaces, errors } = declaredSurfaces(contract);
  if (!surfaces.length || errors.length) {
    return {
      verdict: 'FAIL',
      exitCode: 1,
      action_required: 'declare-verification-surfaces',
      violations: [{
        code: surfaces.length ? 'E06_INVALID_SURFACES' : 'E06_NO_SURFACES',
        message: surfaces.length ? errors.join('; ') : '--receipts requires contract.verification.surfaces[]',
      }],
    };
  }
  const declared = new Map(surfaces.map((s) => [s.id, s]));
  const groups = new Map();
  const violations = [];
  for (const entry of receipts) {
    const id = entry?.receipt?.surface_id;
    if (!declared.has(id)) {
      violations.push({ code: 'E06_UNDECLARED_SURFACE', surface_id: id ?? null, receipt: entry?.path ?? null,
        message: `Receipt ${entry?.path ?? ''} does not name a declared surface` });
      continue;
    }
    groups.set(id, [...(groups.get(id) || []), entry]);
  }
  const bound = receipts.filter((e) => declared.has(e?.receipt?.surface_id));
  for (const [field, code, read] of [
    ['artifact.identity', 'E07_MIXED_ARTIFACT', (r) => r?.artifact?.identity],
    ['contract_revision', 'E07_MIXED_REVISION', (r) => r?.contract_revision],
  ]) {
    const values = [...new Set(bound.map((e) => JSON.stringify(read(e.receipt) ?? null)))].sort();
    if (values.length > 1) {
      violations.push({ code, field, values: values.map((v) => JSON.parse(v)), message: `Surface receipts disagree on ${field}` });
    }
  }
  const results = [...declared.keys()].sort().map((id) => {
    const entries = groups.get(id) || [];
    if (!entries.length) {
      return {
        surface_id: id,
        verdict: 'UNCOVERED',
        violations: [{ code: 'E06_UNCOVERED_SURFACE', surface_id: id, message: `Declared surface "${id}" has no receipt` }],
      };
    }
    if (entries.length > 1) {
      return { surface_id: id, verdict: 'CONFLICT', receipts: entries.map((e) => e.path).sort(),
        violations: [{ code: 'E06_SURFACE_CONFLICT', message: `Surface ${id} has ${entries.length} receipts; keep one` }] };
    }
    const [entry] = entries;
    const surface = declared.get(id);
    const shown = Array.isArray(entry.receipt?.properties) ? entry.receipt.properties : [];
    const missing = surface.properties.filter((p) => !shown.includes(p));
    const res = evaluateGate({
      ...options,
      contract: surfaceContract(contract, surface),
      receipt: entry.receipt,
      baseDir: baseDir || options.repoDir || path.dirname(path.resolve(entry.path || '.')),
    });
    const extra = missing.length ? [{ code: 'E06_UNCOVERED_PROPERTY', missing, message: `Receipt does not demonstrate ${missing.join(', ')}` }] : [];
    const verdict = res.verdict === 'PASS' && missing.length ? 'UNCOVERED' : res.verdict;
    return { surface_id: id, verdict, receipt: entry.path ?? null, violations: [...res.violations, ...extra] };
  });
  const uncovered = results.filter((r) => r.verdict === 'UNCOVERED' || r.verdict === 'CONFLICT').map((r) => r.surface_id);
  const failed = results.filter((r) => !['PASS', 'UNCOVERED', 'CONFLICT'].includes(r.verdict)).map((r) => r.surface_id);
  const all = [...violations, ...results.flatMap((r) => r.violations.map((v) => ({ surface_id: r.surface_id, ...v })))];
  const softOnly = !violations.length && !uncovered.length && results.every((r) => ['PASS', 'BLOCKED', 'INCONCLUSIVE'].includes(r.verdict));
  const verdict = !all.length && !uncovered.length && !failed.length
    ? 'PASS'
    : softOnly ? (results.some((r) => r.verdict === 'BLOCKED') ? 'BLOCKED' : 'INCONCLUSIVE') : 'FAIL';
  const stale = all.some((v) => String(v.code).startsWith('E07'));
  return {
    verdict,
    exitCode: verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2,
    action_required: verdict === 'PASS' ? null
      : stale ? 'rerun-verification-on-current-head'
        : uncovered.length ? 'verify-uncovered-surfaces' : 'repair-and-reverify-failed-surfaces',
    contract_id: contract.id,
    contract_revision: contract.revision,
    ...(verdict === 'PASS' ? { artifact_identity: bound[0]?.receipt?.artifact?.identity ?? null } : {}),
    uncovered_surfaces: uncovered,
    failed_surfaces: failed,
    surfaces: results,
    violations: all,
  };
}
