import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { reconcileGraph, transitionTask } from '../tools/lib/task-graph.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

const cli = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));

function candidate(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-landing-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  const opts = { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
  const git = (...args) => execFileSync('git', args, opts).trim();
  const write = (name, value) => fs.writeFileSync(path.join(repoDir, name), value);
  const sp = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--repo', repoDir, '--json'], opts);
    assert.equal(result.signal, null, result.stderr);
    return { exit: result.status, report: JSON.parse(result.stdout) };
  };
  cloneCachedGitRepo(repoDir, {
    commitSeed: true,
    commitMessage: 'test: check the candidate',
    userName: 'Landing fixture',
    userEmail: 'test@stackpowers.local',
    files: {
      'verify.mjs': "import assert from 'node:assert/strict';\nimport { value } from './value.mjs';\n" +
        "assert.equal(value, 42);\nconsole.log('verified');\n",
    },
  });
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'feature');
  write('value.mjs', 'export const value = 42;\n');
  git('add', 'value.mjs');
  git('commit', '-m', 'feat: implement value');
  const head = git('rev-parse', 'HEAD');
  const contract = {
    id: 'landing', revision: 1, endpoint: 'merged',
    verification: { driver: 'verify.mjs', strategy: 'cli', require_ci: true, independent_required: true },
    authority: { allow_write: true, allow_merge: true },
  };
  const proof = () => {
    const observed = execFileSync(process.execPath, ['verify.mjs'], opts).trim();
    write('.stackpowers/verify.log', observed);
    return createReceipt({
      contractId: contract.id, contractRevision: contract.revision, repoDir, verifierId: 'verify.mjs',
      verifierPath: path.join(repoDir, 'verify.mjs'), command: 'node verify.mjs', scenario: 'landing',
      properties: ['value'], actor: 'verifier', exitStatus: 0, expected: 'verified', observed,
      artifacts: ['.stackpowers/verify.log'], verdict: 'PASS',
    });
  };
  fs.mkdirSync(path.join(repoDir, '.stackpowers'));
  const receipt = proof();
  assert.equal(receipt.artifact.identity, head);
  const graph = {
    graph_id: 'landing', contract_ref: '.stackpowers/contract.json',
    nodes: [{
      id: 'A', title: 'Candidate', state: 'ACCEPTED', owner: 'worker', branch: 'feature',
      worktree: null, depends_on: [], invalidated_by: [],
      contract_ref: '.stackpowers/contract.json', evidence_ref: '.stackpowers/receipt.json',
    }],
  };
  const ciData = { head_sha: head, status: 'pass', checks: ['unit'] };
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  const ciPath = path.join(repoDir, '.stackpowers', 'ci.json');
  write(graph.contract_ref, JSON.stringify(contract));
  write(graph.nodes[0].evidence_ref, JSON.stringify(receipt));
  fs.writeFileSync(graphPath, JSON.stringify(graph));
  fs.writeFileSync(ciPath, JSON.stringify(ciData));
  const transition = (to, ...extra) => sp('task', 'transition', '--id', 'A', '--to', to, '--ci', ciPath, ...extra);
  const read = () => fs.readFileSync(graphPath, 'utf8');
  return { repoDir, git, sp, read, write, transition, proof, receipt, head, base, graph, ciData, contract };
}

test('CLI readiness is not inclusion, even with a green report and a shadowing tag', (t) => {
  const { git, head, base, read, transition } = candidate(t);
  assert.equal(git('rev-list', '--count', 'main..feature'), '1');
  const ready = transition('MERGE_READY');
  assert.equal(ready.exit, 0, JSON.stringify(ready.report));
  const before = read();
  assert.equal(transition('MERGED').exit, 1);
  git('tag', 'main', head);
  assert.equal(git('show-ref', '--verify', '--hash', 'refs/heads/main'), base);
  const result = transition('MERGED');
  assert.equal(result.exit, 1, JSON.stringify(result.report));
  assert.match(result.report.error, /not included.*main/i);
  assert.equal(read(), before, 'failed landing must not persist a new task state');
});

