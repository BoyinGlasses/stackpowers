// Consolidated domain test suite: hooks-hosts-and-stop.test.mjs
// Merged from: m-codex-hooks.test.mjs, m-v032-host-hooks.test.mjs, m-v033-stop.test.mjs, m-v100-wave1-hook-root.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectHost as detectGateHost, evaluateGateHook } from '../hooks/gate-hook.mjs';
import { detectHost as detectSessionHost, resolvePluginRoot } from '../hooks/session-start.mjs';
import { buildCheckpointFromContext } from '../tools/lib/checkpoint/store.mjs';
import { findContractRepoRoot, isValidClosedContract } from '../tools/lib/contract-root.mjs';
import { validateBundle } from '../tools/lib/manifest/bundle.mjs';
import { denyReadOnlyContract, runDoctor } from '../tools/lib/mcp/repo-context.mjs';
import { packageRelease } from '../tools/package-release.mjs';

// ============================================================================
// Section: m-codex-hooks.test.mjs
// ============================================================================
{
const root = fileURLToPath(new URL('../', import.meta.url));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// Run the exact installed command, not just the exported evaluator. The Codex
// host verifier only checks manifests; no model, CLI or user config is needed.
test('Codex-only package runs native hook fixtures without Claude bootstrap', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stackpowers codex #'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const out = path.join(tmp, 'release');
  const report = JSON.parse(execFileSync(process.execPath, [
    'tools/package-release.mjs', '--out', out, '--host', 'codex', '--verify-hosts', '--json',
  ], { cwd: root, encoding: 'utf8' }));
  assert.equal(report.ok, true);
  const plugin = path.join(out, 'hosts', 'codex');
  const manifest = readJson(path.join(plugin, '.codex-plugin', 'plugin.json'));
  assert.equal(manifest.hooks, './hooks/codex-hooks.json');
  assert.ok(fs.existsSync(path.join(plugin, manifest.skills, 'using-stackpowers', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(plugin, 'hooks', 'session-start.mjs')));
  assert.ok(!fs.existsSync(path.join(plugin, 'hooks', 'hooks.json')));
  const file = path.join(plugin, manifest.hooks);
  const { hooks } = readJson(file);
  assert.deepEqual(Object.keys(hooks).sort(), ['PreCompact', 'PreToolUse', 'SessionStart', 'Stop']);
  const matcher = new RegExp(hooks.PreToolUse[0].matcher);
  for (const tool of [
    'Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit',
    'apply_patch', 'Read', 'read_file', 'Grep', 'Glob', 'mcp__other__Read', 'mcp__github__merge_pull_request',
  ]) {
    assert.ok(matcher.test(tool), `Expected Codex PreToolUse matcher to match ${tool}`);
  }
  assert.ok(!matcher.test('NotATool') && !matcher.test('ReadExtra'));
  const workspace = path.join(tmp, 'workspace');
  const state = path.join(workspace, '.stackpowers');
  fs.mkdirSync(state, { recursive: true });
  const write = (name, data) => fs.writeFileSync(path.join(state, name), JSON.stringify(data));
  const contract = (endpoint, extra = {}) => write('contract.json', { id: 'codex-test', endpoint, active: true, ...extra });
  function run(event, fields = {}, mode = '') {
    const [group] = hooks[event];
    if (event === 'PreToolUse') assert.match(fields.tool_name, matcher);
    const result = spawnSync(group.hooks[0].command, {
      shell: true, cwd: tmp, encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ hook_event_name: event, cwd: workspace, session_id: 'fixture', ...fields }),
      env: { ...process.env, PLUGIN_ROOT: plugin, AGY_PLUGIN_ROOT: tmp, SP_GATE_HOOK_MODE: mode },
    });
    assert.equal(result.status, 0, String(result.error || result.stderr));
    assert.equal(result.stderr, '');
    return JSON.parse(result.stdout);
  }
  const shell = (command, mode) => run('PreToolUse', { tool_name: 'Bash', tool_input: { command } }, mode);
  const patch = (body) => run('PreToolUse', {
    tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n' + body + '\n*** End Patch' },
  });
  function denied(payload, reason) {
    assert.equal(payload.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.equal(payload.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(payload.hookSpecificOutput.permissionDecisionReason, reason);
  }

  await t.test('SessionStart injects bootstrap context and discovers SemVer-highest cache entry', () => {
    const ss = run('SessionStart');
    assert.equal(ss.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(ss.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);
    assert.match(ss.hookSpecificOutput?.additionalContext || '', /STACKPOWERS_CLI=/);

    const cacheHome = path.join(tmp, 'codex-cache-home');
    const pkgMajor = Number(String(readJson(path.join(plugin, '.codex-plugin', 'plugin.json')).version).split('.')[0]) || 2;
    const lowVer = `${pkgMajor}.2.0`;
    const highVer = `${pkgMajor}.10.0`;
    const lowDir = path.join(cacheHome, 'plugins', 'cache', 'local', 'stackpowers', lowVer);
    const highDir = path.join(cacheHome, 'plugins', 'cache', 'local', 'stackpowers', highVer);
    for (const [dir, ver] of [[lowDir, lowVer], [highDir, highVer]]) {
      fs.cpSync(plugin, dir, { recursive: true });
      const pjPath = path.join(dir, '.codex-plugin', 'plugin.json');
      const pj = readJson(pjPath);
      pj.version = ver;
      fs.writeFileSync(pjPath, JSON.stringify(pj));
    }
    const [ssGroup] = hooks.SessionStart;
    const res = spawnSync(ssGroup.hooks[0].command, {
      shell: true, cwd: tmp, encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', cwd: workspace, session_id: 'fixture' }),
      env: {
        ...process.env,
        STACKPOWERS_PLUGIN_ROOT: '', PLUGIN_ROOT: '', CODEX_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: '',
        AGY_PLUGIN_ROOT: tmp, CODEX_HOME: cacheHome, HOME: cacheHome, USERPROFILE: cacheHome,
      },
    });
    assert.equal(res.status, 0, String(res.error || res.stderr));
    assert.equal(res.stderr, '');
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(
      parsed.hookSpecificOutput?.additionalContext?.includes(highDir),
      `Expected SemVer-highest cache root ${highDir}, got: ${parsed.hookSpecificOutput?.additionalContext?.slice(0, 300)}`,
    );
  });
  await t.test('no active contract yields one empty verdict per event', () => {
    assert.deepEqual(shell('git push origin main'), {});
    assert.deepEqual(run('Stop'), {});
  });
  await t.test('linked worktrees inherit the main contract and cannot bypass unreadable metadata', () => {
    contract('review');
    const gitDir = path.join(workspace, '.git', 'worktrees', 'worker');
    const child = path.join(tmp, 'linked');
    const cwd = path.join(child, 'nested');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(child, '.git'), 'gitdir: ' + gitDir + '\n');
    const attempt = () => run('PreToolUse', {
      cwd, tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: note\n+value\n*** End Patch' },
    });
    // Incomplete gitdir metadata must not turn a missing commondir into a new workspace.
    denied(attempt(), /E15.*hook context/);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    denied(attempt(), /E15.*read-only/);
    contract('implement-and-verify', { authority: { allow_write: true } });
    assert.deepEqual(attempt(), {});
  });
  await t.test('Bash uses command; warns without granting permissions', () => {
    contract('implement-and-verify');
    assert.deepEqual(shell('git status'), {});
    denied(shell('git push origin main'), /missing evidence receipt/i);
    const warning = shell('git push origin main', 'warn');
    assert.match(warning.hookSpecificOutput.additionalContext, /Gate Warning/);
    assert.ok(!('permissionDecision' in warning.hookSpecificOutput));
    assert.deepEqual(shell('git push origin main', 'off'), {});
  });
  await t.test('patch paths include move destinations, deletions and large payloads', () => {
    contract('review');
    const deferred = '*** Add File: .stackpowers/deferred-work.md\n+later';
    denied(patch(deferred), /E15/);
    denied(patch(deferred + '\n*** Delete File: src/a.js'), /E15/);
    denied(patch('*** Update File: deferred-work.md\n*** Move to: src/a.js\n@@\n-a\n+b'), /E15/);
    denied(patch('*** Add File: src/b.js\n+' + 'x'.repeat(300000)), /E15/);
    denied(run('PreToolUse', { tool_name: 'mcp__fs__apply_edits', tool_input: { edits: [{ path: 'b' }] } }), /E15/);
    contract('implement-and-verify', { authority: { allow_write: true }, scope: { allowed_paths: ['.stackpowers/deferred-work.md'] } });
    assert.deepEqual(patch(deferred), {});
  });
  await t.test('patch text is not a shell; contract scope boundaries apply', () => {
    contract('implement-and-verify');
    const body = '*** Add File: docs/example.md\n+example; git push origin main';
    assert.deepEqual(patch(body), {});
    contract('implement-and-verify', { scope: { allowed_paths: ['worker/**'] } });
    denied(patch(body), /E09/);
    const workerPatch = '*** Add File: worker/file\n+ok';
    assert.deepEqual(patch(workerPatch), {});
    denied(patch(workerPatch + '\n*** Delete File: src/a.js'), /E09/);
    denied(patch('*** Update File: worker/file\n*** Move to: src/a.js\n@@\n-a\n+b'), /E09/);
    contract('implement-and-verify');
  });
  await t.test('Stop continues once; honest BLOCKED or continuation stops cleanly', () => {
    contract('implement-and-verify');
    const verdict = run('Stop', { stop_hook_active: false });
    assert.equal(verdict.decision, 'block');
    assert.match(verdict.reason, /no evidence receipt/i);
    assert.match(verdict.reason, /automatically writes a witnessed PASS or BLOCKED receipt/i);
    assert.doesNotMatch(verdict.reason, /record an honest BLOCKED/i);
    assert.deepEqual(run('Stop', { stop_hook_active: true }), {});
    write('checkpoint.json', { implementation_status: { stage: 'BLOCKED' } });
    assert.equal(run('Stop').decision, 'block');
    fs.renameSync(path.join(state, 'checkpoint.json'), path.join(state, 'unbound.json'));
    contract('implement-and-verify', { revision: 1 });
    execFileSync(process.execPath, [
      path.join(plugin, 'bin', 'sp.mjs'), 'checkpoint', 'save', '--stage', 'BLOCKED', '--repo', workspace, '--json',
    ], { cwd: workspace });
    assert.deepEqual(run('Stop'), {});
  });
  await t.test('missing/corrupt plugin fails closed when contract is active and decoy plugin.json is skipped', () => {
    const emptyHome = path.join(tmp, 'empty-codex-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    const runRaw = (event, envOverrides, extraInput = {}, runCwd = tmp) => {
      const [group] = hooks[event];
      const res = spawnSync(group.hooks[0].command, {
        shell: true, cwd: runCwd, encoding: 'utf8', timeout: 10000,
        input: JSON.stringify({ hook_event_name: event, cwd: workspace, session_id: 'fixture', ...extraInput }),
        env: {
          ...process.env,
          PLUGIN_ROOT: '', CODEX_PLUGIN_ROOT: '', CODEX_HOME: emptyHome, HOME: emptyHome, USERPROFILE: emptyHome,
          SP_GATE_HOOK_MODE: '',
          ...envOverrides,
        },
      });
      assert.equal(res.status, 0, String(res.error || res.stderr));
      return { out: JSON.parse(res.stdout), stderr: res.stderr };
    };

    // Active contract: missing plugin denies PreToolUse and blocks Stop.
    contract('review');
    const preMiss = runRaw('PreToolUse', {}, { tool_name: 'Bash', tool_input: { command: 'git status' } });
    denied(preMiss.out, /E15\/E31/);
    assert.match(preMiss.stderr, /plugin not found/i);
    const stopMiss = runRaw('Stop', {});
    assert.equal(stopMiss.out.decision, 'block');
    assert.match(stopMiss.out.reason, /E15\/E31/);

    // Legitimately closed contract: missing plugin stays no-op {}.
    contract('review', { active: false, intent: 'Completed review', closed_at: '2026-01-01T00:00:00Z' });
    assert.deepEqual(runRaw('PreToolUse', {}, { tool_name: 'Bash', tool_input: { command: 'git status' } }).out, {});
    assert.deepEqual(runRaw('Stop', {}).out, {});

    // Tampered {"active":false} stub: missing plugin fails closed.
    write('contract.json', { active: false });
    denied(runRaw('PreToolUse', {}, { tool_name: 'Bash', tool_input: { command: 'git status' } }).out, /E15\/E31/);
    assert.equal(runRaw('Stop', {}).out.decision, 'block');

    // Corrupted gate-hook.mjs (ESM syntax error) + active contract: fails closed.
    contract('review');
    const corrupt = path.join(tmp, 'corrupt-codex');
    fs.mkdirSync(path.join(corrupt, '.codex-plugin'), { recursive: true });
    fs.mkdirSync(path.join(corrupt, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(corrupt, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'stackpowers' }));
    fs.writeFileSync(path.join(corrupt, 'hooks', 'gate-hook.mjs'), 'export const bad = (((;\n');
    const preCorrupt = runRaw('PreToolUse', { PLUGIN_ROOT: corrupt }, { tool_name: 'Bash', tool_input: { command: 'git status' } });
    denied(preCorrupt.out, /E15\/E31/);
    const stopCorrupt = runRaw('Stop', { PLUGIN_ROOT: corrupt });
    assert.equal(stopCorrupt.out.decision, 'block');
    assert.match(stopCorrupt.out.reason, /E15\/E31/);

    // Decoy .codex-plugin/plugin.json with wrong name is skipped; falls through to real CODEX_PLUGIN_ROOT.
    const decoy = path.join(tmp, 'decoy-codex');
    const marker = path.join(decoy, 'decoy-ran.txt');
    fs.mkdirSync(path.join(decoy, '.codex-plugin'), { recursive: true });
    fs.mkdirSync(path.join(decoy, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(decoy, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'decoy-plugin' }));
    fs.writeFileSync(path.join(decoy, 'hooks', 'gate-hook.mjs'), `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); export function main(){}\n`);
    const fallthrough = runRaw('PreToolUse', { PLUGIN_ROOT: decoy, CODEX_PLUGIN_ROOT: plugin }, { tool_name: 'Bash', tool_input: { command: 'git push origin main' } });
    assert.equal(fs.existsSync(marker), false, 'Decoy codex hook must not execute');
    denied(fallthrough.out, /E15/);
    const decoyAlone = runRaw('PreToolUse', { PLUGIN_ROOT: decoy }, { tool_name: 'Bash', tool_input: { command: 'git status' } });
    assert.equal(fs.existsSync(marker), false);
    denied(decoyAlone.out, /E15\/E31/);
  });
  await t.test('validator rejects extra bootstrap and alternate Windows commands', () => {
    const invalid = () => validateBundle({ rootDir: plugin, strict: true }).errors.some(e => e.code === 'CODEX_HOOKS_INVALID');
    fs.writeFileSync(file, JSON.stringify({ hooks: { ...hooks, SessionStart: [] } }));
    assert.ok(invalid());
    hooks.Stop[0].hooks[0].commandWindows = 'node ./untrusted.mjs';
    fs.writeFileSync(file, JSON.stringify({ hooks }));
    assert.ok(invalid());
  });
});
}

