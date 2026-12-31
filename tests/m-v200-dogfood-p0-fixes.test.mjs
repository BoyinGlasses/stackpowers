import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { isExemptStatePath } from '../tools/lib/diff-core.mjs';
import { isIgnorableUntrackedStateLine, probeRepoCleanliness } from '../tools/lib/evidence/git-digest.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { diagnoseTrace } from '../tools/lib/trace/diagnose.mjs';
import { runVerifier, runVerifierAsync } from '../tools/lib/verifier/execution.mjs';
import { scaffoldVerifier } from '../tools/lib/verifier/scaffold.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(t, prefix);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@stackpowers.local']);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: initial commit']);
  return dir;
}

function normPath(p) {
  const n = path.normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function runSp(args, cwd = process.cwd()) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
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

test('P0-1a: sp init --detect writes to .git/info/exclude (normal & linked worktree) without dirtying tracked .gitignore', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-init-', {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'demo-app', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'tests/app.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  });

  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(initRes.json?.ok, true);
  assert.equal(initRes.json?.gitignore_updated, true);
  assert.equal(normPath(initRes.json?.gitignore_path), normPath(path.join(repo, '.git', 'info', 'exclude')));
  assert.equal(fs.readFileSync(path.join(repo, '.gitignore'), 'utf8'), 'node_modules/\n');
  assert.match(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'), /\.stackpowers\/runs\//);
  assert.equal(git(repo, ['diff', '--', '.gitignore']), '');

  // Repeat init is idempotent
  const initRes2 = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes2.status, 0, initRes2.stdout + initRes2.stderr);
  assert.equal(initRes2.json?.gitignore_updated, false);
  assert.equal(initRes2.json?.gitignore_status, 'already-present');

  // Linked worktree resolves commondir and uses main .git/info/exclude without dirtying .gitignore
  const wtParent = makeTempDir(t, 'sp-dogfood-wt-');
  const wtDir = path.join(wtParent, 'linked');
  git(repo, ['worktree', 'add', '-b', 'feat/wt', wtDir]);
  t.after(() => {
    try {
      git(repo, ['worktree', 'remove', '--force', wtDir]);
    } catch {
      // ignore cleanup error
    }
  });
  // Reset exclude to prove linked worktree writes to main commondir/info/exclude
  const excludeFile = path.join(repo, '.git', 'info', 'exclude');
  fs.writeFileSync(excludeFile, '# clean\n', 'utf8');
  const wtInit = runSp(['init', '--repo', wtDir, '--json'], wtDir);
  assert.equal(wtInit.status, 0, wtInit.stdout + wtInit.stderr);
  assert.equal(wtInit.json?.gitignore_updated, true);
  assert.equal(normPath(wtInit.json?.gitignore_path), normPath(excludeFile));
  assert.match(fs.readFileSync(excludeFile, 'utf8'), /\.stackpowers\/runs\//);
  assert.equal(git(wtDir, ['diff', '--', '.gitignore']), '');
});

