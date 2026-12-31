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

test('E32: only a local declared target and Git proof permit checkout', (t) => {
  const { repo, git, a, b, graph, graphPath, save, cli, merge } = stack(t);
  const base = git('rev-parse', 'main');
  git('branch', 'other', 'main');
  git('tag', 'tag-only', 'main');
  git('update-ref', 'refs/remotes/origin/main', base);
  for (const target of ['other', 'tag-only', 'refs/remotes/origin/main']) {
    if (target !== 'other') delete graph.integration_branch;
    save();
    for (const args of [[...merge, '--dry-run'], merge]) {
      const result = cli([...args, '--target', target], 2);
      assert.match(result.code, /^E32_/);
      assert.equal(git('branch', '--show-current'), b.branch);
      assert.equal(git('rev-parse', 'main'), base);
      assert.equal(git('rev-parse', 'other'), base);
      assert.deepEqual(readJson(graphPath), graph);
    }
  }
  const proofPath = path.join(repo, a.evidence_ref);
  const proof = readJson(proofPath);
  proof.artifact.kind = 'fixture';
  writeJson(proofPath, proof);
  for (const args of [[...merge, '--dry-run'], merge]) {
    const result = cli(args, 1);
    assert.match(result.ship_stack.results[0].blockers.join(' '), /git-commit/);
    assert.equal(git('branch', '--show-current'), b.branch);
    assert.equal(git('rev-parse', 'main'), base);
    assert.deepEqual(readJson(graphPath), graph);
  }
});

test('E32: a qualified local target stays attached and honors a real readiness decision', (t) => {
  const { git, a, graphPath, cli, merge, ciPath } = stack(t);
  cli(['task', 'transition', '--id', a.id, '--to', 'MERGE_READY', '--ci', ciPath, '--trunk', 'main']);
  assert.equal(readJson(graphPath).nodes[1].ready_sha, git('rev-parse', a.branch));
  const args = [...merge, '--target', 'refs/heads/main'];
  assert.equal(cli([...args, '--dry-run']).target_branch, 'main');
  assert.equal(cli(args).merged_count, 1);
  assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git('show', 'main:fields.csv'), 'id,name');
  assert.equal(cli(['graph', 'reconcile']).reconciled, true);
});

test('E32: an override is valid only without a conflicting target or landing record', (t) => {
  const { git, a, b, graph, graphPath, save, cli, merge } = stack(t);
  delete graph.integration_branch;
  graph.nodes = [a];
  save();
  const base = git('rev-parse', 'main');
  git('branch', 'release', 'main');
  const args = [...merge, '--target', 'release'];
  assert.equal(cli([...args, '--dry-run']).target_branch, 'release');
  assert.equal(cli(args).merged_count, 1);
  assert.equal(git('show', 'release:fields.csv'), 'id,name');
  assert.equal(git('rev-parse', 'main'), base);
  const landed = readJson(graphPath);
  git('checkout', '-q', b.branch);
  git('branch', 'other', 'release');
  for (const retry of [[...merge, '--dry-run'], merge]) {
    assert.equal(cli([...retry, '--target', 'other'], 1).code, 'MERGED_EVIDENCE_INVALID');
    assert.equal(git('branch', '--show-current'), b.branch);
    assert.deepEqual(readJson(graphPath), landed);
  }
});

test('E32: stale, incomplete or redirected readiness on B blocks even A before checkout', (t) => {
  const { git, a, b, graph, graphPath, save, cli, merge } = stack(t);
  const base = git('rev-parse', 'main');
  const ready_sha = git('rev-parse', b.branch);
  delete graph.integration_branch;
  git('branch', 'other', 'main');
  for (const pins of [
    { ready_into: 'main', ready_sha: git('rev-parse', a.branch) },
    { ready_into: 'main' },
    { ready_sha },
    { ready_into: 'other', ready_sha },
  ]) {
    graph.nodes = [{ ...b, state: 'MERGE_READY', ...pins }, a];
    save();
    for (const args of [[...merge, '--dry-run'], merge]) {
      const result = cli([...args, '--target', 'main'], 1);
      assert.equal(result.code, 'MERGE_READY_EVIDENCE_INVALID');
      assert.ok(result.drifts.some((d) => d.id === b.id && d.code === 'EVIDENCE_STALE'));
      assert.equal(git('branch', '--show-current'), b.branch);
      assert.equal(git('rev-parse', 'main'), base);
      assert.deepEqual(readJson(graphPath), graph);
    }
  }
});

