import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { canonicalizePath, stripNtfsStreamSuffix } from '../hooks/lib/worktree-ctx.mjs';
import { analyzeShellCommands, unescapeRefPath } from '../hooks/lib/shell-analyzer.mjs';
import { extractCommandSubstitutions, GIT_MUTATING_SUBCOMMANDS } from '../hooks/lib/shell-tokens.mjs';

function makeTempDir(t, prefix = 'sp-v113-shell-') {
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
    id: 'v113-shell',
    revision: 1,
    intent: 'v1.1.3 NTFS ADS, PowerShell, and git command hardening',
    goal: 'verify shell fencing and path canonicalization',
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
    id: 'v113-ro',
    revision: 1,
    intent: 'read only review',
    goal: 'read only review',
    endpoint: 'review',
    authority: 'read-only',
    ...overrides,
  };
}

function makeRepo(t, contract = makeContract(), { files = {}, dotEnvContent = 'SECRET=topsecret\n' } = {}) {
  const dir = makeTempDir(t, 'sp-v113-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'guide.md'), '# guide\n', 'utf8');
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
    input: { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const callTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const reasonOf = (res) =>
  String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');

const isDenied = (res, re = null) => {
  const denied =
    res?.hookSpecificOutput?.permissionDecision === 'deny' ||
    res?.decision === 'deny' ||
    res?.decision === 'block' ||
    res?.blocked === true;
  return denied && (!re || re.test(reasonOf(res)));
};

const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision &&
  res?.decision !== 'deny' &&
  res?.decision !== 'block' &&
  res?.blocked !== true;

// ---------------------------------------------------------------------------
// 1. NTFS Alternate Data Streams (ADS)
// ---------------------------------------------------------------------------

test('ADS-1: stripNtfsStreamSuffix strips ADS suffixes while preserving drive letters and UNC paths', () => {
  assert.equal(stripNtfsStreamSuffix('.env::$DATA'), '.env');
  assert.equal(stripNtfsStreamSuffix('src/cert.pem::$DATA'), 'src/cert.pem');
  assert.equal(stripNtfsStreamSuffix('src/cert.pem:hidden:$DATA'), 'src/cert.pem');
  assert.equal(stripNtfsStreamSuffix('.stackpowers/contract.json:alt'), '.stackpowers/contract.json');
  assert.equal(stripNtfsStreamSuffix('C:\\repo\\.env::$DATA'), 'C:\\repo\\.env');
  assert.equal(stripNtfsStreamSuffix('C:/repo/src/cert.pem:stream:$DATA'), 'C:/repo/src/cert.pem');
  assert.equal(stripNtfsStreamSuffix('C:\\'), 'C:\\');
  assert.equal(stripNtfsStreamSuffix('C:'), 'C:');
  assert.equal(stripNtfsStreamSuffix('\\\\server\\share\\repo\\.env::$DATA'), '\\\\server\\share\\repo\\.env');
  assert.equal(stripNtfsStreamSuffix('\\\\?\\C:\\repo\\.env::$DATA'), '\\\\?\\C:\\repo\\.env');
  assert.equal(stripNtfsStreamSuffix('src/app.mjs'), 'src/app.mjs');
});

test('ADS-2: canonicalizePath resolves ADS paths for both existing and ENOENT targets', (t) => {
  const dir = makeRepo(t, makeContract());
  const canonEnv = canonicalizePath(path.join(dir, '.env'));
  assert.equal(canonicalizePath(path.join(dir, '.env::$DATA')), canonEnv);
  assert.equal(canonicalizePath(path.join(dir, '.env:stream:$DATA')), canonEnv);

  const canonCert = canonicalizePath(path.join(dir, 'src', 'cert.pem'));
  assert.equal(canonicalizePath(path.join(dir, 'src', 'cert.pem::$DATA')), canonCert);
  assert.equal(canonicalizePath(path.join(dir, 'missing', 'cert.pem::$DATA')), canonicalizePath(path.join(dir, 'missing', 'cert.pem')));

  const canonContract = canonicalizePath(path.join(dir, '.stackpowers', 'contract.json'));
  assert.equal(canonicalizePath(path.join(dir, '.stackpowers', 'contract.json::$DATA')), canonContract);
});

test('ADS-3: PreToolUse fences NTFS ADS bypass attempts for E33 secrets, E33 contract tamper, and E09 scope', async (t) => {
  const dir = makeRepo(t, makeContract());

  assert.ok(isDenied(await callTool(dir, 'Read', { file_path: '.env::$DATA' }), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callTool(dir, 'Read', { file_path: 'src/cert.pem::$DATA' }), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callTool(dir, 'Write', { file_path: '.stackpowers/contract.json::$DATA', content: '{}' }), /E33.*CONTRACT_TAMPER/i));
  assert.ok(isDenied(await callTool(dir, 'Write', { file_path: 'docs/out.md::$DATA', content: 'x' }), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'cat .env::$DATA'), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callBash(dir, 'echo x > .stackpowers/contract.json::$DATA'), /E33.*CONTRACT_TAMPER/i));
  assert.ok(isAllowed(await callTool(dir, 'Write', { file_path: 'src/ok.mjs', content: 'export const x = 1;\n' })));
});

// ---------------------------------------------------------------------------
// 2. PowerShell Backticks, Cmdlets, Aliases & Parameter Prefix Flags
// ---------------------------------------------------------------------------

test('PS-BACKTICK-1: extractCommandSubstitutions preserves PowerShell backtick escapes while keeping POSIX substitutions', () => {
  const ps1 = extractCommandSubstitutions('Remove-Item .stackpowers/`c`ontract.json');
  assert.equal(ps1.text, 'Remove-Item .stackpowers/`c`ontract.json');
  assert.deepEqual(ps1.inner, []);

  const ps2 = extractCommandSubstitutions('Get-Content `.env');
  assert.equal(ps2.text, 'Get-Content `.env');
  assert.deepEqual(ps2.inner, []);

  const ps3 = extractCommandSubstitutions('Get-Content .`e`n`v');
  assert.equal(ps3.text, 'Get-Content .`e`n`v');
  assert.deepEqual(ps3.inner, []);

  const ps4 = extractCommandSubstitutions('Get-Content `.env; Get-Content `.npmrc');
  assert.equal(ps4.text, 'Get-Content `.env; Get-Content `.npmrc');
  assert.deepEqual(ps4.inner, []);

  const ps5 = extractCommandSubstitutions('Remove-Item -`Path .stackpowers/`contract.json');
  assert.equal(ps5.text, 'Remove-Item -`Path .stackpowers/`contract.json');
  assert.deepEqual(ps5.inner, []);

  // Genuine POSIX command substitutions remain extracted
  const posix1 = extractCommandSubstitutions('echo `cat .env`');
  assert.equal(posix1.text, 'echo _');
  assert.deepEqual(posix1.inner, ['cat .env']);

  const posix2 = extractCommandSubstitutions('echo "`git rev-parse HEAD`"');
  assert.equal(posix2.text, 'echo "_"');
  assert.deepEqual(posix2.inner, ['git rev-parse HEAD']);

  const posix3 = extractCommandSubstitutions('x=`whoami`');
  assert.equal(posix3.text, 'x=_');
  assert.deepEqual(posix3.inner, ['whoami']);
});

test('PS-BACKTICK-2: unescapeRefPath unescapes PowerShell backticks and PreToolUse blocks backtick-obfuscated attacks', async (t) => {
  assert.equal(unescapeRefPath('.stackpowers/`c`ontract.json'), '.stackpowers/contract.json');
  assert.equal(unescapeRefPath('`.env'), '.env');
  assert.equal(unescapeRefPath('.`e`n`v'), '.env');
  assert.equal(unescapeRefPath('C:\\repo\\.stackpowers\\`c`ontract.json'), 'C:\\repo\\.stackpowers\\contract.json');

  const dir = makeRepo(t, makeContract());
  assert.ok(isDenied(await callBash(dir, 'Remove-Item .stackpowers/`c`ontract.json'), /E33.*CONTRACT_TAMPER/i));
  assert.ok(isDenied(await callBash(dir, 'Get-Content `.env'), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callBash(dir, 'Get-Content .`e`n`v'), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callBash(dir, 'pwsh -Command "Remove-Item .stackpowers/`c`ontract.json"'), /E33.*CONTRACT_TAMPER/i));
  // Genuine POSIX backtick command substitution still blocked
  assert.ok(isDenied(await callBash(dir, 'echo `cat .env`'), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callBash(dir, 'echo `rm .stackpowers/contract.json`'), /E33.*CONTRACT_TAMPER/i));
});

test('PS-ALIAS-1: PowerShell write, destructive, copy, and read aliases are fenced under E33, E09, and E15', async (t) => {
  const dir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  // Destructive & write aliases against contract
  for (const cmd of [
    'ri .stackpowers/contract.json',
    'ac .stackpowers/contract.json hi',
    'clc .stackpowers/contract.json',
    'ni .stackpowers/contract.json',
    'sc .stackpowers/contract.json "{}"',
    'mi .stackpowers/contract.json docs/moved.json',
    'rni .stackpowers/contract.json contract2.json',
    'cpi src/app.mjs .stackpowers/contract.json',
  ]) {
    assert.ok(isDenied(await callBash(dir, cmd), /E33.*CONTRACT_TAMPER/i), `Expected E33 CONTRACT_TAMPER for: ${cmd}`);
  }

  // Write aliases under read-only contract -> E15
  for (const cmd of [
    'ri src/app.mjs',
    'ac src/app.mjs hi',
    'clc src/app.mjs',
    'ni src/new.mjs',
    'sc src/app.mjs hi',
    'mi src/app.mjs src/app2.mjs',
    'rni src/app.mjs app2.mjs',
    'cpi src/app.mjs src/copy.mjs',
    'Tee-Object src/out.txt',
    'Expand-Archive a.zip -Dest src/out',
    'Compress-Archive -Pa src/app.mjs -Dest src/a.zip',
  ]) {
    assert.ok(isDenied(await callBash(roDir, cmd), /E15/i), `Expected E15 for: ${cmd}`);
  }

  // Read aliases against .env -> E33 SECRET_PATH
  for (const cmd of [
    'gc .env',
    'cat .env',
    'sls SECRET .env',
    'Get-Content .env',
  ]) {
    assert.ok(isDenied(await callBash(dir, cmd), /E33.*SECRET_PATH/i), `Expected E33 SECRET_PATH for: ${cmd}`);
  }

  // Copy alias source vs destination scope (cpi src -> dst)
  assert.ok(isAllowed(await callBash(dir, 'cpi docs/guide.md src/copied.md')));
  assert.ok(isDenied(await callBash(dir, 'cpi src/app.mjs docs/copied.mjs'), /E09/i));
});

test('PS-NET-ARCHIVE-1: Invoke-WebRequest/iwr/Invoke-RestMethod/irm, Expand-Archive, Compress-Archive, and Tee-Object targets are fenced', async (t) => {
  const dir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  // Network -OutFile / -OutF* write targets
  for (const cmd of [
    'Invoke-WebRequest https://example.com/x -OutFile docs/out.txt',
    'iwr https://example.com/x -OutF docs/out.txt',
    'Invoke-RestMethod https://example.com/x -OutFi:docs/out.txt',
    'irm https://example.com/x -OutFile:docs/out.txt',
  ]) {
    assert.ok(isDenied(await callBash(dir, cmd), /E09/i), `Expected E09 for: ${cmd}`);
    assert.ok(isDenied(await callBash(roDir, cmd), /E15/i), `Expected E15 for: ${cmd}`);
  }
  assert.ok(isDenied(await callBash(dir, 'iwr https://example.com/x -OutF .stackpowers/contract.json'), /E33.*CONTRACT_TAMPER/i));
  assert.ok(isAllowed(await callBash(dir, 'iwr https://example.com/x -OutF src/downloaded.txt')));
  assert.ok(isAllowed(await callBash(roDir, 'iwr https://example.com/api/health')));

  // Expand-Archive -> archiveExtract write to -Dest* or '.'
  assert.ok(isDenied(await callBash(dir, 'Expand-Archive a.zip'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'Expand-Archive -Pa a.zip -Dest docs'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'Expand-Archive -Lit:a.zip -DestPath:docs'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'Expand-Archive -Pa .env -Dest src/out'), /E33.*SECRET_PATH/i));
  assert.ok(isAllowed(await callBash(dir, 'Expand-Archive -Pa a.zip -Dest src/out')));

  // Compress-Archive -> -Path/-Lit* read, -Dest* write
  assert.ok(isDenied(await callBash(dir, 'Compress-Archive -Pa .env -Dest src/out.zip'), /E33.*SECRET_PATH/i));
  assert.ok(isDenied(await callBash(dir, 'Compress-Archive -Lit:src/app.mjs -Dest:docs/out.zip'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'Compress-Archive -Pa src/app.mjs -Dest .stackpowers/contract.json'), /E33.*CONTRACT_TAMPER/i));
  assert.ok(isAllowed(await callBash(dir, 'Compress-Archive -Pa src/app.mjs -Dest src/out.zip')));

  // Tee-Object -> -FilePath/-Fi* or positional write
  assert.ok(isDenied(await callBash(dir, 'echo hi | Tee-Object -Fi .stackpowers/contract.json'), /E33.*CONTRACT_TAMPER/i));
  assert.ok(isDenied(await callBash(dir, 'echo hi | Tee-Object -FilePath:docs/out.txt'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'echo hi | Tee-Object docs/out.txt'), /E09/i));
  assert.ok(isAllowed(await callBash(dir, 'echo hi | Tee-Object -Fi src/out.txt')));
});

test('PS-PREFIX-1: PowerShell parameter prefix abbreviations (-pa*, -lit*, -dest*, -outf*, -fi*) work in space and colon forms', async (t) => {
  const dir = makeRepo(t, makeContract());

  for (const cmd of [
    'Remove-Item -Pa .stackpowers/contract.json',
    'Remove-Item -Pat:.stackpowers/contract.json',
    'Remove-Item -Lit .stackpowers/contract.json',
    'Remove-Item -Literal:.stackpowers/contract.json',
    'Out-File -Fi .stackpowers/contract.json',
    'Out-File -FileP:.stackpowers/contract.json',
    'Copy-Item -Pa src/app.mjs -Dest .stackpowers/contract.json',
    'cpi -Dest:.stackpowers/contract.json -Pa:src/app.mjs',
  ]) {
    assert.ok(isDenied(await callBash(dir, cmd), /E33.*CONTRACT_TAMPER/i), `Expected E33 CONTRACT_TAMPER for: ${cmd}`);
  }

  for (const cmd of [
    'Get-Content -Pa .env',
    'gc -Lit:.env',
    'sls -Pa .env SECRET',
    'sls -Lit:.env -Pattern SECRET',
  ]) {
    assert.ok(isDenied(await callBash(dir, cmd), /E33.*SECRET_PATH/i), `Expected E33 SECRET_PATH for: ${cmd}`);
  }

  // Copy-Item with -Pa/-Dest stays allowed when dest is in src/**
  assert.ok(isAllowed(await callBash(dir, 'Copy-Item -Pa docs/guide.md -Dest src/guide.md')));
  assert.ok(isAllowed(await callBash(dir, 'cpi -Lit:docs/guide.md -Dest:src/guide.md')));
});

test('PS-PREFIX-2: Set-Location / sl honors -pa* and -lit* prefix flags for directory hops', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  const outside = makeTempDir(t, 'sp-v113-outside-');
  const relHop = path.relative(outside, dir);
  const res1 = await callBash(outside, `Set-Location -Pa "${relHop}"; rm src/app.mjs`);
  assert.ok(isDenied(res1, /E15/i), `Expected E15 via Set-Location -Pa: ${JSON.stringify(res1)}`);
  const res2 = await callBash(outside, `sl -Lit:"${relHop}"; rm src/app.mjs`);
  assert.ok(isDenied(res2, /E15/i), `Expected E15 via sl -Lit:: ${JSON.stringify(res2)}`);
});

// ---------------------------------------------------------------------------
// 3. Git Config & Subcommand Hardening
// ---------------------------------------------------------------------------

test('GIT-CONFIG-1: dangerous git -c / -c<k>=<v> / --config-env overrides emit .git/config write ref and hasShellMutation', async (t) => {
  const dir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());
  const expectedConfig = path.resolve(dir, '.git', 'config');

  const dangerousCases = [
    ['git -c core.fsmonitor=evil.sh status', 'core.fsmonitor'],
    ['git -ccore.fsMonitor=evil.sh status', 'core.fsmonitor'],
    ['git -c diff.external=/tmp/x diff', 'diff.external'],
    ['git -c core.sshCommand="sh -c evil" fetch', 'core.sshcommand'],
    ['git -c core.hooksPath=/tmp/hooks status', 'core.hookspath'],
    ['git -c core.askPass=/tmp/ask status', 'core.askpass'],
    ['git -c credential.helper=!evil status', 'credential.helper'],
    ['git -c alias.st="!rm -rf ." st', 'alias.st'],
    ['git -c filter.lfs.clean=evil status', 'filter.lfs.clean'],
    ['git -c protocol.ext.allow=always fetch', 'protocol.ext.allow'],
    ['git --config-env=core.sshCommand=EVIL_SSH fetch', 'core.sshcommand'],
    ['git --config-env core.hooksPath=EVIL_HOOKS status', 'core.hookspath'],
  ];

  for (const [cmd, expectedKey] of dangerousCases) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: dir }]);
    assert.equal(analyzed.hasShellMutation, true, `Expected hasShellMutation for: ${cmd}`);
    const ref = analyzed.fileRefs.find((r) => r.gitDangerousConfig === expectedKey);
    assert.ok(ref, `Expected gitDangerousConfig=${expectedKey} ref for: ${cmd}, got ${JSON.stringify(analyzed.fileRefs)}`);
    assert.equal(ref.write, true);
    assert.equal(ref.path, expectedConfig);

    assert.ok(isDenied(await callBash(roDir, cmd), /E33\/E15 \(GIT_DANGEROUS_CONFIG\)/i), `Expected E33/E15 (GIT_DANGEROUS_CONFIG) under RO for: ${cmd}`);
    assert.ok(isDenied(await callBash(dir, cmd), /E33\/E15 \(GIT_DANGEROUS_CONFIG\)/i), `Expected E33/E15 (GIT_DANGEROUS_CONFIG) under scoped contract for: ${cmd}`);
  }

  // Safe config override stays unflagged
  const safe = analyzeShellCommands([{ command: 'git -c core.pager=cat -c user.name=Test log', cwd: dir }]);
  assert.equal(safe.hasShellMutation, false);
  assert.equal(safe.fileRefs.some((r) => r.gitDangerousConfig), false);
});

