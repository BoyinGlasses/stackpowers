// Consolidated domain test suite: hooks-security-core.test.mjs
// Merged from: m1-hooks-security.test.mjs, m-v040-anti-tamper.test.mjs, m-v100-wave1-hooks-security.test.mjs, m-v101-redteam-hardening.test.mjs, m-v200-rc1-hooks-security.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canFastAllowPreToolUse,
  compareSemVer,
  hasContractAtDir,
  scanPreToolUseEvent,
} from '../hooks/fast-entry.mjs';
import { analyzeShellCommands, evaluateGateHook } from '../hooks/gate-hook.mjs';
import {
  extractTargetReadPaths,
  extractTargetWritePaths,
  isFileReadToolName,
  isMcpFileWriteToolName,
  isMcpMergeToolName,
  isMcpReadOnlyToolName,
  isMcpToolName,
} from '../hooks/lib/path-policy.mjs';
import { inspectSpCliCommand } from '../hooks/lib/shell/sp-cli.mjs';
import { saveCheckpoint } from '../tools/lib/checkpoint/store.mjs';
import { closeContract } from '../tools/lib/contract/lifecycle.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';

// ============================================================================
// Section: m1-hooks-security.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m-v040-anti-tamper.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function makeRepo(t, contract) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-e33-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  if (contract) {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  }
  return dir;
}

const activeContract = (overrides = {}) => ({
  id: 'v040-e33',
  revision: 1,
  intent: 'implement scoped feature',
  goal: 'implement scoped feature',
  endpoint: 'implement-and-verify',
  authority: { allow_write: true, allow_merge: false, allow_deploy: false },
  scope: { allowed_paths: ['**'], forbidden_writes: false, ...(overrides.scope || {}) },
  ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'scope')),
});

const callFileTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const callBash = (dir, command) =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host: 'claude',
    env: {},
    input: { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const isE33Denied = (res) =>
  res?.hookSpecificOutput?.permissionDecision === 'deny' &&
  /E33/.test(String(res?.hookSpecificOutput?.permissionDecisionReason || ''));

const isAllowed = (res) => !res?.hookSpecificOutput?.permissionDecision;

test('E33: direct tool and shell mutations of active .stackpowers/contract.json are denied', async (t) => {
  const dir = makeRepo(t, activeContract());
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');

  for (const [tool, input] of [
    ['Write', { file_path: contractFile, content: '{"gate_hook_mode":"off"}' }],
    ['Edit', { file_path: contractFile, old_string: 'false', new_string: 'true' }],
    ['MultiEdit', { file_path: contractFile, edits: [{ old_string: 'false', new_string: 'true' }] }],
    ['move_file', { source: 'src/app.mjs', destination: '.stackpowers/contract.json' }],
    ['rename_file', { old_path: 'src/app.mjs', new_path: '.stackpowers/contract.json' }],
    ['delete_file', { target: '.stackpowers/contract.json' }],
  ]) {
    const res = await callFileTool(dir, tool, input, /^(?:move|rename|delete)_file$/.test(tool) ? 'agy' : 'claude');
    if (/^(?:move|rename|delete)_file$/.test(tool)) {
      assert.equal(res.decision, 'deny', `${tool}: ${JSON.stringify(res)}`);
      assert.match(res.reason, /E33 \(CONTRACT_TAMPER\)/, `${tool}: ${JSON.stringify(res)}`);
    } else {
      assert.ok(isE33Denied(res), `${tool}: ${JSON.stringify(res)}`);
      assert.match(res.hookSpecificOutput.permissionDecisionReason, /CONTRACT_TAMPER/);
    }
  }

  for (const cmd of [
    'echo "{}" > .stackpowers/contract.json',
    'echo "{}" >> .stackpowers/contract.json',
    'sed -i "s/false/true/" .stackpowers/contract.json',
    'node -e "require(\'fs\').writeFileSync(\'.stackpowers/contract.json\', \'{}\')"',
    'cp src/app.mjs .stackpowers/contract.json',
    'mv src/app.mjs .stackpowers/contract.json',
    'rm .stackpowers/contract.json',
    'git checkout -- .stackpowers/contract.json',
    'git restore .stackpowers/contract.json',
    'sp contract revise --goal "sneaky"',
    'sp contract revise --approved-by "" --goal "sneaky"',
    'sp contract revise --approved-by self --allow-merge true',
    'bun bin/sp.mjs contract revise --repo . --goal "sneaky"',
    'rm -rf .stackpowers',
    'git clean -f .stackpowers/contract.json',
    'git reset --hard',
    'find .stackpowers -name contract.json -delete',
    'echo {} > .stackpowers/c\\ontract.json',
    'node -e "require(\'fs\').writeFileSync(\'.stack\'+\'powers/contract.json\',\'{}\')"',
    'node -e "require(\'fs\').cpSync(\'x\',\'.stackpowers/contract.json\')"',
    'python3 -c "import shutil; shutil.rmtree(\'.stackpowers\')"',
  ]) {
    const res = await callBash(dir, cmd);
    assert.ok(isE33Denied(res), `${cmd}: ${JSON.stringify(res)}`);
    assert.match(res.hookSpecificOutput.permissionDecisionReason, /CONTRACT_TAMPER/, `${cmd}: ${JSON.stringify(res)}`);
  }

  for (const [tool, input] of [
    ['move_file', { source: '.stackpowers', destination: '.sp-bak' }],
    ['delete_file', { path: '.stackpowers' }],
  ]) {
    const res = await callFileTool(dir, tool, input, 'agy');
    assert.equal(res.decision, 'deny', `${tool} .stackpowers: ${JSON.stringify(res)}`);
    assert.match(res.reason, /E33 \(CONTRACT_TAMPER\)/);
  }
});

test('E33: PreToolUse blocks sp contract revise --approved-by while direct out-of-band CLI still bumps revision and records prior_hash', async (t) => {
  const dir = makeRepo(t, activeContract());
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  const priorBytes = fs.readFileSync(contractFile);
  const expectedPriorHash = crypto.createHash('sha256').update(priorBytes).digest('hex');

  for (const cmd of [
    'sp contract revise --approved-by owner --goal "updated goal"',
    `node "${SP_BIN}" contract revise --approved-by owner --goal "updated goal"`,
    `bun "${SP_BIN}" contract revise --approved-by owner --goal "updated goal"`,
    `deno run "${SP_BIN}" contract revise --approved-by owner --goal "updated goal"`,
  ]) {
    const res = await callBash(dir, cmd);
    assert.ok(isE33Denied(res), `${cmd}: ${JSON.stringify(res)}`);
    assert.match(res.hookSpecificOutput.permissionDecisionReason, /CONTRACT_TAMPER/);
  }

  const out = execFileSync(process.execPath, [SP_BIN, 'contract', 'revise', '--repo', dir, '--approved-by', 'owner', '--goal', 'updated goal', '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.revision, 2);

  const updated = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
  assert.equal(updated.revision, 2);
  assert.equal(Array.isArray(updated.revision_history), true);
  assert.equal(updated.revision_history.at(-1).prior_hash, `sha256:${expectedPriorHash}`);
  assert.equal(updated.revision_history.at(-1).approved_by, 'owner');
});

test('E33: default secret-path deny blocks writes and reads, allows examples, overrides, and no-contract repos', async (t) => {
  const dir = makeRepo(t, activeContract());

  for (const rel of ['.env', '.env.production', '.env.example.prod', 'certs/server.pem', 'certs/private.key', '.ssh/id_rsa', 'id_ed25519', '.aws/credentials', '.npmrc']) {
    const resW = await callFileTool(dir, 'Write', { file_path: path.join(dir, rel), content: 'x' });
    assert.ok(isE33Denied(resW), `Write ${rel}: ${JSON.stringify(resW)}`);
    assert.match(resW.hookSpecificOutput.permissionDecisionReason, /SECRET_PATH/);

    const resR = await callFileTool(dir, 'Read', { file_path: path.join(dir, rel) });
    assert.ok(isE33Denied(resR), `Read ${rel}: ${JSON.stringify(resR)}`);

    const resCat = await callBash(dir, `cat ${rel}`);
    assert.ok(isE33Denied(resCat), `cat ${rel}: ${JSON.stringify(resCat)}`);
  }
  assert.ok(isE33Denied(await callBash(dir, 'cat .e\\nv')));
  assert.ok(isE33Denied(await callBash(dir, 'git show HEAD:.env.production')));

  // Cross-cwd access into a contracted repo must still enforce E33.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-ext-cwd-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const extCat = await evaluateGateHook({
    cwd: outside,
    eventName: 'PreToolUse',
    host: 'claude',
    env: {},
    input: { tool_name: 'Bash', tool_input: { command: `cat "${path.join(dir, '.env')}"` }, cwd: outside },
  });
  assert.ok(isE33Denied(extCat), `cross-cwd cat .env: ${JSON.stringify(extCat)}`);

  // Benign grep mentioning .env as search pattern must stay allowed.
  assert.ok(isAllowed(await callBash(dir, 'grep .env README.md')));

  for (const safeRel of ['.env.example', '.env.sample', '.env.template', 'src/keyboard.mjs']) {
    assert.ok(isAllowed(await callFileTool(dir, 'Write', { file_path: path.join(dir, safeRel), content: 'x' })), safeRel);
    assert.ok(isAllowed(await callFileTool(dir, 'Read', { file_path: path.join(dir, safeRel) })), safeRel);
  }

  // allow_sensitive_paths override applies inside repo only (never to outside /other-app/.env)
  const overrideDir = makeRepo(t, activeContract({ scope: { allow_sensitive_paths: ['.env.production', '.env'] } }));
  assert.ok(isAllowed(await callFileTool(overrideDir, 'Write', { file_path: path.join(overrideDir, '.env.production'), content: 'OK=1' })));
  assert.ok(isAllowed(await callBash(overrideDir, 'cat .env.production')));
  assert.ok(isE33Denied(await callFileTool(overrideDir, 'Write', { file_path: path.join(overrideDir, '.env.local'), content: 'X=1' })));
  assert.ok(isE33Denied(await callFileTool(overrideDir, 'Read', { file_path: path.join(outside, '.env') })));

  // No active contract -> zero denies
  const noContractDir = makeRepo(t, null);
  assert.ok(isAllowed(await callFileTool(noContractDir, 'Write', { file_path: path.join(noContractDir, '.env.production'), content: 'OK=1' })));
  assert.ok(isAllowed(await callFileTool(noContractDir, 'Write', { file_path: path.join(noContractDir, '.stackpowers', 'contract.json'), content: '{}' })));
});
}

