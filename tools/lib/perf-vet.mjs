import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeExecutionWitness, verifyExecutionWitness } from './witness.mjs';

function canonicalizeJsonValue(val) {
  if (Array.isArray(val)) return val.map(canonicalizeJsonValue);
  if (val && typeof val === 'object') {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) out[k] = canonicalizeJsonValue(val[k]);
    }
    return out;
  }
  return val;
}

export function computePerfReportDigest(report) {
  const payload = {};
  if (report && typeof report === 'object' && !Array.isArray(report)) {
    for (const [k, v] of Object.entries(report)) {
      if (k === 'execution_witness' || k === 'receipt') continue;
      if (v !== undefined) payload[k] = v;
    }
  }
  const canonical = JSON.stringify(canonicalizeJsonValue(payload));
  return `sha256:${crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

function buildPerfWitnessTuple(report, measurementSha256) {
  const contractId =
    typeof report?.contract_id === 'string' && report.contract_id.trim()
      ? report.contract_id.trim()
      : 'perf-vet';
  const contractRevision =
    Number.isInteger(report?.contract_revision) && report.contract_revision >= 1
      ? report.contract_revision
      : 1;
  const artifactIdentity =
    (typeof report?.artifact?.identity === 'string' && report.artifact.identity.trim()) ||
    (typeof report?.artifact_identity === 'string' && report.artifact_identity.trim()) ||
    'working-tree';
  const command =
    typeof report?.command === 'string' && report.command.trim()
      ? report.command.trim()
      : 'perf vet';
  return {
    contract_id: contractId,
    contract_revision: contractRevision,
    artifact: { identity: artifactIdentity },
    command,
    exit_status: 0,
    blob_sha256: measurementSha256,
  };
}

export function computePerfReportWitness(report, witnessOptions = {}) {
  const measurementSha256 = computePerfReportDigest(report);
  return computeExecutionWitness(buildPerfWitnessTuple(report, measurementSha256), witnessOptions);
}

function median(nums) {
  if (!Array.isArray(nums) || nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function iqrOrHalfRange(nums) {
  if (!Array.isArray(nums) || nums.length < 2) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  if (sorted.length >= 4) {
    const q1 = sorted[Math.floor(sorted.length * 0.25)];
    const q3 = sorted[Math.floor(sorted.length * 0.75)];
    const iqr = q3 - q1;
    if (iqr > 0) return iqr;
  }
  return (sorted[sorted.length - 1] - sorted[0]) / 2;
}

function parseInterleavedRounds(report) {
  if (Array.isArray(report.samples) && report.samples.length > 0) {
    const seq = report.samples;
    let alternating = seq.length >= 10;
    const aVals = [];
    const bVals = [];
    for (let i = 0; i < seq.length; i++) {
      const s = seq[i];
      const arm = String(s?.arm || s?.variant || '').toUpperCase();
      const val = Number(s?.value ?? s?.ms ?? s?.latency_ms ?? s?.ops);
      if ((arm !== 'A' && arm !== 'B') || !Number.isFinite(val) || val <= 0) {
        return { valid: false, interleaved: false, pairs: 0, aVals: [], bVals: [], reason: 'Invalid sample arm or non-positive value' };
      }
      if (i > 0) {
        const prevArm = String(seq[i - 1]?.arm || seq[i - 1]?.variant || '').toUpperCase();
        if (i >= 2) {
          const prev2Arm = String(seq[i - 2]?.arm || seq[i - 2]?.variant || '').toUpperCase();
          if (arm === prevArm && prevArm === prev2Arm) alternating = false;
        }
      }
      if (arm === 'A') aVals.push(val);
      else bVals.push(val);
    }
    const pairs = Math.min(aVals.length, bVals.length);
    if (aVals.length !== bVals.length) alternating = false;
    let strictlyPaired = seq.length >= 2 && seq.length % 2 === 0 && aVals.length === bVals.length;
    if (strictlyPaired) {
      for (let i = 0; i < seq.length; i += 2) {
        const arm1 = String(seq[i]?.arm || seq[i]?.variant || '').toUpperCase();
        const arm2 = String(seq[i + 1]?.arm || seq[i + 1]?.variant || '').toUpperCase();
        if (arm1 === arm2) {
          strictlyPaired = false;
          break;
        }
      }
    }
    return { valid: true, interleaved: alternating, paired: strictlyPaired, pairs, aVals, bVals };
  }

  if (Array.isArray(report.rounds) && report.rounds.length > 0) {
    if (report.interleaved === false) {
      return {
        valid: true,
        interleaved: false,
        paired: false,
        pairs: report.rounds.length,
        aVals: report.rounds.map((r) => Number(r?.a)).filter((n) => Number.isFinite(n) && n > 0),
        bVals: report.rounds.map((r) => Number(r?.b)).filter((n) => Number.isFinite(n) && n > 0),
        reason: 'report.interleaved explicitly marked false (non-interleaved AAAA/BBBB batching)',
      };
    }
    const aVals = [];
    const bVals = [];
    for (const r of report.rounds) {
      const a = Number(r?.a ?? r?.baseline);
      const b = Number(r?.b ?? r?.candidate);
      if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(b) || b <= 0) {
        return { valid: false, interleaved: false, paired: false, pairs: 0, aVals: [], bVals: [], reason: 'Paired rounds require finite positive numeric a and b values' };
      }
      aVals.push(a);
      bVals.push(b);
    }
    return {
      valid: true,
      interleaved: report.interleaved !== false,
      paired: true,
      pairs: aVals.length,
      aVals,
      bVals,
    };
  }

  return { valid: false, interleaved: false, paired: false, pairs: 0, aVals: [], bVals: [], reason: 'Missing samples[] or rounds[] benchmark measurements' };
}

export function vetPerfBenchmark({
  report = null,
  reportPath = null,
  paired = null,
  receipt = null,
  witnessOptions = undefined,
  requireWitness = false,
} = {}) {
  let data = report;
  if (!data && reportPath) {
    const abs = path.resolve(reportPath);
    if (!fs.existsSync(abs)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        advisory_only: true,
        witness_bound: false,
        evidence_trust: 'advisory_unwitnessed',
        error: `Performance report file not found: ${reportPath}`,
      };
    }
    try {
      data = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (err) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
        advisory_only: true,
        witness_bound: false,
        evidence_trust: 'advisory_unwitnessed',
        error: `Invalid JSON in performance report: ${err.message}`,
      };
    }
  }

  if (!data || typeof data !== 'object') {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      advisory_only: true,
      witness_bound: false,
      evidence_trust: 'advisory_unwitnessed',
      error: 'perf vet requires a valid benchmark report object (--report <path>)',
    };
  }

  const measurementSha256 = computePerfReportDigest(data);
  const gates = [];
  const violations = [];
  const recordGate = (id, passed, detail, code = 'E18_PERF_GATE_FAILED') => {
    gates.push({ id, passed, detail });
    if (!passed) violations.push({ gate: id, code, message: detail });
  };

  let witnessBound = false;
  let advisoryOnly = true;
  let evidenceTrust = 'advisory_unwitnessed';
  let verifiedWitness = null;
  let witnessReason = 'Self-reported JSON benchmark report has no verified execution_witness; treat as advisory_only, not witnessed gate evidence.';

  const boundReceipt =
    receipt && typeof receipt === 'object'
      ? receipt
      : data.receipt && typeof data.receipt === 'object'
        ? data.receipt
        : null;
  const rawReportWitness =
    typeof data.execution_witness === 'string' && data.execution_witness.trim()
      ? data.execution_witness.trim()
      : null;

  if (boundReceipt) {
    const check = verifyExecutionWitness(boundReceipt, witnessOptions);
    const digestMatches =
      boundReceipt.blob_sha256 === measurementSha256 ||
      boundReceipt.perf_report_sha256 === measurementSha256;
    const witnessMatchesReport = !rawReportWitness || rawReportWitness === check.actual;
    if (check.valid && boundReceipt.verdict === 'PASS' && digestMatches && witnessMatchesReport) {
      witnessBound = true;
      advisoryOnly = false;
      evidenceTrust = 'witness_verified';
      verifiedWitness = check.actual;
      witnessReason = null;
      recordGate('0_execution_witness', true, `Receipt execution_witness verified and bound to report digest (${measurementSha256})`);
    } else {
      evidenceTrust = 'witness_invalid';
      witnessReason = !check.valid
        ? check.error || 'Attached receipt execution_witness failed verification'
        : boundReceipt.verdict !== 'PASS'
          ? `Attached receipt verdict is "${boundReceipt.verdict}", expected PASS`
          : !digestMatches
            ? `Attached receipt digest does not match perf report measurement digest (${measurementSha256})`
            : 'Report execution_witness does not match attached receipt execution_witness';
      recordGate('0_execution_witness', false, witnessReason, 'E31_EXECUTION_WITNESS_MISMATCH');
    }
  } else if (rawReportWitness) {
    const check = verifyExecutionWitness(
      { ...buildPerfWitnessTuple(data, measurementSha256), execution_witness: rawReportWitness },
      witnessOptions,
    );
    if (check.valid) {
      witnessBound = true;
      advisoryOnly = false;
      evidenceTrust = 'witness_verified';
      verifiedWitness = check.actual;
      witnessReason = null;
      recordGate('0_execution_witness', true, `Report execution_witness verified against canonical measurements (${measurementSha256})`);
    } else {
      evidenceTrust = 'witness_invalid';
      witnessReason = check.error || `Report execution_witness mismatch for canonical measurement digest (${measurementSha256})`;
      recordGate('0_execution_witness', false, witnessReason, 'E31_EXECUTION_WITNESS_MISMATCH');
    }
  } else if (requireWitness) {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      code: 'E31_EXECUTION_WITNESS_MISSING',
      advisory_only: true,
      witness_bound: false,
      evidence_trust: 'advisory_unwitnessed',
      measurement_sha256: measurementSha256,
      witness: {
        bound: false,
        verified: false,
        mode: 'none',
        measurement_sha256: measurementSha256,
        reason: witnessReason,
      },
      error: 'E31_EXECUTION_WITNESS_MISSING: perf vet requires a verified execution_witness when requireWitness is enabled.',
    };
  }

  const witnessEnvelope = {
    advisory_only: advisoryOnly,
    witness_bound: witnessBound,
    evidence_trust: evidenceTrust,
    measurement_sha256: measurementSha256,
    ...(verifiedWitness ? { execution_witness: verifiedWitness } : {}),
    witness: {
      bound: witnessBound,
      verified: witnessBound,
      mode: verifiedWitness ? (verifiedWitness.startsWith('hmac-sha256:') ? 'hmac-sha256' : 'sha256') : 'none',
      measurement_sha256: measurementSha256,
      ...(verifiedWitness ? { execution_witness: verifiedWitness } : {}),
      ...(witnessReason ? { reason: witnessReason } : {}),
    },
  };

  // Gate 1: Named physical limiter
  const limiter = typeof data.limiter === 'string' ? data.limiter.trim() : '';
  const validLimiter = limiter.length > 0 && !/^(unknown|unavailable|none|tbd|todo)$/i.test(limiter);
  recordGate(
    '1_physical_limiter',
    validLimiter,
    validLimiter ? `Named limiter: ${limiter}` : 'Missing or unknown physical limiter (must name CPU, memory, I/O, lock, network, or syscall bottleneck)',
  );

  const prodParity = data.prod_config_parity === true;
  recordGate(
    '2_prod_config_parity',
    prodParity,
    prodParity ? 'Production configuration parity confirmed' : 'prod_config_parity must be true (debug builds, cold JIT without warmup disclosure, or toy flags invalidate benchmark)',
  );

  const share = Number(data.component_share ?? data.amdahl_share ?? data.amdahl_ceiling);
  const shareValid = Number.isFinite(share) && share > 0 && share <= 1;
  recordGate(
    '3_amdahl_ceiling',
    shareValid,
    shareValid ? `Component share / Amdahl ceiling recorded (${share})` : 'component_share / amdahl_ceiling must be a number in (0, 1]',
  );

  const errorCount = data.error_count;
  const zeroErrors = typeof errorCount === 'number' && Number.isInteger(errorCount) && errorCount === 0;
  recordGate(
    '4_zero_error_count',
    zeroErrors,
    zeroErrors ? 'error_count === 0 verified' : `error_count must be integer 0 (got ${JSON.stringify(errorCount)}); fast failures corrupt latency/throughput`,
  );

  const parsedRounds = parseInterleavedRounds(data);
  const roundsOk = parsedRounds.valid && parsedRounds.interleaved && parsedRounds.pairs >= 5;
  recordGate(
    '5_interleaved_ab_rounds',
    roundsOk,
    roundsOk
      ? `Interleaved A/B rounds verified (${parsedRounds.pairs} paired rounds)`
      : parsedRounds.reason || `Requires interleaved A-B-A-B execution with >= 5 paired rounds (got interleaved=${parsedRounds.interleaved}, pairs=${parsedRounds.pairs})`,
  );

  const e2eWeight = Number(data.end_to_end_weight);
  const e2eValid = Number.isFinite(e2eWeight) && e2eWeight > 0 && e2eWeight <= 1;
  recordGate(
    '6_end_to_end_weight',
    e2eValid,
    e2eValid ? `end_to_end_weight recorded (${e2eWeight})` : 'end_to_end_weight must be recorded in (0, 1]',
  );

  const workA = data.work_counter_a !== undefined ? Number(data.work_counter_a) : Number(data.work_counter);
  const workB = data.work_counter_b !== undefined ? Number(data.work_counter_b) : Number(data.work_counter);
  const workOk = Number.isFinite(workA) && workA > 0 && Number.isFinite(workB) && workB > 0 && workA === workB;
  recordGate(
    '7_work_counter_positive',
    workOk,
    workOk
      ? `work_counter verified positive and equal across arms (${workA})`
      : `work_counter must be > 0 and equal across A/B arms to prove work was not dead-code-eliminated or un-awaited (got A=${workA}, B=${workB})`,
    'E05_ZERO_WORK_COUNTER',
  );

  let hillclimbSummary = null;
  if (data.hillclimb !== undefined) {
    const hc = data.hillclimb;
    const minRounds = Number.isInteger(hc?.min_rounds) && hc.min_rounds > 0 ? hc.min_rounds : 3;
    const attempts = Array.isArray(hc?.attempts) ? hc.attempts : [];
    const calibrated = hc?.sensitivity_calibrated === true;
    const keptCount = attempts.filter((a) => a?.decision === 'kept').length;
    const revertedCount = attempts.filter((a) => a?.decision === 'reverted').length;
    const enoughRounds = attempts.length >= minRounds;
    const hasRevertedWhenRequired = hc?.require_reverted === false ? true : revertedCount >= 1;
    const hasKept = keptCount >= 1;
    const hcOk = calibrated && enoughRounds && hasKept && hasRevertedWhenRequired;

    hillclimbSummary = {
      sensitivity_calibrated: calibrated,
      min_rounds: minRounds,
      attempt_count: attempts.length,
      kept_count: keptCount,
      reverted_count: revertedCount,
      valid: hcOk,
    };

    recordGate(
      '8_hillclimb_ledger',
      hcOk,
      hcOk
        ? `Hillclimb ledger valid (${attempts.length} attempts, kept=${keptCount}, reverted=${revertedCount})`
        : `Hillclimb requires sensitivity_calibrated=true, attempts >= ${minRounds} (got ${attempts.length}), and recorded kept (${keptCount}) + reverted (${revertedCount}) ledger entries`,
      'E18_HILLCLIMB_LEDGER_INVALID',
    );
  }

  let stats = null;
  let noiseOverlap = false;
  if (parsedRounds.valid && parsedRounds.pairs >= 1) {
    const higherIsBetter = data.higher_is_better === true || data.metric_direction === 'higher';
    const medA = median(parsedRounds.aVals);
    const medB = median(parsedRounds.bVals);
    const spreadA = iqrOrHalfRange(parsedRounds.aVals);
    const spreadB = iqrOrHalfRange(parsedRounds.bVals);
    const unpairedNoise = Math.max(spreadA, spreadB);
    const unpairedDelta = higherIsBetter ? medB - medA : medA - medB;
    const speedupRatio = higherIsBetter ? medB / medA : medA / medB;

    const explicitPaired =
      typeof paired === 'boolean'
        ? paired
        : typeof data.paired === 'boolean'
          ? data.paired
          : data.evaluation_mode === 'paired'
            ? true
            : data.evaluation_mode === 'unpaired'
              ? false
              : null;
    const canPair =
      parsedRounds.pairs >= 1 && parsedRounds.aVals.length === parsedRounds.bVals.length;
    const usePaired =
      canPair && (explicitPaired === true || (explicitPaired === null && parsedRounds.paired === true));

    let effectiveDelta = unpairedDelta;
    let effectiveNoise = unpairedNoise;
    let pairedStats = null;

    if (usePaired) {
      const rawPairedDeltas = [];
      const improvementDeltas = [];
      const pairedSpeedups = [];
      for (let i = 0; i < parsedRounds.pairs; i++) {
        const a = parsedRounds.aVals[i];
        const b = parsedRounds.bVals[i];
        const rawDiff = b - a;
        rawPairedDeltas.push(rawDiff);
        improvementDeltas.push(higherIsBetter ? rawDiff : -rawDiff);
        pairedSpeedups.push(higherIsBetter ? b / a : a / b);
      }

      const medRawPairedDelta = median(rawPairedDeltas);
      const medImpDelta = median(improvementDeltas);
      const pairedSpread = iqrOrHalfRange(rawPairedDeltas);
      const improvedCount = improvementDeltas.filter((d) => d > 0).length;
      const regressedCount = improvementDeltas.filter((d) => d < 0).length;
      const zeroCount = improvementDeltas.length - improvedCount - regressedCount;
      const dominantCount = medImpDelta > 0 ? improvedCount : medImpDelta < 0 ? regressedCount : 0;
      const signConsistency = improvementDeltas.length > 0 ? dominantCount / improvementDeltas.length : 0;
      const minSignConsistency = 0.8;

      effectiveDelta = medImpDelta;
      effectiveNoise = pairedSpread;

      if (Math.abs(effectiveDelta) <= effectiveNoise || signConsistency < minSignConsistency) {
        noiseOverlap = true;
      } else if (effectiveDelta < 0) {
        violations.push({
          gate: '5_interleaved_ab_rounds',
          code: 'E18_PERF_REGRESSION',
          message: `Candidate B regressed against Baseline A across paired rounds (pairedDeltaMedian=${medRawPairedDelta.toFixed(4)}, medianA=${medA}, medianB=${medB})`,
        });
      }

      pairedStats = {
        unpaired_noise_band: Number(unpairedNoise.toFixed(4)),
        paired_deltas: rawPairedDeltas.map((d) => Number(d.toFixed(4))),
        paired_delta_median: Number(medRawPairedDelta.toFixed(4)),
        paired_delta_iqr: Number(pairedSpread.toFixed(4)),
        paired_sign_consistency: Number(signConsistency.toFixed(4)),
        paired_improved_count: improvedCount,
        paired_regressed_count: regressedCount,
        paired_zero_count: zeroCount,
        paired_speedup_ratio: Number(median(pairedSpeedups).toFixed(4)),
      };
    } else {
      if (Math.abs(effectiveDelta) <= effectiveNoise) {
        noiseOverlap = true;
      } else if (effectiveDelta < 0) {
        violations.push({
          gate: '5_interleaved_ab_rounds',
          code: 'E18_PERF_REGRESSION',
          message: `Candidate B regressed against Baseline A (medianA=${medA}, medianB=${medB})`,
        });
      }
    }

    if (shareValid && share < 1 && speedupRatio > 1) {
      const maxTheoreticalSpeedup = 1 / (1 - share);
      if (speedupRatio > maxTheoreticalSpeedup * 1.05) {
        violations.push({
          gate: '3_amdahl_ceiling',
          code: 'E18_AMDAHL_IMPOSSIBLE_SPEEDUP',
          message: `Measured speedup ${speedupRatio.toFixed(2)}x exceeds Amdahl theoretical ceiling ${maxTheoreticalSpeedup.toFixed(2)}x for component_share=${share}`,
        });
      }
    }

    stats = {
      median_a: Number(medA.toFixed(4)),
      median_b: Number(medB.toFixed(4)),
      noise_band: Number(effectiveNoise.toFixed(4)),
      improvement_delta: Number(effectiveDelta.toFixed(4)),
      speedup_ratio: Number(speedupRatio.toFixed(4)),
      higher_is_better: higherIsBetter,
      within_noise: noiseOverlap,
      evaluation_mode: usePaired ? 'paired' : 'unpaired',
      ...(pairedStats || {}),
    };
  }

  if (violations.length > 0) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
      ...witnessEnvelope,
      gates,
      violations,
      stats,
      hillclimb: hillclimbSummary,
    };
  }

  if (noiseOverlap) {
    return {
      ok: false,
      verdict: 'INCONCLUSIVE',
      exitCode: 2,
      code: 'E31_WITHIN_VARIANCE',
      reason: `Measured delta (${stats.improvement_delta}) falls within benchmark variance/noise band (${stats.noise_band}); E31 forbids promoting INCONCLUSIVE to PASS`,
      ...witnessEnvelope,
      gates,
      violations: [],
      stats,
      hillclimb: hillclimbSummary,
    };
  }

  return {
    ok: true,
    verdict: 'PASS',
    exitCode: 0,
    ...witnessEnvelope,
    gates,
    violations: [],
    stats,
    hillclimb: hillclimbSummary,
  };
}