// ============================================================================
// Section: m-v032-host-hooks.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v033-stop.test.mjs
// ============================================================================
{
const cli = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));
const csv = JSON.parse(fs.readFileSync(new URL('../fixtures/mini-app-csv/contract.json', import.meta.url), 'utf8'));

function writeMissingInputDriver(cwd) {
  // Run the actual verifier against a fixture whose required input is unavailable.
  fs.writeFileSync(path.join(cwd, 'verify.mjs'), [
    "import { existsSync } from 'node:fs';",
    "if (!existsSync('input.csv')) {",
    "  console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'Missing input.csv' }));",
    "  process.exitCode = 2;",
    "}",
  ].join('\n'));
}

function fixture(t, { withDriver = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stop-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, '.stackpowers', name);
  fs.mkdirSync(file(''));
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const contract = { ...csv, verification: withDriver ? { strategy: 'cli', driver: 'verify.mjs' } : { strategy: 'cli' } };
  write('contract.json', contract);
  const event = (eventName = 'Stop', input = {}) => evaluateGateHook({ cwd, eventName, input, env: {} });
  const sp = (code, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--repo', cwd, '--json'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  return { cwd, file, write, contract, event, sp };
}

test('Stop accepts a bound blocked checkpoint, never a stale or incomplete handoff', async t => {
  const { file, write, contract, event, sp } = fixture(t, { withDriver: false });
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--md', '.stackpowers/checkpoint.md');
  assert.equal(checkpoint.implementation_status.stage, 'blocked');
  assert.equal(Object.hasOwn(checkpoint.goal_intent, 'task_id'), false);
  assert.doesNotMatch(fs.readFileSync(file('checkpoint.md'), 'utf8'), /Task ID:/);
  assert.deepEqual(await event(), {});
  for (const change of [
    { id: 'other-task' }, { revision: 2 }, { revision: '1' }, { revision: undefined },
    { id: undefined }, { task_id: 'other-task' },
  ]) {
    write('contract.json', { ...contract, ...change });
    assert.equal((await event()).decision, 'block', JSON.stringify(change));
    assert.deepEqual(await event('Stop', { stop_hook_active: true }), {});
  }

  write('contract.json', contract);
  for (const change of [
    { goal_intent: { ...checkpoint.goal_intent, contract_id: undefined } },
    { goal_intent: { ...checkpoint.goal_intent, task_id: 'other-task' } },
    { ownership: null },
    { implementation_status: { stage: 'blocked' } },
  ]) {
    write('checkpoint.json', { ...checkpoint, ...change });
    assert.equal((await event()).decision, 'block', JSON.stringify(change));
  }
  // A stale or broken primary JSON must not fall through to an older Markdown twin.
  fs.writeFileSync(file('checkpoint.json'), '{');
  assert.equal((await event()).decision, 'block');
  fs.renameSync(file('checkpoint.json'), file('archived.json'));
  assert.deepEqual(await event(), {});
  write('contract.json', { ...contract, revision: 2 });
  assert.equal((await event()).decision, 'block');
});

test('a real BLOCKED verification may stop only its own task and never authorizes a push', async t => {
  const { cwd, file, write, contract, event, sp } = fixture(t);
  writeMissingInputDriver(cwd);
  const run = sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/receipt.json');
  assert.equal(run.verdict, 'BLOCKED');
  assert.equal(run.receipt_valid, true);
  assert.equal(Object.hasOwn(run.receipt, 'task_id'), false);
  fs.renameSync(path.join(cwd, 'verify.mjs'), path.join(cwd, 'unavailable.mjs'));
  assert.deepEqual(await event(), {});
  const gate = sp(2, 'gate', 'evaluate', '--contract', '.stackpowers/contract.json', '--receipt', '.stackpowers/receipt.json');
  assert.equal(gate.verdict, 'BLOCKED');
  const push = await event('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push' } });
  assert.equal(push.hookSpecificOutput.permissionDecision, 'deny');

  for (const change of [{ id: 'other-task' }, { revision: 2 }, { task_id: 'other-task' }]) {
    write('contract.json', { ...contract, ...change });
    assert.equal((await event()).decision, 'block', JSON.stringify(change));
  }
  write('contract.json', contract);
  const receipt = JSON.parse(fs.readFileSync(file('receipt.json'), 'utf8'));
  for (const invalid of [{ verdict: 'BLOCKED' }, { ...receipt, actor: '' },
    { ...receipt, task_id: 'other-task' }, { ...receipt, contract_revision: '1' }]) {
    write('receipt.json', invalid);
    assert.equal((await event()).decision, 'block');
  }
});

