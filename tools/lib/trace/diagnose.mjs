// Session forensics & self-diagnosis (`sp trace diagnose`).
// Zero runtime dependencies; deterministic JSON report over trace ledgers, checkpoint, and transcripts.
import fs from 'node:fs';
import path from 'node:path';
import { traceFilePath } from './ledger.mjs';
import { buildRecommendedLevers, formatDiagnoseLines } from './levers.mjs';
import { canonicalizeTargetPath, checkReadOnlyActiveContract, guardCliWritePath, isWithinDir } from '../verifier/out-path.mjs';

const DENY_DECISIONS = new Set(['deny', 'block', 'blocked', 'continue']);
const FAIL_DECISIONS = new Set(['fail', 'error', 'deny', 'block', 'blocked']);
const HOOK_EVENT_RE = /^(?:hook[_:-]|pretooluse$|stop$|posttooluse$)/i;
const HOOK_DENIAL_TEXT_RE = /\b(?:PreToolUse|PostToolUse|Stop)\b[^\n]*\b(?:hook|denied|blocked|error)\b|\bhook\s+(?:error|denied|blocked)\b|"permissionDecision"\s*:\s*"(?:deny|block)"|Stackpowers Gate/i;
const HOOK_CODE_TEXT_RE = /\b(?:E09|E13|E15|E33)(?:_[A-Z0-9_]+)?\b|OUT_OF_SCOPE_PATH|CONTRACT_TAMPER|STATE_TAMPER|SECRET_PATH|RECEIPT_FORGERY/i;
const CODEX_SKIP_TYPES = new Set(['thread.started', 'turn.started', 'turn.completed', 'item.started', 'item.updated']);
const CODEX_SKIP_ITEMS = new Set(['agent_message', 'reasoning', 'todo_list', 'web_search']);
const ERROR_CODE_RE = /\b(E\d{2}(?:_[A-Z0-9_]+)?|OUT_OF_SCOPE_PATH)\b/;
const SCOPE_RE = /\bE09(?:_[A-Z0-9_]+)?\b|OUT_OF_SCOPE_PATH|SCOPE_DRIFT/i;
const WEAKENING_RE = /\bE05(?:_[A-Z0-9_]+)?\b|TEST_WEAKENING/i;
const PREMISE_RE = /\bE03(?:_[A-Z0-9_]+)?\b|SAME_PREMISE|PREMISE_LOCK/i;
const BOTTLENECK_P95_MS = 2000;
const BOTTLENECK_MAX_MS = 5000;

export { formatDiagnoseLines };

const blocked = (error, code = null) => ({ ok: false, verdict: 'BLOCKED', exitCode: 2, ...(code ? { code } : {}), error });

function canonicalCode(raw) {
  const text = String(raw || '').trim();
  if (!text) return 'UNSPECIFIED';
  const eMatch = text.match(/\b(E\d{2})(?:_[A-Z0-9_]+)?\b/);
  if (eMatch) return eMatch[1];
  return /OUT_OF_SCOPE_PATH/i.test(text) ? 'OUT_OF_SCOPE_PATH' : (text.split(/\s+/)[0].slice(0, 64) || 'UNSPECIFIED');
}

function extractRawCode(ev, detail) {
  for (const field of [ev.reason_code, ev.code, detail]) {
    if (typeof field !== 'string' || !field.trim()) continue;
    const m = field.match(ERROR_CODE_RE);
    if (m) return m[1];
  }
  return (typeof ev.reason_code === 'string' && ev.reason_code.trim()) || (typeof ev.code === 'string' && ev.code.trim()) || null;
}

function extractDetail(ev) {
  for (const c of [ev.reason, ev.message, ev.error, ev.detail, ev.hookSpecificOutput?.permissionDecisionReason, typeof ev.content === 'string' ? ev.content : null, ev.reason_code]) {
    if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 200);
  }
  return '';
}

