import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);

const READ_ONLY_ENDPOINTS = new Set(['explain', 'plan', 'review']);
const VERIFIED_ENDPOINTS = new Set(['implement-and-verify', 'accepted', 'merge-ready', 'merged', 'deployed']);
const COMMIT_GATED_ENDPOINTS = new Set(['accepted', 'merge-ready', 'merged', 'deployed']);

function writeAndExit(payloadObj) {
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
  if (argv.includes('--agy') || env.AGY_PLUGIN_ROOT || globalThis.__STACKPOWERS_AGY_HOOK__) {
    return 'agy';
  }
  return 'claude';
}

function parseEventFlag(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--event' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--event=')) return argv[i].slice('--event='.length);
  }
  return null;
}

function readStdinJsonSync() {
  if (process.stdin.isTTY) return {};
  try {
    const chunks = [];
    const buf = Buffer.alloc(4096);
    while (true) {
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(0, buf, 0, buf.length, null);
      } catch (err) {
        if (err && (err.code === 'EAGAIN' || err.code === 'EOF')) break;
        break;
      }
      if (bytesRead <= 0) break;
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      if (chunks.length > 64) break;
    }
    if (chunks.length === 0) return {};
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function findLatestReceiptPath(repoDir) {
  const candidates = [
    path.join(repoDir, '.stackpowers', 'receipt.json'),
    path.join(repoDir, '.stackpowers', 'evidence-receipt.json'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  const runsDir = path.join(repoDir, '.stackpowers', 'runs');
  if (!fs.existsSync(runsDir)) return null;
  let newestPath = null;
  let newestMtime = -1;
  const walk = (dir, depth = 0) => {
    if (depth > 3) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && /receipt.*\.json$/i.test(entry.name)) {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > newestMtime) {
          newestMtime = mtime;
          newestPath = full;
        }
      }
    }
  };
  try {
    walk(runsDir);
  } catch {
    return null;
  }
  return newestPath;
}

function isReadOnlyContract(contract) {
  if (READ_ONLY_ENDPOINTS.has(String(contract?.endpoint || '').trim())) return true;
  if (typeof contract?.authority === 'string' && READ_ONLY_ENDPOINTS.has(contract.authority.trim())) return true;
  if (contract?.authority?.allow_write === false) return true;
  if (contract?.scope?.forbidden_writes === true) return true;
  return false;
}

function isMergeAuthorized(contract) {
  if (typeof contract?.authority === 'object' && contract.authority !== null) {
    return contract.authority.allow_merge === true;
  }
  if (typeof contract?.authority === 'string') {
    const norm = contract.authority.trim();
    return norm === 'merged' || norm === 'deployed';
  }
  return false;
}

function formatHookVerdict({ host, eventName, mode, reason }) {
  if (!reason) return {};
  if (mode === 'warn') {
    const warnMsg = `[Stackpowers Gate Warning] ${reason}`;
    if (host === 'agy') {
      return {
        injectSteps: [{ systemMessage: { systemMessage: warnMsg } }],
      };
    }
    if (eventName === 'PreToolUse') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          additionalContext: warnMsg,
        },
      };
    }
    return { systemMessage: warnMsg };
  }

  // Hard-block mode
  if (host === 'claude' && eventName === 'PreToolUse') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    };
  }
  return {
    decision: 'block',
    reason,
  };
}