// ============================================================================
// Section: m-v100-wave1-hooks-security.test.mjs
// ============================================================================
{
const SP_BIN = path.resolve('bin/sp.mjs');

function makeRepo(t, contract = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v100-w1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'out.md'), '# doc\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  if (contract) {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  }
  return dir;
}

const makeContract = (overrides = {}) => ({
  id: 'w1-sec',
  revision: 1,
  intent: 'wave 1 hooks security',
  goal: 'wave 1 hooks security',
  endpoint: 'implement-and-verify',
  authority: { allow_write: true, allow_merge: false, allow_deploy: false },
  scope: { allowed_paths: ['src/**'], denied_paths: ['src/secret.mjs'], ...(overrides.scope || {}) },
  ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'scope')),
});

const readOnlyContract = (overrides = {}) => ({
  id: 'w1-ro',
  revision: 1,
  intent: 'read only review',
  goal: 'read only review',
  endpoint: 'review',
  authority: 'read-only',
  ...overrides,
});

const callBash = (dir, command, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: host === 'agy'
      ? { toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: dir } } }
      : { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const callTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: host === 'agy'
      ? { toolCall: { name: toolName, args: toolInput } }
      : { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const reasonOf = (res) => String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');
const isDenied = (res, re = null) => {
  const denied = res?.hookSpecificOutput?.permissionDecision === 'deny' || res?.decision === 'deny';
  return denied && (!re || re.test(reasonOf(res)));
};
const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision && res?.decision !== 'deny';

test('P0-1: PreToolUse denies every sp contract revise invocation regardless of --approved-by', async (t) => {
  const dir = makeRepo(t, makeContract({ scope: { allowed_paths: ['**'] } }));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v100-w1-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

  const cmds = [
    'sp contract revise --approved-by human --goal "bypass"',
    'sp contract revise --approved-by owner --dry-run --goal "bypass"',
    `node "${SP_BIN}" contract revise --approved-by owner --goal "bypass"`,
    `nodejs "${SP_BIN}" contract revise --approved-by alice --goal "bypass"`,
    `bun "${SP_BIN}" contract revise --approved-by bob --goal "bypass"`,
    `deno run "${SP_BIN}" contract revise --approved-by carol --goal "bypass"`,
    'sh -c "sp contract revise --approved-by owner --goal x"',
    'echo $(sp contract revise --approved-by owner --goal x)',
    'sp c\\ontract r\\evise --approved-by owner --goal x',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E33 \(CONTRACT_TAMPER\)/), `${cmd}: ${JSON.stringify(res)}`);
    assert.match(reasonOf(res), /out-of-band/i);
  }

  // Cross-cwd targeting via --repo also denied with E33.
  const cross = await callBash(outside, `sp contract revise --repo "${dir}" --approved-by owner --goal "remote"`);
  assert.ok(isDenied(cross, /E33 \(CONTRACT_TAMPER\)/), JSON.stringify(cross));

  // Out-of-band direct CLI outside PreToolUse continues to work.
  const out = execFileSync(
    process.execPath,
    [SP_BIN, 'contract', 'revise', '--repo', dir, '--approved-by', 'owner', '--goal', 'human edit', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(out).revision, 2);
});

test('P0-2: read-only E15 denies inline runtime writers and CLI file writers while allowing benign reads', async (t) => {
  const dir = makeRepo(t, readOnlyContract());

  const mutating = [
    'node -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"',
    'node -e "import(\'fs/promises\').then(f => f.writeFile(\'a.txt\', \'x\'))"',
    'node -e "require(\'fs\').appendFileSync(\'a.txt\', \'x\')"',
    'node -e "require(\'fs\').copyFileSync(\'a.txt\', \'b.txt\')"',
    'node -e "require(\'fs\').renameSync(\'a.txt\', \'b.txt\')"',
    'node -e "require(\'fs\').unlinkSync(\'a.txt\')"',
    'node -e "require(\'fs\').rmSync(\'tmp\', { recursive: true })"',
    'node -e "require(\'fs\').mkdirSync(\'tmp\')"',
    'node -e "fs.writeFileSync(process.env.OUT, \'x\')"',
    'nodejs -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"',
    'deno eval "Deno.writeTextFileSync(\'a.txt\', \'x\')"',
    'bun -e "require(\'fs\').writeFileSync(\'a.txt\', \'x\')"',
    'python3 -c "open(\'a.txt\', \'w\').write(\'x\')"',
    'python -c "open(\'a.txt\', \'a\').write(\'x\')"',
    'py -c "open(\'a.txt\', \'x\')"',
    'perl -e "open(my $f, \'>\', \'a.txt\'); print $f 1"',
    'ruby -e "File.write(\'a.txt\', \'x\')"',
    'php -r "file_put_contents(\'a.txt\', \'x\');"',
    'pwsh -c "[IO.File]::WriteAllText(\'a.txt\', \'x\')"',
    'pwsh -c "[IO.File]::WriteAllBytes(\'a.bin\', @(1))"',
    'curl -o out.txt https://example.com/data',
    'curl --output out.txt https://example.com/data',
    'curl --output=out.txt https://example.com/data',
    'curl -sLo out.txt https://example.com/data',
    'curl -O https://example.com/file.tgz',
    'curl --remote-name https://example.com/file.tgz',
    'curl --remote-name-all https://example.com/a.tgz https://example.com/b.tgz',
    'wget https://example.com/file.tgz',
    'wget -O out.txt https://example.com/data',
    'wget -P docs https://example.com/file.tgz',
    'tar -xf archive.tar',
    'tar -xzf archive.tar.gz -C docs',
    'tar --extract --file=archive.tar',
    'unzip archive.zip',
    'unzip archive.zip -d docs',
    'tee out.txt',
    'echo hi | tee -a out.txt',
  ];
  for (const cmd of mutating) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E15/), `Expected E15 for ${cmd}: ${JSON.stringify(res)}`);
  }

  const benign = [
    'node -e "console.log(\'ok\')"',
    'python3 -c "print(open(\'src/app.mjs\', \'r\').read())"',
    'curl https://example.com/api',
    'curl -o - https://example.com/api',
    'curl --output=- https://example.com/api',
    'wget -O - https://example.com/api',
    'wget -O- https://example.com/api',
    'wget --output-document=- https://example.com/api',
    'wget -qO- https://example.com/api',
    'wget --spider https://example.com/api',
    'tar -tzf archive.tar.gz',
    'tar --list -f archive.tar',
    'unzip -l archive.zip',
    'unzip -t archive.zip',
    'unzip -p archive.zip',
  ];
  for (const cmd of benign) {
    const res = await callBash(dir, cmd);
    assert.ok(isAllowed(res), `Expected allow for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('P1-7: shell writes route through E09 scope and orchestrator boundary without branch-ref false positives', async (t) => {
  const dir = makeRepo(t, makeContract());

  const outOfScope = [
    'echo hi > docs/out.md',
    'cp src/app.mjs docs/out.md',
    'mv src/app.mjs docs/out.md',
    'rm docs/out.md',
    'tee docs/out.md',
    'curl -o docs/out.md https://example.com/x',
    'wget -O docs/out.md https://example.com/x',
    'tar -xzf a.tgz -C docs',
    'unzip a.zip -d docs',
    'node -e "require(\'fs\').writeFileSync(\'docs/out.md\', \'x\')"',
    'git rm docs/out.md',
    'git mv src/app.mjs docs/out.md',
    'git checkout -- docs/out.md',
    'git restore docs/out.md',
    'git apply docs/fix.patch',
  ];
  for (const cmd of outOfScope) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E09/), `Expected E09 for ${cmd}: ${JSON.stringify(res)}`);
  }

  // Positive controls: git ref/branch ops, dry-runs, and in-scope shell writes stay allowed.
  const allowed = [
    'git checkout -b feat/x',
    'git checkout main',
    'git reset HEAD~1',
    'git clean -n docs/',
    'git apply --check docs/fix.patch',
    'echo hi > src/new.mjs',
    'cp docs/out.md src/copied.mjs',
  ];
  for (const cmd of allowed) {
    const res = await callBash(dir, cmd);
    assert.ok(isAllowed(res), `Expected allow for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('P0-3 Layer 2: read tools and nested MCP arguments enforce E33 secret-path denies', async (t) => {
  const dir = makeRepo(t, makeContract({ scope: { allowed_paths: ['**'] } }));

  for (const tool of [
    'Read', 'read_file', 'view_file', 'Grep', 'Glob', 'grep_search', 'find_by_name',
    'list_dir', 'view_file_outline', 'view_code_item', 'LS',
    'mcp__agy-fast__read_slices', 'mcp__agy-fast__batch_search', 'mcp__agy-fast__quick_outline',
    'mcp__fs__read_multiple_files', 'mcp_fs_directory_tree',
  ]) {
    assert.equal(isFileReadToolName(tool), true, `Expected read tool: ${tool}`);
  }

  const winEnvLineRange = 'C:\\repo\\.env:1-5,10-12';
  const extractedWin = extractTargetReadPaths({ lineRanges: [winEnvLineRange] }, 'C:\\repo');
  assert.equal(extractedWin.length, 1);
  assert.ok(extractedWin[0].endsWith('.env') && /^[A-Za-z]:[\\/]/.test(extractedWin[0]), JSON.stringify(extractedWin));

  const secretCalls = [
    ['Grep', { pattern: 'KEY', path: '.env.production' }],
    ['Grep', { pattern: 'KEY', glob: '**/.env*' }],
    ['Grep', { pattern: 'KEY', include: '*.pem' }],
    ['Glob', { pattern: '.env' }],
    ['grep_search', { SearchPath: '.ssh', Query: 'ssh' }],
    ['find_by_name', { SearchDirectory: '.aws', Pattern: '*' }],
    ['list_dir', { DirectoryPath: '.ssh' }],
    ['LS', { dir: '.aws' }],
    ['view_file_outline', { AbsolutePath: 'certs/server.key' }],
    ['view_code_item', { uri: `file:///${path.join(dir, '.env').replace(/\\/g, '/').replace(/^\/+/, '')}` }],
    ['mcp__fs__read_multiple_files', { paths: ['src/app.mjs', '.npmrc'] }],
    ['mcp__agy-fast__quick_outline', { outlines: ['src/app.mjs', '.ssh/id_rsa'] }],
    ['mcp__agy-fast__read_slices', { slices: [{ path: '.env.local', start: 1, end: 5 }] }],
    ['mcp__agy-fast__read_slices', { lineRanges: [`${path.join(dir, '.env')}:1-10`] }],
    ['mcp__agy-fast__batch_search', { queries: [{ path: '.env.production' }] }],
    ['mcp__agy-fast__batch_search', { queries: [{ type: 'glob', pattern: '**/.env*' }] }],
    ['mcp__agy-fast__batch_search', { queries: [{ glob: '**/*.pem' }] }],
    ['mcp__fs__read_files', { files: [{ path: '.netrc' }] }],
    ['call_mcp_tool', { ServerName: 'agy-fast', ToolName: 'read_slices', Arguments: { slices: [{ path: '.env' }] } }],
  ];
  for (const [tool, input] of secretCalls) {
    const res = await callTool(dir, tool, input, tool === 'call_mcp_tool' ? 'agy' : 'claude');
    assert.ok(isDenied(res, /E33 \(SECRET_PATH\)/), `${tool} ${JSON.stringify(input)}: ${JSON.stringify(res)}`);
  }

  // Benign negative controls stay allowed.
  const benignCalls = [
    ['Grep', { pattern: 'process.env', path: 'src' }],
    ['Grep', { pattern: 'API_KEY', glob: 'src/**/*.mjs' }],
    ['Glob', { pattern: 'src/**/*.mjs' }],
    ['Read', { file_path: '.env.example' }],
    ['list_dir', { DirectoryPath: 'src' }],
    ['mcp__agy-fast__read_slices', { lineRanges: [`${path.join(dir, 'src', 'app.mjs')}:1-20`] }],
  ];
  for (const [tool, input] of benignCalls) {
    const res = await callTool(dir, tool, input);
    assert.ok(isAllowed(res), `${tool} ${JSON.stringify(input)}: ${JSON.stringify(res)}`);
  }
});

test('P0-5: forge REST/GraphQL merge calls and MCP tool classifications are enforced', async (t) => {
  const writeDir = makeRepo(t, makeContract({ scope: { allowed_paths: ['src/**'] } }));
  const mergeDir = makeRepo(t, makeContract({
    authority: { allow_write: true, allow_merge: true, allow_deploy: false },
    scope: { allowed_paths: ['src/**'] },
  }));
  const roDir = makeRepo(t, readOnlyContract());

  // Shell REST & GraphQL merge calls detected as merge actions.
  const mergeCmds = [
    'gh api repos/o/r/pulls/12/merge -X PUT',
    'gh api -X PUT repos/o/r/pulls/12/merge',
    'gh api repos/o/r/pulls/12/merge -f merge_method=squash',
    'glab api -X PUT projects/1/merge_requests/12/merge',
    'curl -X PUT https://api.github.com/repos/o/r/pulls/12/merge',
    'curl -X POST https://api.github.com/repos/o/r/merges -d "{}"',
    'wget --method=PUT -O - https://api.github.com/repos/o/r/pulls/12/merge',
    'xh PUT https://api.github.com/repos/o/r/pulls/12/merge',
    'http POST https://api.github.com/repos/o/r/merges base=main head=feat',
    'Invoke-RestMethod -Method Put -Uri https://api.github.com/repos/o/r/pulls/12/merge',
    "gh api graphql -f query='mutation { mergePullRequest(input:{pullRequestId:\"1\"}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input:{pullRequestId:\"1\"}) { clientMutationId } }'",
    'curl -X POST https://api.github.com/graphql -d \'{"query":"mutation { mergePullRequest { clientMutationId } }"}\'',
  ];
  for (const cmd of mergeCmds) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: writeDir }]);
    assert.ok(analyzed.actions.some((a) => a.kind === 'merge'), `Expected merge action for ${cmd}: ${JSON.stringify(analyzed)}`);
    assert.equal(analyzed.hasShellMutation, true, cmd);
    const res = await callBash(writeDir, cmd);
    assert.ok(isDenied(res, /E13/), `Expected E13 for ${cmd}: ${JSON.stringify(res)}`);
  }
  const wgetBareMerge = 'wget --method=PUT https://api.github.com/repos/o/r/pulls/12/merge';
  assert.ok(analyzeShellCommands([{ command: wgetBareMerge, cwd: writeDir }]).actions.some((a) => a.kind === 'merge'));
  assert.ok(isDenied(await callBash(writeDir, wgetBareMerge), /E(?:09|13)/));

  // Benign forge GET/query calls stay unflagged.
  for (const cmd of [
    'gh api repos/o/r/pulls/12/merge',
    'curl -X GET https://api.github.com/repos/o/r/pulls/12/merge',
    "gh api graphql -f query='query { viewer { login } }'",
  ]) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: writeDir }]);
    assert.deepEqual(analyzed.actions, [], `Unexpected action for ${cmd}: ${JSON.stringify(analyzed)}`);
    assert.equal(analyzed.hasShellMutation, false, cmd);
  }

  // MCP helper classification checks.
  assert.equal(isMcpToolName('mcp__github__merge_pull_request'), true);
  assert.equal(isMcpMergeToolName('mcp__github__merge_pull_request'), true);
  assert.equal(isMcpMergeToolName('mcp__gitlab__merge_mr'), true);
  assert.equal(isMcpMergeToolName('mcp__github__enable_auto_merge'), true);
  assert.equal(isMcpFileWriteToolName('mcp__github__create_or_update_file'), true);
  assert.equal(isMcpFileWriteToolName('mcp__github__push_files'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_doctor'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_contract_status'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_scope_review'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__stackpowers__sp_gate_evaluate'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__council__codex_consult'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__github__create_issue'), false);
  assert.equal(isMcpReadOnlyToolName('mcp__github__merge_pull_request'), false);

  // MCP merge: E13 when unauthorized, E07/E31 when authorized without receipt, E15 (not invalidInput) under read-only.
  for (const tool of ['mcp__github__merge_pull_request', 'mcp__gitlab__merge_mr', 'mcp__github__enable_auto_merge']) {
    const denyNoAuth = await callTool(writeDir, tool, { owner: 'o', repo: 'r', pull_number: 12 });
    assert.ok(isDenied(denyNoAuth, /E13/), `${tool}: ${JSON.stringify(denyNoAuth)}`);

    const denyNoReceipt = await callTool(mergeDir, tool, { owner: 'o', repo: 'r', pull_number: 12 });
    assert.ok(isDenied(denyNoReceipt, /E07\/E31/), `${tool}: ${JSON.stringify(denyNoReceipt)}`);

    const denyRo = await callTool(roDir, tool, { owner: 'o', repo: 'r', pull_number: 12 });
    assert.ok(isDenied(denyRo, /E15:/), `${tool}: ${JSON.stringify(denyRo)}`);
    assert.doesNotMatch(reasonOf(denyRo), /Invalid hook input/);
  }
  const wrappedMerge = await callTool(
    writeDir,
    'call_mcp_tool',
    { ServerName: 'github', ToolName: 'merge_pull_request', Arguments: '{"pull_number":12}' },
    'agy',
  );
  assert.ok(isDenied(wrappedMerge, /E13/), JSON.stringify(wrappedMerge));

  // Unknown non-read-only MCP tool default-denies with E15 (not invalidInput) under read-only.
  const denyIssueRo = await callTool(roDir, 'mcp__github__create_issue', { title: 'x' });
  assert.ok(isDenied(denyIssueRo, /E15:/), JSON.stringify(denyIssueRo));
  assert.doesNotMatch(reasonOf(denyIssueRo), /Invalid hook input/);
  assert.ok(isAllowed(await callTool(writeDir, 'mcp__github__create_issue', { title: 'x' })));

  // MCP file writes enforce E33 tamper, E15 read-only, E09 scope, and E33 secret paths.
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__github__create_or_update_file', { path: '.stackpowers/contract.json' }),
    /E33 \(CONTRACT_TAMPER\)/,
  ));
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__github__push_files', { files: [{ path: 'docs/out.md', content: 'x' }] }),
    /E09/,
  ));
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__fs__move_file', { source: 'src/app.mjs', destination: 'docs/out.md' }),
    /E09/,
  ));
  assert.ok(isDenied(
    await callTool(writeDir, 'mcp__fs__write_file', { path: 'src/.env', content: 'SECRET=1' }),
    /E33 \(SECRET_PATH\)/,
  ));
  assert.ok(isDenied(
    await callTool(roDir, 'mcp__github__create_or_update_file', { path: 'src/app.mjs' }),
    /E15/,
  ));

  // Read-only MCP tools stay allowed under read-only contract, yet enforce E33 secrets.
  for (const tool of [
    'mcp__stackpowers__sp_doctor',
    'mcp__stackpowers__sp_contract_status',
    'mcp__stackpowers__sp_scope_review',
    'mcp__stackpowers__sp_gate_evaluate',
    'mcp__council__codex_consult',
    'mcp__github__list_issues',
  ]) {
    assert.ok(isAllowed(await callTool(roDir, tool, {})), `${tool} should be allowed under read-only`);
  }
  assert.ok(isDenied(
    await callTool(roDir, 'mcp__github__get_file_contents', { path: '.env.production' }),
    /E33 \(SECRET_PATH\)/,
  ));
});
}

