import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { runPreCompactHook } from '../hooks/pre-compact.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;

function makeTempDir(t, prefix = 'sp-v200-fp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, prefix = 'sp-v200-fp-repo-') {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function writeContract(repoDir, overrides = {}) {
  const spDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  const contract = {
    id: overrides.id || 'ctr-v200-fp',
    revision: overrides.revision ?? 2,
    intent: overrides.intent || 'Verify fast-path and cross-repo firewall',
    endpoint: overrides.endpoint || 'implement-and-verify',
    authority: overrides.authority ?? { allow_write: true, allow_merge: false, allow_deploy: false },
    active: overrides.active ?? true,
    ...overrides,
  };
  fs.writeFileSync(path.join(spDir, 'contract.json'), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  return contract;
}

function isolatedEnv(homeDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    STACKPOWERS_PLUGIN_ROOT: '',
    AGY_PLUGIN_ROOT: '',
    CLAUDE_PLUGIN_ROOT: '',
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

function readHookConfigs() {
  const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
  const claude = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
  const codex = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8')).hooks;
  return { agy, claude, codex };
}

function runHostCommand(host, cmd, { cwd, env, input }) {
  const resolvedCmd = host === 'claude'
    ? cmd.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, env.CLAUDE_PLUGIN_ROOT || '')
    : cmd;
  if (host === 'agy') {
    const m = resolvedCmd.match(/^node -e "(.*)"$/);
    assert.ok(m, `Expected AGY node -e command: ${resolvedCmd}`);
    const res = spawnSync(process.execPath, ['-e', m[1].replace(/\\"/g, '"')], {
      cwd,
      env,
      input: JSON.stringify(input),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, `${host} failed: ${res.stderr}`);
    return { out: JSON.parse(res.stdout), stderr: res.stderr };
  }
  const res = spawnSync(resolvedCmd, {
    shell: true,
    cwd,
    env,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(res.status, 0, `${host} failed: ${res.stderr}`);
  return { out: JSON.parse(res.stdout), stderr: res.stderr };
}

function assertDenied(host, out, pattern) {
  if (host === 'agy') {
    assert.equal(out.decision, 'deny', `Expected AGY deny, got: ${JSON.stringify(out)}`);
    assert.match(out.reason || '', pattern);
  } else {
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse', `Expected ${host} PreToolUse deny, got: ${JSON.stringify(out)}`);
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(out.hookSpecificOutput?.permissionDecisionReason || '', pattern);
  }
}

test('no-contract fast-path exits allow without importing gate-hook.mjs across AGY, Claude, and Codex', (t) => {
  const tmp = makeTempDir(t, 'sp-fp-trap-');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const repoA = initGitRepo(t, 'sp-fp-repoA-');
  const trapPlugin = path.join(tmp, 'trap-plugin');
  fs.mkdirSync(path.join(trapPlugin, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(trapPlugin, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(trapPlugin, '.codex-plugin'), { recursive: true });
  const manifest = JSON.stringify({ name: 'stackpowers', version: PKG_VERSION });
  fs.writeFileSync(path.join(trapPlugin, 'plugin.json'), manifest, 'utf8');
  fs.writeFileSync(path.join(trapPlugin, '.claude-plugin', 'plugin.json'), manifest, 'utf8');
  fs.writeFileSync(path.join(trapPlugin, '.codex-plugin', 'plugin.json'), manifest, 'utf8');
  // Copy fast-entry.mjs so the thin launcher delegates fast-path to it; if fast-path
  // fails and imports gate-hook.mjs, this throws and causes fail() stderr / deny.
  fs.copyFileSync(path.join(REPO_ROOT, 'hooks', 'fast-entry.mjs'), path.join(trapPlugin, 'hooks', 'fast-entry.mjs'));
  fs.writeFileSync(path.join(trapPlugin, 'hooks', 'gate-hook.mjs'), 'throw new Error("GATE_HOOK_SHOULD_NOT_BE_IMPORTED");\n', 'utf8');

  const { agy, claude, codex } = readHookConfigs();
  const env = isolatedEnv(fakeHome, {
    STACKPOWERS_PLUGIN_ROOT: trapPlugin,
    CLAUDE_PLUGIN_ROOT: trapPlugin,
  });

  const agyRes = runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'read_file', args: { Path: path.join(repoA, 'README.md') } } },
  });
  assert.deepEqual(agyRes.out, { decision: 'allow' });
  assert.equal(agyRes.stderr, '');

  const claudeRes = runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Read', tool_input: { file_path: path.join(repoA, 'README.md') } },
  });
  assert.deepEqual(claudeRes.out, {});
  assert.equal(claudeRes.stderr, '');

  const codexRes = runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'read_file', tool_input: { Path: path.join(repoA, 'README.md') } },
  });
  assert.deepEqual(codexRes.out, {});
  assert.equal(codexRes.stderr, '');
});

