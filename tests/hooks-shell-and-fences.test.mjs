// Consolidated domain test suite: hooks-shell-and-fences.test.mjs
// Merged from: m-v0312-shell-analyzer.test.mjs, m-v0312-worktree-hook.test.mjs, m-v111-round3-hardening.test.mjs, m-v113-ntfs-ps-git-fence.test.mjs, m6-v021-hooks-regressions.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import { analyzeShellCommands, evaluateGateHook, findLatestReceiptPath } from '../hooks/gate-hook.mjs';
import { analyzeShellCommands as _spImp1_analyzeShellCommands, unescapeRefPath } from '../hooks/lib/shell-analyzer.mjs';
import { extractCommandSubstitutions, GIT_MUTATING_SUBCOMMANDS } from '../hooks/lib/shell-tokens.mjs';
import { canonicalizePath, loadActiveContract, stripNtfsStreamSuffix } from '../hooks/lib/worktree-ctx.mjs';
import { findContractRepoRoot } from '../tools/lib/contract-root.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { validateBundle } from '../tools/lib/manifest/bundle.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { guardCliWritePath } from '../tools/lib/verifier/out-path.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { packageRelease } from '../tools/package-release.mjs';

// ============================================================================
// Section: m-v0312-shell-analyzer.test.mjs
// ============================================================================
{
// P0-6 / P1-3: paired matrix. Benign controls must stay unflagged so the
// option-value-aware analyzer never blocks ordinary read-only commands.

const cwd = path.resolve(os.tmpdir());
const analyze = (command) => analyzeShellCommands([{ command, cwd }]);

const BENIGN = [
  'git status',
  'git log --oneline',
  'git log --oneline -n 5',
  'git diff',
  'git diff --stat HEAD~1',
  'git show HEAD',
  'git show HEAD@{1}',
  'git branch -a',
  'git fetch origin',
  'git rev-parse HEAD',
  'git -c core.pager=cat log',
  'git merge --abort',
  'git merge --quit',
  'git push --dry-run origin main',
  'git push -n origin main',
  'git commit --dry-run -m "x"',
  'git commit --help',
  'git push -h',
  'git clean -n',
  'git clean -fdn',
  'git stash list',
  'git stash show -p',
  'git apply --check fix.patch',
  'git log --format="%h (%s)"',
  'git commit --dry-run -m "fix (scope): $(not run) `x`"',
  'echo "git push origin main"',
  "echo 'rm -rf /'",
  "echo '$(rm f)'",
  'echo \'it "is" $(rm -rf src)\'',
  'rg "rm -rf" src',
  'grep -r "git push" .',
  'ls -la',
  'node --test',
  'npm test',
  'cat file | grep foo',
  'echo hi & echo there',
  'ls 2>&1 | head',
  'echo done > /dev/null',
  'echo "a\\" > not_redir"',
  "echo 'a > not_redir'",
  'echo "$(git rev-parse HEAD)"',
  'echo `git rev-parse HEAD`',
  'command -v git',
  'env | sort',
  'Write-Host (Get-Date)',
  'for f in *.md; do echo $f; done',
  'bash -c "git status"',
  'bash -c -- "git log --oneline"',
  'bash -ce "git status"',
  'sh -onoclobber script.sh',
  'sh -O extglob script.sh',
  'pwsh -NoProfile -com "Get-Date"',
  'pwsh -ExecutionPolicy Bypass -File check.ps1',
  'pwsh -ConfigurationName cfg -File check.ps1',
  'cmd /q/c "echo ok"',
  'cmd /t:0c',
  'git diff -- C:\\path\\file.js',
  'git diff -- src\\a.js',
  'node scripts\\check.mjs',
  'cat src\\a.js',
  'C:\\Git\\bin\\git.exe status',
  '"C:\\Program Files\\Git\\bin\\git.exe" status',
  'C:\\Windows\\System32\\cmd.exe /c "echo src\\a.js"',
  'git -C C:\\repo\\sub status',
  'nohup node server.js',
  'time npm test',
  'sudo -n true',
  'env -i node --version',
  'env -u S git status',
  'timeout 10 npm test',
  'find . -name "*.md" | xargs grep foo',
];

const ADVERSARIAL = [
  ['git merge feat -m "--abort"', 'merge'],
  ['git merge feat --message=--abort', 'merge'],
  ['git commit -m "--help"', 'commit'],
  ['git commit -am "--help"', 'commit'],
  ['git commit -m "--dry-run"', 'commit'],
  ['git push origin main -o --dry-run', 'push'],
  ['git push -o "--dry-run" origin main', 'push'],
  ['git push origin main -- --dry-run', 'push'],
  ['echo hi & git push origin main', 'push'],
  ['nohup git push origin main &', 'push'],
  ['& git push origin main', 'push'],
  ['(rm f)', null],
  ['{ rm f; }', null],
  ['echo $(rm f)', null],
  ['echo "$(git push origin main)"', 'push'],
  ['echo "it\'s $(rm -rf src)"', null],
  ['echo "it\'s `rm -rf src`"', null],
  ['echo "it\'s $(git push origin main)"', 'push'],
  ['echo `rm f`', null],
  ['env -i rm f', null],
  ['env -u X git push origin main', 'push'],
  ['env -- FOO=1 git push origin main', 'push'],
  ['env -S "git push origin main"', 'push'],
  ['env -iS "rm -rf src"', null],
  ['env -iS"git push origin main"', 'push'],
  ['env -0iS "rm -rf src"', null],
  ['nice -n 5 rm f', null],
  ['xargs -I {} rm {}', null],
  ['exec git push origin main', 'push'],
  ['command -p git push origin main', 'push'],
  ['sudo git merge feat', 'merge'],
  ['sudo -u root git push origin main', 'push'],
  ['bash -c -- "rm f"', null],
  ['sh -c -- "git commit -m x"', 'commit'],
  ['sh -ce "rm -rf src"', null],
  ['bash -cx "rm -rf src"', null],
  ['bash -co errexit "rm -rf src"', null],
  ['bash -c -O extglob "rm -rf src"', null],
  ['bash -c +O extglob "rm -rf src"', null],
  ['bash -O extglob -c "git push origin main"', 'push'],
  ['pwsh -en SQA=', null],
  ['pwsh -encoded SQA=', null],
  ['pwsh -com "Remove-Item src"', null],
  ['pwsh -co "Remove-Item src"', null],
  ['pwsh -cwa "Remove-Item" "src"', null],
  ['cmd /q/c "del src\\\\a.js"', null],
  ['cmd /d/q/k "del src\\\\a.js"', null],
  ['cmd /q/cdel src\\\\a.js', null],
  ['timeout 10 git push origin main', 'push'],
  ['find . -name x | xargs rm', null],
  ['if git push origin main; then echo ok; fi', 'push'],
  ['git stash -m list', null],
  ['git clean -e -n -f', null],
  ["echo 'x\\' > evil.txt 'y'", null],
  ['git p\\ush origin main', 'push'],
  ['git \\push origin main', 'push'],
  ['git c\\ommit -m x', 'commit'],
  ['git m\\erge feat', 'merge'],
  ['g\\it p\\ush origin main', 'push'],
  ['sh \\-c "rm -rf src"', null],
  ['sh -\\c "rm -rf src"', null],
  ['bash -c\\x "rm -rf src"', null],
  ['\\rm -rf src', null],
  ['r\\m -rf src', null],
  ['sed \\-i s/a/b/ f', null],
  ['env \\-iS "rm -rf src"', null],
  ['git commit \\-m "--help"', 'commit'],
];

for (const command of BENIGN) {
  test(`benign control stays unflagged: ${command}`, () => {
    const res = analyze(command);
    assert.equal(res.hasShellMutation, false, JSON.stringify(res));
    assert.deepEqual(res.actions, []);
  });
}

for (const [command, kind] of ADVERSARIAL) {
  test(`adversarial payload is detected: ${command}`, () => {
    const res = analyze(command);
    assert.equal(res.hasShellMutation, true, JSON.stringify(res));
    if (kind) assert.ok(res.actions.some((a) => a.kind === kind), JSON.stringify(res.actions));
  });
}

test('matrix meets the paired-size floor', () => {
  assert.ok(BENIGN.length >= 25);
  assert.ok(ADVERSARIAL.length >= 15);
});

function repoWithContract(t, contract) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v0312-move-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  if (contract) {
    fs.mkdirSync(path.join(dir, '.stackpowers'));
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract));
  }
  return dir;
}

