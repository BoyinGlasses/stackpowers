import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  const clamped = Math.max(1, Math.min(5000, Math.floor(ms)));
  Atomics.wait(SLEEP_BUF, 0, 0, clamped);
}

function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.floor(ms))));
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but owned by another user
    return err?.code === 'EPERM';
  }
}

const RAW_CREDENTIAL_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,})\b/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bBearer\s+(?!<REDACTED_TOKEN>)[A-Za-z0-9._~+/=-]{16,}\b/i,
];

const RAW_URI_CRED_RE = /\b[a-z][a-z0-9+.-]{1,20}:\/\/(?!<REDACTED_USER>)[^/\s:@]*:(?!<REDACTED_PASS>)[^/\s@]+@/i;

const CREDENTIAL_BASENAME_PATTERNS = [
  /^\.env(?:\.(?!example$|sample$|template$).+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|kdbx)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)$/i,
  /^\.(?:npmrc|netrc|pypirc|dockercfg|htpasswd)$/i,
  /(?:^|[._-])(?:credentials?|secrets?|auth[-_]?token|private[-_]?key)(?:[._-]|$)/i,
];

export function containsRawCredentials(text) {
  const raw = String(text ?? '');
  if (!raw) return false;
  if (RAW_CREDENTIAL_PATTERNS.some((re) => re.test(raw))) return true;
  return raw.includes('://') && RAW_URI_CRED_RE.test(raw);
}

export function isCredentialArtifactPath(relPath) {
  const normalized = String(relPath ?? '').replace(/\\/g, '/').trim();
  if (!normalized) return false;
  const segments = normalized.split('/').filter(Boolean);
  const base = segments[segments.length - 1] || '';
  return CREDENTIAL_BASENAME_PATTERNS.some((re) => re.test(base));
}

export function sanitizeSecrets(text) {
  let out = String(text ?? '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<REDACTED_PRIVATE_KEY>')
    .replace(/(?:[A-Za-z]):\\+Users\\+[^\\\s"'`<>]+/gi, '<USER_HOME>')
    .replace(/\/(?:home|Users)\/[^/\s"'`<>]+/g, '<USER_HOME>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,})\b/g, '<REDACTED_KEY>')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '<REDACTED_GH_TOKEN>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '<REDACTED_GH_TOKEN>')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<REDACTED_SLACK_TOKEN>')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '<REDACTED_JWT>')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '<REDACTED_AWS_KEY>')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '<REDACTED_GOOGLE_KEY>')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi, 'Bearer <REDACTED_TOKEN>');
  // Guard with includes('://') and bound scheme length to avoid O(n^2) backtracking on long dashed tokens.
  if (out.includes('://')) {
    out = out.replace(/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^/\s:@]*):([^/\s@]+)@/gi, '$1<REDACTED_USER>:<REDACTED_PASS>@');
  }
  return out;
}

export function sanitizeObjectSecrets(value) {
  if (typeof value === 'string') return sanitizeSecrets(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeObjectSecrets(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:api[_-]?key|secret|token|password|authorization|auth[_-]?header)$/i.test(k)) {
        out[k] = '<REDACTED>';
      } else {
        out[k] = sanitizeObjectSecrets(v);
      }
    }
    return out;
  }
  return value;
}

function inspectLockSnapshot(lockPath, leaseMs) {
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch {
    return null;
  }
  let raw = null;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
  let info = null;
  let stale = false;
  try {
    info = JSON.parse(raw);
    const ageMs = Date.now() - Number(info?.acquired_at || 0);
    const ownerDead = Number.isInteger(info?.pid) && info.pid > 0 && !isProcessAlive(info.pid);
    stale = ownerDead || ageMs >= leaseMs * 2;
  } catch {
    stale = Date.now() - st.mtimeMs >= leaseMs * 2;
  }
  return {
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    size: st.size,
    raw,
    nonce: typeof info?.nonce === 'string' ? info.nonce : null,
    pid: Number.isInteger(info?.pid) ? info.pid : null,
    stale,
  };
}

function sameLockIdentity(a, b) {
  if (!a || !b) return false;
  if (a.nonce !== null || b.nonce !== null) {
    return a.nonce === b.nonce && a.pid === b.pid && a.ino === b.ino && a.mtimeMs === b.mtimeMs;
  }
  return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size && a.raw === b.raw;
}

