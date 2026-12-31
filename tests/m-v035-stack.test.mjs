import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { buildContractFixture, makeTempDir, makeTempGitRepo, readJson, runSp, writeJson } from './e2e/_helpers.mjs';

// Both branches have genuine, different, verified commits. Only A is accepted.
// The offline CI file simulates forge checks; no remote or live model is used.
function stack(t) {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\n');
    // Receipts bind exact verifier bytes across Git worktree checkouts.
    fs.writeFileSync(path.join(dir, '.gitattributes'), '/verify.mjs text eol=lf\n');
    fs.writeFileSync(path.join(dir, 'verify.mjs'), [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "assert.match(fs.readFileSync('fields.csv', 'utf8').trim(), /^id,name(,note)?$/);",
    ].join('\n'));
  }, { t });
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const contract_ref = '.stackpowers/contract.json';
  const contract = buildContractFixture({
    endpoint: 'merged', authority: { allow_write: true, allow_merge: true },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
  });
  const graphPath = path.join(repo, '.stackpowers/task-graph.json');
  const ciPath = path.join(repo, '.stackpowers/ci.json');
  writeJson(path.join(repo, contract_ref), contract);
  writeJson(ciPath, { status: 'pass', checks: [{ name: 'unit', status: 'pass' }] });

  function slice(id, state, depends_on, fields) {
    const branch = 'feature/' + id;
    git('checkout', '-qb', branch);
    fs.writeFileSync(path.join(repo, 'fields.csv'), fields + '\n');
    git('add', 'fields.csv');
    git('commit', '-qm', 'feat: add ' + id);
    const evidence_ref = '.stackpowers/runs/' + id + '/receipt.json';
    const proof = runVerifier({ repoDir: repo, contract, driverPath: 'verify.mjs', outPath: path.join(repo, evidence_ref) });
    assert.equal(proof.verdict, 'PASS', JSON.stringify(proof));
    assert.equal(proof.receipt.artifact.identity, git('rev-parse', branch));
    return { id, title: id, state, branch, owner: 'owner-' + id, worktree: null,
      contract_ref, evidence_ref, depends_on, invalidated_by: [] };
  }
  const a = slice('A', 'ACCEPTED', [], 'id,name');
  const b = slice('B', 'PENDING', ['A'], 'id,name,note');
  const graph = { graph_id: 'fields', integration_branch: 'main', contract_ref, nodes: [b, a] };
  const save = () => writeJson(graphPath, graph);
  save();

  function cli(args, expected = 0) {
    const result = runSp([...args, '--repo', repo, '--json'], { cwd: repo });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.ok(result.json, result.stdout);
    return result.json;
  }
  return { repo, git, a, b, graph, graphPath, ciPath, save, cli };
}

test('E09: readiness inspects the pending leaf without putting it in the merge order', (t) => {
  const { repo, git, a, b, graph, graphPath, ciPath, cli, save } = stack(t);
  const inspect = ['integration', 'ship-stack', '--ci', ciPath];
  const report = cli(inspect);
  assert.equal(report.ready, true);
  assert.deepEqual(report.order, ['A', 'B']);
  assert.deepEqual(report.merge_order, [{ id: 'A', branch: a.branch }]);
  assert.deepEqual(report.pending, ['B']);
  assert.equal(git('branch', '--show-current'), b.branch);
  assert.deepEqual(readJson(graphPath), graph);

  b.evidence_ref = null;
  save();
  const contractPath = path.join(repo, graph.contract_ref);
  const contract = readJson(contractPath);
  for (const [independent, exit] of [[true, 1], [false, 2]]) {
    contract.verification.independent_required = independent;
    writeJson(contractPath, contract);
    const missing = cli(inspect, exit);
    assert.equal(missing.blocked_at, 'B');
    assert.match(missing.results[1].blockers.join(' '), /evidence receipt/);
    assert.deepEqual(missing.merge_order, []);
  }
});

test('E27: unresolved edges block ship-stack inspection before any checkout', (t) => {
  const { a, b, git, graph, graphPath, ciPath, save, cli } = stack(t);
  const base = git('rev-parse', 'main');
  const pending = { ...a, state: 'PENDING' };
  for (const [upstream, downstream] of [
    [pending, { ...b, state: 'ACCEPTED' }],
    [pending, { ...b, state: 'MERGED' }],
    [a, { ...b, state: 'MERGED', depends_on: ['missing'] }],
    [a, { ...b, state: 'MERGED', invalidated_by: ['A'] }],
    [a, { ...b, state: 'ACCEPTED', depends_on: null }],
    [a, { ...b, state: 'ACCEPTED', depends_on: 'A' }],
    [a, { ...b, state: 'ACCEPTED', depends_on: ['missing'] }],
  ]) {
    graph.nodes = [downstream, upstream];
    save();
    const report = cli(['integration', 'ship-stack', '--ci', ciPath], 1);
    assert.equal(report.blocked_at, 'B');
    assert.equal(report.ready, false);
    assert.deepEqual(report.merge_order, []);
    assert.equal(git('branch', '--show-current'), b.branch);
    assert.equal(git('rev-parse', 'main'), base);
    assert.deepEqual(readJson(graphPath), graph);
  }
});

test('CLI integration ship-stack human output reports order, candidates, and pending slices without mutating main', (t) => {
  const { repo, git, ciPath } = stack(t);
  const start = git('rev-parse', 'main');
  const out = runSp(['integration', 'ship-stack', '--ci', ciPath, '--repo', repo], { cwd: repo });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /order=\[A, B\].*candidates=\[A\].*pending=\[B\]/);
  assert.equal(git('rev-parse', 'main'), start);
});

test('E13: ship-stack allows readiness inspection for a merge-ready contract and audit checks trunk inclusion', (t) => {
  const { repo, git, a, b, graph, save, cli, ciPath } = stack(t);
  const contract = readJson(path.join(repo, graph.contract_ref));
  contract.endpoint = 'merge-ready';
  contract.authority.allow_merge = false;
  a.contract_ref = '.stackpowers/prepare-only.json';
  writeJson(path.join(repo, a.contract_ref), contract);
  save();
  assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);

  // integration audit confirms unmerged branches are not in main
  for (const node of [a, b]) {
    const audit = cli(['integration', 'audit', '--trunk', 'main', '--merge-sha', git('rev-parse', node.branch),
      '--receipt', node.evidence_ref, '--contract', node.contract_ref], 1);
    assert.equal(audit.merged_into_trunk, false);
  }
});

test('E07: ship-stack accepts equivalence-justified receipt on B while preserving commit binding', (t) => {
  const { repo, git, a, b, graph, save, cli, ciPath } = stack(t);
  const proofPath = path.join(repo, b.evidence_ref);
  graph.nodes = [{ ...b, state: 'ACCEPTED' }, a];
  fs.writeFileSync(path.join(repo, 'notes.md'), 'Documentation only.\n');
  git('add', 'notes.md');
  git('commit', '-qm', 'docs: add notes');
  const proof = readJson(proofPath);
  proof.equivalence_justification = { reason: 'documentation only', approved_by: 'external-reviewer' };
  writeJson(proofPath, proof);
  save();
  assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);
});
