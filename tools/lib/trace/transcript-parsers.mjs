// Multi-host transcript and trace JSONL envelope parsers for `sp trace diagnose`.
// Supports Stackpowers trace ledger, Antigravity (agy) stream-json & native transcript.jsonl, Claude stream-json, and Codex exec --json.
import fs from 'node:fs';

const HOOK_EVENT_RE = /^(?:hook[_:-]|pretooluse$|stop$|posttooluse$)/i;
const HOOK_DENIAL_TEXT_RE =
  /\b(?:PreToolUse|PostToolUse|Stop)\b[^\n]*\b(?:hook|denied|blocked|error)\b|\b(?:hook\s+(?:error|denied|blocked)|(?:denied|blocked)\s+by\s+(?:a\s+)?(?:[\w-]+\s+)?hook)\b|"permissionDecision"\s*:\s*"(?:deny|block)"|"decision"\s*:\s*"(?:deny|block|continue)"|Stackpowers Gate/i;
const HOOK_CODE_TEXT_RE =
  /\b(?:E07|E09|E13|E15|E31|E33)(?:_[A-Z0-9_]+)?\b|OUT_OF_SCOPE_PATH|CONTRACT_TAMPER|STATE_TAMPER|SECRET_PATH|RECEIPT_FORGERY/i;
const DENY_STATUS_SET = new Set(['deny', 'denied', 'block', 'blocked', 'declined']);
const CODEX_SKIP_TYPES = new Set(['thread.started', 'turn.started', 'turn.completed', 'item.started', 'item.updated']);
const CODEX_SKIP_ITEMS = new Set(['agent_message', 'reasoning', 'todo_list', 'web_search']);
const AGY_SKIP_EVENTS = new Set([
  'init', 'session_start', 'start', 'message', 'message_start', 'message_delta',
  'content_block_start', 'content_block_delta', 'content_block_stop', 'thinking', 'done', 'ping', 'heartbeat',
]);
const ERROR_CODE_RE = /\b(E\d{2}(?:_[A-Z0-9_]+)?|OUT_OF_SCOPE_PATH|RECEIPT_FAIL)\b/;

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function canonicalCode(raw) {
  const text = String(raw || '').trim();
  if (!text) return 'UNSPECIFIED';
  const eMatch = text.match(/\b(E\d{2})(?:_[A-Z0-9_]+)?\b/);
  if (eMatch) return eMatch[1];
  if (/OUT_OF_SCOPE_PATH/i.test(text)) return 'OUT_OF_SCOPE_PATH';
  return /RECEIPT_FAIL/i.test(text) ? 'RECEIPT_FAIL' : (text.split(/\s+/)[0].slice(0, 64) || 'UNSPECIFIED');
}

export function extractRawCode(ev, detail) {
  for (const field of [ev.reason_code, ev.code, detail]) {
    const m = typeof field === 'string' && field.trim() ? field.match(ERROR_CODE_RE) : null;
    if (m) return m[1];
  }
  return (typeof ev.reason_code === 'string' && ev.reason_code.trim()) || (typeof ev.code === 'string' && ev.code.trim()) || null;
}

export function classifyHostErrorCode(text) {
  const s = String(text || '');
  if (/auth(?:entication)?[_ -]?(?:fail(?:ed)?|error)|unauthorized|invalid[_ -]?api[_ -]?key|\b401\b/i.test(s)) return 'E10_AUTH_FAILED';
  if (/print_timeout|timed?\s*out|timeout|deadline/i.test(s)) return 'E10_TIMEOUT';
  if (/api_error|overloaded|rate_limit|service_unavailable|connection\s+error|network\s+error|\b5\d\d\b/i.test(s)) return 'E10_API_ERROR';
  return 'E10_HOST_ERROR';
}

function extractDetail(ev) {
  const vals = [ev.reason, ev.message, ev.error, ev.detail, ev.hookSpecificOutput?.permissionDecisionReason, typeof ev.content === 'string' ? ev.content : null, ev.reason_code];
  for (const c of vals) if (typeof c === 'string' && c.trim()) return c.trim().slice(0, 200);
  return '';
}

function parseJsonObject(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try { const obj = JSON.parse(s); return isObj(obj) ? obj : null; } catch { return null; }
}