test('GIT-SUBCMD-1: expanded GIT_MUTATING_SUBCOMMANDS and git init anti-shadow ref', async (t) => {
  for (const sub of ['init', 'clone', 'notes', 'fast-import', 'checkout-index', 'am', 'cherry-pick', 'revert', 'rebase', 'worktree']) {
    assert.equal(GIT_MUTATING_SUBCOMMANDS.has(sub), true, `Missing ${sub} in GIT_MUTATING_SUBCOMMANDS`);
  }

  const dir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  // git init emits gitInitShadow ref for target dir
  const initSub = analyzeShellCommands([{ command: 'git init nested/sub', cwd: dir }]);
  assert.equal(initSub.hasShellMutation, true);
  const subRef = initSub.fileRefs.find((r) => r.gitInitShadow === true);
  assert.ok(subRef, `Expected gitInitShadow ref: ${JSON.stringify(initSub.fileRefs)}`);
  assert.equal(subRef.write, true);
  assert.equal(subRef.path, path.resolve(dir, 'nested/sub'));

  const initBare = analyzeShellCommands([{ command: 'git init -b main', cwd: dir }]);
  const bareRef = initBare.fileRefs.find((r) => r.gitInitShadow === true);
  assert.ok(bareRef);
  assert.equal(bareRef.path, path.resolve(dir));

  // Mutating subcommands blocked under RO
  for (const cmd of [
    'git init sub',
    'git clone https://example.com/repo.git sub',
    'git notes add -m hello',
    'git fast-import',
    'git checkout-index -a',
    'git am patch.mbox',
    'git cherry-pick HEAD',
    'git revert HEAD',
    'git rebase main',
    'git worktree add ../wt2',
  ]) {
    assert.ok(isDenied(await callBash(roDir, cmd), /E15/i), `Expected E15 for: ${cmd}`);
  }
});

