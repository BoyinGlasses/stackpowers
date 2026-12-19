import fs from 'node:fs';
import path from 'node:path';
import { isProcessAlive, updateJsonAtomicSync } from '../store-lock.mjs';

const DEFAULT_MAX_SLOTS = 64;
const BASE_PORT_OFFSET = 18000;
const PORT_STRIDE = 100;

function resolveSlotsPath(repoDir) {
  return path.join(path.resolve(repoDir), '.stackpowers', 'swarm', 'runtime-slots.json');
}

function emptyStore() {
  return { schema_version: 1, slots: {} };
}

function normalizeStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
  const slots = raw.slots && typeof raw.slots === 'object' && !Array.isArray(raw.slots) ? { ...raw.slots } : {};
  return { schema_version: 1, slots };
}

export function buildRuntimeSlotEnv({ slot, worktreePath }) {
  const num = Number(slot);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Invalid runtime slot index: ${slot}`);
  }
  const baseDir = worktreePath ? path.resolve(worktreePath) : process.cwd();
  const tmpDir = path.join(baseDir, '.stackpowers', 'runs', `tmp-slot-${num}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  return {
    SP_WORKER_SLOT: String(num),
    SP_PORT_BASE: String(BASE_PORT_OFFSET + num * PORT_STRIDE),
    SP_TMPDIR: tmpDir,
    SP_TEST_DB_SUFFIX: `_sp_slot_${num}`,
  };
}

export function allocateRuntimeSlot({
  repoDir,
  taskId,
  worktreePath = null,
  pid = process.pid,
  maxSlots = DEFAULT_MAX_SLOTS,
} = {}) {
  if (!repoDir || typeof repoDir !== 'string') {
    throw new Error('allocateRuntimeSlot requires repoDir');
  }
  if (!taskId || typeof taskId !== 'string') {
    throw new Error('allocateRuntimeSlot requires taskId');
  }
  const slotsPath = resolveSlotsPath(repoDir);
  let chosenSlot = null;
  let reclaimed = [];
  updateJsonAtomicSync(slotsPath, (raw) => {
    const store = normalizeStore(raw);
    const nextSlots = {};
    for (const [k, entry] of Object.entries(store.slots)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.task_id === taskId) {
        reclaimed.push(Number(k));
        continue;
      }
      if (Number.isInteger(entry.pid) && entry.pid > 0 && !isProcessAlive(entry.pid)) {
        reclaimed.push(Number(k));
        continue;
      }
      nextSlots[k] = entry;
    }
    for (let i = 1; i <= maxSlots; i++) {
      const key = String(i);
      if (!Object.hasOwn(nextSlots, key)) {
        chosenSlot = i;
        nextSlots[key] = {
          slot: i,
          task_id: taskId,
          pid: Number.isInteger(pid) && pid > 0 ? pid : process.pid,
          worktree_path: worktreePath ? path.resolve(worktreePath) : null,
          allocated_at: new Date().toISOString(),
        };
        break;
      }
    }
    if (chosenSlot === null) {
      throw new Error(`No free runtime slots available (maxSlots=${maxSlots})`);
    }
    store.slots = nextSlots;
    return store;
  }, { createIfMissing: true, defaultValue: emptyStore(), revisionField: 'revision' });
  return {
    slot: chosenSlot,
    reclaimed,
    slots_path: slotsPath,
    env: buildRuntimeSlotEnv({ slot: chosenSlot, worktreePath }),
  };
}

export function releaseRuntimeSlot({ repoDir, taskId = null, slot = null } = {}) {
  if (!repoDir || typeof repoDir !== 'string') return { released: [] };
  const slotsPath = resolveSlotsPath(repoDir);
  if (!fs.existsSync(slotsPath)) return { released: [] };
  const released = [];
  updateJsonAtomicSync(slotsPath, (raw) => {
    const store = normalizeStore(raw);
    for (const [k, entry] of Object.entries(store.slots)) {
      const num = Number(k);
      const matchSlot = slot !== null && slot !== undefined && num === Number(slot);
      const matchTask = taskId && entry?.task_id === taskId;
      if (matchSlot || matchTask) {
        released.push(num);
        delete store.slots[k];
      }
    }
    return store;
  });
  return { released };
}

export function reclaimDeadRuntimeSlots({ repoDir, taskId = null } = {}) {
  if (!repoDir || typeof repoDir !== 'string') return { reclaimed: [] };
  const slotsPath = resolveSlotsPath(repoDir);
  if (!fs.existsSync(slotsPath)) return { reclaimed: [] };
  const reclaimed = [];
  updateJsonAtomicSync(slotsPath, (raw) => {
    const store = normalizeStore(raw);
    for (const [k, entry] of Object.entries(store.slots)) {
      if (!entry || typeof entry !== 'object') {
        reclaimed.push(Number(k));
        delete store.slots[k];
        continue;
      }
      if (taskId && entry.task_id !== taskId) continue;
      const deadPid = Number.isInteger(entry.pid) && entry.pid > 0 && !isProcessAlive(entry.pid);
      if (deadPid) {
        reclaimed.push(Number(k));
        delete store.slots[k];
      }
    }
    return store;
  });
  return { reclaimed };
}