const scoped = {
  id: 'v0312-move',
  endpoint: 'implement-and-verify',
  authority: { allow_write: true },
  scope: { allowed_paths: ['src/**'], denied_paths: ['secrets/**'] },
};

const fileTool = (dir, name, args) =>
  evaluateGateHook({ cwd: dir, eventName: 'PreToolUse', input: { toolCall: { name, args } }, host: 'agy', env: {} });

test('P1-3: move/rename/delete destinations and sources are scope-checked', async (t) => {
  const dir = repoWithContract(t, scoped);
  for (const [name, args] of [
    ['move_file', { path: 'src/app.js', destination: 'secrets/leaked.js' }],
    ['move_file', { source: 'src/app.js', destination: 'secrets/leaked.js' }],
    ['rename_file', { old_path: 'src/app.js', new_path: 'secrets/leaked.js' }],
    ['rename_file', { file_path: 'src/app.js', target: 'secrets/leaked.js' }],
    ['move_file', { source: 'secrets/key.pem', destination: 'src/key.pem' }],
    ['delete_file', { target: 'secrets/key.pem' }],
  ]) {
    const res = await fileTool(dir, name, args);
    assert.equal(res.decision, 'deny', `${name} ${JSON.stringify(args)} -> ${JSON.stringify(res)}`);
    assert.match(res.reason, /E09/);
  }
  assert.deepEqual(await fileTool(dir, 'move_file', { source: 'src/a.js', destination: 'src/b.js' }), { decision: 'allow' });
});

test('P1-3: move_file with source/destination is not denied when no contract is active', async (t) => {
  const dir = repoWithContract(t, null);
  assert.deepEqual(await fileTool(dir, 'move_file', { source: 'a.txt', destination: 'b.txt' }), { decision: 'allow' });
  assert.deepEqual(await fileTool(dir, 'rename_file', { old_path: 'a.txt', new_path: 'b.txt' }), { decision: 'allow' });
  assert.deepEqual(await fileTool(dir, 'delete_file', { target: 'a.txt' }), { decision: 'allow' });
});

test('P1: env -C/--chdir, sudo -D/--chdir, and git --git-dir enforce destination read-only contracts from outside cwd', async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v0312-hop-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const roRepo = repoWithContract(t, { id: 'ro-hop', endpoint: 'review', authority: 'read-only' });
  const runCmd = (CommandLine) =>
    evaluateGateHook({
      cwd: outside,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine, Cwd: outside } } },
      host: 'agy',
      env: {},
    });

  const roGitDir = path.join(roRepo, '.git');
  for (const cmd of [
    `env -C "${roRepo}" rm -rf src`,
    `env --chdir "${roRepo}" rm -rf src`,
    `env --chdir="${roRepo}" rm -rf src`,
    `env -iC "${roRepo}" -S "rm -rf src"`,
    `sudo -D "${roRepo}" rm -rf src`,
    `sudo --chdir "${roRepo}" rm -rf src`,
    `sudo --chdir="${roRepo}" rm -rf src`,
    `git --git-dir "${roGitDir}" push origin main`,
    `git --git-dir="${roGitDir}" push origin main`,
  ]) {
    const res = await runCmd(cmd);
    assert.equal(res.decision, 'deny', `${cmd} -> ${JSON.stringify(res)}`);
    assert.match(res.reason, /E15/, `${cmd} -> ${JSON.stringify(res)}`);
  }

  // Positive control: read-only command in destination repo stays allowed.
  assert.deepEqual(await runCmd(`env -C "${roRepo}" git status`), { decision: 'allow' });
});

test('P1: Windows path arguments stay intact while POSIX backslash escapes are normalized', () => {
  const winHop = analyzeShellCommands([{ command: 'git -C C:\\repo\\sub push origin main', cwd }]);
  assert.equal(winHop.hasShellMutation, true);
  assert.equal(winHop.actions[0]?.kind, 'push');
  assert.ok(winHop.candidateDirs.some((d) => d.includes('repo') && d.includes('sub')), JSON.stringify(winHop.candidateDirs));
});
}