test('a preview ref, tag, checkout or revision expression is not a target branch', (t) => {
  const { repoDir, git, head, graph, ciData } = candidate(t);
  git('update-ref', 'refs/pull/42/merge', head);
  git('tag', 'preview', head);
  graph.nodes[0].state = 'MERGE_READY';
  for (const trunk of ['HEAD', 'refs/pull/42/merge', 'refs/tags/preview', 'feature~0', head, 'preview']) {
    const result = transitionTask({ repoDir, graph, id: 'A', to: 'MERGED', trunk, ciData });
    assert.equal(result.ok, false, trunk);
    const fake = structuredClone(graph);
    Object.assign(fake.nodes[0], { state: 'MERGED', merged_into: trunk, merged_sha: head });
    assert.equal(reconcileGraph(fake, { repoDir }).reconciled, false, trunk);
  }
});

test('reconciliation requires the named branch even when a same-name tag survives', (t) => {
  const { repoDir, git, head, graph, ciData } = candidate(t);
  git('branch', 'release/test', head);
  graph.nodes[0].state = 'MERGE_READY';
  const landed = transitionTask({ repoDir, graph, id: 'A', to: 'MERGED', trunk: 'release/test', ciData });
  assert.equal(landed.ok, true, landed.error);
  git('tag', 'release/test', head);
  git('branch', '-d', 'release/test');
  const result = reconcileGraph(landed.graph, { repoDir });
  assert.equal(result.reconciled, false);
  assert.ok(result.drifts.some((d) => d.code === 'EVIDENCE_STALE' && /release\/test/.test(d.message)));
});

test('a different branch containing the candidate cannot replace the declared or ready target', (t) => {
  const { repoDir, graph, ciData, head, git, read, transition } = candidate(t);
  git('branch', 'other', head);
  assert.equal(transition('MERGE_READY').exit, 0);
  const before = read();
  const redirected = transition('MERGED', '--trunk', 'other');
  assert.equal(redirected.exit, 1, JSON.stringify(redirected.report));
  assert.equal(read(), before);
  graph.integration_branch = 'main';
  for (const to of ['MERGE_READY', 'MERGED']) {
    graph.nodes[0].state = to === 'MERGED' ? 'MERGE_READY' : 'ACCEPTED';
    const result = transitionTask({ repoDir, graph, id: 'A', to, trunk: 'other', ciData });
    assert.equal(result.ok, false, to);
  }
  Object.assign(graph.nodes[0], { state: 'MERGED', merged_into: 'other', merged_sha: head });
  assert.equal(reconcileGraph(graph, { repoDir }).reconciled, false);
});

test('a new head with new passing evidence still needs its own readiness decision', (t) => {
  const { git, read, transition, sp, proof, write } = candidate(t);
  assert.equal(transition('MERGE_READY').exit, 0);
  const before = read();
  write('next.txt', 'more work\n');
  git('add', 'next.txt');
  git('commit', '-m', 'feat: advance the candidate');
  const newer = proof();
  write('.stackpowers/receipt.json', JSON.stringify(newer));
  write('.stackpowers/ci.json', JSON.stringify({ head_sha: newer.artifact.identity, status: 'pass', checks: ['unit'] }));
  git('checkout', 'main');
  git('merge', '--ff-only', 'feature');
  const result = transition('MERGED');
  assert.equal(result.exit, 1, JSON.stringify(result.report));
  assert.equal(read(), before);
  assert.equal(sp('graph', 'reconcile').report.reconciled, false);
});

