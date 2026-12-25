import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  cleanupGitFixtureCache,
  cloneCachedGitRepo,
  getCachedGitTemplatePath,
} from './_git-fixture-cache.mjs';
import {
  SKIP_HOST_BIN_PATTERN,
  buildTestArgs,
  buildTestEnv,
  resolveTestConcurrency,
} from '../tools/run-ci-tests.mjs';

function makeTmp(t, prefix = 'sp-w3-perf-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

test('cloneCachedGitRepo creates isolated unborn repos with local git config and custom branch', (t) => {
  const a = makeTmp(t, 'sp-w3-unborn-a-');
  const b = makeTmp(t, 'sp-w3-unborn-b-');

  cloneCachedGitRepo(a, { branch: 'feat/x', files: { 'src/a.txt': 'hello\n' } });
  cloneCachedGitRepo(b, { branch: 'main', files: { 'src/b.txt': 'world\n' } });

  assert.equal(fs.readFileSync(path.join(a, 'src', 'a.txt'), 'utf8'), 'hello\n');
  assert.equal(fs.existsSync(path.join(a, 'src', 'b.txt')), false);
  assert.equal(fs.readFileSync(path.join(b, 'src', 'b.txt'), 'utf8'), 'world\n');

  const headA = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: a, encoding: 'utf8' }).trim();
  const headB = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: b, encoding: 'utf8' }).trim();
  assert.equal(headA, 'feat/x');
  assert.equal(headB, 'main');

  const cfg = execFileSync('git', ['config', '--list', '--local'], { cwd: a, encoding: 'utf8' });
  assert.match(cfg, /core\.autocrlf=false/);
  assert.match(cfg, /commit\.gpgsign=false/);
  assert.match(cfg, /gc\.auto=0/);
  assert.match(cfg, /maintenance\.auto=false/);
  assert.match(cfg, /user\.name=Stackpowers Test/);
  assert.match(cfg, /user\.email=test@stackpowers\.local/);
});

test('cloneCachedGitRepo isolates seeded commits, files, and git config from cache and siblings', (t) => {
  const a = makeTmp(t, 'sp-w3-seed-a-');
  const b = makeTmp(t, 'sp-w3-seed-b-');
  const opts = { commitSeed: true, commitMessage: 'chore: seed', files: { 'src/index.mjs': 'export const v = 1;\n' } };

  cloneCachedGitRepo(a, opts);
  cloneCachedGitRepo(b, opts);
  const tpl = getCachedGitTemplatePath(opts);
  const tplHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tpl, encoding: 'utf8' }).trim();
  const headA0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a, encoding: 'utf8' }).trim();
  const headB0 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: b, encoding: 'utf8' }).trim();
  assert.equal(headA0, tplHead);
  assert.equal(headB0, tplHead);

  // Mutate clone A working tree, commit history, and local git config.
  fs.writeFileSync(path.join(a, 'src', 'index.mjs'), 'export const v = 999;\n', 'utf8');
  execFileSync('git', ['config', 'user.name', 'Mutated Author'], { cwd: a, stdio: 'ignore' });
  execFileSync('git', ['add', '-A'], { cwd: a, stdio: 'ignore' });
  execFileSync('git', ['commit', '-qm', 'feat: mutate clone A'], { cwd: a, stdio: 'ignore' });
  const headA1 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: a, encoding: 'utf8' }).trim();
  assert.notEqual(headA1, tplHead);

  // Sibling clone B and template cache remain untouched.
  assert.equal(fs.readFileSync(path.join(b, 'src', 'index.mjs'), 'utf8'), 'export const v = 1;\n');
  assert.equal(fs.readFileSync(path.join(tpl, 'src', 'index.mjs'), 'utf8'), 'export const v = 1;\n');
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: b, encoding: 'utf8' }).trim(), tplHead);
  assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: tpl, encoding: 'utf8' }).trim(), tplHead);
  assert.equal(execFileSync('git', ['config', 'user.name'], { cwd: b, encoding: 'utf8' }).trim(), 'Stackpowers Test');
  assert.equal(execFileSync('git', ['config', 'user.name'], { cwd: tpl, encoding: 'utf8' }).trim(), 'Stackpowers Test');
});