function normalizeEvent(raw, { source, runId }) {
  const hookObj = raw.hookSpecificOutput && typeof raw.hookSpecificOutput === 'object' ? raw.hookSpecificOutput : null;
  const hookEvent = raw.hook_event || hookObj?.hookEventName || null;
  const toolName = raw.tool_name || raw.tool || raw.name || null;
  let eventType = (typeof raw.event_type === 'string' && raw.event_type.trim())
    || (hookEvent ? `hook_${String(hookEvent).trim()}` : '') || (typeof raw.type === 'string' && raw.type.trim()) || 'event';
  if (eventType === 'event' && typeof toolName === 'string' && /^sp_/i.test(toolName)) eventType = 'mcp_tool';
  const decision = (typeof raw.decision === 'string' && raw.decision.trim())
    || (typeof hookObj?.permissionDecision === 'string' && hookObj.permissionDecision.trim())
    || (raw.blocked === true ? 'deny' : '') || (raw.isError === true ? 'FAIL' : '')
    || (typeof raw.status === 'string' && raw.status.trim()) || 'unknown';
  const detail = extractDetail(raw);
  const rawCode = extractRawCode(raw, detail);
  const rawDur = raw.duration_ms ?? raw.latency_ms ?? raw.elapsed_ms;
  const durationMs = typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur >= 0 ? Math.round(rawDur) : null;
  return {
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : null,
    event_type: eventType, decision, decision_lower: decision.toLowerCase(),
    reason_code: rawCode, canonical_code: canonicalCode(rawCode || detail), detail, duration_ms: durationMs,
    contract_id: typeof raw.contract_id === 'string' ? raw.contract_id : null,
    head_sha: typeof raw.head_sha === 'string' ? raw.head_sha : null,
    tool_name: typeof toolName === 'string' ? toolName : null,
    is_hook: Boolean(hookEvent) || HOOK_EVENT_RE.test(eventType), source, run_id: runId || null,
  };
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try {
    const obj = JSON.parse(s);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}

function extractText(val) {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) return val.map((c) => (typeof c === 'string' ? c : (c?.text || c?.content || ''))).filter(Boolean).join('\n');
  return '';
}

function normalizeHookResponse(raw, ctx) {
  const outObj = parseJsonObject(raw.stdout) || parseJsonObject(raw.output) || (raw.response && typeof raw.response === 'object' ? raw.response : null);
  const hookObj = outObj?.hookSpecificOutput || raw.hookSpecificOutput || null;
  const rawName = typeof raw.hook_name === 'string' ? raw.hook_name.split(':')[0].trim() : '';
  const hookEvent = raw.hook_event || hookObj?.hookEventName || rawName || 'PreToolUse';
  const exitCode = typeof raw.exit_code === 'number' ? raw.exit_code : null;
  const outcome = typeof raw.outcome === 'string' ? raw.outcome.trim().toLowerCase() : '';
  let decision = hookObj?.permissionDecision || outObj?.decision || raw.decision || '';
  if (!decision) {
    decision = (exitCode === 2 || outcome === 'blocked' || outcome === 'denied' || outcome === 'error')
      ? 'deny' : ((exitCode === 0 || outcome === 'success') ? 'allow' : 'unknown');
  }
  const detail = hookObj?.permissionDecisionReason || outObj?.reason || outObj?.systemMessage
    || (typeof raw.stderr === 'string' && raw.stderr.trim())
    || (typeof raw.stdout === 'string' && raw.stdout.trim())
    || (typeof raw.output === 'string' && raw.output.trim()) || '';
  return [normalizeEvent({
    timestamp: raw.timestamp, event_type: `hook_${hookEvent}`, hook_event: hookEvent,
    decision, reason: detail, reason_code: raw.reason_code || outObj?.reason_code || null,
    duration_ms: raw.duration_ms, tool_name: raw.hook_name || raw.tool_name || null, contract_id: raw.contract_id || null,
  }, ctx)];
}

function normalizeClaudeMessage(raw, ctx) {
  const out = [];
  for (const block of raw.message.content) {
    if (!block || block.type !== 'tool_result') continue;
    const text = extractText(block.content) || extractText(raw.tool_use_result);
    const parsedOut = parseJsonObject(text);
    const isErr = block.is_error === true || block.isError === true;
    const isHookDeny = Boolean(parsedOut?.hookSpecificOutput?.permissionDecision === 'deny' || parsedOut?.decision === 'block')
      || HOOK_DENIAL_TEXT_RE.test(text) || (isErr && HOOK_CODE_TEXT_RE.test(text));
    if (isHookDeny) {
      const hookEv = parsedOut?.hookSpecificOutput?.hookEventName || text.match(/\b(PreToolUse|PostToolUse|Stop)\b/i)?.[1] || 'PreToolUse';
      const detail = parsedOut?.hookSpecificOutput?.permissionDecisionReason || parsedOut?.reason || text;
      out.push(normalizeEvent({ timestamp: raw.timestamp, event_type: `hook_${hookEv}`, hook_event: hookEv, decision: 'deny', reason: detail, tool_name: block.tool_use_id || null }, ctx));
    } else if (isErr) {
      out.push(normalizeEvent({ timestamp: raw.timestamp, event_type: 'tool_result', decision: 'FAIL', reason: text || 'tool_result error', tool_name: block.tool_use_id || null }, ctx));
    }
  }
  return out;
}