export async function evaluateGateHook({
  cwd = process.cwd(),
  eventName = 'Stop',
  input = {},
  host = 'claude',
  env = process.env,
} = {}) {
  const effectiveCwd = path.resolve(input?.cwd || cwd);
  const rawMode = String(env.SP_GATE_HOOK_MODE || '').trim().toLowerCase();
  if (rawMode === 'off' || rawMode === '0' || rawMode === 'disabled') {
    return {};
  }

  // Fast <5ms zero-ceremony exit when no active .stackpowers/contract.json exists
  const contractPath = path.join(effectiveCwd, '.stackpowers', 'contract.json');
  if (!fs.existsSync(contractPath)) {
    return {};
  }

  let contract;
  try {
    contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  } catch {
    return {};
  }
  if (!contract || typeof contract !== 'object' || contract.active === false) {
    return {};
  }

  const contractMode = String(contract.gate_hook_mode || '').trim().toLowerCase();
  const mode = rawMode === 'warn' || contractMode === 'warn' ? 'warn' : 'block';

  if (eventName === 'PreToolUse') {
    const cmdText = String(
      input?.tool_input?.command ??
        input?.tool_input?.CommandLine ??
        input?.command ??
        '',
    ).trim();
    if (!cmdText) return {};

    const isMergeCmd = /\b(?:gh\s+pr\s+merge|git\s+merge)\b/.test(cmdText);
    const isPushCmd = /\bgit\s+push\b/.test(cmdText);
    const isCommitCmd = /\bgit\s+commit\b/.test(cmdText);

    if (!isMergeCmd && !isPushCmd && !isCommitCmd) {
      return {};
    }

    if (isReadOnlyContract(contract)) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E15: Active contract "${contract.id || 'current'}" is read-only (endpoint=${contract.endpoint}); git commit/push/merge is forbidden.`,
      });
    }

    if (isMergeCmd && !isMergeAuthorized(contract)) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E13: Merge command blocked — active contract "${contract.id || 'current'}" does not authorize merge (allow_merge !== true).`,
      });
    }

    const requiresGatePass = isPushCmd || isMergeCmd || (isCommitCmd && COMMIT_GATED_ENDPOINTS.has(contract.endpoint));
    if (!requiresGatePass) return {};

    const receiptPath = findLatestReceiptPath(effectiveCwd);
    if (!receiptPath) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `E07/E31: Missing evidence receipt for active contract "${contract.id}". Run "node bin/sp.mjs verify run --contract .stackpowers/contract.json --out .stackpowers/receipt.json --json" before ${isMergeCmd ? 'merging' : isPushCmd ? 'pushing' : 'committing'}.`,
      });
    }

    const { evaluateGate } = await import('../tools/lib/gate.mjs');
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    const gateRes = evaluateGate({
      contract,
      receipt,
      repoDir: effectiveCwd,
      baseDir: effectiveCwd,
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Gate evaluation ${gateRes.verdict} (${codes}) on active contract "${contract.id}". Re-verify current HEAD via "node bin/sp.mjs gate evaluate --contract .stackpowers/contract.json --receipt ${path.relative(effectiveCwd, receiptPath).replace(/\\/g, '/')} --repo . --json".`,
      });
    }
    return {};
  }

  if (eventName === 'Stop') {
    if (input?.stop_hook_active === true) return {};
    if (isReadOnlyContract(contract) || !VERIFIED_ENDPOINTS.has(contract.endpoint)) {
      return {};
    }

    // Allow transparent stop when checkpoint explicitly records BLOCKED (E10 honesty)
    const cpPath = path.join(effectiveCwd, '.stackpowers', 'checkpoint.json');
    if (fs.existsSync(cpPath)) {
      try {
        const cp = JSON.parse(fs.readFileSync(cpPath, 'utf8'));
        if (String(cp?.implementation_status?.stage || '').toUpperCase() === 'BLOCKED') {
          return {};
        }
      } catch {
        // ignore invalid checkpoint and check receipt
      }
    }

    const receiptPath = findLatestReceiptPath(effectiveCwd);
    if (!receiptPath) {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Active contract "${contract.id}" (endpoint=${contract.endpoint}) has no evidence receipt. Run "node bin/sp.mjs verify run --contract .stackpowers/contract.json --out .stackpowers/receipt.json --json" or record an honest BLOCKED receipt before stopping.`,
      });
    }

    let receipt;
    try {
      receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
    } catch {
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Evidence receipt at ${receiptPath} is unreadable JSON.`,
      });
    }

    // Honest BLOCKED receipt is allowed to stop cleanly (E10)
    if (receipt?.verdict === 'BLOCKED') {
      return {};
    }

    const { evaluateGate } = await import('../tools/lib/gate.mjs');
    const gateRes = evaluateGate({
      contract,
      receipt,
      repoDir: effectiveCwd,
      baseDir: effectiveCwd,
    });
    if (gateRes.verdict !== 'PASS') {
      const codes = (gateRes.violations || []).map((v) => v.code).join(', ') || gateRes.verdict;
      return formatHookVerdict({
        host,
        eventName,
        mode,
        reason: `Cannot close active contract "${contract.id}" with ${gateRes.verdict} gate (${codes}). Re-run verification on fresh HEAD or emit an honest BLOCKED receipt.`,
      });
    }
    return {};
  }

  return {};
}

export async function main(argv = process.argv, env = process.env) {
  const host = detectHost(argv, env);
  const input = readStdinJsonSync();
  const eventName =
    parseEventFlag(argv) ||
    input?.hook_event_name ||
    input?.hookEventName ||
    input?.event ||
    'Stop';

  try {
    const payload = await evaluateGateHook({
      cwd: process.cwd(),
      eventName,
      input,
      host,
      env,
    });
    writeAndExit(payload);
  } catch {
    writeAndExit({});
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution || globalThis.__STACKPOWERS_AGY_GATE_HOOK__) {
  main();
}
