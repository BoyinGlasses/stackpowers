import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  appendNdjsonAtomicSync,
  containsRawCredentials,
  copyFileAtomicExclSync,
  isCredentialArtifactPath,
  readNdjsonSafe,
  sanitizeObjectSecrets,
  sanitizeSecrets,
  updateJsonAtomicSync,
  withFileLock,
  withFileLockSync,
  writeJsonAtomicSync,
} from '../tools/lib/store-lock.mjs';

test('store-lock: sanitizeSecrets scrubs API keys, tokens, credentials, and home paths', () => {
  const dirty = [
    'key=sk-proj-1234567890abcdef123456',
    'gh=ghp_1234567890abcdef123456',
    'aws=AKIAIOSFODNN7EXAMPLE',
    'auth=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
    'url=https://admin:s3cr3tPass@db.internal:5432/app',
    'win=C:\\Users\\alice\\secret\\file.txt',
    'nix=/home/bob/secret/file.txt',
  ].join(' ');
  const clean = sanitizeSecrets(dirty);
  assert.doesNotMatch(clean, /sk-proj-/);
  assert.doesNotMatch(clean, /ghp_/);
  assert.doesNotMatch(clean, /AKIAIOSFODNN7EXAMPLE/);
  assert.doesNotMatch(clean, /eyJhbGciOi/);
  assert.doesNotMatch(clean, /s3cr3tPass/);
  assert.doesNotMatch(clean, /alice|bob/);
  assert.match(clean, /<REDACTED_KEY>/);
  assert.match(clean, /<REDACTED_GH_TOKEN>/);
  assert.match(clean, /<REDACTED_AWS_KEY>/);
  assert.match(clean, /Bearer <REDACTED_TOKEN>/);
  assert.match(clean, /<REDACTED_USER>:<REDACTED_PASS>@/);
  assert.match(clean, /<USER_HOME>/);

  const obj = sanitizeObjectSecrets({
    api_key: 'top-secret',
    nested: { authorization: 'Bearer abcdef123456789012', note: 'token sk-1234567890abcdef1234' },
  });
  assert.equal(obj.api_key, '<REDACTED>');
  assert.equal(obj.nested.authorization, '<REDACTED>');
  assert.equal(obj.nested.note, 'token <REDACTED_KEY>');
});

test('store-lock: updateJsonAtomicSync enforces graph_revision optimistic concurrency', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-store-lock-'));
  try {
    const jsonPath = path.join(tmp, 'task-graph.json');
    writeJsonAtomicSync(jsonPath, { graph_id: 'g1', graph_revision: 1, nodes: [] });

    const updated = updateJsonAtomicSync(
      jsonPath,
      (doc) => ({ ...doc, nodes: [{ id: 't1' }] }),
      { expectedRevision: 1 },
    );
    assert.equal(updated.graph_revision, 2);
    assert.equal(updated.nodes.length, 1);

    assert.throws(
      () =>
        updateJsonAtomicSync(jsonPath, (doc) => doc, {
          expectedRevision: 1,
        }),
      (err) => err?.code === 'REVISION_CONFLICT' && err.expectedRevision === 1 && err.actualRevision === 2,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store-lock: withFileLock reclaims stale lock from dead PID atomically', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stale-lock-'));
  try {
    const lockPath = path.join(tmp, 'test.lock');
    // Dead PID + expired lease
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, nonce: 'dead-nonce', acquired_at: Date.now() - 60_000 }),
      'utf8',
    );

    const val = await withFileLock(lockPath, async () => 'acquired-ok', { leaseMs: 1000, timeoutMs: 3000 });
    assert.equal(val, 'acquired-ok');
    assert.equal(fs.existsSync(lockPath), false);

    const syncVal = withFileLockSync(lockPath, () => 'sync-ok', { leaseMs: 1000, timeoutMs: 3000 });
    assert.equal(syncVal, 'sync-ok');
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store-lock: appendNdjsonAtomicSync recovers truncated tail and keeps monotonic seq', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-ndjson-'));
  try {
    const ledger = path.join(tmp, 'dispatch-ledger.jsonl');
    // Simulate a crash leaving a partial JSON line at EOF without trailing newline
    fs.writeFileSync(
      ledger,
      '{"seq":1,"ts":"2026-01-01T00:00:00Z","kind":"NOTE","summary":"ok"}\n{"seq":2,"ts":"broken',
      'utf8',
    );

    const r2 = appendNdjsonAtomicSync(ledger, {
      kind: 'WORKER_FINISHED',
      summary: 'leaked sk-1234567890abcdef123456',
    });
    assert.equal(r2.seq, 2);
    assert.doesNotMatch(r2.summary, /sk-123456/);
    assert.match(r2.summary, /<REDACTED_KEY>/);

    const r3 = appendNdjsonAtomicSync(ledger, { kind: 'T0_GATE_PASS', summary: 'clean' });
    assert.equal(r3.seq, 3);

    const parsed = readNdjsonSafe(ledger);
    assert.equal(parsed.corruptLines, 0);
    assert.equal(parsed.lastSeq, 3);
    assert.equal(parsed.records.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('store-lock: dead-PID file lock is reclaimed immediately before lease timeout', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-dead-pid-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'state.lock');

  const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
  assert.equal(deadChild.status, 0);
  const deadPid = deadChild.pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0);

  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: deadPid, nonce: 'crashed-holder', acquired_at: Date.now() }),
    'utf8',
  );

  const t0 = Date.now();
  const res = await withFileLock(lockPath, async () => 'reclaimed', { leaseMs: 30_000, timeoutMs: 2_000 });
  assert.equal(res, 'reclaimed');
  assert.ok(Date.now() - t0 < 1500, 'Dead-PID lock should be reclaimed well before timeout');
  assert.equal(fs.existsSync(lockPath), false);
});

test('store-lock: copyFileAtomicExclSync rejects conflicting bytes and credential detectors exclude secrets without false-flagging home paths', (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-copy-excl-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const src = path.join(scratch, 'src.txt');
  const dst = path.join(scratch, 'dst.txt');
  fs.writeFileSync(src, 'payload-A');
  fs.writeFileSync(dst, 'payload-B');
  assert.throws(() => copyFileAtomicExclSync(src, dst), (err) => err?.code === 'EVIDENCE_CONFLICT');
  assert.equal(fs.readFileSync(dst, 'utf8'), 'payload-B');

  assert.equal(containsRawCredentials('cwd=C:\\Users\\alice\\AppData\\Local\\Temp\\wt\nverdict=PASS\n'), false);
  assert.equal(containsRawCredentials('cwd=/Users/alice/tmp/wt\nverdict=PASS\n'), false);
  assert.equal(containsRawCredentials('token=sk-proj-1234567890abcdef123456'), true);
  assert.equal(containsRawCredentials('ghp_1234567890abcdef1234'), true);
  assert.equal(containsRawCredentials('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload12345678.sig12345678'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/.env'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/prod.key'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/credentials.json'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/verify.log'), false);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/.env.example'), false);
});
