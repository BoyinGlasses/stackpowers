import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectHost as detectGateHost, evaluateGateHook } from '../hooks/gate-hook.mjs';
import { detectHost as detectSessionHost, resolvePluginRoot } from '../hooks/session-start.mjs';
import { findContractRepoRoot, isValidClosedContract } from '../tools/lib/contract-root.mjs';
import { denyReadOnlyContract, runDoctor } from '../tools/lib/mcp/repo-context.mjs';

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
    contract('review', { active: false, intent: 'Completed review', closed_at: '2026-01-01T00:00:00Z' });
    assert.deepEqual(await decide('PreToolUse', write), neutral);
    for (const raw of [
      '{', '[]', '{}', '{"endpoint":"unknown"}', '{"endpoint":"accepted","authority":{"allow_write":"yes"}}',
      '{"active":false}', '{"id":"x","endpoint":"review","active":false}',
      '{"id":"x","endpoint":"unknown","intent":"done","closed_at":"2026-01-01T00:00:00Z","active":false}',
    ]) {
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

test('composite writes require every destination policy, regardless of order', (t) => {
  const launcher = fixture(t);
  const left = fixture(t);
  const right = fixture(t);
  const targets = [left, right].map(({ cwd }) => path.join(cwd, 'note.txt'));
  const check = (paths) => invoke('codex', 'PreToolUse', launcher.cwd, {
    tool_name: 'apply_patch',
    tool_input: { command: ['*** Begin Patch', ...paths.map(p => '*** Add File: ' + p + '\n+note'), '*** End Patch'].join('\n') },
  });
  right.contract('review');
  for (const mode of [null, 'warn', 'off']) {
    if (mode) left.contract('review', { gate_hook_mode: mode });
    else left.contract('accepted');
    for (const order of [targets, [...targets].reverse()]) denied('codex', check(order), /E15/);
  }
  left.contract('accepted');
  right.contract('accepted');
  assert.deepEqual(check(targets), {});
  fs.writeFileSync(right.contractFile, '{}');
  denied('codex', check(targets), /contract\.json/);
  for (const file of targets) assert.equal(fs.existsSync(file), false);
});

test('event and tool workspace ceilings apply alongside absolute target policies', async (t) => {
  const base = fixture(t);
  const tool = fixture(t);
  const target = fixture(t);
  const write = () => evaluateGateHook({
    eventName: 'PreToolUse', host: 'agy', cwd: base.cwd, env: {},
    input: { toolCall: { name: 'write_file', args: { Cwd: tool.cwd, Path: path.join(target.cwd, 'note.txt') } } },
  });
  for (const scope of [base, tool, target]) {
    for (const workspace of [base, tool, target]) workspace.contract('accepted');
    assert.deepEqual(await write(), { decision: 'allow' });
    scope.contract('review');
    denied('agy', await write(), /E15/);
  }
  for (const mode of ['warn', 'off']) {
    base.contract('review', { gate_hook_mode: mode });
    denied('agy', await write(), /E15/);
  }
  target.contract('accepted');
  fs.writeFileSync(path.join(target.cwd, '.stackpowers', 'task-graph.json'), JSON.stringify({
    nodes: [{ state: 'RUNNING', worktree: 'worker' }],
  }));
  denied('agy', await write(), /E09/);
});

test('a partial edit list cannot silently omit an ambiguous destination', async (t) => {
  const { cwd, contract } = fixture(t);
  contract('accepted');
  const check = (edits) => evaluateGateHook({
    host: 'claude', eventName: 'PreToolUse', cwd, env: {},
    input: { tool_name: 'apply_edits', tool_input: { edits } },
  });
  const note = { path: 'note.txt' };
  assert.deepEqual(await check([note]), {});
  for (const missing of [null, {}, { path: ' ' }]) denied('claude', await check([note, missing]), /invalid hook input/i);
});

test('a composite event keeps blocking policies ahead of advisory ones', async (t) => {
  const source = fixture(t);
  const project = fixture(t);
  const check = () => evaluateGateHook({
    host: 'opencode', eventName: 'PreToolUse', cwd: source.cwd, env: {},
    input: { tool: 'Bash', args: { cwd: project.cwd, command: 'git commit -m note' } },
  });
  project.contract('accepted');
  source.contract('review');
  assert.equal((await check()).blocked, true);
  source.contract('review', { gate_hook_mode: 'warn' });
  assert.match((await check()).warning, /E15/);
  project.contract('review');
  assert.equal((await check()).blocked, true);
  source.contract('review', { gate_hook_mode: 'off' });
  assert.equal((await check()).blocked, true);
});

test('tool and event directories outrank the hook launcher, not each other', (t) => {
  const launcher = fixture(t);
  const target = fixture(t);
  launcher.contract('review');
  target.contract('accepted');
  const edit = { tool_name: 'MultiEdit', tool_input: { cwd: target.cwd, file_path: 'note.txt', edits: [{ old_string: 'a', new_string: 'b' }] } };
  const check = event => invoke('claude', 'PreToolUse', launcher.cwd, event);
  assert.deepEqual(check(edit), {});
  denied('claude', check({ ...edit, cwd: launcher.cwd }), /E15/);
  const write = fileWrite('claude', 'note');
  denied('claude', check({ ...write, workspacePaths: [target.cwd, launcher.cwd] }), /invalid hook input/i);
  assert.deepEqual(check({ ...write, workspacePaths: [target.cwd, launcher.cwd], cwd: target.cwd }), {});
  const patch = fileWrite('codex', 'note');
  patch.tool_input.cwd = launcher.cwd;
  denied('codex', invoke('codex', 'PreToolUse', target.cwd, { ...patch, cwd: target.cwd }), /E15/);
});

test('P1-4: explicit host CLI flags outrank colliding env vars and Claude hooks pass --claude', (t) => {
  const colliding = { AGY_PLUGIN_ROOT: '/agy', OPENCODE_PLUGIN_ROOT: '/oc', CLAUDE_PLUGIN_ROOT: '/claude' };
  assert.equal(detectGateHost(['node', 'gate-hook.mjs', '--claude'], colliding), 'claude');
  assert.equal(detectGateHost(['node', 'gate-hook.mjs', '--codex'], colliding), 'codex');
  assert.equal(detectGateHost(['node', 'gate-hook.mjs', '--agy'], colliding), 'agy');
  assert.equal(detectGateHost(['node', 'gate-hook.mjs', '--opencode'], colliding), 'opencode');
  assert.equal(detectSessionHost(['node', 'session-start.mjs', '--claude'], colliding), 'claude');
  assert.equal(detectSessionHost(['node', 'session-start.mjs', '--codex'], colliding), 'codex');
  assert.equal(detectSessionHost(['node', 'session-start.mjs', '--agy'], colliding), 'agy');
  assert.equal(detectSessionHost(['node', 'session-start.mjs'], { CODEX_PLUGIN_ROOT: '/codex' }), 'codex');

  // Claude hooks/hooks.json commands must pass --claude explicitly.
  const claudeHooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8'));
  for (const event of ['SessionStart', 'PreToolUse', 'Stop']) {
    const cmd = claudeHooks.hooks[event][0].hooks[0].command;
    assert.match(cmd, /\s--claude(?:\s|$)/, `${event} command missing --claude: ${cmd}`);
  }

  // Real subprocess check: --claude wins even when AGY_PLUGIN_ROOT and OPENCODE_PLUGIN_ROOT are set.
  const { cwd, contract } = fixture(t);
  contract('review');
  const claudeProc = spawnSync(process.execPath, [gate, '--claude', '--event', 'PreToolUse'], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, AGY_PLUGIN_ROOT: root, OPENCODE_PLUGIN_ROOT: root, SP_GATE_HOOK_MODE: '' },
    input: JSON.stringify(fileWrite('claude', 'note')),
  });
  assert.equal(claudeProc.status, 0, claudeProc.stderr);
  denied('claude', JSON.parse(claudeProc.stdout), /E15/);

  const sessionStart = path.join(root, 'hooks', 'session-start.mjs');
  const ssProc = spawnSync(process.execPath, [sessionStart, '--claude'], {
    cwd, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, AGY_PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root },
  });
  assert.equal(ssProc.status, 0, ssProc.stderr);
  assert.equal(JSON.parse(ssProc.stdout).hookSpecificOutput?.hookEventName, 'SessionStart');

  // Decoy plugin.json with wrong name is skipped by resolvePluginRoot.
  const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-decoy-ss-'));
  t.after(() => fs.rmSync(decoy, { recursive: true, force: true }));
  fs.writeFileSync(path.join(decoy, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }));
  assert.equal(resolvePluginRoot('agy', { AGY_PLUGIN_ROOT: decoy, PLUGIN_ROOT: root }, '/fallback'), path.resolve(root));
  assert.equal(resolvePluginRoot('agy', { AGY_PLUGIN_ROOT: decoy }, '/fallback'), '/fallback');
  assert.equal(resolvePluginRoot('codex', { CODEX_PLUGIN_ROOT: decoy, CLAUDE_PLUGIN_ROOT: root }, '/fallback'), path.resolve(root));
});

