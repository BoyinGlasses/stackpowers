import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import openCodePlugin, { StackpowersPlugin } from '../.opencode/plugins/stackpowers.js';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const GATE_HOOK = path.join(REPO_ROOT, 'hooks', 'gate-hook.mjs');

function makeTempGitRepo(t, setupFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-m2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  cloneCachedGitRepo(dir, {
    userName: 'Dev User',
    userEmail: 'dev@example.com',
    commitSeed: false,
  });
  setupFn(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: baseline'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function sampleContract(overrides = {}) {
  return {
    id: 'm2-hook-contract',
    revision: 1,
    intent: 'Fix escaping bug safely.',
    goal: 'Fix escaping bug and verify.',
    non_goals: [],
    invariants: [],
    acceptance: ['CLI output matches expected CSV'],
    verification: { strategy: 'cli', driver: 'verify.mjs', independent_required: false },
    scope: { rule: 'src only', allowed_paths: ['src/**'], forbidden_writes: false },
    endpoint: 'accepted',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w1' },
    budget: { max_retries: 2 },
    ...overrides,
  };
}

test('M2: gate-hook fast-exits in <10ms without contract.json and hard-blocks/warns when contract is active', async (t) => {
  // 1. Zero-ceremony fast path (<10ms average over 20 runs) when no .stackpowers/contract.json exists
  const directRepo = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
  });

  const t0 = performance.now();
  for (let i = 0; i < 20; i++) {
    const out = await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { tool_input: { command: 'git push origin main' } },
      host: 'claude',
    });
    assert.deepEqual(out, {});
  }
  const avgMs = (performance.now() - t0) / 20;
  assert.ok(avgMs < 10, `Expected <10ms zero-ceremony hook fast path, got ${avgMs.toFixed(2)}ms`);

  // 2. Active contract blocks unverified git push, unauthorized gh pr merge (E13), and unverified Stop
  const activeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify.mjs'), "import assert from 'node:assert/strict';\nimport { ok } from './src/app.mjs';\nassert.equal(ok, true);\n");
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(sampleContract(), null, 2), 'utf8');
  });

  // Harmless ls/test command passes PreToolUse untouched
  const harmless = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { tool_input: { command: 'npm test' } },
    host: 'claude',
  });
  assert.deepEqual(harmless, {});

  // Unverified git push is hard-blocked on Claude
  const pushDenied = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { tool_input: { command: 'git push origin feat/x' } },
    host: 'claude',
  });
  assert.equal(pushDenied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(pushDenied.hookSpecificOutput?.permissionDecisionReason || '', /Missing evidence receipt/i);

  // A warning must leave the host's permission decision untouched.
  const pushWarn = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { tool_input: { command: 'git push origin feat/x' } },
    host: 'claude',
    env: { SP_GATE_HOOK_MODE: 'warn' },
  });
  assert.equal(pushWarn.hookSpecificOutput?.hookEventName, 'PreToolUse');
  assert.equal(Object.hasOwn(pushWarn.hookSpecificOutput, 'permissionDecision'), false);
  assert.match(pushWarn.hookSpecificOutput?.additionalContext || '', /Gate Warning/);

  // Unauthorized gh pr merge blocked by E13 on Antigravity real toolCall protojson
  const mergeBlocked = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'gh pr merge 12 --squash' } } },
    host: 'agy',
  });
  assert.equal(mergeBlocked.decision, 'deny');
  assert.match(mergeBlocked.reason || '', /E13/);

  // Unverified Stop blocked
  const stopBlocked = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'Stop',
    input: {},
    host: 'claude',
  });
  assert.equal(stopBlocked.decision, 'block');

  // Honest BLOCKED receipt allows transparent Stop (E10)
  fs.writeFileSync(path.join(activeRepo, '.stackpowers', 'runs', 'verify.log'), 'env blocked\n', 'utf8');
  const blockedReceipt = createReceipt({
    contractId: 'm2-hook-contract',
    contractRevision: 1,
    repoDir: activeRepo,
    verifierId: 'v1',
    verifierPath: path.join(activeRepo, 'verify.mjs'),
    scenario: 'env-down',
    properties: ['cli'],
    environment: 'node',
    command: 'node verify.mjs',
    exitStatus: 2,
    expected: 'pass',
    observed: 'DB unavailable',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier',
  });
  blockedReceipt.execution_witness = computeExecutionWitness(blockedReceipt);
  fs.writeFileSync(path.join(activeRepo, '.stackpowers', 'runs', 'receipt.json'), JSON.stringify(blockedReceipt, null, 2), 'utf8');

  const stopAllowedOnBlocked = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'Stop',
    input: {},
    host: 'claude',
  });
  assert.deepEqual(stopAllowedOnBlocked, {});

  // Fresh PASS receipt bound to clean HEAD allows both git push and Stop
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: activeRepo, encoding: 'utf8' }).trim();
  const passReceipt = createReceipt({
    contractId: 'm2-hook-contract',
    contractRevision: 1,
    artifactKind: 'git-commit',
    artifactIdentity: headSha,
    repoDir: activeRepo,
    verifierId: 'v1',
    verifierPath: path.join(activeRepo, 'verify.mjs'),
    scenario: 'pass',
    properties: ['cli'],
    environment: 'node',
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier',
  });
  passReceipt.execution_witness = computeExecutionWitness(passReceipt);
  fs.writeFileSync(path.join(activeRepo, '.stackpowers', 'runs', 'receipt.json'), JSON.stringify(passReceipt, null, 2), 'utf8');

  const pushAllowed = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { tool_input: { command: 'git push origin feat/x' } },
    host: 'claude',
  });
  assert.deepEqual(pushAllowed, {});

  // CLI subprocess execution of hooks/gate-hook.mjs
  const subProc = spawnSync(process.execPath, [GATE_HOOK, '--event', 'Stop'], {
    cwd: activeRepo,
    input: JSON.stringify({ hook_event_name: 'Stop' }),
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(subProc.status, 0);
  assert.deepEqual(JSON.parse(subProc.stdout), {});
});

