import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  appendNdjsonAtomic,
  readNdjsonSafe,
  updateJsonAtomic,
  withFileLock,
  withFileLockSync,
  writeJsonAtomicSync,
} from '../tools/lib/store-lock.mjs';
import {
  applyCliRoleOverrides,
  buildScrubbedChildEnv,
  configureSwarmProfile,
  executeDispatch,
  loadLayeredProfiles,
  mergeSecurityCeilings,
  parseActorSpec,
  parseReviewVerdictFromText,
  resolveActor,
  validateProfilesConfig,
} from '../tools/lib/dispatch.mjs';
import {
  appendDecisionLog,
  detectWaitVsStall,
  invalidateDownstream,
  reconcileGraph,
  transitionTask,
} from '../tools/lib/task-graph.mjs';
import {
  execSwarmTask,
  getSwarmStatus,
  mergeSwarm,
  prepareSwarm,
  prepareWorktreeLocked,
  runSwarm,
} from '../tools/lib/swarm-runner.mjs';
import { createReceipt } from '../tools/lib/evidence.mjs';

function makeScratch(t, prefix = 'sp-v0311-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function writeShim(dir, name, scriptBody) {
  const scriptPath = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(scriptPath, scriptBody, 'utf8');
  const shimPath = path.join(dir, process.platform === 'win32' ? `${name}.cmd` : `${name}.sh`);
  const cmd = `"${process.execPath}" "${scriptPath}"`;
  fs.writeFileSync(
    shimPath,
    process.platform === 'win32' ? `@echo off\r\n${cmd} %*\r\n` : `#!/bin/sh\nexec ${cmd} "$@"\n`,
    { mode: 0o755 },
  );
  return shimPath;
}

function makeSwarmRepoFixture(t, { nodes, requireCi = false, maxInfraRetries = 2 } = {}) {
  const base = makeScratch(t, 'sp-v0311-swarm-');
  const repoDir = path.join(base, 'repo');
  const controlDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(controlDir, { recursive: true });
  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'test@local');
  git(repoDir, 'config', 'user.name', 'Test User');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'base.txt'), '0\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'verify.mjs'),
    [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('.stackpowers/runs', { recursive: true });",
      "const art = '.stackpowers/runs/check.txt';",
      "writeFileSync(art, 'PASS\\n', 'utf8');",
      'console.log(JSON.stringify({ verdict: "PASS", artifacts: [art] }));',
    ].join('\n'),
    'utf8',
  );
  git(repoDir, 'add', 'src', 'verify.mjs');
  git(repoDir, 'commit', '-qm', 'init');

  const contractRef = '.stackpowers/contract.json';
  const contract = {
    id: 'v0311-contract',
    revision: 1,
    intent: 'Verify v0.3.11 swarm fixes',
    goal: 'Ship slices safely',
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, owner: 'coordinator' },
    scope: { allowed_paths: ['src/**'] },
    acceptance: ['slice files updated'],
    non_goals: ['unrelated changes'],
    invariants: ['clean commits'],
    verification: { strategy: 'node', independent_required: true, require_ci: requireCi },
    budget: { max_retries: 2 },
  };
  fs.writeFileSync(path.join(repoDir, contractRef), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

  const graphNodes = nodes || [
    {
      id: 't1',
      title: 'Task 1',
      state: 'READY',
      owner: null,
      branch: 'slice/t1',
      worktree: null,
      depends_on: [],
      contract_ref: contractRef,
      evidence_ref: null,
      invalidated_by: [],
      allowed_paths: ['src/**'],
      verify_spec: { command: 'node', args: ['verify.mjs'] },
    },
  ];
  const graph = {
    graph_id: 'g-v0311',
    integration_branch: 'main',
    contract_ref: contractRef,
    nodes: graphNodes,
  };
  const graphPath = path.join(controlDir, 'task-graph.json');
  fs.writeFileSync(graphPath, `${JSON.stringify(graph, null, 2)}\n`, 'utf8');

  const userProfilePath = path.join(base, 'user-profiles.json');
  fs.writeFileSync(
    userProfilePath,
    `${JSON.stringify(
      {
        schema_version: 1,
        defaults: { max_concurrency: 3, max_infra_retries: maxInfraRetries, stagger_ms: 0, backoff_ms: 0 },
        security_ceilings: { allowed_harnesses: ['mock', 'claude', 'codex', 'agy'], enforce_read_only: true },
        actors: {
          writer: { harness: 'mock', read_only: false },
          auditor: { harness: 'mock', read_only: true },
        },
        routes: {
          'worker-owner': { T1: 'writer', T2: 'writer', T3: 'writer' },
          reviewer: { T3: 'auditor', T4: 'auditor' },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const worktreeRoot = path.join(base, 'worktrees');
  const readGraph = () => JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const commitSliceFile = (cwd, fileName = 'out.txt', body = 'ok\n') => {
    fs.writeFileSync(path.join(cwd, 'src', fileName), body, 'utf8');
    git(cwd, 'add', `src/${fileName}`);
    git(cwd, 'commit', '-qm', `feat: update ${fileName}`);
  };
  return {
    base,
    repoDir,
    graphPath,
    contractRef,
    contract,
    userProfilePath,
    worktreeRoot,
    readGraph,
    commitSliceFile,
    opts: { repoDir, graphPath, userProfilePath, worktreeRoot, capabilities: {} },
  };
}

// ============================================================================
// 1. store-lock.mjs fixes
// ============================================================================

test('store-lock: ABA stale-lock reclaim protects live locks and serializes concurrent contenders', async (t) => {
  const dir = makeScratch(t, 'sp-aba-lock-');
  const lockPath = path.join(dir, 'shared.lock');
  // Seed a dead-PID stale lock
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, nonce: 'dead-initial', acquired_at: Date.now() - 120_000 }),
    'utf8',
  );

  let activeHolders = 0;
  let maxOverlap = 0;
  let completed = 0;
  await Promise.all(
    Array.from({ length: 8 }, (_, idx) =>
      withFileLock(
        lockPath,
        async () => {
          activeHolders++;
          maxOverlap = Math.max(maxOverlap, activeHolders);
          // Hold briefly to expose any ABA stealing if a contender deletes a freshly created live lock
          await new Promise((r) => setTimeout(r, 15));
          assert.equal(fs.existsSync(lockPath), true, `lock must remain intact while holder ${idx} owns it`);
          activeHolders--;
          completed++;
        },
        { leaseMs: 1000, timeoutMs: 10_000, retryMinMs: 5, retryMaxMs: 20 },
      ),
    ),
  );
  assert.equal(completed, 8);
  assert.equal(maxOverlap, 1, 'at most one contender may hold lock at any time');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

test('store-lock: async updateJsonAtomic and appendNdjsonAtomic enforce concurrency, revisions, and seq', async (t) => {
  const dir = makeScratch(t, 'sp-async-store-');
  const jsonPath = path.join(dir, 'state.json');
  writeJsonAtomicSync(jsonPath, { graph_id: 'g1', graph_revision: 1, count: 0 });

  const updated = await updateJsonAtomic(
    jsonPath,
    async (doc) => {
      await new Promise((r) => setTimeout(r, 10));
      return { ...doc, count: doc.count + 1 };
    },
    { expectedRevision: 1 },
  );
  assert.equal(updated.graph_revision, 2);
  assert.equal(updated.count, 1);

  await assert.rejects(
    () => updateJsonAtomic(jsonPath, (doc) => doc, { expectedRevision: 1 }),
    (err) => err?.code === 'REVISION_CONFLICT' && err.expectedRevision === 1 && err.actualRevision === 2,
  );

  await Promise.all(
    Array.from({ length: 6 }, () =>
      updateJsonAtomic(jsonPath, async (doc) => {
        await new Promise((r) => setTimeout(r, 5));
        return { ...doc, count: doc.count + 1 };
      }),
    ),
  );
  const finalDoc = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(finalDoc.count, 7);
  assert.equal(finalDoc.graph_revision, 8);

  const ledgerPath = path.join(dir, 'events.jsonl');
  fs.writeFileSync(ledgerPath, '{"seq":1,"ts":"2026-01-01T00:00:00Z","kind":"INIT"}\n{"seq":2,"broken', 'utf8');
  const appended = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      appendNdjsonAtomic(ledgerPath, { kind: 'EVENT', idx: i, note: `tok sk-proj-1234567890abcdef123456` }),
    ),
  );
  assert.deepEqual(
    appended.map((r) => r.seq).sort((a, b) => a - b),
    [2, 3, 4, 5, 6],
  );
  for (const rec of appended) {
    assert.match(rec.note, /<REDACTED_KEY>/);
  }
  const parsed = readNdjsonSafe(ledgerPath);
  assert.equal(parsed.corruptLines, 0);
  assert.equal(parsed.records.length, 6);
  assert.equal(parsed.lastSeq, 6);
});

// ============================================================================
// 2. dispatch.mjs fixes
// ============================================================================

test('dispatch: raw_final_message preserves long terminal JSON verdict while final_message stays 3KB excerpt', async (t) => {
  const dir = makeScratch(t, 'sp-long-rev-');
  const longProse = 'Detailed audit note line.\n'.repeat(180); // >4,500 chars
  const terminalJson = '```json\n{"verdict":"PASS","blockers":[],"summary":"All checks passed"}\n```';
  const fullReply = `${longProse}\n${terminalJson}`;
  const shim = writeShim(
    dir,
    'long-claude',
    `console.log(JSON.stringify({ type: 'result', result: ${JSON.stringify(fullReply)}, status: 'success' }));\n`,
  );
  const res = await executeDispatch({
    taskId: 't-long',
    role: 'reviewer',
    actorId: 'rev_claude',
    actor: { harness: 'claude', read_only: true, timeout_sec: 15 },
    cwd: dir,
    briefText: 'review',
    capabilities: { dispatch_capabilities: { claude_cli: { available: true, path: shim } } },
  });
  assert.equal(res.ok, true, res.error);
  assert.match(res.final_message, /\[truncated\]$/);
  assert.ok(res.final_message.length <= 3000);
  assert.notEqual(parseReviewVerdictFromText(res.final_message).verdict, 'PASS');
  assert.equal(parseReviewVerdictFromText(res.raw_final_message).verdict, 'PASS');
});

test('dispatch: review parser avoids false-positives on code blocks, blockquotes, and clean negations', () => {
  const fencedPass = '```json\n{"verdict":"PASS","blockers":[],"summary":"Clean"}\n```';

  // Code block + blockquote + inline code referencing verdict/blockers must NOT cause INCONCLUSIVE
  const discussingCode = [
    'Reviewed `tools/lib/dispatch.mjs` where `"verdict": "FAIL"` and `VERDICT: BLOCKED` are parsed.',
    '```js',
    'const sample = { "verdict": "FAIL", "blockers": ["old"] };',
    'console.log("VERDICT: FAIL");',
    '```',
    '> Previous run note: VERDICT: FAIL and "blockers": ["stale"]',
    '',
    'No blockers: all checks passed.',
    'Zero blockers: verified cleanly.',
    'Blockers: none — all checks passed.',
    'Blockers: N/A',
    '',
    fencedPass,
  ].join('\n');
  assert.equal(parseReviewVerdictFromText(discussingCode).verdict, 'PASS');

  // Genuine blockers and conflicting verdict blocks MUST still fail closed
  assert.equal(parseReviewVerdictFromText(`${fencedPass}\n${fencedPass}`).verdict, 'INCONCLUSIVE');
  assert.equal(parseReviewVerdictFromText(`Blockers: missing null check\n${fencedPass}`).verdict, 'INCONCLUSIVE');
  assert.equal(parseReviewVerdictFromText(`Blockers: none, except missing test\n${fencedPass}`).verdict, 'INCONCLUSIVE');
  assert.equal(parseReviewVerdictFromText(`{"verdict":"FAIL","verd\\u0069ct":"PASS"}`).verdict, 'INCONCLUSIVE');
});