test('P0-1b: untracked .stackpowers/verify/** and verifiers/** never cause false E07 or E09 while backdoor scripts stay blocked', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-verifiers-', {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ name: 'demo-app', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/app.mjs': 'export const add = (a, b) => a + b;\n',
    'tests/app.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  });

  // 1. init --detect + verify scaffold produce untracked verifiers without dirtying cleanliness
  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const scRes = runSp(['verify', 'scaffold', '--surface', 'cli', '--id', 'smoke-cli', '--repo', repo, '--json'], repo);
  assert.equal(scRes.status, 0, scRes.stdout + scRes.stderr);

  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/verify/node.mjs', repo), true);
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/verifiers/smoke-cli.mjs', repo), true);
  assert.equal(isIgnorableUntrackedStateLine('?? .stackpowers/backdoor.mjs', repo), false);
  assert.equal(isIgnorableUntrackedStateLine(' M .stackpowers/verify/node.mjs', repo), false);
  assert.equal(probeRepoCleanliness(repo).dirty, false);

  const writableContract = { endpoint: 'implement-and-verify', authority: { allow_write: true } };
  assert.equal(isExemptStatePath('.stackpowers/verify/node.mjs', writableContract), true);
  assert.equal(isExemptStatePath('.stackpowers/verifiers/smoke-cli.mjs', writableContract), true);
  assert.equal(isExemptStatePath('.stackpowers/backdoor.mjs', writableContract), false);
  assert.equal(isExemptStatePath('.stackpowers/runs/evil.mjs', writableContract), false);

  // 2. Full contract -> verify run -> scope review -> gate evaluate loop passes cleanly
  const contractInit = runSp([
    'contract', 'init',
    '--prompt', 'Verify app addition',
    '--route', 'bug-fix',
    '--allow-paths', 'src/**',
    '--driver', 'node .stackpowers/verifiers/smoke-cli.mjs',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(contractInit.status, 0, contractInit.stdout + contractInit.stderr);

  const verRes = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', '.stackpowers/contract.json',
    '--driver', '.stackpowers/verifiers/smoke-cli.mjs',
    '--negative-control', '.stackpowers/verifiers/smoke-cli.neg.json',
    '--out', '.stackpowers/runs/dogfood/receipt.json',
    '--json',
  ], repo);
  assert.equal(verRes.status, 0, verRes.stdout + verRes.stderr);
  assert.equal(verRes.json?.verdict, 'PASS');
  assert.equal(verRes.json?.receipt?.artifact?.kind, 'git-commit');

  const scopeRes = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(scopeRes.status, 0, scopeRes.stdout + scopeRes.stderr);
  assert.equal(scopeRes.json?.verdict, 'PASS');
  assert.deepEqual(scopeRes.json?.extra, []);

  const gateRes = runSp([
    'gate', 'evaluate',
    '--contract', '.stackpowers/contract.json',
    '--receipt', '.stackpowers/runs/dogfood/receipt.json',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(gateRes.status, 0, gateRes.stdout + gateRes.stderr);
  assert.equal(gateRes.json?.verdict, 'PASS');
});

test('P0-1c: read-only review contract exempts newly saved contract.json and pre-contract PR commits while catching unauthorized writes', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-ro-', {
    'src/auth.mjs': 'export const check = (u) => Boolean(u);\n',
  });
  git(repo, ['checkout', '-b', 'feat/auth-pr']);
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = (u) => Boolean(u && u.id);\n', 'utf8');
  git(repo, ['add', 'src/auth.mjs']);
  git(repo, ['commit', '-m', 'feat: require user id']);

  const roInit = runSp([
    'contract', 'init',
    '--prompt', 'Review auth PR changes',
    '--endpoint', 'review',
    '--save-readonly',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(roInit.status, 0, roInit.stdout + roInit.stderr);
  const roContractPath = path.join(repo, '.stackpowers', 'contract.json');
  assert.equal(fs.existsSync(roContractPath), true);

  // 1. Default sp scope review under --save-readonly passes (untracked contract.json is exempt)
  const defaultScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(defaultScope.status, 0, defaultScope.stdout + defaultScope.stderr);
  assert.equal(defaultScope.json?.verdict, 'PASS');
  assert.deepEqual(defaultScope.json?.contradictions, []);

  // 2. Inspecting pre-contract PR range (--base main --head HEAD where HEAD === base_sha) does NOT trigger E15
  const prScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(prScope.status, 0, prScope.stdout + prScope.stderr);
  assert.equal(prScope.json?.verdict, 'PASS');
  assert.deepEqual(prScope.json?.contradictions, []);
  assert.ok(prScope.json?.changed_files?.includes('src/auth.mjs'));

  // 3. Negative control A: uncommitted working-tree product edit STILL violates E15 even with --base main --head HEAD
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = () => true;\n', 'utf8');
  const dirtyPrScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(dirtyPrScope.status, 1, dirtyPrScope.stdout + dirtyPrScope.stderr);
  assert.ok(dirtyPrScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
  git(repo, ['checkout', '--', 'src/auth.mjs']);

  // 4. Negative control B: unauthorized state file write under read-only contract STILL violates E15
  const notesPath = path.join(repo, '.stackpowers', 'notes.json');
  fs.writeFileSync(notesPath, '{"rogue":true}\n', 'utf8');
  const notesScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(notesScope.status, 1, notesScope.stdout + notesScope.stderr);
  assert.ok(notesScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
  fs.rmSync(notesPath, { force: true });

  // 5. Negative control C: commit made AFTER contract.base_sha STILL violates E15 with --base main --head HEAD
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = (u) => Boolean(u && u.id && u.role);\n', 'utf8');
  git(repo, ['add', 'src/auth.mjs']);
  git(repo, ['commit', '-m', 'feat: post-contract edit']);
  const postContractScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(postContractScope.status, 1, postContractScope.stdout + postContractScope.stderr);
  assert.ok(postContractScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // 6. Negative control D: tracked modification of .stackpowers/contract.json is NOT exempt under read-only contract
  const roContract = JSON.parse(fs.readFileSync(roContractPath, 'utf8'));
  assert.equal(isExemptStatePath('.stackpowers/contract.json', roContract, { status: 'added', tracked: false }), true);
  assert.equal(isExemptStatePath('.stackpowers/contract.json', roContract, { status: 'modified', tracked: true }), false);
  const tamperedDiff = [
    'diff --git a/.stackpowers/contract.json b/.stackpowers/contract.json',
    '--- a/.stackpowers/contract.json',
    '+++ b/.stackpowers/contract.json',
    '@@ -1 +1 @@',
    '-{"endpoint":"review"}',
    '+{"endpoint":"merged"}',
  ].join('\n');
  const tamperScope = reviewScope({ contract: roContract, diffText: tamperedDiff });
  assert.equal(tamperScope.verdict, 'FAIL');
  assert.ok(tamperScope.contradictions.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
});

test('P0-1d: read-only review contract after sp init --detect exempts untracked starter verifiers while blocking tracked tampering and product edits', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-ro-init-', {
    'package.json': JSON.stringify({ name: 'ro-init-demo', type: 'module', scripts: { test: 'node --test' } }, null, 2),
    'src/auth.mjs': 'export const check = (u) => Boolean(u);\n',
  });
  git(repo, ['checkout', '-b', 'feat/auth-review']);
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = (u) => Boolean(u && u.id);\n', 'utf8');
  git(repo, ['add', 'src/auth.mjs']);
  git(repo, ['commit', '-m', 'feat: check user id']);

  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  assert.equal(fs.existsSync(path.join(repo, '.stackpowers', 'verify', 'node.mjs')), true);

  const roInit = runSp([
    'contract', 'init',
    '--prompt', 'Review auth PR',
    '--endpoint', 'review',
    '--save-readonly',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(roInit.status, 0, roInit.stdout + roInit.stderr);

  // 1. Default sp scope review passes with untracked .stackpowers/verify/node.mjs
  const defaultScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(defaultScope.status, 0, defaultScope.stdout + defaultScope.stderr);
  assert.equal(defaultScope.json?.verdict, 'PASS');
  assert.deepEqual(defaultScope.json?.contradictions, []);
  assert.deepEqual(defaultScope.json?.extra, []);

  // 2. --base main --head HEAD PR review passes with untracked .stackpowers/verify/node.mjs
  const prScope = runSp([
    'scope', 'review',
    '--contract', '.stackpowers/contract.json',
    '--base', 'main',
    '--head', 'HEAD',
    '--repo', repo,
    '--json',
  ], repo);
  assert.equal(prScope.status, 0, prScope.stdout + prScope.stderr);
  assert.equal(prScope.json?.verdict, 'PASS');
  assert.deepEqual(prScope.json?.contradictions, []);
  assert.deepEqual(prScope.json?.extra, []);

  // 3. Unit & negative control: tracked modification to verifier is NOT exempt under read-only contract
  const roContract = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'contract.json'), 'utf8'));
  assert.equal(isExemptStatePath('.stackpowers/verify/node.mjs', roContract, { status: 'added', tracked: false }), true);
  assert.equal(isExemptStatePath('.stackpowers/verifiers/custom.mjs', roContract, { status: 'added', tracked: false }), true);
  assert.equal(isExemptStatePath('.stackpowers/verify/node.mjs', roContract, { status: 'modified', tracked: true }), false);
  const verifierTamperDiff = [
    'diff --git a/.stackpowers/verify/node.mjs b/.stackpowers/verify/node.mjs',
    '--- a/.stackpowers/verify/node.mjs',
    '+++ b/.stackpowers/verify/node.mjs',
    '@@ -1 +1 @@',
    '-process.exit(1);',
    '+process.exit(0);',
  ].join('\n');
  const tamperRes = reviewScope({ contract: roContract, diffText: verifierTamperDiff });
  assert.equal(tamperRes.verdict, 'FAIL');
  assert.ok(tamperRes.contradictions.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // 4. Negative control: uncommitted product edit STILL fails E15
  fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), 'export const check = () => true;\n', 'utf8');
  const dirtyScope = runSp(['scope', 'review', '--contract', '.stackpowers/contract.json', '--repo', repo, '--json'], repo);
  assert.equal(dirtyScope.status, 1, dirtyScope.stdout + dirtyScope.stderr);
  assert.ok(dirtyScope.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
});

