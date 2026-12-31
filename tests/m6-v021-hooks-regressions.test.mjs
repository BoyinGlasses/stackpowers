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

test('Bug #3: dirty-tree git commit succeeds without chicken-and-egg deadlock and local DAG wave git merge validates branch evidence_ref', async (t) => {
  // Part A: Dirty-tree git commit -> post-commit verify lifecycle under accepted/merge-ready contracts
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

  // Part B: Multi-branch & linked-worktree DAG Wave local git merge
  const epicContract = makeContract({
    id: 'epic-dag-merge',
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'coord' },
  });
  const dagRepo = makeTempGitRepo(
    t,
    (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'core.mjs'), 'export const base = true;\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(epicContract, null, 2), 'utf8');
    },
    'integration',
  );

  // Wave 1 Node T01 on local branch wave1/t01
  execFileSync('git', ['checkout', '-b', 'wave1/t01'], { cwd: dagRepo, stdio: 'ignore' });
  fs.writeFileSync(path.join(dagRepo, 'src', 't01.mjs'), 'export const t01 = 1;\n', 'utf8');
  execFileSync('git', ['add', 'src/t01.mjs'], { cwd: dagRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat(t01): add slice 1'], { cwd: dagRepo, stdio: 'ignore' });
  const t01Sha = gitHead(dagRepo);
  execFileSync('git', ['checkout', 'integration'], { cwd: dagRepo, stdio: 'ignore' });
  writeReceiptFile(dagRepo, '.stackpowers/runs/T01/evidence.json', epicContract, {
    headSha: t01Sha,
    logRel: '.stackpowers/runs/T01/verify.log',
  });

  // Wave 1 Node T02 in a linked git worktree with worktree-local receipt artifact
  const wtT02 = path.join(makeTempDir(t, 'sp-v021-wt-parent-'), 'wt-t02');
  t.after(() => {
    try {
      execFileSync('git', ['-C', dagRepo, 'worktree', 'remove', '--force', wtT02], { stdio: 'ignore' });
    } catch {
      // ignore cleanup race
    }
  });
  execFileSync('git', ['-C', dagRepo, 'worktree', 'add', wtT02, '-b', 'wave1/t02', 'integration'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(wtT02, 'src', 't02.mjs'), 'export const t02 = 2;\n', 'utf8');
  execFileSync('git', ['-C', wtT02, 'add', 'src/t02.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', wtT02, 'commit', '-m', 'feat(t02): add slice 2'], { stdio: 'ignore' });
  const t02Sha = gitHead(wtT02);
  writeReceiptFile(wtT02, '.stackpowers/runs/T02/evidence.json', epicContract, {
    headSha: t02Sha,
    logRel: '.stackpowers/runs/T02/verify.log',
  });

  // Unverified RUNNING branch wave2/t03 for negative control
  execFileSync('git', ['branch', 'wave2/t03', 'integration'], { cwd: dagRepo, stdio: 'ignore' });

  const taskGraph = {
    graph_id: 'v021-wave-dag',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'integration',
    nodes: [
      {
        id: 'T01',
        title: 'Wave 1 task 1',
        state: 'ACCEPTED',
        owner: 'w1',
        branch: 'wave1/t01',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/T01/evidence.json',
        invalidated_by: [],
      },
      {
        id: 'T02',
        title: 'Wave 1 task 2',
        state: 'MERGE_READY',
        owner: 'w2',
        branch: 'wave1/t02',
        worktree: wtT02,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/T02/evidence.json',
        invalidated_by: [],
      },
      {
        id: 'T03',
        title: 'Wave 2 task 3',
        state: 'RUNNING',
        owner: 'w3',
        branch: 'wave2/t03',
        worktree: null,
        depends_on: ['T01', 'T02'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  fs.writeFileSync(path.join(dagRepo, '.stackpowers', 'task-graph.json'), JSON.stringify(taskGraph, null, 2), 'utf8');

  // Merge T01 (with -m message flag to verify flag-value parsing) -> ALLOWED!
  const mergeT01 = await evaluateGateHook({
    cwd: dagRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff -m "merge T01" wave1/t01' } } },
    host: 'agy',
  });
  assert.deepEqual(mergeT01, { decision: 'allow' });
  execFileSync('git', ['merge', '--no-ff', '-m', 'merge T01', 'wave1/t01'], { cwd: dagRepo, stdio: 'ignore' });

  // Merge T02 AFTER integration HEAD already advanced with T01's merge commit -> ALSO ALLOWED!
  const mergeT02 = await evaluateGateHook({
    cwd: dagRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge --no-ff wave1/t02' } } },
    host: 'agy',
  });
  assert.deepEqual(mergeT02, { decision: 'allow' });

  // Negative controls:
  // 1) Unverified RUNNING node wave2/t03 is denied
  const mergeUnverified = await evaluateGateHook({
    cwd: dagRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge wave2/t03' } } },
    host: 'agy',
  });
  assert.equal(mergeUnverified.decision, 'deny');
  assert.match(mergeUnverified.reason || '', /T03/);

  // 2) Advancing wave1/t02 by an unverified commit invalidates merge against stale node.evidence_ref
  fs.writeFileSync(path.join(wtT02, 'src', 't02.mjs'), 'export const t02 = 999;\n', 'utf8');
  execFileSync('git', ['-C', wtT02, 'add', 'src/t02.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', wtT02, 'commit', '-m', 'feat(t02): unverified extra commit'], { stdio: 'ignore' });

  const mergeDriftedBranch = await evaluateGateHook({
    cwd: dagRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge wave1/t02' } } },
    host: 'agy',
  });
  assert.equal(mergeDriftedBranch.decision, 'deny');

  // 3) Unauthorized merge contract (allow_merge: false) still fails E13 even for valid T01
  fs.writeFileSync(
    path.join(dagRepo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        id: 'epic-dag-merge',
        endpoint: 'accepted',
        authority: { allow_write: true, allow_merge: false, owner: 'coord' },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const mergeE13 = await evaluateGateHook({
    cwd: dagRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge wave1/t01' } } },
    host: 'agy',
  });
  assert.equal(mergeE13.decision, 'deny');
  assert.match(mergeE13.reason || '', /E13/);
});

test('Bug #5: findLatestReceiptPath discovers evidence*.json & task-graph evidence_ref past locked stale receipt.json, and Stop allows clean Wave boundaries', async (t) => {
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

  // 1. Stale/locked .stackpowers/receipt.json from initial commit vs fresh .stackpowers/runs/w1/evidence.json on new HEAD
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

  // Custom evidence_ref path in task-graph.json (not matching receipt/evidence filename) also discovered on next commit
  fs.writeFileSync(path.join(repo, 'src', 'wave.mjs'), 'export const wave = 2;\n', 'utf8');
  execFileSync('git', ['add', 'src/wave.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: custom evidence_ref commit'], { cwd: repo, stdio: 'ignore' });
  const { abs: customProofAbs } = writeReceiptFile(repo, '.stackpowers/proofs/t01-gate.json', contract, {
    logRel: '.stackpowers/proofs/t01.log',
  });
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify(
      {
        graph_id: 'custom-ev-graph',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'T01',
            title: 'Custom evidence path node',
            state: 'ACCEPTED',
            owner: 'w1',
            branch: 'integration',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/proofs/t01-gate.json',
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  assert.equal(findLatestReceiptPath(repo), customProofAbs);

  // 2. Multi-Wave Stop boundary after merging Wave 1 (--no-ff merge advances HEAD + worker branch deleted) while Wave 2 is PENDING/READY/RUNNING
  fs.rmSync(path.join(repo, '.stackpowers', 'receipt.json'), { force: true });
  fs.rmSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true, force: true });
  fs.rmSync(path.join(repo, '.stackpowers', 'proofs'), { recursive: true, force: true });

  execFileSync('git', ['checkout', '-b', 'wave1/node-a'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'node-a.mjs'), 'export const a = true;\n', 'utf8');
  execFileSync('git', ['add', 'src/node-a.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: wave 1 node A'], { cwd: repo, stdio: 'ignore' });
  const nodeASha = gitHead(repo);

  execFileSync('git', ['checkout', 'integration'], { cwd: repo, stdio: 'ignore' });
  writeReceiptFile(repo, '.stackpowers/runs/node-a/evidence.json', contract, {
    headSha: nodeASha,
    logRel: '.stackpowers/runs/node-a/verify.log',
  });

  // Merge wave1/node-a with --no-ff so integration HEAD != nodeASha, and delete wave1/node-a branch
  execFileSync('git', ['merge', '--no-ff', '-m', 'merge wave 1 node A', 'wave1/node-a'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['branch', '-d', 'wave1/node-a'], { cwd: repo, stdio: 'ignore' });

  const makeMultiWaveGraph = (nodeAOverrides = {}, nodeBOverrides = {}, topOverrides = {}) => ({
    graph_id: 'multi-wave-stop',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'integration',
    nodes: [
      {
        id: 'W1-A',
        title: 'Wave 1 Node A',
        state: 'MERGED',
        owner: 'w1',
        branch: 'wave1/node-a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/node-a/evidence.json',
        invalidated_by: [],
        ...nodeAOverrides,
      },
      {
        id: 'W2-B',
        title: 'Wave 2 Node B',
        state: 'PENDING',
        owner: null,
        branch: 'wave2/node-b',
        worktree: null,
        depends_on: ['W1-A'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        ...nodeBOverrides,
      },
    ],
    ...topOverrides,
  });

  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify(makeMultiWaveGraph(), null, 2),
    'utf8',
  );

  // Positive control: Wave 1 MERGED with valid ancestor evidence + Wave 2 PENDING allows Stop on agy and claude
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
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

  // Negative control 1: NEEDS_FIX node in wave blocks Stop
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify(makeMultiWaveGraph({}, { state: 'NEEDS_FIX' }), null, 2),
    'utf8',
  );
  const blockedNeedsFix = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
  });
  assert.equal(blockedNeedsFix.decision, 'continue');

  // Negative control 2: Invalidated completed node blocks Stop
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify(makeMultiWaveGraph({ invalidated_by: ['W0'] }, { state: 'READY' }), null, 2),
    'utf8',
  );
  const blockedInvalidated = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
  });
  assert.equal(blockedInvalidated.decision, 'continue');

  // Negative control 3: Dirty uncommitted tracked source file in repoRoot blocks wave-boundary Stop
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify(makeMultiWaveGraph({}, { state: 'RUNNING' }), null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(repo, 'src', 'wave.mjs'), 'export const dirty = true;\n', 'utf8');
  const blockedDirty = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
  });
  assert.equal(blockedDirty.decision, 'continue');

  // Positive control: Andon hold active allows emergency Stop even while frozen
  execFileSync('git', ['checkout', '--', 'src/wave.mjs'], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'task-graph.json'),
    JSON.stringify(
      makeMultiWaveGraph({}, { state: 'NEEDS_FIX' }, { hold: { active: true, reason: 'Andon freeze' } }),
      null,
      2,
    ),
    'utf8',
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
      host: 'agy',
    }),
    { decision: 'allow' },
  );
});
