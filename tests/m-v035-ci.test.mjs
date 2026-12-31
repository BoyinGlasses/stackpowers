import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildContractFixture, gitHeadSha, makeTempDir, makeTempGitRepo, runCmd, runSp, writeJson } from './e2e/_helpers.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';

const green = {
  __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS',
  detailsUrl: 'https://github.com/example/project/actions/runs/44/job/222',
  startedAt: '2026-01-01T00:04:00Z', completedAt: '2026-01-01T00:05:00Z',
};

function candidate(t) {
  const repoDir = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'verify.mjs'), `import assert from 'node:assert/strict';
import { escape } from './csv.mjs';
assert.equal(escape('a"b'), 'a""b');
`);
  }, { t });
  const git = (...args) => {
    const result = runCmd('git', args, { cwd: repoDir });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const base = gitHeadSha(repoDir);
  git('checkout', '-b', 'feature');
  fs.writeFileSync(path.join(repoDir, 'csv.mjs'), `export const escape = s => s.replaceAll('"', '""');\n`);
  git('add', 'csv.mjs');
  git('commit', '-m', 'feat: escape quotes');
  const head = gitHeadSha(repoDir);
  const contract = buildContractFixture({
    endpoint: 'merge-ready', verification: { strategy: 'node', driver: 'verify.mjs', require_ci: true },
  });
  const state = path.join(repoDir, '.stackpowers');
  const contractPath = path.join(state, 'contract.json');
  const outPath = path.join(state, 'receipt.json');
  writeJson(contractPath, contract);
  const verification = runVerifier({ repoDir, contract, driverPath: 'verify.mjs', outPath });
  assert.equal(verification.verdict, 'PASS', verification.error);
  assert.equal(verification.receipt.artifact.identity, head);

  // Substitute only the forge transport. Run the actual integration CLI, Git and receipt checks.
  const win = process.platform === 'win32';
  const gh = path.join(makeTempDir('sp-forge-', { t }), win ? 'gh.cmd' : 'gh');
  fs.writeFileSync(gh, win
    ? '@echo %*>.stackpowers\\request.txt\r\n@type ".stackpowers\\%1.json"\r\n'
    : '#!/bin/sh\necho "$*" > .stackpowers/request.txt\ncat ".stackpowers/$1.json"\n', { mode: 0o755 });
  const ciPath = path.join(state, 'ci.json');
  const check = (pr = {}, ci = {}, command = 'check') => {
    writeJson(path.join(state, 'pr.json'), {
      number: 42, state: 'OPEN', isDraft: false, headRefOid: head, baseRefName: 'main',
      mergeStateStatus: 'CLEAN', reviewDecision: 'APPROVED', reviewThreads: [],
      statusCheckRollup: [green], ...pr,
    });
    writeJson(ciPath, { status: 'pass', head_sha: head, checks: ['test'], ...ci });
    const res = runSp(['integration', command, '--repo', repoDir, '--contract', contractPath, '--receipt', outPath,
      '--pr', '42', '--gh-bin', gh, '--ci', ciPath, '--json'], { cwd: repoDir });
    assert.ok(res.json, res.stderr || res.stdout);
    assert.equal(res.status, res.json.exitCode, res.stdout);
    return res.json;
  };
  return { base, head, check, repoDir, git };
}

test('E10: a matching SHA cannot hide a conflicting head in the rollup or file', (t) => {
  const { check, base, head } = candidate(t);
  const bound = { ...green, commit: { oid: head }, head_sha: head };
  const passing = check({ statusCheckRollup: [bound] }, { sha: head });
  assert.equal(passing.ready, true, JSON.stringify(passing.blockers));
  for (const result of [
    check({ statusCheckRollup: [{ ...bound, head_sha: base }] }),
    check({ statusCheckRollup: [{ ...bound, commit_sha: base }] }),
    check({}, { sha: base }),
    check({}, { checks: [{ name: 'test', status: 'pass', head_sha: head, commit_sha: base }] }),
  ]) {
    assert.equal(result.ready, false, JSON.stringify(result.ci_checks));
    assert.equal(result.exitCode, 1);
    assert.equal(result.ci_sha_fresh, false);
    assert.match(result.blockers.join(' '), /Stale CI/);
  }
});

const red = {
  ...green, conclusion: 'FAILURE', detailsUrl: 'https://github.com/example/project/actions/runs/44/job/111',
  startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z',
};

