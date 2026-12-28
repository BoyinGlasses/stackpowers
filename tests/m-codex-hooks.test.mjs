import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateBundle } from '../tools/lib/manifest-validator.mjs';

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
  await t.test('patch text is not a shell; active worker boundaries apply', () => {
    contract('implement-and-verify');
    const body = '*** Add File: docs/example.md\n+example; git push origin main';
    assert.deepEqual(patch(body), {});
    write('task-graph.json', { nodes: [{ state: 'RUNNING', worktree: 'worker' }] });
    denied(patch(body), /E09/);
    const workerPatch = '*** Add File: worker/file\n+ok';
    assert.deepEqual(patch(workerPatch), {});
    denied(patch(workerPatch + '\n*** Delete File: src/a.js'), /E09/);
    denied(patch('*** Update File: worker/file\n*** Move to: src/a.js\n@@\n-a\n+b'), /E09/);
    write('task-graph.json', { nodes: [] });
  });
  await t.test('Stop continues once; honest BLOCKED or continuation stops cleanly', () => {
    contract('implement-and-verify');
    const verdict = run('Stop', { stop_hook_active: false });
    assert.equal(verdict.decision, 'block');
    assert.match(verdict.reason, /no evidence receipt/i);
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
