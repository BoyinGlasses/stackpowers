import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyCliRoleOverrides,
  configureSwarmProfile,
  executeDispatch,
  loadLayeredProfiles,
  parseActorSpec,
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

test('dispatch: parseActorSpec parses harness, model, effort, agent and rejects unsafe inputs', () => {
  const s1 = parseActorSpec('opencode:xingchiapi/gpt-6.1-sol#high@build');
  assert.equal(s1.ok, true);
  assert.equal(s1.actor.harness, 'opencode');
  assert.equal(s1.actor.model, 'xingchiapi/gpt-6.1-sol');
  assert.equal(s1.actor.effort, 'high');
  assert.equal(s1.actor.agent, 'build');

  const s2 = parseActorSpec('claude:sonnet#medium');
  assert.equal(s2.ok, true);
  assert.equal(s2.actor_id, 'cli_claude_sonnet');
  assert.equal(s2.actor.harness, 'claude');

  const s3 = parseActorSpec('agy:neon#xhigh', { readOnly: true });
  assert.equal(s3.ok, true);
  assert.equal(s3.actor.read_only, true);

  const badHarness = parseActorSpec('unknown:foo');
  assert.equal(badHarness.ok, false);

  const badModel = parseActorSpec('claude:sonnet;rm -rf /');
  assert.equal(badModel.ok, false);

  const badEffort = parseActorSpec('codex:gpt-5.4#ludicrous');
  assert.equal(badEffort.ok, false);
});