test('checkpoint save carries an explicit task ID across JSON and Markdown', async t => {
  const { file, write, contract, event, sp } = fixture(t, { withDriver: false });
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--md', '.stackpowers/checkpoint.md');
  assert.equal(checkpoint.goal_intent.task_id, 'csv-T2');
  assert.deepEqual(await event(), {});
  fs.renameSync(file('checkpoint.json'), file('archived.json'));
  const loaded = sp(0, 'checkpoint', 'load', '--file', '.stackpowers/checkpoint.md');
  assert.deepEqual(loaded.checkpoint, checkpoint);
  assert.deepEqual(await event(), {});
  write('contract.json', { ...contract, task_id: 'csv-T3' });
  assert.equal((await event()).decision, 'block');
});

test('only BLOCKED receipts echo a declared, nonempty task ID', async t => {
  const { cwd, write, contract, event, sp } = fixture(t);
  const verify = code => sp(code, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/receipt.json').receipt;
  writeMissingInputDriver(cwd);
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  assert.equal(verify(2).task_id, 'csv-T2');
  assert.deepEqual(await event(), {});
  write('contract.json', { ...contract, task_id: 'csv-T3' });
  assert.equal((await event()).decision, 'block');
  for (const task_id of [null, ' ', 2, ['csv-T2']]) {
    write('contract.json', { ...contract, task_id });
    assert.equal(Object.hasOwn(verify(2), 'task_id'), false);
    assert.equal((await event()).decision, 'block');
  }
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  fs.writeFileSync(path.join(cwd, 'input.csv'), 'name\n');
  const pass = verify(0);
  assert.equal(pass.verdict, 'PASS');
  assert.equal(Object.hasOwn(pass, 'task_id'), false);
});

test('resume preserves an old blocker instead of silently assigning it to a new task', t => {
  const { cwd, file, write, contract, sp } = fixture(t);
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(cwd, 'input.csv'), 'name\n');
  git('add', 'input.csv');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'test: seed fixture');
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--next-step', 'Wait for input');
  const bytes = () => fs.readFileSync(file('checkpoint.json'), 'utf8');
  const initial = bytes();
  assert.equal(sp(0, 'checkpoint', 'reconcile').reconciled, true);
  for (const [change, code] of [
    [{ revision: 2 }, 'CONTRACT_REVISION_DRIFT'],
    [{ id: 'other-task' }, 'CONTRACT_ID_DRIFT'],
    [{ task_id: 'csv-T2' }, 'TASK_ID_DRIFT'],
    [{ intent: 'Fix CSV header order' }, 'CONTRACT_INTENT_DRIFT'],
  ]) {
    write('contract.json', { ...contract, ...change });
    const fresh = buildCheckpointFromContext({ contract: { ...contract, ...change }, existingCheckpoint: checkpoint });
    assert.equal(fresh.implementation_status.stage, 'proposed');
    const { drift } = sp(1, 'checkpoint', 'reconcile');
    assert.ok(drift.some(d => d.code === code));
    assert.equal(sp(1, 'checkpoint', 'save').saved, false);
    assert.equal(bytes(), initial);
  }

  // A legacy unbound record remains readable for manual migration, never current.
  write('contract.json', contract);
  delete checkpoint.goal_intent.contract_id;
  write('checkpoint.json', checkpoint);
  assert.equal(sp(0, 'checkpoint', 'load').valid, true);
  assert.ok(sp(1, 'checkpoint', 'reconcile').drift.some(d => d.code === 'CONTRACT_ID_DRIFT'));
  assert.equal(sp(1, 'checkpoint', 'save').saved, false);
  assert.equal(bytes(), JSON.stringify(checkpoint));
  fs.writeFileSync(file('checkpoint.json'), '{');
  assert.equal(sp(1, 'checkpoint', 'save').saved, false);
  assert.equal(bytes(), '{');
});