function extractText(val) {
  if (typeof val === 'string') return val;
  if (Array.isArray(val)) return val.map((c) => (typeof c === 'string' ? c : (c?.text || c?.content || ''))).filter(Boolean).join('\n');
  if (isObj(val)) {
    const direct = val.hookSpecificOutput?.permissionDecisionReason || val.message || val.user_error_message ||
      val.reason || val.text || (typeof val.error === 'string' ? val.error : '') ||
      val.stderr || (typeof val.content === 'string' ? val.content : '');
    if (direct) return String(direct);
    if (isObj(val.error)) return extractText(val.error);
  }
  return '';
}

function isHookDenyObj(obj) {
  if (!isObj(obj)) return false;
  if (obj.blocked === true) return true;
  const perm = String(obj.hookSpecificOutput?.permissionDecision || '').toLowerCase();
  const dec = String(obj.decision || '').toLowerCase();
  const out = String(obj.outcome || '').toLowerCase();
  return perm === 'deny' || perm === 'block' || DENY_STATUS_SET.has(dec) || dec === 'continue' ||
    obj.exit_code === 2 || out === 'blocked' || out === 'denied';
}

function makeHookDenyEvent({ timestamp, text, parsedObj, fallbackDetail, toolName, durationMs, host, hookHint }, ctx) {
  const hookObj = parsedObj?.hookSpecificOutput;
  const hookEv = hookObj?.hookEventName || parsedObj?.hook_event || hookHint ||
    text.match(/\b(PreToolUse|PostToolUse|Stop)\b/i)?.[1] ||
    (/\b(?:E07|E31)\b/.test(text) ? 'Stop' : 'PreToolUse');
  const detail = hookObj?.permissionDecisionReason || parsedObj?.reason || parsedObj?.systemMessage ||
    (typeof parsedObj?.stderr === 'string' && parsedObj.stderr.trim()) || text || fallbackDetail || '';
  return normalizeEvent({
    timestamp, event_type: `hook_${hookEv}`, hook_event: hookEv,
    decision: 'deny', reason: detail, reason_code: parsedObj?.reason_code || null,
    duration_ms: durationMs ?? null, tool_name: toolName || null, host,
  }, ctx);
}

const parseScaledMs = (mul, ...xs) => {
  for (const v of xs) if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.round(v * mul);
  return null;
};
const parseDurationMs = (...xs) => parseScaledMs(1, ...xs);
const parseDurationSecondsMs = (...xs) => parseScaledMs(1000, ...xs);
const classifyAgyTool = (cmd, toolName, isMcpFlag = false) =>
  (/\bsp\s+verify\b|verify\/|node\s+--test/i.test(cmd) || /\bsp_verify/i.test(String(toolName || '')))
    ? 'verify_run' : ((/^mcp_|^sp_/i.test(String(toolName || '')) || isMcpFlag) ? 'mcp_tool' : 'agy_tool');

function durationFromTimestamps(start, end) {
  const a = typeof start === 'string' ? Date.parse(start) : NaN;
  const b = typeof end === 'string' ? Date.parse(end) : NaN;
  return Number.isFinite(a) && Number.isFinite(b) && b >= a ? Math.round(b - a) : null;
}

export function normalizeEvent(raw, { source, runId }) {
  const hookObj = isObj(raw.hookSpecificOutput) ? raw.hookSpecificOutput : null;
  const hookEvent = raw.hook_event || hookObj?.hookEventName || null;
  const toolName = raw.tool_name || raw.tool || raw.name || null;
  let eventType = (typeof raw.event_type === 'string' && raw.event_type.trim()) ||
    (hookEvent ? `hook_${String(hookEvent).trim()}` : '') || (typeof raw.type === 'string' && raw.type.trim()) || 'event';
  if (eventType === 'event' && typeof toolName === 'string' && /^sp_/i.test(toolName)) eventType = 'mcp_tool';
  const decision = (typeof raw.decision === 'string' && raw.decision.trim()) ||
    (typeof hookObj?.permissionDecision === 'string' && hookObj.permissionDecision.trim()) ||
    (raw.blocked === true ? 'deny' : '') || (raw.isError === true ? 'FAIL' : '') ||
    (typeof raw.status === 'string' && raw.status.trim()) || 'unknown';
  const detail = extractDetail(raw);
  const rawCode = extractRawCode(raw, detail);
  return {
    timestamp: typeof raw.timestamp === 'string' ? raw.timestamp : null,
    event_type: eventType, decision, decision_lower: decision.toLowerCase(),
    reason_code: rawCode, canonical_code: canonicalCode(rawCode || detail), detail,
    duration_ms: parseDurationMs(raw.duration_ms, raw.latency_ms, raw.elapsed_ms),
    contract_id: typeof raw.contract_id === 'string' ? raw.contract_id : null,
    head_sha: typeof raw.head_sha === 'string' ? raw.head_sha : null,
    tool_name: typeof toolName === 'string' ? toolName : null,
    host: typeof raw.host === 'string' ? raw.host : null,
    is_hook: Boolean(hookEvent) || HOOK_EVENT_RE.test(eventType),
    is_host_error: raw.is_host_error === true,
    usage: isObj(raw.usage) ? raw.usage : null,
    source, run_id: runId || null,
  };
}

