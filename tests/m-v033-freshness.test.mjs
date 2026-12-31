import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildContractFixture, makeTempDir, makeTempGitRepo, runCmd, runSp, writeJson } from './e2e/_helpers.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';

const contract = buildContractFixture({
  endpoint: 'merge-ready',
  verification: { strategy: 'cli', driver: 'node verify.mjs' },
});
const contractRef = '.stackpowers/contract.json';
const proofRef = '.stackpowers/runs/r1/receipt.json';

function seed(dir) {
  fs.writeFileSync(path.join(dir, 'csv.mjs'), `export const escape = s => s.replaceAll('"', '""');\n`);
  fs.writeFileSync(path.join(dir, 'verify.mjs'), `import assert from 'node:assert/strict';
import { escape } from './csv.mjs';
assert.equal(escape('a"b'), 'a""b');
`);
}

function verify(repoDir, subject = contract) {
  const result = runVerifier({
    repoDir, contract: subject, driverPath: 'verify.mjs', outPath: path.join(repoDir, proofRef),
  });
  assert.equal(result.verdict, 'PASS', result.error);
  return result.receipt;
}

function graphCommand(dir, state, action, baseDir = dir) {
  const file = path.join(dir, '.stackpowers/task-graph.json');
  writeJson(file, {
    graph_id: 'csv', contract_ref: contractRef,
    nodes: [{
      id: 'A', title: 'Export', state, owner: 'writer', branch: 'main', worktree: null,
      contract_ref: contractRef, evidence_ref: proofRef, depends_on: [], invalidated_by: [],
    }],
  });
  const before = fs.readFileSync(file, 'utf8');
  const command = action === 'accept'
    ? ['task', 'transition', '--id', 'A', '--to', 'ACCEPTED', '--dry-run']
    : ['graph', 'reconcile'];
  const res = runSp([...command, '--graph', file, '--base-dir', baseDir, '--json']);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.ok(res.json, res.stderr || res.stdout);
  return res;
}

test('E07: detached task cannot accept commit evidence without its contract or HEAD', (t) => {
  const repo = makeTempGitRepo(seed, { t });
  const receipt = verify(repo);
  assert.equal(receipt.artifact.kind, 'git-commit');
  const dir = makeTempDir('sp-detached-', { t });
  fs.cpSync(path.join(repo, '.stackpowers'), path.join(dir, '.stackpowers'), { recursive: true });
  seed(dir);
  const res = graphCommand(dir, 'VERIFYING', 'accept');
  assert.equal(res.status, 1, res.stdout);
  assert.ok(res.json.violations.some((v) => v.field === 'artifact.head'));

  writeJson(path.join(repo, contractRef), contract);
  assert.equal(graphCommand(repo, 'VERIFYING', 'accept').status, 0);
});

test('E07: detached reconciliation cannot recover a commit from --base-dir or equivalence', (t) => {
  const repo = makeTempGitRepo(seed, { t });
  const receipt = verify(repo);
  writeJson(path.join(repo, contractRef), contract);
  assert.equal(graphCommand(repo, 'ACCEPTED', 'reconcile').json.reconciled, true);

  const dir = makeTempDir('sp-detached-', { t });
  writeJson(path.join(repo, proofRef), {
    ...receipt, equivalence_justification: { reason: 'Docs only', approved_by: 'reviewer' },
  });
  const detached = graphCommand(dir, 'VERIFYING', 'accept', repo);
  assert.deepEqual(detached.json.violations.map((v) => v.field), ['artifact.head']);
  for (const state of ['ACCEPTED', 'MERGE_READY']) {
    const res = graphCommand(dir, state, 'reconcile', repo);
    assert.equal(res.status, 1, res.stdout);
    assert.ok(res.json.drifts.some((d) => d.code === 'EVIDENCE_STALE' && /HEAD/.test(d.message)));
  }
});