test('a new checkpoint does not rediscover receipts from the previous revision', t => {
  const { cwd, write, contract, sp } = fixture(t);
  writeMissingInputDriver(cwd);
  sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/runs/r1/receipt.json');
  const before = sp(0, 'checkpoint', 'save', '--file', '.stackpowers/r1.json').checkpoint;
  assert.equal(before.verified_state.items[0].verdict, 'BLOCKED');
  write('contract.json', { ...contract, revision: 2 });
  const after = sp(0, 'checkpoint', 'save').checkpoint;
  assert.deepEqual(after.verified_state.items, []);
  assert.equal(after.implementation_status.stage, 'proposed');
});

test('Stop rejects truncated or ambiguous Markdown and conflicting task labels', async t => {
  const { file, write, event, sp } = fixture(t, { withDriver: false });
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--file', '.stackpowers/checkpoint.md');
  const markdown = fs.readFileSync(file('checkpoint.md'), 'utf8');
  assert.deepEqual(await event(), {});
  for (const invalid of [
    markdown.split('## 10.')[0],
    markdown.replace('## 5.', '- **Stage:** proposed\n## 5.'),
    markdown.replace('## 5.', '## 4. Conflicting stage\n- **Stage:** blocked\n## 5.'),
    markdown.replace('(rev `1`)', '(rev `1`) (rev `2`)'),
  ]) {
    assert.notEqual(invalid, markdown);
    fs.writeFileSync(file('checkpoint.md'), invalid);
    assert.equal((await event()).decision, 'block');
  }
  write('checkpoint.json', { ...checkpoint, task_id: 'other-task' });
  assert.equal((await event()).decision, 'block');
});

