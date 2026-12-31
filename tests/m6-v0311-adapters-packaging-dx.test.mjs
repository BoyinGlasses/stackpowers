import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import openCodePlugin, {
  BOOTSTRAP_MARKER,
  StackpowersPlugin,
  V1_MAPPING,
  V2_MAPPING,
  getBootstrapContent,
} from '../.opencode/plugins/stackpowers.js';
import { probeHostVersion } from '../evals/live-host-runner.mjs';
import { validateBundle } from '../tools/lib/manifest/bundle.mjs';
import { resolveDirectExecutableFromShim } from '../tools/lib/trigger/probe.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { verifyCursorMdcFrontmatter } from '../tools/package-release.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const SESSION_HOOK = path.join(REPO_ROOT, 'hooks', 'session-start.mjs');
const PACKAGER_CLI = path.join(REPO_ROOT, 'tools', 'package-release.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const proc = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout || '');
  } catch {
    json = null;
  }
  return { status: proc.status ?? 1, stdout: proc.stdout || '', stderr: proc.stderr || '', json };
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

function resolveNpmCli() {
  if (process.platform !== 'win32') {
    return { command: 'npm', prefixArgs: [] };
  }
  const npmCmd = path.join(path.dirname(process.execPath), 'npm.cmd');
  const npmCliJs = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (fs.existsSync(npmCliJs)) {
    return { command: process.execPath, prefixArgs: [npmCliJs] };
  }
  const direct = resolveDirectExecutableFromShim(npmCmd);
  if (direct) return direct;
  return { command: 'npm', prefixArgs: [] };
}

