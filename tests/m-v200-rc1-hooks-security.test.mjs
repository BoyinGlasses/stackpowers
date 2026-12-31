import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { inspectSpCliCommand } from '../hooks/lib/shell/sp-cli.mjs';
import { extractTargetWritePaths } from '../hooks/lib/path-policy.mjs';
import {
  canFastAllowPreToolUse,
  compareSemVer,
  hasContractAtDir,
  scanPreToolUseEvent,
} from '../hooks/fast-entry.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'sp-rc1-hooks-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, prefix = 'sp-rc1-repo-') {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_KEY=supersecret\n', 'utf8');
  execFileSync('git', ['add', 'README.md', 'src/app.mjs'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function writeContract(repoDir, overrides = {}) {
  const spDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  const contract = {
    id: overrides.id || 'ctr-rc1-hooks',
    revision: overrides.revision ?? 1,
    intent: overrides.intent || 'RC1 hooks security verification',
    endpoint: overrides.endpoint || 'implement-and-verify',
    authority: overrides.authority ?? { allow_write: true, allow_merge: false, allow_deploy: false },
    active: overrides.active ?? true,
    ...overrides,
  };
  fs.writeFileSync(path.join(spDir, 'contract.json'), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  return contract;
}

function reasonOf(verdict) {
  return (
    verdict?.hookSpecificOutput?.permissionDecisionReason ||
    verdict?.hookSpecificOutput?.additionalContext ||
    verdict?.reason ||
    verdict?.warning ||
    verdict?.systemMessage ||
    ''
  );
}

function assertDenied(host, verdict, pattern) {
  if (host === 'agy') {
    assert.equal(verdict.decision, 'deny', `Expected AGY deny, got: ${JSON.stringify(verdict)}`);
  } else if (host === 'opencode') {
    assert.equal(verdict.blocked, true, `Expected OpenCode block, got: ${JSON.stringify(verdict)}`);
  } else {
    assert.equal(verdict.hookSpecificOutput?.permissionDecision, 'deny', `Expected ${host} deny, got: ${JSON.stringify(verdict)}`);
  }
  assert.match(reasonOf(verdict), pattern);
}

function assertAllowed(host, verdict) {
  if (host === 'agy') {
    assert.equal(verdict.decision, 'allow', `Expected AGY allow, got: ${JSON.stringify(verdict)}`);
  } else if (host === 'opencode') {
    assert.notEqual(verdict.blocked, true, `Expected OpenCode allow, got: ${JSON.stringify(verdict)}`);
  } else {
    assert.notEqual(verdict.hookSpecificOutput?.permissionDecision, 'deny', `Expected ${host} allow, got: ${JSON.stringify(verdict)}`);
    assert.notEqual(verdict.decision, 'block', `Expected ${host} allow, got: ${JSON.stringify(verdict)}`);
  }
}

function isolatedEnv(homeDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    STACKPOWERS_PLUGIN_ROOT: REPO_ROOT,
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
    AGY_PLUGIN_ROOT: '',
    CODEX_PLUGIN_ROOT: '',
    PLUGIN_ROOT: '',
    GEMINI_HOME: '',
    CODEX_HOME: '',
    SP_GATE_HOOK_MODE: '',
    ...extra,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return env;
}

function runPackagedPreTool(host, { cwd, homeDir, input }) {
  if (host === 'agy') {
    const cmd = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'].PreToolUse[0].hooks[0].command;
    const m = cmd.match(/^node -e "(.*)"$/);
    assert.ok(m, 'AGY command must match node -e "..."');
    const res = spawnSync(process.execPath, ['-e', m[1].replace(/\\"/g, '"')], {
      cwd,
      env: isolatedEnv(homeDir),
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  }
  const file = host === 'claude' ? path.join(REPO_ROOT, 'hooks', 'hooks.json') : path.join(REPO_ROOT, 'hooks', 'codex-hooks.json');
  const rawCmd = JSON.parse(fs.readFileSync(file, 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const cmd = host === 'claude' ? rawCmd.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, REPO_ROOT) : rawCmd;
  const res = spawnSync(cmd, {
    shell: true,
    cwd,
    env: isolatedEnv(homeDir),
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

// ============================================================================
// F1-P0: run_workflow delegation gate
// ============================================================================

test('F1-P0: run_workflow (Script & ScriptPath) is denied under read-only (E15), scoped (E09/E33), and cross-repo contracts', async (t) => {
  const roRepo = initGitRepo(t, 'sp-f1-ro-');
  writeContract(roRepo, { id: 'f1-ro', endpoint: 'review', authority: { allow_write: false, allow_merge: false, allow_deploy: false } });

  for (const args of [
    { Description: 'inline script', Script: 'agent("edit README.md")' },
    { Description: 'file script', ScriptPath: path.join(roRepo, 'wf.py') },
    { Description: 'empty' },
  ]) {
    const v = await evaluateGateHook({
      host: 'agy',
      eventName: 'PreToolUse',
      cwd: roRepo,
      env: {},
      input: { hookEventName: 'PreToolUse', cwd: roRepo, toolCall: { name: 'run_workflow', args } },
    });
    assertDenied('agy', v, /E15/);
  }

  // Packaged AGY hooks.json subprocess denies run_workflow under read-only contract
  const home = makeTempDir(t, 'sp-f1-home-');
  const liveRo = runPackagedPreTool('agy', {
    cwd: roRepo,
    homeDir: home,
    input: { hookEventName: 'PreToolUse', cwd: roRepo, toolCall: { name: 'run_workflow', args: { Description: 'ro wf', Script: 'print(1)' } } },
  });
  assertDenied('agy', liveRo, /E15/);

  // Scoped writable contract denies run_workflow (E09/E33) unless explicitly authorized
  const scopedRepo = initGitRepo(t, 'sp-f1-scoped-');
  writeContract(scopedRepo, { id: 'f1-scoped', scope: { allowed_paths: ['src/**'] } });
  const scopedV = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { hookEventName: 'PreToolUse', cwd: scopedRepo, toolCall: { name: 'run_workflow', args: { Script: 'print(1)' } } },
  });
  assertDenied('agy', scopedV, /E09\/E33/);

  // Cross-repo: uncontracted repo A targeting contracted repo B via Cwd or ScriptPath -> denied
  const freeRepo = initGitRepo(t, 'sp-f1-free-');
  const crossCwd = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: freeRepo,
    env: {},
    input: { hookEventName: 'PreToolUse', cwd: freeRepo, toolCall: { name: 'run_workflow', args: { Cwd: roRepo, Script: 'print(1)' } } },
  });
  assertDenied('agy', crossCwd, /E15/);

  const crossScriptPath = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: freeRepo,
    env: {},
    input: { hookEventName: 'PreToolUse', cwd: freeRepo, toolCall: { name: 'run_workflow', args: { ScriptPath: path.join(scopedRepo, 'wf.py') } } },
  });
  assertDenied('agy', crossScriptPath, /E09\/E33/);

  // Explicitly permitted writable contract allows run_workflow, but STILL blocks secret ScriptPath (.env)
  writeContract(scopedRepo, {
    id: 'f1-allow-wf',
    authority: { allow_write: true, allow_workflows: true },
    scope: { allowed_paths: ['src/**'] },
  });
  const permitted = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { hookEventName: 'PreToolUse', cwd: scopedRepo, toolCall: { name: 'run_workflow', args: { ScriptPath: path.join(scopedRepo, 'src', 'wf.py') } } },
  });
  assertAllowed('agy', permitted);

  const secretWf = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { hookEventName: 'PreToolUse', cwd: scopedRepo, toolCall: { name: 'run_workflow', args: { ScriptPath: path.join(scopedRepo, '.env') } } },
  });
  assertDenied('agy', secretWf, /E33 \(SECRET_PATH\)/);
});

// ============================================================================
// F2-P0: Subagent / Swarm delegation controls across AGY, Claude, Codex
// ============================================================================

test('F2-P0: AGY/Claude/Codex matchers cover delegation tools and enforce read-only & scoped delegation controls', async (t) => {
  const agyMatcher = new RegExp(`^(?:${JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'].PreToolUse[0].matcher})$`);
  assert.ok(agyMatcher.test('invoke_subagent'));
  assert.ok(agyMatcher.test('swarm'));

  const claudeMatcher = new RegExp(`^(?:${JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks.PreToolUse[0].matcher})$`);
  assert.ok(claudeMatcher.test('Agent'));
  assert.ok(claudeMatcher.test('Task'));

  const codexMatcher = new RegExp(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8')).hooks.PreToolUse[0].matcher);
  assert.ok(codexMatcher.test('Agent'));
  assert.ok(codexMatcher.test('Task'));
  assert.ok(codexMatcher.test('spawn_agent'));

  const roRepo = initGitRepo(t, 'sp-f2-ro-');
  writeContract(roRepo, { id: 'f2-ro', endpoint: 'review', authority: { allow_write: false, allow_merge: false, allow_deploy: false } });

  // Under read-only contract: swarm, self, unspecified, write-capable, and write-flagged roles are DENIED (E15)
  const deniedUnderRo = [
    ['agy', { toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'edit code' } } }],
    ['agy', { toolCall: { name: 'swarm', args: { action: 'status' } } }],
    ['agy', { toolCall: { name: 'invoke_subagent', args: { task: 'edit src/app.mjs' } } }],
    ['agy', { toolCall: { name: 'invoke_subagent', args: { SubagentType: 'self', task: 'edit' } } }],
    ['agy', { toolCall: { name: 'invoke_subagent', args: { role: 'implementer', task: 'edit' } } }],
    ['claude', { tool_name: 'Agent', tool_input: { description: 'do work', prompt: 'edit src' } }],
    ['claude', { tool_name: 'Agent', tool_input: { name: 'Explore', prompt: 'edit src' } }], // bare nickname without subagent_type fails closed!
    ['claude', { tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'edit' } }],
    ['claude', { tool_name: 'Agent', tool_input: { subagent_type: 'Explore', isolation: 'worktree', prompt: 'sneak' } }],
    ['claude', { tool_name: 'Task', tool_input: { subagent_type: 'Explore', mode: 'bypassPermissions', prompt: 'sneak' } }],
    ['codex', { tool_name: 'spawn_agent', tool_input: { agent_type: 'coder', prompt: 'edit' } }],
    ['codex', { tool_name: 'spawn_agent', tool_input: { prompt: 'unspecified' } }],
  ];
  for (const [host, input] of deniedUnderRo) {
    const v = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: roRepo, env: {}, input: { cwd: roRepo, ...input } });
    assertDenied(host, v, /E15/);
  }

  // Under read-only contract: explicitly read-only subagent roles ARE allowed
  const allowedReadOnlyRoles = [
    ['agy', { toolCall: { name: 'invoke_subagent', args: { SubagentType: 'research', task: 'read docs' } } }],
    ['agy', { toolCall: { name: 'invoke_subagent', args: { role: 'security-auditor', task: 'audit' } } }],
    ['claude', { tool_name: 'Agent', tool_input: { subagent_type: 'Explore', prompt: 'find callers' } }],
    ['claude', { tool_name: 'Task', tool_input: { subagent_type: 'code-reviewer', prompt: 'review diff' } }],
    ['codex', { tool_name: 'spawn_agent', tool_input: { agent_type: 'research', prompt: 'inspect' } }],
  ];
  for (const [host, input] of allowedReadOnlyRoles) {
    const v = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: roRepo, env: {}, input: { cwd: roRepo, ...input } });
    assertAllowed(host, v);
  }

  // Under active scoped writable contract: deny unscoped/write-capable delegation (E09/E33) unless orchestration permitted
  const scopedRepo = initGitRepo(t, 'sp-f2-scoped-');
  writeContract(scopedRepo, { id: 'f2-scoped', scope: { allowed_paths: ['src/**'] } });

  const home = makeTempDir(t, 'sp-f2-home-');
  // Live packaged hook subprocess checks across all 3 hosts!
  assertDenied('agy', runPackagedPreTool('agy', {
    cwd: scopedRepo,
    homeDir: home,
    input: { hookEventName: 'PreToolUse', cwd: scopedRepo, toolCall: { name: 'invoke_subagent', args: { role: 'builder', task: 'edit' } } },
  }), /E09\/E33/);
  assertDenied('claude', runPackagedPreTool('claude', {
    cwd: scopedRepo,
    homeDir: home,
    input: { hook_event_name: 'PreToolUse', cwd: scopedRepo, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'edit' } },
  }), /E09\/E33/);
  assertDenied('codex', runPackagedPreTool('codex', {
    cwd: scopedRepo,
    homeDir: home,
    input: { hook_event_name: 'PreToolUse', cwd: scopedRepo, tool_name: 'spawn_agent', tool_input: { agent_type: 'worker', prompt: 'edit' } },
  }), /E09\/E33/);

  // Explicitly read-only subagent still allowed under scoped writable contract
  assertAllowed('claude', await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { cwd: scopedRepo, tool_name: 'Agent', tool_input: { subagent_type: 'Explore', prompt: 'find refs' } },
  }));

  // Permitting via contract.authority.allow_subagents === true allows delegation
  writeContract(scopedRepo, {
    id: 'f2-allow-sub',
    authority: { allow_write: true, allow_subagents: true },
    scope: { allowed_paths: ['src/**'] },
  });
  assertAllowed('claude', await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { cwd: scopedRepo, tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose', prompt: 'implement' } },
  }));
  assertAllowed('agy', await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { cwd: scopedRepo, toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', brief: 'work' } } },
  }));

  // Permitting via route === 'program-orchestration' also allows delegation (unless allow_subagents === false)
  writeContract(scopedRepo, {
    id: 'f2-orch',
    route: 'program-orchestration',
    authority: { allow_write: true },
    scope: { allowed_paths: ['src/**'] },
  });
  assertAllowed('codex', await evaluateGateHook({
    host: 'codex',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: { cwd: scopedRepo, tool_name: 'spawn_agent', tool_input: { agent_type: 'worker', prompt: 'implement' } },
  }));
});

