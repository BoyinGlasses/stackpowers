import { checkFreshness, resolveContractOwners, validateReceipt } from './evidence.mjs';
import { detectHostCapabilities } from './trigger-lint.mjs';
import { readNdjsonSafe } from './store-lock.mjs';

export const TELEMETRY_UNAVAILABLE = 'unavailable';

export const SUPPORTED_HOSTS = new Set(['claude', 'agy', 'codex', 'opencode', 'node']);

export const VALID_STEP_TYPES = new Set(['tool', 'semantic']);
export const VALID_RISK_LEVELS = new Set(['low', 'med', 'high']);

function isFiniteNonNeg(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function mapToPlainObject(map) {
  const out = {};
  for (const [key, value] of map.entries()) {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function pickFinite(obj, keys) {
  if (!isPlainObject(obj)) return null;
  for (const k of keys) {
    if (isFiniteNonNeg(obj[k])) return obj[k];
  }
  return null;
}

export function normalizeTelemetry(raw = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const m = isPlainObject(src.metrics) ? src.metrics : {};
  const pick = (key) => {
    if (isFiniteNonNeg(m[key])) return m[key];
    if (isFiniteNonNeg(src[key])) return src[key];
    return TELEMETRY_UNAVAILABLE;
  };
  return {
    tokens_in: pick('tokens_in'),
    tokens_out: pick('tokens_out'),
    cost_usd: pick('cost_usd'),
    duration_ms: pick('duration_ms'),
    retries: pick('retries'),
  };
}

function extractStageCosts(obj) {
  if (!isPlainObject(obj)) return null;
  const coord = pickFinite(obj, ['coord', 'coordination', 'coord_cost']);
  const impl = pickFinite(obj, ['impl', 'implementation', 'impl_cost']);
  const verify = pickFinite(obj, ['verify', 'verification', 'verify_cost']);
  const review = pickFinite(obj, ['review', 'review_cost']);
  const repair = pickFinite(obj, ['repair', 'repair_cost']);
  const hasAnyStageKey = ['coord', 'coordination', 'coord_cost', 'impl', 'implementation', 'impl_cost', 'verify', 'verification', 'verify_cost', 'review', 'review_cost', 'repair', 'repair_cost'].some(
    (k) => Object.prototype.hasOwnProperty.call(obj, k),
  );
  if (!hasAnyStageKey) return null;
  const allPresent = [coord, impl, verify, review, repair].every((v) => v !== null);
  return {
    allPresent,
    coord: coord ?? TELEMETRY_UNAVAILABLE,
    impl: impl ?? TELEMETRY_UNAVAILABLE,
    verify: verify ?? TELEMETRY_UNAVAILABLE,
    review: review ?? TELEMETRY_UNAVAILABLE,
    repair: repair ?? TELEMETRY_UNAVAILABLE,
    total: allPresent ? Number((coord + impl + verify + review + repair).toFixed(6)) : TELEMETRY_UNAVAILABLE,
  };
}

function extractHumanEffort(obj) {
  if (!isPlainObject(obj)) return null;
  const mins = pickFinite(obj, ['human_minutes', 'human_repair_minutes']);
  const hours = pickFinite(obj, ['human_hours']);
  if (mins === null && hours === null) return null;
  return {
    ...(mins !== null ? { human_minutes: mins } : {}),
    ...(hours !== null ? { human_hours: hours } : {}),
    note: 'Tracked separately from USD runtime cost (no unit mixing).',
  };
}

function computePoolTelemetry(items, baseMetrics) {
  if (!Array.isArray(items) || items.length === 0) return baseMetrics;
  const result = { ...baseMetrics };
  for (const field of ['tokens_in', 'tokens_out', 'cost_usd', 'duration_ms', 'retries']) {
    if (result[field] !== TELEMETRY_UNAVAILABLE) continue;
    if (items.every((it) => isPlainObject(it) && isFiniteNonNeg(it[field]))) {
      const sum = items.reduce((acc, it) => acc + it[field], 0);
      result[field] = field === 'cost_usd' ? Number(sum.toFixed(6)) : sum;
    }
  }
  return result;
}

export function computeCostMetrics(metricsInput = null) {
  if (!isPlainObject(metricsInput)) {
    return {
      cost_per_accepted_pr: TELEMETRY_UNAVAILABLE,
      metrics: normalizeTelemetry(),
      comparison: null,
      stage_breakdown: null,
      human_effort: null,
    };
  }

  let metrics = normalizeTelemetry(metricsInput);
  const humanEffort = extractHumanEffort(metricsInput);
  const stageBreakdown = extractStageCosts(metricsInput);

  let costPerAcceptedPr = TELEMETRY_UNAVAILABLE;
  let comparison = null;

  // 1. Direct stage breakdown path
  if (stageBreakdown) {
    const accepted = pickFinite(metricsInput, ['accepted', 'accepted_prs']);
    if (stageBreakdown.allPresent && accepted !== null && accepted > 0) {
      costPerAcceptedPr = Number((stageBreakdown.total / accepted).toFixed(6));
    }
  }

  // 2. Named comparisons map path (E11: e.g. cheap vs strong)
  if (isPlainObject(metricsInput.comparisons)) {
    const entriesMap = new Map();
    let sumCost = 0;
    let sumAccepted = 0;
    let allValidForAggregate = true;

    for (const [name, entry] of Object.entries(metricsInput.comparisons)) {
      if (!isPlainObject(entry)) {
        allValidForAggregate = false;
        continue;
      }
      const unitCost = pickFinite(entry, ['unit_cost']);
      const calls = pickFinite(entry, ['calls']);
      const explicitTotal = pickFinite(entry, ['total_cost', 'total_cost_usd']);
      const stageEntry = extractStageCosts(entry);
      let totalCost = TELEMETRY_UNAVAILABLE;

      if (explicitTotal !== null) {
        totalCost = explicitTotal;
      } else if (unitCost !== null && calls !== null) {
        totalCost = Number((unitCost * calls).toFixed(6));
      } else if (stageEntry && stageEntry.allPresent) {
        totalCost = stageEntry.total;
      }

      const acceptedPrs = pickFinite(entry, ['accepted_prs', 'accepted']);
      const perAccepted =
        totalCost !== TELEMETRY_UNAVAILABLE && acceptedPrs !== null && acceptedPrs > 0
          ? Number((totalCost / acceptedPrs).toFixed(6))
          : TELEMETRY_UNAVAILABLE;

      entriesMap.set(name, {
        total_cost: totalCost,
        accepted_prs: acceptedPrs ?? TELEMETRY_UNAVAILABLE,
        cost_per_accepted_pr: perAccepted,
      });

      if (totalCost !== TELEMETRY_UNAVAILABLE && acceptedPrs !== null) {
        sumCost += totalCost;
        sumAccepted += acceptedPrs;
      } else {
        allValidForAggregate = false;
      }
    }

    const eligibleEntries = [...entriesMap.entries()].filter(
      ([, v]) => isFiniteNonNeg(v.accepted_prs) && v.accepted_prs > 0 && isFiniteNonNeg(v.cost_per_accepted_pr),
    );
    let recommended = null;
    if (eligibleEntries.length > 0) {
      eligibleEntries.sort((a, b) => {
        const diff = a[1].cost_per_accepted_pr - b[1].cost_per_accepted_pr;
        if (diff !== 0) return diff;
        return a[1].total_cost - b[1].total_cost;
      });
      recommended = eligibleEntries[0][0];
    }

    const cheapEntry = entriesMap.get('cheap');
    const strongEntry = entriesMap.get('strong');
    comparison = {
      entries: mapToPlainObject(entriesMap),
      ...(cheapEntry
        ? {
            cheap_total_cost: cheapEntry.total_cost,
            cheap_cost_per_accepted_pr: cheapEntry.cost_per_accepted_pr,
          }
        : {}),
      ...(strongEntry
        ? {
            strong_total_cost: strongEntry.total_cost,
            strong_cost_per_accepted_pr: strongEntry.cost_per_accepted_pr,
          }
        : {}),
      recommended,
    };

    if (costPerAcceptedPr === TELEMETRY_UNAVAILABLE && sumAccepted > 0 && allValidForAggregate) {
      costPerAcceptedPr = Number((sumCost / sumAccepted).toFixed(6));
    }
  }

  // 3. candidates[] / runs[] path
  const pool = Array.isArray(metricsInput.candidates)
    ? metricsInput.candidates
    : Array.isArray(metricsInput.runs)
      ? metricsInput.runs
      : null;

  if (pool) {
    metrics = computePoolTelemetry(pool, metrics);
    let totalPoolCost = 0;
    let acceptedCount = 0;
    let missingCost = false;
    const candidateEntriesMap = new Map();

    for (let i = 0; i < pool.length; i++) {
      const item = pool[i];
      if (!isPlainObject(item)) {
        missingCost = true;
        continue;
      }

      let effectiveCost = null;
      const explicitTotal = pickFinite(item, ['total_cost_usd', 'total_cost']);
      const itemStage = extractStageCosts(item);
      const unitCost = pickFinite(item, ['unit_cost']);
      const calls = pickFinite(item, ['calls']);
      const baseCostUsd = pickFinite(item, ['cost_usd']);
      const retries = isFiniteNonNeg(item.retries) ? item.retries : 0;

      if (explicitTotal !== null) {
        effectiveCost = explicitTotal;
      } else if (itemStage && itemStage.allPresent) {
        effectiveCost = itemStage.total;
      } else if (unitCost !== null && calls !== null) {
        effectiveCost = Number((unitCost * calls).toFixed(6));
      } else if (baseCostUsd !== null) {
        effectiveCost = Number((baseCostUsd * (1 + retries)).toFixed(6));
      }

      const itemAccepted = isFiniteNonNeg(item.accepted_prs)
        ? item.accepted_prs
        : item.accepted === true
          ? 1
          : 0;

      if (itemAccepted > 0) {
        acceptedCount += itemAccepted;
      }
      if (effectiveCost === null) {
        missingCost = true;
      } else {
        totalPoolCost += effectiveCost;
      }

      const label = String(item.model || item.name || item.id || `candidate_${i + 1}`);
      if (!candidateEntriesMap.has(label)) {
        candidateEntriesMap.set(label, {
          total_cost: 0,
          accepted_prs: 0,
          cost_per_accepted_pr: TELEMETRY_UNAVAILABLE,
          has_missing_cost: false,
        });
      }
      const entry = candidateEntriesMap.get(label);
      entry.accepted_prs += itemAccepted;
      if (effectiveCost === null) {
        entry.has_missing_cost = true;
        entry.total_cost = TELEMETRY_UNAVAILABLE;
      } else if (!entry.has_missing_cost) {
        entry.total_cost = Number((entry.total_cost + effectiveCost).toFixed(6));
      }
      entry.cost_per_accepted_pr =
        !entry.has_missing_cost && entry.accepted_prs > 0
          ? Number((entry.total_cost / entry.accepted_prs).toFixed(6))
          : TELEMETRY_UNAVAILABLE;
    }

    if (costPerAcceptedPr === TELEMETRY_UNAVAILABLE && acceptedCount > 0 && !missingCost) {
      costPerAcceptedPr = Number((totalPoolCost / acceptedCount).toFixed(6));
    }

    if (!comparison && candidateEntriesMap.size >= 2) {
      const eligibleEntries = [...candidateEntriesMap.entries()].filter(
        ([, v]) => !v.has_missing_cost && v.accepted_prs > 0 && isFiniteNonNeg(v.cost_per_accepted_pr),
      );
      let recommended = null;
      if (eligibleEntries.length > 0) {
        eligibleEntries.sort((a, b) => {
          const diff = a[1].cost_per_accepted_pr - b[1].cost_per_accepted_pr;
          if (diff !== 0) return diff;
          return a[1].total_cost - b[1].total_cost;
        });
        recommended = eligibleEntries[0][0];
      }
      comparison = {
        entries: mapToPlainObject(candidateEntriesMap),
        recommended,
      };
    }
  }

  return {
    cost_per_accepted_pr: costPerAcceptedPr,
    metrics,
    comparison,
    stage_breakdown: stageBreakdown,
    human_effort: humanEffort,
  };
}

export function checkEvidenceReuseEligibility({
  receipt,
  contract = null,
  repoDir = null,
  headSha = null,
  verifierBaseDir = null,
  verifierPath = null,
  verifierRevision = null,
  owner = null,
  ownerHistory = [],
  baseDir = process.cwd(),
} = {}) {
  if (!isPlainObject(receipt)) {
    return {
      reusable: false,
      justified: false,
      verdict: null,
      reason: 'Missing or invalid receipt object',
      errors: [{ code: 'E31_INVALID_OBJECT', message: 'Receipt must be an object' }],
      mismatches: [],
      required_tier: 'T2',
    };
  }

  const validation = validateReceipt(receipt, { baseDir });
  const freshness = checkFreshness({
    receipt,
    contract,
    repoDir,
    headSha,
    verifierBaseDir: verifierBaseDir || (repoDir ? null : baseDir),
    verifierPath,
    verifierRevision,
    owner,
    ownerHistory,
  });

  const independentRequired =
    typeof contract?.verification === 'object' &&
    contract?.verification?.independent_required === true;
  let selfApprovalError = null;
  if (independentRequired) {
    const receiptActor = typeof receipt.actor === 'string' ? receipt.actor.trim() : '';
    const owners = new Set(
      [
        ...resolveContractOwners(contract),
        typeof owner === 'string' && owner.trim() ? owner.trim() : null,
        ...(Array.isArray(ownerHistory)
          ? ownerHistory.map((o) => (typeof o === 'string' && o.trim() ? o.trim() : null))
          : []),
      ].filter(Boolean),
    );
    if (receiptActor && owners.has(receiptActor)) {
      selfApprovalError = {
        code: 'E05_SELF_APPROVAL',
        message: `Actor "${receiptActor}" cannot self-approve receipt when independent verification is required.`,
      };
    }
  }

  const errors = selfApprovalError ? [...validation.errors, selfApprovalError] : validation.errors;
  const reusable = validation.valid && receipt.verdict === 'PASS' && freshness.fresh && !selfApprovalError;
  let reason = 'Receipt is valid, PASS, and fresh; reusable at T0 without re-running semantic steps.';
  if (!validation.valid) {
    reason = `Receipt failed validation: ${validation.errors.map((e) => e.message).join('; ')}`;
  } else if (receipt.verdict !== 'PASS') {
    reason = `Receipt verdict is ${receipt.verdict} (only PASS receipts are reusable).`;
  } else if (selfApprovalError) {
    reason = `Receipt rejected (E05_SELF_APPROVAL): ${selfApprovalError.message}`;
  } else if (!freshness.fresh) {
    reason = `Receipt is stale or mismatched (${freshness.code}): ${freshness.mismatches.map((m) => m.message).join('; ')}`;
  } else if (freshness.justified) {
    reason = 'Receipt has independent equivalence_justification and passes reuse eligibility at T0.';
  }

  return {
    reusable,
    justified: freshness.justified,
    verdict: receipt.verdict ?? null,
    reason,
    errors,
    mismatches: freshness.mismatches,
    required_tier: reusable ? 'T0' : 'T2',
  };
}

export function routeBudget({
  stepType,
  risk = 'med',
  host = null,
  escalate = false,
  metrics = null,
  receipt = null,
  contract = null,
  repoDir = null,
  headSha = null,
  verifierBaseDir = null,
  verifierPath = null,
  verifierRevision = null,
  owner = null,
  ownerHistory = [],
  baseDir = process.cwd(),
} = {}) {
  const normalizedStepType = typeof stepType === 'string' ? stepType.trim().toLowerCase() : '';
  let normalizedRisk = typeof risk === 'string' ? risk.trim().toLowerCase() : 'med';
  if (normalizedRisk === 'medium') normalizedRisk = 'med';

  if (!VALID_STEP_TYPES.has(normalizedStepType)) {
    return {
      ok: false,
      exitCode: 2,
      status: 'INVALID_ARGS',
      error: `Invalid --step-type "${stepType}": expected tool|semantic`,
    };
  }
  if (!VALID_RISK_LEVELS.has(normalizedRisk)) {
    return {
      ok: false,
      exitCode: 2,
      status: 'INVALID_ARGS',
      error: `Invalid --risk "${risk}": expected low|med|high`,
    };
  }

  const normalizedHost = typeof host === 'string' && host.trim() ? host.trim().toLowerCase() : null;
  let hostStatus = null;
  let hostNote = null;
  let opencodeBinaryAvailable = null;
  let opencodeAdapterVerified = null;

  if (normalizedHost) {
    if (normalizedHost === 'cursor' || !SUPPORTED_HOSTS.has(normalizedHost)) {
      return {
        ok: false,
        exitCode: 2,
        status: 'BLOCKED',
        unsupported: true,
        host: normalizedHost,
        host_status: 'unsupported',
        tier: null,
        executor: null,
        model_required: false,
        reason: `E10: Host "${normalizedHost}" is unsupported/unverified; cannot fabricate reasoning tiers.`,
        cost_per_accepted_pr: TELEMETRY_UNAVAILABLE,
        metrics: normalizeTelemetry(),
      };
    }

    if (normalizedHost === 'opencode') {
      const opencodeCap = detectHostCapabilities().opencode;
      opencodeBinaryAvailable = Boolean(opencodeCap?.binary_available);
      opencodeAdapterVerified = false;
      hostStatus = 'unverified-live';
      if (normalizedStepType === 'semantic') {
        return {
          ok: false,
          exitCode: 2,
          status: 'BLOCKED',
          unsupported: false,
          host: normalizedHost,
          host_status: 'unverified-live',
          binary_available: opencodeBinaryAvailable,
          adapter_verified: false,
          tier: null,
          executor: null,
          model_required: false,
          reason: opencodeBinaryAvailable
            ? 'E10: Host "opencode" binary is installed, but adapter is unverified-live (adapter_verified=false); semantic model routing is blocked.'
            : 'E10: Host "opencode" is unverified-live in this environment; semantic model routing is blocked.',
          cost_per_accepted_pr: TELEMETRY_UNAVAILABLE,
          metrics: normalizeTelemetry(),
        };
      }
      hostNote = opencodeBinaryAvailable
        ? 'Host "opencode" binary detected, but adapter is unverified-live; deterministic T0 tool execution runs locally via Node.'
        : 'Host "opencode" is unverified-live; deterministic T0 tool execution runs locally via Node.';
    } else {
      hostStatus = 'supported';
    }
  }

  let tier;
  let executor;
  let modelRequired;
  let rationale;

  if (normalizedStepType === 'tool') {
    tier = 'T0';
    executor = 'tool';
    modelRequired = false;
    rationale = 'E21: Deterministic tool/check step routes to T0 without consuming model tokens.';
  } else {
    executor = 'agent';
    modelRequired = true;
    if (normalizedRisk === 'low') {
      tier = 'T1';
      rationale = 'Low-risk semantic step routes to T1 fast tier.';
    } else if (normalizedRisk === 'med') {
      tier = 'T2';
      rationale = 'Medium-risk semantic step routes to T2 standard tier.';
    } else {
      tier = escalate ? 'T4' : 'T3';
      rationale = escalate
        ? 'Escalated high-risk semantic step routes to T4 expert tier.'
        : 'High-risk semantic step routes to T3 deep reasoning tier.';
    }
  }

  const evidenceReuse = receipt
    ? checkEvidenceReuseEligibility({
        receipt,
        contract,
        repoDir,
        headSha,
        verifierBaseDir,
        verifierPath,
        verifierRevision,
        owner,
        ownerHistory,
        baseDir,
      })
    : null;

  const cost = computeCostMetrics(metrics);

  return {
    ok: true,
    exitCode: 0,
    status: 'OK',
    step_type: normalizedStepType,
    risk: normalizedRisk,
    host: normalizedHost,
    ...(hostStatus ? { host_status: hostStatus } : {}),
    ...(opencodeBinaryAvailable !== null ? { binary_available: opencodeBinaryAvailable } : {}),
    ...(opencodeAdapterVerified !== null ? { adapter_verified: opencodeAdapterVerified } : {}),
    ...(hostNote ? { host_note: hostNote } : {}),
    tier,
    executor,
    model_required: modelRequired,
    rationale,
    cost_per_accepted_pr: cost.cost_per_accepted_pr,
    metrics: cost.metrics,
    ...(cost.comparison ? { comparison: cost.comparison } : {}),
    ...(cost.stage_breakdown ? { stage_breakdown: cost.stage_breakdown } : {}),
    ...(cost.human_effort ? { human_effort: cost.human_effort } : {}),
    ...(evidenceReuse ? { evidence_reuse: evidenceReuse } : {}),
  };
}

function isStrictPositiveNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

export function aggregateDispatchLedger(records = []) {
  const rows = Array.isArray(records) ? records.filter((r) => isPlainObject(r)) : [];
  const invocations = rows.filter(
    (r) =>
      r.kind === 'DISPATCH_RESULT' ||
      (!r.kind && typeof r.dispatch_id === 'string' && typeof r.role === 'string' && r.tier !== 'T0'),
  );

  const stageTotals = { coord: 0, impl: 0, verify: 0, review: 0, repair: 0 };
  const stageMissing = { coord: false, impl: false, verify: false, review: false, repair: false };
  const missingCostActors = new Set();
  const acceptedTasks = new Set();
  let observedPartialCost = 0;
  let hasObservedCost = false;
  let tokensInSum = 0;
  let tokensInMissing = invocations.length === 0;
  let tokensOutSum = 0;
  let tokensOutMissing = invocations.length === 0;
  let durationMsSum = 0;
  let durationMissing = invocations.length === 0;
  let retryCount = 0;
  let fallbackCount = 0;

  for (const r of rows) {
    if (r.kind === 'TASK_ACCEPTED' || r.kind === 'MERGED') {
      if (typeof r.task_id === 'string' && r.task_id.trim()) acceptedTasks.add(r.task_id.trim());
    } else if (r.kind === 'REVIEW_VERDICT' && r.refs?.verdict === 'PASS' && typeof r.task_id === 'string') {
      acceptedTasks.add(r.task_id.trim());
    }
  }

  for (const inv of invocations) {
    const role = String(inv.role || '').toLowerCase();
    const attemptKind = String(inv.attempt_kind || 'primary').toLowerCase();
    if (attemptKind === 'retry') retryCount++;
    if (attemptKind === 'infra_fallback') fallbackCount++;

    const stage =
      role === 'orchestrator'
        ? 'coord'
        : role === 'reviewer'
          ? 'review'
          : role === 'verifier'
            ? 'verify'
            : attemptKind === 'retry'
              ? 'repair'
              : 'impl';

    if (isStrictPositiveNumber(inv.tokens_in)) tokensInSum += inv.tokens_in;
    else tokensInMissing = true;

    if (isStrictPositiveNumber(inv.tokens_out)) tokensOutSum += inv.tokens_out;
    else tokensOutMissing = true;

    if (isFiniteNonNeg(inv.duration_ms)) durationMsSum += inv.duration_ms;
    else durationMissing = true;

    if (inv.tier !== 'T0') {
      if (isStrictPositiveNumber(inv.cost_usd)) {
        observedPartialCost += inv.cost_usd;
        hasObservedCost = true;
        stageTotals[stage] += inv.cost_usd;
      } else {
        stageMissing[stage] = true;
        missingCostActors.add(String(inv.actor || inv.harness || role || 'unknown'));
      }
    }
  }

  const allCostsPresent = invocations.length > 0 && missingCostActors.size === 0;
  const acceptedCount = acceptedTasks.size;
  const costPerAcceptedPr =
    allCostsPresent && acceptedCount > 0 ? Number((observedPartialCost / acceptedCount).toFixed(6)) : TELEMETRY_UNAVAILABLE;

  const stageBreakdown = {
    allPresent: allCostsPresent,
    coord: stageMissing.coord ? TELEMETRY_UNAVAILABLE : Number(stageTotals.coord.toFixed(6)),
    impl: stageMissing.impl ? TELEMETRY_UNAVAILABLE : Number(stageTotals.impl.toFixed(6)),
    verify: stageMissing.verify ? TELEMETRY_UNAVAILABLE : Number(stageTotals.verify.toFixed(6)),
    review: stageMissing.review ? TELEMETRY_UNAVAILABLE : Number(stageTotals.review.toFixed(6)),
    repair: stageMissing.repair ? TELEMETRY_UNAVAILABLE : Number(stageTotals.repair.toFixed(6)),
    total: allCostsPresent ? Number(observedPartialCost.toFixed(6)) : TELEMETRY_UNAVAILABLE,
  };

  return {
    invocations_count: invocations.length,
    accepted_tasks: acceptedCount,
    retries: retryCount,
    infra_fallbacks: fallbackCount,
    cost_per_accepted_pr: costPerAcceptedPr,
    observed_partial_cost_usd: hasObservedCost ? Number(observedPartialCost.toFixed(6)) : TELEMETRY_UNAVAILABLE,
    missing_cost_actors: [...missingCostActors].sort(),
    metrics: {
      tokens_in: tokensInMissing ? TELEMETRY_UNAVAILABLE : tokensInSum,
      tokens_out: tokensOutMissing ? TELEMETRY_UNAVAILABLE : tokensOutSum,
      cost_usd: allCostsPresent ? Number(observedPartialCost.toFixed(6)) : TELEMETRY_UNAVAILABLE,
      duration_ms: durationMissing ? TELEMETRY_UNAVAILABLE : durationMsSum,
      retries: retryCount,
    },
    stage_breakdown: stageBreakdown,
  };
}

export function generateBudgetReport({ metrics = null, ledgerRecords = null, ledgerPath = null } = {}) {
  let ledgerSummary = null;
  if (Array.isArray(ledgerRecords)) {
    ledgerSummary = aggregateDispatchLedger(ledgerRecords);
  } else if (typeof ledgerPath === 'string' && ledgerPath.trim()) {
    ledgerSummary = aggregateDispatchLedger(readNdjsonSafe(ledgerPath.trim()).records);
  }

  const cost = ledgerSummary
    ? {
        cost_per_accepted_pr: ledgerSummary.cost_per_accepted_pr,
        metrics: ledgerSummary.metrics,
        comparison: null,
        stage_breakdown: ledgerSummary.stage_breakdown,
        human_effort: null,
      }
    : computeCostMetrics(metrics);

  const notes = [
    'Missing or unmeasured telemetry is strictly reported as "unavailable", never 0 or null.',
    'Cost per accepted PR accounts for coordination, implementation, verification, review, and retry/repair overhead.',
  ];
  return {
    ok: true,
    exitCode: 0,
    status: 'OK',
    ...cost,
    ...(ledgerSummary
      ? {
          ledger: {
            invocations_count: ledgerSummary.invocations_count,
            accepted_tasks: ledgerSummary.accepted_tasks,
            retries: ledgerSummary.retries,
            infra_fallbacks: ledgerSummary.infra_fallbacks,
            observed_partial_cost_usd: ledgerSummary.observed_partial_cost_usd,
            missing_cost_actors: ledgerSummary.missing_cost_actors,
          },
        }
      : {}),
    notes,
  };
}