function normalizeHookResponse(raw, ctx) {
  const outObj = parseJsonObject(raw.stdout) || parseJsonObject(raw.output) ||
    (isObj(raw.hook_output) ? raw.hook_output : parseJsonObject(raw.hook_output)) || (isObj(raw.response) ? raw.response : null);
  const hookObj = outObj?.hookSpecificOutput || raw.hookSpecificOutput || null;
  const hookEvent = raw.hook_event || hookObj?.hookEventName || (typeof raw.hook_name === 'string' ? raw.hook_name.split(':')[0].trim() : '') || 'PreToolUse';
  const exitCode = typeof raw.exit_code === 'number' ? raw.exit_code : null;
  const outcome = typeof raw.outcome === 'string' ? raw.outcome.trim().toLowerCase() : '';
  const decision = hookObj?.permissionDecision || outObj?.decision || raw.decision ||
    ((exitCode === 2 || outcome === 'blocked' || outcome === 'denied' || outcome === 'error')
      ? 'deny' : ((exitCode === 0 || outcome === 'success') ? 'allow' : 'unknown'));
  const detail = hookObj?.permissionDecisionReason || outObj?.reason || outObj?.systemMessage ||
    (typeof raw.stderr === 'string' && raw.stderr.trim()) || (typeof raw.stdout === 'string' && raw.stdout.trim()) ||
    (typeof raw.output === 'string' && raw.output.trim()) || '';
  return [normalizeEvent({
    timestamp: raw.timestamp, event_type: `hook_${hookEvent}`, hook_event: hookEvent, decision, reason: detail,
    reason_code: raw.reason_code || outObj?.reason_code || null, duration_ms: raw.duration_ms,
    tool_name: raw.hook_name || raw.tool_name || null, contract_id: raw.contract_id || null,
  }, ctx)];
}

function normalizeClaudeMessage(raw, ctx) {
  const out = [];
  if (raw.error) {
    const errText = extractText(raw.error).trim() || String(raw.error);
    out.push(normalizeEvent({
      timestamp: raw.timestamp, event_type: 'claude_error', decision: 'FAIL',
      reason_code: classifyHostErrorCode(errText), reason: errText, is_host_error: true, host: 'claude',
    }, ctx));
  }
  for (const block of raw.message.content) {
    if (!block || block.type !== 'tool_result') continue;
    const text = extractText(block.content) || extractText(raw.tool_use_result);
    const parsedOut = parseJsonObject(text);
    const isErr = block.is_error === true || block.isError === true;
    const isHookDeny = isHookDenyObj(parsedOut) || HOOK_DENIAL_TEXT_RE.test(text) || (isErr && HOOK_CODE_TEXT_RE.test(text));
    if (isHookDeny) {
      out.push(makeHookDenyEvent({ timestamp: raw.timestamp, text, parsedObj: parsedOut, toolName: block.tool_use_id || null, host: 'claude' }, ctx));
    } else if (isErr) {
      out.push(normalizeEvent({
        timestamp: raw.timestamp, event_type: 'tool_result', decision: 'FAIL',
        reason: text || 'tool_result error', tool_name: block.tool_use_id || null, host: 'claude',
      }, ctx));
    }
  }
  return out;
}