function tryCleanStaleReclaimLock(reclaimPath, reclaimLeaseMs) {
  const snap = inspectLockSnapshot(reclaimPath, Math.max(500, Math.floor(reclaimLeaseMs / 2)));
  if (!snap || !snap.stale) return;
  try {
    const verify = inspectLockSnapshot(reclaimPath, Math.max(500, Math.floor(reclaimLeaseMs / 2)));
    if (sameLockIdentity(snap, verify) && verify.stale) {
      fs.rmSync(reclaimPath, { force: true });
    }
  } catch {
    // ignore reclaim cleanup race
  }
}

function writeLockFileExcl(targetPath, payload) {
  const fd = fs.openSync(targetPath, 'wx', 0o600);
  try {
    fs.writeSync(fd, payload, 0, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function tryAcquireLock(lockPath, nonce, leaseMs) {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });

  const payload = JSON.stringify({
    pid: process.pid,
    nonce,
    acquired_at: Date.now(),
  });

  try {
    writeLockFileExcl(lockPath, payload);
    return { acquired: true, retryable: false };
  } catch (err) {
    if (err?.code === 'EEXIST') {
      // Inspect existing lock snapshot; only attempt atomic reclaim if stale (dead PID or doubly-expired lease).
      const before = inspectLockSnapshot(lockPath, leaseMs);
      if (before?.stale) {
        const reclaimPath = `${lockPath}.reclaim`;
        const reclaimNonce = `${nonce}-reclaim`;
        const reclaimPayload = JSON.stringify({
          pid: process.pid,
          nonce: reclaimNonce,
          acquired_at: Date.now(),
        });
        let holdsReclaim = false;
        try {
          writeLockFileExcl(reclaimPath, reclaimPayload);
          holdsReclaim = true;
        } catch (recErr) {
          if (recErr?.code === 'EEXIST') {
            tryCleanStaleReclaimLock(reclaimPath, Math.min(leaseMs, 5000));
          }
        }

        if (holdsReclaim) {
          try {
            // Re-verify lock identity & staleness INSIDE the reclaim mutex so ABA replacement can never be stolen.
            const verified = inspectLockSnapshot(lockPath, leaseMs);
            if (verified?.stale && sameLockIdentity(before, verified)) {
              const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
              let moved = false;
              try {
                fs.renameSync(lockPath, stalePath);
                moved = true;
              } catch {
                // lock disappeared or busy
              }
              if (moved) {
                const movedSnap = inspectLockSnapshot(stalePath, leaseMs);
                if (movedSnap && !sameLockIdentity(before, movedSnap) && !movedSnap.stale) {
                  // A fresh live lock replaced lockPath in the rename window; restore instead of deleting.
                  try {
                    fs.linkSync(stalePath, lockPath);
                    fs.rmSync(stalePath, { force: true });
                  } catch {
                    try {
                      if (!fs.existsSync(lockPath)) fs.renameSync(stalePath, lockPath);
                    } catch {
                      // another contender already created lockPath
                    }
                  }
                } else {
                  try {
                    fs.rmSync(stalePath, { force: true });
                  } catch {
                    // ignore cleanup error on stale file
                  }
                  try {
                    writeLockFileExcl(lockPath, payload);
                    return { acquired: true, retryable: false };
                  } catch {
                    // another contender acquired lockPath first; retry
                  }
                }
              }
            }
          } finally {
            releaseLock(reclaimPath, reclaimNonce);
          }
        }
      }
      return { acquired: false, retryable: true };
    }
    if (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
      return { acquired: false, retryable: true };
    }
    throw err;
  }
}

function releaseLock(lockPath, nonce) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const info = JSON.parse(raw);
    if (info?.nonce !== nonce) return;
  } catch {
    return;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.unlinkSync(lockPath);
      return;
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      if ((err?.code === 'EBUSY' || err?.code === 'EPERM') && attempt < 4) {
        sleepSync(15 * (attempt + 1));
        continue;
      }
      return;
    }
  }
}

export function withFileLockSync(
  lockPath,
  fn,
  { leaseMs = 30_000, timeoutMs = 15_000, retryMinMs = 15, retryMaxMs = 80 } = {},
) {
  const absLock = path.resolve(lockPath);
  const effectiveLease = Math.max(1000, Number(leaseMs) || 30_000);
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 15_000);
  const nonce = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;

  while (true) {
    const attempt = tryAcquireLock(absLock, nonce, effectiveLease);
    if (attempt.acquired) break;
    if (Date.now() >= deadline) {
      const err = new Error(`Timed out acquiring file lock: ${absLock}`);
      err.code = 'LOCK_TIMEOUT';
      throw err;
    }
    const jitter = retryMinMs + Math.floor(Math.random() * Math.max(1, retryMaxMs - retryMinMs));
    sleepSync(jitter);
  }

  try {
    return fn();
  } finally {
    releaseLock(absLock, nonce);
  }
}

