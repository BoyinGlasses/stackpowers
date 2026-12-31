// Consolidated domain test suite: hooks-fastpath-and-parity.test.mjs
// Merged from: m-v200-hooks-fastpath-and-parity.test.mjs, m-v200-hooks-multiroot-trace.test.mjs, m-v200-dogfood-hooks-trace.test.mjs, m-v039-hardening.test.mjs, m-v0310-hardening.test.mjs, m6-p0-harness-garden.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import {
  buildContractFixture,
  makeTempDir,
  makeTempGitRepo,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import openCodePlugin, { StackpowersPlugin } from '../.opencode/plugins/stackpowers.js';
import { evaluateGateHook, getVerdictTraceMeta } from '../hooks/gate-hook.mjs';
import { formatHookVerdict, HOOK_TRACE_META, recordHookTrace } from '../hooks/lib/formatters.mjs';
import { isAllowedAgentStateWriteRel } from '../hooks/lib/path-policy.mjs';
import { runPreCompactHook } from '../hooks/pre-compact.mjs';
import { checkEvidenceReuseEligibility } from '../tools/lib/budget.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { runGardenAudit } from '../tools/lib/garden.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { generateKetchupBrief } from '../tools/lib/ketchup.mjs';
import { initPlan } from '../tools/lib/plan/init.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { diagnoseTrace } from '../tools/lib/trace/diagnose.mjs';
import { readTraceEvents, traceFilePath } from '../tools/lib/trace/ledger.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

// ============================================================================
// Section: m-v200-hooks-fastpath-and-parity.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v200-hooks-multiroot-trace.test.mjs
// ============================================================================
{
function makeTempDir(t, prefix = 'sp-v200-hooks-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(t, prefix = 'sp-v200-repo-') {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function writeContract(repoDir, overrides = {}) {
  const spDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  const contract = {
    id: overrides.id || 'ctr-v200',
    revision: overrides.revision ?? 3,
    endpoint: overrides.endpoint || 'implement-and-verify',
    active: overrides.active ?? true,
    ...overrides,
  };
  fs.writeFileSync(path.join(spDir, 'contract.json'), JSON.stringify(contract, null, 2));
  return contract;
}

function enableTraceRuns(repoDir) {
  fs.mkdirSync(path.join(repoDir, '.stackpowers', 'runs'), { recursive: true });
}

function reasonOf(verdict) {
  return verdict?.hookSpecificOutput?.permissionDecisionReason
    || verdict?.hookSpecificOutput?.additionalContext
    || verdict?.reason
    || verdict?.warning
    || verdict?.systemMessage
    || '';
}

function snapshotTree(rootDir) {
  const entries = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, item.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (item.isDirectory()) {
        entries.push({ rel, kind: 'dir' });
        walk(full);
      } else {
        entries.push({ rel, kind: 'file', content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return entries;
}

test('multi-root without active contracts allows read_file, read-only tools, and writes across hosts', async (t) => {
  const rootA = initGitRepo(t, 'sp-mr-a-');
  const rootB = initGitRepo(t, 'sp-mr-b-');
  const launcher = makeTempDir(t, 'sp-mr-launcher-');
  const targetFile = path.join(rootA, 'README.md');

  for (const host of ['agy', 'claude', 'codex', 'opencode']) {
    const expectedAllow = host === 'agy' ? { decision: 'allow' } : {};

    const readAbs = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'read_file',
        tool_input: { Path: targetFile },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(readAbs, expectedAllow, `${host}: multi-root absolute read_file should allow`);

    const readRel = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'Read',
        tool_input: { file_path: 'README.md' },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(readRel, expectedAllow, `${host}: multi-root relative Read should allow`);

    const listDir = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'list_dir',
        tool_input: { DirectoryPath: rootB },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(listDir, expectedAllow, `${host}: multi-root list_dir should allow`);

    const writeNoContract = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'Write',
        tool_input: { file_path: path.join(rootB, 'note.txt'), content: 'ok' },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(writeNoContract, expectedAllow, `${host}: multi-root Write with zero contracts should allow`);
  }
});

test('multi-root allows valid closed contract stub but fails closed on corrupt contract', async (t) => {
  const rootA = initGitRepo(t, 'sp-mr-closed-a-');
  const rootB = initGitRepo(t, 'sp-mr-closed-b-');
  const launcher = makeTempDir(t, 'sp-mr-closed-l-');

  writeContract(rootB, {
    active: false,
    intent: 'Closed review task',
    endpoint: 'review',
    closed_at: new Date().toISOString(),
    closed_by: 'human-owner',
  });

  const allowed = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootA, 'README.md') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.deepEqual(allowed, { decision: 'allow' });

  // Corrupt contract in rootB must fail closed.
  fs.writeFileSync(path.join(rootB, '.stackpowers', 'contract.json'), '{not-valid-json');
  const corruptDeny = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootA, 'README.md') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.equal(corruptDeny.decision, 'deny');
  assert.match(reasonOf(corruptDeny), /E15\/E31/);
});

test('multi-root preserves fail-closed when any root, target file, or target dir has an active contract', async (t) => {
  const rootA = initGitRepo(t, 'sp-mr-sec-a-');
  const rootB = initGitRepo(t, 'sp-mr-sec-b-');
  const repoC = initGitRepo(t, 'sp-mr-sec-c-');
  const launcher = makeTempDir(t, 'sp-mr-sec-l-');

  // Case 1: rootB has an active contract, cwd absent -> fail-closed on read_file & Write.
  writeContract(rootB, { id: 'ctr-b', endpoint: 'implement-and-verify', authority: { allow_write: true } });
  enableTraceRuns(rootB);

  const readDenied = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: '.env' },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.equal(readDenied.decision, 'deny');
  assert.match(reasonOf(readDenied), /Invalid hook input/i);
  const metaB = getVerdictTraceMeta(readDenied);
  assert.equal(metaB?.written, true);
  assert.equal(metaB?.event?.contract_id, 'ctr-b');

  // Explicit cwd resolves ambiguity and enforces E33 secret policy cleanly.
  const secretDenied = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      cwd: rootB,
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootB, '.env') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.equal(secretDenied.decision, 'deny');
  assert.match(reasonOf(secretDenied), /E33 \(SECRET_PATH\)/);

  // Case 2: Remove contract from rootB; put active contract on external repoC.
  fs.rmSync(path.join(rootB, '.stackpowers'), { recursive: true, force: true });
  writeContract(repoC, { id: 'ctr-c', endpoint: 'review' });

  // Absolute file target inside repoC triggers fail-closed.
  const extFileDeny = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(repoC, 'README.md') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.match(reasonOf(extFileDeny), /Invalid hook input/i);

  // Directory target pointing directly at repoC root triggers fail-closed.
  const extDirDeny = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'list_dir',
      tool_input: { DirectoryPath: repoC },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.match(reasonOf(extDirDeny), /Invalid hook input/i);

  // Case 3: Malformed workspacePaths fails closed even with no contracts.
  const malformedDeny = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootA, 'README.md') },
      workspacePaths: [rootA, ''],
    },
  });
  assert.match(reasonOf(malformedDeny), /Invalid hook input/i);
});