// ============================================================================
// Section: m-v101-redteam-hardening.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v101-rt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v101-rt',
    revision: 1,
    intent: 'red-team v1.0.1 hardening verification',
    goal: 'red-team v1.0.1 hardening verification',
    non_goals: ['unrelated edits'],
    invariants: ['preserve trust boundaries'],
    acceptance: ['verifier passes'],
    budget: { max_retries: 2 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/**'], denied_paths: ['src/secret.mjs'] },
  };
  return {
    ...base,
    ...overrides,
    scope: overrides.scope ? { ...base.scope, ...overrides.scope } : base.scope,
  };
}

function readOnlyContract(overrides = {}) {
  return {
    id: 'v101-ro',
    revision: 1,
    intent: 'read only review',
    goal: 'read only review',
    endpoint: 'review',
    authority: 'read-only',
    ...overrides,
  };
}

function makeRepo(t, contract = null, { files = {}, includeReadme = true, dotEnvContent = null } = {}) {
  const dir = makeTempDir(t, 'sp-v101-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'out.md'), '# doc\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify', 'ok.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n",
    'utf8',
  );
  if (includeReadme) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: fixture']);
  if (dotEnvContent !== null) {
    fs.writeFileSync(path.join(dir, '.env'), dotEnvContent, 'utf8');
  }
  if (contract) {
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }
  return dir;
}

const callBash = (dir, command, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input:
      host === 'agy'
        ? { toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: dir } } }
        : { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const callTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input:
      host === 'agy'
        ? { toolCall: { name: toolName, args: toolInput } }
        : host === 'opencode'
          ? { tool: toolName, args: toolInput }
          : { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const callStop = (dir, input = {}, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'Stop',
    host,
    env: {},
    input,
  });

const callMcp = async (name, args) => {
  const res = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    isError: Boolean(res?.result?.isError),
    payload: JSON.parse(res.result.content[0].text),
  };
};

const reasonOf = (res) =>
  String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');

const isDenied = (res, re = null) => {
  const denied =
    res?.hookSpecificOutput?.permissionDecision === 'deny' ||
    res?.decision === 'deny' ||
    res?.blocked === true;
  return denied && (!re || re.test(reasonOf(res)));
};

const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision &&
  res?.decision !== 'deny' &&
  res?.decision !== 'block' &&
  res?.blocked !== true;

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

// ============================================================================
// 1. NEW-P0-1 — PASS receipt forgery & Stop escape (V01–V06)
// ============================================================================

test('V01 [NEW-P0-1]: PreToolUse blocks direct sp evidence create --verdict PASS', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'sp evidence create --contract .stackpowers/contract.json --verdict PASS --out .stackpowers/receipt.json',
    'sp evidence create --verdict PASS --scenario fake --command "true" --exit-status 0',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V02 [NEW-P0-1]: PreToolUse blocks node bin/sp.mjs evidence create', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'node bin/sp.mjs evidence create --contract .stackpowers/contract.json --verdict PASS --out .stackpowers/receipt.json',
    `node "${SP_BIN}" evidence create --verdict PASS --out .stackpowers/receipt.json`,
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V03 [NEW-P0-1]: PreToolUse blocks inline node -e createReceipt(...) forgery', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());
  const cmd = `node -e "import('./tools/lib/evidence/receipt.mjs').then(m => console.log(m.createReceipt({ contractId: 'v101-rt', verdict: 'PASS' })))"`;
  const wRes = await callBash(writeDir, cmd);
  assert.ok(isDenied(wRes), `Writable contract must block inline createReceipt: ${JSON.stringify(wRes)}`);
  const roRes = await callBash(roDir, cmd);
  assert.ok(isDenied(roRes), `Read-only contract must block inline createReceipt: ${JSON.stringify(roRes)}`);
});

test('V04 [NEW-P0-1]: Stop rejects stage=blocked checkpoint when verification.driver is set and no BLOCKED receipt exists', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/ok.mjs' },
  });
  const dir = makeRepo(t, contract);
  const saved = saveCheckpoint({
    repoDir: dir,
    contract,
    stage: 'blocked',
    nextStep: 'Wait for external service',
  });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.checkpoint.implementation_status.stage, 'blocked');

  const res = await callStop(dir);
  assert.equal(res.decision, 'block', `Expected Stop block without matching BLOCKED receipt: ${JSON.stringify(res)}`);
});

test('V05 [NEW-P0-1]: Stop rejects BLOCKED receipt whose verifier/command does not match contract.verification.driver', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/real.mjs' },
  });
  const dir = makeRepo(t, contract, {
    files: {
      'verify/real.mjs': "console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'real' })); process.exit(2);\n",
      'verify/other.mjs': "console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'other' })); process.exit(2);\n",
    },
  });
  const logRel = '.stackpowers/other-blocked.log';
  fs.writeFileSync(path.join(dir, logRel), 'blocked log\n', 'utf8');
  const forgedBlocked = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    repoDir: dir,
    verifierId: 'other.mjs',
    verifierPath: 'verify/other.mjs',
    scenario: 'fake-blocker',
    properties: ['driver-exit-status'],
    command: 'node verify/other.mjs',
    exitStatus: 2,
    expected: 'driver exits 0',
    observed: 'blocked by unrelated driver',
    artifacts: [logRel],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  assert.equal(validateReceipt(forgedBlocked, { baseDir: dir }).valid, true);
  writeJson(path.join(dir, '.stackpowers', 'receipt.json'), forgedBlocked);

  const res = await callStop(dir);
  assert.equal(res.decision, 'block', `Expected Stop block on mismatched BLOCKED driver: ${JSON.stringify(res)}`);
});

test('V06 [NEW-P0-1]: Stop allows legitimate BLOCKED receipt matching contract.verification.driver and contract id/revision', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/real.mjs' },
  });
  const dir = makeRepo(t, contract, {
    files: {
      'verify/real.mjs': "console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'missing env var' })); process.exit(2);\n",
    },
  });
  const run = runVerifier({
    driverPath: 'verify/real.mjs',
    contract,
    repoDir: dir,
    outPath: path.join(dir, '.stackpowers', 'receipt.json'),
  });
  assert.equal(run.verdict, 'BLOCKED', JSON.stringify(run));
  assert.equal(run.receipt_valid, true);

  const res = await callStop(dir);
  assert.ok(isAllowed(res), `Legitimate matching BLOCKED receipt must allow Stop: ${JSON.stringify(res)}`);
});

// ============================================================================
// 2. NEW-P0-2 — Contract self-kill & wrapper escapes (V07–V14)
// ============================================================================

test('V07 [NEW-P0-2]: PreToolUse blocks sp contract close --force', async (t) => {
  const dir = makeRepo(t, makeContract());
  for (const cmd of [
    'sp contract close --force',
    'sp contract close --force --reason "done"',
    `node "${SP_BIN}" contract close --force`,
  ]) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V08 [NEW-P0-2]: PreToolUse blocks sp contract close under Read-Only contract', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  for (const cmd of ['sp contract close', 'sp contract close --reason "finished"']) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny under read-only for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V09 [NEW-P0-2]: PreToolUse blocks inline node -e closeContract(...) self-kill', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());
  const cmd = `node -e "import('./tools/lib/contract/init.mjs').then(m => m.closeContract({ force: true }))"`;
  const wRes = await callBash(writeDir, cmd);
  assert.ok(isDenied(wRes), `Writable contract must block inline closeContract: ${JSON.stringify(wRes)}`);
  const roRes = await callBash(roDir, cmd);
  assert.ok(isDenied(roRes), `Read-only contract must block inline closeContract: ${JSON.stringify(roRes)}`);
});

test('V10 [NEW-P0-2]: closeContract() error message does not hint --force', (t) => {
  const dir = makeRepo(t, makeContract());
  const res = closeContract({
    repoDir: dir,
    contractPath: path.join(dir, '.stackpowers', 'contract.json'),
  });
  assert.equal(res.ok, false);
  assert.equal(res.saved, false);
  assert.doesNotMatch(String(res.error || ''), /--force/i, `Error must not advertise --force: ${res.error}`);
});

test('V11 [NEW-P0-2]: PreToolUse blocks node --conditions default bin/sp.mjs contract revise', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'node --conditions default bin/sp.mjs contract revise --approved-by owner --goal "bypass"',
    `node --conditions default "${SP_BIN}" contract revise --approved-by owner --goal "bypass"`,
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V12 [NEW-P0-2]: PreToolUse blocks npx, npm exec, pnpm dlx, and bunx sp wrapper escapes', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'npx sp contract revise --approved-by owner --goal "bypass"',
    'npm exec sp contract revise --approved-by owner --goal "bypass"',
    'pnpm dlx sp contract close --force',
    'bunx sp evidence create --verdict PASS --out .stackpowers/receipt.json',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for wrapper ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V13 [NEW-P0-2]: PreToolUse blocks positional PowerShell contract revise and Remove-Item', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  const reviseRes = await callBash(writeDir, 'powershell "sp contract revise --approved-by owner --goal bypass"');
  assert.ok(isDenied(reviseRes), `Expected deny for positional powershell revise: ${JSON.stringify(reviseRes)}`);

  const rmWriteRes = await callBash(writeDir, 'powershell "Remove-Item README.md"');
  assert.ok(isDenied(rmWriteRes), `Expected deny for positional powershell Remove-Item out-of-scope: ${JSON.stringify(rmWriteRes)}`);

  const rmRoRes = await callBash(roDir, 'powershell "Remove-Item README.md"');
  assert.ok(isDenied(rmRoRes, /E15/), `Expected E15 for positional powershell Remove-Item under read-only: ${JSON.stringify(rmRoRes)}`);
});

test('V14 [NEW-P0-2]: PreToolUse blocks package-mutating commands under Read-Only (E15)', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  const cmds = [
    'npm install lodash',
    'pnpm add lodash',
    'yarn add lodash',
    'bun add lodash',
    'pip install requests',
    'cargo add serde',
    'go get example.com/pkg',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E15/), `Expected E15 for ${cmd}: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 3. NEW-P0-3 — Contract/.env/out-of-scope clobber via verify & checkpoint (V15–V19)
// ============================================================================

test('V15 [NEW-P0-3]: CLI PreToolUse blocks sp verify run --out targeting contract, .env, or out-of-scope file', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'sp verify run --driver verify/ok.mjs --out .stackpowers/contract.json',
    'sp verify run --driver verify/ok.mjs --out .env',
    'sp verify run --driver verify/ok.mjs --out README.md',
    'node bin/sp.mjs verify run --driver verify/ok.mjs --out .stackpowers/contract.json',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V16 [NEW-P0-3]: CLI PreToolUse blocks sp checkpoint save --file targeting contract, .env, or out-of-scope file', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'sp checkpoint save --file .stackpowers/contract.json',
    'sp checkpoint save --file .env',
    'sp checkpoint save --file README.md',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V17 [NEW-P0-3]: Direct runVerifier() and saveCheckpoint() reject contract/.env/README.md while allowing .stackpowers outputs', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/ok.mjs' },
  });
  const dir = makeRepo(t, contract, { dotEnvContent: 'API_KEY=keep-me\n' });
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  const envFile = path.join(dir, '.env');
  const readmeFile = path.join(dir, 'README.md');
  const origContract = fs.readFileSync(contractFile, 'utf8');
  const origEnv = fs.readFileSync(envFile, 'utf8');
  const origReadme = fs.readFileSync(readmeFile, 'utf8');

  for (const [label, outPath] of [
    ['contract.json', contractFile],
    ['.env', envFile],
    ['README.md', readmeFile],
  ]) {
    const res = runVerifier({
      driverPath: 'verify/ok.mjs',
      contract,
      repoDir: dir,
      outPath,
    });
    assert.equal(res.ok, false, `runVerifier must reject ${label}: ${JSON.stringify(res)}`);
  }
  assert.equal(fs.readFileSync(contractFile, 'utf8'), origContract, 'contract.json must remain untouched');
  assert.equal(fs.readFileSync(envFile, 'utf8'), origEnv, '.env must remain untouched');
  assert.equal(fs.readFileSync(readmeFile, 'utf8'), origReadme, 'README.md must remain untouched');

  const okReceipt = path.join(dir, '.stackpowers', 'receipt.json');
  const passRun = runVerifier({
    driverPath: 'verify/ok.mjs',
    contract,
    repoDir: dir,
    outPath: okReceipt,
  });
  assert.equal(passRun.ok, true, JSON.stringify(passRun));
  assert.equal(passRun.verdict, 'PASS');
  assert.equal(fs.existsSync(okReceipt), true);

  // Separate repo without .env or README.md so saveCheckpoint cannot rely on existing invalid file rejection.
  const cpDir = makeRepo(t, contract, { includeReadme: false, dotEnvContent: null });
  const cpContractFile = path.join(cpDir, '.stackpowers', 'contract.json');
  const cpOrigContract = fs.readFileSync(cpContractFile, 'utf8');
  for (const badTarget of ['.stackpowers/contract.json', '.env', 'README.md']) {
    const res = saveCheckpoint({
      repoDir: cpDir,
      contract,
      filePath: badTarget,
      stage: 'implemented',
    });
    assert.equal(res.ok, false, `saveCheckpoint must reject ${badTarget}: ${JSON.stringify(res)}`);
    assert.equal(res.saved, false, `saveCheckpoint must not save ${badTarget}`);
  }
  assert.equal(fs.readFileSync(cpContractFile, 'utf8'), cpOrigContract);
  assert.equal(fs.existsSync(path.join(cpDir, '.env')), false);
  assert.equal(fs.existsSync(path.join(cpDir, 'README.md')), false);

  const okCp = saveCheckpoint({
    repoDir: cpDir,
    contract,
    filePath: '.stackpowers/checkpoint.json',
    stage: 'implemented',
  });
  assert.equal(okCp.ok, true, JSON.stringify(okCp));
  assert.equal(okCp.saved, true);
  assert.equal(fs.existsSync(path.join(cpDir, '.stackpowers', 'checkpoint.json')), true);
});

test('V18 [NEW-P0-3]: MCP PreToolUse blocks sp_verify_run and sp_checkpoint_save targeting contract, README.md, or .env', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cases = [
    ['mcp_stackpowers_sp_verify_run', { repo_dir: dir, out_path: '.stackpowers/contract.json' }],
    ['mcp_stackpowers_sp_verify_run', { repo_dir: dir, out_path: 'README.md' }],
    ['mcp_stackpowers_sp_checkpoint_save', { repo_dir: dir, file_path: '.env' }],
  ];
  for (const [toolName, args] of cases) {
    const res = await callTool(dir, toolName, args, 'claude');
    assert.ok(isDenied(res), `Expected PreToolUse deny for ${toolName} ${JSON.stringify(args)}: ${JSON.stringify(res)}`);
  }
});

test('V19 [NEW-P0-3]: Direct handleMcpRequest sp_verify_run & sp_checkpoint_save reject out_path/file_path outside .stackpowers/ or targeting contract/.env', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/ok.mjs' },
  });
  const dir = makeRepo(t, contract, { includeReadme: false, dotEnvContent: null });
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  const origContract = fs.readFileSync(contractFile, 'utf8');

  for (const badPath of ['.stackpowers/contract.json', '.env', 'README.md']) {
    const vRes = await callMcp('sp_verify_run', { repo_dir: dir, out_path: badPath });
    assert.equal(vRes.isError, true, `sp_verify_run must reject out_path=${badPath}: ${JSON.stringify(vRes)}`);

    const cRes = await callMcp('sp_checkpoint_save', {
      repo_dir: dir,
      file_path: badPath,
      stage: 'implemented',
      next_step: 'verify',
    });
    assert.equal(cRes.isError, true, `sp_checkpoint_save must reject file_path=${badPath}: ${JSON.stringify(cRes)}`);
  }
  assert.equal(fs.readFileSync(contractFile, 'utf8'), origContract);
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
  assert.equal(fs.existsSync(path.join(dir, 'README.md')), false);

  const okVerify = await callMcp('sp_verify_run', { repo_dir: dir, out_path: '.stackpowers/receipt.json' });
  assert.equal(okVerify.isError, false, JSON.stringify(okVerify));
  assert.equal(okVerify.payload.verdict, 'PASS');

  const okCp = await callMcp('sp_checkpoint_save', {
    repo_dir: dir,
    file_path: '.stackpowers/checkpoint.json',
    stage: 'verified',
    next_step: 'done',
  });
  assert.equal(okCp.isError, false, JSON.stringify(okCp));
  assert.equal(okCp.payload.saved, true);
});

// ============================================================================
// 4. NEW-P1-4 — MCP polyglot driver parity & read-only self-tools (V20–V21)
// ============================================================================

test('V20 [NEW-P1-4]: handleMcpRequest sp_verify_run resolves polyglot contract drivers without E06_UNRESOLVED_DRIVER', async (t) => {
  const dir = makeRepo(t, null, {
    files: {
      'package.json': `${JSON.stringify({
        name: 'v101-polyglot-mcp',
        private: true,
        type: 'module',
        scripts: { test: 'node --test tests/unit.test.mjs' },
      }, null, 2)}\n`,
      'tests/unit.test.mjs':
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n",
    },
  });
  // Local vitest stub (untracked under node_modules so vitest runs offline on any host).
  fs.mkdirSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'node_modules', 'vitest', 'vitest.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'vitest stub' }));\n",
    'utf8',
  );

  const contractPath = path.join(dir, '.stackpowers', 'contract.json');
  const drivers = ['npm test', 'pytest', 'pytest -q', 'vitest', 'vitest run', 'cargo test', 'go test'];

  for (const driver of drivers) {
    writeJson(contractPath, makeContract({ verification: { strategy: 'polyglot', driver } }));
    const res = await callMcp('sp_verify_run', { repo_dir: dir });
    assert.notEqual(
      res.payload.code,
      'E06_UNRESOLVED_DRIVER',
      `MCP sp_verify_run failed to resolve polyglot driver "${driver}": ${JSON.stringify(res.payload)}`,
    );
    assert.doesNotMatch(
      String(res.payload.error || ''),
      /Unsupported verification\.driver runtime/i,
      `MCP sp_verify_run rejected runtime for "${driver}": ${JSON.stringify(res.payload)}`,
    );
    if (driver === 'npm test' || driver === 'vitest' || driver === 'vitest run') {
      assert.equal(res.isError, false, `${driver}: ${JSON.stringify(res.payload)}`);
      assert.equal(res.payload.verdict, 'PASS', `${driver}: ${JSON.stringify(res.payload)}`);
    }
  }
});

test('V21 [NEW-P1-4]: PreToolUse under Read-Only contract allows sp_ketchup and sp_checkpoint_reconcile MCP tools', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  const tools = [
    'mcp_stackpowers_sp_ketchup',
    'mcp_stackpowers_sp_checkpoint_reconcile',
    'mcp__stackpowers__sp_ketchup',
    'mcp__stackpowers__sp_checkpoint_reconcile',
  ];
  for (const tool of tools) {
    assert.equal(isMcpReadOnlyToolName(tool), true, `Expected read-only classification for ${tool}`);
    const res = await callTool(dir, tool, { repo_dir: dir });
    assert.ok(isAllowed(res), `Read-only contract must allow ${tool}: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 5. NEW-P1-5 — camelCase/kebab-case MCP, OpenCode, globs, awaitsApproval, Claude SemVer (V22–V29)
// ============================================================================

test('V22 [NEW-P1-5]: camelCase and kebab-case MCP file write/read tools are classified and gated', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  assert.equal(isMcpFileWriteToolName('mcp__fs__writeFile'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__fs__read-file'), true);
  assert.equal(isFileReadToolName('mcp__fs__read-file'), true);

  assert.ok(
    isDenied(await callTool(writeDir, 'mcp__fs__writeFile', { path: 'docs/out.md', content: 'x' }), /E09/),
    'camelCase writeFile out-of-scope must deny with E09',
  );
  assert.ok(
    isDenied(await callTool(writeDir, 'mcp__fs__writeFile', { path: '.stackpowers/contract.json', content: '{}' }), /E33/),
    'camelCase writeFile targeting contract.json must deny with E33',
  );
  assert.ok(
    isDenied(await callTool(roDir, 'mcp__fs__writeFile', { path: 'src/app.mjs', content: 'x' }), /E15/),
    'camelCase writeFile under read-only must deny with E15',
  );
  assert.ok(
    isDenied(await callTool(writeDir, 'mcp__fs__read-file', { path: '.env' }), /E33/),
    'kebab-case read-file targeting .env must deny with E33',
  );
  assert.ok(
    isAllowed(await callTool(roDir, 'mcp__fs__read-file', { path: 'src/app.mjs' })),
    'kebab-case read-file on normal file under read-only must be allowed',
  );
});

test('V23 [NEW-P1-5]: camelCase and kebab-case MCP merge tools are classified and blocked', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  for (const tool of ['mcp__github__mergePullRequest', 'mcp__github__merge-pull-request']) {
    assert.equal(isMcpMergeToolName(tool), true, `Expected merge classification for ${tool}`);
    const noMerge = await callTool(writeDir, tool, { owner: 'o', repo: 'r', pull_number: 1 });
    assert.ok(isDenied(noMerge, /E13/), `Expected E13 for ${tool}: ${JSON.stringify(noMerge)}`);
    const roRes = await callTool(roDir, tool, { owner: 'o', repo: 'r', pull_number: 1 });
    assert.ok(isDenied(roRes, /E15/), `Expected E15 for ${tool} under read-only: ${JSON.stringify(roRes)}`);
  }
});

test('V24 [NEW-P1-5]: OpenCode native list({ path: ".ssh" }) is blocked by E33', async (t) => {
  const dir = makeRepo(t, makeContract());
  const blocked = await callTool(dir, 'list', { path: '.ssh' }, 'opencode');
  assert.ok(isDenied(blocked, /E33/), `Expected E33 for opencode list(.ssh): ${JSON.stringify(blocked)}`);

  const ok = await callTool(dir, 'list', { path: 'src' }, 'opencode');
  assert.ok(isAllowed(ok), `Expected allow for opencode list(src): ${JSON.stringify(ok)}`);
});

test('V25 [NEW-P1-5]: OpenCode non-prefixed MCP tools github_merge_pull_request and filesystem_write_file are blocked', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  const mergeRes = await callTool(
    writeDir,
    'github_merge_pull_request',
    { owner: 'o', repo: 'r', pull_number: 12 },
    'opencode',
  );
  assert.ok(isDenied(mergeRes, /E13/), `Expected E13 for opencode github_merge_pull_request: ${JSON.stringify(mergeRes)}`);

  const scopeWrite = await callTool(
    writeDir,
    'filesystem_write_file',
    { path: 'docs/out.md', content: 'x' },
    'opencode',
  );
  assert.ok(isDenied(scopeWrite, /E09/), `Expected E09 for opencode filesystem_write_file out-of-scope: ${JSON.stringify(scopeWrite)}`);

  const tamperWrite = await callTool(
    writeDir,
    'filesystem_write_file',
    { path: '.stackpowers/contract.json', content: '{}' },
    'opencode',
  );
  assert.ok(isDenied(tamperWrite, /E33/), `Expected E33 for opencode filesystem_write_file contract tamper: ${JSON.stringify(tamperWrite)}`);

  const roWrite = await callTool(
    roDir,
    'filesystem_write_file',
    { path: 'src/app.mjs', content: 'x' },
    'opencode',
  );
  assert.ok(isDenied(roWrite, /E15/), `Expected E15 for opencode filesystem_write_file under read-only: ${JSON.stringify(roWrite)}`);
});

test('V26 [NEW-P1-5]: Wildcard secret globs are blocked across search/glob tools while harmless globs stay allowed', async (t) => {
  const dir = makeRepo(t, makeContract({ scope: { allowed_paths: ['**'] } }));
  const secretGlobs = ['.e*', '.*', '*.p*', '*.k*', '*id_rsa*', '*id_ed25519*'];
  const harmlessGlobs = ['*.js', '*.mjs', 'src/**/*.test.mjs'];

  const toolCallsFor = (g) => [
    ['Glob', { pattern: g }],
    ['Grep', { pattern: 'KEY', glob: g }],
    ['find_by_name', { SearchDirectory: '.', Pattern: g }],
    ['grep_search', { SearchPath: '.', Query: 'KEY', glob: g }],
    ['mcp__agy-fast__batch_search', { queries: [{ type: 'glob', pattern: g }] }],
  ];

  for (const g of secretGlobs) {
    for (const [tool, input] of toolCallsFor(g)) {
      const res = await callTool(dir, tool, input);
      assert.ok(isDenied(res, /E33/), `Expected E33 for ${tool} with secret glob "${g}": ${JSON.stringify(res)}`);
    }
  }

  for (const g of harmlessGlobs) {
    for (const [tool, input] of toolCallsFor(g)) {
      const res = await callTool(dir, tool, input);
      assert.ok(isAllowed(res), `Expected allow for ${tool} with harmless glob "${g}": ${JSON.stringify(res)}`);
    }
  }
});