export async function withFileLock(
  lockPath,
  fn,
  { leaseMs = 30_000, timeoutMs = 15_000, retryMinMs = 15, retryMaxMs = 80 } = {},
) {
  const absLock = path.resolve(lockPath);
  const effectiveLease = Math.max(1000, Number(leaseMs) || 30_000);
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 15_000);
  const nonce = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;

  while (true) {
    const attempt = tryAcquireLock(absLock, nonce, effectiveLease);
    if (attempt.acquired) break;
    if (Date.now() >= deadline) {
      const err = new Error(`Timed out acquiring file lock: ${absLock}`);
      err.code = 'LOCK_TIMEOUT';
      throw err;
    }
    const jitter = retryMinMs + Math.floor(Math.random() * Math.max(1, retryMaxMs - retryMinMs));
    await sleepAsync(jitter);
  }

  try {
    return await fn();
  } finally {
    releaseLock(absLock, nonce);
  }
}

export function writeFileAtomicSync(filePath, content) {
  const absPath = path.resolve(filePath);
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(absPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);

  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeSync(fd, content, 0, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        fs.renameSync(tmpPath, absPath);
        return absPath;
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 7) {
          sleepSync(20 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    return absPath;
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
  }
}

export function writeJsonAtomicSync(filePath, data) {
  return writeFileAtomicSync(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function copyFileAtomicExclSync(fromPath, toPath, { onTempWritten = null } = {}) {
  const absFrom = path.resolve(fromPath);
  const absTo = path.resolve(toPath);
  const dir = path.dirname(absTo);
  fs.mkdirSync(dir, { recursive: true });

  const srcBytes = fs.readFileSync(absFrom);
  const tmpPath = path.join(dir, `.${path.basename(absTo)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let created = false;

  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      let offset = 0;
      while (offset < srcBytes.length) {
        offset += fs.writeSync(fd, srcBytes, offset, srcBytes.length - offset);
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    if (typeof onTempWritten === 'function') {
      onTempWritten(tmpPath);
    }

    try {
      fs.linkSync(tmpPath, absTo);
      created = true;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        created = false;
      } else if (err?.code === 'EXDEV' || err?.code === 'ENOSYS' || err?.code === 'EPERM' || err?.code === 'EACCES') {
        withFileLockSync(`${absTo}.copy.lock`, () => {
          if (!fs.existsSync(absTo)) {
            fs.renameSync(tmpPath, absTo);
            created = true;
          }
        });
      } else {
        throw err;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup error
    }
  }

  if (!fs.lstatSync(absTo).isFile() || !srcBytes.equals(fs.readFileSync(absTo))) {
    const conflict = new Error(`Conflicting file at destination: ${absTo}`);
    conflict.code = 'EVIDENCE_CONFLICT';
    throw conflict;
  }

  return { path: absTo, created };
}

function loadJsonForAtomicUpdate(absPath, { expectedRevision, revisionField, createIfMissing, defaultValue }) {
  let current;
  if (fs.existsSync(absPath)) {
    const raw = fs.readFileSync(absPath, 'utf8');
    current = JSON.parse(raw);
  } else if (createIfMissing) {
    current = defaultValue !== null ? JSON.parse(JSON.stringify(defaultValue)) : {};
  } else {
    const err = new Error(`File not found: ${absPath}`);
    err.code = 'ENOENT';
    throw err;
  }

  const currentRev = Number.isInteger(current?.[revisionField]) ? current[revisionField] : 0;
  if (expectedRevision !== null && expectedRevision !== undefined && Number(expectedRevision) !== currentRev) {
    const err = new Error(
      `Revision conflict on ${path.basename(absPath)}: expected ${revisionField}=${expectedRevision}, found ${currentRev}`,
    );
    err.code = 'REVISION_CONFLICT';
    err.expectedRevision = Number(expectedRevision);
    err.actualRevision = currentRev;
    throw err;
  }

  return { current, currentRev };
}

function finalizeJsonAtomicUpdate(absPath, current, mutated, currentRev, revisionField) {
  const next = mutated === undefined ? current : mutated;
  if (next && typeof next === 'object' && !Array.isArray(next) && revisionField) {
    next[revisionField] = currentRev + 1;
  }
  writeJsonAtomicSync(absPath, next);
  return next;
}

export function updateJsonAtomicSync(
  filePath,
  mutator,
  {
    expectedRevision = null,
    revisionField = 'graph_revision',
    lockPath = null,
    leaseMs = 30_000,
    timeoutMs = 15_000,
    createIfMissing = false,
    defaultValue = null,
  } = {},
) {
  const absPath = path.resolve(filePath);
  const effectiveLock = lockPath || `${absPath}.lock`;

  return withFileLockSync(
    effectiveLock,
    () => {
      const { current, currentRev } = loadJsonForAtomicUpdate(absPath, {
        expectedRevision,
        revisionField,
        createIfMissing,
        defaultValue,
      });
      const mutated = mutator(current);
      return finalizeJsonAtomicUpdate(absPath, current, mutated, currentRev, revisionField);
    },
    { leaseMs, timeoutMs },
  );
}

export async function updateJsonAtomic(
  filePath,
  mutator,
  {
    expectedRevision = null,
    revisionField = 'graph_revision',
    lockPath = null,
    leaseMs = 30_000,
    timeoutMs = 15_000,
    createIfMissing = false,
    defaultValue = null,
  } = {},
) {
  const absPath = path.resolve(filePath);
  const effectiveLock = lockPath || `${absPath}.lock`;

  return withFileLock(
    effectiveLock,
    async () => {
      const { current, currentRev } = loadJsonForAtomicUpdate(absPath, {
        expectedRevision,
        revisionField,
        createIfMissing,
        defaultValue,
      });
      const mutated = await mutator(current);
      return finalizeJsonAtomicUpdate(absPath, current, mutated, currentRev, revisionField);
    },
    { leaseMs, timeoutMs },
  );
}

export function readNdjsonSafe(filePath) {
  const absPath = path.resolve(filePath);
  if (!fs.existsSync(absPath)) {
    return { records: [], corruptLines: 0, lastSeq: 0 };
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const records = [];
  let corruptLines = 0;
  let lastSeq = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed);
        if (Number.isInteger(parsed.seq) && parsed.seq > lastSeq) {
          lastSeq = parsed.seq;
        }
      } else {
        corruptLines++;
      }
    } catch {
      corruptLines++;
    }
  }
  return { records, corruptLines, lastSeq };
}

function appendNdjsonLockedBody(absPath, record, { assignSeq, sanitize }) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  let lastSeq = 0;

  if (fs.existsSync(absPath)) {
    const raw = fs.readFileSync(absPath, 'utf8');
    const endsWithNewline = raw.length === 0 || raw.endsWith('\n');
    const rawLines = raw.split('\n');
    const validLines = [];
    let hadCorruptTail = false;

    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i].replace(/\r$/, '');
      const isLast = i === rawLines.length - 1;
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          validLines.push(line);
          if (Number.isInteger(parsed.seq) && parsed.seq > lastSeq) {
            lastSeq = parsed.seq;
          }
        } else if (isLast) {
          hadCorruptTail = true;
        }
      } catch {
        if (isLast) {
          hadCorruptTail = true;
        }
      }
    }

    if (hadCorruptTail || !endsWithNewline) {
      const repaired = validLines.length > 0 ? `${validLines.join('\n')}\n` : '';
      writeFileAtomicSync(absPath, repaired);
    }
  }

  const baseRecord = sanitize ? sanitizeObjectSecrets(record) : { ...record };
  const finalRecord = {
    ...(assignSeq ? { seq: lastSeq + 1 } : {}),
    ts: baseRecord.ts || new Date().toISOString(),
    ...baseRecord,
    ...(assignSeq ? { seq: lastSeq + 1 } : {}),
  };

  const line = `${JSON.stringify(finalRecord)}\n`;
  const fd = fs.openSync(absPath, 'a', 0o600);
  try {
    fs.writeSync(fd, line, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return finalRecord;
}

export function appendNdjsonAtomicSync(
  filePath,
  record,
  { lockPath = null, assignSeq = true, sanitize = true, leaseMs = 30_000, timeoutMs = 15_000 } = {},
) {
  const absPath = path.resolve(filePath);
  const effectiveLock = lockPath || `${absPath}.lock`;

  return withFileLockSync(
    effectiveLock,
    () => appendNdjsonLockedBody(absPath, record, { assignSeq, sanitize }),
    { leaseMs, timeoutMs },
  );
}

export async function appendNdjsonAtomic(
  filePath,
  record,
  { lockPath = null, assignSeq = true, sanitize = true, leaseMs = 30_000, timeoutMs = 15_000 } = {},
) {
  const absPath = path.resolve(filePath);
  const effectiveLock = lockPath || `${absPath}.lock`;

  return withFileLock(
    effectiveLock,
    () => appendNdjsonLockedBody(absPath, record, { assignSeq, sanitize }),
    { leaseMs, timeoutMs },
  );
}