test('static audit: all 33/33 formatHookVerdict call sites pass repoRoot and contract', () => {
  const targets = [
    { file: path.resolve('hooks/gate-hook.mjs'), expected: 29 },
    { file: path.resolve('hooks/lib/path-policy.mjs'), expected: 4 },
  ];
  let total = 0;
  let wired = 0;
  const failures = [];

  for (const { file, expected } of targets) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /formatHookVerdict\(\s*\{/g;
    let m;
    let count = 0;
    while ((m = re.exec(src))) {
      count += 1;
      total += 1;
      let depth = 0;
      let i = src.indexOf('{', m.index);
      let end = i;
      for (; i < src.length; i++) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      const callBlock = src.slice(m.index, end + 1);
      const hasRepo = /\brepoRoot\b/.test(callBlock);
      const hasContract = /\bcontract\b/.test(callBlock);
      if (hasRepo && hasContract) {
        wired += 1;
      } else {
        const line = src.slice(0, m.index).split('\n').length;
        failures.push(`${path.basename(file)}:${line} (repoRoot=${hasRepo}, contract=${hasContract})`);
      }
    }
    assert.equal(count, expected, `Expected ${expected} formatHookVerdict calls in ${path.basename(file)}, found ${count}`);
  }

  assert.equal(total, 33);
  assert.equal(wired, 33, `Unwired formatHookVerdict calls: ${failures.join(', ')}`);
});

test('runtime trace emission records denials across gate-hook and path-policy sites', async (t) => {
  const repo = initGitRepo(t, 'sp-trace-emit-');
  const contract = writeContract(repo, {
    id: 'ctr-trace-35',
    revision: 7,
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false },
    scope: { allowed_paths: ['src/**'], denied_paths: ['src/forbidden.txt'] },
    verification: { driver: 'node -e "process.exit(0)"' },
  });
  enableTraceRuns(repo);

  // 1. E09 denied_paths (gate-hook)
  const vDeniedPath = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: 'src/forbidden.txt', content: 'x' } },
  });
  assert.match(reasonOf(vDeniedPath), /E09/);
  assert.equal(getVerdictTraceMeta(vDeniedPath)?.written, true);

  // 2. E09 allowed_paths (gate-hook)
  const vOutsideScope = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: 'docs/other.md', content: 'x' } },
  });
  assert.match(reasonOf(vOutsideScope), /E09/);

  // 3. E33 contract tamper (path-policy)
  const vContractTamper = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/contract.json', content: '{}' } },
  });
  assert.match(reasonOf(vContractTamper), /E33 \(CONTRACT_TAMPER\)/);

  // 4. E33 state tamper (path-policy)
  const vStateTamper = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/receipt.json', content: '{}' } },
  });
  assert.match(reasonOf(vStateTamper), /E33 \(STATE_TAMPER\)/);

  // 5. E33 secret path in-repo (path-policy)
  const vSecretInRepo = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Read', tool_input: { file_path: '.env' } },
  });
  assert.match(reasonOf(vSecretInRepo), /E33 \(SECRET_PATH\)/);

  // 6. E33 secret path outside-repo (path-policy)
  const outsideDir = makeTempDir(t, 'sp-ext-secret-');
  const vSecretOutside = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Read', tool_input: { file_path: path.join(outsideDir, '.env') } },
  });
  assert.match(reasonOf(vSecretOutside), /E33 \(SECRET_PATH\)/);

  // 7. E13 unauthorized merge (gate-hook)
  const vMerge = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Bash', tool_input: { command: 'git merge feature-branch' } },
  });
  assert.match(reasonOf(vMerge), /E13/);

  // 8. invalidInput (gate-hook)
  const vInvalid = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: {} },
  });
  assert.match(reasonOf(vInvalid), /E15\/E31/);

  // 9. Stop missing receipt (gate-hook)
  const vStop = await evaluateGateHook({
    host: 'claude',
    eventName: 'Stop',
    cwd: repo,
    env: {},
    input: {},
  });
  assert.match(reasonOf(vStop), /no evidence receipt/i);

  const events = readTraceEvents(repo);
  assert.equal(events.length, 9, `Expected 9 trace events, got ${events.length}`);
  for (const ev of events) {
    assert.equal(ev.contract_id, contract.id);
    assert.equal(ev.contract_rev, 7);
    assert.equal(ev.decision, 'deny');
    assert.equal(ev.host, 'claude');
  }
  assert.deepEqual(
    events.map((e) => e.reason_code),
    ['E09', 'E09', 'E33', 'E33', 'E33', 'E33', 'E13', 'E15', 'E07'],
  );
  assert.equal(events[8].event_type, 'hook_Stop');
});

test('E15 read-only contracts never mutate .stackpowers/ and expose transparent trace metadata', async (t) => {
  const repo = initGitRepo(t, 'sp-ro-trace-');
  const contract = writeContract(repo, {
    id: 'ctr-ro-15',
    revision: 2,
    endpoint: 'review',
  });
  // Pre-create `.stackpowers/runs/` so a buggy guard WOULD write `trace.jsonl`.
  enableTraceRuns(repo);

  const spDir = path.join(repo, '.stackpowers');
  const before = snapshotTree(spDir);

  // Trigger E15 write denial, E33 secret denial, and invalidInput denial across hosts.
  const vWrite = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: 'README.md', content: 'mutated' } },
  });
  assert.equal(vWrite.decision, 'deny');
  assert.match(reasonOf(vWrite), /E15/);

  const vSecret = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Read', tool_input: { file_path: '.env' } },
  });
  assert.match(reasonOf(vSecret), /E33 \(SECRET_PATH\)/);

  const vInvalid = await evaluateGateHook({
    host: 'opencode',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: {} },
  });
  assert.equal(vInvalid.blocked, true);

  // Zero mutation check: `.stackpowers/` tree is byte-for-byte identical and trace.jsonl does NOT exist.
  assert.equal(fs.existsSync(traceFilePath(repo)), false, 'trace.jsonl must not be created under read-only contract');
  assert.deepEqual(readTraceEvents(repo), []);
  assert.deepEqual(snapshotTree(spDir), before);

  // Transparent in-memory trace metadata without polluting wire JSON.
  for (const [verdict, expectedCode, expectedHost] of [
    [vWrite, 'E15', 'agy'],
    [vSecret, 'E33', 'claude'],
    [vInvalid, 'E15', 'opencode'],
  ]) {
    const meta = getVerdictTraceMeta(verdict);
    assert.ok(meta, 'verdict should expose trace metadata via getVerdictTraceMeta');
    assert.equal(verdict[HOOK_TRACE_META], meta);
    assert.equal(meta.written, false);
    assert.equal(meta.skipped, true);
    assert.equal(meta.readOnly, true);
    assert.equal(meta.reason, 'read-only-contract');
    assert.equal(meta.event.host, expectedHost);
    assert.equal(meta.event.event_type, 'hook_PreToolUse');
    assert.equal(meta.event.decision, 'deny');
    assert.equal(meta.event.reason_code, expectedCode);
    assert.equal(meta.event.contract_id, contract.id);
    assert.equal(meta.event.contract_rev, 2);

    // Non-enumerable: wire JSON and Object.keys stay clean.
    assert.equal(Object.keys(verdict).includes('traceMeta'), false);
    assert.equal(JSON.stringify(verdict).includes('read-only-contract'), false);
  }

  // Direct recordHookTrace & formatHookVerdict wire equality check.
  const direct = recordHookTrace({
    host: 'codex',
    eventName: 'PreToolUse',
    mode: 'warn',
    reason: 'E15: read-only test',
    repoRoot: repo,
    contract,
  });
  assert.equal(direct.written, false);
  assert.equal(direct.readOnly, true);
  assert.equal(direct.reason, 'read-only-contract');
  assert.equal(direct.event.decision, 'warn');

  const agyWarn = formatHookVerdict({
    host: 'agy',
    eventName: 'PreToolUse',
    mode: 'warn',
    reason: 'E15: read-only test',
    repoRoot: repo,
    contract,
  });
  assert.deepEqual(agyWarn, { decision: 'allow', reason: '[Stackpowers Gate Warning] E15: read-only test' });
  assert.equal(getVerdictTraceMeta(agyWarn)?.readOnly, true);
  assert.deepEqual(snapshotTree(spDir), before);
});
}

// ============================================================================
// Section: m-v200-dogfood-hooks-trace.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function makeTempDir(t, prefix = 'sp-s3-dogfood-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, files = { 'README.md': 'hello\n' }, prefix = 'sp-s3-git-') {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function runSp(args, cwd = process.cwd()) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], { cwd, encoding: 'utf8', timeout: 20000 });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch { json = null; }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`, 'utf8');
}

function reasonOf(verdict) {
  return verdict?.hookSpecificOutput?.permissionDecisionReason
    || verdict?.hookSpecificOutput?.additionalContext
    || verdict?.reason
    || verdict?.warning
    || verdict?.systemMessage
    || '';
}

// ============================================================================
// 1. Hooks & Remediation Hints (E07/E31 Stop prefixes, formatters, verify hints, verifiers/*.mjs)
// ============================================================================