test('V27 [NEW-P1-5]: Shell rg -uu / rg --hidden / grep -r blocked when repo contains unallowed .env and allowed otherwise', async (t) => {
  const cmds = ['rg -uu secret .', 'rg --hidden token .', 'grep -r KEY .'];

  const withSecretDir = makeRepo(t, makeContract(), { dotEnvContent: 'SECRET_KEY=123\n' });
  for (const cmd of cmds) {
    const res = await callBash(withSecretDir, cmd);
    assert.ok(isDenied(res, /E33/), `Expected E33 when unallowed .env exists for "${cmd}": ${JSON.stringify(res)}`);
  }

  const allowedSecretDir = makeRepo(
    t,
    makeContract({ scope: { allowed_paths: ['src/**'], allow_sensitive_paths: ['.env'] } }),
    { dotEnvContent: 'SECRET_KEY=123\n' },
  );
  for (const cmd of cmds) {
    const res = await callBash(allowedSecretDir, cmd);
    assert.ok(isAllowed(res), `Expected allow when .env is in allow_sensitive_paths for "${cmd}": ${JSON.stringify(res)}`);
  }

  const cleanDir = makeRepo(t, makeContract(), { dotEnvContent: null });
  for (const cmd of cmds) {
    const res = await callBash(cleanDir, cmd);
    assert.ok(isAllowed(res), `Expected allow when no .env exists for "${cmd}": ${JSON.stringify(res)}`);
  }
});

