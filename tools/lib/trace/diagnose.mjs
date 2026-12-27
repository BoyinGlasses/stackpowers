// Session forensics & self-diagnosis (`sp trace diagnose`).
// Zero runtime dependencies; deterministic JSON report over trace ledgers, checkpoint, and transcripts.
import fs from 'node:fs';
import path from 'node:path';
import { traceFilePath } from './ledger.mjs';
import { buildRecommendedLevers, formatDiagnoseLines } from './levers.mjs';
import {
  canonicalizeTargetPath,
  checkReadOnlyActiveContract,
  guardCliWritePath,
  isWithinDir,
} from '../verifier/out-path.mjs';

const DENY_DECISIONS = new Set(['deny', 'block', 'blocked', 'continue']);
const FAIL_DECISIONS = new Set(['fail', 'error', 'deny', 'block', 'blocked']);
const HOOK_EVENT_RE = /^(?:hook[_:-]|pretooluse$|stop$|posttooluse$)/i;
const ERROR_CODE_RE = /\b(E\d{2}(?:_[A-Z0-9_]+)?|OUT_OF_SCOPE_PATH)\b/;
const SCOPE_RE = /\bE09(?:_[A-Z0-9_]+)?\b|OUT_OF_SCOPE_PATH|SCOPE_DRIFT/i;
const WEAKENING_RE = /\bE05(?:_[A-Z0-9_]+)?\b|TEST_WEAKENING/i;
const PREMISE_RE = /\bE03(?:_[A-Z0-9_]+)?\b|SAME_PREMISE|PREMISE_LOCK/i;
const BOTTLENECK_P95_MS = 2000;
const BOTTLENECK_MAX_MS = 5000;

export { formatDiagnoseLines };

const blocked = (error, code = null) => ({
  ok: false,
  verdict: 'BLOCKED',
  exitCode: 2,
  ...(code ? { code } : {}),
  error,
});

function canonicalCode(raw) {
  const text = String(raw || '').trim();
  if (!text) return 'UNSPECIFIED';
  const eMatch = text.match(/\b(E\d{2})(?:_[A-Z0-9_]+)?\b/);
  if (eMatch) return eMatch[1];
  if (/OUT_OF_SCOPE_PATH/i.test(text)) return 'OUT_OF_SCOPE_PATH';
  return text.split(/\s+/)[0].slice(0, 64) || 'UNSPECIFIED';
}

function extractRawCode(ev, detail) {
  for (const field of [ev.reason_code, ev.code, detail]) {
    if (typeof field !== 'string' || !field.trim()) continue;
    const m = field.match(ERROR_CODE_RE);
    if (m) return m[1];
  }
  return (typeof ev.reason_code === 'string' && ev.reason_code.trim())
    || (typeof ev.code === 'string' && ev.code.trim())
    || null;
}

function extractDetail(ev) {
  const fields = [
    ev.reason, ev.message, ev.error, ev.detail,
    ev.hookSpecificOutput?.permissionDecisionReason,
    typeof ev.content === 'string' ? ev.content : null,
    ev.reason_code,
  ];
  for (const c of fields) {
    if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 200);
  }
  return '';
}

function normalizeEvent(raw, { source, runId }) {
  const hookObj = raw.hookSpecificOutput && typeof raw.hookSpecificOutput === 'object' ? raw.hookSpecificOutput : null;
  const hookEvent = raw.hook_event || hookObj?.hookEventName || null;
  const toolName = raw.tool_name || raw.tool || raw.name || null;
  let eventType = (typeof raw.event_type === 'string' && raw.event_type.trim())
    || (hookEvent ? `hook_${String(hookEvent).trim()}` : '')
    || (typeof raw.type === 'string' && raw.type.trim())
    || 'event';
  if (eventType === 'event' && typeof toolName === 'string' && /^sp_/i.test(toolName)) eventType = 'mcp_tool';

  let decision = (typeof raw.decision === 'string' && raw.decision.trim())
    || (typeof hookObj?.permissionDecision === 'string' && hookObj.permissionDecision.trim())
    || (raw.blocked === true ? 'deny' : '')
    || (raw.isError === true ? 'FAIL' : '')
    || (typeof raw.status === 'string' && raw.status.trim())
    || 'unknown';

  const detail = extractDetail(raw);
  const rawCode = extractRawCode(raw, detail);
  const rawDur = raw.duration_ms ?? raw.latency_ms ?? raw.elapsed_ms;
  const durationMs = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur >= 0 ? Math.round(rawDur) : null;

  return {
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : null,
    event_type: eventType,
    decision,
    decision_lower: decision.toLowerCase(),
    reason_code: rawCode,
    canonical_code: canonicalCode(rawCode || detail),
    detail,
    duration_ms: durationMs,
    contract_id: typeof raw.contract_id === 'string' ? raw.contract_id : null,
    head_sha: typeof raw.head_sha === 'string' ? raw.head_sha : null,
    tool_name: typeof toolName === 'string' ? toolName : null,
    is_hook: Boolean(hookEvent) || HOOK_EVENT_RE.test(eventType),
    source,
    run_id: runId || null,
  };
}