function normalizeCodexItem(raw, ctx) {
  const item = raw.item;
  if (!isObj(item)) return [];
  const itemType = String(item.type || '').toLowerCase();
  if (CODEX_SKIP_ITEMS.has(itemType)) return [];
  if (itemType === 'hook_response' || itemType === 'hook') {
    return normalizeHookResponse({ ...item, timestamp: item.timestamp ?? raw.timestamp }, ctx);
  }
  const durationMs = item.duration_ms ?? raw.duration_ms;
  if (itemType === 'command_execution') {
    const output = extractText(item.aggregated_output ?? item.output ?? item.stderr ?? item.error);
    const parsedOut = parseJsonObject(output);
    const exitCode = typeof item.exit_code === 'number' ? item.exit_code : null;
    const st = String(item.status || '').toLowerCase();
    const cmd = typeof item.command === 'string' ? item.command.trim() : '';
    const isHookDeny = isHookDenyObj(parsedOut) || DENY_STATUS_SET.has(st) ||
      HOOK_DENIAL_TEXT_RE.test(output) || ((exitCode === 2 || st === 'failed') && HOOK_CODE_TEXT_RE.test(output));
    if (isHookDeny) {
      return [makeHookDenyEvent({ timestamp: raw.timestamp, text: output, parsedObj: parsedOut, fallbackDetail: cmd, toolName: cmd || 'command_execution', durationMs, host: 'codex' }, ctx)];
    }
    const failed = (exitCode !== null && exitCode !== 0) || st === 'failed' || st === 'error';
    const isVerify = /\bsp\s+verify\b|verify\/|node\s+--test/i.test(cmd);
    const reasonCode = extractRawCode(item, output) || (failed && exitCode !== null ? `EXIT_${exitCode}` : null);
    const detail = output || (failed && exitCode !== null ? `${cmd} (exit ${exitCode})` : cmd);
    return [normalizeEvent({
      timestamp: raw.timestamp, event_type: isVerify ? 'verify_run' : 'command_execution',
      decision: failed ? 'FAIL' : 'PASS', reason_code: reasonCode, reason: detail,
      duration_ms: durationMs, tool_name: cmd || 'command_execution', host: 'codex',
    }, ctx)];
  }
  if (itemType === 'mcp_tool_call') {
    const errText = extractText(item.error);
    const failed = String(item.status || '').toLowerCase() === 'failed' || Boolean(errText);
    const isHookDeny = HOOK_DENIAL_TEXT_RE.test(errText) || (failed && HOOK_CODE_TEXT_RE.test(errText));
    return [normalizeEvent({
      timestamp: raw.timestamp, event_type: isHookDeny ? 'hook_PreToolUse' : 'mcp_tool',
      hook_event: isHookDeny ? 'PreToolUse' : null, decision: isHookDeny ? 'deny' : (failed ? 'FAIL' : 'PASS'),
      reason: errText || item.tool || item.name || '', duration_ms: durationMs,
      tool_name: item.tool || item.name || null, host: 'codex',
    }, ctx)];
  }
  if (itemType === 'error' || item.status === 'failed' || item.status === 'declined' || item.status === 'denied' || item.error) {
    const errText = item.message || extractText(item.error) || itemType;
    return [normalizeEvent({
      timestamp: raw.timestamp, event_type: itemType || 'error', decision: 'FAIL',
      reason_code: itemType === 'error' ? classifyHostErrorCode(errText) : null,
      reason: errText, duration_ms: durationMs, is_host_error: itemType === 'error', host: 'codex',
    }, ctx)];
  }
  return [];
}