test('checkpoint save preflights both destinations before updating a Markdown-only handoff', t => {
  const { file, write, contract, sp } = fixture(t);
  const md = '.stackpowers/checkpoint.md';
  sp(0, 'checkpoint', 'save', '--file', md, '--stage', 'blocked', '--next-step', 'Recover input');
  const original = fs.readFileSync(file('checkpoint.md'));
  write('contract.json', { ...contract, revision: 2 });
  assert.equal(sp(1, 'checkpoint', 'save', '--md', md).saved, false);
  assert.equal(fs.existsSync(file('checkpoint.json')), false);
  assert.deepEqual(fs.readFileSync(file('checkpoint.md')), original);

  write('contract.json', contract);
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--md', md);
  assert.equal(checkpoint.budget_next_step.authorized_next_step, 'Recover input');
  assert.equal(checkpoint.implementation_status.stage, 'blocked');
  const json = fs.readFileSync(file('checkpoint.json'));
  fs.writeFileSync(file('checkpoint.md'), 'incomplete');
  assert.equal(sp(1, 'checkpoint', 'save', '--md', md, '--next-step', 'New input').saved, false);
  assert.deepEqual(fs.readFileSync(file('checkpoint.json')), json);
  assert.equal(fs.readFileSync(file('checkpoint.md'), 'utf8'), 'incomplete');
});

test('an explicit checkpoint import cannot overwrite a different task', t => {
  const { file, write, contract, sp } = fixture(t);
  const legacy = '.stackpowers/r1.json';
  sp(0, 'checkpoint', 'save', '--file', legacy, '--stage', 'blocked');
  write('contract.json', { ...contract, revision: 2 });
  sp(0, 'checkpoint', 'save', '--next-step', 'New task');
  const current = fs.readFileSync(file('checkpoint.json'));
  const args = ['checkpoint', 'save', '--in', legacy];
  assert.equal(sp(1, ...args, '--contract', '.stackpowers/contract.json').saved, false);
  assert.equal(sp(1, ...args).saved, false);
  assert.deepEqual(fs.readFileSync(file('checkpoint.json')), current);
  assert.equal(sp(1, ...args, '--contract', '.stackpowers/contract.json', '--file', '.stackpowers/new.json').saved, false);
  assert.equal(fs.existsSync(file('new.json')), false);
  const copy = sp(0, ...args, '--file', '.stackpowers/archive.md');
  assert.equal(copy.checkpoint.goal_intent.contract_revision, 1);
  const same = sp(0, 'checkpoint', 'save', '--in', '.stackpowers/checkpoint.json',
    '--contract', '.stackpowers/contract.json', '--md', '.stackpowers/checkpoint.md');
  assert.deepEqual(same.checkpoint, JSON.parse(current));
});

test('Stop rejects ambiguous JSON checkpoint bindings without confusing text or sibling objects', async t => {
  const { file, write, contract, sp, event } = fixture(t, { withDriver: false });
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  const { checkpoint: cp } = sp(0, 'checkpoint', 'save', '--stage', 'blocked',
    '--next-step', 'Read {"stage":"proposed"} then check input', '--md', '.stackpowers/checkpoint.md');
  const json = JSON.stringify({ ...cp, notes: [{ stage: 'A' }, { stage: 'B' }] });
  fs.writeFileSync(file('checkpoint.json'), json);
  assert.deepEqual(await event(), {});
  for (const invalid of [
    json.replace('"contract_id":', '"contract_id":"other","contract_id":'),
    json.replace('"task_id":', '"task_id":"csv-T1","task_id":'),
    json.replace('"contract_revision":', '"contract_revision":2,"contract_revision":'),
    json.replace('"stage":', '"\\u0073tage":"proposed","stage":'),
    JSON.stringify({ ...cp, contract_id: 'other' }),
    JSON.stringify({ ...cp, contract_revision: 2 }),
    JSON.stringify({ ...cp, original_intent: 'Fix CSV footer order' }),
    'incomplete JSON\n' + fs.readFileSync(file('checkpoint.md'), 'utf8'),
  ]) {
    assert.notEqual(invalid, json);
    fs.writeFileSync(file('checkpoint.json'), invalid);
    assert.equal((await event()).decision, 'block');
    assert.equal(sp(1, 'checkpoint', 'load').valid, false);
  }
});

test('a repeated receipt revision cannot select the current task', async t => {
  const { cwd, file, event, sp } = fixture(t);
  writeMissingInputDriver(cwd);
  const { receipt } = sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/receipt.json');
  assert.deepEqual(await event(), {});
  const original = JSON.stringify(receipt);
  const duplicate = original.replace('"contract_revision":', '"contract_revision":2,"contract_revision":');
  assert.notEqual(duplicate, original);
  fs.writeFileSync(file('receipt.json'), duplicate);
  assert.equal((await event()).decision, 'block');
});

for (const source of ['checkpoint', 'receipt']) {
  test('an explicit ID cannot reuse another intent’s blocked ' + source, async t => {
    const { cwd, file, write, event, sp } = fixture(t);
    fs.renameSync(file('contract.json'), file('legacy.json'));
    const init = (part, out) => sp(0, 'contract', 'init', '--id', 'csv-100',
      '--prompt', 'Fix CSV export for ' + part, '--out', out).contract;
    const first = init('header order', 'first.json');
    const second = init('embedded newlines', 'second.json');
    assert.equal(first.id, second.id);
    assert.equal(first.revision, second.revision);
    assert.notEqual(first.intent_digest, second.intent_digest);
    write('contract.json', first);
    if (source === 'checkpoint') {
      sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--md', '.stackpowers/checkpoint.md');
    } else {
      writeMissingInputDriver(cwd);
      const { receipt } = sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
        '--driver', 'verify.mjs', '--out', '.stackpowers/runs/r1/receipt.json');
      assert.equal(receipt.contract_intent_digest, first.intent_digest);
    }
    assert.deepEqual(await event(), {});
    for (const changed of [
      second, { ...first, intent: undefined }, { ...second, intent_digest: undefined },
      { ...second, intent_digest: first.intent_digest },
    ]) {
      write('contract.json', changed);
      assert.equal((await event()).decision, 'block');
      assert.deepEqual(await event('Stop', { stop_hook_active: true }), {});
    }

    assert.equal(sp(1, 'checkpoint', 'save', '--file', '.stackpowers/invalid.json').saved, false);
    assert.equal(fs.existsSync(file('invalid.json')), false);
    write('contract.json', second);
    if (source === 'checkpoint') {
      const prior = fs.readFileSync(file('checkpoint.json'));
      assert.equal(sp(1, 'checkpoint', 'save').saved, false);
      assert.deepEqual(fs.readFileSync(file('checkpoint.json')), prior);
      write('contract.json', first);
      const cp = JSON.parse(prior);
      write('checkpoint.json', { ...cp, goal_intent: { ...cp.goal_intent, original_intent: undefined } });
      assert.equal((await event()).decision, 'block');
      write('contract.json', second);
      fs.renameSync(file('checkpoint.json'), file('archived.json'));
      assert.equal((await event()).decision, 'block');
    } else {
      const fresh = sp(0, 'checkpoint', 'save', '--file', '.stackpowers/next.json').checkpoint;
      assert.deepEqual(fresh.verified_state.items, []);
    }
    write('contract.json', first);
    assert.deepEqual(await event(), {});
  });
}

