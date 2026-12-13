import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createReceipt } from '../tools/lib/evidence.mjs';
import { reconcileGraph, transitionTask } from '../tools/lib/task-graph.mjs';

function makeRepo(t) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-integration-state-'));
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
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
  return { repoDir, git, head, contract, receipt, stateDir };
}

function makeGraph(state) {
  return {
    graph_id: 'integration-state', contract_ref: '.stackpowers/contract.json',
    nodes: [{
      id: 'A', title: 'Candidate', state, owner: 'worker', branch: 'feature', worktree: null,
      contract_ref: '.stackpowers/contract.json', evidence_ref: '.stackpowers/receipt.json',
      depends_on: [], invalidated_by: [],
    }],
  };
}

test('MERGED reconciliation checks the target, not a surviving source branch or the checkout', (t) => {
  const { repoDir } = makeRepo(t);
  const graph = makeGraph('MERGED');
  const check = () => reconcileGraph(graph, { repoDir });
  assert.equal(reconcileGraph(graph, { baseDir: repoDir }).reconciled, false, 'no repository proof');
  assert.ok(check().drifts.some((d) => d.code === 'EVIDENCE_STALE' && /main/.test(d.message)));
  graph.nodes[0].branch = 'deleted';
  assert.equal(check().reconciled, false, 'HEAD is still the feature, not the default target');
  graph.integration_branch = 'missing-target';
  assert.equal(check().reconciled, false, 'a missing target cannot fall back to HEAD');
  assert.equal(graph.nodes[0].state, 'MERGED', 'report drift without rewriting history');
});

test('MERGED reconciles the exact landed head after a custom target advances and the branch disappears', (t) => {
  const { repoDir, git, head } = makeRepo(t);
  git('checkout', '-b', 'integration', 'main');
  git('merge', '--ff-only', 'feature');
  const merged = transitionTask({
    graph: makeGraph('MERGE_READY'), id: 'A', to: 'MERGED', repoDir, trunk: 'integration',
    ciData: { head_sha: head, status: 'pass', checks: ['unit'] },
  });
  assert.equal(merged.ok, true, merged.error);
  git('branch', '-d', 'feature');
  fs.writeFileSync(path.join(repoDir, 'next.txt'), 'next\n');
  git('add', 'next.txt');
  git('commit', '-m', 'feat: advance target');
  git('checkout', 'main');
  const result = reconcileGraph(merged.graph, { repoDir });
  assert.equal(result.reconciled, true, JSON.stringify(result.drifts));
  git('branch', 'feature', 'main');
  assert.equal(reconcileGraph(merged.graph, { repoDir }).reconciled, true, 'branch reuse is not a new landing');
});
