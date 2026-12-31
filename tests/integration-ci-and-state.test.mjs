// Consolidated domain test suite: integration-ci-and-state.test.mjs
// Merged from: m-v032-integration-state.test.mjs, m-v035-ci.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCachedRepoFactory } from './_helpers.mjs';
import {
  buildContractFixture,
  gitHeadSha,
  makeTempDir,
  makeTempGitRepo,
  runCmd,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { checkIntegration } from '../tools/lib/integration/merge-eligibility.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';

// ============================================================================
// Section: m-v032-integration-state.test.mjs
// ============================================================================
{
const cloneIntegrationStateRepo = createCachedRepoFactory('sp-integration-state-', (repoDir) => {
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@stackpowers.local');
  git('config', 'user.name', 'Integration fixture');
  git('config', 'commit.gpgsign', 'false');
  const verifierPath = path.join(repoDir, 'verify.mjs');
  fs.writeFileSync(verifierPath, "import assert from 'node:assert/strict';\n" +
    "import { value } from './feature.mjs';\nassert.equal(value, 42);\nconsole.log('verified');\n");
  git('add', 'verify.mjs');
  git('commit', '-m', 'test: verify the candidate');
  git('checkout', '-b', 'feature');
  fs.writeFileSync(path.join(repoDir, 'feature.mjs'), 'export const value = 42;\n');
  git('add', 'feature.mjs');
  git('commit', '-m', 'feat: provide a candidate');
  const head = git('rev-parse', 'HEAD');
  const contract = {
    id: 'integration-state', revision: 1, endpoint: 'merged',
    verification: { driver: 'verify.mjs', strategy: 'cli', require_ci: true, independent_required: true },
    authority: { allow_write: true, allow_merge: true },
  };
  const observed = execFileSync(process.execPath, ['verify.mjs'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const receipt = createReceipt({
    contractId: contract.id, contractRevision: 1, repoDir, verifierId: 'verify.mjs', verifierPath,
    command: 'node verify.mjs', scenario: 'integration', properties: ['value'], actor: 'verifier',
    exitStatus: 0, expected: 'verified', observed, artifacts: ['.stackpowers/verify.log'], verdict: 'PASS',
  });
  const stateDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'verify.log'), observed);
  fs.writeFileSync(path.join(stateDir, 'contract.json'), JSON.stringify(contract));
  fs.writeFileSync(path.join(stateDir, 'receipt.json'), JSON.stringify(receipt));
  return { head, contract, receipt };
});

function makeRepo(t) {
  const { repoDir, head, contract, receipt } = cloneIntegrationStateRepo(t);
  const git = (...args) => execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const stateDir = path.join(repoDir, '.stackpowers');
  return { repoDir, git, head, contract: structuredClone(contract), receipt: structuredClone(receipt), stateDir };
}

const greenCheck = {
  __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS',
  startedAt: '2026-01-01T00:04:00Z', completedAt: '2026-01-01T00:05:00Z',
  detailsUrl: 'https://github.com/example/project/actions/runs/44/job/222',
};

function makePr(t) {
  const { repoDir, stateDir, head, contract, receipt, git } = makeRepo(t);
  // Fixture transport only: no PATH lookup or remote calls.
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-gh-'));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const ghBin = path.join(fixture, windows ? 'gh.cmd' : 'gh');
  fs.writeFileSync(ghBin, windows
    ? '@echo %*>"%~dp0request.txt"\r\n@type "%~dp0%1.json"\r\n'
    : '#!/bin/sh\ndir="$(dirname "$0")"\necho "$*" > "$dir/request.txt"\ncat "$dir/$1.json"\n', { mode: 0o755 });
  const write = (overrides) => fs.writeFileSync(path.join(fixture, 'pr.json'), JSON.stringify({
    number: 42, state: 'OPEN', headRefOid: head, baseRefName: 'main', mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED', reviewThreads: [], statusCheckRollup: [greenCheck], ...overrides,
  }));
  const check = (overrides, local = {}) => {
    write(overrides);
    return checkIntegration({ repoDir, pr: '42', ghBin, contract, receipt, ...local });
  };
  const ciPath = path.join(stateDir, 'ci.json');
  fs.writeFileSync(ciPath, JSON.stringify({ status: 'pass', head_sha: head, checks: ['unit'] }));
  return { check, write, repoDir, stateDir, head, ghBin, ciPath, git };
}

test('CLEAN is not CI evidence, even alongside a green report; optional local CI stays skipped', (t) => {
  const { check, repoDir, ciPath } = makePr(t);
  for (const [statusCheckRollup, local] of [[[], {}], [null, { ciPath }]]) {
    const missing = check({ statusCheckRollup }, local);
    assert.equal(missing.exitCode, 2, JSON.stringify(missing));
    assert.equal(missing.ci_status, 'unavailable');
    assert.equal(missing.ci_passed, false);
    assert.equal(missing.ready, false);
  }
  const optional = checkIntegration({ repoDir, endpoint: 'accepted', requireCi: false });
  assert.equal(optional.ready, true, JSON.stringify(optional.blockers));
  assert.equal(optional.ci_status, 'skipped-local');
  assert.equal(optional.ci_passed, false);
});

function runPrCheck({ repoDir, stateDir, ghBin, ciPath }, ...args) {
  const cli = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));
  return spawnSync(process.execPath, [
    cli, 'integration', 'check', '--repo', repoDir, '--pr', '42', '--gh-bin', ghBin, '--ci', ciPath,
    '--contract', path.join(stateDir, 'contract.json'), '--receipt', path.join(stateDir, 'receipt.json'), ...args, '--json',
  ], { cwd: repoDir, encoding: 'utf8' });
}

