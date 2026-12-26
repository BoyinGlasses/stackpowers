import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePluginRoot } from '../hooks/session-start.mjs';
import { validateBundle } from '../tools/lib/manifest-validator.mjs';
import { packageRelease } from '../tools/package-release.mjs';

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

  const [maj, min, pat] = PKG_VERSION.split('+')[0].split('-')[0].split('.').map(Number);
  const nextPatchPre = `${maj}.${min}.${pat + 1}-rc.1`;
  const curPre = `${maj}.${min}.${pat}-rc.10`;

  for (const [ver, shouldAllow] of [
    ['0.3.10', false],
    ['1.0.0-alpha.1', false],
    ['1.0.0-rc.0', false],
    ['invalid', false],
    ['', false],
    [PKG_VERSION, true],
    [curPre, false],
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
