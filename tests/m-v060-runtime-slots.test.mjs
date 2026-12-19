import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  allocateRuntimeSlot,
  releaseRuntimeSlot,
  reclaimDeadRuntimeSlots,
  recoverSwarmTask,
} from '../tools/lib/swarm-runner.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listenOnPort(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(String(port));
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

test('WP-600-02: allocates isolated runtime slots allowing concurrent servers on SP_PORT_BASE with zero EADDRINUSE', async (t) => {
  const repoDir = makeTempDir('sp-v060-slots-repo-');
  const wt1 = makeTempDir('sp-v060-slots-wt1-');
  const wt2 = makeTempDir('sp-v060-slots-wt2-');
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wt1, { recursive: true, force: true });
    fs.rmSync(wt2, { recursive: true, force: true });
  });

  const s1 = allocateRuntimeSlot({ repoDir, taskId: 'slice-a', worktreePath: wt1 });
  const s2 = allocateRuntimeSlot({ repoDir, taskId: 'slice-b', worktreePath: wt2 });

  assert.equal(s1.slot, 1);
  assert.equal(s2.slot, 2);
  assert.equal(s1.env.SP_WORKER_SLOT, '1');
  assert.equal(s2.env.SP_WORKER_SLOT, '2');
  assert.equal(s1.env.SP_PORT_BASE, '18100');
  assert.equal(s2.env.SP_PORT_BASE, '18200');
  assert.equal(s1.env.SP_TEST_DB_SUFFIX, '_sp_slot_1');
  assert.equal(s2.env.SP_TEST_DB_SUFFIX, '_sp_slot_2');
  assert.notEqual(s1.env.SP_TMPDIR, s2.env.SP_TMPDIR);
  assert.equal(fs.existsSync(s1.env.SP_TMPDIR), true);
  assert.equal(fs.existsSync(s2.env.SP_TMPDIR), true);

  const srv1 = await listenOnPort(Number(s1.env.SP_PORT_BASE));
  const srv2 = await listenOnPort(Number(s2.env.SP_PORT_BASE));
  try {
    const [r1, r2] = await Promise.all([
      fetch(`http://127.0.0.1:${s1.env.SP_PORT_BASE}/`).then((r) => r.text()),
      fetch(`http://127.0.0.1:${s2.env.SP_PORT_BASE}/`).then((r) => r.text()),
    ]);
    assert.equal(r1, '18100');
    assert.equal(r2, '18200');
  } finally {
    await new Promise((r) => srv1.close(r));
    await new Promise((r) => srv2.close(r));
  }

  releaseRuntimeSlot({ repoDir, taskId: 'slice-a', slot: s1.slot });
  const s3 = allocateRuntimeSlot({ repoDir, taskId: 'slice-c', worktreePath: wt1 });
  assert.equal(s3.slot, 1);
  releaseRuntimeSlot({ repoDir, taskId: 'slice-b' });
  releaseRuntimeSlot({ repoDir, taskId: 'slice-c' });
});

test('WP-600-02: dead-PID slot is reclaimed cleanly by recoverSwarmTask and reclaimDeadRuntimeSlots', (t) => {
  const repoDir = makeTempDir('sp-v060-reclaim-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  const spDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  fs.writeFileSync(
    path.join(spDir, 'task-graph.json'),
    JSON.stringify({
      graph_id: 'g-slot-reclaim',
      contract_ref: '.stackpowers/contract.json',
      nodes: [{
        id: 'task-dead',
        title: 'Dead slot task',
        state: 'RUNNING',
        owner: 'w1',
        branch: 'sp/task-dead',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        worker_dispatch_id: 'dsp-dead-1',
        worker_claim: { dispatch_id: 'dsp-dead-1', owner_pid: 999999, actor: 'w1', claimed_at: '2026-01-01T00:00:00Z' },
      }],
    }, null, 2),
  );

  // Use a high bogus PID that is not alive on this host.
  const deadPid = 999999;
  const allocated = allocateRuntimeSlot({ repoDir, taskId: 'task-dead', worktreePath: repoDir, pid: deadPid });
  assert.equal(allocated.slot, 1);

  const rec = recoverSwarmTask({ repoDir, taskId: 'task-dead' });
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, true);

  const after = reclaimDeadRuntimeSlots({ repoDir });
  assert.deepEqual(after.reclaimed, []);

  const reused = allocateRuntimeSlot({ repoDir, taskId: 'task-fresh', worktreePath: repoDir });
  assert.equal(reused.slot, 1);
  releaseRuntimeSlot({ repoDir, taskId: 'task-fresh' });
});