test('S3-1: Stop missing/unreadable/gate-fail denials carry explicit E07/E31 with zero UNSPECIFIED hotspots and rich verify hints', async (t) => {
  const repo = initGitRepo(t, {
    'src/app.mjs': 'export const ok = 1;\n',
    '.stackpowers/verify/node.mjs': 'process.exit(0);\n',
  });
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const contract = {
    id: 'ctr-s3-hints',
    revision: 1,
    active: true,
    intent: 'Fix hints and stop codes',
    goal: 'Fix hints and stop codes',
    non_goals: ['No bloat'],
    invariants: ['Keep guards'],
    acceptance: ['Fresh HEAD passes'],
    verification: { strategy: 'cli', independent_required: false },
    scope: { allowed_paths: ['src/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
    budget: { max_retries: 2 },
    base_sha: head,
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));

  // 1a. Missing receipt -> E07/E31 prefix + auto-detected starter driver in hint
  const vMissing = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: {} });
  const missingReason = reasonOf(vMissing);
  assert.match(missingReason, /^E07\/E31:/);
  assert.match(missingReason, /--driver "\.stackpowers\/verify\/node\.mjs"/);
  assert.equal(getVerdictTraceMeta(vMissing)?.event?.reason_code, 'E07');

  // 1b. Unreadable receipt -> E07/E31 prefix
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), '{bad json');
  const vBadJson = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: {} });
  assert.match(reasonOf(vBadJson), /^E07\/E31:/);
  assert.equal(getVerdictTraceMeta(vBadJson)?.event?.reason_code, 'E07');

  // 1c. Dirty working tree E07_STALE_EVIDENCE -> E07/E31 prefix + git commit before sp verify run
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verify.log'), 'ok\n');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'v-node',
    verifierRevision: '1',
    scenario: 'smoke',
    properties: ['correctness'],
    command: 'node .stackpowers/verify/node.mjs',
    exitStatus: 0,
    expected: 'exit 0',
    observed: 'exit 0',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-bot',
  });
  receipt.execution_witness = computeExecutionWitness(receipt);
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), JSON.stringify(receipt, null, 2));
  // Make working tree dirty
  fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export const ok = 2;\n');

  const vDirty = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: {} });
  const dirtyReason = reasonOf(vDirty);
  assert.match(dirtyReason, /^E07\/E31:/);
  assert.match(dirtyReason, /E07_STALE_EVIDENCE/);
  assert.match(dirtyReason, /git commit[\s\S]*verify run/);
  assert.match(dirtyReason, /--driver "\.stackpowers\/verify\/node\.mjs"/);

  // trace diagnose must have ZERO UNSPECIFIED hotspots
  const diag = diagnoseTrace({ repoDir: repo });
  assert.equal(diag.ok, true);
  assert.equal(diag.hook_denial_hotspots.some((h) => h.code === 'UNSPECIFIED'), false, JSON.stringify(diag.hook_denial_hotspots));
  assert.ok(diag.hook_denial_hotspots.some((h) => h.code === 'E07' && h.count >= 3));

  // formatters.mjs extracts RECEIPT_FAIL and OUT_OF_SCOPE_PATH when no E\d{2} token appears
  const rf = recordHookTrace({ host: 'claude', eventName: 'Stop', mode: 'block', reason: 'Gate failed: RECEIPT_FAIL on unit suite' });
  assert.equal(rf.event.reason_code, 'RECEIPT_FAIL');
  const oos = recordHookTrace({ host: 'claude', eventName: 'PreToolUse', mode: 'block', reason: 'Blocked: OUT_OF_SCOPE_PATH docs/x.md' });
  assert.equal(oos.event.reason_code, 'OUT_OF_SCOPE_PATH');
});

test('S3-1c: writable contracts allow editing .stackpowers/verifiers/*.mjs and running sp verify scaffold without false E09/E33', async (t) => {
  const repo = initGitRepo(t, { 'src/index.mjs': 'export const x = 1;\n' });
  const writable = {
    id: 'ctr-verifiers',
    revision: 1,
    active: true,
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/', 'tests/'] },
  };
  const readOnly = {
    ...writable,
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  };
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/verifiers/smoke.mjs', writable), true);
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/verifiers/smoke.mjs', readOnly), false);
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/backdoor.mjs', writable), false);
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/verifiers/../contract.json', writable), false);

  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(writable, null, 2));

  // Direct Write to .stackpowers/verifiers/smoke.mjs -> allowed (no E09/E33)
  const editVerifier = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/verifiers/smoke.mjs', content: 'process.exit(0);\n' } },
  });
  assert.deepEqual(editVerifier, {});

  // Bash sp verify scaffold -> allowed (no E09/E33)
  const scaffoldCmd = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Bash', tool_input: { command: 'sp verify scaffold --surface cli --id smoke --update-feature-map --repo . --json' } },
  });
  assert.deepEqual(scaffoldCmd, {});

  // Still blocks arbitrary .stackpowers/backdoor.mjs (E33)
  const badState = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/backdoor.mjs', content: 'x' } },
  });
  assert.match(reasonOf(badState), /E33/);

  // Under read-only contract, both edit and scaffold are blocked (E15)
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(readOnly, null, 2));
  const roEdit = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/verifiers/smoke.mjs', content: 'x' } },
  });
  assert.match(reasonOf(roEdit), /E15/);
});

// ============================================================================
// 2. Contract Auto-Driver & sp contract revise (review -> writable + --driver)
// ============================================================================

test('S3-2: initContract auto-wires .stackpowers/verify starter driver and sp contract revise upgrades read-only to writable with --driver', (t) => {
  const repo = initGitRepo(t, {
    'package.json': '{"name":"demo","type":"module"}\n',
    'src/app.mjs': 'export const v = 1;\n',
    '.stackpowers/verify/node.mjs': 'process.exit(0);\n',
  });

  // 2a. Writable contract init auto-wires .stackpowers/verify/node.mjs
  const initWritable = initContract({ prompt: 'Add search filter to src/app.mjs', repoDir: repo, dryRun: true });
  assert.equal(initWritable.ok, true);
  assert.equal(initWritable.contract.verification.driver, '.stackpowers/verify/node.mjs');

  // Explicit --driver still wins
  const initExplicit = initContract({ prompt: 'Add search filter to src/app.mjs', repoDir: repo, driver: 'node --test', dryRun: true });
  assert.equal(initExplicit.contract.verification.driver, 'node --test');

  // 2b. Save read-only review contract (must NOT auto-wire driver), then revise to writable with --driver
  const roInit = initContract({ prompt: 'Review src/app.mjs for edge cases', repoDir: repo, endpoint: 'review', saveReadonly: true });
  assert.equal(roInit.ok, true);
  assert.equal(roInit.saved, true);
  assert.equal(roInit.contract.route, 'review-only');
  assert.equal(roInit.contract.scope.forbidden_writes, true);
  assert.equal(roInit.contract.verification.strategy, 'read-only-evidence');
  assert.equal(roInit.contract.verification.driver, undefined);

  const rev = runSp([
    'contract', 'revise',
    '--repo', repo,
    '--endpoint', 'implement-and-verify',
    '--allowed-paths', 'src/,test/',
    '--driver', 'node --test test/*.test.mjs',
    '--approved-by', 'owner',
    '--json',
  ]);
  assert.equal(rev.status, 0, rev.stdout + rev.stderr);
  assert.equal(rev.json?.ok, true);
  assert.equal(rev.json.contract.endpoint, 'implement-and-verify');
  assert.equal(rev.json.contract.route, 'feature');
  assert.equal(rev.json.contract.authority.allow_write, true);
  assert.equal(rev.json.contract.scope.forbidden_writes, false);
  assert.equal(rev.json.contract.scope.rule, 'authorized paths only');
  assert.deepEqual(rev.json.contract.scope.allowed_paths, ['src/', 'test/']);
  assert.equal(rev.json.contract.verification.strategy, 'cli');
  assert.equal(rev.json.contract.verification.driver, 'node --test test/*.test.mjs');
});

// ============================================================================
// 3. Fault-Probe (contract.base_sha, contract.route, node --test glob driver)
// ============================================================================

test('S3-3: fault-probe defaults base to contract.base_sha, honors contract.route, and supports node --test glob drivers', (t) => {
  const repo = initGitRepo(t, {
    'package.json': '{"name":"calc","type":"module"}\n',
    'src/calc.mjs': 'export const add = (a, b) => a - b;\n',
    'test/calc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
  });
  const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // Commit 1: actual bug fix
  fs.writeFileSync(path.join(repo, 'src/calc.mjs'), 'export const add = (a, b) => a + b;\n');
  execFileSync('git', ['-C', repo, 'add', 'src/calc.mjs']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'fix: add properly']);

  // Commit 2: test-only commit so HEAD~1 has NO product diff while contract.base_sha DOES
  fs.writeFileSync(
    path.join(repo, 'test/calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('adds two numbers', () => assert.equal(add(2, 3), 5));\n",
  );
  execFileSync('git', ['-C', repo, 'add', 'test/calc.test.mjs']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'test: refine title']);

  const contract = {
    id: 'ctr-fp-glob',
    revision: 1,
    base_sha: baseSha,
    route: 'bug-fix',
    verification: { strategy: 'cli', driver: 'node --test test/*.test.mjs' },
  };
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2));

  // Direct API call: honors contract.base_sha + contract.route ('bug-fix' -> base-red) + glob driver
  const direct = runFaultProbe({ repoDir: repo, contract });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.equal(direct.verdict, 'PASS');
  assert.equal(direct.mode, 'base-red');
  assert.equal(direct.red_on_base, true);
  assert.deepEqual(direct.probed_files, ['src/calc.mjs']);

  // CLI invocation without --base or --route (verify-commands passes base='HEAD~1') still honors contract.base_sha & contract.route
  const cli = runSp(['verify', 'fault-probe', '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(cli.json?.verdict, 'PASS');
  assert.equal(cli.json?.mode, 'base-red');
});

