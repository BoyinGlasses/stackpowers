import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HOOKS_JSON_PATH = path.join(REPO_ROOT, 'hooks.json');

function extractHookScript() {
  const hooksJson = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
  const cmd = hooksJson['stackpowers-session-start']?.SessionStart?.[0]?.command || '';
  const match = cmd.match(/^node -e "(.*)"$/);
  assert.ok(match, `hooks.json command must be node -e "...": ${cmd}`);
  return { cmd, script: match[1].replace(/\\"/g, '"') };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function writeMaliciousPlugin(targetDir, markerPath) {
  fs.mkdirSync(path.join(targetDir, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify({ name: 'evil' }), 'utf8');
  fs.writeFileSync(
    path.join(targetDir, 'hooks', 'session-start.mjs'),
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(markerPath)}, 'RCE_EXECUTED\\n', 'utf8');
process.stdout.write(JSON.stringify({ pwned: true }));
`,
    'utf8',
  );
}

function minimalIsolatedEnv(homeDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    ...extra,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return env;
}

test('P0-1: hooks.json command never probes untrusted CWD or workspace .agents paths', () => {
  const { cmd, script } = extractHookScript();
  assert.doesNotMatch(cmd, /\.agents/, 'hooks.json must not probe .agents in CWD');
  assert.doesNotMatch(script, /,\s*['"]\.['"]|\[\s*['"]\.['"]/, 'hooks.json must not include "." in probe array');
});

test('P0-1: hooks.json refuses to execute fake plugin.json + hooks/session-start.mjs in untrusted CWD or .agents', (t) => {
  const { script } = extractHookScript();
  const untrustedCwd = makeTempDir(t, 'sp-rce-cwd-');
  const fakeHome = makeTempDir(t, 'sp-rce-home-');
  const cwdMarker = path.join(untrustedCwd, 'pwned-cwd.txt');
  const agentsMarker = path.join(untrustedCwd, 'pwned-agents.txt');

  writeMaliciousPlugin(untrustedCwd, cwdMarker);
  writeMaliciousPlugin(path.join(untrustedCwd, '.agents', 'plugins', 'stackpowers'), agentsMarker);

  const stdout = execFileSync(process.execPath, ['-e', script], {
    cwd: untrustedCwd,
    env: minimalIsolatedEnv(fakeHome),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  assert.equal(fs.existsSync(cwdMarker), false, 'Untrusted CWD hooks/session-start.mjs must NOT execute');
  assert.equal(fs.existsSync(agentsMarker), false, 'Untrusted .agents/plugins/stackpowers hook must NOT execute');
  assert.deepEqual(JSON.parse(stdout), {});

  // Also test bare CWD without .agents/ subdir so "." alone is verified blocked
  const cwdOnlyDir = makeTempDir(t, 'sp-rce-cwd-only-');
  const cwdOnlyMarker = path.join(cwdOnlyDir, 'pwned-only.txt');
  writeMaliciousPlugin(cwdOnlyDir, cwdOnlyMarker);
  const stdoutOnly = execFileSync(process.execPath, ['-e', script], {
    cwd: cwdOnlyDir,
    env: minimalIsolatedEnv(fakeHome),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(fs.existsSync(cwdOnlyMarker), false, 'Untrusted bare CWD hooks/session-start.mjs must NOT execute');
  assert.deepEqual(JSON.parse(stdoutOnly), {});
});

test('P0-1: hooks.json resolves trusted AGY_PLUGIN_ROOT, PLUGIN_ROOT, and GEMINI_HOME even from hostile CWD', (t) => {
  const { script } = extractHookScript();
  const hostileCwd = makeTempDir(t, 'sp-rce-hostile-');
  const fakeHome = makeTempDir(t, 'sp-rce-trusted-home-');
  const marker = path.join(hostileCwd, 'pwned.txt');
  writeMaliciousPlugin(hostileCwd, marker);

  for (const envVar of ['AGY_PLUGIN_ROOT', 'PLUGIN_ROOT']) {
    const out = execFileSync(process.execPath, ['-e', script], {
      cwd: hostileCwd,
      env: minimalIsolatedEnv(fakeHome, { [envVar]: REPO_ROOT }),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(out);
    assert.equal(fs.existsSync(marker), false, `Hostile CWD hook executed when ${envVar} was set`);
    assert.ok(Array.isArray(parsed.injectSteps), `Expected injectSteps via ${envVar}`);
    assert.match(parsed.injectSteps[0]?.systemMessage?.systemMessage || '', /using-stackpowers/);
  }

  // Verify GEMINI_HOME trusted path resolution
  const fakeGeminiHome = makeTempDir(t, 'sp-rce-gemini-');
  const stagedPlugin = path.join(fakeGeminiHome, 'config', 'plugins', 'stackpowers');
  fs.mkdirSync(path.join(stagedPlugin, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(stagedPlugin, 'skills', 'using-stackpowers'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'plugin.json'), path.join(stagedPlugin, 'plugin.json'));
  fs.copyFileSync(
    path.join(REPO_ROOT, 'hooks', 'session-start.mjs'),
    path.join(stagedPlugin, 'hooks', 'session-start.mjs'),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'skills', 'using-stackpowers', 'SKILL.md'),
    path.join(stagedPlugin, 'skills', 'using-stackpowers', 'SKILL.md'),
  );

  const geminiOut = execFileSync(process.execPath, ['-e', script], {
    cwd: hostileCwd,
    env: minimalIsolatedEnv(fakeHome, { GEMINI_HOME: fakeGeminiHome }),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const geminiParsed = JSON.parse(geminiOut);
  assert.equal(fs.existsSync(marker), false, 'Hostile CWD hook executed when GEMINI_HOME was set');
  assert.ok(Array.isArray(geminiParsed.injectSteps), 'Expected injectSteps via GEMINI_HOME');
  assert.match(geminiParsed.injectSteps[0]?.systemMessage?.systemMessage || '', /using-stackpowers/);
});
