import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook, findLatestReceiptPath } from '../hooks/gate-hook.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const GATE_HOOK = path.join(REPO_ROOT, 'hooks', 'gate-hook.mjs');
const HOOKS_JSON_PATH = path.join(REPO_ROOT, 'hooks.json');

function makeTempDir(t, prefix = 'sp-v021-hooks-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempGitRepo(t, setupFn, branch = 'main') {
  const dir = makeTempDir(t, 'sp-v021-repo-');
  cloneCachedGitRepo(dir, {
    branch,
    userName: 'Hooks Tester',
    userEmail: 'hooks@stackpowers.local',
    commitSeed: false,
  });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  if (setupFn) setupFn(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: baseline'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function gitHead(dir, ref = 'HEAD') {
  return execFileSync('git', ['-C', dir, 'rev-parse', ref], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeContract(overrides = {}) {
  return {
    id: 'v021-hooks-contract',
    revision: 1,
    intent: 'Harden Antigravity and DAG lifecycle gate hooks.',
    goal: 'Ensure PreToolUse and Stop hooks operate cleanly across hosts and multi-wave DAGs.',
    non_goals: [],
    invariants: ['Claude and OpenCode payloads remain unchanged'],
    acceptance: ['All 4 v0.2.1 hook regressions pass positive and negative controls'],
    verification: { strategy: 'cli', driver: 'node --test', independent_required: false },
    scope: { rule: 'src only', allowed_paths: ['src/**'], forbidden_writes: false },
    endpoint: 'accepted',
    authority: {
      allow_write: true,
      allow_merge: false,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'worker-1',
    },
    budget: { max_retries: 2 },
    ...overrides,
  };
}

function writeReceiptFile(baseDir, relPath, contract, { headSha = null, verdict = 'PASS', logRel = '.stackpowers/runs/verify.log' } = {}) {
  const logAbs = path.join(baseDir, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, `${verdict}\n`, 'utf8');

  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: headSha || gitHead(baseDir),
    repoDir: baseDir,
    verifierId: 'v-hooks',
    verifierRevision: '1.0.0',
    scenario: 'v021-hooks-regression',
    properties: ['hooks-safety'],
    environment: 'node',
    command: 'node --test',
    exitStatus: verdict === 'PASS' ? 0 : 1,
    expected: 'pass',
    observed: verdict === 'PASS' ? 'pass' : 'fail',
    artifacts: [logRel],
    verdict,
    actor: 'verifier-ind',
  });
  receipt.execution_witness = computeExecutionWitness(receipt);
  const abs = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(receipt, null, 2), 'utf8');
  return { receipt, abs };
}