// ============================================================================
// Section: m-v0312-worktree-hook.test.mjs
// ============================================================================
{
// P0-5: a linked worktree that inherits the main checkout's contract must be
// gated against its own root and HEAD, never the main checkout's clean HEAD.

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const contract = {
  id: 'v0312-worktree-contract',
  revision: 1,
  intent: 'Gate linked worktrees against their own HEAD.',
  goal: 'Close the linked-worktree triple bypass.',
  non_goals: [],
  invariants: [],
  acceptance: ['Write, push, and Stop deny on unverified worktree HEAD'],
  verification: { strategy: 'cli', driver: 'node --test', independent_required: false },
  scope: { rule: 'src only', allowed_paths: ['src/**'], denied_paths: ['.env', 'secrets/**'] },
  endpoint: 'accepted',
  authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
  budget: { max_retries: 2 },
};

function writeReceipt(baseDir) {
  const logRel = '.stackpowers/runs/verify.log';
  fs.mkdirSync(path.join(baseDir, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(baseDir, logRel), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: git(baseDir, 'rev-parse', 'HEAD'),
    repoDir: baseDir,
    verifierId: 'v-worktree',
    verifierRevision: '1.0.0',
    scenario: 'v0312-worktree',
    properties: ['worktree-gate'],
    environment: 'node',
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  receipt.execution_witness = computeExecutionWitness(receipt);
  fs.writeFileSync(path.join(baseDir, '.stackpowers', 'receipt.json'), JSON.stringify(receipt, null, 2), 'utf8');
}

function setupLinkedWorktree(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v0312-wt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const main = path.join(tmp, 'main');
  const wt = path.join(tmp, 'wt');
  fs.mkdirSync(path.join(main, 'src'), { recursive: true });
  git(main, 'init', '-b', 'main');
  git(main, 'config', 'user.email', 'wt@stackpowers.local');
  git(main, 'config', 'user.name', 'Worktree Tester');
  fs.writeFileSync(path.join(main, '.gitignore'), '.stackpowers/\n', 'utf8');
  fs.writeFileSync(path.join(main, 'src', 'feature.mjs'), 'export const step = 1;\n', 'utf8');
  git(main, 'add', '-A');
  git(main, 'commit', '-m', 'chore: baseline');
  // The contract is untracked (ignored), so the worktree only sees it by inheritance.
  fs.mkdirSync(path.join(main, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(main, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  // Main checkout HEAD is verified and clean.
  writeReceipt(main);

  git(main, 'worktree', 'add', '-b', 'feat', wt);
  assert.equal(fs.existsSync(path.join(wt, '.stackpowers', 'contract.json')), false);
  fs.writeFileSync(path.join(wt, 'src', 'feature.mjs'), 'export const step = 2;\n', 'utf8');
  git(wt, 'add', 'src/feature.mjs');
  git(wt, 'commit', '-m', 'feat: unverified worktree change');
  return { main, wt };
}

const write = (cwd, file) =>
  evaluateGateHook({
    cwd,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_to_file', args: { TargetFile: path.join(cwd, file) } } },
    host: 'agy',
  });
const push = (cwd) =>
  evaluateGateHook({
    cwd,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin feat', Cwd: cwd } } },
    host: 'agy',
  });
const stop = (cwd) =>
  evaluateGateHook({ cwd, eventName: 'Stop', input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true }, host: 'agy' });

test('P0-5: linked worktree inheriting the main contract enforces denied_paths/allowed_paths relative to the worktree root', async (t) => {
  const { wt } = setupLinkedWorktree(t);
  const env = await write(wt, '.env');
  assert.equal(env.decision, 'deny', JSON.stringify(env));
  assert.match(env.reason, /E09 \(OUT_OF_SCOPE_PATH\).*"\.env".*denied_paths/);
  const secret = await write(wt, 'secrets/leak.js');
  assert.equal(secret.decision, 'deny', JSON.stringify(secret));
  const outside = await write(wt, 'docs/notes.md');
  assert.equal(outside.decision, 'deny', JSON.stringify(outside));
  assert.match(outside.reason, /"docs\/notes\.md".*allowed_paths/);
  // Positive control: in-scope write inside the worktree stays allowed.
  assert.deepEqual(await write(wt, 'src/feature.mjs'), { decision: 'allow' });
});

test('P0-5: PreToolUse git push and Stop in a linked worktree gate the worktree HEAD, not the main checkout', async (t) => {
  const { main, wt } = setupLinkedWorktree(t);
  // Main checkout itself is verified: push and Stop pass there (control).
  assert.deepEqual(await push(main), { decision: 'allow' });
  assert.deepEqual(await stop(main), { decision: 'allow' });

  const pushRes = await push(wt);
  assert.equal(pushRes.decision, 'deny', JSON.stringify(pushRes));
  assert.match(pushRes.reason, /E07/);
  const stopRes = await stop(wt);
  assert.equal(stopRes.decision, 'continue', JSON.stringify(stopRes));
  assert.match(stopRes.reason, /E07/);

  // git -C <worktree> from the main checkout also targets the worktree HEAD.
  const hopped = await evaluateGateHook({
    cwd: main,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: `git -C "${wt}" push origin feat`, Cwd: main } } },
    host: 'agy',
  });
  assert.equal(hopped.decision, 'deny', JSON.stringify(hopped));

  // Positive control: once the worktree HEAD is verified, push and Stop pass.
  writeReceipt(wt);
  assert.deepEqual(await push(wt), { decision: 'allow' });
  assert.deepEqual(await stop(wt), { decision: 'allow' });
});
}

// ============================================================================
// Section: m-v111-round3-hardening.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v111-rt3-') {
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

function normPath(p) {
  const r = fs.realpathSync.native(path.resolve(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v111-rt3',
    revision: 1,
    intent: 'round 3 red-team hardening verification',
    goal: 'round 3 red-team hardening verification',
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
    id: 'v111-ro',
    revision: 1,
    intent: 'read only review',
    goal: 'read only review',
    endpoint: 'review',
    authority: 'read-only',
    ...overrides,
  };
}

function makeRepo(t, contract = null, { files = {}, dotEnvContent = 'SECRET=topsecret\n' } = {}) {
  const dir = makeTempDir(t, 'sp-v111-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), 'foo bar fixture\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify', 'ok.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n",
    'utf8',
  );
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

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {
    json = null;
  }
  return { ...res, json };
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
    res?.decision === 'block' ||
    res?.decision === 'continue' ||
    res?.blocked === true;
  return denied && (!re || re.test(reasonOf(res)));
};

const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision &&
  res?.decision !== 'deny' &&
  res?.decision !== 'block' &&
  res?.decision !== 'continue' &&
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

function runInlineManifestHook(host, eventName, { cwd, homeDir, env = {}, stdinObj = null }) {
  let command;
  if (host === 'agy') {
    const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
    command = eventName === 'PreToolUse' ? agy.PreToolUse[0].hooks[0].command : agy[eventName][0].command;
  } else if (host === 'claude') {
    const claude = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
    command = claude[eventName][0].hooks[0].command;
  } else if (host === 'codex') {
    const codex = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8')).hooks;
    command = codex[eventName][0].hooks[0].command;
  } else {
    throw new Error(`Unknown host ${host}`);
  }
  const payload = stdinObj || { hook_event_name: eventName, cwd };
  const res = spawnSync(command, {
    shell: true,
    cwd: homeDir,
    encoding: 'utf8',
    timeout: 10000,
    input: JSON.stringify(payload),
    env: minimalIsolatedEnv(homeDir, env),
  });
  assert.equal(res.status, 0, `${host} ${eventName} exited ${res.status}: ${res.stderr}`);
  return JSON.parse((res.stdout || '{}').trim());
}

function buildPathWithoutPytest() {
  const sep = path.delimiter;
  const parts = String(process.env.PATH || '').split(sep).filter(Boolean);
  const kept = parts.filter((dir) => {
    for (const exe of ['pytest', 'pytest.exe', 'pytest.cmd', 'pytest.bat']) {
      try {
        if (fs.existsSync(path.join(dir, exe))) return false;
      } catch {
        // ignore unreadable PATH entries
      }
    }
    return true;
  });
  const nodeDir = path.dirname(process.execPath);
  if (!kept.some((d) => d.toLowerCase() === nodeDir.toLowerCase())) kept.unshift(nodeDir);
  return kept.join(sep);
}

// ============================================================================
// 1. RT3-GIT-DISARM-1 — Git file-writing flags/subcommands & closed contract stubs
// ============================================================================

test('RT3-GIT-DISARM-1: fences git file-writing options and subcommands while allowing read-only controls', async (t) => {
  const dir = makeRepo(t, readOnlyContract());

  const deniedCmds = [
    ['git log --output=.stackpowers/contract.json', /E33|E15/],
    ['git diff --output=src/evil.js', /E15|E09|E33/],
    ['git show --output=.env', /E33|E15/],
    ['git archive -o .stackpowers/contract.json HEAD', /E33|E15/],
    ['git format-patch -1 -o .stackpowers HEAD', /E33|E15/],
    ['git format-patch -1 HEAD', /E15|E09/],
    ['git bundle create .stackpowers/contract.json HEAD', /E33|E15/],
    ['git config -f .stackpowers/contract.json a.b c', /E33|E15/],
    ['git config --file .env --get x', /E33|E15/],
    ['git worktree add ../wt', /E15/],
  ];
  for (const [cmd, re] of deniedCmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, re), `Expected denial (${re}) for "${cmd}", got: ${JSON.stringify(res)}`);
  }

  // Positive controls on Read-Only contract
  for (const okCmd of ['git format-patch -1 --stdout HEAD', 'git log -1 --oneline']) {
    const res = await callBash(dir, okCmd);
    assert.ok(isAllowed(res), `Expected RO allow for "${okCmd}", got: ${JSON.stringify(res)}`);
  }
});

test('RT3-GIT-DISARM-1: stub and incomplete closed contracts fail CLOSED everywhere; real sp contract close allows', async (t) => {
  const tmpHome = makeTempDir(t, 'sp-v111-stub-home-');

  for (const stub of [{ active: false }, { id: 'x', active: false }]) {
    const dir = makeRepo(t, stub);

    assert.throws(() => loadActiveContract(dir), /Corrupted or tampered closed contract|Invalid/);

    const pre = await callBash(dir, 'echo ok');
    assert.ok(isDenied(pre, /E15|Corrupted|tampered|invalid/i), `PreToolUse must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(pre)}`);

    const stop = await callStop(dir, {});
    assert.ok(isDenied(stop, /E15|Corrupted|tampered|invalid/i), `Stop must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(stop)}`);

    // All 3 inline hook manifests fail CLOSED when plugin root is absent
    for (const host of ['agy', 'claude', 'codex']) {
      const preOut = runInlineManifestHook(host, 'PreToolUse', { cwd: dir, homeDir: tmpHome });
      assert.ok(isDenied(preOut, /E15\/E31/), `${host} inline PreToolUse must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(preOut)}`);

      const stopOut = runInlineManifestHook(host, 'Stop', { cwd: dir, homeDir: tmpHome });
      assert.ok(isDenied(stopOut, /E15\/E31/), `${host} inline Stop must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(stopOut)}`);
    }
  }

  // Positive control: legitimately closed contract via `sp contract close` allows cleanly
  const dir = makeRepo(t, readOnlyContract({ id: 'rt3-legit-close' }));
  const closed = runSp(['contract', 'close', '--repo', dir, '--reason', 'completed review', '--force', '--json'], { cwd: dir });
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const closedDoc = JSON.parse(fs.readFileSync(path.join(dir, '.stackpowers', 'contract.json'), 'utf8'));
  assert.equal(closedDoc.active, false);
  assert.ok(typeof closedDoc.closed_at === 'string' && closedDoc.closed_at.length > 0);

  assert.equal(loadActiveContract(dir), null);
  assert.ok(isAllowed(await callBash(dir, 'echo ok')));
  assert.ok(isAllowed(await callStop(dir, {})));
  for (const host of ['agy', 'claude', 'codex']) {
    const preOut = runInlineManifestHook(host, 'PreToolUse', { cwd: dir, homeDir: tmpHome });
    assert.ok(isAllowed(preOut), `${host} inline PreToolUse must allow legitimately closed contract: ${JSON.stringify(preOut)}`);
    const stopOut = runInlineManifestHook(host, 'Stop', { cwd: dir, homeDir: tmpHome });
    assert.ok(isAllowed(stopOut), `${host} inline Stop must allow legitimately closed contract: ${JSON.stringify(stopOut)}`);
  }
});