// ============================================================================
// 4. Multi-Host sp trace diagnose (AGY, Claude errors, Codex errors, <=450 LOC)
// ============================================================================

test('S3-4: trace diagnose parses AGY stream-json, Claude terminal/auth/API errors, and Codex error/turn.failed as non-clean E10', (t) => {
  // 4a. Native Antigravity (agy) stream-json: step_update hook denial + verify bottleneck + result print_timeout & usage
  const agyRepo = makeTempDir(t, 'sp-s3-agy-');
  const agyTranscript = path.join(agyRepo, 'agy-stream.jsonl');
  writeJsonl(agyTranscript, [
    { event: 'init', session_id: 'agy-1' },
    {
      event: 'step_update',
      timestamp: '2026-12-27T10:00:01Z',
      step: {
        status: 'denied',
        tool_info: {
          name: 'write_to_file',
          error: { message: 'E09 (OUT_OF_SCOPE_PATH): Write to "docs/nope.md" is outside allowed_paths.' },
          duration_ms: 12,
        },
      },
    },
    {
      event: 'step_update',
      timestamp: '2026-12-27T10:00:08Z',
      step: {
        status: 'completed',
        tool_info: {
          name: 'run_command',
          args: { CommandLine: 'sp verify run --contract .stackpowers/contract.json --repo . --json' },
          duration_ms: 5600,
        },
      },
    },
    {
      event: 'result',
      timestamp: '2026-12-27T10:03:00Z',
      status: 'ERROR',
      error_code: 'print_timeout',
      error: 'Execution timed out after 180s',
      duration_ms: 180000,
      usage: { input_tokens: 12000, output_tokens: 850 },
    },
  ]);

  const agyDiag = diagnoseTrace({ repoDir: agyRepo, transcriptPath: agyTranscript });
  assert.equal(agyDiag.ok, true);
  assert.equal(agyDiag.parse_errors, 0);
  assert.equal(agyDiag.summary.status, 'attention');
  assert.equal(agyDiag.hook_denial_hotspots[0]?.code, 'E09');
  assert.equal(agyDiag.verifier_bottlenecks.bottleneck_detected, true);
  assert.equal(agyDiag.verifier_bottlenecks.max_ms, 5600);
  assert.equal(agyDiag.host_errors.length, 1);
  assert.equal(agyDiag.host_errors[0].code, 'E10');
  assert.equal(agyDiag.host_errors[0].reason_code, 'E10_TIMEOUT');
  assert.equal(agyDiag.usage?.input_tokens, 12000);
  assert.equal(agyDiag.usage?.output_tokens, 850);

  // 4b. Claude stream-json auth/API errors -> NEVER "clean"
  const claudeRepo = makeTempDir(t, 'sp-s3-claude-');
  const claudeTranscript = path.join(claudeRepo, 'claude-err.jsonl');
  writeJsonl(claudeTranscript, [
    { type: 'system', subtype: 'init', session_id: 'c-1' },
    { type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', content: [] } },
    { type: 'result', subtype: 'error_during_execution', is_error: true, error: 'api_error', terminal_reason: 'api_error', result: 'HTTP 401 unauthorized' },
  ]);
  const claudeDiag = diagnoseTrace({ repoDir: claudeRepo, transcriptPath: claudeTranscript });
  assert.equal(claudeDiag.summary.status, 'attention');
  assert.notEqual(claudeDiag.summary.status, 'clean');
  assert.equal(claudeDiag.host_errors.length, 2);
  assert.ok(claudeDiag.host_errors.every((e) => e.code === 'E10'));

  // 4c. Codex exec --json error + turn.failed -> NEVER "clean"
  const codexRepo = makeTempDir(t, 'sp-s3-codex-');
  const codexTranscript = path.join(codexRepo, 'codex-err.jsonl');
  writeJsonl(codexTranscript, [
    { type: 'thread.started', thread_id: 'thr_err' },
    { type: 'turn.started' },
    { type: 'error', message: '402 deactivated_workspace: workspace disabled' },
    { type: 'turn.failed', error: { message: 'Turn aborted due to API error' } },
  ]);
  const codexDiag = diagnoseTrace({ repoDir: codexRepo, transcriptPath: codexTranscript });
  assert.equal(codexDiag.summary.status, 'attention');
  assert.notEqual(codexDiag.summary.status, 'clean');
  assert.equal(codexDiag.host_errors.length, 2);
  assert.ok(codexDiag.host_errors.every((e) => e.code === 'E10'));

  // 4d. LOC guard <= 450 on both trace diagnose & transcript-parsers
  for (const rel of ['tools/lib/trace/diagnose.mjs', 'tools/lib/trace/transcript-parsers.mjs']) {
    const loc = fs.readFileSync(path.resolve(rel), 'utf8').split(/\r?\n/).length;
    assert.ok(loc <= 450, `${rel} exceeded 450 LOC (${loc})`);
  }
});

test('S3-4b: trace diagnose parses real nested AGY step_update/result wire envelopes (timings, hook denial, print_timeout, usage)', (t) => {
  // Real AGY session: init, ACTIVE/DONE step_update with duration_seconds + tool_info.parameters, hook denial, SUCCESS result
  const passRepo = makeTempDir(t, 'sp-s3-agy-real-');
  const passTranscript = path.join(passRepo, 'agy-real-session.jsonl');
  writeJsonl(passTranscript, [
    { event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-neon-medium', cwd: '/tmp/work' } },
    { event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'system_message', duration_seconds: 0 } },
    {
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'agent_response',
        duration_seconds: 4.28,
        usage: { input_tokens: 34000, output_tokens: 200, total_tokens: 34200 },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'node --test server.test.mjs' } },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 2.511,
        tool_info: { name: 'run_command', parameters: { CommandLine: 'node --test server.test.mjs' }, output: 'pass 11' },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'view_file',
        duration_seconds: 0.014,
        tool_info: { tool_name: 'view_file', parameters: { Path: 'src/server.mjs' }, output: 'const x = 1;' },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 5,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'write_to_file',
        duration_seconds: 0.012,
        tool_info: {
          name: 'write_to_file',
          parameters: { Path: 'docs/outside.md' },
          error: { message: 'E09 (OUT_OF_SCOPE_PATH): Write to "docs/outside.md" is outside allowed_paths.' },
        },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 6,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.45,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'node broken.mjs' },
          error: { message: 'Command exited with code 1' },
        },
      },
    },
    {
      event: 'result',
      result: {
        conversation_id: 'conv-1',
        status: 'SUCCESS',
        response: 'OK\n',
        duration_seconds: 136.687,
        num_turns: 1,
        usage: { input_tokens: 68966, output_tokens: 8919, thinking_tokens: 3784, cache_read_tokens: 521506, total_tokens: 77885 },
      },
    },
  ]);

  const passDiag = diagnoseTrace({ repoDir: passRepo, transcriptPath: passTranscript });
  assert.equal(passDiag.ok, true);
  assert.equal(passDiag.parse_errors, 0);
  assert.equal(passDiag.summary.events_analyzed, 5);
  assert.equal(passDiag.summary.status, 'attention');
  assert.equal(passDiag.hook_denial_hotspots[0]?.code, 'E09');
  assert.equal(passDiag.verifier_bottlenecks.count, 1);
  assert.equal(passDiag.verifier_bottlenecks.max_ms, 2511);
  assert.equal(passDiag.verifier_bottlenecks.bottleneck_detected, true);
  assert.equal(passDiag.host_errors.length, 0);
  assert.equal(passDiag.usage?.input_tokens, 68966);
  assert.equal(passDiag.usage?.output_tokens, 8919);
  assert.equal(passDiag.usage?.total_tokens, 77885);

  // Real AGY 2-line 1s print_timeout ERROR envelope -> E10_TIMEOUT + status="attention"
  const timeoutRepo = makeTempDir(t, 'sp-s3-agy-timeout-');
  const timeoutTranscript = path.join(timeoutRepo, 'agy-1s-timeout.jsonl');
  writeJsonl(timeoutTranscript, [
    { event: 'init', conversation_id: 'conv-timeout', init: { cwd: '/tmp/probe', permission_mode: 'request-review' } },
    {
      event: 'result',
      result: {
        conversation_id: 'conv-timeout',
        status: 'ERROR',
        response: '',
        error: 'print timeout after 1s with the turn still in progress; the response is partial',
        duration_seconds: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        finished_reason: 'print_timeout',
      },
    },
  ]);

  const timeoutDiag = diagnoseTrace({ repoDir: timeoutRepo, transcriptPath: timeoutTranscript });
  assert.equal(timeoutDiag.ok, true);
  assert.equal(timeoutDiag.parse_errors, 0);
  assert.equal(timeoutDiag.summary.events_analyzed, 1);
  assert.equal(timeoutDiag.summary.status, 'attention');
  assert.equal(timeoutDiag.summary.host_errors, 1);
  assert.equal(timeoutDiag.host_errors[0]?.code, 'E10');
  assert.equal(timeoutDiag.host_errors[0]?.reason_code, 'E10_TIMEOUT');
  assert.equal(timeoutDiag.host_errors[0]?.duration_ms, 0);
  assert.ok(timeoutDiag.recommended_levers.some((l) => l.trigger === 'host_error:E10'));
  assert.equal(timeoutDiag.usage?.total_tokens, 0);

  // Real AGY nested result generic ERROR -> E10_HOST_ERROR + status="attention"
  const genericErrTranscript = path.join(timeoutRepo, 'agy-generic-err.jsonl');
  writeJsonl(genericErrTranscript, [
    {
      event: 'result',
      result: {
        status: 'ERROR',
        error: 'unexpected runtime abort',
        duration_seconds: 1.25,
      },
    },
  ]);
  const genericDiag = diagnoseTrace({ repoDir: timeoutRepo, transcriptPath: genericErrTranscript });
  assert.equal(genericDiag.summary.status, 'attention');
  assert.equal(genericDiag.host_errors.length, 1);
  assert.equal(genericDiag.host_errors[0]?.reason_code, 'E10_HOST_ERROR');
  assert.equal(genericDiag.host_errors[0]?.duration_ms, 1250);
});

