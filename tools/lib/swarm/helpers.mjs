import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sanitizeSecrets } from '../store-lock.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PACKAGE_CLI_PATH = path.resolve(__dirname, '..', '..', '..', 'bin', 'sp.mjs');

export function resolveSpCliCommand() {
  if (isNonEmptyString(process.env.STACKPOWERS_CLI)) {
    const raw = process.env.STACKPOWERS_CLI.trim();
    if (/^(?:node(?:\.exe)?|"[^"]*node(?:\.exe)?")\s+/i.test(raw)) {
      return raw;
    }
    const unquoted =
      (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))
        ? raw.slice(1, -1)
        : raw;
    if (/\.(?:m?js|cjs)$/i.test(unquoted)) {
      return `node ${JSON.stringify(unquoted)}`;
    }
    if (/\s/.test(unquoted) && raw === unquoted) {
      return JSON.stringify(unquoted);
    }
    return raw;
  }
  return `node ${JSON.stringify(PACKAGE_CLI_PATH)}`;
}

export const TASK_ID_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
export const SATISFIED_STATES = new Set(['ACCEPTED', 'MERGE_READY', 'MERGED']);
export const ACTIVE_BRANCH_STATES = new Set(['RUNNING', 'VERIFYING', 'NEEDS_FIX', 'ACCEPTED', 'MERGE_READY']);

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function runGit(repoDir, args, timeout = 15000) {
  try {
    const stdout = execFileSync('git', ['-C', path.resolve(repoDir), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      shell: false,
    });
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || '').trim() || err.message,
    };
  }
}

export function validateTaskIdSlug(taskId) {
  if (!isNonEmptyString(taskId)) {
    return { ok: false, error: 'Task id must be a non-empty string' };
  }
  const trimmed = taskId.trim();
  if (!TASK_ID_SLUG_RE.test(trimmed)) {
    return {
      ok: false,
      error: `Invalid task id "${trimmed}": must match ^[a-z0-9][a-z0-9._-]{0,63}$`,
    };
  }
  if (trimmed.includes('..')) {
    return { ok: false, error: `Invalid task id "${trimmed}": path traversal ".." is forbidden` };
  }
  if (WINDOWS_RESERVED_NAME_RE.test(trimmed)) {
    return { ok: false, error: `Invalid task id "${trimmed}": Windows reserved device name is forbidden` };
  }
  return { ok: true, value: trimmed };
}

export function buildGraphRunSlug(graphId) {
  const raw = isNonEmptyString(graphId) ? graphId.trim() : 'graph';
  const cleaned =
    raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^\.+|\.+$/g, '')
      .replace(/-+/g, '-')
      .slice(0, 32) || 'graph';
  const safeBase =
    WINDOWS_RESERVED_NAME_RE.test(cleaned) || cleaned.includes('..')
      ? `g-${cleaned.replace(/\.\./g, '-')}`
      : cleaned;
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `${safeBase}-${hash}`;
}

export function buildRunReceiptRelPath(graphId, taskId, attempt, claimId = null) {
  const graphSlug = buildGraphRunSlug(graphId);
  const nonce =
    isNonEmptyString(claimId) && claimId.includes('-')
      ? claimId.trim().split('-').at(-1)
      : crypto.randomBytes(4).toString('hex');
  return `.stackpowers/runs/${graphSlug}/${taskId}/a${attempt}-${nonce}/receipt.json`;
}

export function validateGitBranchRef(repoDir, ref) {
  if (!isNonEmptyString(ref)) {
    return { ok: false, error: 'Git branch/ref must be a non-empty string' };
  }
  const trimmed = ref.trim();
  if (trimmed.startsWith('-') || trimmed.includes('..') || /\s/.test(trimmed)) {
    return { ok: false, error: `Unsafe git ref "${trimmed}"` };
  }
  const chk = runGit(repoDir, ['check-ref-format', '--branch', trimmed], 5000);
  if (!chk.ok) {
    return { ok: false, error: `Invalid git branch format "${trimmed}": ${chk.stderr}` };
  }
  return { ok: true, value: trimmed };
}

export function isInsideDir(candidatePath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function buildNormalizedPremise(gate, errorCode, detail = '') {
  const cleaned = sanitizeSecrets(String(detail || ''))
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<TS>')
    .replace(/\b[0-9a-f]{7,64}\b/gi, '<SHA>')
    .replace(/\bpid[=:\s]*\d+\b/gi, 'pid=<PID>')
    .replace(/verify-\d+-\d+/g, 'verify-<ID>')
    .replace(/:(\d+):(\d+)/g, ':<L>:<C>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return `${gate || 't0'}::${errorCode || 'ERROR'}::${cleaned || 'generic'}`;
}

export function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}