test('fast-path preserves cross-repo E33 firewall when uncontracted repo A targets contracted repo B', (t) => {
  const fakeHome = makeTempDir(t, 'sp-fp-e33-home-');
  const repoA = initGitRepo(t, 'sp-fp-e33-a-');
  const repoB = initGitRepo(t, 'sp-fp-e33-b-');
  writeContract(repoB, { id: 'ctr-b-firewall', endpoint: 'implement-and-verify', scope: { allowed_paths: ['src/**'] } });
  fs.writeFileSync(path.join(repoB, '.env'), 'SECRET=topsecret\n', 'utf8');

  const { agy, claude, codex } = readHookConfigs();
  const env = isolatedEnv(fakeHome, {
    STACKPOWERS_PLUGIN_ROOT: REPO_ROOT,
    CLAUDE_PLUGIN_ROOT: REPO_ROOT,
  });

  const contractTarget = path.join(repoB, '.stackpowers', 'contract.json');
  const secretTarget = path.join(repoB, '.env');

  // AGY: write contract tamper & secret read from uncontracted repoA -> E33 deny
  assertDenied('agy', runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'write_file', args: { Path: contractTarget, Content: '{}' } } },
  }).out, /E33/);
  assertDenied('agy', runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'read_file', args: { Path: secretTarget } } },
  }).out, /E33/);

  // Claude: Write contract tamper & Read secret from uncontracted repoA -> E33 deny
  assertDenied('claude', runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Write', tool_input: { file_path: contractTarget, content: '{}' } },
  }).out, /E33/);
  assertDenied('claude', runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Read', tool_input: { file_path: secretTarget } },
  }).out, /E33/);

  // Codex: Bash shell tamper & read_file secret from uncontracted repoA -> E33 deny
  assertDenied('codex', runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Bash', tool_input: { command: `echo '{}' > "${contractTarget}"` } },
  }).out, /E33/);
  assertDenied('codex', runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'read_file', tool_input: { Path: secretTarget } },
  }).out, /E33/);
});

