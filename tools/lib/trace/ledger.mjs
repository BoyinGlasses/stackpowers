// Zero-dependency append-only trajectory ledger (`.stackpowers/runs/<run>/trace.jsonl`).
// Writes only when `.stackpowers/runs/` already exists; never crashes read-only repos.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendNdjsonAtomicSync, sanitizeObjectSecrets } from '../store-lock.mjs';

export const DEFAULT_RUN_ID = 'default';

function readPackageVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

const SP_VERSION = readPackageVersion();

function safeRunId(runId) {
  const raw = String(runId || DEFAULT_RUN_ID).trim();
  const clean = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || DEFAULT_RUN_ID;
}

export function traceFilePath(repoDir, runId = DEFAULT_RUN_ID) {
  return path.join(path.resolve(repoDir), '.stackpowers', 'runs', safeRunId(runId), 'trace.jsonl');
}

function toMetricValue(val) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : 'unavailable';
}

function isTrackedTraceFile(absRepo, target) {
  if (!fs.existsSync(target) || !fs.existsSync(path.join(absRepo, '.git'))) return false;
  try {
    const rel = path.relative(absRepo, target).replace(/\\/g, '/');
    execFileSync('git', ['-C', absRepo, 'ls-files', '--error-unmatch', rel], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export function appendTraceEvent(repoDir, event = {}, { runId = DEFAULT_RUN_ID } = {}) {
  try {
    if (!repoDir || typeof repoDir !== 'string') return { written: false, reason: 'no-repo' };
    const absRepo = path.resolve(repoDir);
    const runsRoot = path.join(absRepo, '.stackpowers', 'runs');
    const st = fs.lstatSync(runsRoot, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || st.isSymbolicLink()) {
      return { written: false, reason: 'runs-dir-absent' };
    }
    const target = traceFilePath(absRepo, runId);
    if (isTrackedTraceFile(absRepo, target)) {
      return { written: false, reason: 'trace-file-tracked' };
    }
    const record = sanitizeObjectSecrets({
      timestamp: new Date().toISOString(),
      host: event.host || process.env.STACKPOWERS_HOST || 'cli',
      host_version: event.host_version || 'unavailable',
      sp_version: event.sp_version || SP_VERSION,
      head_sha: event.head_sha || null,
      contract_id: event.contract_id || null,
      contract_rev: Number.isInteger(event.contract_rev) ? event.contract_rev : null,
      event_type: String(event.event_type || 'event'),
      decision: String(event.decision || 'unknown'),
      reason_code: event.reason_code || null,
      duration_ms: typeof event.duration_ms === 'number' && Number.isFinite(event.duration_ms) && event.duration_ms >= 0
        ? Math.round(event.duration_ms)
        : 0,
      tokens_in: toMetricValue(event.tokens_in),
      cost_usd: toMetricValue(event.cost_usd),
    });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    appendNdjsonAtomicSync(target, record);
    return { written: true, path: target, record };
  } catch (err) {
    return { written: false, reason: err?.message || 'write-error' };
  }
}

export function readTraceEvents(repoDir, { runId = null } = {}) {
  const absRepo = path.resolve(repoDir);
  const runsRoot = path.join(absRepo, '.stackpowers', 'runs');
  if (!fs.existsSync(runsRoot)) return [];
  const files = [];
  if (runId) {
    const f = traceFilePath(absRepo, runId);
    if (fs.existsSync(f)) files.push(f);
  } else {
    for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(runsRoot, entry.name, 'trace.jsonl');
      if (fs.existsSync(candidate)) files.push(candidate);
    }
  }
  const events = [];
  for (const file of files.sort()) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    for (const line of lines) {
      try {
        events.push(JSON.parse(line));
      } catch {
        // skip corrupted partial line
      }
    }
  }
  return events;
}

export function summarizeTrace(repoDir, { runId = null } = {}) {
  const events = readTraceEvents(repoDir, { runId });
  const denyHotspots = {};
  const byEventType = {};
  let premiseLocks = 0;
  let verifierCount = 0;
  let verifierTotalMs = 0;
  let allCostsMeasured = events.length > 0;
  let totalCostUsd = 0;

  for (const ev of events) {
    const et = ev.event_type || 'unknown';
    byEventType[et] = (byEventType[et] || 0) + 1;
    if (String(ev.decision).toLowerCase() === 'deny' || String(ev.decision).toLowerCase() === 'block') {
      const code = ev.reason_code || 'UNSPECIFIED';
      denyHotspots[code] = (denyHotspots[code] || 0) + 1;
    }
    if (/E03|PREMISE/i.test(String(ev.reason_code || ''))) {
      premiseLocks += 1;
    }
    if (et === 'verify_run') {
      verifierCount += 1;
      verifierTotalMs += Number(ev.duration_ms) || 0;
    }
    if (typeof ev.cost_usd === 'number' && Number.isFinite(ev.cost_usd)) {
      totalCostUsd += ev.cost_usd;
    } else {
      allCostsMeasured = false;
    }
  }

  return {
    ok: true,
    exitCode: 0,
    run_id: runId || 'all',
    event_count: events.length,
    by_event_type: byEventType,
    deny_hotspots: denyHotspots,
    premise_locks: premiseLocks,
    verifier: {
      runs: verifierCount,
      total_duration_ms: verifierTotalMs,
      avg_duration_ms: verifierCount > 0 ? Math.round(verifierTotalMs / verifierCount) : 0,
    },
    total_cost_usd: allCostsMeasured ? Number(totalCostUsd.toFixed(6)) : 'unavailable',
  };
}