function extractInlineNodeScript(commandStr) {
  const m = commandStr.match(/^node -e "(.*)"$/);
  assert.ok(m, `Expected node -e "..." command, got: ${commandStr}`);
  return m[1].replace(/\\"/g, '"');
}

test('Bug #1: Antigravity PreToolUse emits {"decision":"allow"} across all allow paths and hooks.json fallbacks while Claude/OpenCode stay {}', async (t) => {
  const directRepo = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const ok = 1;\n', 'utf8');
  });

  // 1. Fast zero-contract exits on Antigravity PreToolUse
  for (const toolCall of [
    { name: 'run_command', args: { CommandLine: 'npm test' } },
    { name: 'edit_file', args: { Path: path.join(directRepo, 'index.mjs') } },
    { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 'ping', Arguments: '{}' } },
  ]) {
    const res = await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { toolCall },
      host: 'agy',
    });
    assert.deepEqual(res, { decision: 'allow' });
  }

  // Claude and OpenCode remain {} on allow
  assert.deepEqual(
    await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { tool_name: 'Bash', tool_input: { command: 'npm test' } },
      host: 'claude',
    }),
    {},
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { tool: 'bash', args: { command: 'npm test' } },
      host: 'opencode',
    }),
    {},
  );

  // 2. Active contract allow paths (off mode, contract off, writable edit_file, non-mutating command, deferred-work E25)
  const activeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'mod.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(makeContract(), null, 2), 'utf8');
  });

  assert.deepEqual(
    await evaluateGateHook({
      cwd: activeRepo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
      host: 'agy',
      env: { SP_GATE_HOOK_MODE: 'off' },
    }),
    { decision: 'allow' },
  );

  assert.deepEqual(
    await evaluateGateHook({
      cwd: activeRepo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'edit_file', args: { Path: 'src/mod.mjs' } } },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  assert.deepEqual(
    await evaluateGateHook({
      cwd: activeRepo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine: 'node --version' } } },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // Read-only reviews leave deferred notes in the reply, never on disk.
  fs.writeFileSync(
    path.join(activeRepo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        endpoint: 'review',
        authority: { allow_write: false, allow_merge: false, owner: 'r1' },
        scope: { rule: 'read-only', allowed_paths: [], forbidden_writes: true },
      }),
      null,
      2,
    ),
    'utf8',
  );

  const roDenied = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_file', args: { Path: 'src/mod.mjs' } } },
    host: 'agy',
  });
  assert.equal(roDenied.decision, 'deny');
  assert.match(roDenied.reason || '', /E15/);

  const roDeferredDenied = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_file', args: { Path: '.stackpowers/deferred-work.md' } } },
    host: 'agy',
  });
  assert.equal(roDeferredDenied.decision, 'deny');
  assert.match(roDeferredDenied.reason, /E15/);
  fs.writeFileSync(path.join(activeRepo, '.stackpowers', 'contract.json'), JSON.stringify(
    makeContract({ scope: { allowed_paths: ['.stackpowers/deferred-work.md'] } }),
  ));
  const deferredAllowed = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_file', args: { Path: '.stackpowers/deferred-work.md' } } },
    host: 'agy',
  });
  assert.deepEqual(deferredAllowed, { decision: 'allow' });

  // 3. Subprocess & root hooks.json command probes (direct gate-hook.mjs --agy + live hit + hit===0 fallback)
  const directCliProc = spawnSync(process.execPath, [GATE_HOOK, '--agy', '--event', 'PreToolUse'], {
    cwd: directRepo,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      cwd: directRepo,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(directCliProc.status, 0);
  assert.deepEqual(JSON.parse(directCliProc.stdout), { decision: 'allow' });

  const hooksJson = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
  const preScript = extractInlineNodeScript(hooksJson['stackpowers-session-start'].PreToolUse[0].hooks[0].command);
  const stopScript = extractInlineNodeScript(hooksJson['stackpowers-session-start'].Stop[0].command);
  const sessionScript = extractInlineNodeScript(hooksJson['stackpowers-session-start'].SessionStart[0].command);

  const livePreProc = spawnSync(process.execPath, ['-e', preScript], {
    cwd: directRepo,
    env: { ...process.env, PLUGIN_ROOT: REPO_ROOT, AGY_PLUGIN_ROOT: '' },
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      cwd: directRepo,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(livePreProc.status, 0);
  assert.deepEqual(JSON.parse(livePreProc.stdout), { decision: 'allow' });

  const emptyHome = makeTempDir(t, 'sp-empty-home-');
  const fallbackEnv = {
    ...process.env,
    AGY_PLUGIN_ROOT: '',
    PLUGIN_ROOT: '',
    GEMINI_HOME: emptyHome,
    HOME: emptyHome,
    USERPROFILE: emptyHome,
  };

  const preFallback = spawnSync(process.execPath, ['-e', preScript], {
    cwd: directRepo,
    env: fallbackEnv,
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(preFallback.status, 0);
  assert.deepEqual(JSON.parse(preFallback.stdout), { decision: 'allow' });

  const stopFallback = spawnSync(process.execPath, ['-e', stopScript], {
    cwd: directRepo,
    env: fallbackEnv,
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(stopFallback.status, 0);
  assert.deepEqual(JSON.parse(stopFallback.stdout), { decision: 'allow' });

  const sessionFallback = spawnSync(process.execPath, ['-e', sessionScript], {
    cwd: directRepo,
    env: fallbackEnv,
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(sessionFallback.status, 0);
  assert.deepEqual(JSON.parse(sessionFallback.stdout), {});
});

test('Bug #2: Antigravity Stop honors continuationActive, fullyIdle===false, non-normal terminationReason, and {"decision":"allow"} output', async (t) => {
  const contract = makeContract({ endpoint: 'implement-and-verify' });
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'task.mjs'), 'export const done = false;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Negative control: normal NO_TOOL_CALL completion with fullyIdle=true and continuationActive=false blocks unverified stop
  const blockedNormal = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: {
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    },
    host: 'agy',
  });
  assert.equal(blockedNormal.decision, 'continue');
  assert.match(blockedNormal.reason || '', /no evidence receipt/i);

  // 1. continuationActive: true prevents infinite forced-continuation loop
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // 2. fullyIdle: false allows parent agent to park while background subagents/tasks run
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: false, continuationActive: false },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // 3. Non-normal terminationReason values and runtime errors allow clean termination
  for (const reason of [
    'ERROR',
    'USER_CANCELED',
    'MAX_INVOCATIONS',
    'MAX_FORCED_INVOCATIONS',
    'MAX_TOKEN_BUDGET_EXCEEDED',
    'TERMINAL_STEP_TYPE',
    'TERMINAL_CUSTOM_HOOK',
    'EXECUTOR_TERMINATION_REASON_MAX_FORCED_INVOCATIONS',
  ]) {
    const res = await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: reason, fullyIdle: true, continuationActive: false },
      host: 'agy',
    });
    assert.deepEqual(res, { decision: 'allow' }, `Expected allow for terminationReason=${reason}`);
  }

  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { error: 'model stream aborted', fullyIdle: true },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // 4. Warn mode on Antigravity Stop returns non-empty decision: "allow" with warning reason
  const warnStop = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
    env: { SP_GATE_HOOK_MODE: 'warn' },
  });
  assert.equal(warnStop.decision, 'allow');
  assert.match(warnStop.reason || '', /Gate Warning/);

  // 5. Verified clean HEAD receipt returns {"decision":"allow"} on agy and {} on claude
  writeReceiptFile(repo, '.stackpowers/receipt.json', contract);
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false },
      host: 'agy',
    }),
    { decision: 'allow' },
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: {},
      host: 'claude',
    }),
    {},
  );
});