test('CLI remembers an explicit ready target across merge, branch removal and trunk advance', (t) => {
  const { repoDir, git, head, sp, write, read, transition } = candidate(t);
  git('branch', 'release/test', 'main');
  const ready = transition('MERGE_READY', '--trunk', 'release/test');
  assert.equal(ready.exit, 0, JSON.stringify(ready.report));
  git('checkout', 'release/test');
  git('merge', '--no-ff', '-m', 'merge: land verified value', 'feature');
  git('branch', '-d', 'feature');
  write('next.txt', 'new work on the target\n');
  git('add', 'next.txt');
  git('commit', '-m', 'feat: advance the target');
  git('checkout', 'main');
  const landed = transition('MERGED');
  assert.equal(landed.exit, 0, JSON.stringify(landed.report));
  const saved = JSON.parse(read());
  assert.equal(saved.nodes[0].merged_into, 'release/test');
  assert.equal(saved.nodes[0].merged_sha, head);
  assert.equal(sp('graph', 'reconcile').exit, 0);
  git('branch', 'feature', 'main');
  assert.equal(sp('graph', 'reconcile').exit, 0, 'branch reuse must not rewrite the historical head');
  const shadow = structuredClone(saved);
  git('branch', 'other', head);
  shadow.nodes[0].merged_into = 'other';
  assert.equal(reconcileGraph(shadow, { repoDir }).reconciled, false);
  saved.nodes[0].ready_sha = git('rev-parse', 'main');
  assert.equal(reconcileGraph(saved, { repoDir }).reconciled, false);
});

test('legacy unpinned transitions still support explicit branches, not a conflicting authority', (t) => {
  const { repoDir, head, graph, ciData, contract, git } = candidate(t);
  git('checkout', 'main');
  git('merge', '--ff-only', 'feature');
  git('update-ref', 'refs/remotes/origin/main', head);
  graph.nodes[0].state = 'MERGE_READY';
  for (const trunk of ['main', 'refs/heads/main', 'refs/remotes/origin/main']) {
    const args = { repoDir, graph, id: 'A', to: 'MERGED', trunk, ciData };
    const landed = transitionTask(args);
    assert.equal(landed.ok, true, landed.error);
    assert.equal(reconcileGraph(landed.graph, { repoDir }).reconciled, true);
    const denied = transitionTask({ ...args, contract: { ...contract, endpoint: 'merge-ready' } });
    assert.equal(denied.exitCode, 1);
    assert.match(denied.error, /E13/);
  }
});

test('a successful queue request or simulated provider result is not landing proof', (t) => {
  const { git, base, head, transition, write, read } = candidate(t);
  assert.equal(transition('MERGE_READY').exit, 0);
  const before = read();
  for (const result of [
    { state: 'QUEUED', accepted: true },
    { state: 'MERGED', baseRefName: 'other', headRefOid: head },
    { state: 'MERGED', baseRefName: 'main', headRefOid: base },
    { state: 'MERGED', baseRefName: 'main', headRefOid: head, mergeCommit: { oid: head } },
  ]) {
    write('.stackpowers/ci.json', JSON.stringify({ status: 'pass', head_sha: head, checks: ['unit'], ...result }));
    assert.equal(transition('MERGED').exit, 1);
    assert.equal(read(), before);
  }
  git('checkout', 'main');
  git('merge', '--squash', 'feature');
  git('commit', '-m', 'feat: reproduce the same tree with a new identity');
  assert.equal(git('rev-parse', 'main^{tree}'), git('rev-parse', 'feature^{tree}'));
  assert.notEqual(git('rev-parse', 'main'), head);
  assert.equal(transition('MERGED').exit, 1, 'tree equality alone does not bind the old head to this commit');
  assert.equal(read(), before);
});

test('a PR or fixture receipt cannot substitute for a Git commit at landing', (t) => {
  const { repoDir, git, graph, receipt, ciData, write } = candidate(t);
  git('checkout', 'main');
  git('merge', '--ff-only', 'feature');
  graph.nodes[0].state = 'MERGE_READY';
  const args = { repoDir, graph, id: 'A', to: 'MERGED', ciData };
  const merged = transitionTask(args);
  assert.equal(merged.ok, true, merged.error);
  for (const kind of ['pr', 'fixture', 'build']) {
    const wrong = { ...receipt, artifact: { ...receipt.artifact, kind } };
    write(graph.nodes[0].evidence_ref, JSON.stringify(wrong));
    assert.equal(transitionTask(args).ok, false, kind);
    assert.equal(reconcileGraph(merged.graph, { repoDir }).reconciled, false, kind);
  }
});