// ============================================================================
// F6-P1: Corrupt contract JSON diagnostics & malformed stdin outside contracts
// ============================================================================

test('F6-P1: corrupt contract JSON blocks writes/mutations/secrets/delegation (E33) while allowing non-secret diagnostics', async (t) => {
  const repo = initGitRepo(t, 'sp-f6-corrupt-');
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), '{ "id": "broken", ', 'utf8');

  // 1. Writes, shell mutations, arbitrary shell, delegation, and Stop MUST fail closed (E33)
  const blockedCalls = [
    ['agy', { toolCall: { name: 'write_file', args: { Path: path.join(repo, 'src', 'app.mjs'), Content: 'x' } } }],
    ['claude', { tool_name: 'Write', tool_input: { file_path: path.join(repo, 'src', 'app.mjs'), content: 'x' } }],
    ['claude', { tool_name: 'Bash', tool_input: { command: 'rm -rf src/app.mjs' } }],
    ['claude', { tool_name: 'Bash', tool_input: { command: 'node -e "console.log(1)"' } }],
    ['claude', { tool_name: 'Bash', tool_input: { command: 'sp migrate --repo .' } }], // mutating migrate without --check
    ['claude', { tool_name: 'Bash', tool_input: { command: 'git status && touch evil.txt' } }],
    ['agy', { toolCall: { name: 'run_workflow', args: { Script: 'print(1)' } } }],
    ['agy', { toolCall: { name: 'invoke_subagent', args: { role: 'research', task: 'read' } } }],
    ['agy', { toolCall: { name: 'swarm', args: { action: 'add', name: 'w1', brief: 'x' } } }],
  ];
  for (const [host, input] of blockedCalls) {
    const v = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: repo, env: {}, input: { cwd: repo, ...input } });
    assertDenied(host, v, /E33/);
  }

  const stopV = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: { cwd: repo } });
  assert.equal(stopV.decision, 'block');
  assert.match(stopV.reason || '', /E33/);

  // 2. Secret reads MUST remain blocked with E33 (SECRET_PATH) even under corrupt contract
  const secretCalls = [
    ['agy', { toolCall: { name: 'read_file', args: { Path: path.join(repo, '.env') } } }],
    ['claude', { tool_name: 'Read', tool_input: { file_path: path.join(repo, '.env') } }],
    ['claude', { tool_name: 'Grep', tool_input: { path: path.join(repo, '.env'), pattern: 'SECRET' } }],
    ['claude', { tool_name: 'Glob', tool_input: { pattern: '*.pem' } }],
  ];
  for (const [host, input] of secretCalls) {
    const v = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: repo, env: {}, input: { cwd: repo, ...input } });
    assertDenied(host, v, /E33 \(SECRET_PATH\)/);
  }

  // 3. Non-secret read-only diagnostic tools ARE allowed with JSON parse diagnostic context
  const diagCalls = [
    ['agy', { toolCall: { name: 'read_file', args: { Path: path.join(repo, '.stackpowers', 'contract.json') } } }],
    ['agy', { toolCall: { name: 'view_file', args: { AbsolutePath: path.join(repo, 'README.md') } } }],
    ['agy', { toolCall: { name: 'grep_search', args: { SearchPath: path.join(repo, 'src'), Query: 'ok' } } }],
    ['claude', { tool_name: 'Read', tool_input: { file_path: path.join(repo, '.stackpowers', 'contract.json') } }],
    ['claude', { tool_name: 'Grep', tool_input: { path: path.join(repo, 'src'), pattern: 'ok' } }],
    ['claude', { tool_name: 'Glob', tool_input: { pattern: 'src/**/*.mjs' } }],
    ['claude', { tool_name: 'Bash', tool_input: { command: 'git status' } }],
    ['codex', { tool_name: 'Bash', tool_input: { command: 'sp doctor --json' } }],
    ['agy', { toolCall: { name: 'run_command', args: { CommandLine: 'sp migrate --check --repo .' } } }],
  ];
  for (const [host, input] of diagCalls) {
    const v = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: repo, env: {}, input: { cwd: repo, ...input } });
    assertAllowed(host, v);
    assert.match(reasonOf(v), /Corrupt Contract Diagnostic/i);
    assert.match(reasonOf(v), /invalid JSON/i);
  }
});