test('E13: a worker agreement cannot widen or replace the control-plane grant', (t) => {
  const { repo, git, a, b, graph, graphPath, save, cli, merge } = stack(t);
  const worker = makeTempDir('sp-worker-', { t });
  git('worktree', 'add', worker, a.branch);
  assert.deepEqual(fs.readFileSync(path.join(worker, 'verify.mjs')), fs.readFileSync(path.join(repo, 'verify.mjs')));
  fs.cpSync(path.join(repo, '.stackpowers'), path.join(worker, '.stackpowers'), { recursive: true });
  a.worktree = worker;
  a.contract_ref = '.stackpowers/candidate.json';
  save();
  const active = readJson(path.join(repo, graph.contract_ref));
  const denied = { ...active, endpoint: 'merge-ready', authority: { allow_write: true, allow_merge: false } };
  const base = git('rev-parse', 'main');
  const stale = { ...active, revision: active.revision + 1 };
  for (const [control, snapshot, code] of [[denied, active, /E13/], [active, denied, /E13/], [stale, active, /E07/]]) {
    writeJson(path.join(repo, a.contract_ref), control);
    writeJson(path.join(worker, a.contract_ref), snapshot);
    for (const args of [[...merge, '--dry-run'], merge]) {
      const result = cli(args, 1);
      assert.match(JSON.stringify(result), code);
      assert.equal(git('rev-parse', 'main'), base);
      assert.equal(git('branch', '--show-current'), b.branch);
      assert.deepEqual(readJson(graphPath), graph);
    }
  }
  writeJson(path.join(repo, a.contract_ref), active);
  for (const graphGrant of [denied, {}]) {
    writeJson(path.join(repo, graph.contract_ref), graphGrant);
    assert.equal(cli(merge, 2).code, 'E13_MERGE_NOT_AUTHORIZED');
  }
  assert.equal(git('branch', '--show-current'), b.branch);
  assert.equal(git('rev-parse', 'main'), base);
});

test('E07: a tag or an equivalent old receipt on B cannot partially land A', (t) => {
  const { repo, git, a, b, graph, graphPath, save, cli, merge, ciPath } = stack(t);
  const base = git('rev-parse', 'main');
  git('tag', 'marker', b.branch);
  const proofPath = path.join(repo, b.evidence_ref);
  for (const branch of ['marker', b.branch]) {
    graph.nodes = [{ ...b, branch, state: 'ACCEPTED' }, a];
    if (branch === b.branch) {
      fs.writeFileSync(path.join(repo, 'notes.md'), 'Documentation only.\n');
      git('add', 'notes.md');
      git('commit', '-qm', 'docs: add notes');
      const proof = readJson(proofPath);
      proof.equivalence_justification = { reason: 'documentation only', approved_by: 'external-reviewer' };
      writeJson(proofPath, proof);
    }
    save();
    if (branch === b.branch) assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);
    for (const args of [[...merge, '--dry-run'], merge]) {
      const result = cli(args, 1);
      assert.equal(result.code, 'EVIDENCE_RETENTION_FAILED');
      assert.equal(result.blocked_task, b.id);
      assert.equal(git('branch', '--show-current'), b.branch);
      assert.equal(git('rev-parse', 'main'), base);
      assert.deepEqual(readJson(graphPath), graph);
    }
  }
});

test('E07: a genuine per-slice contract stays bound through audit and transitions', (t) => {
  const { repo, git, a, b, graph, graphPath, save, cli, merge } = stack(t);
  const worker = makeTempDir('sp-ids-', { t });
  git('worktree', 'add', worker, a.branch);
  assert.deepEqual(fs.readFileSync(path.join(worker, 'verify.mjs')), fs.readFileSync(path.join(repo, 'verify.mjs')));
  const active = readJson(path.join(repo, graph.contract_ref));
  const contract = { ...active, id: 'separate-ids', revision: active.revision + 1,
    owner: 'owner-ids', authority: { ...active.authority, owner: 'owner-ids' } };
  a.worktree = worker;
  a.contract_ref = '.stackpowers/ids.json';
  a.evidence_ref = '.stackpowers/runs/ids/receipt.json';
  writeJson(path.join(repo, a.contract_ref), contract);
  const proof = runVerifier({
    repoDir: worker, contract, driverPath: 'verify.mjs', outPath: path.join(worker, a.evidence_ref),
  });
  assert.equal(proof.verdict, 'PASS');
  save();
  assert.deepEqual(cli([...merge, '--dry-run']).merge_order, [{ id: a.id, branch: a.branch }]);
  assert.equal(cli(merge).merged_count, 1);
  assert.equal(git('show', 'main:fields.csv'), 'id,name');
  const [pending, landed] = readJson(graphPath).nodes;
  assert.deepEqual(pending, b);
  assert.equal(landed.state, 'MERGED');
  assert.equal(landed.contract_ref, a.contract_ref);
  assert.deepEqual(readJson(path.join(repo, a.evidence_ref)), proof.receipt);
  assert.equal(cli(['graph', 'reconcile']).reconciled, true);
});