test('E07: detached non-Git proof keeps its own verifier base and detects changed bytes', (t) => {
  const dir = makeTempDir('sp-local-proof-', { t });
  seed(dir);
  writeJson(path.join(dir, contractRef), contract);
  const receipt = verify(dir);
  assert.deepEqual(receipt.artifact, { kind: 'working-tree', identity: 'working-tree' });
  // Receipts predating verifier.path only have the command and file digest.
  const { id, revision } = receipt.verifier;
  writeJson(path.join(dir, proofRef), { ...receipt, verifier: { id, revision } });
  const accept = () => graphCommand(dir, 'VERIFYING', 'accept');
  const reconcile = () => graphCommand(dir, 'ACCEPTED', 'reconcile');
  const good = accept();
  assert.equal(good.status, 0, good.stdout);
  assert.equal(reconcile().json.reconciled, true);
  fs.appendFileSync(path.join(dir, 'verify.mjs'), '// updated\n');
  assert.ok(accept().json.violations.some((v) => v.field === 'verifier.revision'));
  assert.ok(reconcile().json.drifts.some((d) => d.code === 'EVIDENCE_STALE'));
});

test('E07: legacy command binds a file-only driver across every acceptance path', async (t) => {
  const repo = makeTempGitRepo((dir) => {
    seed(dir);
    fs.copyFileSync(path.join(dir, 'verify.mjs'), path.join(dir, 'twin.mjs'));
  }, { t });
  const declared = (driver) => ({ ...contract, verification: { strategy: 'cli', driver } });
  const receipt = verify(repo, declared('verify.mjs'));
  const { id, revision } = receipt.verifier;
  const legacy = {
    ...receipt, verifier: { id, revision },
    equivalence_justification: { reason: 'Docs only', approved_by: 'reviewer' },
  };
  const proofPath = path.join(repo, proofRef);
  const contractPath = path.join(repo, contractRef);
  const ci = path.join(repo, '.stackpowers/ci-pass.json');
  writeJson(proofPath, legacy);
  writeJson(ci, { head_sha: receipt.artifact.identity, status: 'pass', checks: ['unit'] });
  const cli = (...args) => runSp([...args, '--repo', repo, '--contract', contractPath, '--receipt', proofPath, '--json']).json;
  for (const [driver, valid] of [['verify.mjs', true], ['twin.mjs', false]]) {
    writeJson(contractPath, declared(driver));
    const freshness = cli('evidence', 'check-freshness');
    assert.equal(freshness.fresh, valid, driver);
    if (!valid) assert.ok(freshness.mismatches.some((m) => m.field === 'verifier.path'));
    assert.equal(cli('gate', 'evaluate').verdict, valid ? 'PASS' : 'FAIL');
    assert.equal(cli('budget', 'route', '--step-type', 'tool').evidence_reuse.reusable, valid);
    assert.equal(cli('integration', 'check', '--ci', ci).ready, valid);
    assert.equal(graphCommand(repo, 'VERIFYING', 'accept').json.ok, valid);
    assert.equal(graphCommand(repo, 'ACCEPTED', 'reconcile').json.reconciled, valid);
    const stop = await evaluateGateHook({ cwd: repo, eventName: 'Stop', host: 'agy', env: {} });
    assert.equal(stop.decision, valid ? 'allow' : 'continue');
  }
  writeJson(contractPath, declared('verify.mjs'));
  const suite = runCmd(process.execPath, ['--test', 'verify.mjs', 'twin.mjs'], { cwd: repo });
  assert.equal(suite.status, 0, suite.stderr || suite.stdout);
  const ambiguousReceipt = { ...legacy, command: 'node --test verify.mjs twin.mjs' };
  ambiguousReceipt.execution_witness = computeExecutionWitness(ambiguousReceipt);
  writeJson(proofPath, ambiguousReceipt);
  assert.equal(cli('evidence', 'validate', '--base-dir', repo).valid, true, 'witnessed receipt with ambiguous command stays structurally valid');
  assert.equal(cli('gate', 'evaluate').verdict, 'FAIL', 'ambiguous selection is not one file');
});