test('Item 1a: session-start and OpenCode bootstrap inject resolved absolute STACKPOWERS_CLI for external repos', (t) => {
  const extRepo = makeTempDir(t, 'sp-v0311-ext-');
  const expectedCli = path.resolve(REPO_ROOT, 'bin', 'sp.mjs');

  const claudeOut = execFileSync(process.execPath, [SESSION_HOOK], {
    cwd: extRepo,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, AGY_PLUGIN_ROOT: '' },
    encoding: 'utf8',
  });
  const claudeCtx = JSON.parse(claudeOut).hookSpecificOutput?.additionalContext || '';
  assert.ok(claudeCtx.includes(`STACKPOWERS_CLI=${expectedCli}`), `Missing STACKPOWERS_CLI in Claude bootstrap: ${claudeCtx.slice(0, 300)}`);
  assert.ok(claudeCtx.includes(`node "${expectedCli}"`), 'Claude bootstrap should include quoted absolute CLI invocation guidance');

  const agyOut = execFileSync(process.execPath, [SESSION_HOOK, '--agy'], {
    cwd: extRepo,
    env: { ...process.env, AGY_PLUGIN_ROOT: REPO_ROOT },
    encoding: 'utf8',
  });
  const agyCtx = JSON.parse(agyOut).injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(agyCtx.includes(`STACKPOWERS_CLI=${expectedCli}`), 'Missing STACKPOWERS_CLI in Antigravity bootstrap');

  const cliMatch = claudeCtx.match(/^STACKPOWERS_CLI=(.+)$/m);
  assert.ok(cliMatch && path.isAbsolute(cliMatch[1].trim()));
  const invokedFromExternal = spawnSync(process.execPath, [cliMatch[1].trim(), 'doctor', '--repo', extRepo, '--json'], {
    cwd: extRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(invokedFromExternal.status, 0, invokedFromExternal.stderr);
  assert.equal(JSON.parse(invokedFromExternal.stdout).ok, true);

  for (const mapping of [V1_MAPPING, V2_MAPPING]) {
    const ocBootstrap = getBootstrapContent(mapping);
    assert.ok(ocBootstrap && ocBootstrap.startsWith(BOOTSTRAP_MARKER));
    assert.ok(ocBootstrap.includes(`STACKPOWERS_CLI=${expectedCli}`), 'OpenCode bootstrap must inject STACKPOWERS_CLI');
  }
});

test('Item 1b: OpenCode V1 and V2 PreToolUse hooks surface advisory warnings in warn mode instead of swallowing them', async (t) => {
  const repoDir = makeTempDir(t, 'sp-v0311-oc-warn-');
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'oc-warn-contract',
      revision: 1,
      endpoint: 'implement-and-verify',
      gate_hook_mode: 'warn',
      authority: { allow_write: true, allow_merge: false, owner: 'w1' },
    }),
    'utf8',
  );

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  t.after(() => {
    console.warn = origWarn;
  });

  const v1HostLogs = [];
  const v1 = await StackpowersPlugin({
    directory: repoDir,
    client: {
      app: {
        log: async (entry) => v1HostLogs.push(entry),
      },
    },
  });
  const v1Output = { args: { command: 'git push origin main' } };
  const v1Res = await v1['tool.execute.before']({ tool: 'bash' }, v1Output);
  assert.match(v1Res?.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.match(v1Output.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.ok(warnings.some((w) => /\[Stackpowers Gate Warning\]/.test(w)), 'V1 warn must call console.warn');
  assert.ok(v1HostLogs.some((l) => l.level === 'warn' && /\[Stackpowers Gate Warning\]/.test(l.message)));

  warnings.length = 0;
  const v2HostLogs = [];
  let v2Before = null;
  await openCodePlugin.setup({
    directory: repoDir,
    log: {
      warn: async (msg) => v2HostLogs.push(msg),
    },
    skill: { transform: async () => {} },
    session: { hook: async () => {} },
    tool: {
      hook: async (name, fn) => {
        if (name === 'execute.before') v2Before = fn;
      },
    },
  });
  assert.equal(typeof v2Before, 'function');
  const v2Event = { tool: 'shell', input: { command: 'gh pr merge 7' } };
  const v2Res = await v2Before(v2Event);
  assert.match(v2Res?.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.match(v2Event.warning || '', /\[Stackpowers Gate Warning\]/);
  assert.ok(warnings.some((w) => /\[Stackpowers Gate Warning\]/.test(w)), 'V2 warn must call console.warn');
  assert.ok(v2HostLogs.some((msg) => /\[Stackpowers Gate Warning\]/.test(msg)));
});

test('Item 1c: sp init and sp doctor onboard external polyglot repos idempotently and report unified health', (t) => {
  const extRepo = makeTempDir(t, 'sp-v0311-init-');
  fs.writeFileSync(
    path.join(extRepo, 'package.json'),
    JSON.stringify({ name: 'poly-app', workspaces: ['packages/*'], devDependencies: { typescript: '^5.0.0' } }),
    'utf8',
  );
  fs.writeFileSync(path.join(extRepo, 'pyproject.toml'), '[project]\nname = "poly-py"\n', 'utf8');
  fs.writeFileSync(path.join(extRepo, 'go.mod'), 'module example.com/poly\n\ngo 1.22\n', 'utf8');
  fs.writeFileSync(path.join(extRepo, 'Cargo.toml'), '[package]\nname = "poly-rs"\n', 'utf8');
  fs.writeFileSync(path.join(extRepo, '.gitignore'), 'node_modules/', 'utf8');

  // Dry-run does not mutate disk
  const dry = runSp(['init', '--repo', extRepo, '--dry-run', '--json'], { cwd: extRepo });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.json?.ok, true);
  assert.equal(dry.json?.dry_run, true);
  assert.equal(dry.json?.gitignore_status, 'would-append');
  assert.equal(fs.existsSync(path.join(extRepo, '.stackpowers')), false);
  assert.equal(fs.readFileSync(path.join(extRepo, '.gitignore'), 'utf8'), 'node_modules/');
  assert.deepEqual(dry.json?.detected_stacks, ['go', 'javascript', 'python', 'rust', 'typescript']);
  assert.equal(dry.json?.is_monorepo, true);

  // First real init creates .stackpowers/runs and appends .stackpowers/runs/ cleanly
  const first = runSp(['init', '--repo', extRepo, '--json'], { cwd: extRepo });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.json?.ok, true);
  assert.equal(first.json?.ready, true);
  assert.equal(first.json?.stackpowers_created, true);
  assert.equal(first.json?.gitignore_updated, true);
  assert.equal(first.json?.gitignore_status, 'appended');
  assert.equal(first.json?.cli_path, path.resolve(SP_CLI));
  assert.equal(fs.existsSync(path.join(extRepo, '.stackpowers', 'runs')), true);
  const giAfterFirst = fs.readFileSync(path.join(extRepo, '.gitignore'), 'utf8');
  assert.equal(giAfterFirst, 'node_modules/\n.stackpowers/runs/\n');

  // Repeat init is idempotent
  const second = runSp(['init', '--repo', extRepo, '--json'], { cwd: extRepo });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.json?.stackpowers_created, false);
  assert.equal(second.json?.gitignore_updated, false);
  assert.equal(second.json?.gitignore_status, 'already-present');
  assert.equal(fs.readFileSync(path.join(extRepo, '.gitignore'), 'utf8'), giAfterFirst);

  // sp doctor returns unified health with honest E10 host status
  const doc = runSp(['doctor', '--repo', extRepo, '--json'], { cwd: extRepo });
  assert.equal(doc.status, 0, doc.stderr);
  assert.equal(doc.json?.ok, true);
  assert.equal(doc.json?.node?.ok, true);
  assert.equal(doc.json?.cli?.path, path.resolve(SP_CLI));
  assert.equal(doc.json?.cli?.exists, true);
  assert.equal(doc.json?.repo?.has_stackpowers_dir, true);
  assert.deepEqual(doc.json?.repo?.detected_stacks, ['go', 'javascript', 'python', 'rust', 'typescript']);
  assert.equal(doc.json?.hooks?.all_present_and_valid, true);
  assert.equal(doc.json?.hosts?.opencode?.status, 'unverified-live');
  assert.equal(doc.json?.hosts?.cursor?.status, 'unsupported');

  // Help subcommands work cleanly
  const initHelp = runSp(['init', '--help', '--json']);
  assert.equal(initHelp.status, 0);
  assert.match(initHelp.json?.usage || '', /init \[--repo/);
  const docHelp = runSp(['doctor', '--help', '--json']);
  assert.equal(docHelp.status, 0);
  assert.match(docHelp.json?.usage || '', /doctor \[--repo/);
});