test('cloneCachedGitRepo distinguishes commitMessage and blocks path escapes', (t) => {
  const a = makeTmp(t, 'sp-w3-msg-a-');
  const b = makeTmp(t, 'sp-w3-msg-b-');
  cloneCachedGitRepo(a, { commitSeed: true, commitMessage: 'first seed' });
  cloneCachedGitRepo(b, { commitSeed: true, commitMessage: 'second seed' });

  const msgA = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: a, encoding: 'utf8' }).trim();
  const msgB = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: b, encoding: 'utf8' }).trim();
  assert.equal(msgA, 'first seed');
  assert.equal(msgB, 'second seed');

  const escapeDir = makeTmp(t, 'sp-w3-esc-');
  assert.throws(
    () => cloneCachedGitRepo(escapeDir, { files: { '../outside.txt': 'nope' } }),
    /escapes repo root/,
  );
});

test('cleanupGitFixtureCache removes the cached template directory cleanly', () => {
  const tpl = getCachedGitTemplatePath({ commitSeed: false });
  assert.equal(fs.existsSync(tpl), true);
  cleanupGitFixtureCache();
  assert.equal(fs.existsSync(tpl), false);
});

test('resolveTestConcurrency bounds defaults and honors valid SP_TEST_CONCURRENCY', () => {
  assert.equal(resolveTestConcurrency({}, 1), 2);
  assert.equal(resolveTestConcurrency({}, 2), 2);
  assert.equal(resolveTestConcurrency({}, 4), 2);
  assert.equal(resolveTestConcurrency({}, 6), 3);
  assert.equal(resolveTestConcurrency({}, 8), 4);
  assert.equal(resolveTestConcurrency({}, 16), 4);

  assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: '1' }, 16), 1);
  assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: '3' }, 2), 3);
  assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: '6' }, 12), 6);

  for (const bad of ['', '0', '-2', 'abc', '1.5']) {
    assert.equal(resolveTestConcurrency({ SP_TEST_CONCURRENCY: bad }, 12), 4, `bad=${bad}`);
  }
});

test('buildTestArgs honors SP_TEST_CONCURRENCY, supports all suite, and preserves Node 20/22 gates', () => {
  const env = { SP_TEST_CONCURRENCY: '1' };
  const args20 = buildTestArgs('unit', { nodeVersion: '20.18.0', env });
  assert.equal(args20[0], '--test');
  assert.equal(args20[1], '--test-concurrency=1');
  assert.equal(args20.some((a) => a.startsWith('--test-skip-pattern')), false);

  const args22 = buildTestArgs('all', { nodeVersion: '22.12.0', env: { SP_TEST_CONCURRENCY: '3' } });
  assert.equal(args22[0], '--test');
  assert.equal(args22[1], '--test-concurrency=3');
  assert.equal(args22[2], `--test-skip-pattern=${SKIP_HOST_BIN_PATTERN}`);
  assert.equal(args22[3], path.join('tests', 'm-v037-merge-recovery.test.mjs'));
  assert.ok(args22.slice(3, 10).includes(path.join('tests', 'tier5-adversarial.test.mjs')));
  assert.ok(args22.some((a) => a.startsWith(path.join('tests', 'e2e') + path.sep)));
  assert.ok(args22.some((a) => a === path.join('tests', 'm-v100-wave3-perf.test.mjs')));

  assert.equal(buildTestEnv(true, {}).SP_CI_SKIP_HOST_BIN, '1');
  assert.equal(buildTestEnv(false, { SP_CI_SKIP_HOST_BIN: '1' }).SP_CI_SKIP_HOST_BIN, undefined);
  assert.throws(() => buildTestArgs('bogus'), /Unknown suite/);
});