test('GIT-ROOT-DOT-1: git restore . and git checkout -- . mark archiveExtract so E09 blocks repo-wide overwrite', async (t) => {
  const dir = makeRepo(t, makeContract());

  for (const cmd of ['git restore .', 'git checkout -- .', 'git checkout .']) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: dir }]);
    assert.ok(
      analyzed.fileRefs.some((r) => r.write && r.archiveExtract && r.path === path.resolve(dir)),
      `Expected archiveExtract write ref at gitCwd for ${cmd}: ${JSON.stringify(analyzed.fileRefs)}`,
    );
    assert.ok(isDenied(await callBash(dir, cmd), /E09/i), `Expected E09 for: ${cmd}`);
  }

  // Narrow in-scope restore/checkout stays allowed
  assert.ok(isAllowed(await callBash(dir, 'git restore src/app.mjs')));
  assert.ok(isAllowed(await callBash(dir, 'git checkout -- src/app.mjs')));
});

test('GIT-PATHSPEC-APPLY-CLEAN-1: --pathspec-from-file, git apply patch parsing, and git clean fallback are enforced', async (t) => {
  const dir = makeRepo(t, makeContract(), {
    files: {
      'src/ok-paths.txt': 'src/app.mjs\n',
      'src/bad-paths.txt': 'src/app.mjs\ndocs/guide.md\n',
      'src/tamper-paths.txt': '.stackpowers/contract.json\n',
      'src/ok.patch': '--- a/src/app.mjs\n+++ b/src/app.mjs\n@@ -1 +1 @@\n-export const ok = 1;\n+export const ok = 2;\n',
      'src/bad.patch': '--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -1 +1 @@\n-# guide\n+# hacked\n',
      'src/tamper.patch': '--- a/.stackpowers/contract.json\n+++ b/.stackpowers/contract.json\n@@ -1 +1 @@\n-{}\n+{}\n',
    },
  });

  // --pathspec-from-file readable local file
  assert.ok(isAllowed(await callBash(dir, 'git restore --pathspec-from-file=src/ok-paths.txt')));
  assert.ok(isDenied(await callBash(dir, 'git restore --pathspec-from-file=src/bad-paths.txt'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'git checkout --pathspec-from-file src/tamper-paths.txt'), /E33.*CONTRACT_TAMPER/i));
  // --pathspec-from-file unreadable or stdin -> archiveExtract fallback -> E09
  assert.ok(isDenied(await callBash(dir, 'git restore --pathspec-from-file=-'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'git restore --pathspec-from-file=missing.txt'), /E09/i));

  // git apply readable patch file
  assert.ok(isAllowed(await callBash(dir, 'git apply src/ok.patch')));
  assert.ok(isDenied(await callBash(dir, 'git apply src/bad.patch'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'git apply src/tamper.patch'), /E33.*CONTRACT_TAMPER/i));
  // git apply unreadable or stdin -> archiveExtract fallback -> E09
  assert.ok(isDenied(await callBash(dir, 'git apply missing.patch'), /E09/i));
  assert.ok(isDenied(await callBash(dir, 'git apply'), /E09/i));
  // git apply --check stays allowed
  assert.ok(isAllowed(await callBash(dir, 'git apply --check src/bad.patch')));

  // git clean with no narrow targets -> archiveExtract destructive fallback -> E09
  const cleanWide = analyzeShellCommands([{ command: 'git clean -fd', cwd: dir }]);
  assert.ok(
    cleanWide.fileRefs.some((r) => r.write && r.destructive && r.archiveExtract && r.path === path.resolve(dir)),
    `Expected destructive archiveExtract ref for git clean -fd: ${JSON.stringify(cleanWide.fileRefs)}`,
  );
  assert.ok(isDenied(await callBash(dir, 'git clean -fd'), /E09/i));
  assert.ok(isAllowed(await callBash(dir, 'git clean -n')));
  assert.ok(isAllowed(await callBash(dir, 'git clean --dry-run -fd')));
});