test('integration check --pr binds the live base branch to the requested trunk, not its SHA', (t) => {
  const fixture = makePr(t);
  const baseRefName = 'release/0.3.2';
  fixture.git('branch', baseRefName, 'main');
  fixture.write({ baseRefName });
  const wrong = runPrCheck(fixture, '--trunk', 'main');
  assert.equal(wrong.status, 1, wrong.stdout + wrong.stderr);
  const report = JSON.parse(wrong.stdout);
  assert.equal(report.ready, false);
  assert.equal(report.ci_passed, true);
  assert.match(report.blockers.join(' '), /baseRefName.*release\/0\.3\.2.*main/);
  for (const base of [null, '', undefined]) {
    const missing = fixture.check({ baseRefName: base });
    assert.equal(missing.status, 'BLOCKED');
    assert.match(missing.blockers.join(' '), /baseRefName/);
  }
  for (const trunk of [baseRefName, 'refs/heads/' + baseRefName]) {
    const match = fixture.check({ baseRefName }, { trunk });
    assert.equal(match.ready, true, JSON.stringify(match.blockers));
  }
});

test('integration check --pr cannot replace live red with a green --ci file', (t) => {
  const fixture = makePr(t);
  fixture.write({ statusCheckRollup: [{ ...greenCheck, conclusion: 'FAILURE' }] });
  const res = runPrCheck(fixture);
  assert.equal(res.status, 1, res.stdout + res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ready, false);
  assert.equal(parsed.ci_status, 'fail');
  assert.equal(parsed.ci_passed, false);
  assert.ok(parsed.blockers.some((b) => /failed.*test/i.test(b)));
});

test('pending live CI waits; every supplied source must agree before readiness', (t) => {
  const { check, head, ciPath } = makePr(t);
  const waiting = check({ statusCheckRollup: [{ ...greenCheck, status: 'IN_PROGRESS', conclusion: '' }] }, { ciPath });
  assert.equal(waiting.exitCode, 2);
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.ci_passed, false);
  const failed = check({}, { ciData: { status: 'fail', head_sha: head } });
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.ci_passed, false);
  const verified = check({}, { ciPath });
  assert.equal(verified.ready, true, JSON.stringify(verified.blockers));
  assert.equal(verified.ci_passed, true);
  assert.equal(verified.ci_sha_fresh, true);
});