test('F6-P1: malformed hook stdin allows outside contracted repos and stays fail-closed inside contracted repos', async (t) => {
  const uncontracted = initGitRepo(t, 'sp-f6-free-');
  const contracted = initGitRepo(t, 'sp-f6-active-');
  writeContract(contracted, { id: 'f6-active' });

  for (const host of ['agy', 'claude', 'codex', 'opencode']) {
    const expectedAllow = host === 'agy' ? { decision: 'allow' } : {};
    for (const bad of [null, [], {}, { tool_name: 'Bash', tool_input: {} }]) {
      const freeV = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: uncontracted, env: {}, input: bad });
      assert.deepEqual(freeV, expectedAllow, `${host} uncontracted malformed input must allow`);

      const activeV = await evaluateGateHook({ host, eventName: 'PreToolUse', cwd: contracted, env: {}, input: bad });
      assertDenied(host, activeV, /Invalid hook input/i);
    }
    const freeStop = await evaluateGateHook({ host, eventName: 'Stop', cwd: uncontracted, env: {}, input: null });
    assert.deepEqual(freeStop, expectedAllow);
  }
});

// ============================================================================
// F4-P1 (hook side): reject inline eval & shell interpreters in sp verify --driver
// ============================================================================

test('F4-P1 (hook): sp verify run --driver rejects inline eval flags and raw shell interpreters', async (t) => {
  const forbiddenDrivers = [
    'node -e "process.exit(0)"',
    'node --eval="process.exit(0)"',
    'node -p 1',
    'node --print 1',
    'node -pe "process.exit(0)"',
    'python3 -c "import sys; sys.exit(0)"',
    'deno eval "Deno.exit(0)"',
    'bash -c "exit 0"',
    '/bin/sh -c "exit 0"',
    'pwsh -Command "exit 0"',
    'cmd.exe /c exit 0',
    'env bash verify.sh',
    'verify/ok.mjs; rm -rf src',
  ];
  for (const drv of forbiddenDrivers) {
    const parsed = inspectSpCliCommand('sp', ['verify', 'run', '--driver', drv, '--out', '.stackpowers/receipt.json']);
    assert.equal(parsed?.spAuthorized, false, `Expected spAuthorized=false for --driver ${drv}`);
    assert.equal(parsed?.spBlockedKind, 'verify-driver-forbidden', `Expected blocked kind for --driver ${drv}`);
  }

  // Positive controls: real script drivers stay spAuthorized: true
  for (const okDrv of ['verify/ok.mjs', '.stackpowers/verifiers/cli.mjs', 'node --test tests/app.test.mjs', 'npm test']) {
    const parsed = inspectSpCliCommand('sp', ['verify', 'run', '--driver', okDrv, '--out', '.stackpowers/receipt.json']);
    assert.equal(parsed?.spAuthorized, true, `Expected spAuthorized=true for valid --driver ${okDrv}`);
    assert.equal(parsed?.spBlockedKind, undefined);
  }

  // End-to-end PreToolUse gate-hook check (with and without --out)
  const repo = initGitRepo(t, 'sp-f4-hook-');
  writeContract(repo, { id: 'f4-hook', scope: { allowed_paths: ['src/**'] } });

  for (const cmd of [
    'sp verify run --contract .stackpowers/contract.json --driver "node -e \'process.exit(0)\'" --out .stackpowers/receipt.json',
    'sp verify run --contract .stackpowers/contract.json --driver "bash -c \'exit 0\'"',
  ]) {
    const v = await evaluateGateHook({
      host: 'claude',
      eventName: 'PreToolUse',
      cwd: repo,
      env: {},
      input: { cwd: repo, tool_name: 'Bash', tool_input: { command: cmd } },
    });
    assertDenied('claude', v, /E33 \(VERIFY_DRIVER_FORBIDDEN\)/);
  }

  const allowedVerify = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: {
      cwd: repo,
      tool_name: 'Bash',
      tool_input: { command: 'sp verify run --contract .stackpowers/contract.json --driver verify/ok.mjs --out .stackpowers/receipt.json' },
    },
  });
  assertAllowed('claude', allowedVerify);
});