test('S3-4c: repeated host reconnect/auth errors are counted only in host_errors and excluded from E03 premise loops', (t) => {
  const repo = makeTempDir(t, 'sp-s3-codex-reconnect-');
  const transcript = path.join(repo, 'codex-reconnect.jsonl');
  writeJsonl(transcript, [
    { type: 'thread.started', thread_id: 'thr_reconn' },
    { type: 'turn.started' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'turn.failed', error: { message: '401 unauthorized: 402 deactivated_workspace' } },
  ]);

  const diag = diagnoseTrace({ repoDir: repo, transcriptPath: transcript });
  assert.equal(diag.ok, true);
  assert.equal(diag.parse_errors, 0);
  assert.equal(diag.summary.status, 'attention');
  assert.equal(diag.host_errors.length, 7);
  assert.equal(diag.summary.host_errors, 7);
  assert.ok(diag.host_errors.every((e) => e.code === 'E10' && e.reason_code === 'E10_AUTH_FAILED'));
  assert.equal(diag.premise_traps.length, 0, JSON.stringify(diag.premise_traps));
  assert.equal(diag.summary.e03_loops, 0);
  assert.ok(diag.recommended_levers.some((l) => l.trigger === 'host_error:E10'));
});

// ============================================================================
// 5. plan init test/ vs tests/
// ============================================================================

test('S3-5b: initPlan matches default red_test to test/ vs tests/ inside allowed_paths', (t) => {
  const repoTest = initGitRepo(t, { 'src/app.mjs': 'export const a = 1;\n', 'test/a.test.mjs': '' });
  fs.mkdirSync(path.join(repoTest, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoTest, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'ctr-test-dir',
      revision: 1,
      active: true,
      intent: 'Use singular test dir',
      goal: 'Use singular test dir',
      endpoint: 'implement-and-verify',
      authority: { allow_write: true },
      scope: { allowed_paths: ['src/', 'test/'] },
      verification: { strategy: 'cli', driver: 'node --test test/*.test.mjs' },
    }, null, 2),
  );
  const planTest = initPlan({ repoDir: repoTest, dryRun: true });
  assert.equal(planTest.ok, true);
  assert.equal(planTest.plan.slices[0].red_test, 'test/slice-1.test.mjs');

  const repoTests = initGitRepo(t, { 'src/app.mjs': 'export const a = 1;\n', 'tests/a.test.mjs': '' });
  fs.mkdirSync(path.join(repoTests, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoTests, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'ctr-tests-dir',
      revision: 1,
      active: true,
      intent: 'Use plural tests dir',
      goal: 'Use plural tests dir',
      endpoint: 'implement-and-verify',
      authority: { allow_write: true },
      scope: { allowed_paths: ['src/', 'tests/'] },
      verification: { strategy: 'cli', driver: 'node --test tests/*.test.mjs' },
    }, null, 2),
  );
  const planTests = initPlan({ repoDir: repoTests, dryRun: true });
  assert.equal(planTests.ok, true);
  assert.equal(planTests.plan.slices[0].red_test, 'tests/slice-1.test.mjs');
});
}

// ============================================================================
// Section: m-v039-hardening.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function flipWinDriveCase(p) {
  if (process.platform !== 'win32' || !/^[A-Za-z]:/.test(p)) return p;
  const first = p[0];
  const toggled = first === first.toUpperCase() ? first.toLowerCase() : first.toUpperCase();
  return `${toggled}${p.slice(1)}`;
}

function seedSimpleProject(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const value = 42;\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify.mjs'),
    "import assert from 'node:assert/strict';\nimport { value } from './src/app.mjs';\nassert.equal(value, 42);\n",
    'utf8',
  );
}

test('HIGH-2: evaluateGate blocks node owner and owner_history self-approval in worktree', async (t) => {
  const contract = buildContractFixture({
    id: 'dag-merge-e05-wt',
    endpoint: 'merged',
    scope: { rule: 'slice and verifier', allowed_paths: ['src/**', 'verify/**'], forbidden_writes: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
    verification: { strategy: 'cli', driver: 'node verify/slice.mjs', independent_required: true },
  });
  const repo = makeTempGitRepo((dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = true;\n', 'utf8');
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }, { t });

  const wtParent = makeTempDir('sp-v039-wt-', { t });
  const wtDir = path.join(wtParent, 'wt-a');
  t.after(() => {
    try {
      git(repo, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      // ignore cleanup race
    }
  });
  git(repo, ['worktree', 'add', wtDir, '-b', 'slice/wt-a', 'main']);

  fs.mkdirSync(path.join(wtDir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'src', 'slice.mjs'), 'export const slice = 7;\n', 'utf8');
  fs.writeFileSync(
    path.join(wtDir, 'verify', 'slice.mjs'),
    "import assert from 'node:assert/strict';\nimport { slice } from '../src/slice.mjs';\nassert.equal(slice, 7);\n",
    'utf8',
  );
  git(wtDir, ['add', 'src/slice.mjs', 'verify/slice.mjs']);
  git(wtDir, ['commit', '-m', 'feat(slice): add slice and branch verifier']);

  const receiptPath = path.join(wtDir, '.stackpowers', 'runs', 'wt-a', 'receipt.json');
  const verified = runVerifier({
    repoDir: wtDir,
    contract,
    driverPath: 'verify/slice.mjs',
    outPath: receiptPath,
    actor: 'worker-a',
  });
  assert.equal(verified.verdict, 'PASS', verified.error);

  const selfGate = evaluateGate({
    contract,
    receipt: verified.receipt,
    repoDir: wtDir,
    baseDir: wtDir,
    owner: 'worker-a',
  });
  assert.equal(selfGate.verdict, 'FAIL');
  assert.ok(selfGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL'));

  const histGate = evaluateGate({
    contract,
    receipt: { ...verified.receipt, actor: 'worker-old' },
    repoDir: wtDir,
    baseDir: wtDir,
    owner: 'worker-b',
    ownerHistory: ['worker-old'],
  });
  assert.equal(histGate.verdict, 'FAIL');
  assert.ok(histGate.violations.some((v) => v.code === 'E05_SELF_APPROVAL'));

  const indGate = evaluateGate({
    contract,
    receipt: { ...verified.receipt, actor: 'reviewer-ind' },
    repoDir: wtDir,
    baseDir: wtDir,
    owner: 'worker-a',
    ownerHistory: ['worker-old'],
  });
  assert.equal(indGate.verdict, 'PASS', JSON.stringify(indGate.violations));
});

test('HIGH-3: OpenCode V1/V2 apply_patch, patch, and shell tools allow clean repos and enforce read-only/empty guards', async (t) => {
  const cleanDir = makeTempDir('sp-v039-oc-clean-', { t });
  const plugin = await StackpowersPlugin({ directory: cleanDir });
  const before = plugin['tool.execute.before'];

  const codexPatch = '*** Begin Patch\n*** Update File: src/app.mjs\n@@\n-old\n+new\n*** End Patch\n';
  const unifiedPatch = '--- a/src/app.mjs\n+++ b/src/app.mjs\n@@ -1 +1 @@\n-old\n+new\n';

  // Clean repo (no active contract): valid apply_patch, patch, and shell must NOT throw
  await assert.doesNotReject(() => before({ tool: 'apply_patch' }, { args: { patchText: codexPatch } }));
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: unifiedPatch } }));
  await assert.doesNotReject(() => before({ tool: 'shell' }, { args: { command: 'git status' } }));

  // Active read-only contract: apply_patch, patch, mutating shell, and empty payloads fail closed
  writeJson(
    path.join(cleanDir, '.stackpowers', 'contract.json'),
    buildContractFixture({
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'rev' },
    }),
  );
  await assert.rejects(() => before({ tool: 'apply_patch' }, { args: { patchText: '' } }), /E15\/E31/);
  await assert.rejects(() => before({ tool: 'patch' }, { args: {} }), /E15\/E31/);
  await assert.rejects(() => before({ tool: 'shell' }, { args: {} }), /E15\/E31/);
  await assert.rejects(() => before({ tool: 'apply_patch' }, { args: { patchText: codexPatch } }), /E15/);
  await assert.rejects(() => before({ tool: 'patch' }, { args: { patch: unifiedPatch } }), /E15/);
  await assert.rejects(() => before({ tool: 'shell' }, { args: { command: 'git merge main' } }), /E15/);

  // Patch body containing deleted "-- foo" or shell-like text must never be misparsed as shell
  const writeDir = makeTempDir('sp-v039-oc-write-', { t });
  writeJson(
    path.join(writeDir, '.stackpowers', 'contract.json'),
    buildContractFixture({
      endpoint: 'implement-and-verify',
      authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
      scope: { rule: 'authorized files only', allowed_paths: ['src/csv.mjs', 'verify/run-verify.mjs', 'README.md'], forbidden_writes: false },
    }),
  );
  const patchWithShellText = '*** Begin Patch\n*** Update File: README.md\n@@\n-git merge main\n--- old divider\n+docs\n*** End Patch\n';
  const res = await evaluateGateHook({
    cwd: writeDir,
    eventName: 'PreToolUse',
    host: 'opencode',
    input: { tool: 'apply_patch', args: { patchText: patchWithShellText } },
  });
  assert.deepEqual(res, {});
});