test('M2: gate-hook enforces E15 write-tool blocks, quoted-arg safety, subdirectory/cd/-C discovery, agy Stop continue, and OpenCode V1/V2 hooks', async (t) => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m6-hook-ws-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));

  const subRepo = path.join(workspaceDir, 'subrepo');
  fs.mkdirSync(path.join(subRepo, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(subRepo, 'src', 'nested'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: subRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: subRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Dev User'], { cwd: subRepo, stdio: 'ignore' });
  fs.writeFileSync(path.join(subRepo, 'src', 'nested', 'mod.mjs'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: subRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init subrepo'], { cwd: subRepo, stdio: 'ignore' });

  // 1. Read-only review forbids state writes as well as product writes (E15/E25).
  fs.writeFileSync(
    path.join(subRepo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      sampleContract({
        id: 'ro-review',
        endpoint: 'review',
        authority: { allow_write: false, allow_merge: false, owner: 'r1' },
        scope: { rule: 'read-only', allowed_paths: [], forbidden_writes: true },
      }),
      null,
      2,
    ),
    'utf8',
  );

  const claudeWriteDenied = await evaluateGateHook({
    cwd: subRepo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Write', tool_input: { file_path: 'src/nested/mod.mjs', content: 'x' } },
    host: 'claude',
  });
  assert.equal(claudeWriteDenied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(claudeWriteDenied.hookSpecificOutput?.permissionDecisionReason || '', /E15/);

  const agyMcpWriteDenied = await evaluateGateHook({
    cwd: workspaceDir,
    eventName: 'PreToolUse',
    input: {
      workspacePath: subRepo,
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'agy-fast_fast',
          ToolName: 'apply_edits',
          Arguments: JSON.stringify({ edits: [{ path: path.join(subRepo, 'src', 'nested', 'mod.mjs') }] }),
        },
      },
    },
    host: 'agy',
  });
  assert.equal(agyMcpWriteDenied.decision, 'deny');
  assert.match(agyMcpWriteDenied.reason || '', /E15/);

  const deferredDenied = await evaluateGateHook({
    cwd: subRepo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/deferred-work.md', content: '- DW-1' } },
    host: 'claude',
  });
  assert.equal(deferredDenied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(deferredDenied.hookSpecificOutput.permissionDecisionReason, /E15/);

  fs.writeFileSync(path.join(subRepo, '.stackpowers', 'contract.json'), JSON.stringify(
    sampleContract({ scope: { allowed_paths: ['.stackpowers/deferred-work.md'] } }),
  ));
  const deferredAllowed = await evaluateGateHook({
    cwd: subRepo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/deferred-work.md', content: '- DW-1' } },
    host: 'claude',
  });
  assert.deepEqual(deferredAllowed, {});

  // 2. Writable implement-and-verify contract:
  //    - allows `git commit -m "fix gh pr merge and git push"` and `rg "git push"` (no quoted-string false positives!)
  //    - blocks `cd subrepo && git push`, `Set-Location subrepo; gh -R o/r pr merge 1`, `git -C subrepo --no-pager push`, and nested cwd Stop
  fs.writeFileSync(
    path.join(subRepo, '.stackpowers', 'contract.json'),
    JSON.stringify(sampleContract({ id: 'impl-verify', endpoint: 'implement-and-verify' }), null, 2),
    'utf8',
  );

  const commitWithQuotedPushMerge = await evaluateGateHook({
    cwd: subRepo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Bash', tool_input: { command: 'git commit -m "fix: guard gh pr merge and git push"' } },
    host: 'claude',
  });
  assert.deepEqual(commitWithQuotedPushMerge, {});

  const grepGitPush = await evaluateGateHook({
    cwd: subRepo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Bash', tool_input: { command: 'rg "git push" src/' } },
    host: 'claude',
  });
  assert.deepEqual(grepGitPush, {});

  const cdAndPushBlocked = await evaluateGateHook({
    cwd: workspaceDir,
    eventName: 'PreToolUse',
    input: { tool_name: 'Bash', tool_input: { command: 'cd subrepo && git --no-pager push origin main' } },
    host: 'claude',
  });
  assert.equal(cdAndPushBlocked.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(cdAndPushBlocked.hookSpecificOutput?.permissionDecisionReason || '', /Missing evidence receipt/);

  const pwshSetLocMergeBlocked = await evaluateGateHook({
    cwd: workspaceDir,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'Set-Location subrepo; gh -R org/repo pr merge 9' } } },
    host: 'agy',
  });
  assert.equal(pwshSetLocMergeBlocked.decision, 'deny');
  assert.match(pwshSetLocMergeBlocked.reason || '', /E13/);

  const gitDashCPushBlocked = await evaluateGateHook({
    cwd: workspaceDir,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: `git -C "${subRepo}" push origin main` } } },
    host: 'agy',
  });
  assert.equal(gitDashCPushBlocked.decision, 'deny');
  assert.match(gitDashCPushBlocked.reason || '', /Missing evidence receipt/);

  // Antigravity Stop from nested subdirectory returns protojson { decision: "continue", reason } (and warn returns { decision: "", reason })
  const agyNestedStop = await evaluateGateHook({
    cwd: path.join(subRepo, 'src', 'nested'),
    eventName: 'Stop',
    input: {},
    host: 'agy',
  });
  assert.equal(agyNestedStop.decision, 'continue');
  assert.match(agyNestedStop.reason || '', /no evidence receipt/i);

  const agyWarnPre = await evaluateGateHook({
    cwd: subRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    host: 'agy',
    env: { SP_GATE_HOOK_MODE: 'warn' },
  });
  assert.equal(agyWarnPre.decision, 'allow');
  assert.match(agyWarnPre.reason || '', /Gate Warning/);

  // 3. OpenCode V1 and V2 tool.execute.before enforcement
  const v1Hooks = await StackpowersPlugin({ directory: subRepo });
  await assert.rejects(
    () => v1Hooks['tool.execute.before']({ tool: 'bash' }, { args: { command: 'gh pr merge 5' } }),
    /E13/,
  );

  let registeredV2Before = null;
  await openCodePlugin.setup({
    directory: subRepo,
    skill: { transform: async () => {} },
    session: { hook: async () => {} },
    tool: {
      hook: async (name, fn) => {
        if (name === 'execute.before') registeredV2Before = fn;
      },
    },
  });
  assert.equal(typeof registeredV2Before, 'function');
  await assert.rejects(
    () => registeredV2Before({ tool: 'shell', input: { command: 'git push origin main' } }),
    /Missing evidence receipt/,
  );
});

