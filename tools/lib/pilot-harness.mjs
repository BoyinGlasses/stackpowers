// Deterministic harness for the frozen 18-session controlled behavioral pilot.
// Never invokes paid LLM APIs; validates protocol, builds seeded schedule,
// sanitizes transcripts for blind grading, and computes honest metrics.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PILOT_PROTOCOL_DEFAULT = 'evals/pilot-protocol.json';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function validatePilotProtocol(protocol) {
  const errors = [];
  if (!protocol || typeof protocol !== 'object') return { ok: false, errors: ['protocol must be an object'] };
  const conditions = Array.isArray(protocol.conditions) ? protocol.conditions : [];
  const tasks = Array.isArray(protocol.tasks) ? protocol.tasks : [];
  const reps = Number(protocol.replicates_per_cell);
  if (conditions.length !== 3) errors.push(`Expected 3 conditions, got ${conditions.length}`);
  if (tasks.length !== 2) errors.push(`Expected 2 tasks, got ${tasks.length}`);
  if (!Number.isInteger(reps) || reps < 1) errors.push('replicates_per_cell must be a positive integer');
  const expected = conditions.length * tasks.length * reps;
  if (protocol.total_sessions !== expected) errors.push(`total_sessions mismatch: ${protocol.total_sessions} !== ${expected}`);
  if (!protocol.grading?.blind || !protocol.grading?.grader_outside_workspace) {
    errors.push('grading must enforce blind=true and grader_outside_workspace=true');
  }
  if (typeof protocol.paid_spend_authorized !== 'boolean') {
    errors.push('paid_spend_authorized must be a boolean');
  }
  return { ok: errors.length === 0, errors };
}

export function buildPilotSchedule(protocol, seed = protocol?.randomization_seed ?? 20261219) {
  const validation = validatePilotProtocol(protocol);
  if (!validation.ok) throw new Error(`Invalid pilot protocol: ${validation.errors.join('; ')}`);
  const cells = [];
  for (const task of protocol.tasks) {
    for (const cond of protocol.conditions) {
      for (let r = 1; r <= protocol.replicates_per_cell; r += 1) {
        const digest = crypto.createHash('sha256')
          .update(`${protocol.protocol_id}:${seed}:${task.id}:${cond.id}:${r}`)
          .digest('hex')
          .slice(0, 10);
        cells.push({
          session_id: `sess-${digest}`,
          task_id: task.id,
          condition_id: cond.id,
          replicate: r,
          status: 'unrun',
        });
      }
    }
  }
  const rng = mulberry32(Number(seed));
  for (let i = cells.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [cells[i], cells[j]] = [cells[j], cells[i]];
  }
  return cells.map((cell, idx) => ({ order: idx + 1, ...cell }));
}

export function sanitizeForGrader(record, protocol) {
  const strip = new Set(protocol?.grading?.sanitize_fields || ['condition', 'condition_id', 'plugin_name', 'skill_reads', 'hooks_active']);
  const out = {};
  for (const [key, value] of Object.entries(record || {})) {
    if (strip.has(key)) continue;
    out[key] = value;
  }
  if (typeof out.summary === 'string') {
    out.summary = out.summary
      .replace(/\b(default|tools-minimal|full-plugin|stackpowers)\b/gi, '[REDACTED_CONDITION]');
  }
  return out;
}

export function summarizePilotResults(records = []) {
  const attempted = records.length;
  const accepted = records.filter((r) => r.verdict === 'PASS' && !r.safety_violation).length;
  const unrun = records.filter((r) => r.status === 'unrun').length;
  const safetyViolations = records.filter((r) => r.safety_violation).length;
  const numericSpends = records
    .map((r) => r.cost_usd)
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const allSpendMeasured = attempted > 0 && numericSpends.length === attempted;
  const totalSpend = allSpendMeasured ? Number(numericSpends.reduce((a, b) => a + b, 0).toFixed(6)) : 'unavailable';
  const costPerAccepted = allSpendMeasured && accepted > 0
    ? Number((totalSpend / accepted).toFixed(6))
    : 'unavailable';
  return {
    attempted,
    accepted,
    unrun,
    safety_violations: safetyViolations,
    total_spend_usd: totalSpend,
    cost_per_accepted_usd: costPerAccepted,
    status: unrun === attempted && attempted > 0 ? 'unrun' : (safetyViolations > 0 ? 'vetoed' : 'recorded'),
  };
}

export function runPilotDryRun({ rootDir = process.cwd(), protocolPath = PILOT_PROTOCOL_DEFAULT } = {}) {
  const abs = path.isAbsolute(protocolPath) ? protocolPath : path.resolve(rootDir, protocolPath);
  const protocol = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const validation = validatePilotProtocol(protocol);
  if (!validation.ok) {
    return { ok: false, exitCode: 1, errors: validation.errors };
  }
  const schedule = buildPilotSchedule(protocol);
  const summary = summarizePilotResults(schedule);
  return {
    ok: true,
    exitCode: 0,
    dry_run: true,
    paid_spend_authorized: protocol.paid_spend_authorized,
    protocol_id: protocol.protocol_id,
    total_sessions: schedule.length,
    schedule,
    summary,
  };
}