test('HIGH-4: scope-diff enforces contract.scope.denied_paths and explicit empty allowed_paths', () => {
  const diffSecret = [
    'diff --git a/src/secret.mjs b/src/secret.mjs',
    '--- a/src/secret.mjs',
    '+++ b/src/secret.mjs',
    '@@ -1 +1 @@',
    '-export const s = 1;',
    '+export const s = 2;',
  ].join('\n');
  const diffApp = [
    'diff --git a/src/app.mjs b/src/app.mjs',
    '--- a/src/app.mjs',
    '+++ b/src/app.mjs',
    '@@ -1 +1 @@',
    '-export const a = 1;',
    '+export const a = 2;',
  ].join('\n');
  const diffRenameFromDenied = [
    'diff --git a/secrets/key.txt b/src/moved.txt',
    'similarity index 100%',
    'rename from secrets/key.txt',
    'rename to src/moved.txt',
  ].join('\n');

  // 1. denied_paths alongside allowed_paths
  const withAllowed = buildContractFixture({
    scope: { rule: 'src except secret', allowed_paths: ['src/**'], denied_paths: ['src/secret.mjs'] },
  });
  const deniedHit = reviewScope({ contract: withAllowed, diffText: diffSecret });
  assert.equal(deniedHit.verdict, 'FAIL');
  assert.ok(deniedHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && /denied_paths/.test(e.detail)));
  assert.equal(reviewScope({ contract: withAllowed, diffText: diffApp }).verdict, 'PASS');

  // 2. denied_paths WITHOUT allowed_paths
  const deniedOnly = buildContractFixture({
    scope: { rule: 'no secrets', denied_paths: ['src/secret.mjs', 'secrets/**'] },
  });
  const deniedOnlyHit = reviewScope({ contract: deniedOnly, diffText: diffSecret });
  assert.equal(deniedOnlyHit.verdict, 'FAIL');
  assert.ok(deniedOnlyHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && /denied_paths/.test(e.detail)));
  assert.equal(reviewScope({ contract: deniedOnly, diffText: diffApp }).verdict, 'PASS');
  const renameHit = reviewScope({ contract: deniedOnly, diffText: diffRenameFromDenied });
  assert.equal(renameHit.verdict, 'FAIL');
  assert.ok(renameHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'secrets/key.txt'));

  // 3. Explicit empty allowed_paths: [] denies all non-exempt edits
  const emptyAllowed = buildContractFixture({
    scope: { rule: 'no files', allowed_paths: [] },
  });
  const emptyHit = reviewScope({ contract: emptyAllowed, diffText: diffApp });
  assert.equal(emptyHit.verdict, 'FAIL');
  assert.ok(emptyHit.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/app.mjs'));
});