test('P0-2: sp verify run --repo <dir> --out <relPath> resolves relative --out against --repo from external cwd', async (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-out-', {
    'verify/ok.mjs': "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'ok' }) + '\\n');\n",
  });
  const outsideCwd = makeTempDir(t, 'sp-dogfood-outside-cwd-');
  const contractInit = runSp([
    'contract', 'init',
    '--prompt', 'Verify external out resolution',
    '--route', 'bug-fix',
    '--allow-paths', 'src/**',
    '--driver', 'verify/ok.mjs',
    '--repo', repo,
    '--json',
  ], outsideCwd);
  assert.equal(contractInit.status, 0, contractInit.stdout + contractInit.stderr);

  const relOut = '.stackpowers/runs/ext-out/receipt.json';
  const verCli = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/ok.mjs',
    '--out', relOut,
    '--json',
  ], outsideCwd);
  assert.equal(verCli.status, 0, verCli.stdout + verCli.stderr);
  assert.equal(verCli.json?.verdict, 'PASS');
  const expectedAbs = path.join(repo, relOut);
  assert.equal(normPath(verCli.json?.receipt_path), normPath(expectedAbs));
  assert.equal(fs.existsSync(expectedAbs), true);
  assert.equal(fs.existsSync(path.join(outsideCwd, relOut)), false);

  // Direct JS runVerifier & runVerifierAsync also resolve relative outPath against repoDir
  const relOutSync = '.stackpowers/runs/js-sync/receipt.json';
  const prevCwd = process.cwd();
  process.chdir(outsideCwd);
  try {
    const dryRes = runVerifier({ repoDir: repo, driverPath: 'verify/ok.mjs', outPath: relOutSync, dryRun: true });
    assert.equal(dryRes.ok, true, JSON.stringify(dryRes));
    assert.equal(normPath(dryRes.would_write), normPath(path.join(repo, relOutSync)));

    const syncRes = runVerifier({ repoDir: repo, driverPath: 'verify/ok.mjs', outPath: relOutSync });
    assert.equal(syncRes.ok, true, JSON.stringify(syncRes));
    assert.equal(fs.existsSync(path.join(repo, relOutSync)), true);

    const relOutAsync = '.stackpowers/runs/js-async/receipt.json';
    const asyncRes = await runVerifierAsync({ repoDir: repo, driverPath: 'verify/ok.mjs', outPath: relOutAsync });
    assert.equal(asyncRes.ok, true, JSON.stringify(asyncRes));
    assert.equal(fs.existsSync(path.join(repo, relOutAsync)), true);
  } finally {
    process.chdir(prevCwd);
  }

  // Negative control: relative escape outside .stackpowers/ STILL fails E33_OUT_PATH_FORBIDDEN
  const badOut = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/ok.mjs',
    '--out', 'README.md',
    '--json',
  ], outsideCwd);
  assert.equal(badOut.status, 2, badOut.stdout + badOut.stderr);
  assert.equal(badOut.json?.code, 'E33_OUT_PATH_FORBIDDEN');
});

