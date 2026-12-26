import fs from 'node:fs';
import path from 'node:path';
import { resolveGitHead } from '../evidence.mjs';
import { resolveContractDriverOptions } from './command-form.mjs';
import { runVerifier } from './execution.mjs';

const SURFACE_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;

// Read contract.verification.surfaces[] and report malformed or duplicate entries.
export function declaredSurfaces(contract) {
  const list = contract?.verification?.surfaces;
  const surfaces = Array.isArray(list) ? list : [];
  const errors = [];
  const seen = new Set();
  for (const [index, s] of surfaces.entries()) {
    const props = s?.properties;
    if (typeof s?.id !== 'string' || !SURFACE_ID_RE.test(s.id) || typeof s.driver !== 'string' || !s.driver.trim() ||
        !Array.isArray(props) || !props.length || !props.every((p) => typeof p === 'string' && p.trim())) {
      errors.push(`verification.surfaces[${index}] requires id, driver and non-empty properties[]`);
    } else if (seen.has(s.id)) {
      errors.push(`verification.surfaces[${index}] repeats id "${s.id}"`);
    }
    seen.add(s?.id);
  }
  return { surfaces, errors };
}

// Bind one surface's receipt to that surface's driver, not the contract-wide one.
export function surfaceContract(contract, surface) {
  const verification = contract?.verification && typeof contract.verification === 'object'
    ? contract.verification
    : { strategy: String(contract?.verification || 'surface') };
  return { ...contract, verification: { ...verification, driver: surface.driver } };
}

function blockedSurfaces(code, error, extra = {}) {
  return { ok: false, verdict: 'BLOCKED', exitCode: 2, code, error, ...extra };
}

// Run one declared surface (or all) and write one standard receipt per surface at
// <repo>/.stackpowers/runs/<run>/surfaces/<id>.receipt.json. The default run ID
// is keyed by HEAD and contract revision so a rerun on the same commit replaces
// only the surfaces it re-verifies.
export function runSurfaces({ contract, surface = 'all', repoDir = null, runId = null, ...options } = {}) {
  const { surfaces, errors } = declaredSurfaces(contract);
  if (!surfaces.length) return blockedSurfaces('E06_NO_SURFACES', 'Contract declares no verification.surfaces[]');
  if (errors.length) return blockedSurfaces('E06_INVALID_SURFACES', errors.join('; '));
  const selected = surface === 'all' ? surfaces : surfaces.filter((s) => s.id === surface);
  if (!selected.length) {
    return blockedSurfaces('E06_UNKNOWN_SURFACE', `Unknown surface "${surface}"`, { declared_surfaces: surfaces.map((s) => s.id) });
  }
  const repo = path.resolve(repoDir || process.cwd());
  const head = resolveGitHead(repo);
  const run = runId || (head ? `surfaces-${head.slice(0, 12)}-r${contract.revision || 1}` : `surfaces-${Date.now()}-${process.pid}`);
  if (!SURFACE_ID_RE.test(run)) return blockedSurfaces('E06_INVALID_RUN_ID', `Invalid run id "${run}"`);
  const dir = path.join(repo, '.stackpowers', 'runs', run, 'surfaces');
  const results = selected.map((s) => {
    const rawDriver = s.driver.trim();
    const candidate = path.resolve(repo, rawDriver);
    const isExistingFile = fs.existsSync(candidate) && fs.statSync(candidate).isFile();
    const driverOpts = isExistingFile ? { driverPath: rawDriver } : resolveContractDriverOptions(rawDriver);
    if (driverOpts.error) {
      return {
        surface_id: s.id,
        verdict: 'BLOCKED',
        exitCode: 2,
        receipt_path: null,
        code: 'E06_UNRESOLVED_DRIVER',
        error: driverOpts.error,
      };
    }
    const res = runVerifier({
      ...options,
      ...driverOpts,
      runtime: s.runtime || options.runtime || driverOpts.runtime || null,
      contract: surfaceContract(contract, s),
      repoDir: repo,
      outPath: path.join(dir, `${s.id}.receipt.json`),
      surface: s,
    });
    return {
      surface_id: s.id,
      verdict: res.verdict,
      exitCode: res.exitCode,
      receipt_path: res.receipt_path || null,
      ...(res.uncovered_features ? { uncovered_properties: res.uncovered_features } : {}),
      ...(res.code ? { code: res.code } : {}),
      ...(res.error ? { error: res.error } : {}),
    };
  });
  const has = (v) => results.some((r) => r.verdict === v);
  const verdict = has('FAIL') ? 'FAIL' : has('BLOCKED') ? 'BLOCKED' : has('INCONCLUSIVE') ? 'INCONCLUSIVE' : 'PASS';
  return {
    ok: verdict === 'PASS',
    verdict,
    exitCode: verdict === 'PASS' ? 0 : verdict === 'FAIL' ? 1 : 2,
    run_id: run,
    receipts_dir: dir,
    surfaces: results,
    failed_surfaces: results.filter((r) => r.verdict !== 'PASS').map((r) => r.surface_id),
  };
}
