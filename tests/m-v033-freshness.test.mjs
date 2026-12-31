import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildContractFixture, makeTempGitRepo, runCmd, runSp, writeJson } from './e2e/_helpers.mjs';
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
