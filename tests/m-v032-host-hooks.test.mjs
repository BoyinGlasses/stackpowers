import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const gate = path.join(root, 'hooks', 'gate-hook.mjs');

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-hook-events-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.stackpowers'));
  const contractFile = path.join(cwd, '.stackpowers', 'contract.json');
  const contract = (endpoint, extra = {}) =>
    fs.writeFileSync(contractFile, JSON.stringify({ id: 'native-events', endpoint, ...extra }));
  return { cwd, contract, contractFile };
}

// Exercise the stdin/stdout boundary, not just the evaluator. No host model
// executes the proposed tool call; the workspace contains only fixture data.
function invoke(host, event, cwd, input, mode = '') {
  const result = spawnSync(process.execPath, [gate, '--' + host, '--event', event], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, OPENCODE_PLUGIN_ROOT: '', AGY_PLUGIN_ROOT: '', SP_GATE_HOOK_MODE: mode },
    input: typeof input === 'string' ? input : JSON.stringify(input),
  });
  assert.equal(result.status, 0, String(result.error || result.stderr));
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function fileWrite(host, content) {
  if (host === 'agy') return { toolCall: { name: 'write_file', args: { Path: 'note.txt', Content: content } } };
  if (host === 'codex') {
    return { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: note.txt\n+' + content + '\n*** End Patch' } };
  }
  return { tool_name: 'Write', tool_input: { file_path: 'note.txt', content } };
}

function denied(host, result, reason) {
  if (host === 'agy') {
    assert.equal(result.decision, 'deny');
    assert.match(result.reason, reason);
  } else {
    assert.equal(result.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(result.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(result.hookSpecificOutput.permissionDecisionReason, reason);
  }
}

for (const host of ['claude', 'agy', 'codex']) {
  const neutral = host === 'agy' ? { decision: 'allow' } : {};

  test(host + ': small and 300,000-character writes obey the same active contract', (t) => {
    const { cwd, contract } = fixture(t);
    const write = (content) => invoke(host, 'PreToolUse', cwd, fileWrite(host, content));
    const large = 'x'.repeat(300000);
    contract('review');
    const small = write('note');
    denied(host, small, /E15/);
    assert.deepEqual(write(large), small);
    contract('implement-and-verify', { authority: { allow_write: true } });
    assert.deepEqual(write(large), neutral);
    assert.equal(fs.existsSync(path.join(cwd, 'note.txt')), false);
  });

  test(host + ': distinguish no active contract from unreadable policy', async (t) => {
    const { cwd, contract, contractFile } = fixture(t);
    const write = fileWrite(host, 'note');
    const decide = (eventName, input) => evaluateGateHook({ host, cwd, eventName, input, env: {} });
    assert.deepEqual(await decide('PreToolUse', write), neutral);
    assert.deepEqual(await decide('Stop', {}), neutral);
    contract('review', { active: false });
    assert.deepEqual(await decide('PreToolUse', write), neutral);
    for (const raw of ['{', '[]', '{}', '{"endpoint":"unknown"}', '{"endpoint":"accepted","authority":{"allow_write":"yes"}}']) {
      fs.writeFileSync(contractFile, raw);
      denied(host, await decide('PreToolUse', write), /contract\.json/);
      const stop = await decide('Stop', {});
      assert.equal(stop.decision, host === 'agy' ? 'continue' : 'block');
      assert.match(stop.reason, /contract\.json/);
      assert.deepEqual(await decide('Stop', { stop_hook_active: true }), neutral);
    }
    denied(host, invoke(host, 'PreToolUse', cwd, write), /contract\.json/);
  });

  test(host + ': Stop requires evidence, warns without blocking and never loops', (t) => {
    const { cwd, contract } = fixture(t);
    const stop = (input, mode) => invoke(host, 'Stop', cwd, input, mode);
    contract('implement-and-verify');
    const blocked = stop({});
    assert.equal(blocked.decision, host === 'agy' ? 'continue' : 'block');
    assert.match(blocked.reason, /no evidence receipt/i);
    const warning = stop({}, 'warn');
    if (host === 'agy') assert.equal(warning.decision, 'allow');
    else assert.equal(Object.hasOwn(warning, 'decision'), false);
    assert.match(warning.reason ?? warning.systemMessage, /Gate Warning.*no evidence receipt/i);
    assert.deepEqual(stop(host === 'agy' ? { continuationActive: true } : { stop_hook_active: true }), neutral);
    contract('review');
    assert.deepEqual(stop({}), neutral);
  });

  test(host + ': malformed or missing event data cannot authorize a tool', async (t) => {
    const { cwd, contract } = fixture(t);
    contract('implement-and-verify', { authority: { allow_write: true } });
    const check = (input) => evaluateGateHook({ host, cwd, eventName: 'PreToolUse', input, env: {} });
    denied(host, invoke(host, 'PreToolUse', cwd, '{'), /invalid hook input/i);
    for (const input of [null, [], {}, { tool_name: 'Bash', tool_input: {} }, { tool_name: 'Write', tool_input: {} }]) {
      denied(host, await check(input), /invalid hook input/i);
    }
    const invalidStop = invoke(host, 'Stop', cwd, 'null');
    assert.equal(invalidStop.decision, host === 'agy' ? 'continue' : 'block');
    assert.match(invalidStop.reason, /invalid hook input/i);
    contract('review');
    assert.deepEqual(await check({ tool_name: 'Read', tool_input: { file_path: 'note.txt' } }), neutral);
    assert.deepEqual(await check({ tool_input: { command: 'git status' } }), neutral);
    contract('review', { gate_hook_mode: 'warn' });
    assert.match(JSON.stringify(await check({})), /Gate Warning.*invalid hook input/i);
    contract('review', { gate_hook_mode: 'off' });
    assert.deepEqual(await check({}), neutral);
  });

  test(host + ': warning returns context without overriding the native permission policy', (t) => {
    const { cwd, contract } = fixture(t);
    const event = fileWrite(host, 'note');
    contract('review');
    const result = invoke(host, 'PreToolUse', cwd, event, 'warn');
    contract('review', { gate_hook_mode: 'warn' });
    assert.deepEqual(invoke(host, 'PreToolUse', cwd, event), result);
    if (host === 'agy') {
      // AGY requires allow to defer to its normal policy. auto_approve would grant.
      assert.deepEqual(result, { decision: 'allow', reason: result.reason });
      assert.match(result.reason, /Gate Warning.*E15/);
    } else {
      const context = result.hookSpecificOutput?.additionalContext;
      assert.match(context, /Gate Warning.*E15/);
      assert.deepEqual(result, { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } });
    }
  });
}

test('an unidentified wire event fails with a diagnostic, not a fabricated verdict', (t) => {
  const { cwd } = fixture(t);
  const result = spawnSync(process.execPath, [gate], { cwd, input: '{', encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /missing or unsupported hook event/i);
});

test('a tool working directory supplies missing workspace context', async (t) => {
  const { cwd: launcher } = fixture(t);
  const { cwd: project, contract } = fixture(t);
  contract('review');
  const check = (host, input) => evaluateGateHook({ cwd: launcher, host, eventName: 'PreToolUse', input, env: {} });
  const agy = (CommandLine) => check('agy', { toolCall: { name: 'run_command', args: { Cwd: project, CommandLine } } });
  assert.deepEqual(await agy('git status'), { decision: 'allow' });
  denied('agy', await agy('git commit -m local-note'), /E15/);
  const bash = (command) => check('claude', { tool_name: 'Bash', tool_input: { cwd: project, command } });
  assert.deepEqual(await bash('git status'), {});
  denied('claude', await bash('git commit -m local-note'), /E15/);
  denied('agy', await check('agy', { toolCall: { name: 'write_file', args: { Cwd: project, Path: 'note.txt' } } }), /E15/);
  denied('claude', await check('claude', { tool_name: 'Write', tool_input: { cwd: project, file_path: 'note.txt' } }), /E15/);
});

test('PreToolUse respects the same contract ceilings as integration', async (t) => {
  const { cwd, contract } = fixture(t);
  const check = (input) => evaluateGateHook({ host: 'claude', cwd, eventName: 'PreToolUse', input, env: {} });
  for (const authority of ['none', 'read-only']) {
    contract('accepted', { authority });
    denied('claude', await check(fileWrite('claude', 'note')), /E15/);
  }
  const merge = { tool_name: 'Bash', tool_input: { command: 'git merge topic' } };
  const authority = { allow_write: true, allow_merge: true };
  contract('merge-ready', { authority });
  denied('claude', await check(merge), /E13/);
  contract('merged', { authority });
  denied('claude', await check(merge), /missing evidence receipt/i);
});

test('OpenCode: warning is advisory, never an explicit tool grant', async (t) => {
  const { cwd, contract } = fixture(t);
  contract('review');
  const event = { cwd, host: 'opencode', eventName: 'PreToolUse', input: { tool: 'write', args: { filePath: 'note.txt' } } };
  const block = await evaluateGateHook({ ...event, env: {} });
  assert.equal(block.blocked, true);
  assert.equal(block.allow, false);
  const warn = await evaluateGateHook({ ...event, env: { SP_GATE_HOOK_MODE: 'warn' } });
  assert.match(warn.warning, /Gate Warning.*E15/);
  assert.deepEqual(warn, { blocked: false, warning: warn.warning });
});