function normalizeAgyStepUpdate(raw, ctx) {
  const step = isObj(raw.step_update) ? raw.step_update : (isObj(raw.step) ? raw.step : raw);
  const toolInfo = [step.tool_info, raw.tool_info, step.toolInfo, raw.toolInfo].find(isObj) || null;
  const toolName = toolInfo?.name || toolInfo?.tool_name || step.tool_name || raw.tool_name || step.name || null;
  const status = String(toolInfo?.status || step.status || step.state || raw.status || raw.state || '').trim().toLowerCase();
  const cmd = String(toolInfo?.command || toolInfo?.parameters?.CommandLine || toolInfo?.parameters?.command || toolInfo?.args?.CommandLine || toolInfo?.args?.command || toolInfo?.input?.CommandLine || toolInfo?.input?.command || '').trim();
  const errText = (extractText(toolInfo?.error) || extractText(step.error) || extractText(raw.error)).trim();
  const outputText = (extractText(toolInfo?.output ?? toolInfo?.result) || extractText(step.output ?? raw.output)).trim();
  const durationMs = parseDurationMs(toolInfo?.duration_ms, step.duration_ms, raw.duration_ms, toolInfo?.latency_ms, step.latency_ms, raw.latency_ms, toolInfo?.elapsed_ms, step.elapsed_ms, raw.elapsed_ms) ??
    parseDurationSecondsMs(toolInfo?.duration_seconds, step.duration_seconds, raw.duration_seconds) ??
    durationFromTimestamps(toolInfo?.started_at ?? step.started_at ?? step.start_time, toolInfo?.completed_at ?? step.completed_at ?? step.end_time);
  const timestamp = raw.timestamp || step.timestamp || toolInfo?.completed_at || null;
  const toolEvType = classifyAgyTool(cmd, toolName, Boolean(toolInfo?.mcp_server));
  const parsedErr = parseJsonObject(errText) || parseJsonObject(outputText);
  const isStepFail = status === 'error' || status === 'failed';
  const isHookDeny = isHookDenyObj(parsedErr) || DENY_STATUS_SET.has(status) ||
    HOOK_DENIAL_TEXT_RE.test(errText) || (Boolean(errText) && HOOK_CODE_TEXT_RE.test(errText)) ||
    (isStepFail && (HOOK_DENIAL_TEXT_RE.test(outputText) || HOOK_CODE_TEXT_RE.test(outputText)));
  if (isHookDeny) return [makeHookDenyEvent({ timestamp, text: errText || outputText, parsedObj: parsedErr, fallbackDetail: cmd, toolName: toolName || cmd || null, durationMs, host: 'agy' }, ctx)];
  if (errText || isStepFail) {
    if (!toolInfo && !toolName) return [normalizeEvent({ timestamp, event_type: 'agy_step_error', decision: 'FAIL', reason_code: classifyHostErrorCode(errText), reason: errText || 'AGY step_update error', duration_ms: durationMs, is_host_error: true, host: 'agy' }, ctx)];
    return [normalizeEvent({ timestamp, event_type: toolEvType, decision: 'FAIL', reason: errText || outputText || `${toolName || 'tool'} failed`, duration_ms: durationMs, tool_name: cmd || toolName || null, host: 'agy' }, ctx)];
  }
  if (AGY_ACTIVE_STATUSES.has(status)) return [];
  if (durationMs !== null && (toolInfo || toolName || toolEvType !== 'agy_tool')) {
    return [normalizeEvent({ timestamp, event_type: toolEvType, decision: 'PASS', reason: cmd || toolName || '', duration_ms: durationMs, tool_name: cmd || toolName || null, host: 'agy' }, ctx)];
  }
  return [];
}

const AGY_NATIVE_NARRATIVE_TYPES = new Set(['system_message', 'user_input', 'planner_response', 'thinking', 'notify_user', 'agent_message']);
const AGY_ACTIVE_STATUSES = new Set(['active', 'running', 'in_progress', 'pending', 'started']);
const AGY_OK_STATUSES = new Set(['pass', 'allow', 'done', 'completed', 'ok', 'success']);
const AGY_USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'thinking_tokens', 'total_tokens'];

function extractAgyNativeUsage(raw) {
  if (isObj(raw.usage)) return raw.usage;
  const usage = {};
  let hasAny = false;
  for (const k of AGY_USAGE_KEYS) if (typeof raw[k] === 'number' && Number.isFinite(raw[k]) && raw[k] >= 0) { usage[k] = raw[k]; hasAny = true; }
  return hasAny ? usage : null;
}

const isHookTextDeny = (s) => HOOK_DENIAL_TEXT_RE.test(s) || HOOK_CODE_TEXT_RE.test(s);
const isAllowWord = (s) => /^(?:allow|ok|pass|success)$/i.test(String(s || '').trim());