test('pre-compact.mjs resolves active contract from nested subdir and linked git worktree across --agy, --claude, --codex', (t) => {
  const repo = initGitRepo(t, 'sp-pc-main-');
  writeContract(repo, {
    id: 'ctr-precompact-wt',
    revision: 4,
    intent: 'Keep compaction anchor across worktrees',
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    non_goals: ['No product edits'],
  });

  const nested = path.join(repo, 'packages', 'core', 'src');
  fs.mkdirSync(nested, { recursive: true });

  const wtParent = makeTempDir(t, 'sp-pc-wt-parent-');
  const wtDir = path.join(wtParent, 'linked-wt');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-precompact', wtDir], { cwd: repo });
  t.after(() => {
    try { execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repo, stdio: 'ignore' }); } catch {}
  });
  const wtNested = path.join(wtDir, 'sub', 'dir');
  fs.mkdirSync(wtNested, { recursive: true });

  // Direct API check from nested subdir and linked worktree nested subdir
  for (const probeDir of [nested, wtDir, wtNested]) {
    const agyOut = runPreCompactHook({ cwd: probeDir, host: 'agy' });
    assert.match(agyOut.systemMessage || '', /ctr-precompact-wt \(rev 4\)/);
    assert.match(agyOut.systemMessage || '', /endpoint: review/);

    for (const host of ['claude', 'codex']) {
      const out = runPreCompactHook({ cwd: probeDir, host });
      assert.equal(out.hookSpecificOutput?.hookEventName, 'PreCompact');
      assert.match(out.hookSpecificOutput?.additionalContext || '', /ctr-precompact-wt \(rev 4\)/);
    }
  }

  // CLI subprocess check for --agy, --claude, --codex
  const preCompactBin = path.join(REPO_ROOT, 'hooks', 'pre-compact.mjs');
  for (const [flag, verify] of [
    ['--agy', (o) => assert.match(o.systemMessage || '', /ctr-precompact-wt/)],
    ['--claude', (o) => {
      assert.equal(o.hookSpecificOutput?.hookEventName, 'PreCompact');
      assert.match(o.hookSpecificOutput?.additionalContext || '', /ctr-precompact-wt/);
    }],
    ['--codex', (o) => {
      assert.equal(o.hookSpecificOutput?.hookEventName, 'PreCompact');
      assert.match(o.hookSpecificOutput?.additionalContext || '', /ctr-precompact-wt/);
    }],
  ]) {
    const r = spawnSync(process.execPath, [preCompactBin, flag], {
      cwd: wtParent,
      input: JSON.stringify({ cwd: wtNested }),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(r.status, 0, r.stderr);
    verify(JSON.parse(r.stdout));
  }

  // Packaged hook command check for Claude & Codex PreCompact
  const fakeHome = makeTempDir(t, 'sp-pc-home-');
  const { claude, codex } = readHookConfigs();
  const env = isolatedEnv(fakeHome, { STACKPOWERS_PLUGIN_ROOT: REPO_ROOT, CLAUDE_PLUGIN_ROOT: REPO_ROOT });
  const clPc = runHostCommand('claude', claude.PreCompact[0].hooks[0].command, {
    cwd: wtParent,
    env,
    input: { hook_event_name: 'PreCompact', cwd: wtNested },
  });
  assert.equal(clPc.out.hookSpecificOutput?.hookEventName, 'PreCompact');
  assert.match(clPc.out.hookSpecificOutput?.additionalContext || '', /ctr-precompact-wt/);

  const cxPc = runHostCommand('codex', codex.PreCompact[0].hooks[0].command, {
    cwd: wtParent,
    env,
    input: { hook_event_name: 'PreCompact', cwd: wtNested },
  });
  assert.equal(cxPc.out.hookSpecificOutput?.hookEventName, 'PreCompact');
  assert.match(cxPc.out.hookSpecificOutput?.additionalContext || '', /ctr-precompact-wt/);

  // Closed contract returns {}
  writeContract(repo, {
    id: 'ctr-precompact-wt',
    active: false,
    intent: 'Done',
    endpoint: 'review',
    closed_at: '2026-01-01T00:00:00Z',
  });
  assert.deepEqual(runPreCompactHook({ cwd: wtNested, host: 'claude' }), {});
});