test('dispatch: CLI --worker/--reviewer overrides preserve security_ceilings and E05 independence', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-cli-override-'));
  try {
    const userProf = path.join(tmp, 'user-profiles.json');
    fs.writeFileSync(
      userProf,
      JSON.stringify({
        schema_version: 1,
        security_ceilings: { allowed_harnesses: ['claude', 'codex', 'mock'], max_turns_cap: 40, timeout_sec_cap: 300, enforce_read_only: true },
        actors: { w: { harness: 'mock' } },
        routes: { 'worker-owner': { T2: 'w' }, reviewer: { T3: 'w' } },
      }),
    );

    const caps = {
      dispatch_capabilities: {
        claude_cli: { available: true, probe_status: 'binary-only', direct_executable: process.execPath },
        codex_cli: { available: true, probe_status: 'binary-only', direct_executable: process.execPath },
        agy_cli: { available: true, probe_status: 'binary-only', direct_executable: process.execPath },
      },
    };

    // Different models on claude -> distinct canonical actor_ids -> passes E05
    const loaded1 = loadLayeredProfiles({
      userProfilePath: userProf,
      workerSpec: 'claude:sonnet#medium',
      reviewerSpec: 'claude:opus#high',
    });
    assert.equal(loaded1.ok, true);
    const w1 = resolveActor({ profiles: loaded1.profiles, role: 'worker-owner', tier: 'T2', capabilities: caps });
    const r1 = resolveActor({
      profiles: loaded1.profiles,
      role: 'reviewer',
      tier: 'T3',
      independentRequired: true,
      forbiddenActors: [w1.actor_id],
      capabilities: caps,
    });
    assert.equal(w1.ok, true);
    assert.equal(r1.ok, true);
    assert.equal(r1.actor.read_only, true);
    assert.notEqual(w1.actor_id, r1.actor_id);

    // Same harness+model -> same canonical actor_id -> E05 blocks self-approval
    const loadedSame = loadLayeredProfiles({
      userProfilePath: userProf,
      workerSpec: 'codex:gpt-5.4#high',
      reviewerSpec: 'codex:gpt-5.4#max',
    });
    const wSame = resolveActor({ profiles: loadedSame.profiles, role: 'worker-owner', tier: 'T2', capabilities: caps });
    const rSame = resolveActor({
      profiles: loadedSame.profiles,
      role: 'reviewer',
      tier: 'T3',
      independentRequired: true,
      forbiddenActors: [wSame.actor_id],
      capabilities: caps,
    });
    assert.equal(rSame.ok, false);
    assert.equal(rSame.code, 'E05_SELF_APPROVAL_BLOCKED');

    // Disallowed harness in user ceilings -> blocked even via CLI override
    const loadedBlocked = loadLayeredProfiles({
      userProfilePath: userProf,
      workerSpec: 'agy:neon#high',
    });
    const wBlocked = resolveActor({ profiles: loadedBlocked.profiles, role: 'worker-owner', tier: 'T2', capabilities: caps });
    assert.equal(wBlocked.ok, false);
    assert.ok(wBlocked.rejected_candidates.some((c) => c.code === 'SECURITY_CEILING_HARNESS'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch: configureSwarmProfile writes schema-valid profile for any chosen harness/model', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-configure-'));
  try {
    const outPath = path.join(tmp, 'profiles.json');
    const res = configureSwarmProfile({
      scope: 'user',
      userProfilePath: outPath,
      workerSpec: 'claude:sonnet#medium',
      reviewerSpec: 'agy:neon#xhigh',
      maxConcurrency: 4,
    });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(outPath), true);
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(validateProfilesConfig(saved).valid, true);
    assert.equal(saved.defaults.max_concurrency, 4);
    assert.equal(saved.actors[saved.routes['worker-owner'].T2].harness, 'claude');
    assert.equal(saved.actors[saved.routes['worker-owner'].T2].model, 'sonnet');
    assert.equal(saved.actors[saved.routes.reviewer.T3].harness, 'agy');
    assert.equal(saved.actors[saved.routes.reviewer.T3].model, 'neon');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch: claude and agy pure-CLI drivers parse stream-json output, tokens, and cost', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-claude-agy-'));
  try {
    const fakeCli = path.join(tmp, 'fake-cli.mjs');
    fs.writeFileSync(
      fakeCli,
      `
const args = process.argv.slice(2);
const isClaude = args.includes('--permission-mode');
if (isClaude) {
  console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'checking' }] } }));
  console.log(JSON.stringify({ type: 'result', result: 'VERDICT: PASS', usage: { input_tokens: 320, output_tokens: 45 }, total_cost_usd: 0.012 }));
} else {
  console.log(JSON.stringify({ type: 'assistant', text: 'reviewing' }));
  console.log(JSON.stringify({ type: 'result', result: 'VERDICT: PASS', usage: { input_tokens: 210, output_tokens: 30 }, total_cost_usd: 0.008 }));
}
`,
    );

    const fakeShim = process.platform === 'win32' ? path.join(tmp, 'fake.cmd') : path.join(tmp, 'fake.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeShim, `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n`);
    } else {
      fs.writeFileSync(fakeShim, `#!/bin/sh\nexec "${process.execPath}" "${fakeCli}" "$@"\n`, { mode: 0o755 });
    }

    const caps = {
      dispatch_capabilities: {
        claude_cli: { available: true, probe_status: 'binary-only', path: fakeShim, direct_executable: process.execPath },
        agy_cli: { available: true, probe_status: 'binary-only', path: fakeShim, direct_executable: process.execPath },
      },
    };

    const claudeRes = await executeDispatch({
      taskId: 't-claude',
      role: 'reviewer',
      actorId: 'cli_claude_opus',
      actor: { harness: 'claude', model: 'opus', effort: 'high', read_only: true, timeout_sec: 30, stall_timeout_sec: 15, max_turns: 5 },
      cwd: tmp,
      briefText: 'Review slice',
      capabilities: caps,
    });
    assert.equal(claudeRes.ok, true);
    assert.equal(claudeRes.tokens_in, 320);
    assert.equal(claudeRes.tokens_out, 45);
    assert.equal(claudeRes.cost_usd, 0.012);
    assert.match(claudeRes.final_message, /VERDICT: PASS/);

    const agyRes = await executeDispatch({
      taskId: 't-agy',
      role: 'reviewer',
      actorId: 'cli_agy_neon',
      actor: { harness: 'agy', model: 'neon', effort: 'xhigh', read_only: true, timeout_sec: 30, stall_timeout_sec: 15, max_turns: 5 },
      cwd: tmp,
      briefText: 'Review slice',
      capabilities: caps,
    });
    assert.equal(agyRes.ok, true);
    assert.equal(agyRes.tokens_in, 210);
    assert.equal(agyRes.tokens_out, 30);
    assert.equal(agyRes.cost_usd, 0.008);
    assert.match(agyRes.final_message, /VERDICT: PASS/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('dispatch: liveStatusPath records 0-token turns and finalized status, and --explorer routes safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-live-exp-'));
  try {
    const outPath = path.join(tmp, 'profiles.json');
    const cfg = configureSwarmProfile({
      scope: 'user',
      userProfilePath: outPath,
      workerSpec: 'claude:sonnet#medium',
      explorerSpec: 'opencode:xingchiapi/gpt-6.1-sol#low',
      reviewerSpec: 'codex:gpt-5.4#max',
    });
    assert.equal(cfg.ok, true);
    assert.equal(cfg.profiles.routes.explorer.T2, cfg.explorer);

    const fakeCli = path.join(tmp, 'fake-stream.mjs');
    fs.writeFileSync(
      fakeCli,
      `
console.log(JSON.stringify({ type: 'step_start' }));
console.log(JSON.stringify({ type: 'text', part: { text: 'mapped files' } }));
console.log(JSON.stringify({ type: 'step_finish', part: { tokens: { input: 50, output: 12 } } }));
`,
    );
    const fakeShim = process.platform === 'win32' ? path.join(tmp, 'fake.cmd') : path.join(tmp, 'fake.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(fakeShim, `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n`);
    } else {
      fs.writeFileSync(fakeShim, `#!/bin/sh\nexec "${process.execPath}" "${fakeCli}" "$@"\n`, { mode: 0o755 });
    }
    const briefFile = path.join(tmp, 'brief.md');
    fs.writeFileSync(briefFile, 'Scout repo');
    const liveFile = path.join(tmp, 'live', 'slice-x.json');

    const res = await executeDispatch({
      taskId: 'slice-x',
      role: 'worker-owner',
      actorId: 'cli_opencode',
      actor: { harness: 'opencode', model: 'm1', timeout_sec: 30, stall_timeout_sec: 15, max_turns: 10 },
      cwd: tmp,
      briefPath: briefFile,
      liveStatusPath: liveFile,
      capabilities: {
        dispatch_capabilities: {
          opencode_cli: { available: true, probe_status: 'binary-only', path: fakeShim, direct_executable: process.execPath },
        },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(liveFile), true);
    const liveDoc = JSON.parse(fs.readFileSync(liveFile, 'utf8'));
    assert.equal(liveDoc.task_id, 'slice-x');
    assert.equal(liveDoc.status, 'ok');
    assert.equal(liveDoc.turns, 1);
    assert.equal(liveDoc.max_turns, 10);
    assert.equal(liveDoc.pid, null);
    assert.ok(liveDoc.finished_at);

    // Regression: --explorer sharing harness+model with --worker must NOT clobber worker effort/agent/sandbox
    const nonClobber = configureSwarmProfile({
      scope: 'user',
      userProfilePath: path.join(tmp, 'non-clobber.json'),
      workerSpec: 'codex:gpt-5.4#high@build',
      explorerSpec: 'codex:gpt-5.4#low@scout',
      reviewerSpec: 'claude:opus#max',
      dryRun: true,
    });
    assert.equal(nonClobber.ok, true);
    assert.notEqual(nonClobber.worker, nonClobber.explorer);
    assert.equal(nonClobber.profiles.actors[nonClobber.worker].effort, 'high');
    assert.equal(nonClobber.profiles.actors[nonClobber.worker].sandbox, 'workspace-write');
    assert.equal(nonClobber.profiles.actors[nonClobber.explorer].effort, 'low');
    assert.equal(nonClobber.profiles.actors[nonClobber.explorer].read_only, true);

    // Regression: maxConcurrency=0 returns explicit range error instead of missing-arg error
    const badConc = configureSwarmProfile({ scope: 'user', maxConcurrency: 0, dryRun: true });
    assert.equal(badConc.ok, false);
    assert.match(badConc.error, /1\.\.16/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
