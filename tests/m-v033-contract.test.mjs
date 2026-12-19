import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { copyRepoSubset, gitHeadSha, makeTempGitRepo, readJson, runSp, writeJson } from './e2e/_helpers.mjs';

function csvTask(t) {
  const root = makeTempGitRepo((dir) => copyRepoSubset(dir, ['.gitignore', 'fixtures/mini-app-csv', 'tools']), { t });
  const cwd = path.join(root, 'fixtures/mini-app-csv');
  const head = gitHeadSha(cwd);
  const sp = (args, status = 0) => {
    const result = runSp([...args, '--repo', '.', '--json'], { cwd });
    assert.equal(result.status, status, result.stderr || result.stdout);
    return result.json;
  };
  const verify = (contract, receipt) => {
    const run = sp(['verify', 'run', '--driver', 'verify/run-verify.mjs', '--contract', contract, '--out', receipt]);
    assert.equal(run.verdict, 'PASS');
    const gate = sp(['gate', 'evaluate', '--contract', contract, '--receipt', receipt]);
    assert.equal(gate.verdict, 'PASS');
    assert.equal(gate.artifact_identity, head);
    return gate;
  };
  return { cwd, sp, verify };
}

test('E07: same-prefix CSV tasks cannot share a receipt on the same commit and verifier', (t) => {
  const { sp, verify } = csvTask(t);
  const prefix = 'Fix the CSV export behavior for quoted rows, preserving ';
  const init = (goal, out) => sp(['contract', 'init', '--prompt', prefix + goal, '--out', out]);
  const first = init('header order', '.stackpowers/header-contract.json');
  const other = init('embedded newlines', '.stackpowers/newline-contract.json');
  const receipt = '.stackpowers/runs/r1/receipt.json';
  verify(first.contract_file, receipt);
  const mismatch = sp(['gate', 'evaluate', '--contract', other.contract_file, '--receipt', receipt], 1);
  assert.deepEqual(mismatch.violations.map((v) => v.field), ['contract_id']);
});

test('E16: an authorized revision keeps the stored CSV identity but requires new proof', (t) => {
  const { cwd, sp, verify } = csvTask(t);
  const contract = path.join(cwd, '.stackpowers/contract.json');
  fs.mkdirSync(path.dirname(contract), { recursive: true });
  fs.copyFileSync(path.join(cwd, 'contract.json'), contract);
  const before = fs.readFileSync(contract);
  const legacy = readJson(contract);
  const receipt = '.stackpowers/runs/r1/receipt.json';
  const initial = verify(contract, receipt);
  const originalProof = fs.readFileSync(path.join(cwd, receipt));
  assert.equal(initial.contract_id, 'mini-app-csv-export');
  assert.equal(initial.contract_revision, 1);

  const retry = sp(['contract', 'init', '--id', legacy.id, '--prompt', 'Fix the CSV importer'], 2);
  assert.equal(retry.saved, false);
  assert.deepEqual(fs.readFileSync(contract), before);

  // The owner adds this one acceptance check. Do not initialize a new task or relabel r1.
  const acceptance = [...legacy.acceptance, 'Filtering preserves explicit --columns name,note,id order.'];
  writeJson(contract, { ...legacy, acceptance, revision: 2 });
  const check = ['--contract', contract, '--receipt', receipt];
  const stale = sp(['evidence', 'check-freshness', ...check], 1);
  assert.deepEqual(stale.mismatches.map((m) => m.field), ['contract_revision']);
  const gate = sp(['gate', 'evaluate', ...check], 1);
  assert.deepEqual(gate.violations.map((v) => v.code), ['E07_STALE_EVIDENCE']);

  const fresh = verify(contract, '.stackpowers/runs/r2/receipt.json');
  assert.equal(fresh.contract_id, initial.contract_id);
  assert.equal(fresh.contract_revision, 2);
  assert.deepEqual(fs.readFileSync(path.join(cwd, receipt)), originalProof);
  assert.deepEqual(readJson(contract), { ...legacy, acceptance, revision: 2 });
});