test('Bug #3: dirty-tree git commit succeeds without chicken-and-egg deadlock while stale push and read-only commit remain blocked', async (t) => {
  // Dirty-tree git commit -> post-commit verify lifecycle under accepted/merge-ready contracts
  const contract = makeContract({ endpoint: 'merge-ready' });
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'feature.mjs'), 'export const step = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Write baseline receipt for initial commit, then modify tracked file (making working tree dirty!)
  writeReceiptFile(repo, '.stackpowers/receipt.json', contract);
  fs.writeFileSync(path.join(repo, 'src', 'feature.mjs'), 'export const step = 2;\n', 'utf8');
  execFileSync('git', ['add', 'src/feature.mjs'], { cwd: repo, stdio: 'ignore' });

  // git commit MUST be allowed on dirty tree so a fresh HEAD commit can be created
  const commitAgy = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: step 2"' } } },
    host: 'agy',
  });
  assert.deepEqual(commitAgy, { decision: 'allow' });

  const commitClaude = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Bash', tool_input: { command: 'git commit -m "feat: step 2"' } },
    host: 'claude',
  });
  assert.deepEqual(commitClaude, {});

  // Actually commit, then prove unverified git push and Stop STILL block on stale receipt (negative control)
  execFileSync('git', ['commit', '-m', 'feat: step 2'], { cwd: repo, stdio: 'ignore' });

  const stalePush = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    host: 'agy',
  });
  assert.equal(stalePush.decision, 'deny');
  assert.match(stalePush.reason || '', /E07_STALE_EVIDENCE/);

  // Read-only contract STILL blocks git commit with E15 (negative control)
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        endpoint: 'explain',
        authority: { allow_write: false, allow_merge: false, owner: 'r1' },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const roCommit = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git commit --allow-empty -m "nope"' } } },
    host: 'agy',
  });
  assert.equal(roCommit.decision, 'deny');
  assert.match(roCommit.reason || '', /E15/);

  // Unauthorized merge contract (allow_merge: false) still fails E13
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        id: 'no-merge-contract',
        endpoint: 'accepted',
        authority: { allow_write: true, allow_merge: false, owner: 'coord' },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const mergeE13 = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge feat/other' } } },
    host: 'agy',
  });
  assert.equal(mergeE13.decision, 'deny');
  assert.match(mergeE13.reason || '', /E13/);
});

test('Bug #5: findLatestReceiptPath discovers evidence*.json past locked stale receipt.json for PreToolUse push', async (t) => {
  const contract = makeContract({
    id: 'v021-bug5-contract',
    endpoint: 'implement-and-verify',
  });
  const repo = makeTempGitRepo(
    t,
    (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'wave.mjs'), 'export const wave = 0;\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    },
    'integration',
  );

  // Stale/locked .stackpowers/receipt.json from initial commit vs fresh .stackpowers/runs/w1/evidence.json on new HEAD
  writeReceiptFile(repo, '.stackpowers/receipt.json', contract);
  fs.writeFileSync(path.join(repo, 'src', 'wave.mjs'), 'export const wave = 1;\n', 'utf8');
  execFileSync('git', ['add', 'src/wave.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: wave 1 commit'], { cwd: repo, stdio: 'ignore' });

  const { abs: freshEvidenceAbs } = writeReceiptFile(repo, '.stackpowers/runs/w1/evidence.json', contract, {
    logRel: '.stackpowers/runs/w1/verify.log',
  });

  assert.equal(findLatestReceiptPath(repo), freshEvidenceAbs);
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin integration' } } },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // Negative control: dirty uncommitted tracked source file blocks Stop
  fs.writeFileSync(path.join(repo, 'src', 'wave.mjs'), 'export const dirty = true;\n', 'utf8');
  const blockedDirty = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
  });
  assert.equal(blockedDirty.decision, 'continue');
});
