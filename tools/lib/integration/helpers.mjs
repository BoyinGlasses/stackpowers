import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function canonicalTrunkRef(trunk) {
  if (!isNonEmptyString(trunk)) return null;
  const name = trunk.trim();
  const ref = name.startsWith('refs/') ? name : `refs/heads/${name}`;
  if (!/^refs\/(?:heads|remotes\/[^/]+)\/[^/-]/.test(ref) ||
      /\/HEAD$|[\s~^:]|@\{|\.\./.test(ref) || /^(?:[\da-f]{40}|[\da-f]{64})$/i.test(name)) return null;
  return ref;
}

export const RECEIPT_REQUIRED_ENDPOINTS = new Set(['merge-ready', 'merged', 'deployed']);

export const PASS_STATUSES = new Set(['pass', 'passing', 'passed', 'success', 'succeeded', 'ok', 'green']);
export const FAIL_STATUSES = new Set([
  'fail',
  'failing',
  'failed',
  'failure',
  'error',
  'errored',
  'cancelled',
  'canceled',
  'timed_out',
  'timeout',
  'red',
  'action_required',
]);
export const PENDING_STATUSES = new Set(['pending', 'queued', 'in_progress', 'running', 'waiting', 'requested']);

export function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

export function getNodeRequiredCodeInputs(node) {
  const out = [];
  const seen = new Set();
  for (const field of ['input_dependencies', 'code_inputs']) {
    if (!Array.isArray(node?.[field])) continue;
    for (const raw of node[field]) {
      if (!isNonEmptyString(raw)) continue;
      const id = raw.trim();
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

export function runGit(repoDir, args) {
  try {
    const stdout = execFileSync('git', ['-C', path.resolve(repoDir), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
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

export function normalizeCheckStatus(raw) {
  if (!isNonEmptyString(raw)) return null;
  const s = raw.trim().toLowerCase();
  if (PASS_STATUSES.has(s)) return 'pass';
  if (FAIL_STATUSES.has(s)) return 'fail';
  if (PENDING_STATUSES.has(s)) return 'pending';
  return 'unknown';
}

export function checkOutcome(status, conclusion, state) {
  const signals = [status, conclusion, state].map(normalizeCheckStatus);
  return ['fail', 'pending', 'unknown', 'pass'].find((signal) => signals.includes(signal)) ?? null;
}

export const CI_SHA_KEYS = ['head_sha', 'commit_sha', 'sha'];

export function extractCiSha(obj, expectedSha) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { present: false, value: null };
  const values = CI_SHA_KEYS.filter((key) => Object.hasOwn(obj, key)).map((key) => obj[key]);
  if (obj.commit && Object.hasOwn(obj.commit, 'oid')) values.push(obj.commit.oid);
  for (const value of values) {
    if (isNonEmptyString(expectedSha) && !shasMatch(value, expectedSha)) return { present: true, value };
  }
  return { present: values.length > 0, value: values[0] };
}

export function shasMatch(actual, expected) {
  return isNonEmptyString(actual) && isNonEmptyString(expected)
    && actual.trim().toLowerCase() === expected.trim().toLowerCase();
}

export function resolveTrunk(repoDir, trunk) {
  const ref = canonicalTrunkRef(trunk);
  return ref ? runGit(repoDir, ['show-ref', '--verify', '--hash', ref]) : { ok: false };
}

export function loadOptionalJson(input, pathArg, baseDir, label) {
  if (input && typeof input === 'object') {
    return { ok: true, data: input, path: null };
  }
  if (!isNonEmptyString(pathArg)) {
    return { ok: true, data: null, path: null };
  }
  let resolved = path.resolve(pathArg);
  if (!fs.existsSync(resolved) && baseDir && !path.isAbsolute(pathArg)) {
    const alt = path.resolve(baseDir, pathArg);
    if (fs.existsSync(alt)) resolved = alt;
  }
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `${label} file not found: ${pathArg}`, data: null, path: resolved };
  }
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(resolved, 'utf8')), path: resolved };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in ${label} (${pathArg}): ${err.message}`, data: null, path: resolved };
  }
}