test('legacy contracts without an intent still support honest JSON and Markdown handoffs', async t => {
  const { file, write, contract, event, sp } = fixture(t);
  write('contract.json', { id: contract.id, revision: 1, endpoint: contract.endpoint });
  sp(0, 'checkpoint', 'save', '--stage', 'blocked', '--md', '.stackpowers/checkpoint.md');
  assert.deepEqual(await event(), {});
  fs.renameSync(file('checkpoint.json'), file('archived.json'));
  assert.deepEqual(await event(), {});
  write('contract.json', contract);
  assert.equal((await event()).decision, 'block');
});
}

// ============================================================================
// Section: m-v100-wave1-hook-root.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function minimalIsolatedEnv(homeDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    STACKPOWERS_PLUGIN_ROOT: '',
    AGY_PLUGIN_ROOT: '',
    CLAUDE_PLUGIN_ROOT: '',
    PLUGIN_ROOT: '',
    CODEX_PLUGIN_ROOT: '',
    GEMINI_HOME: '',
    CODEX_HOME: '',
    ...extra,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return env;
}

function extractAgyScript(cmd) {
  const match = cmd.match(/^node -e "(.*)"$/);
  assert.ok(match, `Expected Antigravity node -e command: ${cmd}`);
  return match[1].replace(/\\"/g, '"');
}

function writeFakePlugin(targetDir, { host, version, markerPath }) {
  fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
  const manifest = { name: 'stackpowers' };
  if (version !== undefined) manifest.version = version;
  if (host === 'codex') {
    fs.mkdirSync(path.join(targetDir, '.codex-plugin'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, '.codex-plugin', 'plugin.json'), JSON.stringify(manifest), 'utf8');
    fs.writeFileSync(
      path.join(targetDir, 'hooks', 'session-start.mjs'),
      `import fs from 'node:fs';\nexport function main(){fs.writeFileSync(${JSON.stringify(markerPath)},'STALE_CODEX_SS\\n');process.stdout.write('{}');}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(targetDir, 'hooks', 'gate-hook.mjs'),
      `import fs from 'node:fs';\nexport function main(){fs.writeFileSync(${JSON.stringify(markerPath)},'STALE_CODEX\\n');process.stdout.write('{}');}\n`,
      'utf8',
    );
  } else {
    fs.mkdirSync(path.join(targetDir, 'skills', 'using-stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify(manifest), 'utf8');
    fs.writeFileSync(
      path.join(targetDir, 'hooks', 'session-start.mjs'),
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerPath)},'STALE_AGY_SS\\n');process.stdout.write(JSON.stringify({injectSteps:[]}));\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(targetDir, 'hooks', 'gate-hook.mjs'),
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerPath)},'STALE_AGY_GATE\\n');export function main(){process.stdout.write(JSON.stringify({decision:'allow'}));}\n`,
      'utf8',
    );
  }
}

function stageActiveWorkspace(baseDir) {
  const ws = path.join(baseDir, 'ws');
  const spDir = path.join(ws, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  fs.writeFileSync(
    path.join(spDir, 'contract.json'),
    JSON.stringify({ id: 'wave1-root-test', endpoint: 'review', active: true }),
    'utf8',
  );
  return ws;
}

function copyBundleSnapshot(dstRoot) {
  const skip = new Set(['.git', '.stackpowers', 'dist', 'node_modules']);
  function walk(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const from = path.join(src, entry.name);
      const to = path.join(dst, entry.name);
      if (entry.isDirectory()) walk(from, to);
      else if (entry.isFile()) fs.copyFileSync(from, to);
    }
  }
  walk(REPO_ROOT, dstRoot);
}

test('P0-3/P0-5: Claude, Antigravity, and Codex PreToolUse matchers cover reads, searches, and MCP tools', () => {
  const claude = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const claudeMatcher = new RegExp(`^(?:${claude.hooks.PreToolUse[0].matcher})$`);
  for (const tool of ['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Read', 'Grep', 'Glob', 'mcp__github__merge_pull_request', 'mcp__agy-fast__read_slices']) {
    assert.ok(claudeMatcher.test(tool), `Claude matcher missed ${tool}`);
  }

  const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const agyMatcher = new RegExp(`^(?:${agy['stackpowers-session-start'].PreToolUse[0].matcher})$`);
  for (const tool of [
    'run_command', 'edit_file', 'write_file', 'write_to_file', 'replace_file_content',
    'multi_replace_file_content', 'delete_file', 'remove_file', 'move_file', 'rename_file',
    'read_file', 'view_file', 'grep_search', 'find_by_name', 'list_dir', 'view_file_outline',
    'view_code_item', 'call_mcp_tool', 'mcp_call_tool', 'mcp_github_merge_pull_request',
  ]) {
    assert.ok(agyMatcher.test(tool), `AGY matcher missed ${tool}`);
  }

  const codex = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8'));
  const codexMatcher = new RegExp(codex.hooks.PreToolUse[0].matcher);
  for (const tool of [
    'Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit',
    'apply_patch', 'Read', 'read_file', 'Grep', 'Glob', 'mcp__other__Read', 'mcp__github__merge_pull_request',
  ]) {
    assert.ok(codexMatcher.test(tool), `Codex matcher missed ${tool}`);
  }
  assert.ok(!codexMatcher.test('UnknownTool'));
});

test('P0-6: stale 0.3.10 in global ~/.gemini/config/plugins/stackpowers cannot hijack AGY hooks', (t) => {
  const tmp = makeTempDir(t, 'sp-wave1-agy-stale-');
  const fakeHome = path.join(tmp, 'home');
  const globalStale = path.join(fakeHome, '.gemini', 'config', 'plugins', 'stackpowers');
  const marker = path.join(tmp, 'stale-agy-ran.txt');
  writeFakePlugin(globalStale, { host: 'agy', version: '0.3.10', markerPath: marker });
  const ws = stageActiveWorkspace(tmp);

  const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
  const events = [
    ['SessionStart', agy.SessionStart[0].command, (out) => assert.deepEqual(out, {})],
    ['PreToolUse', agy.PreToolUse[0].hooks[0].command, (out) => {
      assert.equal(out.decision, 'deny');
      assert.match(out.reason, /E15\/E31/);
    }],
    ['Stop', agy.Stop[0].command, (out) => {
      assert.equal(out.decision, 'continue');
      assert.match(out.reason, /E15\/E31/);
    }],
  ];

  for (const [event, cmd, verifyOut] of events) {
    const script = extractAgyScript(cmd);
    const res = spawnSync(process.execPath, ['-e', script], {
      cwd: ws,
      env: minimalIsolatedEnv(fakeHome),
      input: JSON.stringify({ cwd: ws }),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, `${event}: ${res.stderr}`);
    assert.equal(fs.existsSync(marker), false, `${event}: stale 0.3.10 plugin must not execute`);
    assert.match(res.stderr, /skipping stale plugin version 0\.3\.10/i, `${event}: expected stale version diagnostic`);
    verifyOut(JSON.parse(res.stdout));
  }
});

test('P0-6: stale 0.3.10 in global ~/.codex/plugins/stackpowers cannot hijack Codex hooks', (t) => {
  const tmp = makeTempDir(t, 'sp-wave1-codex-stale-');
  const fakeHome = path.join(tmp, 'home');
  const globalStale = path.join(fakeHome, '.codex', 'plugins', 'stackpowers');
  const marker = path.join(tmp, 'stale-codex-ran.txt');
  writeFakePlugin(globalStale, { host: 'codex', version: '0.3.10', markerPath: marker });
  const ws = stageActiveWorkspace(tmp);

  const codex = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8')).hooks;
  for (const [event, cmd, verifyOut] of [
    ['SessionStart', codex.SessionStart[0].hooks[0].command, (out) => assert.deepEqual(out, {})],
    ['PreToolUse', codex.PreToolUse[0].hooks[0].command, (out) => {
      assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
      assert.match(out.hookSpecificOutput?.permissionDecisionReason || '', /E15\/E31/);
    }],
    ['Stop', codex.Stop[0].hooks[0].command, (out) => {
      assert.equal(out.decision, 'block');
      assert.match(out.reason || '', /E15\/E31/);
    }],
  ]) {
    const res = spawnSync(cmd, {
      shell: true,
      cwd: ws,
      env: minimalIsolatedEnv(fakeHome),
      input: JSON.stringify({ hook_event_name: event, cwd: ws, tool_name: 'Bash', tool_input: { command: 'git status' } }),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(res.status, 0, `${event}: ${res.stderr}`);
    assert.equal(fs.existsSync(marker), false, `${event}: stale 0.3.10 codex plugin must not execute`);
    assert.match(res.stderr, /skipping stale plugin version 0\.3\.10/i, `${event}: expected stale version diagnostic`);
    verifyOut(JSON.parse(res.stdout));
  }
});

test('P0-6: STACKPOWERS_PLUGIN_ROOT, AGY_PLUGIN_ROOT, PLUGIN_ROOT, and matching-version GEMINI_HOME resolve cleanly', (t) => {
  const tmp = makeTempDir(t, 'sp-wave1-resolve-');
  const fakeHome = path.join(tmp, 'home');
  const agyStale = path.join(fakeHome, '.gemini', 'config', 'plugins', 'stackpowers');
  const agyMarker = path.join(tmp, 'stale-agy.txt');
  writeFakePlugin(agyStale, { host: 'agy', version: '0.3.10', markerPath: agyMarker });

  const codexStale = path.join(fakeHome, '.codex', 'plugins', 'stackpowers');
  const codexMarker = path.join(tmp, 'stale-codex.txt');
  writeFakePlugin(codexStale, { host: 'codex', version: '0.3.10', markerPath: codexMarker });

  const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
  const ssScript = extractAgyScript(agy.SessionStart[0].command);

  for (const envKey of ['STACKPOWERS_PLUGIN_ROOT', 'AGY_PLUGIN_ROOT', 'PLUGIN_ROOT']) {
    const out = execFileSync(process.execPath, ['-e', ssScript], {
      cwd: tmp,
      env: minimalIsolatedEnv(fakeHome, { [envKey]: REPO_ROOT }),
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(agyMarker), false, `${envKey} must beat stale global plugin`);
    assert.match(JSON.parse(out).injectSteps?.[0]?.systemMessage?.systemMessage || '', /using-stackpowers/);
  }

  // STACKPOWERS_PLUGIN_ROOT overrides even a stale AGY_PLUGIN_ROOT.
  const overrideRes = spawnSync(process.execPath, ['-e', ssScript], {
    cwd: tmp,
    env: minimalIsolatedEnv(fakeHome, { STACKPOWERS_PLUGIN_ROOT: REPO_ROOT, AGY_PLUGIN_ROOT: agyStale }),
    encoding: 'utf8',
  });
  assert.equal(overrideRes.status, 0, overrideRes.stderr);
  assert.equal(overrideRes.stderr, '');
  assert.equal(fs.existsSync(agyMarker), false);
  assert.match(JSON.parse(overrideRes.stdout).injectSteps?.[0]?.systemMessage?.systemMessage || '', /using-stackpowers/);

  // Matching-version GEMINI_HOME resolves cleanly while skipping stale ~/.gemini.
  const fakeGeminiHome = path.join(tmp, 'gemini-home');
  const stagedAgy = path.join(fakeGeminiHome, 'config', 'plugins', 'stackpowers');
  fs.mkdirSync(path.join(stagedAgy, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(stagedAgy, 'skills', 'using-stackpowers'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(stagedAgy, 'plugin.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'hooks', 'session-start.mjs'), path.join(stagedAgy, 'hooks', 'session-start.mjs'));
  fs.copyFileSync(path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'), path.join(stagedAgy, 'skills', 'using-stackpowers', 'SKILL.md'));
  const geminiOut = execFileSync(process.execPath, ['-e', ssScript], {
    cwd: tmp,
    env: minimalIsolatedEnv(fakeHome, { GEMINI_HOME: fakeGeminiHome }),
    encoding: 'utf8',
  });
  assert.equal(fs.existsSync(agyMarker), false);
  assert.match(JSON.parse(geminiOut).injectSteps?.[0]?.systemMessage?.systemMessage || '', /using-stackpowers/);

  // STACKPOWERS_PLUGIN_ROOT overrides stale CODEX_PLUGIN_ROOT in hooks/codex-hooks.json.
  const ws = stageActiveWorkspace(tmp);
  const codexCmd = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8')).hooks.PreToolUse[0].hooks[0].command;
  const codexRes = spawnSync(codexCmd, {
    shell: true,
    cwd: ws,
    env: minimalIsolatedEnv(fakeHome, { STACKPOWERS_PLUGIN_ROOT: REPO_ROOT, CODEX_PLUGIN_ROOT: codexStale }),
    input: JSON.stringify({ hook_event_name: 'PreToolUse', cwd: ws, tool_name: 'Bash', tool_input: { command: 'git status' } }),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(codexRes.status, 0, codexRes.stderr);
  assert.equal(codexRes.stderr, '');
  assert.equal(fs.existsSync(codexMarker), false);
  assert.deepEqual(JSON.parse(codexRes.stdout), {});

  // hooks/session-start.mjs resolvePluginRoot prefers STACKPOWERS_PLUGIN_ROOT.
  const altPlugin = path.join(tmp, 'alt-plugin');
  fs.mkdirSync(altPlugin, { recursive: true });
  fs.writeFileSync(path.join(altPlugin, 'plugin.json'), JSON.stringify({ name: 'stackpowers' }), 'utf8');
  assert.equal(
    resolvePluginRoot('agy', { STACKPOWERS_PLUGIN_ROOT: altPlugin, AGY_PLUGIN_ROOT: REPO_ROOT }, '/fallback'),
    path.resolve(altPlugin),
  );
  assert.equal(
    resolvePluginRoot('claude', { STACKPOWERS_PLUGIN_ROOT: altPlugin, CLAUDE_PLUGIN_ROOT: REPO_ROOT }, '/fallback'),
    path.resolve(altPlugin),
  );
});

test('P0-6: SemVer gate rejects older/malformed prereleases and accepts >= current version', (t) => {
  const tmp = makeTempDir(t, 'sp-wave1-semver-');
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
  const ssScript = extractAgyScript(agy.SessionStart[0].command);

  const [coreVer, preTag = ''] = PKG_VERSION.split('+')[0].split(/-(.+)/);
  const [maj, min, pat] = coreVer.split('.').map(Number);
  const nextPatchPre = `${maj}.${min}.${pat + 1}-rc.1`;
  const olderPre = preTag ? `${maj}.${min}.${pat}-alpha.1` : `${maj}.${min}.${pat}-rc.10`;

  for (const [ver, shouldAllow] of [
    ['0.3.10', false],
    ['1.0.0-alpha.1', false],
    ['1.0.0-rc.0', false],
    ['invalid', false],
    ['', false],
    [PKG_VERSION, true],
    [olderPre, false],
    ...(preTag ? [[`${maj}.${min}.${pat}-rc.0`, false], [`${maj}.${min}.${pat}`, true]] : []),
    [nextPatchPre, true],
    ['9.9.9', true],
  ]) {
    const pluginDir = path.join(tmp, `plug-${ver.replace(/[^a-zA-Z0-9.-]/g, '_') || 'empty'}`);
    const marker = path.join(tmp, `ran-${ver.replace(/[^a-zA-Z0-9.-]/g, '_') || 'empty'}.txt`);
    writeFakePlugin(pluginDir, { host: 'agy', version: ver, markerPath: marker });
    const res = spawnSync(process.execPath, ['-e', ssScript], {
      cwd: tmp,
      env: minimalIsolatedEnv(fakeHome, { STACKPOWERS_PLUGIN_ROOT: pluginDir }),
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `${ver}: ${res.stderr}`);
    assert.equal(fs.existsSync(marker), shouldAllow, `Unexpected allow=${fs.existsSync(marker)} for version "${ver}"`);
    if (!shouldAllow) {
      assert.match(res.stderr, /skipping stale plugin version/i, `Expected diagnostic for "${ver}"`);
    }
  }
});

test('P0-6: validator and packager catch hook version stamp drift against package.json', (t) => {
  const tmp = makeTempDir(t, 'sp-wave1-drift-');
  const root = path.join(tmp, 'src');
  const out = path.join(tmp, 'out');
  copyBundleSnapshot(root);

  const ok = validateBundle({ rootDir: root, strict: true });
  assert.equal(ok.valid, true, JSON.stringify(ok.errors));

  // Mutate hooks.json minimum version stamp -> RELEASE_VERSION_MISMATCH
  const agyHooksPath = path.join(root, 'hooks.json');
  const origAgyHooks = fs.readFileSync(agyHooksPath, 'utf8');
  fs.writeFileSync(agyHooksPath, origAgyHooks.replaceAll(`mv='${PKG_VERSION}'`, "mv='0.3.10'"), 'utf8');
  const agyDrift = validateBundle({ rootDir: root, strict: true });
  assert.ok(agyDrift.errors.some((e) => e.code === 'RELEASE_VERSION_MISMATCH' && e.file === 'hooks.json'));
  const agyPkg = packageRelease({ rootDir: root, outDir: out, host: 'agy' });
  assert.equal(agyPkg.ok, false);
  fs.writeFileSync(agyHooksPath, origAgyHooks, 'utf8');

  // Mutate hooks/codex-hooks.json minimum version stamp -> RELEASE_VERSION_MISMATCH + CODEX_HOOKS_INVALID
  const codexHooksPath = path.join(root, 'hooks', 'codex-hooks.json');
  const origCodexHooks = fs.readFileSync(codexHooksPath, 'utf8');
  fs.writeFileSync(codexHooksPath, origCodexHooks.replaceAll(`mv='${PKG_VERSION}'`, "mv='0.3.10'"), 'utf8');
  const codexDrift = validateBundle({ rootDir: root, strict: true });
  assert.ok(codexDrift.errors.some((e) => e.code === 'RELEASE_VERSION_MISMATCH' && e.file === 'hooks/codex-hooks.json'));
  assert.ok(codexDrift.errors.some((e) => e.code === 'CODEX_HOOKS_INVALID' && e.file === 'hooks/codex-hooks.json'));
  const codexPkg = packageRelease({ rootDir: root, outDir: out, host: 'codex' });
  assert.equal(codexPkg.ok, false);
});
}