function parseJsonlFile(filePath, { source, runId }) {
  const events = [];
  let parseErrors = 0;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        parseErrors += 1;
        continue;
      }
      events.push(normalizeEvent(parsed, { source, runId }));
    } catch {
      parseErrors += 1;
    }
  }
  return { events, parseErrors };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
}

function summarizeLatencies(items) {
  const durs = items.map((i) => i.duration_ms).sort((a, b) => a - b);
  const count = durs.length;
  const sum = durs.reduce((acc, v) => acc + v, 0);
  return {
    count,
    p50_ms: percentile(durs, 0.5),
    p95_ms: percentile(durs, 0.95),
    max_ms: count > 0 ? durs[count - 1] : 0,
    avg_ms: count > 0 ? Math.round(sum / count) : 0,
  };
}

function analyzeHookDenials(events) {
  const byCode = new Map();
  for (const ev of events) {
    if (!ev.is_hook || !DENY_DECISIONS.has(ev.decision_lower)) continue;
    const code = ev.canonical_code;
    if (!byCode.has(code)) byCode.set(code, { code, count: 0, eventSet: new Set(), reasonSet: new Set(), examples: [] });
    const b = byCode.get(code);
    b.count += 1;
    b.eventSet.add(ev.event_type);
    if (ev.reason_code) b.reasonSet.add(ev.reason_code);
    if (b.examples.length < 3) {
      b.examples.push({
        timestamp: ev.timestamp, run_id: ev.run_id, source: ev.source,
        event_type: ev.event_type, decision: ev.decision, reason_code: ev.reason_code, detail: ev.detail,
      });
    }
  }
  return [...byCode.values()]
    .sort((a, b) => (b.count - a.count) || a.code.localeCompare(b.code))
    .map((b) => ({
      code: b.code, count: b.count,
      events: [...b.eventSet].sort(),
      reason_codes: [...b.reasonSet].sort(),
      examples: b.examples,
    }));
}

function analyzePremiseTraps(events, checkpoint) {
  const traps = [];
  for (const ev of events) {
    if (PREMISE_RE.test(`${ev.reason_code || ''} ${ev.detail || ''}`)) {
      traps.push({
        source: ev.source, code: 'E03', attempts: 2, run_id: ev.run_id, timestamp: ev.timestamp,
        contract_id: ev.contract_id, detail: ev.detail || ev.reason_code || 'E03 same-premise retry loop',
      });
    }
  }
  if (checkpoint && Array.isArray(checkpoint.rejected_hypotheses)) {
    const countsByHyp = new Map();
    for (const item of checkpoint.rejected_hypotheses) {
      if (!item || typeof item !== 'object') continue;
      const hyp = typeof item.hypothesis === 'string' ? item.hypothesis.trim() : '';
      if (!hyp) continue;
      const key = hyp.toLowerCase();
      const attempt = Number.isInteger(item.attempt) ? item.attempt : 1;
      const prev = countsByHyp.get(key) || { hypothesis: hyp, maxAttempt: 0, entries: 0, reason: '' };
      prev.maxAttempt = Math.max(prev.maxAttempt, attempt);
      prev.entries += 1;
      if (typeof item.reason === 'string' && item.reason.trim()) prev.reason = item.reason.trim();
      countsByHyp.set(key, prev);
    }
    for (const info of countsByHyp.values()) {
      const attempts = Math.max(info.maxAttempt, info.entries);
      if (attempts >= 2) {
        traps.push({
          source: 'checkpoint', code: 'E03', attempts, run_id: null, timestamp: null,
          contract_id: checkpoint.goal_intent?.contract_id || null,
          detail: info.reason ? `${info.hypothesis} (${info.reason})` : info.hypothesis,
        });
      }
    }
  }
  const failGroups = new Map();
  for (const ev of events) {
    if (ev.is_hook || !FAIL_DECISIONS.has(ev.decision_lower)) continue;
    if (PREMISE_RE.test(`${ev.reason_code || ''} ${ev.detail || ''}`)) continue;
    const sigReason = ev.reason_code || ev.detail || '';
    const sigTarget = ev.head_sha || (ev.event_type === 'verify_run' ? `dirty:${ev.contract_id || 'tree'}` : '');
    if (!sigReason && !sigTarget) continue;
    const key = `${ev.run_id || ''}|${ev.event_type}|${sigReason}|${sigTarget}`;
    const entry = failGroups.get(key) || { ev, count: 0, sig: sigReason || sigTarget };
    entry.count += 1;
    failGroups.set(key, entry);
  }
  for (const { ev, count, sig } of failGroups.values()) {
    if (count >= 2) {
      traps.push({
        source: 'repeated_failure', code: 'E03', attempts: count, run_id: ev.run_id, timestamp: ev.timestamp,
        contract_id: ev.contract_id,
        detail: `${ev.event_type} failed ${count}x with identical signature (${sig})`,
      });
    }
  }
  return traps;
}

