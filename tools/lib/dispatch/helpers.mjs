import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PACKAGE_ROOT = path.resolve(__dirname, '..', '..', '..');

export const ALLOWED_HARNESSES = new Set(['opencode', 'codex', 'claude', 'agy', 'mock']);
export const IMPLEMENTED_CLI_HARNESSES = new Set(['opencode', 'codex', 'claude', 'agy', 'mock']);
export const ALLOWED_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const ALLOWED_EFFORTS_BY_HARNESS = {
  claude: new Set(['low', 'medium', 'high', 'xhigh', 'max']),
  agy: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  codex: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  opencode: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
  mock: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']),
};

export function getAllowedEffortsForHarness(harness) {
  return ALLOWED_EFFORTS_BY_HARNESS[String(harness || '').trim().toLowerCase()] || ALLOWED_EFFORTS;
}

export function serializeOutputSchema(schema) {
  if (!schema) return null;
  if (isPlainObject(schema)) {
    return JSON.stringify(schema);
  }
  if (isNonEmptyString(schema)) {
    try {
      const parsed = JSON.parse(schema);
      if (isPlainObject(parsed)) return JSON.stringify(parsed);
    } catch {
      return null;
    }
  }
  return null;
}
export const SAFE_FLAG_VALUE_RE = /^[A-Za-z0-9._:/@#=-]+$/;
export const FORBIDDEN_SECRET_KEY_RE = /^(?:api[_-]?key|secret|token|password|headers|authorization|auth[_-]?header|bearer)$/i;
export const INFRA_ERROR_RE = /provider\.transport|provider\.quota|rate[_ -]?limit|429|502|503|504|ECONNREFUSED|ETIMEDOUT|overloaded|out of credits/i;
export const TELEMETRY_UNAVAILABLE = 'unavailable';
export const RAW_FINAL_MESSAGE_MAX_CHARS = 256 * 1024;
export const MAX_STDOUT_BUF_CHARS = 256 * 1024;
export const MAX_STDERR_BUF_CHARS = 64 * 1024;

export const activeSignalHandlers = new Set();
export const dispatchParentSignal = () => {
  for (const handler of [...activeSignalHandlers]) {
    try {
      handler();
    } catch {
      // ignore handler errors during parent signal shutdown
    }
  }
};

export function registerSignalHandler(handler) {
  if (activeSignalHandlers.size === 0) {
    process.on('SIGINT', dispatchParentSignal);
    process.on('SIGTERM', dispatchParentSignal);
  }
  activeSignalHandlers.add(handler);
}

export function unregisterSignalHandler(handler) {
  activeSignalHandlers.delete(handler);
  if (activeSignalHandlers.size === 0) {
    process.removeListener('SIGINT', dispatchParentSignal);
    process.removeListener('SIGTERM', dispatchParentSignal);
  }
}

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function toStrictPositiveOrUnavailable(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  return TELEMETRY_UNAVAILABLE;
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        shell: false,
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // Process may have already exited
  }
}
