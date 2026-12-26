import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runGardenAudit } from '../garden.mjs';
import { runVerifier } from '../verifier-runner.mjs';
import { guardCliWritePath } from '../verifier/out-path.mjs';
import {
  TEST_OR_VERIFY_RE,
  computeDownstreamBlastRadius,
  computeWorktreeDiffStats,
  detectEsmCycles,
  runInterleavedPerf,
} from './metrics.mjs';
import { resolveArenaLocation } from './prepare.mjs';

function fileSha256(absPath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function assignBlindLabels(arenaId, candidates) {
  const ordered = [...candidates].sort((a, b) => {
    const ha = crypto.createHash('sha256').update(`${arenaId}:${a}`).digest('hex');
    const hb = crypto.createHash('sha256').update(`${arenaId}:${b}`).digest('hex');
    return ha.localeCompare(hb) || a.localeCompare(b);
  });
  const revealMap = {};
  const labelByCandidate = {};
  ordered.forEach((name, idx) => {
    const label = `Candidate ${idx + 1}`;
    revealMap[label] = name;
    labelByCandidate[name] = label;
  });
  return { ordered, revealMap, labelByCandidate };
}

function comparePassingCandidates(a, b) {
  const aZeroGarden = a.garden_violations === 0 ? 0 : 1;
  const bZeroGarden = b.garden_violations === 0 ? 0 : 1;
  if (aZeroGarden !== bZeroGarden) return aZeroGarden - bZeroGarden;
  if (a.garden_violations !== b.garden_violations) return a.garden_violations - b.garden_violations;
  if (a.blast_radius !== b.blast_radius) return a.blast_radius - b.blast_radius;

  const aPerfOk = typeof a.perf.median_ms === 'number' && a.perf.error_count === 0;
  const bPerfOk = typeof b.perf.median_ms === 'number' && b.perf.error_count === 0;
  if (aPerfOk && bPerfOk && a.perf.median_ms !== b.perf.median_ms) {
    return a.perf.median_ms - b.perf.median_ms;
  }

  if (a.diff_loc !== b.diff_loc) return a.diff_loc - b.diff_loc;
  if (a.changed_files.length !== b.changed_files.length) return a.changed_files.length - b.changed_files.length;
  return a.label.localeCompare(b.label);
}

function buildGraftDeltas(baseEntry, allEntries, worktrees) {
  if (!baseEntry) return [];
  const baseFiles = new Set(baseEntry.changed_files);
  const baseWt = worktrees[baseEntry.candidate];
  const deltas = [];

  for (const entry of allEntries) {
    if (entry.candidate === baseEntry.candidate) continue;
    const candWt = worktrees[entry.candidate];
    const exclusiveFiles = entry.changed_files.filter((f) => !baseFiles.has(f));
    const differingFiles = entry.changed_files.filter((f) => {
      if (!baseFiles.has(f)) return false;
      return fileSha256(path.join(baseWt, f)) !== fileSha256(path.join(candWt, f));
    });
    const testFiles = [...new Set([...exclusiveFiles, ...differingFiles])].filter((f) => TEST_OR_VERIFY_RE.test(f));

    let perfAdvantageMs = null;
    if (
      typeof baseEntry.perf.median_ms === 'number' &&
      typeof entry.perf.median_ms === 'number' &&
      entry.perf.error_count === 0 &&
      entry.perf.median_ms < baseEntry.perf.median_ms
    ) {
      perfAdvantageMs = Number((baseEntry.perf.median_ms - entry.perf.median_ms).toFixed(3));
    }

    const suggestedGrafts = [];
    if (testFiles.length > 0) {
      suggestedGrafts.push(`Consider grafting edge-case test(s): ${testFiles.join(', ')}`);
    }
    if (perfAdvantageMs !== null && perfAdvantageMs > 0) {
      suggestedGrafts.push(`Inspect hot-path speedup (-${perfAdvantageMs} ms median) without importing extra layers`);
    }
    if (exclusiveFiles.length > 0 && testFiles.length === 0) {
      suggestedGrafts.push(`Review exclusive file(s) for isolated boundary guards: ${exclusiveFiles.join(', ')}`);
    }

    deltas.push({
      from_label: entry.label,
      from_candidate: entry.candidate,
      verification_verdict: entry.verification.verdict,
      exclusive_files: exclusiveFiles,
      differing_files: differingFiles,
      test_files: testFiles,
      perf_advantage_ms: perfAdvantageMs,
      suggested_grafts: suggestedGrafts,
    });
  }
  return deltas;
}

export function evaluateArena({
  arenaRef,
  contractPath = null,
  driver = null,
  perfCmd = null,
  trials = 3,
  repoDir = process.cwd(),
  outPath = null,
  dryRun = false,
} = {}) {
  const loc = resolveArenaLocation(arenaRef, repoDir);
  if (!loc.ok) return loc;

  const { repoRoot, arenaDir, manifest } = loc;
  const trialCount = Number(trials);
  if (!Number.isInteger(trialCount) || trialCount < 1 || trialCount > 50) {
    return { ok: false, exitCode: 2, error: `trials must be an integer between 1 and 50 (got ${trials})` };
  }

  let contract = null;
  const resolvedContractPath = contractPath
    ? path.resolve(contractPath)
    : path.join(repoRoot, '.stackpowers', 'contract.json');
  if (fs.existsSync(resolvedContractPath) && fs.statSync(resolvedContractPath).isFile()) {
    try {
      contract = JSON.parse(fs.readFileSync(resolvedContractPath, 'utf8'));
    } catch (err) {
      if (contractPath) {
        return { ok: false, exitCode: 2, error: `Invalid contract JSON at ${contractPath}: ${err.message}` };
      }
    }
  } else if (contractPath) {
    return { ok: false, exitCode: 2, error: `Contract file not found: ${contractPath}` };
  }

  const effectiveDriver = (typeof driver === 'string' && driver.trim())
    ? driver.trim()
    : (typeof contract?.verification?.driver === 'string' && contract.verification.driver.trim()
      ? contract.verification.driver.trim()
      : null);
  if (!effectiveDriver) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'sp arena evaluate requires --driver <path|cmd> or contract.verification.driver',
    };
  }

  const targetOut = outPath ? path.resolve(outPath) : path.join(arenaDir, 'evaluation.json');
  const outGuard = guardCliWritePath(targetOut, {
    repoDir: repoRoot,
    contractPath: contract ? resolvedContractPath : null,
    toolName: 'sp arena evaluate',
  });
  if (!outGuard.ok) return outGuard;

  for (const name of manifest.candidates) {
    const wtPath = manifest.worktrees?.[name];
    if (!wtPath || !fs.existsSync(wtPath)) {
      return { ok: false, exitCode: 2, error: `Missing candidate worktree for "${name}": ${wtPath}` };
    }
  }

  let perfByCandidate = Object.fromEntries(
    manifest.candidates.map((c) => [
      c,
      { status: 'unavailable', interleaved: false, trials: 0, samples_ms: [], median_ms: 'unavailable', p95_ms: 'unavailable', error_count: 0 },
    ]),
  );
  if (perfCmd && !dryRun) {
    const perfRes = runInterleavedPerf({
      candidates: manifest.candidates,
      worktrees: manifest.worktrees,
      perfCmd,
      trials: trialCount,
    });
    if (!perfRes.ok) return { ok: false, exitCode: 2, error: perfRes.error };
    perfByCandidate = perfRes.byCandidate;
  }

  const { ordered, revealMap, labelByCandidate } = assignBlindLabels(manifest.arena_id, manifest.candidates);
  const receiptsDir = path.join(arenaDir, 'receipts');
  if (!dryRun) fs.mkdirSync(receiptsDir, { recursive: true });

  const detailed = {};
  const entries = [];

  for (const name of ordered) {
    const wtPath = manifest.worktrees[name];
    const receiptPath = path.join(receiptsDir, `${name}.receipt.json`);
    const verifyRes = runVerifier({
      driverPath: effectiveDriver,
      contract,
      contractPath: contract ? resolvedContractPath : null,
      repoDir: wtPath,
      outPath: dryRun ? null : receiptPath,
      actor: 'sp-arena',
      scenario: `arena-${manifest.arena_id}-${name}`,
      dryRun,
    });
    const diffStats = computeWorktreeDiffStats(wtPath, manifest.base_sha);
    const blast = computeDownstreamBlastRadius(wtPath, manifest.base_sha, diffStats.changed_files, contract);
    const gardenRes = runGardenAudit({ repoDir: wtPath, diffOnly: true, sinceRef: manifest.base_sha });
    const esmCycles = detectEsmCycles(wtPath);
    const gardenViolations = (gardenRes.summary?.contagion_total ?? 0) + esmCycles;

    const entry = {
      label: labelByCandidate[name],
      candidate: name,
      worktree: wtPath,
      receipt_path: dryRun ? null : (verifyRes.receipt_path || receiptPath),
      verification: {
        ok: Boolean(verifyRes.ok && verifyRes.verdict === 'PASS'),
        verdict: verifyRes.verdict || (verifyRes.ok ? 'PASS' : 'FAIL'),
        exit_status: verifyRes.exit_status ?? verifyRes.exitCode ?? null,
        ...(verifyRes.error ? { error: verifyRes.error } : {}),
      },
      added_loc: diffStats.added_loc,
      removed_loc: diffStats.removed_loc,
      diff_loc: diffStats.diff_loc,
      changed_files: diffStats.changed_files,
      blast_radius: blast.blast_radius,
      blast_radius_consumers: blast.consumers,
      scope_blast_radius: blast.scope_blast_radius,
      garden_violations: gardenViolations,
      garden_esm_cycles: esmCycles,
      perf: perfByCandidate[name],
    };
    detailed[name] = entry;
    entries.push(entry);
  }

  const blindMatrix = entries.map((e) => ({
    label: e.label,
    verification_verdict: e.verification.verdict,
    verification_ok: e.verification.ok,
    garden_violations: e.garden_violations,
    blast_radius: e.blast_radius,
    diff_loc: e.diff_loc,
    changed_files_count: e.changed_files.length,
    perf_median_ms: e.perf.median_ms,
    perf_p95_ms: e.perf.p95_ms,
  }));

  const passing = entries.filter((e) => e.verification.ok).sort(comparePassingCandidates);
  const winner = passing[0] || null;
  const base = winner
    ? {
        label: winner.label,
        candidate: winner.candidate,
        reason: 'Highest-ranked passing candidate (PASS > 0 garden violations > smallest blast_radius > fastest perf > smallest diff_loc)',
        metrics: {
          garden_violations: winner.garden_violations,
          blast_radius: winner.blast_radius,
          diff_loc: winner.diff_loc,
          perf_median_ms: winner.perf.median_ms,
        },
      }
    : null;

  const graftDeltas = buildGraftDeltas(winner, entries, manifest.worktrees);
  const report = {
    ok: Boolean(base),
    verdict: base ? 'PASS' : 'FAIL',
    exitCode: base ? 0 : 1,
    dry_run: Boolean(dryRun),
    arena_id: manifest.arena_id,
    base_sha: manifest.base_sha,
    driver: effectiveDriver,
    blind_matrix: blindMatrix,
    reveal_map: revealMap,
    base,
    graft_deltas: graftDeltas,
    candidates: detailed,
    report_path: dryRun ? null : targetOut,
    ...(dryRun ? { would_write: targetOut } : {}),
  };

  if (!dryRun) {
    fs.mkdirSync(path.dirname(targetOut), { recursive: true });
    fs.writeFileSync(targetOut, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  return report;
}