test('M2: sp garden audit detects contagion, sicko vs 5 exceptions, git fault clusters, and rule-enforcer gaps with zero product edits (E29)', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'legacy.ts'),
      [
        '// @ts-ignore',
        'setTimeout(() => init(), 0);',
        '/** @deprecated use initV2 */',
        '// DO NOT REMOVE: magic order',
        '// This function simply returns x',
        '// Workaround for Win32 EPIPE pipe close quirk (https://github.com/nodejs/node/issues/1)',
        'export const init = (x: number) => x;',
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'NOTES.md'),
      'This architecture is not just a tool, but rather a paradigm shift for teams.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'AGENTS.md'),
      [
        '- Never use raw SQL strings in handlers.',
        '- Never use eval(); enforced by eslint no-eval rule.',
      ].join('\n') + '\n',
      'utf8',
    );
  });

  // Create 2 fault-fix commits on src/legacy.ts to form a fault cluster
  fs.appendFileSync(path.join(repo, 'src', 'legacy.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'src/legacy.ts'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fix(legacy): handle race'], { cwd: repo, stdio: 'ignore' });

  fs.appendFileSync(path.join(repo, 'src', 'legacy.ts'), 'export const v2 = 2;\n', 'utf8');
  execFileSync('git', ['add', 'src/legacy.ts'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'fix(legacy): revert timer bug'], { cwd: repo, stdio: 'ignore' });

  const beforeLegacy = fs.readFileSync(path.join(repo, 'src', 'legacy.ts'), 'utf8');

  const out = execFileSync(process.execPath, [SP_CLI, 'garden', 'audit', '--repo', repo, '--save', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.summary.contagion_by_category['suppressed-check'], 1);
  assert.equal(parsed.summary.contagion_by_category['timer-hack'], 1);
  assert.equal(parsed.summary.contagion_by_category['deprecated-shim'], 1);
  assert.equal(parsed.summary.contagion_by_category['confession-comment'], 1);
  assert.equal(parsed.summary.contagion_by_category['comment-sicko'], 1); // Win32/URL comment was exempted!
  assert.equal(parsed.summary.contagion_by_category['prose-slop'], 1);
  assert.equal(parsed.fault_clusters.length, 1);
  assert.equal(parsed.fault_clusters[0].file, 'src/legacy.ts');
  assert.equal(parsed.fault_clusters[0].fault_commits, 2);
  assert.equal(parsed.rule_enforcer_gaps.length, 1); // eslint-linked directive was NOT flagged as a gap!
  assert.match(parsed.rule_enforcer_gaps[0].rule_excerpt, /raw SQL/);

  // E29: Product file untouched, queue written to .stackpowers/gardening-queue.json
  assert.equal(fs.readFileSync(path.join(repo, 'src', 'legacy.ts'), 'utf8'), beforeLegacy);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'gardening-queue.json')), true);
});