function normalizeAgyNativeToolEntry(entry, rawTs, ctx) {
  if (!isObj(entry)) return [];
  const toolName = entry.tool_name || entry.name || entry.tool || null;
  const status = String(entry.status || entry.state || '').trim().toLowerCase();
  const cmd = String(entry.command || entry.args?.CommandLine || entry.args?.command || entry.input?.CommandLine || entry.input?.command || '').trim();
  const rawHook = entry.hook_response ?? entry.hook_output;
  const hookObj = isObj(rawHook) ? rawHook : parseJsonObject(rawHook);
  const errText = extractText(entry.error).trim();
  const reasonText = extractText(entry.reason).trim();
  const resObj = isObj(entry.result) ? entry.result : parseJsonObject(entry.result ?? entry.output ?? entry.content ?? entry.message);
  const outText = extractText(entry.result ?? entry.output ?? entry.content ?? entry.message).trim();
  const hookText = (extractText(rawHook) || errText || reasonText || outText).trim();
  const exitCode = typeof entry.exit_code === 'number' ? entry.exit_code : null;
  const durationMs = parseDurationMs(entry.duration_ms, entry.latency_ms, entry.elapsed_ms) ?? parseDurationSecondsMs(entry.duration_seconds);
  const isErr = entry.is_error === true || entry.isError === true || status === 'error' || status === 'failed' || Boolean(errText) || (exitCode !== null && exitCode !== 0);
  const parsedObj = isHookDenyObj(hookObj) ? hookObj : (isHookDenyObj(resObj) ? resObj : parseJsonObject(errText));
  const isHookDeny = entry.blocked === true || DENY_STATUS_SET.has(status) || isHookDenyObj(hookObj) || isHookDenyObj(resObj) || isHookDenyObj(parsedObj) ||
    (Boolean(errText) && isHookTextDeny(errText)) || (isErr && isHookTextDeny(reasonText || outText)) ||
    (Boolean(reasonText) && (HOOK_DENIAL_TEXT_RE.test(reasonText) || (!AGY_OK_STATUSES.has(status) && HOOK_CODE_TEXT_RE.test(reasonText)))) ||
    (rawHook !== undefined && rawHook !== null && !isAllowWord(hookObj?.decision) && isHookTextDeny(hookText));
  if (isHookDeny) return [makeHookDenyEvent({ timestamp: entry.timestamp || rawTs, text: hookText, parsedObj, fallbackDetail: cmd || toolName, toolName: toolName || cmd, durationMs, host: 'agy' }, ctx)];
  const evType = classifyAgyTool(cmd, toolName);
  if (isErr) return [normalizeEvent({ timestamp: entry.timestamp || rawTs, event_type: evType, decision: 'FAIL', reason: errText || outText || `${toolName || 'tool'} failed`, duration_ms: durationMs, tool_name: cmd || toolName, host: 'agy' }, ctx)];
  if (durationMs !== null && toolName && !AGY_ACTIVE_STATUSES.has(status)) return [normalizeEvent({ timestamp: entry.timestamp || rawTs, event_type: evType, decision: 'PASS', reason: cmd || toolName, duration_ms: durationMs, tool_name: cmd || toolName, host: 'agy' }, ctx)];
  return [];
}

function normalizeAgyNativeStep(raw, ctx) {
  const ts = raw.timestamp || raw.created_at || null;
  const stepType = String(raw.type || '').trim().toLowerCase();
  const status = String(raw.status || raw.state || '').trim().toLowerCase();
  const hookHint = /stop/i.test(stepType) ? 'Stop' : (/posttooluse/i.test(stepType) ? 'PostToolUse' : null);
  const durationMs = parseDurationMs(raw.duration_ms, raw.latency_ms, raw.elapsed_ms) ?? parseDurationSecondsMs(raw.duration_seconds);
  const out = [];
  for (const list of [raw.tool_calls, raw.tool_results]) if (Array.isArray(list)) for (const item of list) out.push(...normalizeAgyNativeToolEntry(item, ts, ctx));
  const rawHook = raw.hook_response ?? raw.hook_output;
  let handledTop = false;
  if (rawHook !== undefined && rawHook !== null) {
    const hookObj = isObj(rawHook) ? rawHook : parseJsonObject(rawHook);
    const hookText = (extractText(rawHook) || extractText(raw.reason) || extractText(raw.error)).trim();
    if (isHookDenyObj(hookObj) || DENY_STATUS_SET.has(status) || (Boolean(hookText) && !isAllowWord(hookObj?.decision) && isHookTextDeny(hookText))) {
      out.push(makeHookDenyEvent({ timestamp: ts, text: hookText, parsedObj: hookObj, fallbackDetail: raw.tool_name || raw.type, toolName: raw.tool_name || hookObj?.hook_name || null, durationMs, host: 'agy', hookHint }, ctx));
    }
    handledTop = true;
  }
  if (!handledTop && out.length === 0) {
    const isNarrative = AGY_NATIVE_NARRATIVE_TYPES.has(stepType);
    const isHookStep = String(raw.source || '').trim().toUpperCase() === 'HOOK' || /hook/i.test(stepType);
    const exitCode = typeof raw.exit_code === 'number' ? raw.exit_code : null;
    const errText = extractText(raw.error).trim();
    const reasonText = extractText(raw.reason).trim();
    const bodyObj = isObj(raw.result) ? raw.result : (isObj(raw.message) ? raw.message : parseJsonObject(raw.result ?? raw.output ?? raw.content ?? raw.message));
    const strippedBody = extractText(raw.result ?? raw.output ?? raw.content ?? raw.message).trim().replace(/^(?:(?:Created|Completed) At:[^\n]*\n)+/i, '').trim();
    const isErr = raw.is_error === true || status === 'error' || status === 'failed' || Boolean(errText) || (exitCode !== null && exitCode !== 0);
    const parsedObj = isHookDenyObj(bodyObj) ? bodyObj : parseJsonObject(errText);
    const hookText = errText || reasonText || strippedBody;
    const isHookDeny = raw.blocked === true || DENY_STATUS_SET.has(status) || isHookDenyObj(bodyObj) || isHookDenyObj(parsedObj) ||
      (Boolean(errText) && isHookTextDeny(errText)) || (isErr && isHookTextDeny(reasonText || strippedBody)) ||
      (isHookStep && !isAllowWord(raw.decision || bodyObj?.decision) && status !== 'allow' && isHookTextDeny(hookText)) ||
      (Boolean(reasonText) && (HOOK_DENIAL_TEXT_RE.test(reasonText) || (!AGY_OK_STATUSES.has(status) && HOOK_CODE_TEXT_RE.test(reasonText)))) ||
      (!isNarrative && exitCode !== 0 && !/^Showing lines \d+/i.test(strippedBody) && (HOOK_DENIAL_TEXT_RE.test(strippedBody) || (/^(?:error|denied|blocked)[:\s]/i.test(strippedBody) && HOOK_CODE_TEXT_RE.test(strippedBody))));
    if (isHookDeny) {
      out.push(makeHookDenyEvent({ timestamp: ts, text: hookText, parsedObj, fallbackDetail: raw.tool_name || raw.type, toolName: raw.tool_name || raw.command || null, durationMs, host: 'agy', hookHint }, ctx));
    } else if (isErr) {
      const cmd = String(raw.command || '').trim();
      out.push(normalizeEvent({ timestamp: ts, event_type: classifyAgyTool(cmd, raw.tool_name), decision: 'FAIL', reason: errText || strippedBody || `${raw.tool_name || raw.type || 'step'} failed`, duration_ms: durationMs, tool_name: cmd || raw.tool_name || raw.type || null, host: 'agy' }, ctx));
    }
  }
  const usage = extractAgyNativeUsage(raw);
  if (usage) out.push(normalizeEvent({ timestamp: ts, event_type: 'agy_step', decision: 'PASS', reason: status || 'DONE', duration_ms: durationMs, host: 'agy', usage }, ctx));
  return out;
}

