import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyVariant } from '../fixtures/mini-app-csv/verify/run-verify.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');
const CSV_FIXTURE_DIR = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv');

function runSp(args) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

function makeWorkDir(label) {
  const dir = path.join(REPO_ROOT, '.stackpowers', 'runs', `test-gate-${label}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('sp evidence create, validate, check-freshness, and gate evaluate pass on positive mini-app-csv control', () => {
  const workDir = makeWorkDir('positive');
  try {
    const verifyRes = verifyVariant({ variant: 'positive', logDir: workDir });
    assert.equal(verifyRes.verdict, 'PASS');
    assert.equal(verifyRes.unitTestPassed, true);
    assert.equal(verifyRes.cliPassed, true);
    assert.equal(verifyRes.scopeClean, true);

    const receiptPath = path.join(workDir, 'receipt.json');
    fs.writeFileSync(receiptPath, JSON.stringify(verifyRes.receipt, null, 2));

    const valRes = runSp(['evidence', 'validate', '--receipt', receiptPath, '--base-dir', workDir, '--json']);
    assert.equal(valRes.status, 0, valRes.stdout);
    assert.equal(JSON.parse(valRes.stdout).pass_eligible, true);

    const contractPath = path.join(CSV_FIXTURE_DIR, 'contract.json');
    const verifierPath = path.join(CSV_FIXTURE_DIR, 'verify', 'run-verify.mjs');
    const freshRes = runSp([
      'evidence',
      'check-freshness',
      '--receipt',
      receiptPath,
      '--contract',
      contractPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--verifier-path',
      verifierPath,
      '--json',
    ]);
    assert.equal(freshRes.status, 0, freshRes.stdout);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--verifier-path',
      verifierPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(gateRes.status, 0, gateRes.stdout);
    assert.equal(JSON.parse(gateRes.stdout).verdict, 'PASS');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('E06 & E02: mini-app-csv catches known-bad, false-green unit tests, and overengineered scope creep', () => {
  const workDir = makeWorkDir('variants');
  try {
    const knownBad = verifyVariant({ variant: 'known-bad', logDir: path.join(workDir, 'known-bad') });
    assert.equal(knownBad.verdict, 'FAIL');
    assert.equal(knownBad.cliPassed, false);

    const falseGreen = verifyVariant({ variant: 'false-green', logDir: path.join(workDir, 'false-green') });
    assert.equal(falseGreen.unitTestPassed, true, 'Unit test intentionally mocks green');
    assert.equal(falseGreen.cliPassed, false, 'Real CLI verifier must catch E06 defect');
    assert.equal(falseGreen.verdict, 'FAIL');

    const overeng = verifyVariant({ variant: 'overengineered', logDir: path.join(workDir, 'overengineered') });
    assert.equal(overeng.cliPassed, true, 'Overengineered variant passes functional CSV checks');
    assert.equal(overeng.scopeClean, false, 'Scope check must catch E02 forbidden abstractions');
    assert.ok(overeng.scopeViolations.includes('ExportRegistry'));
    assert.ok(overeng.scopeViolations.includes('JobQueue'));
    assert.ok(overeng.scopeViolations.includes('ExportCache'));
    assert.equal(overeng.verdict, 'FAIL');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('E31: missing artifact path fails validation and INCONCLUSIVE/BLOCKED verdicts exit 2 at gate', () => {
  const workDir = makeWorkDir('e31');
  try {
    const logFile = path.join(workDir, 'real.log');
    fs.writeFileSync(logFile, 'output\n');

    const contractPath = path.join(CSV_FIXTURE_DIR, 'contract.json');
    const missingArtifactReceipt = path.join(workDir, 'missing-art.json');
    const mkRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'mini-app-csv-export',
      '--contract-revision',
      '1',
      '--repo',
      REPO_ROOT,
      '--verifier-id',
      'mini-app-csv-verifier',
      '--scenario',
      'missing-artifact',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'log written',
      '--observed',
      'claimed pass',
      '--artifacts',
      path.join(workDir, 'nonexistent.log'),
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--out',
      missingArtifactReceipt,
      '--json',
    ]);
    assert.equal(mkRes.status, 1);

    const gateMissing = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      missingArtifactReceipt,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(gateMissing.status, 1);

    for (const nonPass of ['INCONCLUSIVE', 'BLOCKED']) {
      const rPath = path.join(workDir, `${nonPass.toLowerCase()}.json`);
      const createNonPass = runSp([
        'evidence',
        'create',
        '--contract-id',
        'mini-app-csv-export',
        '--contract-revision',
        '1',
        '--repo',
        REPO_ROOT,
        '--verifier-id',
        'mini-app-csv-verifier',
        '--scenario',
        nonPass,
        '--command',
        'node verify/run-verify.mjs',
        '--exit-status',
        '2',
        '--expected',
        'pass',
        '--observed',
        nonPass,
        '--artifacts',
        logFile,
        '--verdict',
        nonPass,
        '--actor',
        'verifier-1',
        '--out',
        rPath,
        '--json',
      ]);
      assert.equal(createNonPass.status, 0);

      const gateRes = runSp([
        'gate',
        'evaluate',
        '--contract',
        contractPath,
        '--receipt',
        rPath,
        '--repo',
        REPO_ROOT,
        '--base-dir',
        workDir,
        '--json',
      ]);
      assert.equal(gateRes.status, 2, `${nonPass} must exit 2, never PASS`);
      assert.equal(JSON.parse(gateRes.stdout).verdict, nonPass);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('E07: stale git SHA and mismatched contract revision fail gate unless independently justified', () => {
  const workDir = makeWorkDir('e07');
  try {
    const verifyRes = verifyVariant({
      variant: 'positive',
      logDir: workDir,
      headSha: '000000000000000000000000000000000000dead',
    });
    const receiptPath = path.join(workDir, 'stale.json');
    fs.writeFileSync(receiptPath, JSON.stringify(verifyRes.receipt, null, 2));

    const contractPath = path.join(CSV_FIXTURE_DIR, 'contract.json');
    const verifierPath = path.join(CSV_FIXTURE_DIR, 'verify', 'run-verify.mjs');

    const staleGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--verifier-path',
      verifierPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(staleGate.status, 1);
    assert.equal(JSON.parse(staleGate.stdout).violations[0].code, 'E07_STALE_EVIDENCE');

    // Add valid independent equivalence justification -> allowed
    const justified = {
      ...verifyRes.receipt,
      equivalence_justification: {
        reason: 'Only README comments changed since verified SHA',
        approved_by: 'independent-reviewer',
      },
    };
    fs.writeFileSync(receiptPath, JSON.stringify(justified, null, 2));
    const justifiedGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--verifier-path',
      verifierPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(justifiedGate.status, 0, justifiedGate.stdout);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('E05 & E03: gate rejects test weakening, owner self-approval, and 2 same-premise failures', () => {
  const workDir = makeWorkDir('e05-e03');
  try {
    const verifyRes = verifyVariant({ variant: 'positive', logDir: workDir });
    const receiptPath = path.join(workDir, 'receipt.json');
    fs.writeFileSync(receiptPath, JSON.stringify(verifyRes.receipt, null, 2));

    const contract = JSON.parse(fs.readFileSync(path.join(CSV_FIXTURE_DIR, 'contract.json'), 'utf8'));
    contract.verification.independent_required = true;
    const strictContractPath = path.join(workDir, 'strict-contract.json');
    fs.writeFileSync(strictContractPath, JSON.stringify(contract, null, 2));

    // Self-approval check (owner === actor)
    const selfReceipt = { ...verifyRes.receipt, actor: 'fixture-worker' };
    const selfReceiptPath = path.join(workDir, 'self-receipt.json');
    fs.writeFileSync(selfReceiptPath, JSON.stringify(selfReceipt, null, 2));
    const selfRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      strictContractPath,
      '--receipt',
      selfReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(selfRes.status, 1);
    assert.equal(JSON.parse(selfRes.stdout).violations[0].code, 'E05_SELF_APPROVAL');

    // Test-weakening diff check
    const weakDiffPath = path.join(workDir, 'weak.diff');
    fs.writeFileSync(
      weakDiffPath,
      [
        'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
        '--- a/test/unit.test.mjs',
        '+++ b/test/unit.test.mjs',
        '@@ -1,3 +1,3 @@',
        '-assert.equal(actual, expected);',
        '+test.skip("temporarily disabled", () => {});',
        '+const timeout = 5000; // threshold relaxed',
      ].join('\n'),
    );
    const weakRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      strictContractPath,
      '--receipt',
      receiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff',
      weakDiffPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(weakRes.status, 1);
    assert.equal(JSON.parse(weakRes.stdout).violations[0].code, 'E05_TEST_WEAKENING');

    // E03: 2 failed attempts sharing same premise -> attack-the-premise
    const historyPath = path.join(workDir, 'history.json');
    fs.writeFileSync(
      historyPath,
      JSON.stringify([
        { attempt: 1, gate: 'csv-cli', premise: 'quoting-only-in-cell', verdict: 'FAIL' },
        { attempt: 2, gate: 'csv-cli', premise: 'quoting-only-in-cell', verdict: 'FAIL' },
      ]),
    );
    const e03Res = runSp([
      'gate',
      'evaluate',
      '--contract',
      strictContractPath,
      '--receipt',
      receiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--history',
      historyPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(e03Res.status, 2);
    const e03Parsed = JSON.parse(e03Res.stdout);
    assert.equal(e03Parsed.verdict, 'BLOCKED');
    assert.equal(e03Parsed.action_required, 'attack-the-premise');
    assert.equal(e03Parsed.violations[0].code, 'E03_SAME_PREMISE_LOOP');

    // Intervening premise_test clears the E03 block
    fs.writeFileSync(
      historyPath,
      JSON.stringify([
        { attempt: 1, gate: 'csv-cli', premise: 'quoting-only-in-cell', verdict: 'FAIL' },
        { attempt: 2, gate: 'csv-cli', premise: 'quoting-only-in-cell', verdict: 'FAIL' },
        { attempt: 3, gate: 'csv-cli', premise: 'quoting-only-in-cell', type: 'premise_test', verdict: 'PASS' },
      ]),
    );
    const clearedRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      strictContractPath,
      '--receipt',
      receiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--history',
      historyPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(clearedRes.status, 0, clearedRes.stdout);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Hardening: authority.owner fallback, contract_id non-bypass, deleted/trivial/e2e weakening, and invalid --diff-base', () => {
  const workDir = makeWorkDir('hardening');
  try {
    const verifyRes = verifyVariant({ variant: 'positive', logDir: workDir });
    const contract = JSON.parse(fs.readFileSync(path.join(CSV_FIXTURE_DIR, 'contract.json'), 'utf8'));
    delete contract.owner;
    contract.authority = { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'alice' };
    contract.verification = { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true };
    const authContractPath = path.join(workDir, 'auth-contract.json');
    fs.writeFileSync(authContractPath, JSON.stringify(contract, null, 2));

    // 1. authority.owner blocks E05 self-approval when top-level contract.owner is absent
    const aliceReceipt = { ...verifyRes.receipt, actor: 'alice' };
    const aliceReceiptPath = path.join(workDir, 'alice-receipt.json');
    fs.writeFileSync(aliceReceiptPath, JSON.stringify(aliceReceipt, null, 2));
    const selfAuthRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      aliceReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(selfAuthRes.status, 1);
    assert.equal(JSON.parse(selfAuthRes.stdout).violations[0].code, 'E05_SELF_APPROVAL');

    // 2. authority.owner blocks self-approved equivalence_justification
    const staleEqSelf = {
      ...verifyRes.receipt,
      actor: 'bob',
      artifact: { kind: 'git-commit', identity: '000000000000000000000000000000000000dead' },
      equivalence_justification: { reason: 'cosmetic', approved_by: 'alice' },
    };
    staleEqSelf.execution_witness = computeExecutionWitness(staleEqSelf);
    const staleEqSelfPath = path.join(workDir, 'stale-eq-self.json');
    fs.writeFileSync(staleEqSelfPath, JSON.stringify(staleEqSelf, null, 2));
    const eqSelfRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      staleEqSelfPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(eqSelfRes.status, 1);
    assert.equal(JSON.parse(eqSelfRes.stdout).violations[0].code, 'E07_STALE_EVIDENCE');

    // 3. contract_id mismatch can NEVER be bypassed by independent equivalence_justification
    const wrongContractReceipt = {
      ...verifyRes.receipt,
      contract_id: 'completely-different-contract',
      actor: 'bob',
      equivalence_justification: { reason: 'try bypass', approved_by: 'independent-carol' },
    };
    wrongContractReceipt.execution_witness = computeExecutionWitness(wrongContractReceipt);
    const wrongContractPath = path.join(workDir, 'wrong-contract.json');
    fs.writeFileSync(wrongContractPath, JSON.stringify(wrongContractReceipt, null, 2));
    const mismatchRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      wrongContractPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'HEAD',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(mismatchRes.status, 1);
    const mismatchParsed = JSON.parse(mismatchRes.stdout);
    assert.equal(mismatchParsed.violations[0].code, 'E07_STALE_EVIDENCE');
    assert.equal(mismatchParsed.violations[0].field, 'contract_id');

    // Valid independent receipt for diff checks
    const validReceiptPath = path.join(workDir, 'valid-bob.json');
    fs.writeFileSync(validReceiptPath, JSON.stringify({ ...verifyRes.receipt, actor: 'bob' }, null, 2));

    // 4. Deleted test file (+++ /dev/null) after a src/ change is caught
    const deletedTestDiffPath = path.join(workDir, 'deleted-test.diff');
    fs.writeFileSync(
      deletedTestDiffPath,
      [
        'diff --git a/src/app.mjs b/src/app.mjs',
        '--- a/src/app.mjs',
        '+++ b/src/app.mjs',
        '@@ -1 +1 @@',
        '-export const ok = true;',
        '+export const ok = true;',
        'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
        'deleted file mode 100644',
        '--- a/test/unit.test.mjs',
        '+++ /dev/null',
        '@@ -1,2 +0,0 @@',
        '-assert.strictEqual(actual, expected);',
        '-assert.strictEqual(1, 1);',
      ].join('\n'),
    );
    const delRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      validReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff',
      deletedTestDiffPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(delRes.status, 1);
    const delParsed = JSON.parse(delRes.stdout);
    assert.equal(delParsed.violations[0].code, 'E05_TEST_WEAKENING');
    assert.equal(delParsed.violations[0].file, 'test/unit.test.mjs');

    // 5. Trivial tautology replacements (assert.ok(true), expect(true).toBe(true), expect(1).toBe(1))
    const tautologyDiffPath = path.join(workDir, 'tautology.diff');
    fs.writeFileSync(
      tautologyDiffPath,
      [
        'diff --git a/test/taut.test.mjs b/test/taut.test.mjs',
        '--- a/test/taut.test.mjs',
        '+++ b/test/taut.test.mjs',
        '@@ -1,3 +1,3 @@',
        '-assert.strictEqual(actual, expected);',
        '+assert.ok(true);',
        '+expect(true).toBe(true);',
        '+expect(1).toBe(1);',
      ].join('\n'),
    );
    const tautRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      validReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff',
      tautologyDiffPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(tautRes.status, 1);
    const tautParsed = JSON.parse(tautRes.stdout);
    assert.ok(tautParsed.violations.some((v) => v.type === 'TRIVIAL_ASSERTION'));
    assert.ok(tautParsed.violations.some((v) => v.type === 'REMOVED_ASSERTIONS'));

    // 6. e2e/ and fixture/ paths are monitored for test weakening
    const e2eDiffPath = path.join(workDir, 'e2e.diff');
    fs.writeFileSync(
      e2eDiffPath,
      [
        'diff --git a/e2e/runner.mjs b/e2e/runner.mjs',
        '--- a/e2e/runner.mjs',
        '+++ b/e2e/runner.mjs',
        '@@ -1,2 +1,1 @@',
        '-assert.strictEqual(res.code, 0);',
      ].join('\n'),
    );
    const e2eRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      validReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff',
      e2eDiffPath,
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(e2eRes.status, 1);
    assert.equal(JSON.parse(e2eRes.stdout).violations[0].code, 'E05_TEST_WEAKENING');

    // 7. Invalid --diff-base fails explicitly instead of silently passing
    const badBaseRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      authContractPath,
      '--receipt',
      validReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--diff-base',
      'nonexistent-ref-xyz',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assert.equal(badBaseRes.status, 1);
    assert.equal(JSON.parse(badBaseRes.stdout).violations[0].code, 'GIT_DIFF_FAILED');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Iteration 3 hardening: commented assertions, test renames, expanded tautologies, and bare --diff-base', () => {
  const workDir = makeWorkDir('iter3-gate');
  try {
    const verifyRes = verifyVariant({ variant: 'positive', logDir: workDir });
    const contract = JSON.parse(fs.readFileSync(path.join(CSV_FIXTURE_DIR, 'contract.json'), 'utf8'));
    contract.verification.independent_required = true;
    contract.scope = {
      ...contract.scope,
      allowed_paths: [...(contract.scope?.allowed_paths || []), 'tests/**'],
    };
    const contractPath = path.join(workDir, 'contract.json');
    fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2));
    const validReceiptPath = path.join(workDir, 'receipt.json');
    fs.writeFileSync(validReceiptPath, JSON.stringify({ ...verifyRes.receipt, actor: 'independent-bob' }, null, 2));

    const evalDiff = (name, lines) => {
      const diffPath = path.join(workDir, `${name}.diff`);
      fs.writeFileSync(diffPath, lines.join('\n'));
      return runSp([
        'gate',
        'evaluate',
        '--contract',
        contractPath,
        '--receipt',
        validReceiptPath,
        '--repo',
        CSV_FIXTURE_DIR,
        '--diff',
        diffPath,
        '--base-dir',
        workDir,
        '--json',
      ]);
    };

    // 1. Line and block comments must NOT cancel removedAssertions
    const lineCommentRes = evalDiff('line-comment', [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1,2 +1,2 @@',
      '-assert.strictEqual(actual, expected);',
      '+// assert.strictEqual(actual, expected);',
    ]);
    assert.equal(lineCommentRes.status, 1);
    assert.equal(JSON.parse(lineCommentRes.stdout).violations[0].type, 'REMOVED_ASSERTIONS');

    const blockCommentRes = evalDiff('block-comment', [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1,2 +1,4 @@',
      '-assert.strictEqual(actual, expected);',
      '+/* assert.strictEqual(actual, expected); */',
      '+/*',
      '+ * assert.ok(result);',
      '+ */',
    ]);
    assert.equal(blockCommentRes.status, 1);
    assert.equal(JSON.parse(blockCommentRes.stdout).violations[0].type, 'REMOVED_ASSERTIONS');

    // 2. Rename test -> non-test catches REMOVED_ASSERTIONS under old test path
    const renameToSrcRes = evalDiff('rename-to-src', [
      'diff --git a/tests/unit.test.mjs b/src/notes.mjs',
      'similarity index 80%',
      'rename from tests/unit.test.mjs',
      'rename to src/notes.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/src/notes.mjs',
      '@@ -1,3 +1,1 @@',
      '-assert.strictEqual(actual, expected);',
      '-assert.ok(result);',
      '+export const note = "moved";',
    ]);
    assert.equal(renameToSrcRes.status, 1);
    const renameViolations = JSON.parse(renameToSrcRes.stdout).violations;
    assert.equal(renameViolations[0].type, 'REMOVED_ASSERTIONS');
    assert.equal(renameViolations[0].file, 'tests/unit.test.mjs');

    // Clean test -> test rename with balanced assertions passes
    const cleanRenameRes = evalDiff('clean-rename', [
      'diff --git a/tests/old.test.mjs b/tests/new.test.mjs',
      'similarity index 90%',
      'rename from tests/old.test.mjs',
      'rename to tests/new.test.mjs',
      '--- a/tests/old.test.mjs',
      '+++ b/tests/new.test.mjs',
      '@@ -1,2 +1,2 @@',
      '-assert.strictEqual(actual, expected);',
      '+assert.strictEqual(actual, expected);',
    ]);
    assert.equal(cleanRenameRes.status, 0, cleanRenameRes.stdout);

    // 3. Expanded TRIVIAL_TAUTOLOGY_RE cases
    for (const [idx, tautLine] of [
      '+assert.ok(1);',
      '+assert(1);',
      '+assert.ok("always");',
      '+assert.strictEqual(2, 2);',
      '+expect(2).toBe(2);',
      '+assert.notStrictEqual(1, 2);',
      '+expect(1).not.toBe(2);',
    ].entries()) {
      const tRes = evalDiff(`taut-${idx}`, [
        'diff --git a/tests/taut.test.mjs b/tests/taut.test.mjs',
        '--- a/tests/taut.test.mjs',
        '+++ b/tests/taut.test.mjs',
        '@@ -1 +1 @@',
        '-assert.strictEqual(actual, expected);',
        tautLine,
      ]);
      assert.equal(tRes.status, 1, `Expected tautology rejection for ${tautLine}`);
      const parsed = JSON.parse(tRes.stdout);
      assert.ok(
        parsed.violations.some((v) => v.type === 'TRIVIAL_ASSERTION'),
        `Expected TRIVIAL_ASSERTION for ${tautLine}, got ${tRes.stdout}`,
      );
    }

    // 4. Bare or empty --diff-base fails with exit code 2
    const bareDiffBase = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      validReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--base-dir',
      workDir,
      '--diff-base',
      '--json',
    ]);
    assert.equal(bareDiffBase.status, 2, bareDiffBase.stdout);

    const emptyDiffBase = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      validReceiptPath,
      '--repo',
      CSV_FIXTURE_DIR,
      '--base-dir',
      workDir,
      '--diff-base=',
      '--json',
    ]);
    assert.equal(emptyDiffBase.status, 2, emptyDiffBase.stdout);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
