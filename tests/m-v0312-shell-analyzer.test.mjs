import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyzeShellCommands, evaluateGateHook } from '../hooks/gate-hook.mjs';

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