function normalizeCodexItem(raw, ctx) {
  const item = raw.item;
  if (!item || typeof item !== 'object') return [];
  const itemType = String(item.type || '').toLowerCase();
  if (CODEX_SKIP_ITEMS.has(itemType)) return [];
  if (itemType === 'hook_response' || itemType === 'hook') return normalizeHookResponse({ ...item, timestamp: item.timestamp ?? raw.timestamp }, ctx);
  const durationMs = item.duration_ms ?? raw.duration_ms;
  if (itemType === 'command_execution') {
    const output = extractText(item.aggregated_output ?? item.output ?? item.stderr ?? item.error);
    const parsedOut = parseJsonObject(output);
    const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
    const st = String(item.status || '').toLowerCase();
    const cmd = typeof item.command === 'string' ? item.command.trim() : '';
    const isHookDeny = Boolean(parsedOut?.hookSpecificOutput?.permissionDecision === 'deny' || parsedOut?.decision === 'block')
      || st === 'declined' || st === 'denied' || st === 'blocked'
      || HOOK_DENIAL_TEXT_RE.test(output) || ((exitCode === 2 || st === 'failed') && HOOK_CODE_TEXT_RE.test(output));
    if (isHookDeny) {
      const hookEv = parsedOut?.hookSpecificOutput?.hookEventName || output.match(/\b(PreToolUse|PostToolUse|Stop)\b/i)?.[1] || 'PreToolUse';
      const detail = parsedOut?.hookSpecificOutput?.permissionDecisionReason || parsedOut?.reason || output || cmd;
      return [normalizeEvent({ timestamp: raw.timestamp, event_type: `hook_${hookEv}`, hook_event: hookEv, decision: 'deny', reason: detail, duration_ms: durationMs, tool_name: cmd || 'command_execution' }, ctx)];
    }
    const failed = (exitCode !== null && exitCode !== 0) || st === 'failed' || st === 'error';
    const isVerify = /\bsp\s+verify\b|verify\/|node\s+--test/i.test(cmd);
    const reasonCode = extractRawCode(item, output) || (failed && exitCode !== null ? `EXIT_${exitCode}` : null);
    const detail = output || (failed && exitCode !== null ? `${cmd} (exit ${exitCode})` : cmd);
    return [normalizeEvent({ timestamp: raw.timestamp, event_type: isVerify ? 'verify_run' : 'command_execution', decision: failed ? 'FAIL' : 'PASS', reason_code: reasonCode, reason: detail, duration_ms: durationMs, tool_name: cmd || 'command_execution' }, ctx)];
  }
  if (itemType === 'mcp_tool_call') {
    const errText = typeof item.error === 'string' ? item.error : (item.error?.message || '');
    const failed = String(item.status || '').toLowerCase() === 'failed' || Boolean(errText);
    const isHookDeny = HOOK_DENIAL_TEXT_RE.test(errText) || (failed && HOOK_CODE_TEXT_RE.test(errText));
    return [normalizeEvent({ timestamp: raw.timestamp, event_type: isHookDeny ? 'hook_PreToolUse' : 'mcp_tool', hook_event: isHookDeny ? 'PreToolUse' : null, decision: isHookDeny ? 'deny' : (failed ? 'FAIL' : 'PASS'), reason: errText || item.tool || item.name || '', duration_ms: durationMs, tool_name: item.tool || item.name || null }, ctx)];
  }
  if (itemType === 'error' || item.status === 'failed' || item.status === 'declined' || item.status === 'denied' || item.error) {
    return [normalizeEvent({ timestamp: raw.timestamp, event_type: itemType || 'error', decision: 'FAIL', reason: item.message || item.error?.message || item.error || itemType, duration_ms: durationMs }, ctx)];
  }
  return [];
}

function normalizeEvents(raw, ctx) {
  if (raw.subtype === 'hook_response' || raw.type === 'hook_response') return normalizeHookResponse(raw, ctx);
  if (raw.type === 'system') return [];
  if (raw.type === 'result') {
    const isErr = raw.is_error === true || raw.subtype === 'error_during_execution' || raw.subtype === 'error_max_turns';
    return isErr ? [normalizeEvent({ timestamp: raw.timestamp, event_type: 'claude_result', decision: 'FAIL', reason: extractText(raw.result) || raw.error || raw.subtype, duration_ms: raw.duration_ms }, ctx)] : [];
  }
  if (Array.isArray(raw.message?.content)) return normalizeClaudeMessage(raw, ctx);
  if (CODEX_SKIP_TYPES.has(raw.type)) return [];
  if (raw.type === 'item.completed') return normalizeCodexItem(raw, ctx);
  if (raw.type === 'turn.failed' || (raw.type === 'error' && !raw.event_type)) {
    return [normalizeEvent({ timestamp: raw.timestamp, event_type: raw.type, decision: 'FAIL', reason: raw.error?.message || raw.message || raw.error || raw.type }, ctx)];
  }
  return [normalizeEvent(raw, ctx)];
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
      events.push(...normalizeEvents(parsed, { source, runId }));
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
  return { count, p50_ms: percentile(durs, 0.5), p95_ms: percentile(durs, 0.95), max_ms: count > 0 ? durs[count - 1] : 0, avg_ms: count > 0 ? Math.round(sum / count) : 0 };
}

