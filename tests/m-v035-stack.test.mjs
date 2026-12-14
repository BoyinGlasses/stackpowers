import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runVerifier } from '../tools/lib/verifier-runner.mjs';
import { buildContractFixture, makeTempGitRepo, readJson, runSp, writeJson } from './e2e/_helpers.mjs';

// Both branches have genuine, different, verified commits. Only A is accepted.
// The offline CI file simulates forge checks; no remote or live model is used.
function stack(t) {
  const repo = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\n');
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
  const merge = ['swarm', 'merge', '--authority', 'merged', '--ci', ciPath];
  return { repo, git, a, b, graph, graphPath, ciPath, save, cli, merge };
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

test('E27: unresolved edges block inspection and execution before any checkout', (t) => {
  const { a, b, git, graph, graphPath, ciPath, save, cli, merge } = stack(t);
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
    for (const args of [[...merge, '--dry-run'], merge]) {
      assert.equal(cli(args, 1).code, 'SHIP_STACK_BLOCKED');
    }
    assert.equal(git('branch', '--show-current'), b.branch);
    assert.equal(git('rev-parse', 'main'), base);
    assert.deepEqual(readJson(graphPath), graph);
  }
});

test('E09: a pending leaf stays unmerged even with passing branch proof and CI', (t) => {
  const { repo, git, a, b, graph, graphPath, cli, merge } = stack(t);
  const base = git('rev-parse', 'main');
  const preview = cli([...merge, '--dry-run']);
  assert.deepEqual(preview.merge_order, [{ id: 'A', branch: a.branch }]);
  assert.equal(git('branch', '--show-current'), b.branch);
  assert.equal(git('rev-parse', 'main'), base);
  assert.deepEqual(readJson(graphPath), graph);
  const result = cli(merge);
  assert.equal(result.merged_count, 1);
  assert.deepEqual(result.merged, [{ id: 'A', branch: a.branch, merged_sha: git('rev-parse', a.branch) }]);
  assert.equal(git('show', 'main:fields.csv'), 'id,name');
  const [leaf, landed] = readJson(graphPath).nodes;
  assert.deepEqual(leaf, b);
  assert.equal(landed.state, 'MERGED');
  const events = fs.readFileSync(path.join(repo, '.stackpowers/runs/dispatch-ledger.jsonl'), 'utf8')
    .trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(events.filter((e) => e.kind === 'MERGED').map((e) => e.task_id), ['A']);
  for (const node of [a, b]) {
    const audit = cli(['integration', 'audit', '--trunk', 'main', '--merge-sha', git('rev-parse', node.branch),
      '--receipt', node.evidence_ref, '--contract', node.contract_ref], node === a ? 0 : 1);
    assert.equal(audit.merged_into_trunk, node === a);
  }
  assert.equal(cli(['graph', 'reconcile']).reconciled, true);
  assert.deepEqual(preview.pending, ['B']);
  assert.deepEqual(result.pending, ['B']);
  assert.equal(result.stack_landed, false);
});

test('E09: no eligible candidates means no checkout or completion claim', (t) => {
  const { git, b, graph, graphPath, save, cli, merge } = stack(t);
  graph.nodes = [{ ...b, depends_on: [] }];
  save();
  const before = git('rev-parse', 'main');
  assert.deepEqual(cli([...merge, '--dry-run']).merge_order, []);
  const result = cli(merge, 2);
  assert.equal(result.code, 'NO_MERGE_CANDIDATES');
  assert.equal(result.stack_landed, false);
  assert.deepEqual(result.pending, ['B']);
  assert.equal(git('branch', '--show-current'), b.branch);
  assert.equal(git('rev-parse', 'main'), before);
  assert.deepEqual(readJson(graphPath), graph);
});

test('E09: a fully eligible stack lands both commits in dependency order', (t) => {
  const { git, b, graphPath, save, cli, merge } = stack(t);
  b.state = 'MERGE_READY';
  save();
  const result = cli(merge);
  assert.deepEqual(result.merged.map((n) => n.id), ['A', 'B']);
  assert.equal(git('show', 'main:fields.csv'), 'id,name,note');
  assert.deepEqual(readJson(graphPath).nodes.map((n) => n.state), ['MERGED', 'MERGED']);
  assert.equal(cli(['graph', 'reconcile']).reconciled, true);
  assert.deepEqual(result.pending, []);
  assert.equal(result.stack_landed, true);
});

test('CLI distinguishes inspection, a dry run and the actual partial merge', (t) => {
  const { repo, git, ciPath, merge } = stack(t);
  function display(args) {
    const out = runSp([...args, '--repo', repo], { cwd: repo });
    assert.equal(out.status, 0, out.stdout + out.stderr);
    return out.stdout;
  }
  const start = git('rev-parse', 'main');
  const inspection = display(['integration', 'ship-stack', '--ci', ciPath]);
  assert.match(inspection, /order=\[A, B\].*candidates=\[A\].*pending=\[B\]/);
  const dryRun = display([...merge, '--dry-run']);
  assert.match(dryRun, /dry-run.*planned=1.*pending=\[B\]/);
  assert.doesNotMatch(dryRun, /merged=|landed=true/);
  assert.equal(git('rev-parse', 'main'), start);
  assert.match(display(merge), /merged=1.*pending=\[B\].*stack_landed=false/);
});

test('E13: a graph merge grant cannot override a candidate limited to readiness', (t) => {
  const { repo, git, a, graph, graphPath, save, cli, merge, ciPath } = stack(t);
  const contract = readJson(path.join(repo, graph.contract_ref));
  contract.endpoint = 'merge-ready';
  contract.authority.allow_merge = false;
  a.contract_ref = '.stackpowers/prepare-only.json';
  writeJson(path.join(repo, a.contract_ref), contract);
  save();
  const before = git('rev-parse', 'main');
  assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);
  for (const args of [[...merge, '--dry-run'], merge]) {
    const result = cli(args, 1);
    assert.equal(result.ship_stack.blocked_at, 'A');
    assert.match(result.ship_stack.results[0].blockers.join(' '), /E13/);
    assert.equal(git('rev-parse', 'main'), before);
    assert.deepEqual(readJson(graphPath), graph);
  }
});

test('E13: a pending leaf is only inspected, so it needs no merge grant', (t) => {
  const { repo, b, graph, graphPath, save, cli, merge } = stack(t);
  const contract = readJson(path.join(repo, graph.contract_ref));
  contract.endpoint = 'merge-ready';
  contract.authority.allow_merge = false;
  b.contract_ref = '.stackpowers/inspect-only.json';
  writeJson(path.join(repo, b.contract_ref), contract);
  save();
  assert.deepEqual(cli([...merge, '--dry-run']).pending, ['B']);
  const batch = cli(merge);
  assert.deepEqual(batch.merged.map((n) => n.id), ['A']);
  assert.equal(batch.stack_landed, false);
  assert.deepEqual(readJson(graphPath).nodes[0], b);
});
