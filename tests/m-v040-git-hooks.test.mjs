import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { renderPrePushHook } from '../tools/lib/git-hooks.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function initRepoWithRemote(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-githook-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const remote = path.join(base, 'remote.git');
  const repo = path.join(base, 'work');
  fs.mkdirSync(remote, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '--bare', remote], { stdio: 'pipe' });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: repo, stdio: 'pipe' });
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'verify', 'ok.mjs'), "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n", 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'pipe' });
  return { base, remote, repo };
}

test('sp init --git-hooks blocks unverified push, allows verified push, and allows no-contract push', (t) => {
  const { repo } = initRepoWithRemote(t);
  execFileSync('git', ['config', '--local', 'core.hooksPath', path.join(repo, '.git', 'hooks')], { cwd: repo, stdio: 'pipe' });
  const install = spawnSync(process.execPath, [SP_BIN, 'init', '--git-hooks', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const instJson = JSON.parse(install.stdout);
  assert.equal(instJson.git_hooks.installed, true);

  // No contract -> push succeeds cleanly
  const pushNoContract = spawnSync('git', ['push', 'origin', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.equal(pushNoContract.status, 0, pushNoContract.stdout + pushNoContract.stderr);

  // Active contract without receipt -> push blocked
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  const contract = {
    id: 'gh-test',
    revision: 1,
    intent: 'test pre-push hook',
    goal: 'test pre-push hook',
    non_goals: ['unrelated changes'],
    invariants: ['keep zero runtime deps'],
    acceptance: ['verify/ok.mjs exits 0'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    budget: { max_retries: 1 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['**'] },
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'a.mjs'), 'export const a = 2;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'change'], { cwd: repo, stdio: 'pipe' });

  const pushBlocked = spawnSync('git', ['push', 'origin', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.notEqual(pushBlocked.status, 0, 'unverified push must be blocked');
  assert.match(pushBlocked.stderr + pushBlocked.stdout, /pre-push blocked/i);

  // After valid verification -> push succeeds
  const ver = spawnSync(process.execPath, [SP_BIN, 'verify', 'run', '--repo', repo, '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--driver', 'verify/ok.mjs', '--out', path.join(repo, '.stackpowers', 'receipt.json'), '--json'], { encoding: 'utf8' });
  assert.equal(ver.status, 0, ver.stdout + ver.stderr);
  const pushOk = spawnSync('git', ['push', 'origin', 'main'], { cwd: repo, encoding: 'utf8' });
  assert.equal(pushOk.status, 0, pushOk.stdout + pushOk.stderr);
});

test('sp init --git-hooks preserves existing custom hook without --force and respects core.hooksPath', (t) => {
  const { base, repo } = initRepoWithRemote(t);
  const customHooksDir = path.join(base, 'custom-hooks');
  fs.mkdirSync(customHooksDir, { recursive: true });
  const customHook = path.join(customHooksDir, 'pre-push');
  fs.writeFileSync(customHook, '#!/bin/sh\necho custom-hook\n', 'utf8');
  execFileSync('git', ['config', 'core.hooksPath', customHooksDir], { cwd: repo, stdio: 'pipe' });

  const preserved = spawnSync(process.execPath, [SP_BIN, 'init', '--git-hooks', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(preserved.status, 1);
  assert.equal(JSON.parse(preserved.stdout).git_hooks.preserved, true);
  assert.match(fs.readFileSync(customHook, 'utf8'), /custom-hook/);

  const forced = spawnSync(process.execPath, [SP_BIN, 'init', '--git-hooks', '--force', '--repo', repo, '--json'], { encoding: 'utf8' });
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.equal(JSON.parse(forced.stdout).git_hooks.hook_path, customHook);
  assert.match(fs.readFileSync(customHook, 'utf8'), /stackpowers-pre-push-hook/);
});

test('renderPrePushHook safely escapes single quotes, removes STACKPOWERS_CLI hijack, and avoids shell:true', () => {
  const rendered = renderPrePushHook({ cliPath: "/tmp/x'; id; #/bin/sp.mjs" });
  assert.doesNotMatch(rendered, /const embeddedCli = "[^"]*';/);
  assert.doesNotMatch(rendered, /STACKPOWERS_CLI/);
  assert.doesNotMatch(rendered, /shell:\s*process\.platform/);
  assert.match(rendered, /'\\''/);
  assert.match(rendered, /shell:\s*false/);
});