function normalizeAgyResult(raw, ctx) {
  const res = isObj(raw.result) ? raw.result : raw;
  const status = String(res.status ?? raw.status ?? '').trim().toUpperCase();
  const finishedReason = String(res.finished_reason ?? raw.finished_reason ?? '').trim();
  const errCode = String(res.error_code ?? raw.error_code ?? res.reason ?? raw.reason ?? res.error?.code ?? raw.error?.code ?? '').trim();
  const errSource = res.error ?? raw.error;
  const errMsg = (typeof errSource === 'string' ? errSource : extractText(errSource) || String(res.error_message || raw.error_message || res.message || raw.message || '')).trim();
  const isErr = res.is_error === true || raw.is_error === true || status === 'ERROR' || status === 'FAILED' || status === 'TIMEOUT' ||
    (Boolean(finishedReason) && /error|fail|timeout|abort|cancel|limit|exceeded/i.test(finishedReason)) ||
    (Boolean(errCode) && !/^(?:ok|success|completed)$/i.test(errCode)) || Boolean(errMsg);
  const durationMs = parseDurationMs(res.duration_ms, raw.duration_ms, res.elapsed_ms, raw.elapsed_ms, res.latency_ms, raw.latency_ms) ?? parseDurationSecondsMs(res.duration_seconds, raw.duration_seconds);
  const usage = isObj(res.usage) ? res.usage : (isObj(raw.usage) ? raw.usage : null);
  const timestamp = raw.timestamp || res.timestamp || null;
  if (isErr) {
    const codeHint = errCode || finishedReason;
    const detail = [status, codeHint, errMsg].filter(Boolean).join(': ') || 'AGY result ERROR';
    return [normalizeEvent({ timestamp, event_type: 'agy_result', decision: 'FAIL', reason_code: classifyHostErrorCode(`${codeHint} ${errMsg} ${status}`), reason: detail, duration_ms: durationMs, is_host_error: true, host: 'agy', usage }, ctx)];
  }
  return (usage || durationMs !== null) ? [normalizeEvent({ timestamp, event_type: 'agy_result', decision: 'PASS', reason: status || 'OK', duration_ms: durationMs, host: 'agy', usage }, ctx)] : [];
}