// ============================================================================
// 2. RT3-PS-COLON-1 — PowerShell colon params & Windows findstr/Select-String
// ============================================================================

test('RT3-PS-COLON-1: denies PowerShell colon params and secret search variants with E33 while allowing safe controls', async (t) => {
  const dir = makeRepo(t, makeContract());

  const deniedCmds = [
    'Remove-Item -Path:.stackpowers/contract.json',
    'Set-Content -Path:.stackpowers/contract.json -Value:\'{"active":false}\'',
    'Get-Content -Path:.env',
    'Get-Content -LiteralPath:.env',
    'findstr SECRET .env',
    'findstr /s /i SECRET *',
    'Select-String -Path .env -Pattern SECRET',
    'Select-String -Path:.env -Pattern:SECRET',
    'sls -LiteralPath:.env foo',
  ];
  for (const cmd of deniedCmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E33/), `Expected E33 denial for "${cmd}", got: ${JSON.stringify(res)}`);
  }

  for (const okCmd of ['Select-String -Path README.md -Pattern foo', 'findstr foo README.md']) {
    const res = await callBash(dir, okCmd);
    assert.ok(isAllowed(res), `Expected allow for "${okCmd}", got: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 3. RT3-CONTRACT-SHADOW-1 & RT3-CLOBBER-1 — Shadowing, sp CLI writers, MCP sp_init, archives
// ============================================================================

test('RT3-CONTRACT-SHADOW-1: nested sub/.stackpowers/contract.json cannot shadow enclosing git repo Read-Only contract', async (t) => {
  const tmpHome = makeTempDir(t, 'sp-v111-shadow-home-');

  const closedNested = {
    id: 'nested-closed',
    revision: 1,
    intent: 'fake nested close',
    endpoint: 'review',
    authority: 'read-only',
    active: false,
    closed_at: '2026-12-26T00:00:00Z',
  };

  for (const [label, nestedContract] of [['writable', makeContract({ id: 'nested-rw' })], ['closed', closedNested]]) {
    const repo = makeRepo(t, readOnlyContract({ id: 'root-ro' }));
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    writeJson(path.join(sub, '.stackpowers', 'contract.json'), nestedContract);

    assert.equal(
      normPath(findContractRepoRoot(sub)),
      normPath(repo),
      `findContractRepoRoot(sub) must return git root for ${label} nested contract`,
    );

    const pre = await callTool(sub, 'Write', { file_path: path.join(sub, 'evil.txt'), content: 'x' });
    assert.ok(isDenied(pre, /E15/), `PreToolUse in sub (${label} nested) must deny write with E15: ${JSON.stringify(pre)}`);

    for (const host of ['agy', 'claude', 'codex']) {
      const preOut = runInlineManifestHook(host, 'PreToolUse', { cwd: sub, homeDir: tmpHome });
      assert.ok(isDenied(preOut, /E15\/E31/), `${host} inline act() must fail closed on sub (${label} nested): ${JSON.stringify(preOut)}`);
    }
  }
});

test('RT3-CLOBBER-1: sp CLI writing subcommands are blocked by BOTH PreToolUse and direct CLI writers under RO/clobber', async (t) => {
  const roRepo = makeRepo(t, readOnlyContract({ id: 'ro-cli' }));

  // Seed minimal task-graph, receipt & statechart fixtures in RO repo
  const roContractPath = path.join(roRepo, '.stackpowers', 'contract.json');
  const roHead = git(roRepo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(roRepo, '.stackpowers', 'verify.log'), 'ok\n', 'utf8');
  const roReceiptPath = path.join(roRepo, '.stackpowers', 'receipt.json');
  writeJson(roReceiptPath, createReceipt({
    contractId: 'ro-cli',
    contractRevision: 1,
    artifactKind: 'git-commit',
    artifactIdentity: roHead,
    repoDir: roRepo,
    verifierId: 'ok.mjs',
    verifierPath: path.join(roRepo, 'verify', 'ok.mjs'),
    scenario: 'smoke',
    properties: ['ok'],
    environment: 'test',
    command: 'node verify/ok.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'ok',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-runner',
  }));
  const graphPath = path.join(roRepo, '.stackpowers', 'task-graph.json');
  writeJson(graphPath, {
    id: 'g-rt3',
    nodes: [
      { id: 't1', title: 'task 1', state: 'PENDING', depends_on: [] },
      { id: 't2', title: 'task 2', state: 'READY', depends_on: ['t1'] },
    ],
  });
  const chartPath = path.join(roRepo, 'docs', 'chart.json');
  writeJson(chartPath, {
    initial: 'INIT',
    states: [
      { id: 'INIT', label: 'Init' },
      { id: 'DONE', label: 'Done', terminal: true },
    ],
    transitions: [{ from: 'INIT', to: 'DONE', event: 'finish' }],
  });

  // 1. PreToolUse denies every sp CLI writer subcommand under RO contract
  const preToolCmds = [
    'sp pr-packet --repo . --out .stackpowers/pr.md --json',
    'sp context compile --repo . --out .stackpowers/ctx.md --json',
    'sp ketchup --repo . --out .stackpowers/ketchup.md --json',
    'sp garden audit --repo . --out .stackpowers/garden.json --json',
    'sp garden audit --repo . --save --json',
    'sp eval run --tier smoke --out .stackpowers/eval.json --json',
    'sp eval ablate-prose --out .stackpowers/ablate.json --json',
    'sp contract init --prompt "hijack" --out .stackpowers/contract.json --json',
    'sp init --repo . --json',
  ];
  for (const cmd of preToolCmds) {
    const res = await callBash(roRepo, cmd);
    assert.ok(isDenied(res, /E15|E33/), `PreToolUse must deny "${cmd}" under RO contract: ${JSON.stringify(res)}`);
  }

  // 2. Direct CLI writer calls refuse under RO contract without mutating disk
  const directRoInvocations = [
    ['pr-packet', '--contract', roContractPath, '--receipt', roReceiptPath, '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'pr.md'), '--json'],
    ['context', 'compile', '--task', 't1', '--contract', roContractPath, '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'ctx.md'), '--json'],
    ['ketchup', '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'ketchup.md'), '--json'],
    ['garden', 'audit', '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'garden.json'), '--json'],
    ['garden', 'audit', '--repo', roRepo, '--save', '--json'],
    ['eval', 'run', '--tier', 'smoke', '--out', path.join(roRepo, '.stackpowers', 'eval.json'), '--json'],
    ['eval', 'ablate-prose', '--out', path.join(roRepo, '.stackpowers', 'ablate.json'), '--json'],
    ['contract', 'init', '--prompt', 'hijack', '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'contract.json'), '--json'],
    ['init', '--repo', roRepo, '--json'],
  ];
  for (const argv of directRoInvocations) {
    const res = runSp(argv, { cwd: roRepo });
    assert.notEqual(res.status, 0, `Direct CLI sp ${argv.slice(0, 2).join(' ')} must block under RO: ${res.stdout}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /E15|E33/, `Expected E15/E33 on direct sp ${argv.slice(0, 2).join(' ')}`);
  }

  const rwRepo = makeRepo(t, makeContract({ id: 'rw-cli' }));

  // Direct clobber attempt against .stackpowers/contract.json under writable contract is blocked with E33
  const clobberRes = runSp(['ketchup', '--repo', rwRepo, '--out', path.join(rwRepo, '.stackpowers', 'contract.json'), '--json'], { cwd: rwRepo });
  assert.notEqual(clobberRes.status, 0);
  assert.match(`${clobberRes.stdout}\n${clobberRes.stderr}`, /E33/);
});