test('GIT-MERGE-E13-1: git pull and git merge --continue emit merge actions blocked as E13', async (t) => {
  const dir = makeRepo(t, makeContract());

  for (const cmd of ['git pull', 'git pull origin main', 'git pull --rebase origin main', 'git merge --continue']) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: dir }]);
    assert.equal(analyzed.hasShellMutation, true, `Expected hasShellMutation for: ${cmd}`);
    const mergeAct = analyzed.actions.find((a) => a.kind === 'merge' && a.source === 'git');
    assert.ok(mergeAct, `Expected git merge action for ${cmd}: ${JSON.stringify(analyzed.actions)}`);
    assert.equal(mergeAct.dir, path.resolve(dir));
    assert.ok(Array.isArray(mergeAct.refs));

    assert.ok(isDenied(await callBash(dir, cmd), /E13/i), `Expected E13 deny for: ${cmd}`);
  }

  // Merge abort/quit remain unflagged
  for (const cmd of ['git merge --abort', 'git merge --quit']) {
    const analyzed = analyzeShellCommands([{ command: cmd, cwd: dir }]);
    assert.equal(analyzed.actions.length, 0, `Expected no actions for: ${cmd}`);
    assert.equal(analyzed.hasShellMutation, false, `Expected non-mutating for: ${cmd}`);
  }
});
