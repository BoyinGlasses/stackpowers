import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createReceipt } from '../tools/lib/evidence.mjs';
import { reconcileGraph, transitionTask } from '../tools/lib/task-graph.mjs';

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
  git('init', '-b', 'main');
  git('config', 'user.name', 'Landing fixture');
  git('config', 'user.email', 'test@stackpowers.local');
  git('config', 'commit.gpgsign', 'false');
  write('verify.mjs', "import assert from 'node:assert/strict';\nimport { value } from './value.mjs';\n" +
    "assert.equal(value, 42);\nconsole.log('verified');\n");
  git('add', 'verify.mjs');
  git('commit', '-m', 'test: check the candidate');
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