test('RT3-CLOBBER-1: MCP sp_init is denied under RO and scope-checked (.git/info/exclude) under scoped writable contract', async (t) => {
  const roRepo = makeRepo(t, readOnlyContract({ id: 'mcp-ro' }));
  const mcpRo = await callMcp('sp_init', { repo_dir: roRepo });
  assert.equal(mcpRo.isError, true);
  assert.equal(mcpRo.payload.code, 'E15');

  const hookRo = await callTool(roRepo, 'mcp__stackpowers__sp_init', { repo_dir: roRepo });
  assert.ok(isDenied(hookRo, /E15/), `PreToolUse must deny MCP sp_init under RO: ${JSON.stringify(hookRo)}`);

  // Scoped writable contract allowing only src/** denies sp_init because it writes .git/info/exclude
  const scopedRepo = makeRepo(t, makeContract({ id: 'mcp-scoped', scope: { allowed_paths: ['src/**'] } }));
  const hookScoped = await callTool(scopedRepo, 'mcp__stackpowers__sp_init', { repo_dir: scopedRepo });
  assert.ok(isDenied(hookScoped, /E09/), `PreToolUse must E09-block MCP sp_init (.git/info/exclude) outside src/**: ${JSON.stringify(hookScoped)}`);

  // Positive controls: dry_run: true or .git/info/exclude in allowed_paths is permitted
  const hookDry = await callTool(scopedRepo, 'mcp__stackpowers__sp_init', { repo_dir: scopedRepo, dry_run: true });
  assert.ok(isAllowed(hookDry), `Expected dry_run sp_init allow: ${JSON.stringify(hookDry)}`);

  const allowGiRepo = makeRepo(t, makeContract({ id: 'mcp-gi', scope: { allowed_paths: ['src/**', '.git/info/exclude'] } }));
  const hookGi = await callTool(allowGiRepo, 'mcp__stackpowers__sp_init', { repo_dir: allowGiRepo });
  assert.ok(isAllowed(hookGi), `Expected sp_init allow when .git/info/exclude is in allowed_paths: ${JSON.stringify(hookGi)}`);
});

test('RT3-CLOBBER-1: guardCliWritePath blocks !-prefixed scope.denied_paths even when allowed_paths is omitted', (t) => {
  const deniedOnlyContract = makeContract({ id: 'bang-denied-only' });
  deniedOnlyContract.scope = { denied_paths: ['!secrets/**'] };
  const repo = makeRepo(t, deniedOnlyContract);

  const blocked = guardCliWritePath(path.join(repo, 'secrets', 'a.txt'), { repoDir: repo, toolName: 'sp test' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.verdict, 'BLOCKED');
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.code, 'E33_OUT_PATH_FORBIDDEN');

  const allowed = guardCliWritePath(path.join(repo, 'src', 'ok.txt'), { repoDir: repo, toolName: 'sp test' });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));

  const combinedRepo = makeRepo(
    t,
    makeContract({ id: 'bang-denied-combined', scope: { allowed_paths: ['src/**'], denied_paths: ['!src/secret.mjs'] } }),
  );
  const blockedCombined = guardCliWritePath(path.join(combinedRepo, 'src', 'secret.mjs'), {
    repoDir: combinedRepo,
    toolName: 'sp test',
  });
  assert.equal(blockedCombined.ok, false, JSON.stringify(blockedCombined));
  assert.equal(blockedCombined.code, 'E33_OUT_PATH_FORBIDDEN');

  const allowedCombined = guardCliWritePath(path.join(combinedRepo, 'src', 'app.mjs'), {
    repoDir: combinedRepo,
    toolName: 'sp test',
  });
  assert.equal(allowedCombined.ok, true, JSON.stringify(allowedCombined));
});

test('RT3-CLOBBER-1: direct CLI sp init and MCP sp_init enforce scope.allowed_paths on .gitignore while staying idempotent', async (t) => {
  const scopedRepo = makeRepo(t, makeContract({ id: 'init-scoped', scope: { allowed_paths: ['src/**'] } }));
  const gitignorePath = path.join(scopedRepo, '.gitignore');
  assert.equal(fs.existsSync(gitignorePath), false);

  const cliRes = runSp(['init', '--repo', scopedRepo, '--json'], { cwd: scopedRepo });
  assert.equal(cliRes.status, 2, cliRes.stdout + cliRes.stderr);
  assert.equal(cliRes.json?.ok, false);
  assert.equal(cliRes.json?.verdict, 'BLOCKED');
  assert.equal(cliRes.json?.code, 'E33_OUT_PATH_FORBIDDEN');
  assert.equal(fs.existsSync(gitignorePath), false, 'CLI sp init must not create .gitignore when blocked');

  const mcpRes = await callMcp('sp_init', { repo_dir: scopedRepo });
  assert.equal(mcpRes.isError, true, JSON.stringify(mcpRes.payload));
  assert.equal(mcpRes.payload?.ok, false);
  assert.equal(mcpRes.payload?.verdict, 'BLOCKED');
  assert.equal(mcpRes.payload?.code, 'E33_OUT_PATH_FORBIDDEN');
  assert.equal(fs.existsSync(gitignorePath), false, 'MCP sp_init must not create .gitignore when blocked');

  const dryCli = runSp(['init', '--repo', scopedRepo, '--dry-run', '--json'], { cwd: scopedRepo });
  assert.equal(dryCli.status, 0, dryCli.stdout + dryCli.stderr);
  assert.equal(dryCli.json?.ok, true);
  assert.equal(fs.existsSync(gitignorePath), false);

  // Idempotent case: when .gitignore already ignores .stackpowers/runs/, direct CLI & MCP succeed without writing .gitignore
  fs.writeFileSync(gitignorePath, '.stackpowers/runs/\n', 'utf8');
  const cliIdem = runSp(['init', '--repo', scopedRepo, '--json'], { cwd: scopedRepo });
  assert.equal(cliIdem.status, 0, cliIdem.stdout + cliIdem.stderr);
  assert.equal(cliIdem.json?.ok, true);
  assert.equal(cliIdem.json?.gitignore_status, 'already-present');

  const mcpIdem = await callMcp('sp_init', { repo_dir: scopedRepo });
  assert.equal(mcpIdem.isError, false, JSON.stringify(mcpIdem.payload));
  assert.equal(mcpIdem.payload?.ok, true);
  assert.equal(mcpIdem.payload?.gitignore_status, 'already-present');
});