test('dispatch: observeReview ignores empty intermediate chunks and benign commentary without poisoning stream', async (t) => {
  const dir = makeScratch(t, 'sp-stream-obs-');
  const approved = '{"verdict":"PASS","blockers":[],"summary":"Verified"}';
  const codexEvents = [
    { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', text: '' } },
    { type: 'item.completed', item: { type: 'agent_message', text: '   ' } },
    {
      type: 'item.completed',
      item: {
        type: 'agent_message',
        text: 'No blockers: inspecting snippet next:\n```js\nconst x = { "verdict": "FAIL" };\n```\nContinuing checks.',
      },
    },
    { type: 'item.completed', item: { type: 'agent_message', text: approved } },
    { type: 'turn.completed' },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');

  const shim = writeShim(dir, 'codex-obs', `process.stdout.write(${JSON.stringify(codexEvents + '\n')});\n`);
  const res = await executeDispatch({
    taskId: 't-obs',
    role: 'reviewer',
    actorId: 'rev_codex',
    actor: { harness: 'codex', read_only: true, timeout_sec: 15 },
    cwd: dir,
    briefText: 'review',
    capabilities: { dispatch_capabilities: { codex_cli: { available: true, path: shim } } },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(parseReviewVerdictFromText(res.raw_final_message || res.final_message).verdict, 'PASS');
});

test('dispatch: per-harness effort allowlists, expanded Claude flags, and optional schema flags', async (t) => {
  // Effort allowlists
  assert.equal(parseActorSpec('claude:opus#none').ok, false);
  assert.equal(parseActorSpec('claude:opus#ultra').ok, false);
  assert.equal(parseActorSpec('claude:opus#xhigh').ok, true);
  assert.equal(parseActorSpec('codex:gpt-5.4#none').ok, true);
  assert.equal(parseActorSpec('codex:gpt-5.4#ultra').ok, false);
  assert.equal(parseActorSpec('agy:neon#none').ok, true);
  assert.equal(parseActorSpec('agy:neon#ultra').ok, false);

  const badProf = validateProfilesConfig({
    schema_version: 1,
    actors: { c: { harness: 'claude', effort: 'none' } },
    routes: { 'worker-owner': { T2: 'c' } },
  });
  assert.equal(badProf.valid, false);
  assert.ok(badProf.errors.some((e) => e.code === 'SCHEMA_BAD_EFFORT'));

  // Capture actual CLI argv for Claude read-only + --json-schema + structured_output
  const dir = makeScratch(t, 'sp-cli-flags-');
  const claudeArgsOut = path.join(dir, 'claude-args.json');
  const claudeShim = writeShim(
    dir,
    'fake-claude',
    [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(claudeArgsOut)}, JSON.stringify(process.argv.slice(2)));`,
      'console.log(JSON.stringify({ type: "result", result: "", structured_output: { verdict: "PASS", blockers: [], summary: "schema ok" } }));',
    ].join('\n'),
  );
  const schema = {
    type: 'object',
    properties: { verdict: { type: 'string' }, blockers: { type: 'array' } },
    required: ['verdict', 'blockers'],
  };
  const claudeRes = await executeDispatch({
    taskId: 't-cl',
    role: 'reviewer',
    actorId: 'cl_rev',
    actor: { harness: 'claude', model: 'opus', effort: 'high', read_only: true, timeout_sec: 15 },
    cwd: dir,
    briefText: 'review',
    outputSchema: schema,
    capabilities: { dispatch_capabilities: { claude_cli: { available: true, path: claudeShim } } },
  });
  assert.equal(claudeRes.ok, true, claudeRes.error);
  const claudeArgs = JSON.parse(fs.readFileSync(claudeArgsOut, 'utf8'));
  assert.ok(claudeArgs.includes('--no-session-persistence'));
  assert.ok(claudeArgs.includes('--disable-slash-commands'));
  const disIdx = claudeArgs.indexOf('--disallowedTools');
  assert.ok(disIdx >= 0);
  for (const tool of ['Edit', 'Write', 'NotebookEdit', 'Bash', 'PowerShell', 'MultiEdit', 'Agent']) {
    assert.ok(claudeArgs[disIdx + 1].split(',').includes(tool), `expected ${tool} in --disallowedTools`);
  }
  assert.ok(claudeArgs.includes('--json-schema'));
  assert.equal(parseReviewVerdictFromText(claudeRes.raw_final_message || claudeRes.final_message).verdict, 'PASS');

  // Capture Codex --output-schema temp file creation & post-run cleanup
  const codexArgsOut = path.join(dir, 'codex-args.json');
  const codexShim = writeShim(
    dir,
    'fake-codex',
    [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      'const sIdx = args.indexOf("--output-schema");',
      'const schemaExistsDuringRun = sIdx >= 0 && fs.existsSync(args[sIdx + 1]);',
      `fs.writeFileSync(${JSON.stringify(codexArgsOut)}, JSON.stringify({ args, schemaPath: sIdx >= 0 ? args[sIdx + 1] : null, schemaExistsDuringRun }));`,
      'console.log(JSON.stringify({ type: "turn.started" }));',
      'console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ verdict: "PASS", blockers: [], summary: "ok" }) } }));',
      'console.log(JSON.stringify({ type: "turn.completed" }));',
    ].join('\n'),
  );
  const codexRes = await executeDispatch({
    taskId: 't-cx',
    role: 'reviewer',
    actorId: 'cx_rev',
    actor: { harness: 'codex', model: 'gpt-5.4', effort: 'high', read_only: true, timeout_sec: 15 },
    cwd: dir,
    briefText: 'review',
    outputSchema: schema,
    capabilities: { dispatch_capabilities: { codex_cli: { available: true, path: codexShim } } },
  });
  assert.equal(codexRes.ok, true, codexRes.error);
  const codexMeta = JSON.parse(fs.readFileSync(codexArgsOut, 'utf8'));
  assert.equal(codexMeta.schemaExistsDuringRun, true);
  assert.ok(codexMeta.schemaPath);
  assert.equal(fs.existsSync(codexMeta.schemaPath), false, 'temp --output-schema file must be cleaned up');
});

test('dispatch: applyCliRoleOverrides updates existing actors while preserving E05 and worker sandbox', () => {
  const base = {
    schema_version: 1,
    security_ceilings: { allowed_harnesses: ['claude', 'codex', 'mock'], enforce_read_only: true },
    actors: {
      cli_claude_opus: { harness: 'claude', model: 'opus', effort: 'low', agent: 'old', read_only: true },
      w: { harness: 'mock', read_only: false },
    },
    routes: {
      'worker-owner': { T2: 'w' },
      reviewer: { T3: 'cli_claude_opus' },
    },
    fallback_chains: {},
  };

  // Updating an existing reviewer actor updates effort & agent directly
  const updated = applyCliRoleOverrides(base, { reviewerSpec: 'claude:opus#xhigh@auditor' });
  assert.equal(updated.ok, true);
  assert.equal(updated.profiles.actors.cli_claude_opus.effort, 'xhigh');
  assert.equal(updated.profiles.actors.cli_claude_opus.agent, 'auditor');
  assert.equal(updated.profiles.actors.cli_claude_opus.read_only, true);

  // Same actor overridden for both worker and reviewer preserves canonical actor_id (E05) AND keeps worker writable
  const both = applyCliRoleOverrides(base, {
    workerSpec: 'codex:gpt-5.4#low',
    reviewerSpec: 'codex:gpt-5.4#max',
  });
  assert.equal(both.ok, true);
  const caps = { dispatch_capabilities: { codex_cli: { available: true } } };
  const wRes = resolveActor({ profiles: both.profiles, role: 'worker-owner', tier: 'T2', capabilities: caps });
  assert.equal(wRes.ok, true);
  assert.equal(wRes.actor.effort, 'low');
  assert.equal(wRes.actor.read_only, false);
  assert.equal(wRes.actor.sandbox, 'workspace-write');

  const rBlocked = resolveActor({
    profiles: both.profiles,
    role: 'reviewer',
    tier: 'T3',
    independentRequired: true,
    forbiddenActors: [wRes.actor_id],
    capabilities: caps,
  });
  assert.equal(rBlocked.ok, false);
  assert.equal(rBlocked.code, 'E05_SELF_APPROVAL_BLOCKED');

  const rAllowed = resolveActor({
    profiles: both.profiles,
    role: 'reviewer',
    tier: 'T3',
    independentRequired: false,
    capabilities: caps,
  });
  assert.equal(rAllowed.ok, true);
  assert.equal(rAllowed.actor_id, wRes.actor_id);
  assert.equal(rAllowed.actor.effort, 'max');
  assert.equal(rAllowed.actor.read_only, true);
  assert.equal(rAllowed.actor.sandbox, 'read-only');
});

test('dispatch: mergeSecurityCeilings respects explicit enforce_read_only=false and buildScrubbedChildEnv isolates keys', () => {
  assert.equal(mergeSecurityCeilings({}, {}).enforce_read_only, true);
  assert.equal(mergeSecurityCeilings({ enforce_read_only: true }, { enforce_read_only: false }).enforce_read_only, false);
  assert.equal(mergeSecurityCeilings({ enforce_read_only: false }, {}).enforce_read_only, false);
  assert.equal(mergeSecurityCeilings({ enforce_read_only: false }, { enforce_read_only: true }).enforce_read_only, true);

  const resolved = resolveActor({
    profiles: {
      schema_version: 1,
      security_ceilings: { allowed_harnesses: ['mock'], enforce_read_only: false },
      actors: { r: { harness: 'mock', read_only: false } },
      routes: { reviewer: { T3: 'r' } },
    },
    role: 'reviewer',
    tier: 'T3',
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.actor.read_only, false);

  const sampleEnv = {
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'ant-key',
    OPENAI_API_KEY: 'oai-key',
    GEMINI_API_KEY: 'gem-key',
    GOOGLE_API_KEY: 'goog-key',
    STRIPE_API_KEY: 'stripe-key',
    CUSTOM_SECRET: 'sec',
    SLACK_TOKEN: 'tok',
    DB_PASSWORD: 'pwd',
    NODE_TEST_CONTEXT: 'child-v8',
    NODE_TEST_WORKER_ID: '1',
    AWS_ACCESS_KEY_ID: 'aws',
  };

  const claudeEnv = buildScrubbedChildEnv('claude', sampleEnv);
  assert.equal(claudeEnv.ANTHROPIC_API_KEY, 'ant-key');
  assert.equal(claudeEnv.OPENAI_API_KEY, undefined);
  assert.equal(claudeEnv.GEMINI_API_KEY, undefined);
  assert.equal(claudeEnv.GOOGLE_API_KEY, undefined);
  assert.equal(claudeEnv.STRIPE_API_KEY, undefined);
  assert.equal(claudeEnv.CUSTOM_SECRET, undefined);
  assert.equal(claudeEnv.SLACK_TOKEN, undefined);
  assert.equal(claudeEnv.DB_PASSWORD, undefined);
  assert.equal(claudeEnv.NODE_TEST_CONTEXT, undefined);
  assert.equal(claudeEnv.NODE_TEST_WORKER_ID, undefined);
  assert.equal(claudeEnv.AWS_ACCESS_KEY_ID, undefined);
  assert.equal(claudeEnv.PATH, '/usr/bin');

  const codexEnv = buildScrubbedChildEnv('codex', sampleEnv);
  assert.equal(codexEnv.OPENAI_API_KEY, 'oai-key');
  assert.equal(codexEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(codexEnv.GEMINI_API_KEY, undefined);

  const agyEnv = buildScrubbedChildEnv('agy', sampleEnv);
  assert.equal(agyEnv.GEMINI_API_KEY, 'gem-key');
  assert.equal(agyEnv.GOOGLE_API_KEY, 'goog-key');
  assert.equal(agyEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(agyEnv.OPENAI_API_KEY, undefined);
});

test('dispatch: resilience against corrupt JSON profiles, large stdio output, and >10 concurrent signal listeners', async (t) => {
  const dir = makeScratch(t, 'sp-resil-');
  const badJsonPath = path.join(dir, 'corrupt.json');
  fs.writeFileSync(badJsonPath, '{ not valid json', 'utf8');

  const loadBadUser = loadLayeredProfiles({ userProfilePath: badJsonPath });
  assert.equal(loadBadUser.ok, false);
  assert.equal(loadBadUser.exitCode, 2);
  assert.match(loadBadUser.error, /Invalid JSON/i);

  const loadBadExplicit = loadLayeredProfiles({ profilePath: badJsonPath });
  assert.equal(loadBadExplicit.ok, false);
  assert.equal(loadBadExplicit.exitCode, 2);

  const cfgBad = configureSwarmProfile({ scope: 'user', userProfilePath: badJsonPath, workerSpec: 'mock' });
  assert.equal(cfgBad.ok, false);
  assert.equal(cfgBad.exitCode, 2);

  // >12 concurrent child processes must not emit MaxListenersExceededWarning
  const warnings = [];
  const onWarning = (w) => warnings.push(w);
  process.on('warning', onWarning);
  t.after(() => process.removeListener('warning', onWarning));

  const fastShim = writeShim(
    dir,
    'fast-child',
    [
      'setTimeout(() => {',
      '  console.log(JSON.stringify({ type: "result", result: "ok" }));',
      '}, 40);',
    ].join('\n'),
  );
  const sigintBefore = process.listenerCount('SIGINT');
  const dispatches = await Promise.all(
    Array.from({ length: 14 }, (_, i) =>
      executeDispatch({
        taskId: `conc-${i}`,
        role: 'worker-owner',
        actorId: 'cl_w',
        actor: { harness: 'claude', read_only: false, timeout_sec: 15 },
        cwd: dir,
        briefText: 'work',
        capabilities: { dispatch_capabilities: { claude_cli: { available: true, path: fastShim } } },
      }),
    ),
  );
  assert.ok(dispatches.every((d) => d.ok));
  assert.equal(
    warnings.some((w) => w?.name === 'MaxListenersExceededWarning'),
    false,
    `unexpected warnings: ${warnings.map((w) => w.message).join('; ')}`,
  );
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
});

// ============================================================================
// 3. task-graph.mjs fixes
// ============================================================================

test('task-graph: clearInvalidation, invalidateDownstream cleanup, locked decision log, and TOCTOU protection', (t) => {
  const dir = makeScratch(t, 'sp-tg-v0311-');
  const spDir = path.join(dir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  const graphPath = path.join(spDir, 'task-graph.json');
  const graph = {
    graph_id: 'g-tg',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Upstream',
        state: 'NEEDS_FIX',
        owner: 'w-a',
        branch: 'feat/a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'Downstream',
        state: 'MERGE_READY',
        owner: 'w-b',
        branch: 'feat/b',
        worktree: null,
        depends_on: ['A'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/b.json',
        invalidated_by: [],
        ready_into: 'main',
        ready_sha: 'a'.repeat(40),
        reviewer_claim: { dispatch_id: 'rev-1', owner_pid: 1234 },
        reviewer_dispatch_id: 'rev-1',
      },
    ],
  };
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2), 'utf8');

  // invalidateDownstream resets MERGE_READY -> NEEDS_FIX and clears ready_into/ready_sha/reviewer_claim/reviewer_dispatch_id
  const inv = invalidateDownstream({ graphPath, id: 'A', reason: 'api changed' });
  assert.equal(inv.ok, true);
  const bAfterInv = JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes.find((n) => n.id === 'B');
  assert.equal(bAfterInv.state, 'NEEDS_FIX');
  assert.deepEqual(bAfterInv.invalidated_by, ['A']);
  assert.equal(bAfterInv.ready_into, undefined);
  assert.equal(bAfterInv.ready_sha, undefined);
  assert.equal(bAfterInv.reviewer_claim, undefined);
  assert.equal(bAfterInv.reviewer_dispatch_id, undefined);

  // clearInvalidation while upstream A is still NEEDS_FIX must fail
  const clearEarly = transitionTask({ graphPath, id: 'B', to: 'READY', clearInvalidation: true });
  assert.equal(clearEarly.ok, false);

  // Once upstream A is ACCEPTED, clearInvalidation on B -> READY succeeds and clears invalidated_by
  const gMut = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  gMut.nodes[0].state = 'ACCEPTED';
  fs.writeFileSync(graphPath, JSON.stringify(gMut, null, 2), 'utf8');
  const clearOk = transitionTask({ graphPath, id: 'B', to: 'READY', clearInvalidation: true });
  assert.equal(clearOk.ok, true, clearOk.error);
  assert.deepEqual(clearOk.node.invalidated_by, []);
  assert.equal(clearOk.node.invalidation_reason, undefined);

  // Locked appendDecisionLog writes single header + all rows cleanly
  for (let i = 0; i < 4; i++) {
    appendDecisionLog({ graphPath, graphId: 'g-tg', taskId: `T${i}`, action: 'TEST', detail: `row-${i}` });
  }
  const tsvLines = fs
    .readFileSync(path.join(spDir, 'runs', 'decisions.tsv'), 'utf8')
    .trim()
    .split(/\r?\n/);
  const headers = tsvLines.filter((l) => l.startsWith('timestamp\t'));
  assert.equal(headers.length, 1);
  assert.ok(tsvLines.length >= 5);

  // TOCTOU protection: stale pre-lock snapshot vs updated on-disk graph under lock
  const staleSnap = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  // 1) Disk graph pulled Andon hold after pre-lock read -> transition must be blocked inside lock
  const heldDisk = JSON.parse(JSON.stringify(staleSnap));
  heldDisk.hold = { active: true, reason: 'emergency stop' };
  fs.writeFileSync(graphPath, JSON.stringify(heldDisk, null, 2), 'utf8');
  const blockedHold = transitionTask({ graph: staleSnap, graphPath, id: 'B', to: 'RUNNING', owner: 'w-b' });
  assert.equal(blockedHold.ok, false);
  assert.equal(blockedHold.exitCode, 2);
  assert.match(blockedHold.error, /ANDON_HOLD_ACTIVE/);
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes[1].state, 'READY');

  // 2) Disk graph node already MERGED -> transition must NOT overwrite MERGED
  const mergedDisk = JSON.parse(JSON.stringify(staleSnap));
  mergedDisk.nodes[1].state = 'MERGED';
  fs.writeFileSync(graphPath, JSON.stringify(mergedDisk, null, 2), 'utf8');
  const blockedMerged = transitionTask({ graph: staleSnap, graphPath, id: 'B', to: 'RUNNING', owner: 'w-b' });
  assert.equal(blockedMerged.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes[1].state, 'MERGED');

  // 3) Disk graph gained orthogonal metadata on B -> in-place mutation inside lock preserves it
  const metaDisk = JSON.parse(JSON.stringify(staleSnap));
  metaDisk.nodes[1].orthogonal_note = 'preserve-me';
  fs.writeFileSync(graphPath, JSON.stringify(metaDisk, null, 2), 'utf8');
  const preserved = transitionTask({ graph: staleSnap, graphPath, id: 'B', to: 'RUNNING', owner: 'w-b' });
  assert.equal(preserved.ok, true, preserved.error);
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes[1].orthogonal_note, 'preserve-me');
});

test('task-graph: detectWaitVsStall does not mask dead heartbeats on unrelated VERIFYING nodes under ciPending', () => {
  const now = '2026-12-16T12:00:00Z';
  const staleTs = '2026-12-16T10:00:00Z';
  const graph = {
    graph_id: 'g-stall',
    contract_ref: 'c.json',
    nodes: [
      {
        id: 'V1',
        title: 'Waiting on CI',
        state: 'VERIFYING',
        owner: 'w1',
        branch: 'feat/v1',
        worktree: null,
        depends_on: [],
        contract_ref: 'c.json',
        evidence_ref: null,
        invalidated_by: [],
        last_heartbeat_at: staleTs,
      },
      {
        id: 'V2',
        title: 'Unrelated dead verifier',
        state: 'VERIFYING',
        owner: 'w2',
        branch: 'feat/v2',
        worktree: null,
        depends_on: [],
        contract_ref: 'c.json',
        evidence_ref: null,
        invalidated_by: [],
        last_heartbeat_at: staleTs,
      },
    ],
  };

  // Scoped pending CI for feat/v1 -> V1 WAITING, V2 STALLED
  const scoped = detectWaitVsStall(graph, {
    ciData: { branch: 'feat/v1', checks: [{ name: 'ci', status: 'pending' }] },
    stallThresholdMs: 300_000,
    now,
  });
  assert.deepEqual(scoped.waiting.map((n) => n.id), ['V1']);
  assert.deepEqual(scoped.stalled.map((n) => n.id), ['V2']);

  // Unscoped global pending CI with 2 VERIFYING nodes must NOT mask both dead heartbeats
  const unscopedMulti = detectWaitVsStall(graph, {
    ciData: { checks: [{ name: 'ci', status: 'pending' }] },
    stallThresholdMs: 300_000,
    now,
  });
  assert.deepEqual(unscopedMulti.stalled.map((n) => n.id).sort(), ['V1', 'V2']);

  // Single VERIFYING node with active local reviewer_claim must NOT be masked by global ciPending
  const singleWithReviewer = {
    graph_id: 'g-rev-claim',
    contract_ref: 'c.json',
    nodes: [
      {
        ...graph.nodes[0],
        reviewer_claim: { dispatch_id: 'rev-dead', owner_pid: 999999 },
        reviewer_dispatch_id: 'rev-dead',
      },
    ],
  };
  const revRes = detectWaitVsStall(singleWithReviewer, {
    ciData: { checks: [{ name: 'ci', status: 'pending' }] },
    stallThresholdMs: 300_000,
    now,
  });
  assert.deepEqual(revRes.stalled.map((n) => n.id), ['V1']);
});

test('task-graph: verifierRef verifies branch blob while repo sits on main, and localDagCiOptional respects remote CI', (t) => {
  const repoDir = makeScratch(t, 'sp-vref-ci-');
  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'test@local');
  git(repoDir, 'config', 'user.name', 'Test User');
  fs.writeFileSync(path.join(repoDir, 'verify.mjs'), 'console.log("v1");\n', 'utf8');
  git(repoDir, 'add', 'verify.mjs');
  git(repoDir, 'commit', '-qm', 'init');

  // Create feature branch with UPDATED verify.mjs
  git(repoDir, 'checkout', '-qb', 'feat/vref');
  fs.writeFileSync(path.join(repoDir, 'verify.mjs'), 'console.log("v2-branch");\n', 'utf8');
  git(repoDir, 'add', 'verify.mjs');
  git(repoDir, 'commit', '-qm', 'feat: update verify script');
  const featSha = git(repoDir, 'rev-parse', 'HEAD');

  const spDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(path.join(spDir, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(spDir, 'runs', 'verify.log'), 'PASS\n', 'utf8');
  const contract = {
    id: 'c-vref',
    revision: 1,
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true },
    verification: { driver: 'verify.mjs', independent_required: false },
  };
  fs.writeFileSync(path.join(spDir, 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');

  const receipt = createReceipt({
    contractId: 'c-vref',
    contractRevision: 1,
    repoDir,
    verifierId: 'v-branch',
    verifierPath: path.join(repoDir, 'verify.mjs'),
    scenario: 'branch-vref',
    properties: ['p1'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptRel = '.stackpowers/runs/receipt.json';
  fs.writeFileSync(path.join(repoDir, receiptRel), JSON.stringify(receipt, null, 2), 'utf8');

  // Switch repo back to main (whose disk verify.mjs still says v1, DIFFERENT from feat/vref!)
  git(repoDir, 'checkout', '-q', 'main');

  const graphPath = path.join(spDir, 'task-graph.json');
  const graph = {
    graph_id: 'g-vref',
    integration_branch: 'main',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'T1',
        title: 'Branch verifier task',
        state: 'VERIFYING',
        owner: 'w1',
        branch: 'feat/vref',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: receiptRel,
        invalidated_by: [],
      },
    ],
  };
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2), 'utf8');

  // Both transitionTask and reconcileGraph must resolve verify.mjs via verifierRef=featSha while repo sits on main
  const acc = transitionTask({ graphPath, id: 'T1', to: 'ACCEPTED', owner: 'w1', repoDir });
  assert.equal(acc.ok, true, acc.error);
  const rec = reconcileGraph(acc.graph, { repoDir });
  assert.equal(rec.reconciled, true, JSON.stringify(rec.drifts));

  // Now test localDagCiOptional on a branch whose verifier matches main (isolating CI gating)
  git(repoDir, 'checkout', '-qb', 'feat/ci-check');
  fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'change\n', 'utf8');
  git(repoDir, 'add', 'feature.txt');
  git(repoDir, 'commit', '-qm', 'feat: add feature file');
  const ciBranchSha = git(repoDir, 'rev-parse', 'HEAD');
  const ciReceipt = createReceipt({
    contractId: 'c-vref',
    contractRevision: 1,
    repoDir,
    verifierId: 'v-main',
    verifierPath: path.join(repoDir, 'verify.mjs'),
    scenario: 'ci-gate',
    properties: ['p1'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const ciReceiptRel = '.stackpowers/runs/ci-receipt.json';
  fs.writeFileSync(path.join(repoDir, ciReceiptRel), JSON.stringify(ciReceipt, null, 2), 'utf8');
  git(repoDir, 'checkout', '-q', 'main');

  const ciGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  ciGraph.nodes.push({
    id: 'T2',
    title: 'CI policy task',
    state: 'ACCEPTED',
    owner: 'w2',
    branch: 'feat/ci-check',
    worktree: null,
    depends_on: [],
    contract_ref: '.stackpowers/contract.json',
    evidence_ref: ciReceiptRel,
    invalidated_by: [],
  });
  fs.writeFileSync(graphPath, JSON.stringify(ciGraph, null, 2), 'utf8');

  // Local-only repo (no git remote): MERGE_READY succeeds without --ci
  const mrLocal = transitionTask({ graphPath, id: 'T2', to: 'MERGE_READY', owner: 'w2', repoDir });
  assert.equal(mrLocal.ok, true, mrLocal.error);

  // Add a configured git remote -> localDagCiOptional must NOT silently skip CI when require_ci is omitted
  git(repoDir, 'remote', 'add', 'origin', 'https://github.com/example/repo.git');
  const resetToAcc = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const t2Node = resetToAcc.nodes.find((n) => n.id === 'T2');
  t2Node.state = 'ACCEPTED';
  delete t2Node.ready_into;
  delete t2Node.ready_sha;
  fs.writeFileSync(graphPath, JSON.stringify(resetToAcc, null, 2), 'utf8');

  const mrRemoteNoCi = transitionTask({ graphPath, id: 'T2', to: 'MERGE_READY', owner: 'w2', repoDir });
  assert.equal(mrRemoteNoCi.ok, false);
  assert.equal(mrRemoteNoCi.exitCode, 2);
  assert.match(mrRemoteNoCi.error, /CI|E10/i);

  // Passing valid CI report for ciBranchSha passes cleanly
  const mrRemoteWithCi = transitionTask({
    graphPath,
    id: 'T2',
    to: 'MERGE_READY',
    owner: 'w2',
    repoDir,
    ciData: { head_sha: ciBranchSha, checks: [{ name: 'test', status: 'pass' }] },
  });
  assert.equal(mrRemoteWithCi.ok, true, mrRemoteWithCi.error);
});

// ============================================================================
// 4. swarm-runner.mjs fixes
// ============================================================================

test('swarm: NEEDS_FIX livelock prevented when depends_on unmet or invalidated_by set', async (t) => {
  const fx = makeSwarmRepoFixture(t, {
    nodes: [
      {
        id: 't1',
        title: 'Blocked upstream',
        state: 'BLOCKED',
        owner: null,
        branch: 'slice/t1',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/**'],
        verify_spec: { command: 'node', args: ['verify.mjs'] },
      },
      {
        id: 't2',
        title: 'Downstream NEEDS_FIX',
        state: 'NEEDS_FIX',
        owner: 'writer',
        branch: 'slice/t2',
        worktree: null,
        depends_on: ['t1'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: ['t1'],
        allowed_paths: ['src/**'],
        verify_spec: { command: 'node', args: ['verify.mjs'] },
      },
    ],
  });

  let dispatchCalls = 0;
  const run = await runSwarm({
    ...fx.opts,
    noPilot: true,
    mockHandler: async () => {
      dispatchCalls++;
      return { status: 'ok' };
    },
  });
  assert.equal(dispatchCalls, 0, 'unrunnable NEEDS_FIX downstream must never livelock-dispatch');
  assert.equal(run.rounds_completed, 0);
});

test('swarm: VERIFYING starvation fixed and reviewer gets bounded infra_failed transport retries', async (t) => {
  const fx = makeSwarmRepoFixture(t, { maxInfraRetries: 2 });

  // Run worker only -> reaches VERIFYING
  const workerRes = await execSwarmTask({
    ...fx.opts,
    taskId: 't1',
    role: 'worker-owner',
    mockHandler: async ({ cwd }) => {
      fx.commitSliceFile(cwd, 't1.txt', 'v1\n');
      return { status: 'ok', final_message: 'implemented t1' };
    },
  });
  assert.equal(workerRes.ok, true, JSON.stringify(workerRes));
  assert.equal(workerRes.state, 'VERIFYING');
  assert.doesNotMatch(workerRes.next_command, /^node bin\/sp\.mjs\b/);

  // Verify STACKPOWERS_CLI override in prepareSwarm exec_command
  const prevCliEnv = process.env.STACKPOWERS_CLI;
  process.env.STACKPOWERS_CLI = 'sp-custom-bin';
  try {
    const prep = prepareSwarm({ ...fx.opts, dryRun: true });
    assert.equal(prep.ok, true);
  } finally {
    if (prevCliEnv === undefined) delete process.env.STACKPOWERS_CLI;
    else process.env.STACKPOWERS_CLI = prevCliEnv;
  }

  // Resume runSwarm when t1 is unclaimed VERIFYING:
  // Reviewer fails twice with infra_failed (429), then returns long >3500-char PASS JSON -> ACCEPTED!
  let reviewerAttempts = 0;
  const longPass = `${'Detailed review note.\n'.repeat(180)}\`\`\`json\n{"verdict":"PASS","blockers":[],"summary":"Clean"}\n\`\`\``;
  const run = await runSwarm({
    ...fx.opts,
    noPilot: true,
    mockHandler: async ({ actor }) => {
      assert.equal(actor.read_only, true, 'runSwarm must launch reviewer directly for VERIFYING node');
      reviewerAttempts++;
      if (reviewerAttempts <= 2) {
        return { status: 'infra_failed', exit_code: 1, error: '429 rate_limit' };
      }
      return {
        status: 'ok',
        final_message: `${longPass.slice(0, 2980)}\n[truncated]`,
        raw_final_message: longPass,
      };
    },
  });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.all_accepted, true);
  assert.equal(reviewerAttempts, 3);
  assert.ok(run.adaptive_backoffs >= 2);
  assert.equal(fx.readGraph().nodes[0].state, 'ACCEPTED');
});

test('swarm: reviewer infra_failed escalates to NEEDS_DECISION once max_infra_retries exhausted', async (t) => {
  const fx = makeSwarmRepoFixture(t, { maxInfraRetries: 1 });
  const w = await execSwarmTask({
    ...fx.opts,
    taskId: 't1',
    role: 'worker-owner',
    mockHandler: async ({ cwd }) => {
      fx.commitSliceFile(cwd, 't1.txt', 'v1\n');
      return { status: 'ok', final_message: 'done' };
    },
  });
  assert.equal(w.state, 'VERIFYING');

  const r1 = await execSwarmTask({
    ...fx.opts,
    taskId: 't1',
    role: 'reviewer',
    mockHandler: async () => ({ status: 'infra_failed', exit_code: 1, error: '503 overloaded' }),
  });
  assert.equal(r1.code, 'REVIEWER_INFRA_FAILED');
  assert.equal(r1.state, 'VERIFYING');
  assert.equal(fx.readGraph().nodes[0].state, 'VERIFYING');
  assert.equal(fx.readGraph().nodes[0].reviewer_claim, undefined);

  const r2 = await execSwarmTask({
    ...fx.opts,
    taskId: 't1',
    role: 'reviewer',
    mockHandler: async () => ({ status: 'infra_failed', exit_code: 1, error: '503 overloaded' }),
  });
  assert.equal(r2.code, 'REVIEWER_INFRA_RETRY_EXHAUSTED');
  assert.equal(r2.state, 'NEEDS_DECISION');
  assert.equal(fx.readGraph().nodes[0].state, 'NEEDS_DECISION');
});

test('swarm: 14-node DAG completes cleanly without premature maxRounds=12 cutoff', async (t) => {
  const nodes = Array.from({ length: 14 }, (_, i) => ({
    id: `s${i + 1}`,
    title: `Slice ${i + 1}`,
    state: 'READY',
    owner: null,
    branch: `slice/s${i + 1}`,
    worktree: null,
    depends_on: [],
    contract_ref: '.stackpowers/contract.json',
    evidence_ref: null,
    invalidated_by: [],
    allowed_paths: ['src/**'],
    verify_spec: { command: 'node', args: ['verify.mjs'] },
  }));
  const fx = makeSwarmRepoFixture(t, { nodes });

  const run = await runSwarm({
    ...fx.opts,
    maxConcurrency: 4,
    noPilot: true,
    maxRounds: 12, // CLI default — must scale to >= 14*4 so all 14 tasks finish
    mockHandler: async ({ actor, cwd }) => {
      if (actor.read_only) {
        return { status: 'ok', final_message: '{"verdict":"PASS","blockers":[],"summary":"ok"}' };
      }
      const slug = path.basename(cwd);
      fx.commitSliceFile(cwd, `${slug}.txt`, `${slug}\n`);
      return { status: 'ok', final_message: 'done' };
    },
  });
  assert.equal(run.ok, true, JSON.stringify(run));
  assert.equal(run.all_accepted, true);
  assert.equal(run.node_states.filter((n) => n.state === 'ACCEPTED').length, 14);
});

test('swarm: mergeSwarm blocks dirty absRepo before checkout/merge and succeeds once clean', async (t) => {
  const fx = makeSwarmRepoFixture(t);
  const run = await runSwarm({
    ...fx.opts,
    noPilot: true,
    mockHandler: async ({ actor, cwd }) => {
      if (actor.read_only) {
        return { status: 'ok', final_message: '{"verdict":"PASS","blockers":[],"summary":"ok"}' };
      }
      fx.commitSliceFile(cwd, 'clean.txt', 'ok\n');
      return { status: 'ok', final_message: 'done' };
    },
  });
  assert.equal(run.ok, true);

  // Dirty absRepo with an uncommitted tracked edit
  const dirtyFile = path.join(fx.repoDir, 'src', 'base.txt');
  fs.writeFileSync(dirtyFile, 'dirty-uncommitted\n', 'utf8');
  const blocked = mergeSwarm({ ...fx.opts, authority: 'merged' });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'DIRTY_WORKTREE');
  assert.equal(fx.readGraph().nodes[0].state, 'ACCEPTED');

  // Restore clean tree -> merge succeeds under gitLockPath
  fs.writeFileSync(dirtyFile, '0\n', 'utf8');
  const merged = mergeSwarm({ ...fx.opts, authority: 'merged' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.merged_count, 1);
  assert.equal(fx.readGraph().nodes[0].state, 'MERGED');
});

test('swarm: prepareWorktreeLocked uses merge-base on existing branch, cleans up on cancel, and resolves relative worktree vs absRepo', async (t) => {
  const fx = makeSwarmRepoFixture(t);
  const mainSha = git(fx.repoDir, 'rev-parse', 'HEAD');

  // Pre-create slice/t1 branch with a commit ahead of main, without setting node.base_sha
  git(fx.repoDir, 'checkout', '-qb', 'slice/t1');
  fs.writeFileSync(path.join(fx.repoDir, 'src', 'preexisting.txt'), 'hello\n', 'utf8');
  git(fx.repoDir, 'add', 'src/preexisting.txt');
  git(fx.repoDir, 'commit', '-qm', 'feat: preexisting branch commit');
  const branchHead = git(fx.repoDir, 'rev-parse', 'HEAD');
  git(fx.repoDir, 'checkout', '-q', 'main');
  assert.notEqual(branchHead, mainSha);

  // prepareWorktreeLocked must set base_sha to merge-base (mainSha), NOT branchHead
  const prep = prepareWorktreeLocked({
    repoDir: fx.repoDir,
    graphPath: fx.graphPath,
    taskId: 't1',
    worktreeRoot: fx.worktreeRoot,
  });
  assert.equal(prep.ok, true, prep.error);
  assert.equal(prep.base_sha, mainSha);

  // Run worker + check relative node.worktree resolution in getSwarmStatus & reviewer execSwarmTask
  const w = await execSwarmTask({
    ...fx.opts,
    taskId: 't1',
    role: 'worker-owner',
    mockHandler: async ({ cwd }) => {
      fx.commitSliceFile(cwd, 'extra.txt', 'ok\n');
      return { status: 'ok', final_message: 'done' };
    },
  });
  assert.equal(w.ok, true, JSON.stringify(w));

  // Store relative path to worktree (relative to absRepo, NOT process.cwd())
  const g = fx.readGraph();
  const absWt = g.nodes[0].worktree;
  const relWt = path.relative(fx.repoDir, absWt);
  assert.equal(path.isAbsolute(relWt), false);
  g.nodes[0].worktree = relWt;
  fs.writeFileSync(fx.graphPath, JSON.stringify(g, null, 2), 'utf8');

  const status = getSwarmStatus({ repoDir: fx.repoDir, graphPath: fx.graphPath });
  assert.equal(status.nodes[0].worktree_exists, true);

  const rev = await execSwarmTask({
    ...fx.opts,
    taskId: 't1',
    role: 'reviewer',
    mockHandler: async () => ({ status: 'ok', final_message: '{"verdict":"PASS","blockers":[],"summary":"ok"}' }),
  });
  assert.equal(rev.ok, true, JSON.stringify(rev));
  assert.equal(rev.state, 'ACCEPTED');

  // Verify STACKPOWERS_CLI in prepareSwarm exec_command for both bare executable and .mjs script path with spaces
  const fx2 = makeSwarmRepoFixture(t);
  const prevCli = process.env.STACKPOWERS_CLI;
  try {
    process.env.STACKPOWERS_CLI = 'custom-sp-cli';
    const p2 = prepareSwarm({ ...fx2.opts, dryRun: true });
    assert.equal(p2.ok, true);
    assert.equal(p2.plans.length, 1);
    assert.ok(p2.plans[0].exec_command.startsWith('custom-sp-cli swarm exec '));

    const spacedScript = 'C:\\Program Files\\sp\\bin\\sp.mjs';
    process.env.STACKPOWERS_CLI = spacedScript;
    const p3 = prepareSwarm({ ...fx2.opts, dryRun: true });
    assert.equal(p3.ok, true);
    assert.ok(
      p3.plans[0].exec_command.startsWith(`node ${JSON.stringify(spacedScript)} swarm exec `),
      `unexpected exec_command: ${p3.plans[0].exec_command}`,
    );

    process.env.STACKPOWERS_CLI = 'node /opt/stackpowers/bin/sp.mjs';
    const p4 = prepareSwarm({ ...fx2.opts, dryRun: true });
    assert.equal(p4.ok, true);
    assert.ok(p4.plans[0].exec_command.startsWith('node /opt/stackpowers/bin/sp.mjs swarm exec '));
  } finally {
    if (prevCli === undefined) delete process.env.STACKPOWERS_CLI;
    else process.env.STACKPOWERS_CLI = prevCli;
  }

  // Verify prepareWorktreeLocked cleans up newly created worktree if claim is lost mid-prepare
  const fx3 = makeSwarmRepoFixture(t);
  const g3 = fx3.readGraph();
  g3.nodes[0].state = 'RUNNING';
  g3.nodes[0].owner = 'writer';
  g3.nodes[0].worker_dispatch_id = 'claim-1';
  fs.writeFileSync(fx3.graphPath, JSON.stringify(g3, null, 2), 'utf8');
  const canceledPrep = prepareWorktreeLocked({
    repoDir: fx3.repoDir,
    graphPath: fx3.graphPath,
    taskId: 't1',
    worktreeRoot: fx3.worktreeRoot,
    claim: { id: 'wrong-claim', actor: 'writer', node: g3.nodes[0] },
  });
  assert.equal(canceledPrep.ok, false);
  assert.equal(fs.existsSync(fx3.worktreeRoot), false);
});

test('swarm: runSwarm try/finally drains remaining in-flight slots without orphaning when a slot rejects', async (t) => {
  const nodes = [
    {
      id: 't1',
      title: 'Fast failing slot',
      state: 'READY',
      owner: null,
      branch: 'slice/t1',
      worktree: null,
      depends_on: [],
      contract_ref: '.stackpowers/contract.json',
      evidence_ref: null,
      invalidated_by: [],
      allowed_paths: ['src/**'],
      verify_spec: { command: 'node', args: ['verify.mjs'] },
    },
    {
      id: 't2',
      title: 'Slow sibling slot',
      state: 'READY',
      owner: null,
      branch: 'slice/t2',
      worktree: null,
      depends_on: [],
      contract_ref: '.stackpowers/contract.json',
      evidence_ref: null,
      invalidated_by: [],
      allowed_paths: ['src/**'],
      verify_spec: { command: 'node', args: ['verify.mjs'] },
    },
  ];
  const fx = makeSwarmRepoFixture(t, { nodes });
  let slowFinished = false;
  await assert.rejects(
    () =>
      runSwarm({
        ...fx.opts,
        maxConcurrency: 2,
        noPilot: true,
        mockHandler: async ({ cwd }) => {
          const slug = path.basename(cwd);
          if (slug.includes('t1')) {
            await new Promise((r) => setTimeout(r, 20));
            throw new Error('simulated unexpected slot crash');
          }
          await new Promise((r) => setTimeout(r, 120));
          fx.commitSliceFile(cwd, 't2.txt', 'ok\n');
          slowFinished = true;
          return { status: 'ok', final_message: 'done' };
        },
      }),
    /simulated unexpected slot crash/,
  );
  assert.equal(slowFinished, true, 'finally block must await in-flight sibling before rejecting');
});
