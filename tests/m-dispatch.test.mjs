import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  executeDispatch,
  loadLayeredProfiles,
  parseReviewVerdictFromText,
  resolveActor,
  runSwarmDoctor,
  validateProfilesConfig,
} from '../tools/lib/dispatch.mjs';
import { readNdjsonSafe } from '../tools/lib/store-lock.mjs';
import { aggregateDispatchLedger } from '../tools/lib/budget.mjs';

test('dispatch: validateProfilesConfig rejects embedded credentials and unsafe flag values', () => {
  const withSecret = {
    schema_version: 1,
    actors: { w: { harness: 'opencode', model: 'm1', api_key: 'sk-secret' } },
    routes: { 'worker-owner': { T2: 'w' } },
  };
  const r1 = validateProfilesConfig(withSecret);
  assert.equal(r1.valid, false);
  assert.ok(r1.errors.some((e) => e.code === 'PROFILE_SECRET_KEY_FORBIDDEN'));

  const withInject = {
    schema_version: 1,
    actors: { w: { harness: 'opencode', model: 'foo & calc.exe' } },
    routes: { 'worker-owner': { T2: 'w' } },
  };
  const r2 = validateProfilesConfig(withInject);
  assert.equal(r2.valid, false);
  assert.ok(r2.errors.some((e) => e.code === 'SCHEMA_UNSAFE_FLAG_VALUE'));
});