test('damaged landing pins and annotated tag objects cannot impersonate a landed commit', (t) => {
  const { repoDir, git, head, graph, receipt, ciData, write } = candidate(t);
  git('checkout', 'main');
  git('merge', '--ff-only', 'feature');
  git('branch', '-d', 'feature');
  const node = graph.nodes[0];
  node.state = 'MERGED';
  assert.equal(reconcileGraph(graph, { repoDir }).reconciled, true, 'legacy: verified full receipt only');
  for (const invalid of [{ merged_sha: null }, { merged_into: null }, { merged_sha: head.slice(0, 12) }]) {
    const changed = { ...graph, nodes: [{ ...node, ...invalid }] };
    assert.equal(reconcileGraph(changed, { repoDir }).reconciled, false, JSON.stringify(invalid));
  }
  git('tag', '-a', 'test-object', '-m', 'fixture tag', head);
  const tag = git('rev-parse', 'refs/tags/test-object');
  assert.notEqual(tag, head);
  write(node.evidence_ref, JSON.stringify({ ...receipt, artifact: { kind: 'git-commit', identity: tag } }));
  assert.equal(reconcileGraph(graph, { repoDir }).reconciled, false);
  node.state = 'MERGE_READY';
  const result = transitionTask({ repoDir, graph, id: 'A', to: 'MERGED', ciData: { ...ciData, head_sha: tag } });
  assert.equal(result.ok, false);
});

test('a pinned MERGE_READY target must still exist, not just a same-name tag', (t) => {
  const { git, base, read, sp, transition } = candidate(t);
  git('branch', 'release/now', base);
  assert.equal(transition('MERGE_READY', '--trunk', 'release/now').exit, 0);
  const before = read();
  assert.equal(sp('graph', 'reconcile').exit, 0);
  git('tag', 'release/now', base);
  git('branch', '-d', 'release/now');
  const result = sp('graph', 'reconcile');
  assert.equal(result.exit, 1, JSON.stringify(result.report));
  assert.ok(result.report.drifts.some((d) => d.code === 'EVIDENCE_STALE' && /release\/now/.test(d.message)));
  assert.equal(read(), before);
  git('branch', 'release/now', base);
  assert.equal(sp('graph', 'reconcile').exit, 0);
});

test('CLI distinguishes a known unlanded head from blocked HEAD or CI evidence', (t) => {
  const { git, read, write, sp, transition, ciData } = candidate(t);
  assert.equal(transition('MERGE_READY').exit, 0);
  const before = read();
  write('.stackpowers/ci.json', JSON.stringify({ ...ciData, state: 'QUEUED' }));
  git('symbolic-ref', 'HEAD', 'refs/heads/unborn');
  const unknown = transition('MERGED');
  assert.equal(unknown.exit, 2, JSON.stringify(unknown.report));
  assert.match(unknown.report.error, /valid HEAD/i);
  assert.equal(read(), before);

  git('symbolic-ref', 'HEAD', 'refs/heads/feature');
  const unlanded = transition('MERGED');
  assert.equal(unlanded.exit, 1, JSON.stringify(unlanded.report));
  assert.match(unlanded.report.error, /E32: .*not included.*main/i);
  assert.equal(read(), before);

  git('checkout', 'main');
  git('merge', '--ff-only', 'feature');
  const queued = transition('MERGED');
  assert.equal(queued.exit, 2, JSON.stringify(queued.report));
  assert.equal(queued.report.integration.ci_status, 'pending');
  assert.equal(read(), before);
  const missing = sp('task', 'transition', '--id', 'A', '--to', 'MERGED');
  assert.equal(missing.exit, 2, JSON.stringify(missing.report));
  assert.equal(missing.report.integration.ci_status, 'unavailable');
  assert.equal(read(), before);

  write('.stackpowers/ci.json', JSON.stringify(ciData));
  assert.equal(transition('MERGED').exit, 0);
});