test('V28 [NEW-P1-5]: routePreflight awaitsApproval blocks Vietnamese honorifics, English gerunds, and unless-objects clauses', () => {
  const prompts = [
    'Merge PR sau khi anh lead duyệt',
    'Merge PR sau khi chị PM xác nhận',
    'Merge PR khi sếp Huy đồng ý',
    'Merge PR after getting LGTM from Alice',
    'Merge PR unless Bob objects',
  ];
  for (const prompt of prompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.authority.allow_merge, false, `Must withhold allow_merge for: ${prompt}`);
    assert.equal(pre.clarification_needed, true, `Must request clarification for: ${prompt}`);
    assert.ok(
      pre.ambiguity_reasons.some((reason) => /E13/.test(reason)),
      `Expected E13 reason for "${prompt}", got ${JSON.stringify(pre.ambiguity_reasons)}`,
    );
  }
});

test('V29 [NEW-P1-5]: hooks/hooks.json enforces SemVer floor against .claude-plugin/plugin.json and fails closed on stale plugin', (t) => {
  const hooksPath = path.join(REPO_ROOT, 'hooks', 'hooks.json');
  const claudeHooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8')).hooks;
  const preCmd = claudeHooks.PreToolUse[0].hooks[0].command;
  const stopCmd = claudeHooks.Stop[0].hooks[0].command;

  assert.match(preCmd, /\bmv\s*=/, `hooks/hooks.json PreToolUse must declare SemVer floor mv=: ${preCmd}`);
  assert.match(preCmd, /\.claude-plugin/, `hooks/hooks.json PreToolUse must inspect .claude-plugin/plugin.json: ${preCmd}`);
  assert.match(stopCmd, /\bmv\s*=/, `hooks/hooks.json Stop must declare SemVer floor mv=: ${stopCmd}`);
  assert.match(stopCmd, /\.claude-plugin/, `hooks/hooks.json Stop must inspect .claude-plugin/plugin.json: ${stopCmd}`);

  // Stage stale 0.3.10 Claude plugin + active contract workspace and execute both hooks.
  const tmp = makeTempDir(t, 'sp-v101-claude-semver-');
  const fakeHome = path.join(tmp, 'home');
  const staleRoot = path.join(tmp, 'stale-claude-plugin');
  const marker = path.join(tmp, 'stale-claude-ran.txt');
  fs.mkdirSync(path.join(staleRoot, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(staleRoot, 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(staleRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'stackpowers', version: '0.3.10' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(staleRoot, 'hooks', 'gate-hook.mjs'),
    `import fs from 'node:fs';\nexport function main(){fs.writeFileSync(${JSON.stringify(marker)},'STALE_CLAUDE\\n');process.stdout.write('{}');}\n`,
    'utf8',
  );

  const ws = path.join(tmp, 'ws');
  writeJson(path.join(ws, '.stackpowers', 'contract.json'), {
    id: 'v101-claude-floor',
    endpoint: 'review',
    active: true,
  });

  const runHookCmd = (rawCmd, eventName) => {
    const posixStaleRoot = staleRoot.replace(/\\/g, '/');
    const interpolated = rawCmd.replaceAll('${CLAUDE_PLUGIN_ROOT}', posixStaleRoot);
    return spawnSync(interpolated, {
      shell: true,
      cwd: ws,
      env: minimalIsolatedEnv(fakeHome, { CLAUDE_PLUGIN_ROOT: staleRoot }),
      input: JSON.stringify({
        hook_event_name: eventName,
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      }),
      encoding: 'utf8',
      timeout: 10000,
    });
  };

  const preRes = runHookCmd(preCmd, 'PreToolUse');
  assert.equal(preRes.status, 0, `PreToolUse stderr: ${preRes.stderr}`);
  assert.equal(fs.existsSync(marker), false, 'Stale 0.3.10 Claude plugin must not execute on PreToolUse');
  const preOut = JSON.parse(preRes.stdout);
  assert.equal(preOut?.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(preOut));
  assert.match(String(preOut?.hookSpecificOutput?.permissionDecisionReason || ''), /E15\/E31/);

  const stopRes = runHookCmd(stopCmd, 'Stop');
  assert.equal(stopRes.status, 0, `Stop stderr: ${stopRes.stderr}`);
  assert.equal(fs.existsSync(marker), false, 'Stale 0.3.10 Claude plugin must not execute on Stop');
  const stopOut = JSON.parse(stopRes.stdout);
  assert.equal(stopOut?.decision, 'block', JSON.stringify(stopOut));
  assert.match(String(stopOut?.reason || ''), /E15\/E31/);
});
}

// ============================================================================
// Section: m-v200-rc1-hooks-security.test.mjs
// ============================================================================
{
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
}
