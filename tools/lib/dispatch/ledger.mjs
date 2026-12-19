import fs from 'node:fs';
import { appendNdjsonAtomicSync, writeFileAtomicSync } from '../store-lock.mjs';
import { isNonEmptyString } from './helpers.mjs';

export function recordDispatchEvent(ledgerPath, event) {
  if (!isNonEmptyString(ledgerPath)) return null;
  return appendNdjsonAtomicSync(ledgerPath, event);
}

export function writeLiveStatusSafe(liveStatusPath, payload, { allowedDispatchIds = null, canWrite = null, requireMatchingId = false } = {}) {
  if (!isNonEmptyString(liveStatusPath)) return;
  try {
    if (typeof canWrite === 'function' && !canWrite()) return;
    if (requireMatchingId && Array.isArray(allowedDispatchIds) && allowedDispatchIds.length > 0 && fs.existsSync(liveStatusPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(liveStatusPath, 'utf8'));
        if (existing && isNonEmptyString(existing.dispatch_id) && !allowedDispatchIds.includes(existing.dispatch_id)) {
          return;
        }
      } catch {
        // overwrite corrupt live file only if caller still holds ownership
      }
    }
    writeFileAtomicSync(liveStatusPath, `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // Non-fatal: telemetry watchboard failure must never fail worker execution
  }
}

export function createLiveStatusWriters({ liveStatusPath, taskId, effectiveDispatchId, parentDispatchId, role, tier, attempt, actorId, actor, startedAtIso, shouldContinue }) {
  const ownedIds = [effectiveDispatchId, `${effectiveDispatchId}-fb`];
  const makeLiveReporter = (dispId, modelUsed, parentDispId = parentDispatchId, { initial = false } = {}) => (prog) => {
    writeLiveStatusSafe(
      liveStatusPath,
      {
        task_id: taskId,
        dispatch_id: dispId,
        parent_dispatch_id: parentDispId || null,
        role,
        tier,
        attempt,
        actor: actorId,
        harness: actor.harness,
        model: modelUsed || null,
        parent_pid: process.pid,
        pid: prog.pid ?? null,
        status: prog.status || 'running',
        turns: prog.turns ?? 0,
        max_turns: prog.max_turns ?? actor.max_turns ?? 60,
        elapsed_ms: prog.elapsed_ms ?? 0,
        last_event: prog.last_event || 'running',
        started_at: startedAtIso,
        updated_at: new Date().toISOString(),
      },
      { allowedDispatchIds: ownedIds, canWrite: shouldContinue, requireMatchingId: !initial },
    );
  };
  const finalizeLiveStatus = (dispId, modelUsed, res, parentDispId = parentDispatchId) => {
    writeLiveStatusSafe(
      liveStatusPath,
      {
        task_id: taskId,
        dispatch_id: dispId,
        parent_dispatch_id: parentDispId || null,
        role,
        tier,
        attempt,
        actor: actorId,
        harness: actor.harness,
        model: modelUsed || null,
        pid: null,
        status: res.status,
        turns: res.turns ?? 0,
        max_turns: actor.max_turns ?? 60,
        elapsed_ms: res.duration_ms ?? 0,
        last_event: res.status,
        started_at: startedAtIso,
        updated_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
      },
      { allowedDispatchIds: ownedIds, canWrite: shouldContinue, requireMatchingId: true },
    );
  };
  return { makeLiveReporter, finalizeLiveStatus };
}