test('MEDIUM-2: detached non-Git --base-dir forwards verifierBaseDir across check-freshness, gate, budget, and integration', (t) => {
  const dir = makeTempDir('sp-v039-detached-', { t });
  const otherCwd = makeTempDir('sp-v039-othercwd-', { t });
  seedSimpleProject(dir);
  const contract = buildContractFixture({
    endpoint: 'accepted',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  const contractPath = path.join(dir, '.stackpowers', 'contract.json');
  const receiptPath = path.join(dir, '.stackpowers', 'runs', 'r1', 'receipt.json');
  writeJson(contractPath, contract);
  const verified = runVerifier({ repoDir: dir, contract, driverPath: 'verify.mjs', outPath: receiptPath });
  assert.equal(verified.verdict, 'PASS', verified.error);

  // Run all checks from a completely unrelated cwd using --base-dir (no --repo)
  const freshOk = runSp(
    ['evidence', 'check-freshness', '--receipt', receiptPath, '--contract', contractPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(freshOk.status, 0, freshOk.stdout + freshOk.stderr);
  assert.equal(freshOk.json?.fresh, true);

  const gateOk = runSp(
    ['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(gateOk.status, 0, gateOk.stdout + gateOk.stderr);
  assert.equal(gateOk.json?.verdict, 'PASS');

  const reuseOk = checkEvidenceReuseEligibility({ receipt: verified.receipt, contract, baseDir: dir });
  assert.equal(reuseOk.reusable, true, JSON.stringify(reuseOk));

  const intOk = checkIntegration({
    contract,
    receipt: verified.receipt,
    baseDir: dir,
    endpoint: 'accepted',
    authority: 'accepted',
    requireCi: false,
  });
  assert.equal(intOk.receipt_fresh, true, JSON.stringify(intOk));

  // Tamper verify.mjs -> every path detects verifier.revision mismatch
  fs.appendFileSync(path.join(dir, 'verify.mjs'), '// modified\n');
  const freshStale = runSp(
    ['evidence', 'check-freshness', '--receipt', receiptPath, '--contract', contractPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(freshStale.status, 1);
  assert.ok(freshStale.json?.mismatches?.some((m) => m.field === 'verifier.revision'));

  const gateStale = runSp(
    ['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--base-dir', dir, '--json'],
    { cwd: otherCwd },
  );
  assert.equal(gateStale.status, 1);
  assert.equal(checkEvidenceReuseEligibility({ receipt: verified.receipt, contract, baseDir: dir }).reusable, false);
  const intStale = checkIntegration({
    contract,
    receipt: verified.receipt,
    baseDir: dir,
    endpoint: 'accepted',
    authority: 'accepted',
    requireCi: false,
  });
  assert.equal(intStale.receipt_fresh, false);
});

test('MEDIUM-3: verifier-runner handles mixed Windows drive-letter casing for featureMap and receipt.artifacts', (t) => {
  const dir = makeTempDir('sp-v039-wincase-', { t });
  seedSimpleProject(dir);
  const featureMap = {
    schema_version: '1.0',
    features: [{ id: 'app-val', driver: { command: 'verify.mjs', runtime: 'node', args: [] } }],
  };
  const fmPath = path.join(dir, 'feature-map.json');
  writeJson(fmPath, featureMap);
  const contract = buildContractFixture({
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });

  const altRepo = flipWinDriveCase(dir);
  const outPath = path.join(dir, '.stackpowers', 'runs', 'case', 'receipt.json');
  const res = runVerifier({
    repoDir: altRepo,
    driverPath: path.join(dir, 'verify.mjs'),
    featureMap,
    featureMapPath: fmPath,
    contract,
    outPath,
  });
  assert.equal(res.verdict, 'PASS', res.error);
  assert.ok(Array.isArray(res.receipt?.artifacts) && res.receipt.artifacts.length > 0);
  assert.equal(path.isAbsolute(res.receipt.artifacts[0]), false, `Expected relative artifact path, got: ${res.receipt.artifacts[0]}`);
  assert.equal(res.receipt.artifacts[0], '.stackpowers/runs/case/verify.log');
});

test('MEDIUM-4: check-freshness without --contract passes for receipts carrying contract_intent_digest', (t) => {
  const repo = makeTempGitRepo(seedSimpleProject, { t });
  const initRes = runSp(
    ['contract', 'init', '--id', 'custom-explicit-id', '--prompt', 'Implement value check in app.mjs', '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const contractPath = initRes.json.contract_file;
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  assert.match(contract.intent_digest || '', /^sha256:[a-f0-9]{64}$/);
  writeJson(contractPath, { ...contract, verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false } });
  const updatedContract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));

  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'exp', 'receipt.json');
  const verified = runVerifier({ repoDir: repo, contract: updatedContract, driverPath: 'verify.mjs', outPath: receiptPath });
  assert.equal(verified.verdict, 'PASS', verified.error);
  assert.equal(verified.receipt.contract_intent_digest, updatedContract.intent_digest);

  // Without --contract: must pass freshness instead of failing expected:null vs actual:sha256:...
  const noContractRes = runSp(['evidence', 'check-freshness', '--receipt', receiptPath, '--repo', repo, '--json'], { cwd: repo });
  assert.equal(noContractRes.status, 0, noContractRes.stdout + noContractRes.stderr);
  assert.equal(noContractRes.json?.fresh, true);

  // Negative control: WITH a mismatched contract, contract_intent_digest still fails
  const wrongContractPath = path.join(repo, '.stackpowers', 'other-contract.json');
  writeJson(wrongContractPath, { ...updatedContract, intent: 'Different intent entirely', intent_digest: undefined });
  const mismatchRes = runSp(
    ['evidence', 'check-freshness', '--receipt', receiptPath, '--contract', wrongContractPath, '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(mismatchRes.status, 1);
  assert.ok(mismatchRes.json?.mismatches?.some((m) => m.field === 'contract_intent_digest'));
});

test('MEDIUM-5: fault-probe supports command-form contract.verification.driver and subdirectory repoDir', (t) => {
  const outerRepo = makeTempGitRepo((root) => {
    const sub = path.join(root, 'packages', 'calc');
    fs.mkdirSync(path.join(sub, 'src'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'src', 'add.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(sub, 'verify.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './src/add.mjs';\nassert.equal(add(2, 3), 5);\n",
      'utf8',
    );
  }, { t });

  const subDir = path.join(outerRepo, 'packages', 'calc');
  fs.writeFileSync(path.join(subDir, 'src', 'add.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  git(outerRepo, ['add', 'packages/calc/src/add.mjs']);
  git(outerRepo, ['commit', '-m', 'fix(calc): add instead of subtract']);

  const contract = buildContractFixture({
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });

  const baseRed = runFaultProbe({ repoDir: subDir, contract, mode: 'base-red', base: 'HEAD~1' });
  assert.equal(baseRed.verdict, 'PASS', JSON.stringify(baseRed));
  assert.equal(baseRed.red_on_base, true);
  assert.equal(baseRed.crash_rejected, false);

  const hunkRevert = runFaultProbe({ repoDir: subDir, contract, mode: 'hunk-revert', base: 'HEAD~1' });
  assert.equal(hunkRevert.verdict, 'PASS', JSON.stringify(hunkRevert));
  assert.equal(hunkRevert.fault_caught, true);
});

test('LOW-1, LOW-2, LOW-7, LOW-9: ketchup goal/authority, garden --since validation, schema fields, and ablate-prose=0', (t) => {
  // LOW-1: ketchup reads checkpoint.goal_intent.goal and uses isMergeAuthorized
  const dir = makeTempDir('sp-v039-ketchup-', { t });
  writeJson(path.join(dir, '.stackpowers', 'checkpoint.json'), {
    goal_intent: { goal: 'Ship clean CSV parser' },
    open_blockers: { blockers: [] },
  });
  const cpBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(cpBrief.ok, true);
  assert.match(cpBrief.brief, /Ship clean CSV parser/);

  // String authority "merged" with endpoint "merged" IS merge-authorized (no false merge sign-off door)
  fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'verify.mjs'), 'process.exit(0);\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
  const strMergeContract = buildContractFixture({
    id: 'str-merge',
    endpoint: 'merged',
    authority: 'merged',
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  writeJson(path.join(dir, '.stackpowers', 'contract.json'), strMergeContract);
  const rcpt = createReceipt({
    contractId: 'str-merge',
    contractRevision: 1,
    contractIntentDigest: strMergeContract.intent_digest,
    artifactKind: 'working-tree',
    artifactIdentity: 'working-tree',
    repoDir: dir,
    verifierId: 'verify.mjs',
    verifierPath: path.join(dir, 'verify.mjs'),
    scenario: 'ok',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'rev',
  });
  writeJson(path.join(dir, '.stackpowers', 'receipt.json'), rcpt);
  const strMergeBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(strMergeBrief.verdict, 'PASS');
  assert.equal(strMergeBrief.one_way_doors.length, 0, JSON.stringify(strMergeBrief.one_way_doors));

  // Object authority with allow_merge:true but endpoint:'merge-ready' is NOT merge-authorized -> must flag sign-off once receipt matches
  const capMergeContract = buildContractFixture({
    id: 'cap-merge',
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'dev' },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  writeJson(path.join(dir, '.stackpowers', 'contract.json'), capMergeContract);
  // Stale receipt for str-merge must report STALE and NEVER claim merge sign-off
  const staleCapBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(staleCapBrief.verdict, 'STALE');
  assert.equal(staleCapBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), false);

  const capRcpt = createReceipt({
    contractId: 'cap-merge',
    contractRevision: 1,
    contractIntentDigest: capMergeContract.intent_digest,
    artifactKind: 'working-tree',
    artifactIdentity: 'working-tree',
    repoDir: dir,
    verifierId: 'verify.mjs',
    verifierPath: path.join(dir, 'verify.mjs'),
    scenario: 'ok',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'rev',
  });
  writeJson(path.join(dir, '.stackpowers', 'receipt.json'), capRcpt);
  const cappedBrief = generateKetchupBrief({ repoDir: dir });
  assert.equal(cappedBrief.verdict, 'PASS');
  assert.ok(cappedBrief.one_way_doors.some((d) => /merge sign-off/i.test(d)), JSON.stringify(cappedBrief.one_way_doors));

  // LOW-2: garden rejects dash-prefixed --since refs
  const gardenBad = runGardenAudit({ repoDir: dir, diffOnly: true, sinceRef: '--output=/tmp/pwn' });
  assert.equal(gardenBad.ok, false);
  assert.equal(gardenBad.exitCode, 2);
  assert.match(gardenBad.error || '', /must not start with "-"/);

  // LOW-7: contract schema declares 0.3.5-0.3.7 runtime fields
  const contractSchema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'contract.schema.json'), 'utf8'));
  const scopeProps = contractSchema.properties.scope.oneOf[1].properties;
  assert.ok(scopeProps.denied_paths && scopeProps.forbidden_abstractions && contractSchema.properties.task_id);

  // LOW-9: ablate-prose scans all 7 knowledge dirs (real repo is now clean after WP-500-02,
  // and oversized temp fixtures are flagged honestly)
  const ablate = runSp(['eval', 'ablate-prose', '--json'], { cwd: REPO_ROOT });
  assert.equal(ablate.status, 0);
  assert.deepEqual(ablate.json?.scanned_directories, [
    'rules',
    'skills',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'integrations',
  ]);
  assert.equal(ablate.json?.ablation_candidates_count, 0);
  const bloatedDir = makeTempDir('sp-low9-prose-', { t });
  fs.mkdirSync(path.join(bloatedDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(bloatedDir, 'rules', 'packed.md'), `${'word '.repeat(70)}\n`, 'utf8');
  const ablateBad = runSp(['eval', 'ablate-prose', '--root', bloatedDir, '--json'], { cwd: REPO_ROOT });
  assert.equal(ablateBad.status, 0);
  assert.ok(ablateBad.json?.ablation_candidates_count > 0);
  assert.ok(
    ablateBad.json?.ablation_candidates.every(
      (c) =>
        c.lines > 75 ||
        c.estimated_tokens > 1200 ||
        c.bytes > 4800 ||
        c.max_line_length > 300 ||
        (c.t0_overlaps || []).length >= 3,
    ),
  );
});
}

// ============================================================================
// Section: m-v0310-hardening.test.mjs
// ============================================================================
{
function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

test('v0.3.10-1: unified diff parser blocks quoted b/ read-only bypass, ignores hunk --- lines, allows rename/binary patches, and supports OpenCode multiedit filePath', async (t) => {
  const root = makeTempDir('sp-v0310-patch-', { t });
  const prot = path.join(root, 'protected');
  const work = path.join(root, 'work');
  fs.mkdirSync(path.join(prot, '.stackpowers'), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  writeJson(
    path.join(prot, '.stackpowers', 'contract.json'),
    buildContractFixture({
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'rev' },
    }),
  );

  const plugin = await StackpowersPlugin({ directory: work });
  const before = plugin['tool.execute.before'];

  // 1A. Quoted git diff path with a/ and b/ prefix MUST resolve ../protected/secret.txt and block E15
  const quotedBypass = [
    '--- "a/../protected/secret.txt"',
    '+++ "b/../protected/secret.txt"',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  await assert.rejects(() => before({ tool: 'patch' }, { args: { patch: quotedBypass } }), /E15/);

  // 1B. Deleted "-- ../protected/secret.txt" inside a hunk MUST NOT be parsed as a file header
  const hunkDashDiff = [
    '--- a/notes.md',
    '+++ b/notes.md',
    '@@ -1,2 +1,2 @@',
    '--- ../protected/secret.txt',
    '+++ ../protected/also-not-a-header.txt',
    ' context',
  ].join('\n');
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: hunkDashDiff } }));

  // 1C. Pure-rename and binary git diffs MUST allow in clean dir and block under read-only contract
  const renamePatch = [
    'diff --git a/old.txt b/new.txt',
    'similarity index 100%',
    'rename from old.txt',
    'rename to new.txt',
  ].join('\n');
  const binaryPatch = [
    'diff --git a/img.png b/img.png',
    'index 1111111..2222222 100644',
    'Binary files a/img.png and b/img.png differ',
  ].join('\n');
  const emptyFilePatch = [
    'diff --git "a/dir with space/empty.txt" "b/dir with space/empty.txt"',
    'new file mode 100644',
  ].join('\n');
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: renamePatch } }));
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: binaryPatch } }));
  await assert.doesNotReject(() => before({ tool: 'patch' }, { args: { patch: emptyFilePatch } }));

  const protPlugin = await StackpowersPlugin({ directory: prot });
  const protBefore = protPlugin['tool.execute.before'];
  await assert.rejects(() => protBefore({ tool: 'patch' }, { args: { patch: renamePatch } }), /E15/);
  await assert.rejects(() => protBefore({ tool: 'patch' }, { args: { patch: binaryPatch } }), /E15/);
  await assert.rejects(() => protBefore({ tool: 'patch' }, { args: { patch: emptyFilePatch } }), /E15/);

  // 1D. OpenCode V2 multiedit with camelCase filePath + edits[{ oldString, newString }]
  const multiArgs = { filePath: 'src/app.js', edits: [{ oldString: 'a', newString: 'b' }] };
  await assert.doesNotReject(() => before({ tool: 'multiedit' }, { args: multiArgs }));
  await assert.rejects(() => protBefore({ tool: 'multiedit' }, { args: multiArgs }), /E15/);
});