test('E26: only distinct completed attempts of the same workflow run supersede a failure', (t) => {
  const { check } = candidate(t);
  const babysit = (statusCheckRollup) => check({ statusCheckRollup }, {}, 'babysit');
  for (const pair of [[green, red], [red, green]]) {
    const retry = babysit(pair);
    assert.equal(retry.ready, true, JSON.stringify(retry.blockers));
    assert.equal(retry.action, 'ready-to-proceed');
    assert.deepEqual(retry.live_pr.flaky_reruns, ['test']);
  }
  for (const attempts of [
    [{ ...red, workflowName: 'Release' }, green],
    [{ ...red, workflowName: '' }, { ...green, workflowName: '' }],
    [{ ...red, detailsUrl: green.detailsUrl }, green],
    [{ ...red, startedAt: green.startedAt }, green],
    [{ ...red, startedAt: undefined }, green],
    [red, { ...green, detailsUrl: green.detailsUrl.replace('/222', '/333'),
      startedAt: '2026-01-01T00:00:30Z', completedAt: '2026-01-01T00:03:00Z' }, green],
  ]) {
    const result = babysit(attempts);
    assert.equal(result.ready, false, JSON.stringify(attempts));
    assert.equal(result.action, 'fix-ci');
    assert.equal(result.ci_status, 'fail');
    assert.equal(result.ci_passed, false);
  }
});

test('E10: a green summary cannot substitute for missing required checks', (t) => {
  const { check } = candidate(t);
  for (const result of [
    check({ statusCheckRollup: [] }),
    check({}, { checks: [] }),
    check({}, { checks: undefined }),
    check({}, { checks: [' '] }),
  ]) {
    assert.equal(result.exitCode, 2, JSON.stringify(result));
    assert.equal(result.ready, false);
    assert.equal(result.ci_status, 'unavailable');
    assert.equal(result.ci_passed, false);
  }
});

test('E10: a required check cannot stay anonymous in a report', (t) => {
  const { check } = candidate(t);
  const result = check({}, { checks: [{ status: 'pass' }] });
  assert.equal(result.ready, false);
  assert.equal(result.ci_passed, false);
  assert.match(result.blockers.join(' '), /unnamed-check/);
});

test('E10: a head change during review lookup invalidates an otherwise green PR', (t) => {
  const { check, repoDir, base, head } = candidate(t);
  const review = (headRefOid) => {
    const reviewThreads = { nodes: [], pageInfo: { hasNextPage: false } };
    writeJson(path.join(repoDir, '.stackpowers', 'api.json'), {
      data: { repository: { pullRequest: { headRefOid, reviewThreads } } },
    });
    return check({ url: 'https://github.com/example/project/pull/42', reviewThreads: undefined });
  };
  assert.equal(review(head).ready, true);
  assert.match(fs.readFileSync(path.join(repoDir, '.stackpowers', 'request.txt'), 'utf8'), /api graphql.*headRefOid/);
  const changed = review(base);
  assert.equal(changed.ready, false);
  assert.equal(changed.exitCode, 2);
  assert.match(changed.blockers.join(' '), /headRefOid/);
});

test('E26: explicit attempt numbers must agree and increase in completion order', (t) => {
  const { check } = candidate(t);
  const attempt = (job, number) => ({ ...job, detailsUrl: job.detailsUrl.replace('/job/', '/attempts/' + number + '/job/') });
  const prior = attempt(red, 1);
  const retry = attempt(green, 2);
  for (const statusCheckRollup of [[retry, prior], [prior, retry], [red, green]]) {
    const result = check({ statusCheckRollup });
    assert.equal(result.ready, true, JSON.stringify(result.blockers));
    assert.deepEqual(result.live_pr.flaky_reruns, ['test']);
  }
  for (const statusCheckRollup of [
    [prior, attempt(green, 1)],
    [attempt(red, 2), attempt(green, 1)],
    [prior, green],
    [red, retry],
    [prior, { ...retry, runAttempt: 1 }],
    [{ ...red, run_attempt: 3 }, { ...green, run_attempt: 2 }],
    [prior, { ...retry, run_id: 45 }],
  ]) {
    const result = check({ statusCheckRollup });
    assert.equal(result.exitCode, 1, JSON.stringify(statusCheckRollup));
    assert.equal(result.ci_status, 'fail');
    assert.equal(result.ready, false);
    assert.deepEqual(result.live_pr.flaky_reruns, []);
  }
});

test('E10: a passing status cannot mask a failing conclusion or state', (t) => {
  const { check, head } = candidate(t);
  const file = (fields) => check({}, { checks: [{ name: 'linux', head_sha: head, ...fields }] });
  assert.equal(file({ status: 'pass', conclusion: 'SUCCESS' }).ready, true);
  for (const result of [
    file({ status: 'pass', conclusion: 'FAILURE' }),
    file({ status: 'pass', state: 'ERROR' }),
    file({ status: 'fail', conclusion: 'SUCCESS' }),
    check({}, { status: 'pass', conclusion: 'FAILURE' }),
    check({ statusCheckRollup: [{ ...green, state: 'FAILURE' }] }),
  ]) {
    assert.equal(result.exitCode, 1, JSON.stringify(result.ci_checks));
    assert.equal(result.ready, false);
    assert.equal(result.ci_status, 'fail');
  }
  assert.equal(file({ status: 'pass', state: 'PENDING' }).waiting, true);
});