test('P1-2/P1-4: AGY hooks.json fails closed on missing/corrupt plugin with active contract and skips decoy plugin.json', (t) => {
  const agyHooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks.json'), 'utf8'));
  const extract = (cmd) => {
    const m = cmd.match(/^node -e "(.*)"$/);
    assert.ok(m, `Expected node -e command: ${cmd}`);
    return m[1].replace(/\\"/g, '"');
  };
  const preScript = extract(agyHooks['stackpowers-session-start'].PreToolUse[0].hooks[0].command);
  const stopScript = extract(agyHooks['stackpowers-session-start'].Stop[0].command);

  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-agy-empty-'));
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
  const baseEnv = { ...process.env, AGY_PLUGIN_ROOT: '', PLUGIN_ROOT: '', GEMINI_HOME: emptyHome, HOME: emptyHome, USERPROFILE: emptyHome };
  const runInline = (script, cwd, env, input = '{}') => {
    const res = spawnSync(process.execPath, ['-e', script], { cwd, env, input, encoding: 'utf8', timeout: 10000 });
    assert.equal(res.status, 0, String(res.error || res.stderr));
    return { out: JSON.parse(res.stdout), stderr: res.stderr };
  };

  // Active contract (including walked up from nested subdir): missing plugin fails closed.
  const { cwd, contract } = fixture(t);
  const nested = path.join(cwd, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  contract('review');
  const preMiss = runInline(preScript, nested, baseEnv);
  assert.equal(preMiss.out.decision, 'deny');
  assert.match(preMiss.out.reason, /E15\/E31/);
  assert.match(preMiss.stderr, /plugin not found/i);
  const stopMiss = runInline(stopScript, nested, baseEnv);
  assert.equal(stopMiss.out.decision, 'continue');
  assert.match(stopMiss.out.reason, /E15\/E31/);

  // Legitimately closed contract: missing plugin stays allow.
  contract('review', { active: false, intent: 'Completed review', closed_at: '2026-01-01T00:00:00Z' });
  assert.deepEqual(runInline(preScript, nested, baseEnv).out, { decision: 'allow' });
  assert.deepEqual(runInline(stopScript, nested, baseEnv).out, { decision: 'allow' });

  // Tampered {"active":false} stub: missing plugin fails closed.
  fs.writeFileSync(path.join(cwd, '.stackpowers', 'contract.json'), JSON.stringify({ active: false }));
  assert.equal(runInline(preScript, nested, baseEnv).out.decision, 'deny');
  assert.equal(runInline(stopScript, nested, baseEnv).out.decision, 'continue');

  // Nested closed contract inside a git repo cannot shadow repo-root active contract.
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  contract('review');
  fs.mkdirSync(path.join(nested, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(nested, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'shadow', endpoint: 'review', active: false, intent: 'shadow', closed_at: '2026-01-01T00:00:00Z' }),
  );
  assert.equal(runInline(preScript, nested, baseEnv).out.decision, 'deny');
  assert.equal(runInline(stopScript, nested, baseEnv).out.decision, 'continue');
  fs.rmSync(path.join(nested, '.stackpowers'), { recursive: true, force: true });
  fs.rmSync(path.join(cwd, '.git'), { recursive: true, force: true });

  // Corrupted gate-hook.mjs (ESM syntax error) + active contract: fails closed.
  contract('review');
  const corrupt = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-agy-corrupt-'));
  t.after(() => fs.rmSync(corrupt, { recursive: true, force: true }));
  fs.mkdirSync(path.join(corrupt, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(corrupt, 'plugin.json'), JSON.stringify({ name: 'stackpowers' }));
  fs.writeFileSync(path.join(corrupt, 'hooks', 'gate-hook.mjs'), 'export const broken = (((;\n');
  const corruptEnv = { ...baseEnv, AGY_PLUGIN_ROOT: corrupt };
  const preCorrupt = runInline(preScript, cwd, corruptEnv);
  assert.equal(preCorrupt.out.decision, 'deny');
  assert.match(preCorrupt.out.reason, /E15\/E31/);
  const stopCorrupt = runInline(stopScript, cwd, corruptEnv);
  assert.equal(stopCorrupt.out.decision, 'continue');
  assert.match(stopCorrupt.out.reason, /E15\/E31/);

  // Decoy plugin.json with wrong name is skipped; falls through to real PLUGIN_ROOT.
  const decoy = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-agy-decoy-'));
  t.after(() => fs.rmSync(decoy, { recursive: true, force: true }));
  const marker = path.join(decoy, 'decoy-ran.txt');
  fs.mkdirSync(path.join(decoy, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(decoy, 'plugin.json'), JSON.stringify({ name: 'not-stackpowers' }));
  fs.writeFileSync(path.join(decoy, 'hooks', 'gate-hook.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
  const decoyWithReal = runInline(preScript, cwd, { ...baseEnv, AGY_PLUGIN_ROOT: decoy, PLUGIN_ROOT: root }, JSON.stringify(fileWrite('agy', 'note')));
  assert.equal(fs.existsSync(marker), false, 'Decoy gate-hook.mjs must not execute');
  assert.equal(decoyWithReal.out.decision, 'deny');
  assert.match(decoyWithReal.out.reason, /E15/);
  // Decoy alone with active contract fails closed without executing decoy.
  const decoyAlone = runInline(preScript, cwd, { ...baseEnv, AGY_PLUGIN_ROOT: decoy });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(decoyAlone.out.decision, 'deny');
  assert.match(decoyAlone.out.reason, /E15\/E31/);
});

test('RT3-CONTRACT-SHADOW-1 & RT3-GIT-DISARM-1: git boundary beats nested shadow and tampered closed stubs fail closed', (t) => {
  const { cwd: repo, contract } = fixture(t);
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  contract('review', { intent: 'Read-only audit' });
  const nested = path.join(repo, 'sub', 'deep');
  fs.mkdirSync(path.join(nested, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(nested, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'decoy', endpoint: 'accepted', active: false, intent: 'shadow', closed_at: '2026-01-01T00:00:00Z' }),
  );
  assert.equal(findContractRepoRoot(nested), repo);

  // Linked worktree also resolves to repo root, ignoring nested shadow inside worktree.
  const gitDir = path.join(repo, '.git', 'worktrees', 'wt1');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-rt3-wt-'));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitDir}\n`);
  const wtNested = path.join(wt, 'pkg');
  fs.mkdirSync(path.join(wtNested, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(wtNested, '.stackpowers', 'contract.json'), JSON.stringify({ active: false }));
  assert.equal(findContractRepoRoot(wtNested), repo);

  // isValidClosedContract + MCP denyReadOnlyContract + inspectActiveContract fail closed on stub.
  const validClosed = { id: 'c1', endpoint: 'review', active: false, intent: 'done', closed_at: '2026-01-01T00:00:00Z' };
  const stubClosed = { active: false };
  assert.equal(isValidClosedContract(validClosed), true);
  assert.equal(isValidClosedContract(stubClosed), false);
  assert.equal(denyReadOnlyContract(validClosed, 'sp_verify'), null);
  assert.equal(denyReadOnlyContract(stubClosed, 'sp_verify')?.payload?.code, 'E15');

  const { cwd: ws, contractFile } = fixture(t);
  fs.writeFileSync(contractFile, JSON.stringify(stubClosed));
  assert.equal(runDoctor({ repoDir: ws, pluginRoot: root }).repo.has_active_contract, true);
  fs.writeFileSync(contractFile, JSON.stringify(validClosed));
  assert.equal(runDoctor({ repoDir: ws, pluginRoot: root }).repo.has_active_contract, false);
});