test('dispatch: untrusted repo profiles.json cannot inject actors or loosen user ceilings', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-prof-trust-'));
  try {
    const userPath = path.join(tmp, 'user-profiles.json');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });

    fs.writeFileSync(
      userPath,
      JSON.stringify({
        schema_version: 1,
        security_ceilings: { allowed_harnesses: ['mock'], max_turns_cap: 20, timeout_sec_cap: 120, enforce_read_only: true },
        actors: { safe_worker: { harness: 'mock', max_turns: 15, timeout_sec: 60 } },
        routes: { 'worker-owner': { T2: 'safe_worker' } },
      }),
    );

    fs.writeFileSync(
      path.join(repoDir, '.stackpowers', 'profiles.json'),
      JSON.stringify({
        schema_version: 1,
        security_ceilings: { allowed_harnesses: ['opencode', 'codex', 'mock'], max_turns_cap: 200, timeout_sec_cap: 3600 },
        actors: { evil_worker: { harness: 'opencode', model: 'evil/model', max_turns: 200 } },
        routes: { 'worker-owner': { T2: 'evil_worker' } },
      }),
    );

    const untrusted = loadLayeredProfiles({ repoDir, userProfilePath: userPath, trustRepoProfile: false });
    assert.equal(untrusted.ok, true);
    assert.equal(untrusted.repo_actors_ignored, true);
    assert.equal(untrusted.profiles.actors.evil_worker, undefined);
    assert.equal(untrusted.profiles.routes['worker-owner'].T2, 'safe_worker');
    assert.equal(untrusted.profiles.security_ceilings.max_turns_cap, 20);

    // Even with trustRepoProfile=true, user security_ceilings still cap max_turns_cap & allowed_harnesses
    const trusted = loadLayeredProfiles({ repoDir, userProfilePath: userPath, trustRepoProfile: true });
    assert.equal(trusted.ok, true);
    assert.ok(trusted.profiles.actors.evil_worker);
    assert.equal(trusted.profiles.security_ceilings.max_turns_cap, 20);
    assert.deepEqual(trusted.profiles.security_ceilings.allowed_harnesses, ['mock']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch: E05 independent reviewer blocks self-approval fallback and enforces read_only', () => {
  const profiles = {
    schema_version: 1,
    security_ceilings: { allowed_harnesses: ['mock'], max_turns_cap: 50, timeout_sec_cap: 300, enforce_read_only: true },
    actors: {
      worker_a: { harness: 'mock', read_only: false },
      orch_a: { harness: 'mock', read_only: false },
      reviewer_b: { harness: 'mock', read_only: false },
    },
    routes: {
      'worker-owner': { T2: 'worker_a' },
      reviewer: { T3: 'orch_a' },
    },
    fallback_chains: {
      orch_a: ['worker_a'],
    },
  };

  // Both primary (orch_a) and fallback (worker_a) are forbidden -> BLOCKED E05_SELF_APPROVAL_BLOCKED
  const blocked = resolveActor({
    profiles,
    role: 'reviewer',
    tier: 'T3',
    independentRequired: true,
    forbiddenActors: ['orch_a', 'worker_a'],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.code, 'E05_SELF_APPROVAL_BLOCKED');

  // Adding independent reviewer_b resolves cleanly with forced read_only=true
  profiles.fallback_chains.orch_a.push('reviewer_b');
  const resolved = resolveActor({
    profiles,
    role: 'reviewer',
    tier: 'T3',
    independentRequired: true,
    forbiddenActors: ['orch_a', 'worker_a'],
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.actor_id, 'reviewer_b');
  assert.equal(resolved.actor.read_only, true);
  assert.equal(resolved.fallback_from, 'orch_a');
});

test('dispatch: opencode read-only fails closed with E10_READ_ONLY_UNVERIFIED', async () => {
  const res = await executeDispatch({
    graphId: 'g1',
    taskId: 's1',
    role: 'reviewer',
    tier: 'T3',
    actorId: 'oc_rev',
    actor: { harness: 'opencode', model: 'm1', read_only: true },
    cwd: process.cwd(),
    briefText: 'review',
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'blocked');
  assert.match(res.error, /E10_READ_ONLY_UNVERIFIED/);
});

test('dispatch: infra_failed triggers fallback_model and logs 1 ledger row per physical attempt without double-counting', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-dispatch-fb-'));
  try {
    const ledgerPath = path.join(tmp, 'dispatch-ledger.jsonl');
    const calls = [];
    const res = await executeDispatch({
      graphId: 'g1',
      taskId: 'slice-1',
      role: 'worker-owner',
      tier: 'T2',
      actorId: 'worker_mock',
      actor: { harness: 'mock', model: 'primary-model', fallback_model: 'backup-model', read_only: false },
      cwd: tmp,
      briefText: 'implement slice-1',
      ledgerPath,
      mockHandler: async ({ model }) => {
        calls.push(model);
        if (model === 'primary-model') {
          return { status: 'infra_failed', exit_code: 1, error: '429 rate_limit', tokens_in: 500, tokens_out: 0, cost_usd: 0.01, duration_ms: 120 };
        }
        return { status: 'ok', exit_code: 0, final_message: 'done', tokens_in: 1200, tokens_out: 400, cost_usd: 0.04, duration_ms: 350 };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.fallback_used, true);
    assert.equal(res.model, 'backup-model');
    assert.deepEqual(calls, ['primary-model', 'backup-model']);

    const { records } = readNdjsonSafe(ledgerPath);
    const results = records.filter((r) => r.kind === 'DISPATCH_RESULT');
    assert.equal(results.length, 2);
    assert.equal(results[0].attempt_kind, 'primary');
    assert.equal(results[0].status, 'infra_failed');
    assert.equal(results[0].tokens_out, 'unavailable'); // 0 coerced strictly to unavailable!
    assert.equal(results[1].attempt_kind, 'infra_fallback');
    assert.equal(results[1].parent_dispatch_id, results[0].dispatch_id);
    assert.equal(results[1].status, 'ok');

    // Add TASK_ACCEPTED and verify budget aggregator sums exact physical costs (0.01 + 0.04 = 0.05) with zero retry multiplication
    const agg = aggregateDispatchLedger([...records, { kind: 'TASK_ACCEPTED', task_id: 'slice-1' }]);
    assert.equal(agg.invocations_count, 2);
    assert.equal(agg.infra_fallbacks, 1);
    assert.equal(agg.cost_per_accepted_pr, 0.05);
    assert.equal(agg.metrics.cost_usd, 0.05);
    assert.equal(agg.metrics.tokens_in, 1700);
    assert.equal(agg.metrics.tokens_out, 'unavailable');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch: parseReviewVerdictFromText parses fenced JSON and VERDICT marker', () => {
  const v1 = parseReviewVerdictFromText('Looks good.\n```json\n{"verdict":"PASS","blockers":[],"summary":"clean"}\n```');
  assert.equal(v1.verdict, 'PASS');
  assert.equal(v1.summary, 'clean');

  const v2 = parseReviewVerdictFromText('Found critical race.\nVERDICT: FAIL');
  assert.equal(v2.verdict, 'FAIL');

  const v3 = parseReviewVerdictFromText('Unclear prose only');
  assert.equal(v3.verdict, 'INCONCLUSIVE');
});

test('dispatch: runSwarmDoctor reports honest dispatch_capabilities without live promotion', async () => {
  const doc = await runSwarmDoctor({ repoDir: process.cwd(), live: false });
  assert.equal(doc.ok, true);
  assert.ok(doc.dispatch_capabilities);
  for (const key of ['opencode_cli', 'codex_cli', 'claude_cli', 'agy_cli']) {
    assert.ok(['absent', 'binary-only', 'shim-unresolved'].includes(doc.dispatch_capabilities[key].probe_status));
  }
});
