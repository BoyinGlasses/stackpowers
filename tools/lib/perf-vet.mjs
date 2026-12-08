import fs from 'node:fs';
import path from 'node:path';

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
  // Form 1: flat alternating sequence [{ arm: 'A'|'B', value: number }, ...]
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
        // Allow A-B-A-B or A-B-B-A (ABBA) paired blocks, but reject batched AAAAA...BBBBB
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
    return { valid: true, interleaved: alternating, pairs, aVals, bVals };
  }

  // Form 2: paired rounds [{ a: number, b: number, order?: 'A-B'|'B-A' }, ...]
  if (Array.isArray(report.rounds) && report.rounds.length > 0) {
    if (report.interleaved === false) {
      return {
        valid: true,
        interleaved: false,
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
        return { valid: false, interleaved: false, pairs: 0, aVals: [], bVals: [], reason: 'Paired rounds require finite positive numeric a and b values' };
      }
      aVals.push(a);
      bVals.push(b);
    }
    return {
      valid: true,
      interleaved: report.interleaved !== false,
      pairs: aVals.length,
      aVals,
      bVals,
    };
  }

  return { valid: false, interleaved: false, pairs: 0, aVals: [], bVals: [], reason: 'Missing samples[] or rounds[] benchmark measurements' };
}

export function vetPerfBenchmark({ report = null, reportPath = null } = {}) {
  let data = report;
  if (!data && reportPath) {
    const abs = path.resolve(reportPath);
    if (!fs.existsSync(abs)) {
      return {
        ok: false,
        verdict: 'BLOCKED',
        exitCode: 2,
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
        error: `Invalid JSON in performance report: ${err.message}`,
      };
    }
  }

  if (!data || typeof data !== 'object') {
    return {
      ok: false,
      verdict: 'BLOCKED',
      exitCode: 2,
      error: 'perf vet requires a valid benchmark report object (--report <path>)',
    };
  }

  const gates = [];
  const violations = [];
  const recordGate = (id, passed, detail, code = 'E18_PERF_GATE_FAILED') => {
    gates.push({ id, passed, detail });
    if (!passed) violations.push({ gate: id, code, message: detail });
  };

  // Gate 1: Named physical limiter
  const limiter = typeof data.limiter === 'string' ? data.limiter.trim() : '';
  const validLimiter = limiter.length > 0 && !/^(unknown|unavailable|none|tbd|todo)$/i.test(limiter);
  recordGate(
    '1_physical_limiter',
    validLimiter,
    validLimiter ? `Named limiter: ${limiter}` : 'Missing or unknown physical limiter (must name CPU, memory, I/O, lock, network, or syscall bottleneck)',
  );

  // Gate 2: Production config parity
  const prodParity = data.prod_config_parity === true;
  recordGate(
    '2_prod_config_parity',
    prodParity,
    prodParity ? 'Production configuration parity confirmed' : 'prod_config_parity must be true (debug builds, cold JIT without warmup disclosure, or toy flags invalidate benchmark)',
  );

  // Gate 3: Amdahl ceiling plausibility
  const share = Number(data.component_share ?? data.amdahl_share ?? data.amdahl_ceiling);
  const shareValid = Number.isFinite(share) && share > 0 && share <= 1;
  recordGate(
    '3_amdahl_ceiling',
    shareValid,
    shareValid ? `Component share / Amdahl ceiling recorded (${share})` : 'component_share / amdahl_ceiling must be a number in (0, 1]',
  );

  // Gate 4: Zero error count
  const errorCount = data.error_count;
  const zeroErrors = typeof errorCount === 'number' && Number.isInteger(errorCount) && errorCount === 0;
  recordGate(
    '4_zero_error_count',
    zeroErrors,
    zeroErrors ? 'error_count === 0 verified' : `error_count must be integer 0 (got ${JSON.stringify(errorCount)}); fast failures corrupt latency/throughput`,
  );

  // Gate 5: Interleaved A-B-A-B >= 5 paired rounds
  const parsedRounds = parseInterleavedRounds(data);
  const roundsOk = parsedRounds.valid && parsedRounds.interleaved && parsedRounds.pairs >= 5;
  recordGate(
    '5_interleaved_ab_rounds',
    roundsOk,
    roundsOk
      ? `Interleaved A/B rounds verified (${parsedRounds.pairs} paired rounds)`
      : parsedRounds.reason || `Requires interleaved A-B-A-B execution with >= 5 paired rounds (got interleaved=${parsedRounds.interleaved}, pairs=${parsedRounds.pairs})`,
  );

  // Gate 6: End-to-end weight recorded
  const e2eWeight = Number(data.end_to_end_weight);
  const e2eValid = Number.isFinite(e2eWeight) && e2eWeight > 0 && e2eWeight <= 1;
  recordGate(
    '6_end_to_end_weight',
    e2eValid,
    e2eValid ? `end_to_end_weight recorded (${e2eWeight})` : 'end_to_end_weight must be recorded in (0, 1]',
  );

  // Gate 7: Work counter > 0 (anti-DCE / missing-await proof)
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

  // Optional Hillclimb ledger validation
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

  // Compute statistics & Amdahl / Noise overlap check when rounds are valid
  let stats = null;
  let noiseOverlap = false;
  if (parsedRounds.valid && parsedRounds.pairs >= 1) {
    const higherIsBetter = data.higher_is_better === true || data.metric_direction === 'higher';
    const medA = median(parsedRounds.aVals);
    const medB = median(parsedRounds.bVals);
    const spreadA = iqrOrHalfRange(parsedRounds.aVals);
    const spreadB = iqrOrHalfRange(parsedRounds.bVals);
    const combinedNoise = Math.max(spreadA, spreadB);
    const rawDelta = higherIsBetter ? medB - medA : medA - medB;
    const speedupRatio = higherIsBetter ? medB / medA : medA / medB;

    // Check Amdahl ceiling violation if share < 1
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

    // Improvement must be positive and exceed combined noise floor
    if (Math.abs(rawDelta) <= combinedNoise) {
      noiseOverlap = true;
    } else if (rawDelta < 0) {
      violations.push({
        gate: '5_interleaved_ab_rounds',
        code: 'E18_PERF_REGRESSION',
        message: `Candidate B regressed against Baseline A (medianA=${medA}, medianB=${medB})`,
      });
    }

    stats = {
      median_a: Number(medA.toFixed(4)),
      median_b: Number(medB.toFixed(4)),
      noise_band: Number(combinedNoise.toFixed(4)),
      improvement_delta: Number(rawDelta.toFixed(4)),
      speedup_ratio: Number(speedupRatio.toFixed(4)),
      higher_is_better: higherIsBetter,
      within_noise: noiseOverlap,
    };
  }

  if (violations.length > 0) {
    return {
      ok: false,
      verdict: 'FAIL',
      exitCode: 1,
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
    gates,
    violations: [],
    stats,
    hillclimb: hillclimbSummary,
  };
}