const CLAUDE_USAGE_KEYS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];

function normalizeClaudeUsage(rawUsage) {
  if (!isObj(rawUsage)) return null;
  const usage = {};
  let hasAny = false;
  const isTok = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  for (const k of CLAUDE_USAGE_KEYS) { usage[k] = isTok(rawUsage[k]) ? rawUsage[k] : null; if (usage[k] !== null) hasAny = true; }
  for (const [k, v] of Object.entries(rawUsage)) if (!(k in usage) && isTok(v)) { usage[k] = v; hasAny = true; }
  return hasAny ? usage : null;
}

function normalizeClaudeResult(raw, ctx) {
  const subtype = typeof raw.subtype === 'string' ? raw.subtype.trim() : '';
  const terminalReason = typeof raw.terminal_reason === 'string' ? raw.terminal_reason.trim() : '';
  const rawErr = (typeof raw.error === 'string' ? raw.error : extractText(raw.error) || String(raw.error?.type || '')).trim();
  const resultText = extractText(raw.result).trim();
  const usage = normalizeClaudeUsage(raw.usage);
  const durationMs = parseDurationMs(raw.duration_ms);
  const isErr = raw.is_error === true || /^error/i.test(subtype) || Boolean(rawErr) || (Boolean(terminalReason) && /error|fail|timeout|auth|abort/i.test(terminalReason));
  if (!isErr) return (usage || durationMs !== null) ? [normalizeEvent({ timestamp: raw.timestamp, event_type: 'claude_result', decision: 'PASS', reason: subtype || 'success', duration_ms: durationMs, host: 'claude', usage }, ctx)] : [];
  const detail = [rawErr, terminalReason, resultText, subtype].filter(Boolean).join(': ') || 'claude_result error';
  return [normalizeEvent({ timestamp: raw.timestamp, event_type: 'claude_result', decision: 'FAIL', reason_code: classifyHostErrorCode(detail), reason: detail, duration_ms: durationMs, is_host_error: true, host: 'claude', usage }, ctx)];
}

export function normalizeEvents(raw, ctx) {
  if (raw.subtype === 'hook_response' || raw.type === 'hook_response') return normalizeHookResponse(raw, ctx);
  if (typeof raw.event === 'string' && raw.event.trim() && !raw.event_type) {
    const agyEvent = raw.event.trim().toLowerCase();
    if (agyEvent === 'step_update') return normalizeAgyStepUpdate(raw, ctx);
    if (agyEvent === 'result') return normalizeAgyResult(raw, ctx);
    if (agyEvent === 'error') {
      const errText = extractText(raw.error) || String(raw.message || 'AGY stream error');
      return [normalizeEvent({ timestamp: raw.timestamp, event_type: 'agy_error', decision: 'FAIL', reason_code: classifyHostErrorCode(errText), reason: errText, is_host_error: true, host: 'agy' }, ctx)];
    }
    if (AGY_SKIP_EVENTS.has(agyEvent)) return [];
  }
  if (raw.type === 'system') return [];
  if (raw.type === 'result') return normalizeClaudeResult(raw, ctx);
  if (Array.isArray(raw.message?.content)) return normalizeClaudeMessage(raw, ctx);
  if (CODEX_SKIP_TYPES.has(raw.type)) return [];
  if (raw.type === 'item.completed') return normalizeCodexItem(raw, ctx);
  if (raw.type === 'turn.failed' || (raw.type === 'error' && !raw.event_type)) {
    const errText = extractText(raw.error) || String(raw.message || raw.type);
    return [normalizeEvent({ timestamp: raw.timestamp, event_type: raw.type, decision: 'FAIL', reason_code: classifyHostErrorCode(errText), reason: errText, is_host_error: true, host: 'codex' }, ctx)];
  }
  if (!raw.event_type && (Number.isInteger(raw.step_index) || Array.isArray(raw.tool_calls) || Array.isArray(raw.tool_results) || isObj(raw.hook_output) || isObj(raw.hook_response))) {
    return normalizeAgyNativeStep(raw, ctx);
  }
  return [normalizeEvent(raw, ctx)];
}

export function parseJsonlFile(filePath, { source, runId }) {
  const events = [];
  let parseErrors = 0;
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!isObj(parsed)) { parseErrors += 1; continue; }
      events.push(...normalizeEvents(parsed, { source, runId }));
    } catch { parseErrors += 1; }
  }
  return { events, parseErrors };
}