function analyzeVerifierBottlenecks(events) {
  const timed = events.filter(
    (ev) => (ev.event_type === 'verify_run' || ev.event_type === 'mcp_tool') && ev.duration_ms !== null,
  );
  const overall = summarizeLatencies(timed);
  const slowest = [...timed]
    .sort((a, b) => (b.duration_ms - a.duration_ms) || String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    .slice(0, 5)
    .map((ev) => ({
      event_type: ev.event_type, label: ev.reason_code || ev.tool_name || ev.event_type,
      decision: ev.decision, duration_ms: ev.duration_ms, run_id: ev.run_id, timestamp: ev.timestamp,
    }));
  return {
    ...overall,
    bottleneck_detected: overall.count > 0 && (overall.p95_ms >= BOTTLENECK_P95_MS || overall.max_ms >= BOTTLENECK_MAX_MS),
    by_type: {
      verify_run: summarizeLatencies(timed.filter((e) => e.event_type === 'verify_run')),
      mcp_tool: summarizeLatencies(timed.filter((e) => e.event_type === 'mcp_tool')),
    },
    slowest,
  };
}

function analyzeScopeAndWeakening(events) {
  const results = [];
  for (const ev of events) {
    const text = `${ev.reason_code || ''} ${ev.detail || ''}`;
    const isScope = SCOPE_RE.test(text);
    const isWeak = WEAKENING_RE.test(text);
    if (!isScope && !isWeak) continue;
    results.push({
      category: isWeak ? 'test_weakening' : 'scope_drift',
      code: isWeak ? 'E05' : (/OUT_OF_SCOPE_PATH/i.test(text) ? 'OUT_OF_SCOPE_PATH' : 'E09'),
      event_type: ev.event_type, decision: ev.decision, reason_code: ev.reason_code,
      run_id: ev.run_id, timestamp: ev.timestamp, source: ev.source, detail: ev.detail,
    });
  }
  return results;
}

function validateDiagnoseOutPath(outPath, absRepo) {
  const absOut = path.isAbsolute(outPath) ? path.resolve(outPath) : path.resolve(absRepo, outPath);
  const roCheck = checkReadOnlyActiveContract([absRepo, path.dirname(absOut)], 'sp trace diagnose');
  if (!roCheck.ok) return roCheck;
  const guard = guardCliWritePath(absOut, { repoDir: absRepo, toolName: 'sp trace diagnose' });
  if (!guard.ok) return guard;
  if (!isWithinDir(canonicalizeTargetPath(absOut), absRepo)) {
    return blocked(
      `E33_OUT_PATH_FORBIDDEN: sp trace diagnose refuses to write outside repository root (${absRepo}): ${outPath}`,
      'E33_OUT_PATH_FORBIDDEN',
    );
  }
  return { ok: true, absOut };
}

function collectTraceFiles(absRepo, runId) {
  if (runId !== null && runId !== undefined) {
    const cleanRun = String(runId).trim();
    if (!cleanRun) return { error: '--run requires a non-empty run ID' };
    const explicitFile = traceFilePath(absRepo, cleanRun);
    if (!fs.existsSync(explicitFile) || !fs.statSync(explicitFile).isFile()) {
      return { error: `Trace file not found for run "${cleanRun}": ${explicitFile}` };
    }
    return { files: [{ runId: cleanRun, file: explicitFile }] };
  }
  const files = [];
  const runsRoot = path.join(absRepo, '.stackpowers', 'runs');
  if (fs.existsSync(runsRoot) && fs.statSync(runsRoot).isDirectory()) {
    const entries = fs.readdirSync(runsRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const candidate = path.join(runsRoot, entry.name, 'trace.jsonl');
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) files.push({ runId: entry.name, file: candidate });
    }
  }
  return { files };
}