test('only an eligible open PR can be ready, even when all visible checks passed', (t) => {
  const { check } = makePr(t);
  const cases = [
    [{ state: 'CLOSED' }, /CLOSED/],
    [{ state: 'MERGED' }, /MERGED/],
    [{ mergeStateStatus: 'DIRTY' }, /DIRTY/],
    [{ mergeStateStatus: 'BLOCKED' }, /BLOCKED/],
    [{ mergeStateStatus: 'UNKNOWN' }, /UNKNOWN/],
    [{ isDraft: true }, /draft/i],
    [{ reviewDecision: 'REVIEW_REQUIRED' }, /REVIEW_REQUIRED/],
    [{ reviewDecision: 'CHANGES_REQUESTED' }, /CHANGES_REQUESTED/],
    [{ reviewThreads: null }, /REVIEW_THREADS_UNAVAILABLE/],
  ];
  for (const [overrides, diagnosis] of cases) {
    const result = check(overrides);
    assert.equal(result.ready, false, JSON.stringify(overrides));
    assert.match(result.blockers.join(' '), diagnosis);
  }
  assert.equal(check({ reviewDecision: '' }).ready, true, 'no review requirement on a clean PR');
});

test('integration check --pr cannot clear reviews from a partial GraphQL page', (t) => {
  const fixture = makePr(t);
  const transport = path.dirname(fixture.ghBin);
  const pr = { url: 'https://github.com/example/project/pull/42', reviewThreads: undefined };
  const respond = (reviewThreads, errors) => fs.writeFileSync(path.join(transport, 'api.json'), JSON.stringify({
    data: { repository: { pullRequest: { reviewThreads } } }, errors,
  }));
  const nodes = Array.from({ length: 100 }, () => ({ isResolved: true }));
  const partial = { nodes, pageInfo: { hasNextPage: true } };
  fixture.write(pr);
  respond(partial);
  const result = runPrCheck(fixture);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, false);
  assert.equal(report.live_pr.unresolved_threads, 'unavailable');
  assert.match(report.blockers.join(' '), /REVIEW_THREADS_UNAVAILABLE/);
  assert.match(fs.readFileSync(path.join(transport, 'request.txt'), 'utf8'), /api graphql.*pageInfo\s*\{\s*hasNextPage/);

  const pageInfo = { hasNextPage: false };
  for (const page of [{ nodes }, { nodes, pageInfo: {} }, { nodes: [null], pageInfo }, { nodes: [{}], pageInfo }]) {
    respond(page);
    assert.equal(fixture.check(pr).status, 'BLOCKED');
  }
  respond({ nodes, pageInfo }, [{ message: 'Partial GraphQL result' }]);
  assert.equal(fixture.check(pr).status, 'BLOCKED');
  respond({ nodes: [{ isResolved: false }], pageInfo });
  assert.equal(fixture.check(pr).status, 'FAILED');
  respond({ nodes, pageInfo });
  assert.equal(fixture.check(pr).ready, true);
  assert.equal(fixture.check({ reviewThreads: partial }).ready, false);
  assert.equal(fixture.check({ reviewThreads: { nodes: [], pageInfo } }).ready, true);
});

test('a live PR and every declared check identity need the exact candidate head', (t) => {
  const { check, head } = makePr(t);
  const other = (head[0] === '0' ? '1' : '0') + head.slice(1);
  for (const headRefOid of [null, head.slice(0, 12), other]) {
    const result = check({ headRefOid });
    assert.equal(result.ready, false, JSON.stringify({ headRefOid }));
    assert.match(result.blockers.join(' '), /headRefOid/i);
  }
  for (const binding of [{ commit: { oid: other } }, { head_sha: other }, { commit: { oid: head.slice(0, 12) } }]) {
    const result = check({ statusCheckRollup: [{ ...greenCheck, ...binding }] });
    assert.equal(result.ci_sha_fresh, false, JSON.stringify(binding));
    assert.equal(result.ready, false);
  }
  const valid = check({ statusCheckRollup: [{ ...greenCheck, commit: { oid: head } }] });
  assert.equal(valid.ready, true, JSON.stringify(valid.blockers));
});