test('Item 1d: package.json files whitelist shrinks npm pack under 1MB without tests, fixtures, evals, or dist', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.ok(Array.isArray(pkg.files) && pkg.files.length >= 15, 'package.json must declare explicit files whitelist');
  assert.equal(pkg.scripts['test:unit'], 'node tools/run-ci-tests.mjs --suite unit --no-skip-host-bin');

  const npm = resolveNpmCli();
  const proc = spawnSync(npm.command, [...npm.prefixArgs, 'pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(proc.status, 0, proc.stderr || proc.stdout);
  const packed = JSON.parse(proc.stdout)[0];
  assert.ok(packed && Array.isArray(packed.files), 'Expected npm pack --dry-run --json array');
  assert.ok(packed.size < 1024 * 1024, `Expected packed tarball < 1MB, got ${packed.size} bytes`);
  // WP-600-01 + v1.0.2 + v1.2.0 modular splits stay well under the < 360 packed-file cap (< 768 KiB).
  assert.ok(packed.entryCount < 360, `Expected < 360 packed files, got ${packed.entryCount}`);

  const paths = packed.files.map((f) => f.path);
  for (const forbiddenPrefix of [
    'tests/',
    'fixtures/',
    'evals/',
    'dist/',
    'planning/',
    '.github/',
    'registry/',
    'tools/lib/release/',
    'tools/lib/eval/',
  ]) {
    assert.equal(
      paths.some((p) => p.startsWith(forbiddenPrefix)),
      false,
      `npm pack must exclude ${forbiddenPrefix}`,
    );
  }
  for (const forbiddenFile of [
    'tools/package-release.mjs',
    'tools/run-ci-tests.mjs',
    'tools/archive-release.mjs',
    'tools/lib/eval-runner.mjs',
    'tools/lib/prose-ablation.mjs',
    'tools/lib/pilot-harness.mjs',
  ]) {
    assert.equal(paths.includes(forbiddenFile), false, `npm pack must exclude dev/eval script: ${forbiddenFile}`);
  }
  for (const required of [
    'bin/sp.mjs',
    'hooks/session-start.mjs',
    'hooks/gate-hook.mjs',
    'hooks/hooks.json',
    'hooks/codex-hooks.json',
    'hooks.json',
    'plugin.json',
    'skills/using-stackpowers/SKILL.md',
  ]) {
    assert.equal(paths.includes(required), true, `npm pack missing runtime file: ${required}`);
  }
});

test('Item 2: Cursor bundle strips source frontmatter into one clean .mdc header and verifier rejects nested frontmatter', (t) => {
  const outDir = makeTempDir(t, 'sp-v0311-cursor-');
  const res = spawnSync(process.execPath, [PACKAGER_CLI, '--out', outDir, '--host', 'cursor', '--verify-hosts', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.hosts?.cursor?.liveValidation?.ok, true);

  const cursorDir = path.join(outDir, 'hosts', 'cursor');
  const mdcPath = path.join(cursorDir, '.cursor', 'rules', 'stackpowers.mdc');
  const mdcText = fs.readFileSync(mdcPath, 'utf8');
  assert.equal(verifyCursorMdcFrontmatter(mdcText).ok, true);
  assert.equal(mdcText.includes('trigger: always_on'), false, 'Source rules/stackpowers.md frontmatter must be stripped');
  const m = mdcText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert.ok(m, 'Expected single leading YAML frontmatter block');
  assert.match(m[1], /\balwaysApply:\s*true\b/);
  assert.doesNotMatch(m[2].trimStart(), /^---/, 'Body after frontmatter must not start with nested ---');
  assert.match(m[2].trimStart(), /^# Stackpowers Core Rules/);

  // Negative controls: double frontmatter rejected by both verifyCursorMdcFrontmatter and validateBundle
  const doubleFrontmatter = [
    '---',
    'description: test',
    'alwaysApply: true',
    '---',
    '',
    '---',
    'trigger: always_on',
    '---',
    '',
    '# Rules',
  ].join('\n');
  assert.equal(verifyCursorMdcFrontmatter(doubleFrontmatter).ok, false);

  fs.writeFileSync(mdcPath, doubleFrontmatter, 'utf8');
  const val = validateBundle({ rootDir: cursorDir, strict: true });
  assert.equal(val.valid, false);
  assert.ok(val.errors.some((e) => e.code === 'CURSOR_MDC_FRONTMATTER'));
});

test('Item 3: Claude PowerShell matcher, Codex PLUGIN_ROOT fallback safety, and Antigravity hooks.json stderr diagnostics', (t) => {
  // 1. Claude Code PreToolUse matcher includes PowerShell
  const claudeHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8'));
  const claudeMatcher = new RegExp(claudeHooks.hooks.PreToolUse[0].matcher);
  assert.equal(claudeMatcher.test('PowerShell'), true);
  assert.equal(claudeMatcher.test('Bash'), true);
  assert.equal(claudeMatcher.test('Edit'), true);
  assert.equal(claudeMatcher.test('mcp__fs__apply_edits'), true);

  // 2. Codex hooks do not crash when PLUGIN_ROOT is unset; emit stderr diagnostic and {}
  const codexHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8'));
  const isolatedHome = makeTempDir(t, 'sp-v0311-codex-home-');
  for (const eventName of ['PreToolUse', 'Stop']) {
    const cmd = codexHooks.hooks[eventName][0].hooks[0].command;
    const proc = spawnSync(cmd, {
      shell: true,
      cwd: isolatedHome,
      encoding: 'utf8',
      input: '{}',
      env: minimalIsolatedEnv(isolatedHome),
    });
    assert.equal(proc.status, 0, `${eventName} crashed without PLUGIN_ROOT: ${proc.stderr}`);
    assert.deepEqual(JSON.parse(proc.stdout), {});
    assert.match(proc.stderr, /\[stackpowers\] codex hook/i);
  }

  // Codex fallback resolves CODEX_PLUGIN_ROOT when PLUGIN_ROOT is empty and enforces active contract
  const workDir = makeTempDir(t, 'sp-v0311-codex-ws-');
  fs.mkdirSync(path.join(workDir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'ro', endpoint: 'review', active: true }),
    'utf8',
  );
  const codexFallbackProc = spawnSync(codexHooks.hooks.PreToolUse[0].hooks[0].command, {
    shell: true,
    cwd: workDir,
    encoding: 'utf8',
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      cwd: workDir,
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' },
    }),
    env: minimalIsolatedEnv(isolatedHome, { PLUGIN_ROOT: '', CODEX_PLUGIN_ROOT: REPO_ROOT }),
  });
  assert.equal(codexFallbackProc.status, 0, codexFallbackProc.stderr);
  assert.equal(codexFallbackProc.stderr, '');
  assert.equal(JSON.parse(codexFallbackProc.stdout).hookSpecificOutput?.permissionDecision, 'deny');

  // 3. Antigravity root hooks.json emits explicit stderr diagnostics on missing plugin AND import error
  const agyHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
  const agyCommands = [
    ['SessionStart', agyHooks.SessionStart[0].command, {}],
    ['PreToolUse', agyHooks.PreToolUse[0].hooks[0].command, { decision: 'allow' }],
    ['Stop', agyHooks.Stop[0].command, { decision: 'allow' }],
  ];
  for (const [ev, cmd, expectedStdout] of agyCommands) {
    const m = cmd.match(/^node -e "(.*)"$/);
    assert.ok(m, `Expected node -e command for ${ev}`);
    const script = m[1].replace(/\\"/g, '"');
    const miss = spawnSync(process.execPath, ['-e', script], {
      cwd: isolatedHome,
      encoding: 'utf8',
      env: minimalIsolatedEnv(isolatedHome),
    });
    assert.equal(miss.status, 0);
    assert.deepEqual(JSON.parse(miss.stdout), expectedStdout);
    assert.match(miss.stderr, new RegExp(`\\[stackpowers\\] agy ${ev} hook: plugin not found`));
  }

  // Import error inside AGY_PLUGIN_ROOT must emit explicit stderr diagnostic (never silent)
  const brokenPlugin = makeTempDir(t, 'sp-v0311-agy-broken-');
  fs.mkdirSync(path.join(brokenPlugin, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(brokenPlugin, 'plugin.json'), '{"name":"stackpowers"}', 'utf8');
  fs.writeFileSync(path.join(brokenPlugin, 'hooks', 'gate-hook.mjs'), 'export const broken = (((;\n', 'utf8');
  const preCmd = agyHooks.PreToolUse[0].hooks[0].command;
  const preScript = preCmd.match(/^node -e "(.*)"$/)[1].replace(/\\"/g, '"');
  const importErr = spawnSync(process.execPath, ['-e', preScript], {
    cwd: isolatedHome,
    encoding: 'utf8',
    env: minimalIsolatedEnv(isolatedHome, { AGY_PLUGIN_ROOT: brokenPlugin }),
  });
  assert.equal(importErr.status, 0);
  assert.deepEqual(JSON.parse(importErr.stdout), { decision: 'allow' });
  assert.match(importErr.stderr, /\[stackpowers\] agy PreToolUse hook error:/);
});

test('Item 4: zero cmd.exe spawns in trigger-probe/package-release/live-host-runner, direct shim unwrap, and polyglot E28 context', (t) => {
  for (const rel of ['tools/lib/trigger/probe.mjs', 'tools/package-release.mjs', 'evals/live-host-runner.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /['"]cmd\.exe['"]/, `${rel} must not spawn cmd.exe`);
  }

  // Direct Windows .cmd -> Node .mjs shim unwrapping in probeHostVersion & resolveDirectExecutableFromShim
  const shimDir = makeTempDir(t, 'sp-v0311-shim-');
  const targetJs = path.join(shimDir, 'fake-tool.mjs');
  fs.writeFileSync(targetJs, "console.log('fake-cli 4.5.6');\n", 'utf8');
  if (process.platform === 'win32') {
    const shimCmd = path.join(shimDir, 'fake-tool.cmd');
    fs.writeFileSync(shimCmd, `@ECHO off\r\n"%_prog%" "%dp0%\\fake-tool.mjs" %*\r\n`, 'utf8');
    const unwrapped = resolveDirectExecutableFromShim(shimCmd);
    assert.equal(unwrapped?.command, process.execPath);
    assert.deepEqual(unwrapped?.prefixArgs, [targetJs]);
    assert.equal(probeHostVersion(shimCmd), '4.5.6');
  } else {
    assert.equal(probeHostVersion(process.execPath).split('.').length >= 3, true);
  }

  // Polyglot repo context detection (Python, Go, Rust, Monorepo) preserving E28 scaling
  const pyDbRepo = makeTempDir(t, 'sp-v0311-py-db-');
  fs.writeFileSync(
    path.join(pyDbRepo, 'pyproject.toml'),
    '[project]\nname = "svc"\ndependencies = ["fastapi>=0.110", "sqlalchemy>=2.0", "pyjwt>=2.8"]\n',
    'utf8',
  );
  const pyDbPre = routePreflight({ prompt: 'Add a search bar for users', repoDir: pyDbRepo });
  assert.equal(pyDbPre.repo_context.hasPyproject, true);
  assert.ok(pyDbPre.repo_context.ecosystems.includes('python'));
  assert.ok(pyDbPre.repo_context.signals.includes('database'));
  assert.ok(pyDbPre.repo_context.signals.includes('api-or-ui'));
  assert.ok(pyDbPre.repo_context.signals.includes('access-control'));
  assert.equal(pyDbPre.rigor, 'engineered');

  const pyPlainRepo = makeTempDir(t, 'sp-v0311-py-plain-');
  fs.writeFileSync(path.join(pyPlainRepo, 'pyproject.toml'), '[project]\nname = "cli-helper"\n', 'utf8');
  const pyPlainPre = routePreflight({ prompt: 'Add a search bar for items', repoDir: pyPlainRepo });
  assert.equal(pyPlainPre.repo_context.hasPyproject, true);
  assert.equal(pyPlainPre.repo_context.signals.includes('database'), false);
  assert.equal(pyPlainPre.rigor, 'verified');

  const goDbRepo = makeTempDir(t, 'sp-v0311-go-db-');
  fs.writeFileSync(
    path.join(goDbRepo, 'go.mod'),
    'module example.com/app\n\ngo 1.22\n\nrequire github.com/jackc/pgx/v5 v5.5.0\n',
    'utf8',
  );
  const goDbPre = routePreflight({ prompt: 'Add a search bar for orders', repoDir: goDbRepo });
  assert.equal(goDbPre.repo_context.hasGoMod, true);
  assert.ok(goDbPre.repo_context.ecosystems.includes('go'));
  assert.ok(goDbPre.repo_context.signals.includes('database'));
  assert.equal(goDbPre.rigor, 'engineered');

  const rustWsRepo = makeTempDir(t, 'sp-v0311-rust-ws-');
  fs.writeFileSync(
    path.join(rustWsRepo, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/api"]\n\n[workspace.dependencies]\nsqlx = "0.7"\naxum = "0.7"\n',
    'utf8',
  );
  const rustPre = routePreflight({ prompt: 'Add a search bar for records', repoDir: rustWsRepo });
  assert.equal(rustPre.repo_context.hasCargoToml, true);
  assert.equal(rustPre.repo_context.isMonorepo, true);
  assert.ok(rustPre.repo_context.ecosystems.includes('rust'));
  assert.ok(rustPre.repo_context.signals.includes('database'));
  assert.equal(rustPre.rigor, 'engineered');

  const monoRepo = makeTempDir(t, 'sp-v0311-mono-');
  fs.writeFileSync(path.join(monoRepo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf8');
  fs.mkdirSync(path.join(monoRepo, 'packages', 'catalog'), { recursive: true });
  fs.writeFileSync(
    path.join(monoRepo, 'packages', 'catalog', 'package.json'),
    JSON.stringify({ name: '@mono/catalog', dependencies: { prisma: '^5.0.0' } }),
    'utf8',
  );
  const monoPre = routePreflight({ prompt: 'Add a search bar for products', repoDir: monoRepo });
  assert.equal(monoPre.repo_context.isMonorepo, true);
  assert.ok(monoPre.repo_context.signals.includes('database'));
  assert.equal(monoPre.rigor, 'engineered');
});

test('Item 5: CHANGELOG, UPSTREAM, and adapter docs reflect accurate latency and current host behavior', () => {
  const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const upstream = fs.readFileSync(path.join(REPO_ROOT, 'UPSTREAM.md'), 'utf8');
  assert.match(changelog, /in-process.*<1ms.*0\.2ms/i);
  assert.match(changelog, /~50ms/i);
  assert.match(upstream, /in-process.*<1ms.*0\.2ms/i);
  assert.match(upstream, /~50ms/i);

  const codexDoc = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'codex', 'README.md'), 'utf8');
  assert.doesNotMatch(codexDoc, /where\.exe codex.*available:\s*false/i);
  assert.match(codexDoc, /resolveDirectExecutableFromShim/);

  const cursorDoc = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'cursor', 'README.md'), 'utf8');
  assert.doesNotMatch(cursorDoc, /No Cursor plugin manifest packaged/i);
  assert.match(cursorDoc, /unverified-live/);

  const matrixDoc = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'MATRIX.md'), 'utf8');
  assert.doesNotMatch(matrixDoc, /CLI unavailable \(opencode-cli\.exe missing\)/i);
  assert.doesNotMatch(matrixDoc, /opencode --version` fails locally/i);
  assert.match(matrixDoc, /OpenCode.*unverified-live/i);
});

test('OpenCode V2: shell workdir enforces contract and setup deduplicates per location until disposed', async (t) => {
  const outerDir = makeTempDir(t, 'sp-oc-v2-outer-');
  const repoDir = makeTempDir(t, 'sp-oc-v2-repo-');
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract.json'),
    JSON.stringify({ id: 'oc-ro-workdir', endpoint: 'review', active: true }),
    'utf8',
  );

  let beforeHook = null;
  let hookRegisterCount = 0;
  const registeredSkills = [];
  const makeCtx = () => ({
    location: { directory: outerDir },
    skill: {
      transform: async (fn) =>
        fn({
          get: (id) => registeredSkills.find((s) => s.id === id),
          add: (s) => registeredSkills.push(s),
        }),
    },
    session: {
      hook: async () => {
        hookRegisterCount++;
      },
    },
    tool: {
      hook: async (name, fn) => {
        if (name === 'execute.before') beforeHook = fn;
      },
    },
  });

  const cleanup1 = await openCodePlugin.setup(makeCtx());
  const firstCount = hookRegisterCount;
  assert.equal(firstCount, 3);
  assert.equal(typeof beforeHook, 'function');

  // Duplicate setup for the same location is a no-op until cleanup1 runs
  const cleanup2 = await openCodePlugin.setup(makeCtx());
  assert.equal(hookRegisterCount, firstCount);
  assert.equal(typeof cleanup2, 'function');

  // OpenCode V2 shell tool uses `workdir` to target another repo
  await assert.rejects(
    () => beforeHook({ tool: 'shell', input: { command: 'git commit -m test', workdir: repoDir } }),
    /E15.*read-only/i,
  );

  // Disposing allows re-registration on hot reload without duplicating existing skills
  cleanup1();
  const prevSkillCount = registeredSkills.length;
  const cleanup3 = await openCodePlugin.setup(makeCtx());
  t.after(() => cleanup3?.());
  assert.equal(hookRegisterCount, firstCount * 2);
  assert.equal(registeredSkills.length, prevSkillCount);
});