export function diagnoseTrace({ repoDir = process.cwd(), runId = null, transcriptPath = null, outPath = null, dryRun = false } = {}) {
  if (!repoDir || typeof repoDir !== 'string' || !repoDir.trim()) return blocked('Invalid --repo directory path');
  const absRepo = path.resolve(repoDir);
  if (!fs.existsSync(absRepo) || !fs.statSync(absRepo).isDirectory()) {
    return blocked(`Repository directory does not exist: ${repoDir}`);
  }

  const collected = collectTraceFiles(absRepo, runId);
  if (collected.error) return blocked(collected.error);
  const traceFiles = collected.files;

  let resolvedTranscript = null;
  if (transcriptPath !== null && transcriptPath !== undefined) {
    if (typeof transcriptPath !== 'string' || !transcriptPath.trim()) return blocked('--transcript requires a non-empty file path');
    const trimmed = transcriptPath.trim();
    resolvedTranscript = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : (fs.existsSync(path.resolve(absRepo, trimmed)) ? path.resolve(absRepo, trimmed) : path.resolve(trimmed));
    if (!fs.existsSync(resolvedTranscript) || !fs.statSync(resolvedTranscript).isFile()) {
      return blocked(`Transcript file not found: ${transcriptPath}`);
    }
  }

  let checkedOutPath = null;
  if (outPath !== null && outPath !== undefined) {
    if (typeof outPath !== 'string' || !outPath.trim()) return blocked('--out requires a non-empty file path');
    const outCheck = validateDiagnoseOutPath(outPath.trim(), absRepo);
    if (!outCheck.ok) return outCheck;
    checkedOutPath = outCheck.absOut;
  }

  const events = [];
  let parseErrors = 0;
  for (const tf of traceFiles) {
    const parsed = parseJsonlFile(tf.file, { source: 'trace', runId: tf.runId });
    events.push(...parsed.events);
    parseErrors += parsed.parseErrors;
  }
  if (resolvedTranscript) {
    const parsed = parseJsonlFile(resolvedTranscript, { source: 'transcript', runId: null });
    events.push(...parsed.events);
    parseErrors += parsed.parseErrors;
  }

  let checkpoint = null;
  const cpPath = path.join(absRepo, '.stackpowers', 'checkpoint.json');
  if (fs.existsSync(cpPath) && fs.statSync(cpPath).isFile()) {
    try { checkpoint = JSON.parse(fs.readFileSync(cpPath, 'utf8')); } catch { parseErrors += 1; }
  }

  const hookDenialHotspots = analyzeHookDenials(events);
  const premiseTraps = analyzePremiseTraps(events, checkpoint);
  const verifierBottlenecks = analyzeVerifierBottlenecks(events);
  const scopeAndWeakeningEvents = analyzeScopeAndWeakening(events);
  const recommendedLevers = buildRecommendedLevers({
    hotspots: hookDenialHotspots, premiseTraps, verifierBottlenecks, scopeAndWeakening: scopeAndWeakeningEvents,
  });

  const denialsTotal = events.filter((e) => DENY_DECISIONS.has(e.decision_lower)).length;
  const needsAttention = hookDenialHotspots.length > 0 || premiseTraps.length > 0
    || scopeAndWeakeningEvents.length > 0 || verifierBottlenecks.bottleneck_detected || denialsTotal > 0;

  const report = {
    ok: true,
    exitCode: 0,
    repo: absRepo,
    run_id: runId || 'all',
    run_ids: traceFiles.map((t) => t.runId),
    transcript_path: resolvedTranscript,
    checkpoint_loaded: Boolean(checkpoint),
    parse_errors: parseErrors,
    hook_denial_hotspots: hookDenialHotspots,
    premise_traps: premiseTraps,
    verifier_bottlenecks: verifierBottlenecks,
    scope_and_weakening_events: scopeAndWeakeningEvents,
    recommended_levers: recommendedLevers,
    summary: {
      events_analyzed: events.length,
      runs_scanned: traceFiles.length,
      parse_errors: parseErrors,
      denials_total: denialsTotal,
      e03_loops: premiseTraps.length,
      scope_weakening_events: scopeAndWeakeningEvents.length,
      status: needsAttention ? 'attention' : 'clean',
    },
  };

  if (checkedOutPath) {
    if (dryRun) {
      report.dry_run = true;
      report.would_write = checkedOutPath;
    } else {
      fs.mkdirSync(path.dirname(checkedOutPath), { recursive: true });
      fs.writeFileSync(checkedOutPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      report.out_path = checkedOutPath;
    }
  }

  return report;
}
