import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import test from 'node:test';
import { buildContractFixture, gitHeadSha, makeTempGitRepo, runCmd, runSp } from './e2e/_helpers.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { checkTrunkDrift } from '../tools/lib/integration/rebase.mjs';
import { postMergeAudit } from '../tools/lib/integration/audit.mjs';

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

test('E07: non-commit artifacts cannot authorize Git shipping or audit by copying the SHA', (t) => {
  const { repo, git } = candidate(t);
  fs.writeFileSync(path.join(repo, 'verify.mjs'), `import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.equal(fs.readFileSync('change', 'utf8').trim(), 'candidate');
`);
  git('add', 'verify.mjs');
  git('commit', '-m', 'test: verify the candidate');
  git('checkout', 'main');
  git('merge', '--ff-only', 'candidate');
  const head = gitHeadSha(repo);
  const contract = buildContractFixture({
    endpoint: 'merge-ready', verification: { strategy: 'node', driver: 'verify.mjs' },
  });
  const verified = runVerifier({
    repoDir: repo, contract, driverPath: 'verify.mjs', outPath: path.join(repo, '.stackpowers', 'receipt.json'),
  });
  assert.equal(verified.verdict, 'PASS', verified.error);
  assert.equal(verified.receipt.artifact.kind, 'git-commit');
  assert.equal(verified.receipt.artifact.identity, head);
  assert.match(verified.receipt.artifact.tree_sha || '', /^[0-9a-f]{40}$/);
  const opts = { repoDir: repo, contract, mergeSha: head, ciData: { status: 'pass', checks: ['unit'], head_sha: head } };
  for (const check of [checkIntegration, postMergeAudit]) {
    const control = check({ ...opts, receipt: verified.receipt });
    assert.equal(control.ok, true, JSON.stringify(control.blockers));
    for (const kind of ['fixture', 'pr', 'build']) {
      const receipt = { ...verified.receipt, artifact: { kind, identity: head } };
      const result = check({ ...opts, receipt });
      assert.equal(result.ok, false, check.name + ': ' + kind);
      assert.match(result.blockers.join(' '), /git-commit/);
    }
  }
});