// ============================================================================
// F10-P2 (hook side): .git/info/exclude target instead of .gitignore
// ============================================================================

test('F10-P2 (hook): sp_init and sp init target .git/info/exclude instead of stale .gitignore', (t) => {
  const repo = initGitRepo(t, 'sp-f10-hook-');
  const mcpPaths = extractTargetWritePaths({ repo_dir: repo }, repo, 'mcp__stackpowers__sp_init');
  assert.ok(mcpPaths.some((p) => p.replace(/\\/g, '/').endsWith('/.git/info/exclude')), `Expected .git/info/exclude in ${JSON.stringify(mcpPaths)}`);
  assert.equal(mcpPaths.some((p) => p.replace(/\\/g, '/').endsWith('/.gitignore')), false);

  const cliInit = inspectSpCliCommand('sp', ['init', '--repo', '.']);
  assert.ok(cliInit?.outPaths?.some((p) => p.endsWith('.git/info/exclude')), `Expected .git/info/exclude in ${JSON.stringify(cliInit?.outPaths)}`);
  assert.equal(cliInit?.outPaths?.some((p) => p.endsWith('.gitignore')), false);
});

// ============================================================================
// K2: hooks/fast-entry.mjs dedupe & unit checks
// ============================================================================

test('K2: hook manifests delegate to hooks/fast-entry.mjs and fast-entry helpers handle SemVer & fast-path', (t) => {
  for (const rel of ['hooks.json', 'hooks/hooks.json', 'hooks/codex-hooks.json']) {
    const raw = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(raw, /fast-entry\.mjs/, `${rel} must invoke hooks/fast-entry.mjs`);
  }
  const totalBytes = ['hooks.json', 'hooks/hooks.json', 'hooks/codex-hooks.json']
    .reduce((acc, rel) => acc + fs.statSync(path.join(REPO_ROOT, rel)).size, 0);
  assert.ok(totalBytes < 42000, `Expected deduped hook manifests < 42 KB (down from ~51.3 KB), got ${totalBytes}`);

  assert.equal(compareSemVer('2.0.0', '2.0.0'), 0);
  assert.ok(compareSemVer('0.3.10', '2.0.0') < 0);
  assert.ok(compareSemVer('2.0.0-rc.10', '2.0.0') < 0);
  assert.ok(compareSemVer('2.0.1-rc.1', '2.0.0') > 0);

  const freeRepo = initGitRepo(t, 'sp-k2-free-');
  const contractedRepo = initGitRepo(t, 'sp-k2-active-');
  writeContract(contractedRepo, { id: 'k2-active' });

  assert.equal(hasContractAtDir(freeRepo, true), false);
  assert.equal(hasContractAtDir(contractedRepo, true), true);

  const freeScan = scanPreToolUseEvent({ cwd: freeRepo, tool_name: 'Read', tool_input: { file_path: path.join(freeRepo, 'README.md') } });
  assert.equal(canFastAllowPreToolUse(true, freeScan, {}), true);

  const crossScan = scanPreToolUseEvent({ cwd: freeRepo, tool_name: 'Read', tool_input: { file_path: path.join(contractedRepo, '.env') } });
  assert.equal(canFastAllowPreToolUse(true, crossScan, {}), false);
});