const failedCheck = {
  ...greenCheck, conclusion: 'FAILURE',
  startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:01:00Z',
  detailsUrl: 'https://github.com/example/project/actions/runs/44/job/111',
};

test('same-name jobs from different workflows, runs or heads cannot erase a failure', (t) => {
  const { check } = makePr(t);
  for (const different of [
    { workflowName: 'Release' },
    { detailsUrl: 'https://github.com/example/project/actions/runs/55/job/111' },
    { commit: { oid: '0'.repeat(40) } },
    { __typename: 'StatusContext', name: undefined, context: 'test', state: 'FAILURE' },
  ]) {
    const result = check({ statusCheckRollup: [{ ...failedCheck, ...different }, greenCheck] });
    assert.equal(result.ready, false, JSON.stringify(different));
    assert.equal(result.ci_status, 'fail');
    assert.deepEqual(result.live_pr.flaky_reruns, []);
    assert.equal(result.ci_checks.length, 2);
  }
});

test('ambiguous order, overlapping jobs, missing identity and incomplete status cannot grant readiness', (t) => {
  const { check } = makePr(t);
  for (const statusCheckRollup of [
    [{ ...failedCheck, completedAt: greenCheck.completedAt }, greenCheck],
    [{ ...failedCheck, completedAt: '2026-01-01T00:04:30Z' }, greenCheck],
    [{ ...failedCheck, detailsUrl: '' }, { ...greenCheck, detailsUrl: '' }],
    [{ ...failedCheck, conclusion: '', status: 'QUEUED' }, greenCheck],
    [{ ...greenCheck, name: '' }],
    [null, greenCheck],
  ]) {
    assert.equal(check({ statusCheckRollup }).ready, false, JSON.stringify(statusCheckRollup));
  }
});

test('a verified rerun stays diagnostic and a successful status context remains eligible', (t) => {
  const { check } = makePr(t);
  const result = check({ statusCheckRollup: [
    greenCheck, failedCheck, { __typename: 'StatusContext', context: 'style', state: 'SUCCESS' },
  ] });
  assert.equal(result.ready, true, JSON.stringify(result.blockers));
  assert.equal(result.ci_passed, true);
  assert.equal(result.ci_checks.length, 2);
  assert.deepEqual(result.live_pr.flaky_reruns, ['test']);
  assert.ok(result.warnings.some((w) => /CI_FLAKE_RERUN_DETECTED/.test(w)));
});
}

// ============================================================================
// Section: m-v035-ci.test.mjs
// ============================================================================
{
const green = {
  __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS',
  detailsUrl: 'https://github.com/example/project/actions/runs/44/job/222',
  startedAt: '2026-01-01T00:04:00Z', completedAt: '2026-01-01T00:05:00Z',
};

const cloneCandidateRepo = createCachedRepoFactory('sp-ci-cand-', (repoDir) => {
  const seed = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, 'verify.mjs'), `import assert from 'node:assert/strict';
import { escape } from './csv.mjs';
assert.equal(escape('a"b'), 'a""b');
`);
  });
  try {
    fs.cpSync(seed, repoDir, { recursive: true });
  } finally {
    fs.rmSync(seed, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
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
  return { base, head };
});

function candidate(t) {
  const { repoDir, base, head } = cloneCandidateRepo(t);
  const git = (...args) => {
    const result = runCmd('git', args, { cwd: repoDir });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const state = path.join(repoDir, '.stackpowers');
  const contractPath = path.join(state, 'contract.json');
  const outPath = path.join(state, 'receipt.json');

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
}
