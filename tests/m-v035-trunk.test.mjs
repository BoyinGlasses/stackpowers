import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';
import { gitHeadSha, makeTempGitRepo, runCmd, runSp } from './e2e/_helpers.mjs';
import { checkTrunkDrift } from '../tools/lib/integration.mjs';

function candidate(t) {
  const repo = makeTempGitRepo((dir) => fs.writeFileSync(path.join(dir, 'base'), 'base\n'), { t });
  const git = (...args) => {
    const res = runCmd('git', args, { cwd: repo });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const base = gitHeadSha(repo);
  git('checkout', '-b', 'candidate');
  fs.writeFileSync(path.join(repo, 'change'), 'candidate\n');
  git('add', 'change');
  git('commit', '-m', 'feat: add candidate');
  const head = gitHeadSha(repo);
  const audit = (trunk, sha = head) => {
    const res = runSp(['integration', 'audit', '--repo', repo, '--trunk', trunk, '--merge-sha', sha, '--json']);
    assert.ok(res.json, res.stderr || res.stdout);
    assert.equal(res.status, res.json.exitCode);
    return res.json;
  };
  return { repo, git, base, head, audit };
}

test('E32: drift and landing checks use the target branch, not a same-name tag', (t) => {
  const { repo, git, base, head, audit } = candidate(t);
  git('tag', 'main', head);
  git('update-ref', 'refs/pull/7/merge', head);
  const unlanded = audit('main');
  assert.equal(unlanded.trunk_head, base);
  assert.equal(unlanded.merged_into_trunk, false);
  for (const trunk of ['HEAD', 'refs/tags/main', 'refs/pull/7/merge', 'candidate~0']) {
    assert.equal(checkTrunkDrift(repo, head, trunk).ok, false, trunk);
    assert.equal(audit(trunk).ok, false, trunk);
  }
  git('update-ref', 'refs/remotes/origin/main', head);
  git('branch', 'release/test', head);
  for (const trunk of ['release/test', 'refs/heads/release/test', 'refs/remotes/origin/main']) {
    assert.equal(checkTrunkDrift(repo, head, trunk).ok, true, trunk);
    assert.equal(audit(trunk).merged_into_trunk, true, trunk);
  }
});

test('E32: audit verifies the exact commit, never a moving ref or peeled tag object', (t) => {
  const { git, head, audit } = candidate(t);
  git('checkout', 'main');
  git('merge', '--ff-only', 'candidate');
  git('tag', '-a', 'annotated', '-m', 'not a commit object', head);
  assert.equal(audit('main').ok, true);
  for (const ref of ['main', 'HEAD', head.slice(0, 10), git('rev-parse', 'refs/tags/annotated')]) {
    assert.equal(audit('main', ref).ok, false, ref);
  }
});