test('P0-3: verify_run records non-zero wall-clock duration_ms in both sync and async paths for sp trace diagnose', async (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-dur-', {
    'verify/slow.mjs': [
      'const end = Date.now() + 35;',
      'while (Date.now() < end) {}',
      "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'slept 35ms' }) + '\\n');",
      '',
    ].join('\n'),
  });

  const syncRes = runVerifier({ repoDir: repo, driverPath: 'verify/slow.mjs' });
  assert.equal(syncRes.ok, true, JSON.stringify(syncRes));

  const asyncRes = await runVerifierAsync({ repoDir: repo, driverPath: 'verify/slow.mjs' });
  assert.equal(asyncRes.ok, true, JSON.stringify(asyncRes));

  const diag = diagnoseTrace({ repoDir: repo });
  assert.equal(diag.ok, true, JSON.stringify(diag));
  assert.equal(diag.verifier_bottlenecks.by_type.verify_run.count, 2);
  assert.ok(diag.verifier_bottlenecks.p50_ms >= 15, `Expected p50_ms >= 15, got ${diag.verifier_bottlenecks.p50_ms}`);
  assert.ok(diag.verifier_bottlenecks.p95_ms >= 15, `Expected p95_ms >= 15, got ${diag.verifier_bottlenecks.p95_ms}`);
  assert.ok(diag.verifier_bottlenecks.max_ms >= 15, `Expected max_ms >= 15, got ${diag.verifier_bottlenecks.max_ms}`);
});