function analyzeHookDenials(events) {
  const byCode = new Map();
  for (const ev of events) {
    if (!ev.is_hook || !DENY_DECISIONS.has(ev.decision_lower)) continue;
    const code = ev.canonical_code;
    const b = byCode.get(code) || { code, count: 0, eventSet: new Set(), reasonSet: new Set(), examples: [] };
    byCode.set(code, b);
    b.count += 1;
    b.eventSet.add(ev.event_type);
    if (ev.reason_code) b.reasonSet.add(ev.reason_code);
    if (b.examples.length < 3) b.examples.push({ timestamp: ev.timestamp, run_id: ev.run_id, source: ev.source, event_type: ev.event_type, decision: ev.decision, reason_code: ev.reason_code, detail: ev.detail });
  }
  return [...byCode.values()].sort((a, b) => (b.count - a.count) || a.code.localeCompare(b.code))
    .map((b) => ({ code: b.code, count: b.count, events: [...b.eventSet].sort(), reason_codes: [...b.reasonSet].sort(), examples: b.examples }));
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
    const sigTarget = ev.head_sha || (ev.event_type === 'verify_run' ? `dirty:${ev.contract_id || 'tree'}` : (ev.tool_name || ''));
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
  const timed = events.filter((ev) => (ev.event_type === 'verify_run' || ev.event_type === 'mcp_tool') && ev.duration_ms !== null);
  const overall = summarizeLatencies(timed);
  const slowest = [...timed]
    .sort((a, b) => (b.duration_ms - a.duration_ms) || String(a.timestamp || '').localeCompare(String(b.timestamp || '')))
    .slice(0, 5)
    .map((ev) => ({ event_type: ev.event_type, label: ev.reason_code || ev.tool_name || ev.event_type, decision: ev.decision, duration_ms: ev.duration_ms, run_id: ev.run_id, timestamp: ev.timestamp }));
  return {
    ...overall,
    bottleneck_detected: overall.count > 0 && (overall.p95_ms >= BOTTLENECK_P95_MS || overall.max_ms >= BOTTLENECK_MAX_MS),
    by_type: { verify_run: summarizeLatencies(timed.filter((e) => e.event_type === 'verify_run')), mcp_tool: summarizeLatencies(timed.filter((e) => e.event_type === 'mcp_tool')) },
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
    return blocked(`E33_OUT_PATH_FORBIDDEN: sp trace diagnose refuses to write outside repository root (${absRepo}): ${outPath}`, 'E33_OUT_PATH_FORBIDDEN');
  }
  return { ok: true, absOut };
}

function collectTraceFiles(absRepo, runId) {
  if (runId !== null && runId !== undefined) {
    const cleanRun = String(runId).trim();
    if (!cleanRun) return { error: '--run requires a non-empty run ID' };
    const explicitFile = traceFilePath(absRepo, cleanRun);
    if (!fs.existsSync(explicitFile) || !fs.statSync(explicitFile).isFile()) return { error: `Trace file not found for run "${cleanRun}": ${explicitFile}` };
    return { files: [{ runId: cleanRun, file: explicitFile }] };
  }
  const files = [];
  const runsRoot = path.join(absRepo, '.stackpowers', 'runs');
  if (fs.existsSync(runsRoot) && fs.statSync(runsRoot).isDirectory()) {
    for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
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
    ok: true, exitCode: 0, repo: absRepo, run_id: runId || 'all', run_ids: traceFiles.map((t) => t.runId),
    transcript_path: resolvedTranscript, checkpoint_loaded: Boolean(checkpoint), parse_errors: parseErrors,
    hook_denial_hotspots: hookDenialHotspots, premise_traps: premiseTraps,
    verifier_bottlenecks: verifierBottlenecks, scope_and_weakening_events: scopeAndWeakeningEvents,
    recommended_levers: recommendedLevers,
    summary: {
      events_analyzed: events.length, runs_scanned: traceFiles.length, parse_errors: parseErrors,
      denials_total: denialsTotal, e03_loops: premiseTraps.length,
      scope_weakening_events: scopeAndWeakeningEvents.length,
      status: parseErrors > 0 ? 'parse_error' : (needsAttention ? 'attention' : 'clean'),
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