test('E26: opt out explicitly, never fabricate checks for the graph or a stricter slice', (t) => {
  const { repo, git, a, b, graph, graphPath, save, cli, merge, ciPath } = stack(t);
  const graphContract = path.join(repo, graph.contract_ref);
  const base = git('rev-parse', 'main');
  const contract = readJson(graphContract);
  const noCi = ['swarm', 'merge', '--authority', 'merged'];
  assert.equal(cli([...noCi, '--dry-run'], 2).code, 'SHIP_STACK_BLOCKED');
  graph.nodes = [a];
  a.contract_ref = '.stackpowers/ci-policy.json';
  save();
  const writePolicy = (ref, require_ci) => writeJson(ref, {
    ...contract, verification: { ...contract.verification, require_ci },
  });
  const taskContract = path.join(repo, a.contract_ref);
  writePolicy(graphContract, false);
  writePolicy(taskContract, false);
  assert.deepEqual(cli([...noCi, '--dry-run']).merge_order, [{ id: a.id, branch: a.branch }]);
  const checks = readJson(ciPath);
  writeJson(ciPath, { status: 'pass' });
  for (const graphRequired of [true, false]) {
    writePolicy(graphContract, graphRequired);
    writePolicy(taskContract, !graphRequired);
    for (const args of [noCi, merge]) {
      for (const op of [[...args, '--dry-run'], args]) {
        const blocked = cli(op, 2);
        assert.match(JSON.stringify(blocked), /CI/);
        assert.equal(git('rev-parse', 'main'), base);
        assert.equal(git('branch', '--show-current'), b.branch);
        assert.deepEqual(readJson(graphPath), graph);
      }
    }
  }
  writeJson(ciPath, checks);
  assert.equal(cli(merge).merged_count, 1);
  assert.equal(git('show', 'main:fields.csv'), 'id,name');
});

test('E13: CLI authority can cap a graph grant but cannot supply a missing one', (t) => {
  const { repo, git, a, graph, graphPath, save, cli, ciPath } = stack(t);
  const graphFile = path.join(repo, graph.contract_ref);
  const slice = readJson(graphFile);
  const grant = slice.authority;
  const denied = { ...grant, allow_merge: false };
  graph.nodes = [a];
  a.contract_ref = '.stackpowers/slice.json';
  save();
  const snapshot = () => ({
    refs: git('show-ref', '--heads'), branch: git('symbolic-ref', 'HEAD'),
    index: git('ls-files', '--stage'), reflog: git('reflog', '--format=%gs'),
    graph: fs.readFileSync(graphPath, 'utf8'),
    ledger: fs.existsSync(path.join(repo, '.stackpowers/runs/dispatch-ledger.jsonl')),
  });
  const before = snapshot();
  const merge = ['swarm', 'merge', '--ci', ciPath];
  for (const [rootGrant, sliceGrant, cap, exit] of [
    [undefined, grant, 'merged', 2], [grant, undefined, 'merged', 1],
    [denied, grant, 'merged', 2], [grant, denied, 'merged', 1],
    [grant, grant, 'merge-ready', 2],
  ]) {
    writeJson(graphFile, { ...slice, id: 'graph-owner', authority: rootGrant });
    writeJson(path.join(repo, a.contract_ref), { ...slice, authority: sliceGrant });
    for (const args of [[...merge, '--dry-run'], merge]) {
      const result = cli([...args, '--authority', cap], exit);
      assert.match(JSON.stringify(result), /E13/);
      assert.deepEqual(snapshot(), before);
    }
  }
  assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);
  assert.equal(cli([...merge, '--authority', 'merged', '--dry-run']).ok, true);
  writeJson(graphFile, { ...slice, id: 'graph-owner', authority: 'merged' });
  assert.deepEqual(snapshot(), before);
  assert.equal(cli(merge).stack_landed, true);
  assert.equal(git('show', 'main:fields.csv'), 'id,name');
});
