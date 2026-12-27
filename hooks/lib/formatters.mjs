import { isReadOnlyContract } from '../../tools/lib/authority.mjs';
import { appendTraceEvent } from '../../tools/lib/trace-ledger.mjs';

export const NON_CONTINUABLE_STOP_REASONS = new Set([
  'ERROR',
  'USER_CANCELED',
  'USER_CANCELLED',
  'MAX_INVOCATIONS',
  'MAX_FORCED_INVOCATIONS',
  'MAX_TOKEN_BUDGET_EXCEEDED',
  'TERMINAL_STEP_TYPE',
  'TERMINAL_CUSTOM_HOOK',
]);

export function shouldBypassStopGate(host, input) {
  if (input?.stop_hook_active === true || input?.continuationActive === true) return true;
  if (host === 'agy') {
    if (input?.fullyIdle === false) return true;
    if (typeof input?.error === 'string' && input.error.trim().length > 0) return true;
  }
  if (typeof input?.terminationReason === 'string' && input.terminationReason.trim()) {
    const normReason = input.terminationReason.trim().toUpperCase().replace(/^EXECUTOR_TERMINATION_REASON_/, '');
    if (NON_CONTINUABLE_STOP_REASONS.has(normReason)) return true;
  }
  return false;
}

export function writeAndExit(payloadObj) {
  const text = `${JSON.stringify(payloadObj)}\n`;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(0);
  };
  process.stdout.on('error', () => finish());
  const timer = setTimeout(finish, 150);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    process.stdout.write(text, () => {
      clearTimeout(timer);
      finish();
    });
  } catch {
    clearTimeout(timer);
    finish();
  }
}

export function detectHost(argv = process.argv, env = process.env) {
  if (argv.includes('--claude')) return 'claude';
  if (argv.includes('--codex')) return 'codex';
  if (argv.includes('--opencode')) return 'opencode';
  if (argv.includes('--agy')) return 'agy';
  if (env.OPENCODE_PLUGIN_ROOT) return 'opencode';
  if (env.AGY_PLUGIN_ROOT || globalThis.__STACKPOWERS_AGY_HOOK__) return 'agy';
  return 'claude';
}

export function parseEventFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--event=')) return argv[i].slice('--event='.length);
  }
  return null;
}

export function formatAllowVerdict(host, eventName) {
  if (host === 'agy' && (eventName === 'PreToolUse' || eventName === 'Stop')) {
    return { decision: 'allow' };
  }
  return {};
}

export const HOOK_TRACE_META = Symbol.for('stackpowers.hookTraceMeta');

export function getVerdictTraceMeta(verdict) {
  return verdict && typeof verdict === 'object' ? (verdict[HOOK_TRACE_META] ?? null) : null;
}

export function recordHookTrace({ host, eventName, mode, reason, repoRoot = null, contract = null }) {
  const reasonText = String(reason || '');
  const codeMatch =
    reasonText.match(/\b(E\d{2}(?:_[A-Z0-9_]+)?)\b/) ||
    reasonText.match(/\b(RECEIPT_FAIL|OUT_OF_SCOPE_PATH)\b/);
  const event = {
    host: host || 'hook',
    event_type: `hook_${eventName || 'event'}`,
    decision: mode === 'warn' ? 'warn' : 'deny',
    reason_code: codeMatch ? codeMatch[1] : null,
    contract_id: contract?.id || null,
    contract_rev: Number.isInteger(contract?.revision) ? contract.revision : null,
  };
  if (!repoRoot) {
    return { written: false, skipped: true, reason: 'no-repo', readOnly: false, event };
  }
  // E15 read-only invariant: never create or mutate `.stackpowers/` inside a
  // read-only contracted repo; expose trace metadata transparently in-memory.
  if (contract && isReadOnlyContract(contract)) {
    return { written: false, skipped: true, reason: 'read-only-contract', readOnly: true, event };
  }
  const res = appendTraceEvent(repoRoot, event);
  return {
    written: Boolean(res?.written),
    skipped: !res?.written,
    reason: res?.written ? 'written' : (res?.reason || 'write-skipped'),
    readOnly: false,
    ...(res?.path ? { path: res.path } : {}),
    event: res?.record || event,
  };
}

function attachTraceMeta(payload, traceMeta) {
  if (payload && typeof payload === 'object' && traceMeta) {
    Object.defineProperty(payload, HOOK_TRACE_META, {
      value: traceMeta,
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  return payload;
}

export function formatHookVerdict({ host, eventName, mode, reason, repoRoot = null, contract = null }) {
  if (!reason) return formatAllowVerdict(host, eventName);
  const traceMeta = recordHookTrace({ host, eventName, mode, reason, repoRoot, contract });
  if (mode === 'warn') {
    const warnMsg = `[Stackpowers Gate Warning] ${reason}`;
    if (host === 'opencode') {
      return attachTraceMeta({ blocked: false, warning: warnMsg }, traceMeta);
    }
    if (host === 'agy') {
      if (eventName === 'PreToolUse' || eventName === 'Stop') {
        // Antigravity delegates to native policy on allow; auto_approve would grant.
        return attachTraceMeta({ decision: 'allow', reason: warnMsg }, traceMeta);
      }
      return attachTraceMeta({ decision: '', reason: warnMsg }, traceMeta);
    }
    if (eventName === 'PreToolUse') {
      return attachTraceMeta({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: warnMsg,
        },
      }, traceMeta);
    }
    return attachTraceMeta({ systemMessage: warnMsg }, traceMeta);
  }

  // Hard-block mode
  if (host === 'opencode') {
    return attachTraceMeta({ allow: false, blocked: true, reason }, traceMeta);
  }
  if (host === 'agy') {
    if (eventName === 'PreToolUse') {
      return attachTraceMeta({ decision: 'deny', reason }, traceMeta);
    }
    if (eventName === 'Stop') {
      return attachTraceMeta({ decision: 'continue', reason }, traceMeta);
    }
    return attachTraceMeta(formatAllowVerdict(host, eventName), traceMeta);
  }
  if ((host === 'claude' || host === 'codex') && eventName === 'PreToolUse') {
    return attachTraceMeta({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    }, traceMeta);
  }
  return attachTraceMeta({
    decision: 'block',
    reason,
  }, traceMeta);
}

export async function readHookInput() {
  if (process.stdin.isTTY) return null;
  try {
    let raw = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) raw += chunk;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