test('v0.3.10-3: fault-probe supports leading runtime flags (node --test) and quoted paths with spaces, while rejecting inline eval flags', (t) => {
  const repo = makeTempGitRepo((root) => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'my verify'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'add.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(root, 'verify.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './src/add.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(root, 'my verify', 'run check.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\nassert.equal(add(2, 3), 5);\n",
      'utf8',
    );
  }, { t });

  fs.writeFileSync(path.join(repo, 'src', 'add.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  git(repo, ['add', 'src/add.mjs']);
  git(repo, ['commit', '-m', 'fix: add instead of subtract']);

  const flagProbe = runFaultProbe({
    repoDir: repo,
    contract: buildContractFixture({
      verification: { strategy: 'cli', driver: 'node --test verify.test.mjs', independent_required: false },
    }),
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(flagProbe.verdict, 'PASS', JSON.stringify(flagProbe));
  assert.equal(flagProbe.red_on_base, true);

  const quotedProbe = runFaultProbe({
    repoDir: repo,
    contract: buildContractFixture({
      verification: { strategy: 'cli', driver: 'node "my verify/run check.mjs"', independent_required: false },
    }),
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(quotedProbe.verdict, 'PASS', JSON.stringify(quotedProbe));
  assert.equal(quotedProbe.red_on_base, true);

  // Security negative control: inline eval flag must be rejected
  const evalProbe = runFaultProbe({
    repoDir: repo,
    contract: buildContractFixture({
      verification: { strategy: 'cli', driver: 'node -e "process.exit(0)" verify.test.mjs', independent_required: false },
    }),
    mode: 'base-red',
    base: 'HEAD~1',
  });
  assert.equal(evalProbe.verdict, 'BLOCKED');
  assert.equal(evalProbe.code, 'DRIVER_NOT_FOUND');
});

test('v0.3.10-4: symlink/junction/8.3 alias paths stay consistent across verifier-runner and checkFreshness', async (t) => {
  const root = makeTempDir('sp-v0310-alias-', { t });
  const realDir = path.join(root, 'real-repo');
  const linkDir = path.join(root, 'link-repo');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'verify.mjs'), 'process.exit(0);\n', 'utf8');
  fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  const contract = buildContractFixture({
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: false },
  });
  const fm = {
    schema_version: '1.0',
    features: [{ id: 'f1', driver: { command: 'verify.mjs', runtime: 'node', args: [] } }],
  };
  const fmPath = path.join(realDir, 'feature-map.json');
  writeJson(fmPath, fm);

  const v1 = runVerifier({
    repoDir: linkDir,
    driverPath: path.join(realDir, 'verify.mjs'),
    featureMap: fm,
    featureMapPath: fmPath,
    contract,
    outPath: path.join(realDir, '.stackpowers', 'runs', 'alias', 'receipt.json'),
  });
  assert.equal(v1.verdict, 'PASS', JSON.stringify(v1));
  assert.equal(v1.receipt.artifacts[0], '.stackpowers/runs/alias/verify.log');
  assert.equal(v1.receipt.verifier.path, 'verify.mjs');

  const v2 = runVerifier({
    repoDir: linkDir,
    driverPath: 'verify.mjs',
    contract,
    outPath: path.join(realDir, '.stackpowers', 'runs', 'alias2', 'receipt.json'),
  });
  assert.equal(v2.verdict, 'PASS', JSON.stringify(v2));
  assert.equal(v2.receipt.artifacts[0], '.stackpowers/runs/alias2/verify.log');

  const fresh = checkFreshness({
    receipt: v2.receipt,
    contract,
    repoDir: linkDir,
    verifierPath: path.join(realDir, 'verify.mjs'),
  });
  assert.equal(fresh.fresh, true, JSON.stringify(fresh.mismatches));

  // Out-of-repo runVerifier on an alias path (mirrors Windows RUNNER~1 vs runneradmin) must validate cleanly
  const outNoRepo = path.join(linkDir, 'out-norepo', 'receipt.json');
  const vNoRepo = runVerifier({
    driverPath: path.join(linkDir, 'verify.mjs'),
    contract,
    outPath: outNoRepo,
  });
  assert.equal(vNoRepo.verdict, 'PASS', JSON.stringify(vNoRepo));
  assert.equal(vNoRepo.receipt_valid, true);
  assert.equal(validateReceipt(vNoRepo.receipt, { baseDir: path.join(linkDir, 'out-norepo') }).valid, true);
  assert.equal(validateReceipt(vNoRepo.receipt, { baseDir: path.join(realDir, 'out-norepo') }).valid, true);
  assert.equal(validateReceipt({ ...vNoRepo.receipt, artifacts: ['../verify.mjs'] }, { baseDir: path.join(linkDir, 'out-norepo') }).valid, false);
});
}

// ============================================================================
// Section: m6-p0-harness-garden.test.mjs
// ============================================================================
{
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
}