test('run_workflow is matched in hooks.json and behaviorally denied by evaluateGateHook under read-only and scoped contracts; codex-hooks.json registers PreCompact', async (t) => {
  const { agy, claude, codex } = readHookConfigs();
  const agyMatcher = new RegExp(`^(?:${agy.PreToolUse[0].matcher})$`);
  assert.ok(agyMatcher.test('run_workflow'), 'AGY PreToolUse matcher must match run_workflow');
  assert.ok(agyMatcher.test('run_command'), 'AGY PreToolUse matcher must preserve run_command');
  assert.ok(agyMatcher.test('invoke_subagent'), 'AGY PreToolUse matcher must match invoke_subagent');
  assert.ok(agyMatcher.test('swarm'), 'AGY PreToolUse matcher must match swarm');
  assert.equal(Object.hasOwn(agy, 'PreCompact'), false, 'AGY 1.6.4 hooks.json omits unsupported PreCompact key');

  assert.ok(Array.isArray(claude.PreCompact) && claude.PreCompact.length === 1);
  assert.ok(Array.isArray(codex.PreCompact) && codex.PreCompact.length === 1);
  assert.match(codex.PreCompact[0].hooks[0].command, new RegExp(`\\bmv='${PKG_VERSION.replace(/\./g, '\\.')}'`));
  assert.match(codex.PreCompact[0].hooks[0].command, /pre-compact\.mjs/);

  // Real behavioral enforcement: run_workflow denied under active read-only (E15) and scoped writable (E09/E33) contracts
  const roRepo = initGitRepo(t, 'sp-fp-wf-ro-');
  writeContract(roRepo, {
    id: 'ctr-wf-ro',
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });
  const roInline = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: roRepo,
    env: {},
    input: {
      hookEventName: 'PreToolUse',
      cwd: roRepo,
      toolCall: { name: 'run_workflow', args: { Description: 'bypass test', Script: 'print("hi")' } },
    },
  });
  assertDenied('agy', roInline, /E15/);

  const roPath = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: roRepo,
    env: {},
    input: {
      hookEventName: 'PreToolUse',
      cwd: roRepo,
      toolCall: { name: 'run_workflow', args: { Description: 'script path', ScriptPath: path.join(roRepo, 'wf.py') } },
    },
  });
  assertDenied('agy', roPath, /E15/);

  const scopedRepo = initGitRepo(t, 'sp-fp-wf-scoped-');
  writeContract(scopedRepo, {
    id: 'ctr-wf-scoped',
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/**'] },
  });
  const scopedDeny = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: scopedRepo,
    env: {},
    input: {
      hookEventName: 'PreToolUse',
      cwd: scopedRepo,
      toolCall: { name: 'run_workflow', args: { Description: 'unpermitted workflow', Script: 'agent("edit docs")' } },
    },
  });
  assertDenied('agy', scopedDeny, /E09\/E33/);

  // Negative control: uncontracted repo allows run_workflow
  const freeRepo = initGitRepo(t, 'sp-fp-wf-free-');
  const freeAllow = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: freeRepo,
    env: {},
    input: {
      hookEventName: 'PreToolUse',
      cwd: freeRepo,
      toolCall: { name: 'run_workflow', args: { Description: 'free workflow', Script: 'print("ok")' } },
    },
  });
  assert.deepEqual(freeAllow, { decision: 'allow' });
});

test('cross-dir loader fail() fails closed when cwd has no contract but target path/args/command is inside contracted repo', (t) => {
  const fakeHome = makeTempDir(t, 'sp-xdir-empty-home-');
  const repoA = initGitRepo(t, 'sp-xdir-a-');
  const repoB = initGitRepo(t, 'sp-xdir-b-');
  writeContract(repoB, { id: 'ctr-xdir-b', endpoint: 'review' });

  const { agy, claude, codex } = readHookConfigs();
  const missingEnv = isolatedEnv(fakeHome);

  const targetFileB = path.join(repoB, 'src', 'app.mjs');
  const targetFileA = path.join(repoA, 'src', 'app.mjs');

  // 1. Direct path fields (Path / file_path / TargetFile)
  assertDenied('agy', runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'write_file', args: { Path: targetFileB, Content: 'x' } } },
  }).out, /E15\/E31/);
  assertDenied('claude', runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Write', tool_input: { file_path: targetFileB, content: 'x' } },
  }).out, /E15\/E31/);
  assertDenied('codex', runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Write', tool_input: { TargetFile: targetFileB, content: 'x' } },
  }).out, /E15\/E31/);

  // 2. edits[].path, files[], and repo_dir
  assertDenied('claude', runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'mcp__fs__apply_edits', tool_input: { edits: [{ path: targetFileB }] } },
  }).out, /E15\/E31/);
  assertDenied('agy', runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'mcp_fs_push_files', args: { files: [{ path: targetFileB }] } } },
  }).out, /E15\/E31/);
  assertDenied('codex', runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'mcp__sp__sp_verify_run', tool_input: { repo_dir: repoB } },
  }).out, /E15\/E31/);

  // 3. Command / CommandLine path tokens (shell redirect & git -C)
  assertDenied('agy', runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'run_command', args: { CommandLine: `git -C "${repoB}" push origin main` } } },
  }).out, /E15\/E31/);
  assertDenied('claude', runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Bash', tool_input: { command: `echo x > "${path.join(repoB, '.stackpowers', 'contract.json')}"` } },
  }).out, /E15\/E31/);
  assertDenied('codex', runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Add File: ${targetFileB}\n+evil\n*** End Patch` } },
  }).out, /E15\/E31/);

  // 4. Negative control: uncontracted target in repoA with missing plugin stays allow
  assert.deepEqual(runHostCommand('agy', agy.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hookEventName: 'PreToolUse', cwd: repoA, toolCall: { name: 'read_file', args: { Path: targetFileA } } },
  }).out, { decision: 'allow' });
  assert.deepEqual(runHostCommand('claude', claude.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'Read', tool_input: { file_path: targetFileA } },
  }).out, {});
  assert.deepEqual(runHostCommand('codex', codex.PreToolUse[0].hooks[0].command, {
    cwd: repoA,
    env: missingEnv,
    input: { hook_event_name: 'PreToolUse', cwd: repoA, tool_name: 'read_file', tool_input: { Path: targetFileA } },
  }).out, {});
});