test('RT3-CLOBBER-1: tar/unzip extraction without -C/-d under scoped contract denies E09 while -C src / -d src allows', async (t) => {
  const repo = makeRepo(t, makeContract({ id: 'archive-scope', scope: { allowed_paths: ['src/**'] } }));

  for (const cmd of ['tar -xf archive.tar', 'unzip archive.zip']) {
    const res = await callBash(repo, cmd);
    assert.ok(isDenied(res, /E09/), `Expected E09 denial for "${cmd}", got: ${JSON.stringify(res)}`);
  }

  for (const okCmd of ['tar -xf archive.tar -C src', 'unzip archive.zip -d src']) {
    const res = await callBash(repo, okCmd);
    assert.ok(isAllowed(res), `Expected allow for "${okCmd}", got: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 4. RT3-DEADLOCK-1 — Preflight BLOCKED receipt persistence & Stop escape
// ============================================================================

test('RT3-DEADLOCK-1: missing runtime (pytest) persists valid 14-field BLOCKED receipt and unblocks Stop', async (t) => {
  const repo = makeRepo(
    t,
    makeContract({
      id: 'rt3-missing-pytest',
      verification: { strategy: 'driver', driver: 'pytest' },
    }),
  );
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

  const res = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', receiptPath, '--json'],
    { cwd: repo, env: { ...process.env, PATH: buildPathWithoutPytest() } },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json?.code, 'E10_RUNTIME_UNAVAILABLE');
  assert.equal(fs.existsSync(receiptPath), true, 'BLOCKED receipt must be persisted on disk');

  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.verdict, 'BLOCKED');
  const v = validateReceipt(receipt, { baseDir: repo });
  assert.equal(v.valid, true, `Persisted BLOCKED receipt invalid: ${JSON.stringify(v.errors)}`);

  const stop = await callStop(repo, {});
  assert.ok(isAllowed(stop), `Stop hook must allow exit after persisted BLOCKED receipt: ${JSON.stringify(stop)}`);
});

test('RT3-DEADLOCK-1: failing --doctor persists valid BLOCKED receipt (E10_DOCTOR_BLOCKED) and unblocks Stop', async (t) => {
  const repo = makeRepo(
    t,
    makeContract({
      id: 'rt3-doctor-fail',
      verification: { strategy: 'driver', driver: 'verify/ok.mjs', doctor: 'verify/bad-doctor.mjs' },
    }),
    { files: { 'verify/bad-doctor.mjs': 'console.error("db down"); process.exit(1);\n' } },
  );
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

  const res = runSp(
    [
      'verify', 'run',
      '--contract', contractPath,
      '--driver', path.join(repo, 'verify', 'ok.mjs'),
      '--doctor', path.join(repo, 'verify', 'bad-doctor.mjs'),
      '--repo', repo,
      '--out', receiptPath,
      '--json',
    ],
    { cwd: repo },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json?.code, 'E10_DOCTOR_BLOCKED');
  assert.equal(fs.existsSync(receiptPath), true, 'Doctor BLOCKED receipt must be persisted');

  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.verdict, 'BLOCKED');
  const v = validateReceipt(receipt, { baseDir: repo });
  assert.equal(v.valid, true, `Persisted doctor BLOCKED receipt invalid: ${JSON.stringify(v.errors)}`);

  const stop = await callStop(repo, {});
  assert.ok(isAllowed(stop), `Stop hook must allow exit after doctor BLOCKED receipt: ${JSON.stringify(stop)}`);
});

test('RT3-DEADLOCK-1: Read-Only contract does NOT persist any BLOCKED receipt on preflight failure', async (t) => {
  const repo = makeRepo(
    t,
    readOnlyContract({
      id: 'rt3-ro-no-receipt',
      verification: { strategy: 'driver', driver: 'pytest' },
    }),
  );
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

  const res = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', receiptPath, '--json'],
    { cwd: repo, env: { ...process.env, PATH: buildPathWithoutPytest() } },
  );
  assert.equal(res.status, 2);
  assert.equal(fs.existsSync(receiptPath), false, 'Read-Only contract must never persist a receipt');
});

test('RT3-DEADLOCK-1: matchesDeclaredBlockedDriver accepts bare jest and deno and rejects mismatched driver', async (t) => {
  for (const bareDriver of ['jest', 'deno']) {
    const repo = makeRepo(
      t,
      makeContract({
        id: `rt3-bare-${bareDriver}`,
        verification: { strategy: 'driver', driver: bareDriver },
      }),
    );
    const head = git(repo, ['rev-parse', 'HEAD']);
    const logPath = path.join(repo, '.stackpowers', 'verify.log');
    fs.writeFileSync(logPath, `code=E10_RUNTIME_UNAVAILABLE\ndriver=${bareDriver}\n`, 'utf8');

    const matchingReceipt = createReceipt({
      contractId: `rt3-bare-${bareDriver}`,
      contractRevision: 1,
      artifactKind: 'git-commit',
      artifactIdentity: head,
      repoDir: repo,
      verifierId: `verify-spec:${bareDriver}`,
      verifierRevision: `sha256:${'a'.repeat(64)}`,
      scenario: 'driver-verification',
      properties: ['runtime-availability'],
      environment: `${process.platform} ${bareDriver} node ${process.version}`,
      command: bareDriver,
      exitStatus: 2,
      expected: 'runtime available',
      observed: `E10_RUNTIME_UNAVAILABLE: ${bareDriver} missing`,
      artifacts: ['.stackpowers/verify.log'],
      verdict: 'BLOCKED',
      actor: 'verifier-runner',
    });
    matchingReceipt.execution_witness = computeExecutionWitness(matchingReceipt);
    writeJson(path.join(repo, '.stackpowers', 'receipt.json'), matchingReceipt);
    const stopOk = await callStop(repo, {});
    assert.ok(isAllowed(stopOk), `Stop must accept bare ${bareDriver} BLOCKED receipt: ${JSON.stringify(stopOk)}`);

    // Negative control: mismatched command must still be blocked
    const mismatchReceipt = { ...matchingReceipt, command: 'pytest' };
    mismatchReceipt.execution_witness = computeExecutionWitness(mismatchReceipt);
    writeJson(path.join(repo, '.stackpowers', 'receipt.json'), mismatchReceipt);
    const stopMismatch = await callStop(repo, {});
    assert.ok(isDenied(stopMismatch), `Stop must reject mismatched BLOCKED driver when ${bareDriver} is declared: ${JSON.stringify(stopMismatch)}`);
  }
});

// ============================================================================
// 5. RT3-CODEX-1 — Codex SessionStart, matcher, discovery & stageCodexBundle
// ============================================================================

test('RT3-CODEX-1: codex-hooks.json SessionStart, CLAUDE_PLUGIN_ROOT + highest SemVer cache discovery, and stageCodexBundle', async (t) => {
  const codexJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(codexJson.hooks).sort(), ['PreCompact', 'PreToolUse', 'SessionStart', 'Stop']);
  const matcher = new RegExp(codexJson.hooks.PreToolUse[0].matcher);
  for (const tool of ['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch', 'Read', 'read_file', 'Grep', 'Glob', 'mcp__github__merge_pull_request']) {
    assert.ok(matcher.test(tool), `Codex matcher missed ${tool}`);
  }
  assert.ok(!matcher.test('RandomUnmatchedTool'));

  const tmp = makeTempDir(t, 'sp-v111-codex-');
  const stageOut = path.join(tmp, 'release');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const staged = packageRelease({ srcRoot: REPO_ROOT, outDir: stageOut, version: pkg.version, hosts: ['codex'] });
  assert.equal(staged.ok, true);

  const codexDir = path.join(stageOut, 'hosts', 'codex');
  assert.equal(fs.existsSync(path.join(codexDir, 'hooks', 'session-start.mjs')), true, 'stageCodexBundle must include hooks/session-start.mjs');
  const validation = validateBundle({ rootDir: codexDir, strict: true });
  assert.equal(validation.valid, true, `Staged Codex bundle failed strict validation: ${JSON.stringify({ errors: validation.errors, warnings: validation.warnings })}`);

  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });

  // Discovery honors CLAUDE_PLUGIN_ROOT and emits using-stackpowers bootstrap
  const ssViaClaudeEnv = runInlineManifestHook('codex', 'SessionStart', {
    cwd: ws,
    homeDir: fakeHome,
    env: { CLAUDE_PLUGIN_ROOT: codexDir },
  });
  assert.equal(ssViaClaudeEnv.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(ssViaClaudeEnv.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);

  // Discovery picks SemVer-highest entry under ~/.codex/plugins/cache/*/stackpowers/*
  const cacheBase = path.join(fakeHome, '.codex', 'plugins', 'cache', 'local', 'stackpowers');
  const pkgMajor = Number(String(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version).split('.')[0]) || 2;
  const lowVer = `${pkgMajor}.2.0`;
  const highVer = `${pkgMajor}.10.0`;
  const verLow = path.join(cacheBase, lowVer);
  const verHigh = path.join(cacheBase, highVer);
  for (const [dir, version] of [[verLow, lowVer], [verHigh, highVer]]) {
    fs.cpSync(codexDir, dir, { recursive: true });
    const pjPath = path.join(dir, '.codex-plugin', 'plugin.json');
    const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
    pj.version = version;
    fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2));
  }
  const ssViaCache = runInlineManifestHook('codex', 'SessionStart', {
    cwd: ws,
    homeDir: fakeHome,
    env: {},
  });
  assert.equal(ssViaCache.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(ssViaCache.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);
  assert.ok(
    ssViaCache.hookSpecificOutput?.additionalContext?.includes(verHigh),
    `Expected highest SemVer cache root ${verHigh}, got: ${ssViaCache.hookSpecificOutput?.additionalContext?.slice(0, 300)}`,
  );
});

// ============================================================================
// 6. RT3-DOC-1 — Docs flag accuracy & E06_UNKNOWN_FLAG rejection
// ============================================================================

test('RT3-DOC-1: implementer-brief & create-verifier docs use valid flags and sp verify run rejects unknown flags with E06_UNKNOWN_FLAG', () => {
  const implBrief = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'execute-work', 'references', 'implementer-brief.md'), 'utf8');
  assert.match(implBrief, /--driver\b/);
  assert.equal(/--command\b/.test(implBrief), false, 'implementer-brief.md must contain zero --command references');

  const createVerifier = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'create-verifier.md'), 'utf8');
  assert.match(createVerifier, /sp verify run --contract <path> --surface <id\|all>/);

  const cmdFlag = runSp(['verify', 'run', '--command', 'node --test', '--json']);
  assert.equal(cmdFlag.status, 2, cmdFlag.stdout + cmdFlag.stderr);
  assert.equal(cmdFlag.json?.code, 'E06_UNKNOWN_FLAG');
  assert.match(String(cmdFlag.json?.hint || cmdFlag.json?.error || ''), /--driver/);

  const bogusFlag = runSp(['verify', 'run', '--bogus-flag', 'x', '--json']);
  assert.equal(bogusFlag.status, 2, bogusFlag.stdout + bogusFlag.stderr);
  assert.equal(bogusFlag.json?.code, 'E06_UNKNOWN_FLAG');
});
}

// ============================================================================
// Section: m-v113-ntfs-ps-git-fence.test.mjs
// ============================================================================
{
const analyzeShellCommands = _spImp1_analyzeShellCommands;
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
}

// ============================================================================
// Section: m6-v021-hooks-regressions.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const GATE_HOOK = path.join(REPO_ROOT, 'hooks', 'gate-hook.mjs');
const HOOKS_JSON_PATH = path.join(REPO_ROOT, 'hooks.json');

function makeTempDir(t, prefix = 'sp-v021-hooks-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempGitRepo(t, setupFn, branch = 'main') {
  const dir = makeTempDir(t, 'sp-v021-repo-');
  cloneCachedGitRepo(dir, {
    branch,
    userName: 'Hooks Tester',
    userEmail: 'hooks@stackpowers.local',
    commitSeed: false,
  });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  if (setupFn) setupFn(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: baseline'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function gitHead(dir, ref = 'HEAD') {
  return execFileSync('git', ['-C', dir, 'rev-parse', ref], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeContract(overrides = {}) {
  return {
    id: 'v021-hooks-contract',
    revision: 1,
    intent: 'Harden Antigravity and DAG lifecycle gate hooks.',
    goal: 'Ensure PreToolUse and Stop hooks operate cleanly across hosts and multi-wave DAGs.',
    non_goals: [],
    invariants: ['Claude and OpenCode payloads remain unchanged'],
    acceptance: ['All 4 v0.2.1 hook regressions pass positive and negative controls'],
    verification: { strategy: 'cli', driver: 'node --test', independent_required: false },
    scope: { rule: 'src only', allowed_paths: ['src/**'], forbidden_writes: false },
    endpoint: 'accepted',
    authority: {
      allow_write: true,
      allow_merge: false,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'worker-1',
    },
    budget: { max_retries: 2 },
    ...overrides,
  };
}

function writeReceiptFile(baseDir, relPath, contract, { headSha = null, verdict = 'PASS', logRel = '.stackpowers/runs/verify.log' } = {}) {
  const logAbs = path.join(baseDir, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, `${verdict}\n`, 'utf8');

  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: headSha || gitHead(baseDir),
    repoDir: baseDir,
    verifierId: 'v-hooks',
    verifierRevision: '1.0.0',
    scenario: 'v021-hooks-regression',
    properties: ['hooks-safety'],
    environment: 'node',
    command: 'node --test',
    exitStatus: verdict === 'PASS' ? 0 : 1,
    expected: 'pass',
    observed: verdict === 'PASS' ? 'pass' : 'fail',
    artifacts: [logRel],
    verdict,
    actor: 'verifier-ind',
  });
  receipt.execution_witness = computeExecutionWitness(receipt);
  const abs = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, JSON.stringify(receipt, null, 2), 'utf8');
  return { receipt, abs };
}

function extractInlineNodeScript(commandStr) {
  const m = commandStr.match(/^node -e "(.*)"$/);
  assert.ok(m, `Expected node -e "..." command, got: ${commandStr}`);
  return m[1].replace(/\\"/g, '"');
}

test('Bug #1: Antigravity PreToolUse emits {"decision":"allow"} across all allow paths and hooks.json fallbacks while Claude/OpenCode stay {}', async (t) => {
  const directRepo = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const ok = 1;\n', 'utf8');
  });

  // 1. Fast zero-contract exits on Antigravity PreToolUse
  for (const toolCall of [
    { name: 'run_command', args: { CommandLine: 'npm test' } },
    { name: 'edit_file', args: { Path: path.join(directRepo, 'index.mjs') } },
    { name: 'call_mcp_tool', args: { ServerName: 'srv', ToolName: 'ping', Arguments: '{}' } },
  ]) {
    const res = await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { toolCall },
      host: 'agy',
    });
    assert.deepEqual(res, { decision: 'allow' });
  }

  // Claude and OpenCode remain {} on allow
  assert.deepEqual(
    await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { tool_name: 'Bash', tool_input: { command: 'npm test' } },
      host: 'claude',
    }),
    {},
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: directRepo,
      eventName: 'PreToolUse',
      input: { tool: 'bash', args: { command: 'npm test' } },
      host: 'opencode',
    }),
    {},
  );

  // 2. Active contract allow paths (off mode, contract off, writable edit_file, non-mutating command, deferred-work E25)
  const activeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'mod.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(makeContract(), null, 2), 'utf8');
  });

  assert.deepEqual(
    await evaluateGateHook({
      cwd: activeRepo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
      host: 'agy',
      env: { SP_GATE_HOOK_MODE: 'off' },
    }),
    { decision: 'allow' },
  );

  assert.deepEqual(
    await evaluateGateHook({
      cwd: activeRepo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'edit_file', args: { Path: 'src/mod.mjs' } } },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  assert.deepEqual(
    await evaluateGateHook({
      cwd: activeRepo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine: 'node --version' } } },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // Read-only reviews leave deferred notes in the reply, never on disk.
  fs.writeFileSync(
    path.join(activeRepo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        endpoint: 'review',
        authority: { allow_write: false, allow_merge: false, owner: 'r1' },
        scope: { rule: 'read-only', allowed_paths: [], forbidden_writes: true },
      }),
      null,
      2,
    ),
    'utf8',
  );

  const roDenied = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_file', args: { Path: 'src/mod.mjs' } } },
    host: 'agy',
  });
  assert.equal(roDenied.decision, 'deny');
  assert.match(roDenied.reason || '', /E15/);

  const roDeferredDenied = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_file', args: { Path: '.stackpowers/deferred-work.md' } } },
    host: 'agy',
  });
  assert.equal(roDeferredDenied.decision, 'deny');
  assert.match(roDeferredDenied.reason, /E15/);
  fs.writeFileSync(path.join(activeRepo, '.stackpowers', 'contract.json'), JSON.stringify(
    makeContract({ scope: { allowed_paths: ['.stackpowers/deferred-work.md'] } }),
  ));
  const deferredAllowed = await evaluateGateHook({
    cwd: activeRepo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'write_file', args: { Path: '.stackpowers/deferred-work.md' } } },
    host: 'agy',
  });
  assert.deepEqual(deferredAllowed, { decision: 'allow' });

  // 3. Subprocess & root hooks.json command probes (direct gate-hook.mjs --agy + live hit + hit===0 fallback)
  const directCliProc = spawnSync(process.execPath, [GATE_HOOK, '--agy', '--event', 'PreToolUse'], {
    cwd: directRepo,
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      cwd: directRepo,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(directCliProc.status, 0);
  assert.deepEqual(JSON.parse(directCliProc.stdout), { decision: 'allow' });

  const hooksJson = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, 'utf8'));
  const preScript = extractInlineNodeScript(hooksJson['stackpowers-session-start'].PreToolUse[0].hooks[0].command);
  const stopScript = extractInlineNodeScript(hooksJson['stackpowers-session-start'].Stop[0].command);
  const sessionScript = extractInlineNodeScript(hooksJson['stackpowers-session-start'].SessionStart[0].command);

  const livePreProc = spawnSync(process.execPath, ['-e', preScript], {
    cwd: directRepo,
    env: { ...process.env, PLUGIN_ROOT: REPO_ROOT, AGY_PLUGIN_ROOT: '' },
    input: JSON.stringify({
      hookEventName: 'PreToolUse',
      cwd: directRepo,
      toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
    }),
    encoding: 'utf8',
  });
  assert.equal(livePreProc.status, 0);
  assert.deepEqual(JSON.parse(livePreProc.stdout), { decision: 'allow' });

  const emptyHome = makeTempDir(t, 'sp-empty-home-');
  const fallbackEnv = {
    ...process.env,
    AGY_PLUGIN_ROOT: '',
    PLUGIN_ROOT: '',
    GEMINI_HOME: emptyHome,
    HOME: emptyHome,
    USERPROFILE: emptyHome,
  };

  const preFallback = spawnSync(process.execPath, ['-e', preScript], {
    cwd: directRepo,
    env: fallbackEnv,
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(preFallback.status, 0);
  assert.deepEqual(JSON.parse(preFallback.stdout), { decision: 'allow' });

  const stopFallback = spawnSync(process.execPath, ['-e', stopScript], {
    cwd: directRepo,
    env: fallbackEnv,
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(stopFallback.status, 0);
  assert.deepEqual(JSON.parse(stopFallback.stdout), { decision: 'allow' });

  const sessionFallback = spawnSync(process.execPath, ['-e', sessionScript], {
    cwd: directRepo,
    env: fallbackEnv,
    input: '{}',
    encoding: 'utf8',
  });
  assert.equal(sessionFallback.status, 0);
  assert.deepEqual(JSON.parse(sessionFallback.stdout), {});
});

test('Bug #2: Antigravity Stop honors continuationActive, fullyIdle===false, non-normal terminationReason, and {"decision":"allow"} output', async (t) => {
  const contract = makeContract({ endpoint: 'implement-and-verify' });
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'task.mjs'), 'export const done = false;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Negative control: normal NO_TOOL_CALL completion with fullyIdle=true and continuationActive=false blocks unverified stop
  const blockedNormal = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: {
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    },
    host: 'agy',
  });
  assert.equal(blockedNormal.decision, 'continue');
  assert.match(blockedNormal.reason || '', /no evidence receipt/i);

  // 1. continuationActive: true prevents infinite forced-continuation loop
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // 2. fullyIdle: false allows parent agent to park while background subagents/tasks run
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: false, continuationActive: false },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // 3. Non-normal terminationReason values and runtime errors allow clean termination
  for (const reason of [
    'ERROR',
    'USER_CANCELED',
    'MAX_INVOCATIONS',
    'MAX_FORCED_INVOCATIONS',
    'MAX_TOKEN_BUDGET_EXCEEDED',
    'TERMINAL_STEP_TYPE',
    'TERMINAL_CUSTOM_HOOK',
    'EXECUTOR_TERMINATION_REASON_MAX_FORCED_INVOCATIONS',
  ]) {
    const res = await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: reason, fullyIdle: true, continuationActive: false },
      host: 'agy',
    });
    assert.deepEqual(res, { decision: 'allow' }, `Expected allow for terminationReason=${reason}`);
  }

  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { error: 'model stream aborted', fullyIdle: true },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // 4. Warn mode on Antigravity Stop returns non-empty decision: "allow" with warning reason
  const warnStop = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
    env: { SP_GATE_HOOK_MODE: 'warn' },
  });
  assert.equal(warnStop.decision, 'allow');
  assert.match(warnStop.reason || '', /Gate Warning/);

  // 5. Verified clean HEAD receipt returns {"decision":"allow"} on agy and {} on claude
  writeReceiptFile(repo, '.stackpowers/receipt.json', contract);
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: false },
      host: 'agy',
    }),
    { decision: 'allow' },
  );
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'Stop',
      input: {},
      host: 'claude',
    }),
    {},
  );
});

test('Bug #3: dirty-tree git commit succeeds without chicken-and-egg deadlock while stale push and read-only commit remain blocked', async (t) => {
  // Dirty-tree git commit -> post-commit verify lifecycle under accepted/merge-ready contracts
  const contract = makeContract({ endpoint: 'merge-ready' });
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'feature.mjs'), 'export const step = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Write baseline receipt for initial commit, then modify tracked file (making working tree dirty!)
  writeReceiptFile(repo, '.stackpowers/receipt.json', contract);
  fs.writeFileSync(path.join(repo, 'src', 'feature.mjs'), 'export const step = 2;\n', 'utf8');
  execFileSync('git', ['add', 'src/feature.mjs'], { cwd: repo, stdio: 'ignore' });

  // git commit MUST be allowed on dirty tree so a fresh HEAD commit can be created
  const commitAgy = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "feat: step 2"' } } },
    host: 'agy',
  });
  assert.deepEqual(commitAgy, { decision: 'allow' });

  const commitClaude = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { tool_name: 'Bash', tool_input: { command: 'git commit -m "feat: step 2"' } },
    host: 'claude',
  });
  assert.deepEqual(commitClaude, {});

  // Actually commit, then prove unverified git push and Stop STILL block on stale receipt (negative control)
  execFileSync('git', ['commit', '-m', 'feat: step 2'], { cwd: repo, stdio: 'ignore' });

  const stalePush = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin main' } } },
    host: 'agy',
  });
  assert.equal(stalePush.decision, 'deny');
  assert.match(stalePush.reason || '', /E07_STALE_EVIDENCE/);

  // Read-only contract STILL blocks git commit with E15 (negative control)
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        endpoint: 'explain',
        authority: { allow_write: false, allow_merge: false, owner: 'r1' },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const roCommit = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git commit --allow-empty -m "nope"' } } },
    host: 'agy',
  });
  assert.equal(roCommit.decision, 'deny');
  assert.match(roCommit.reason || '', /E15/);

  // Unauthorized merge contract (allow_merge: false) still fails E13
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'contract.json'),
    JSON.stringify(
      makeContract({
        id: 'no-merge-contract',
        endpoint: 'accepted',
        authority: { allow_write: true, allow_merge: false, owner: 'coord' },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const mergeE13 = await evaluateGateHook({
    cwd: repo,
    eventName: 'PreToolUse',
    input: { toolCall: { name: 'run_command', args: { CommandLine: 'git merge feat/other' } } },
    host: 'agy',
  });
  assert.equal(mergeE13.decision, 'deny');
  assert.match(mergeE13.reason || '', /E13/);
});

test('Bug #5: findLatestReceiptPath discovers evidence*.json past locked stale receipt.json for PreToolUse push', async (t) => {
  const contract = makeContract({
    id: 'v021-bug5-contract',
    endpoint: 'implement-and-verify',
  });
  const repo = makeTempGitRepo(
    t,
    (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'wave.mjs'), 'export const wave = 0;\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    },
    'integration',
  );

  // Stale/locked .stackpowers/receipt.json from initial commit vs fresh .stackpowers/runs/w1/evidence.json on new HEAD
  writeReceiptFile(repo, '.stackpowers/receipt.json', contract);
  fs.writeFileSync(path.join(repo, 'src', 'wave.mjs'), 'export const wave = 1;\n', 'utf8');
  execFileSync('git', ['add', 'src/wave.mjs'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feat: wave 1 commit'], { cwd: repo, stdio: 'ignore' });

  const { abs: freshEvidenceAbs } = writeReceiptFile(repo, '.stackpowers/runs/w1/evidence.json', contract, {
    logRel: '.stackpowers/runs/w1/verify.log',
  });

  assert.equal(findLatestReceiptPath(repo), freshEvidenceAbs);
  assert.deepEqual(
    await evaluateGateHook({
      cwd: repo,
      eventName: 'PreToolUse',
      input: { toolCall: { name: 'run_command', args: { CommandLine: 'git push origin integration' } } },
      host: 'agy',
    }),
    { decision: 'allow' },
  );

  // Negative control: dirty uncommitted tracked source file blocks Stop
  fs.writeFileSync(path.join(repo, 'src', 'wave.mjs'), 'export const dirty = true;\n', 'utf8');
  const blockedDirty = await evaluateGateHook({
    cwd: repo,
    eventName: 'Stop',
    input: { terminationReason: 'NO_TOOL_CALL', fullyIdle: true },
    host: 'agy',
  });
  assert.equal(blockedDirty.decision, 'continue');
});
}