test('P0-4: starter & scaffolded npm drivers emit zero Node DEP0190 warnings and UI scaffold watches index.html', (t) => {
  const repo = initGitRepo(t, 'sp-dogfood-dep0190-', {
    'package.json': JSON.stringify({
      name: 'dep0190-demo',
      type: 'module',
      scripts: { test: 'node -e "process.exit(0)"' },
    }, null, 2),
    'index.html': '<!doctype html><html><body><h1>Demo</h1></body></html>\n',
  });

  const initRes = runSp(['init', '--detect', '--repo', repo, '--json'], repo);
  assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);
  const starterDriver = path.join(repo, '.stackpowers', 'verify', 'node.mjs');
  const starterProc = spawnSync(process.execPath, [starterDriver], { cwd: repo, encoding: 'utf8' });
  assert.equal(starterProc.status, 0, starterProc.stdout + starterProc.stderr);
  assert.doesNotMatch(starterProc.stderr, /DEP0190|DeprecationWarning/i);
  assert.equal(JSON.parse(starterProc.stdout.trim()).verdict, 'PASS');

  const cliScaffold = scaffoldVerifier({
    repoDir: repo,
    surface: 'cli',
    id: 'smoke-cli',
  });
  assert.equal(cliScaffold.ok, true, JSON.stringify(cliScaffold));
  const cliProc = spawnSync(process.execPath, [cliScaffold.driver_abs_path], { cwd: repo, encoding: 'utf8' });
  assert.equal(cliProc.status, 0, cliProc.stdout + cliProc.stderr);
  assert.doesNotMatch(cliProc.stderr, /DEP0190|DeprecationWarning/i);
  assert.equal(JSON.parse(cliProc.stdout.trim()).verdict, 'PASS');

  const uiScaffold = scaffoldVerifier({
    repoDir: repo,
    surface: 'ui',
    id: 'home-ui',
    updateFeatureMap: true,
  });
  assert.equal(uiScaffold.ok, true, JSON.stringify(uiScaffold));
  const fm = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'feature-map.json'), 'utf8'));
  assert.ok(fm.features[0].watched_paths.includes('index.html'), JSON.stringify(fm.features[0].watched_paths));

  const scaffoldProc = spawnSync(process.execPath, [uiScaffold.driver_abs_path], { cwd: repo, encoding: 'utf8' });
  assert.equal(scaffoldProc.status, 2, scaffoldProc.stdout + scaffoldProc.stderr);
  assert.doesNotMatch(scaffoldProc.stderr, /DEP0190|DeprecationWarning/i);
  const uiOut = JSON.parse(scaffoldProc.stdout.trim());
  assert.equal(uiOut.verdict, 'BLOCKED');
  assert.equal(uiOut.code, 'E10_UI_RUNNER_UNAVAILABLE');
});