test('E07: a literal ID keeps its spelling but cannot share proof across intents', (t) => {
  const { cwd, sp, verify } = csvTask(t);
  const init = (goal, out) => sp(['contract', 'init', '--id', 'csv-100', '--out', out,
    '--prompt', 'Fix the CSV export behavior for quoted rows, preserving ' + goal]);
  const a = init('header order', '.stackpowers/header-contract.json');
  const b = init('embedded newlines', '.stackpowers/newline-contract.json');
  assert.equal(a.contract.id, 'csv-100');
  assert.equal(b.contract.id, a.contract.id);

  const receipt = path.join(cwd, '.stackpowers/runs/r1/receipt.json');
  verify(a.contract_file, receipt);
  const gate = ['gate', 'evaluate', '--contract', b.contract_file, '--receipt', receipt];
  const mismatch = sp(gate, 1);
  assert.deepEqual(mismatch.violations.map((v) => v.field), ['contract_intent_digest']);
  const proof = readJson(receipt);
  assert.match(proof.contract_intent_digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(proof.contract_intent_digest, a.contract.intent_digest);

  // A declaration is not proof of its contents; the current text must still match.
  writeJson(b.contract_file, { ...b.contract, intent_digest: a.contract.intent_digest });
  assert.equal(sp(gate, 1).verdict, 'FAIL');
  const changed = sp(['verify', 'run', '--driver', 'verify/run-verify.mjs', '--contract', b.contract_file], 2);
  assert.equal(changed.verdict, 'BLOCKED');

  writeJson(b.contract_file, a.contract);
  assert.equal(sp(gate).verdict, 'PASS');
  for (const contract_intent_digest of [undefined, null, 'bad']) {
    writeJson(receipt, { ...proof, contract_intent_digest });
    assert.equal(sp(gate, 1).verdict, 'FAIL');
  }
});

test('E07: manual receipts can bind a contract without guessing its ID, revision or intent', (t) => {
  const { cwd, sp, verify } = csvTask(t);
  const { contract, contract_file } = sp(['contract', 'init', '--id', 'csv-100', '--prompt', 'Fix CSV header order']);
  writeJson(contract_file, { ...contract, revision: 2, acceptance: ['Filtering preserves --columns order.'] });
  const driverReceipt = path.join(cwd, '.stackpowers/runs/r2/receipt.json');
  verify(contract_file, driverReceipt);
  const run = readJson(driverReceipt);
  const out = path.join(cwd, '.stackpowers/runs/manual/receipt.json');
  const args = ['evidence', 'create', '--verifier-id', run.verifier.id, '--verifier-path', run.verifier.path,
    '--scenario', run.scenario, '--command', run.command, '--exit-status', String(run.exit_status),
    '--expected', run.expected, '--observed', run.observed, '--artifacts', run.artifacts.join(','),
    '--verdict', run.verdict, '--actor', run.actor, '--out', out];

  const manual = sp([...args, '--contract-id', contract.id, '--contract', contract_file]);
  assert.equal(manual.receipt.contract_revision, 2);
  assert.equal(manual.receipt.contract_intent_digest, run.contract_intent_digest);
  assert.equal(sp(['gate', 'evaluate', '--contract', contract_file, '--receipt', out]).verdict, 'PASS');

  const before = fs.readFileSync(out);
  for (const [id, rev] of [['other', '2'], [contract.id, '1']]) {
    sp([...args, '--contract-id', id, '--contract-revision', rev, '--contract', contract_file], 2);
    assert.deepEqual(fs.readFileSync(out), before);
  }
  writeJson(contract_file, { ...contract, intent: 'Fix CSV parser' });
  sp([...args, '--contract-id', contract.id, '--contract', contract_file], 2);
  assert.deepEqual(fs.readFileSync(out), before);
});
