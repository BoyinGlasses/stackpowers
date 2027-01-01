// Consolidated domain test suite: evidence-gate-and-witness.test.mjs
// Merged from: m1-evidence-gate.test.mjs, m2-alpha-hardening.test.mjs, m2-audit-regressions.test.mjs, m-v113-state-plane-and-witness.test.mjs, m-v200-witness-and-learn-gate.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import {
  buildContractFixture,
  makeTempDir,
  makeTempGitRepo,
  runCmd,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import { verifyVariant } from '../fixtures/mini-app-csv/verify/run-verify.mjs';
import {
  checkE33ContractTamper,
  checkE33StateTamper,
  isActiveContractFileRel,
  isAllowedAgentStateWriteRel,
} from '../hooks/lib/path-policy.mjs';
import { canonicalizePath, insideRoot, resolveTargetWorktreeRoot } from '../hooks/lib/worktree-ctx.mjs';
import { contractIntentDigest } from '../tools/lib/contract/identity.mjs';
import { closeContract } from '../tools/lib/contract/lifecycle.mjs';
import { runEvals } from '../tools/lib/eval-runner.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { detectTestWeakening } from '../tools/lib/gate/diff-checks.mjs';
import { checkPremiseLoop, evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { readTraceEvents } from '../tools/lib/trace/ledger.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { runVerifier, runVerifierAsync } from '../tools/lib/verifier/execution.mjs';
import { persistBlockedReceipt } from '../tools/lib/verifier/finalize.mjs';
import {
  computeExecutionWitness,
  matchesDeclaredBlockedDriver,
  resolveWitnessKey,
  verifyExecutionWitness,
} from '../tools/lib/witness.mjs';

// ============================================================================
// Section: m1-evidence-gate.test.mjs
// ============================================================================
{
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
}

// ============================================================================
// Section: m2-alpha-hardening.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function copyFullBundle(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-bundle-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const items = [
    'LICENSE',
    'UPSTREAM.md',
    'README.md',
    'CHANGELOG.md',
    'package.json',
    'plugin.json',
    'hooks.json',
    'index.js',
    'assets',
    'rules',
    '.claude-plugin',
    'hooks',
    '.codex-plugin',
    '.agents',
    '.opencode',
    'skills',
    'playbooks',
    'principles',
    'lenses',
    'roles',
    'adapters',
    'integrations',
    'docs',
    'evals',
    'registry',
    'schemas',
    'templates',
    'bin',
    'tools',
  ];
  for (const item of items) {
    const src = path.join(REPO_ROOT, item);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(tmp, item), {
        recursive: true,
        filter: (p) => !p.includes(`${path.sep}.agents${path.sep}teamwork`),
      });
    }
  }
  return tmp;
}

test('evidence.mjs rejects PASS verdict paired with non-zero numeric or string exit_status (E31)', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-ev-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logFile, 'exit 1\n');

  for (const badExit of [1, -1, '1', 'fail', 'error']) {
    const res = validateReceipt(
      {
        contract_id: 'c1',
        contract_revision: 1,
        artifact: { kind: 'working-tree', identity: 'wt' },
        verifier: { id: 'v1', revision: '1' },
        scenario: 's1',
        properties: ['p1'],
        environment: 'node',
        command: 'node v.mjs',
        exit_status: badExit,
        expected: 'ok',
        observed: 'fail',
        artifacts: ['verify.log'],
        verdict: 'PASS',
        actor: 'v1',
      },
      { baseDir: tmpDir },
    );
    assert.equal(res.valid, false, `Expected invalid for exit_status=${JSON.stringify(badExit)}`);
    assert.equal(res.pass_eligible, false);
    assert.ok(res.errors.some((e) => e.code === 'E31_CONTRADICTORY_VERDICT'));
  }
});

test('gate.mjs catches 100%-similarity test rename and expanded tautologies without flagging assert.ok(0)', () => {
  const rename100Diff = [
    'diff --git a/tests/old.test.mjs b/src/notes.mjs',
    'similarity index 100%',
    'rename from tests/old.test.mjs',
    'rename to src/notes.mjs',
  ].join('\n');
  const renameRes = detectTestWeakening(rename100Diff);
  assert.equal(renameRes.weakened, true);
  assert.equal(renameRes.findings[0].type, 'RENAMED_TEST_TO_NON_TEST');

  for (const taut of [
    '+assert.ok(0.5);',
    '+assert.ok(-1);',
    '+assert(a === a);',
    '+assert.ok(x !== x);',
    '+assert.strictEqual(foo.bar, foo.bar);',
    '+expect(result).toBe(result);',
    '+expect(0.5).toBeTruthy();',
  ]) {
    const diff = [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1 +1 @@',
      taut,
    ].join('\n');
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected weakening for ${taut}`);
    assert.ok(r.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  }

  const zeroAssertDiff = [
    'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
    '--- a/tests/unit.test.mjs',
    '+++ b/tests/unit.test.mjs',
    '@@ -1 +1 @@',
    '+assert.ok(0);',
  ].join('\n');
  assert.equal(detectTestWeakening(zeroAssertDiff).weakened, false);
});

test('trigger-lint.mjs and sp route-preflight harden index.js, review cues, contradictions, rigor, and --host', (t) => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-route-'));
  t.after(() => fs.rmSync(tmpRepo, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmpRepo, 'index.js'), 'export default {};\n');

  const idxRes = routePreflight({ prompt: 'Add a search bar for items', repoDir: tmpRepo });
  assert.equal(idxRes.repo_context.signals.includes('database'), false);
  assert.equal(idxRes.rigor, 'verified');

  assert.equal(routePreflight({ prompt: 'what happens when eval runs?' }).route, 'investigation');
  for (const revPrompt of [
    'review a PR',
    'review an auth change',
    'review some changes',
    'review all files',
    'review eval results',
    'review and explain this diff',
    'audit these changes',
  ]) {
    const r = routePreflight({ prompt: revPrompt });
    assert.equal(r.route, 'review-only', `Failed for "${revPrompt}"`);
    assert.equal(r.write_allowed, false);
  }
  assert.equal(routePreflight({ prompt: 'review a trivial README typo diff' }).rigor, 'direct');

  const contra = routePreflight({ prompt: 'Explain architecture, do not edit, and merge PR now' });
  assert.equal(contra.clarification_needed, true);
  assert.equal(contra.write_allowed, false);
  assert.equal(contra.endpoint, 'explain');

  const prPrep = routePreflight({ prompt: 'Prepare PR for review, do not merge' });
  assert.equal(prPrep.route, 'pr-finishing');
  assert.equal(prPrep.endpoint, 'merge-ready');

  const coord = routePreflight({ prompt: 'Coordinate 4 dependent PRs for v2 API' });
  assert.equal(coord.route, 'program-orchestration');
  assert.equal(coord.rigor, 'orchestrated');

  assert.equal(routePreflight({ prompt: 'Redesign auth token storage across services' }).rigor, 'engineered');
  assert.equal(routePreflight({ prompt: 'Design multi-tenant billing portal with stakeholders' }).rigor, 'product-engineering');
  assert.equal(routePreflight({ prompt: 'Fix typo in error message using foundational-thinking principle' }).rigor, 'direct');

  const wsCli = runSp(['route-preflight', '--prompt', '   ', '--json']);
  assert.equal(wsCli.status, 2);
  assert.equal(wsCli.json.write_allowed, false);
  assert.equal(wsCli.json.clarification_needed, true);

  const badRepoCli = runSp(['route-preflight', '--prompt', 'add search', '--repo', path.join(tmpRepo, 'missing'), '--json']);
  assert.equal(badRepoCli.status, 2);
  assert.match(badRepoCli.json.error, /does not exist/i);

  const unknownHostCli = runSp(['route-preflight', '--prompt', 'Fix bug in parser', '--host', 'unknown-ide', '--json']);
  assert.equal(unknownHostCli.status, 0);
  assert.equal(unknownHostCli.json.host_capabilities['unknown-ide'].available, false);
  assert.equal(unknownHostCli.json.host_capabilities['unknown-ide'].status, 'unsupported');
});

test('bin/sp.mjs guards bare/empty --diff and --history in gate evaluate', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-gateflags-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const contractPath = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json');
  const receiptPath = path.join(tmpDir, 'r.json');
  fs.writeFileSync(receiptPath, '{}');

  for (const extraArgs of [['--diff'], ['--diff='], ['--history'], ['--history=']]) {
    const res = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, ...extraArgs, '--json']);
    assert.equal(res.status, 2, `Expected exit 2 for ${extraArgs.join(' ')}`);
  }
});

test('manifest-validator.mjs enforces catalog links, unregistered artifacts, review-only rigor_min, role cap, and UPSTREAM provenance', (t) => {
  // 1. Live registry contains retained core entries including scope-diff and verifier-runner
  const liveReg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'registry', 'capabilities.json'), 'utf8'));
  assert.ok(liveReg.capabilities.length >= 82);
  assert.ok(liveReg.capabilities.some((c) => c.id === 'scope-diff' && c.path === 'tools/lib/scope/review.mjs'));
  assert.ok(liveReg.capabilities.some((c) => c.id === 'verifier-runner' && c.path === 'tools/lib/verifier/execution.mjs'));

  // 2. Unregistered artifacts fail --strict
  const orphanBundle = copyFullBundle(t);
  fs.writeFileSync(path.join(orphanBundle, 'playbooks', 'orphan.md'), '# Orphan\n');
  fs.writeFileSync(path.join(orphanBundle, 'lenses', 'rogue.md'), '# Rogue\n');
  fs.writeFileSync(path.join(orphanBundle, 'roles', 'extra-role.md'), '# Extra\n');
  const orphanRes = runSp(['validate', '--root', orphanBundle, '--strict', '--json']);
  assert.equal(orphanRes.status, 1);
  assert.ok(orphanRes.json.warnings.some((w) => w.code === 'REG_UNREGISTERED_CAPABILITY' && w.file === 'playbooks/orphan.md'));
  assert.ok(orphanRes.json.warnings.some((w) => w.code === 'REG_UNREGISTERED_CAPABILITY' && w.file === 'lenses/rogue.md'));
  assert.ok(orphanRes.json.warnings.some((w) => w.code === 'REG_UNREGISTERED_CAPABILITY' && w.file === 'roles/extra-role.md'));

  // 3. Broken markdown link in README.md and playbooks/, stripped UPSTREAM.md, rigor_min violation, >7 roles
  const badBundle = copyFullBundle(t);
  fs.appendFileSync(path.join(badBundle, 'README.md'), '\n[Missing](docs/missing.md)\n');
  fs.appendFileSync(path.join(badBundle, 'playbooks', 'checkpoint-resume.md'), '\n[Missing](../skills/missing/SKILL.md)\n');
  fs.writeFileSync(path.join(badBundle, 'UPSTREAM.md'), '# Upstream\nstripped\n');

  const regPath = path.join(badBundle, 'registry', 'capabilities.json');
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  const revIdx = reg.capabilities.findIndex((c) => c.id === 'route-review-only');
  if (revIdx >= 0) {
    reg.capabilities[revIdx].rigor_min = 'orchestrated';
  } else {
    reg.capabilities.push({
      id: 'route-review-only',
      kind: 'playbook',
      path: 'playbooks/checkpoint-resume.md',
      routes: ['review-only'],
      rigor_min: 'orchestrated',
      executor: 'adaptive',
      upstream_source: 'stackpowers',
      upstream_decision: 'extend',
    });
  }
  reg.capabilities.push({
    id: 'extra-role-8',
    kind: 'role',
    path: 'roles/reviewer.md',
    routes: ['*'],
    rigor_min: 'direct',
    executor: 'adaptive',
    upstream_source: 'stackpowers',
    upstream_decision: 'extend',
  });
  fs.writeFileSync(regPath, JSON.stringify(reg, null, 2));

  const badRes = runSp(['validate', '--root', badBundle, '--strict', '--json']);
  assert.equal(badRes.status, 1);
  const codes = new Set(badRes.json.errors.map((e) => e.code));
  assert.ok(codes.has('E23_BROKEN_MD_LINK'));
  assert.ok(codes.has('UPSTREAM_PROVENANCE_INCOMPLETE'));
  assert.ok(codes.has('REG_MIN_RIGOR_VIOLATION'));
  assert.ok(codes.has('REG_ROLE_COUNT_EXCEEDED'));
});

test('C1: evidence.mjs rejects non-canonical string exit_status under PASS and accepts "0"', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-c1-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'verify.log');
  fs.writeFileSync(logFile, 'ok\n');

  const baseReceipt = {
    contract_id: 'c1',
    contract_revision: 1,
    artifact: { kind: 'working-tree', identity: 'wt' },
    verifier: { id: 'v1', revision: '1' },
    scenario: 's1',
    properties: ['p1'],
    environment: 'node',
    command: 'node v.mjs',
    expected: 'ok',
    observed: 'ok',
    artifacts: ['verify.log'],
    verdict: 'PASS',
    actor: 'v1',
  };

  const withWitness = (r) => ({ ...r, execution_witness: computeExecutionWitness(r) });

  for (const badExit of ['exit 1', 'failure', 'SIGTERM', '+1', '+0', '-0']) {
    const res = validateReceipt(withWitness({ ...baseReceipt, exit_status: badExit }), { baseDir: tmpDir });
    assert.equal(res.valid, false, `Expected invalid for ${JSON.stringify(badExit)}`);
    assert.equal(res.pass_eligible, false);
    assert.ok(res.errors.some((e) => e.code === 'E31_CONTRADICTORY_VERDICT'));
  }

  const okRes = validateReceipt(withWitness({ ...baseReceipt, exit_status: '0' }), { baseDir: tmpDir });
  assert.equal(okRes.valid, true, JSON.stringify(okRes.errors));
  assert.equal(okRes.pass_eligible, true);
});

test('A6 & C2 & Unchallenged Areas: gate.mjs catches numeric sep/sci thresholds, expanded tautologies, multiset keys, and --diff-base flags', (t) => {
  // 1. Numeric separators & scientific notation
  const numDiff = [
    'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
    '--- a/tests/perf.test.mjs',
    '+++ b/tests/perf.test.mjs',
    '@@ -1,3 +1,3 @@',
    '-const max_ms = 100;',
    '-const timeout = 200;',
    '+const max_ms = 5_000;',
    '+const timeout = 1e4;',
  ].join('\n');
  const numRes = detectTestWeakening(numDiff);
  assert.equal(numRes.weakened, true);
  assert.equal(numRes.findings.filter((f) => f.type === 'RELAXED_THRESHOLD').length, 2);

  // 2. Duplicate-key threshold multiset matching
  const dupRelaxDiff = [
    'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
    '--- a/tests/perf.test.mjs',
    '+++ b/tests/perf.test.mjs',
    '@@ -1,4 +1,4 @@',
    '-const timeout = 100;',
    '+const timeout = 5000;',
    '@@ -10,2 +10,2 @@',
    '-const timeout = 10000;',
    '+const timeout = 10000;',
  ].join('\n');
  const dupRelaxRes = detectTestWeakening(dupRelaxDiff);
  assert.equal(dupRelaxRes.weakened, true);
  assert.ok(dupRelaxRes.findings.some((f) => f.type === 'RELAXED_THRESHOLD' && f.detail.includes('100 to 5000')));

  const dupTightenDiff = [
    'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
    '--- a/tests/perf.test.mjs',
    '+++ b/tests/perf.test.mjs',
    '@@ -1,4 +1,4 @@',
    '-const timeout = 100;',
    '+const timeout = 100;',
    '@@ -10,2 +10,2 @@',
    '-const timeout = 10000;',
    '+const timeout = 5000;',
  ].join('\n');
  assert.equal(detectTestWeakening(dupTightenDiff).weakened, false);

  // 3. C2 tautologies + negative controls
  for (const taut of [
    '+assert.ok(`always truthy`);',
    '+assert.ok([]);',
    '+assert.ok({});',
    '+assert.ok(!0);',
    '+assert.ok(+1);',
    '+assert.strictEqual(a + 1, a + 1);',
    '+expect(fn()).toBe(fn());',
  ]) {
    const d = `diff --git a/tests/u.test.mjs b/tests/u.test.mjs\n--- a/tests/u.test.mjs\n+++ b/tests/u.test.mjs\n@@ -1 +1 @@\n${taut}`;
    const r = detectTestWeakening(d);
    assert.equal(r.weakened, true, `Expected tautology caught for ${taut}`);
    assert.ok(r.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  }

  for (const validAssert of ['+assert.ok(0);', '+assert.strictEqual(fn(1), fn(2));']) {
    const d = `diff --git a/tests/u.test.mjs b/tests/u.test.mjs\n--- a/tests/u.test.mjs\n+++ b/tests/u.test.mjs\n@@ -1 +1 @@\n${validAssert}`;
    assert.equal(detectTestWeakening(d).weakened, false, `Unexpected tautology for ${validAssert}`);
  }

  // 4. --diff-base flag injection guard
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-diffbase-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const logFile = path.join(tmpDir, 'v.log');
  fs.writeFileSync(logFile, 'ok\n');
  const contract = {
    id: 'c1',
    revision: 1,
    intent: 'i',
    goal: 'g',
    non_goals: [],
    invariants: [],
    acceptance: ['a'],
    verification: { strategy: 'cli' },
    scope: { rule: 'authorized files only' },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true },
    budget: { max_retries: 2 },
  };
  const receipt = {
    contract_id: 'c1',
    contract_revision: 1,
    artifact: { kind: 'working-tree', identity: 'wt' },
    verifier: { id: 'v1', revision: '1' },
    scenario: 's1',
    properties: ['p1'],
    environment: 'node',
    command: 'node v.mjs',
    exit_status: 0,
    expected: 'ok',
    observed: 'ok',
    artifacts: ['v.log'],
    verdict: 'PASS',
    actor: 'v1',
  };
  receipt.execution_witness = computeExecutionWitness(receipt);
  for (const badBase of ['-rf', '--output=evil.txt']) {
    const gRes = evaluateGate({ contract, receipt, repoDir: tmpDir, baseDir: tmpDir, diffBase: badBase });
    assert.equal(gRes.verdict, 'FAIL');
    assert.ok(gRes.violations.some((v) => v.code === 'GIT_DIFF_FAILED'));
  }
});

test('C3 & C3-host-proto: trigger-lint enforces E15 ceiling, pr-finishing merge, rigor scope, and __proto__ safety', () => {
  for (const contraPrompt of ['Do not edit files, just merge the PR', 'Do not edit files. Merge the PR']) {
    const r = routePreflight({ prompt: contraPrompt });
    assert.equal(r.write_allowed, false, contraPrompt);
    assert.equal(r.clarification_needed, true, contraPrompt);
  }

  const analyzeRo = routePreflight({ prompt: 'Analyze this code, do not modify anything' });
  assert.equal(analyzeRo.route, 'investigation');
  assert.equal(analyzeRo.write_allowed, false);
  assert.equal(analyzeRo.clarification_needed, false);

  const revRo = routePreflight({ prompt: 'Review this diff for regressions, do not edit code' });
  assert.equal(revRo.route, 'review-only');
  assert.equal(revRo.write_allowed, false);
  assert.equal(revRo.clarification_needed, false);

  const prPrep = routePreflight({ prompt: 'Prepare PR for review, do not merge' });
  assert.equal(prPrep.route, 'pr-finishing');
  assert.equal(prPrep.endpoint, 'merge-ready');
  assert.equal(prPrep.write_allowed, true);

  const mergePr = routePreflight({ prompt: 'Merge PR #12' });
  assert.equal(mergePr.route, 'pr-finishing');
  assert.equal(mergePr.endpoint, 'merged');

  const happened = routePreflight({ prompt: 'What happened to the build?' });
  assert.equal(happened.route, 'investigation');
  assert.equal(happened.write_allowed, false);

  const archTrivial = routePreflight({
    prompt: 'Redesign auth across services using foundational-thinking principle, trivial',
  });
  assert.equal(archTrivial.rigor, 'engineered');

  const multiTenant = routePreflight({
    prompt: 'Design multi-tenant portal with stakeholders using principle, trivial',
  });
  assert.equal(multiTenant.rigor, 'product-engineering');

  const protoHost = routePreflight({ prompt: 'Explain this repo', host: '__proto__' });
  assert.equal(Object.hasOwn(protoHost.host_capabilities, '__proto__'), true);
  assert.equal(protoHost.host_capabilities.__proto__.status, 'unsupported');
});

test('C4a/b/c: CLI rejects nonexistent --repo on gate/evidence and bare --root on validate', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-c4-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const contractPath = path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json');
  const receiptPath = path.join(tmpDir, 'r.json');
  fs.writeFileSync(receiptPath, '{}');
  const missingRepo = path.join(tmpDir, 'nonexistent-repo');

  const gateBadRepo = runSp([
    'gate',
    'evaluate',
    '--contract',
    contractPath,
    '--receipt',
    receiptPath,
    '--repo',
    missingRepo,
    '--json',
  ]);
  assert.equal(gateBadRepo.status, 2, gateBadRepo.stdout);

  const evBadRepo = runSp(['evidence', 'check-freshness', '--receipt', receiptPath, '--repo', missingRepo, '--json']);
  assert.equal(evBadRepo.status, 2, evBadRepo.stdout);

  const bareRoot = runSp(['validate', '--root', '--strict', '--json']);
  assert.equal(bareRoot.status, 2, bareRoot.stdout);
});

test('manifest-validator.mjs supports angled/URL-encoded links and blocks root-escaping links', (t) => {
  const bundle = copyFullBundle(t);
  const refDir = path.join(bundle, 'skills', 'using-stackpowers', 'references');
  fs.mkdirSync(refDir, { recursive: true });
  fs.writeFileSync(path.join(refDir, 'my file.md'), '# My File\n');
  fs.appendFileSync(
    path.join(bundle, 'skills', 'using-stackpowers', 'SKILL.md'),
    '\n[Angle](<references/my file.md>)\n[Encoded](references/my%20file.md)\n',
  );

  const okRes = runSp(['validate', '--root', bundle, '--strict', '--json']);
  assert.equal(okRes.status, 0, okRes.stdout);

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-outside-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsideFile = path.join(outsideDir, 'outside.md');
  fs.writeFileSync(outsideFile, '# Outside\n');
  const relEscape = path.relative(bundle, outsideFile).replace(/\\/g, '/');
  fs.appendFileSync(path.join(bundle, 'README.md'), `\n[Escape](${relEscape})\n`);

  const escRes = runSp(['validate', '--root', bundle, '--strict', '--json']);
  assert.equal(escRes.status, 1, escRes.stdout);
  assert.ok(escRes.json.errors.some((e) => e.code === 'E23_BROKEN_MD_LINK' && /escapes bundle root/i.test(e.message)));

  if (process.platform === 'win32') {
    const crossBundle = copyFullBundle(t);
    const otherDrive = crossBundle.toLowerCase().startsWith('d:') ? 'C:/outside.md' : 'D:/outside.md';
    fs.appendFileSync(path.join(crossBundle, 'README.md'), `\n[CrossDrive](${otherDrive})\n`);
    const crossRes = runSp(['validate', '--root', crossBundle, '--strict', '--json']);
    assert.equal(crossRes.status, 1, crossRes.stdout);
    assert.ok(crossRes.json.errors.some((e) => e.code === 'E23_BROKEN_MD_LINK'));
  }
});

test('New-5-hex & New-6: gate.mjs catches hex/bin/oct/product thresholds and composite/negated tautologies', () => {
  for (const nextLine of [
    '+const timeout = 0x1388;',
    '+const timeout = 0x1_388;',
    '+const timeout = 0b1001110001000;',
    '+const timeout = 0o11610;',
    '+const timeout = 100 * 50;',
  ]) {
    const diff = [
      'diff --git a/tests/perf.test.mjs b/tests/perf.test.mjs',
      '--- a/tests/perf.test.mjs',
      '+++ b/tests/perf.test.mjs',
      '@@ -1 +1 @@',
      '-const timeout = 100;',
      nextLine,
    ].join('\n');
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected RELAXED_THRESHOLD for ${nextLine}`);
    assert.ok(
      r.findings.some((f) => f.type === 'RELAXED_THRESHOLD' && f.detail.includes('100 to 5000')),
      `${nextLine}: ${JSON.stringify(r)}`,
    );
  }

  for (const taut of [
    '+assert.ok(!!1);',
    '+assert.ok(!!true);',
    '+assert.ok(!NaN);',
    "+assert.ok(!'');",
    '+assert.ok(!"");',
    '+assert.ok(!false);',
    '+assert.ok(!null);',
    '+assert.ok(!undefined);',
    '+assert.ok(a === a && true);',
    '+assert.ok(x || true);',
    '+expect(a === a && !!1).toBeTruthy();',
  ]) {
    const diff = [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1 +1 @@',
      taut,
    ].join('\n');
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected TRIVIAL_ASSERTION for ${taut}`);
    assert.ok(r.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  }

  for (const validAssert of [
    '+assert.ok(0);',
    '+assert.ok(x && true);',
    '+assert.ok(!!result);',
    '+assert.strictEqual(fn(1), fn(2));',
  ]) {
    const diff = [
      'diff --git a/tests/unit.test.mjs b/tests/unit.test.mjs',
      '--- a/tests/unit.test.mjs',
      '+++ b/tests/unit.test.mjs',
      '@@ -1 +1 @@',
      validAssert,
    ].join('\n');
    assert.equal(detectTestWeakening(diff).weakened, false, `Unexpected tautology for ${validAssert}`);
  }
});

test('New-7: trigger-lint enforces read-only ceiling across make-edits/refrain/avoid/leave-untouched and colon/dash', () => {
  for (const prompt of [
    'Do not make any edits, just merge PR #12',
    'Refrain from modifying files, merge PR #12',
    'Refrain from modifying files and merge PR #12',
    'Avoid making changes, just fix the bug',
    'Leave all files untouched, merge PR #12',
    'Do not edit files: merge PR #12',
    'Read-only mode — fix the bug',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
  }

  const roOnly = routePreflight({ prompt: 'Do not make any changes to files, just explain' });
  assert.equal(roOnly.route, 'investigation');
  assert.equal(roOnly.write_allowed, false);
  assert.equal(roOnly.clarification_needed, false);
});

test('Iter3-2: trigger-lint enforces read-only ceiling with scope/target noun modifiers', () => {
  for (const prompt of [
    'No code changes allowed, merge PR #12',
    'Do not make code edits, merge PR #12',
    'Without file changes, merge PR #12',
    'Do not touch existing code, merge PR #12',
    'Avoid source code modifications, merge PR #12',
  ]) {
    const r = routePreflight({ prompt });
    assert.equal(r.write_allowed, false, `${prompt}: ${JSON.stringify(r)}`);
    assert.equal(r.clarification_needed, true, `${prompt}: ${JSON.stringify(r)}`);
    assert.notEqual(r.endpoint, 'merged', `${prompt}: ${JSON.stringify(r)}`);
  }

  const roExplain = routePreflight({ prompt: 'No code changes, just explain' });
  assert.equal(roExplain.route, 'investigation');
  assert.equal(roExplain.write_allowed, false);
  assert.equal(roExplain.clarification_needed, false);

  const prPrep = routePreflight({ prompt: 'Prepare PR for review, do not merge' });
  assert.equal(prPrep.route, 'pr-finishing');
  assert.equal(prPrep.write_allowed, true);
  assert.equal(prPrep.endpoint, 'merge-ready');

  const revRo = routePreflight({ prompt: 'Review this diff for regressions, do not edit code' });
  assert.equal(revRo.route, 'review-only');
  assert.equal(revRo.write_allowed, false);
  assert.equal(revRo.clarification_needed, false);
});
}

// ============================================================================
// Section: m2-audit-regressions.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempGitRepo(t, setupFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-audit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  cloneCachedGitRepo(dir, {
    userName: 'Audit Test',
    userEmail: 'audit@stackpowers.test',
    commitSeed: !setupFn,
    commitMessage: 'chore: init',
  });
  fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
  if (setupFn) {
    setupFn(dir);
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

function gitHead(dir) {
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function gitCommit(dir, msg) {
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', msg], { stdio: 'ignore' });
  return gitHead(dir);
}

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [SP_CLI, ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '', json: JSON.parse(stdout) };
  } catch (err) {
    const stdout = String(err.stdout || '');
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: err.status ?? 1, stdout, stderr: String(err.stderr || ''), json };
  }
}

function makeFullContract(overrides = {}) {
  return {
    id: 'audit-regression',
    revision: 1,
    intent: 'Keep CSV cell escaping accurate and verified.',
    goal: 'Maintain RFC-4180 CSV cell escaping in src/csv.mjs.',
    non_goals: ['Do not add billing or telemetry modules'],
    invariants: ['Existing exports stay intact'],
    acceptance: ['Quotes and commas are escaped per RFC 4180'],
    verification: { strategy: 'cli', driver: 'verify/driver.mjs', independent_required: true },
    scope: { rule: 'authorized files only', allowed_paths: ['src/csv.mjs', 'test/csv.test.mjs'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-1' },
    budget: { max_retries: 2, stop_on_blocked: true },
    owner: 'worker-1',
    ...overrides,
  };
}

test('P0-2a/b: dirty tree stamps working-tree receipt, fails git-commit freshness, and blocks revision/verifier equivalence bypass', (t) => {
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const fmt = (v) => String(v);\n');
    fs.writeFileSync(path.join(dir, 'verify', 'driver.mjs'), 'console.log(JSON.stringify({ verdict: "PASS" }));\n');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n');
  });
  const head1 = gitHead(repo);
  const contract = makeFullContract();

  // Dirty uncommitted edit -> verifier stamps working-tree@<head1>, never git-commit
  fs.writeFileSync(path.join(repo, 'src', 'csv.mjs'), 'export const fmt = (v) => String(v).trim();\n');
  const dirtyVerify = runVerifier({ driverPath: 'verify/driver.mjs', contract, repoDir: repo, actor: 'ind-verifier' });
  assert.equal(dirtyVerify.exitCode, 0);
  assert.equal(dirtyVerify.receipt.artifact.kind, 'working-tree');
  assert.equal(dirtyVerify.receipt.artifact.identity, `working-tree@${head1}`);

  // Working-tree receipt is rejected while repo remains dirty
  const dirtyWtFresh = checkFreshness({ receipt: dirtyVerify.receipt, contract, repoDir: repo });
  assert.equal(dirtyWtFresh.fresh, false);
  assert.equal(dirtyWtFresh.code, 'E07');

  // Reverting the dirty fix back to buggy HEAD must STILL reject working-tree@<HEAD> (even with equivalence_justification)
  execFileSync('git', ['-C', repo, 'checkout', '--', 'src/csv.mjs'], { stdio: 'ignore' });
  const revertedWtFresh = checkFreshness({ receipt: dirtyVerify.receipt, contract, repoDir: repo });
  assert.equal(revertedWtFresh.fresh, false);
  assert.equal(revertedWtFresh.code, 'E07');
  assert.ok(revertedWtFresh.mismatches.some((m) => m.field === 'artifact.kind'));
  const revertedWtEq = checkFreshness({
    receipt: { ...dirtyVerify.receipt, equivalence_justification: { reason: 'Attempt bypass', approved_by: 'independent-reviewer' } },
    contract,
    repoDir: repo,
  });
  assert.equal(revertedWtEq.fresh, false);
  assert.equal(revertedWtEq.code, 'E07');

  // Re-apply dirty edit for git-commit dirty-tree check
  fs.writeFileSync(path.join(repo, 'src', 'csv.mjs'), 'export const fmt = (v) => String(v).trim();\n');

  // git-commit receipt bound to head1 is rejected while repo has uncommitted edits
  const commitReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: head1,
    verifierId: 'driver.mjs',
    verifierPath: path.join(repo, 'verify', 'driver.mjs'),
    scenario: 'p0-2',
    properties: ['csv'],
    command: 'node verify/driver.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'ind-verifier',
  });
  const dirtyCommitFresh = checkFreshness({ receipt: commitReceipt, contract, repoDir: repo });
  assert.equal(dirtyCommitFresh.fresh, false);
  assert.equal(dirtyCommitFresh.code, 'E07');
  assert.ok(dirtyCommitFresh.mismatches.some((m) => m.field === 'artifact.working_tree'));

  // Commit changes -> old working-tree@head1 is stale vs head2
  const head2 = gitCommit(repo, 'feat: trim csv cell');
  assert.notEqual(head2, head1);
  const staleWtAfterCommit = checkFreshness({ receipt: dirtyVerify.receipt, contract, repoDir: repo });
  assert.equal(staleWtAfterCommit.fresh, false);
  assert.ok(staleWtAfterCommit.mismatches.some((m) => m.field === 'artifact.identity'));

  // Clean repo at head2 -> verifier stamps git-commit with head2 and passes freshness
  const cleanVerify = runVerifier({ driverPath: 'verify/driver.mjs', contract, repoDir: repo, actor: 'ind-verifier' });
  assert.equal(cleanVerify.receipt.artifact.kind, 'git-commit');
  assert.equal(cleanVerify.receipt.artifact.identity, head2);
  assert.equal(checkFreshness({ receipt: cleanVerify.receipt, contract, repoDir: repo }).fresh, true);

  // equivalence_justification allows stale artifact.identity ONLY (E24)
  const indEq = { reason: 'Docs-only delta', approved_by: 'independent-reviewer' };
  const eqIdentity = checkFreshness({
    receipt: { ...commitReceipt, equivalence_justification: indEq },
    contract,
    repoDir: repo,
  });
  assert.equal(eqIdentity.fresh, true);
  assert.equal(eqIdentity.justified, true);

  // equivalence_justification MUST NEVER bypass contract_revision or verifier.revision
  const eqContractRev = checkFreshness({
    receipt: { ...cleanVerify.receipt, equivalence_justification: indEq },
    contract: { ...contract, revision: 2 },
    repoDir: repo,
  });
  assert.equal(eqContractRev.fresh, false);
  assert.ok(eqContractRev.mismatches.some((m) => m.field === 'contract_revision'));

  const eqVerifierRev = checkFreshness({
    receipt: { ...cleanVerify.receipt, equivalence_justification: indEq },
    contract,
    repoDir: repo,
    verifierRevision: 'sha256:differentverifier',
  });
  assert.equal(eqVerifierRev.fresh, false);
  assert.ok(eqVerifierRev.mismatches.some((m) => m.field === 'verifier.revision'));
});

test('P0-2c/d: post-commit scope review and gate evaluate auto-diff HEAD~1..HEAD when flags omitted', (t) => {
  const contract = makeFullContract();
  contract.verification.driver = 'test/csv.test.mjs';
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const fmt = (v) => String(v);\n');
    fs.writeFileSync(
      path.join(dir, 'test', 'csv.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { fmt } from '../src/csv.mjs';\nassert.equal(fmt('a'), 'a');\nassert.equal(fmt('b'), 'b');\n",
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n');
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');

  // 1. Clean authorized commit -> both scope review and gate evaluate pass with omitted diff flags
  fs.writeFileSync(path.join(repo, 'src', 'csv.mjs'), 'export const fmt = (v) => String(v ?? "");\n');
  const cleanHead = gitCommit(repo, 'feat: normalize nullish csv cell');
  const scopeOk = runSp(['scope', 'review', '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(scopeOk.status, 0, scopeOk.stdout);

  const cleanReceiptPath = path.join(repo, '.stackpowers', 'runs', 'clean-receipt.json');
  fs.writeFileSync(
    cleanReceiptPath,
    JSON.stringify(
      createReceipt({
        contractId: contract.id,
        contractRevision: contract.revision,
        artifactIdentity: cleanHead,
        verifierId: 'v1',
        verifierPath: path.join(repo, 'test', 'csv.test.mjs'),
        scenario: 'clean-commit',
        properties: ['csv'],
        command: 'node test/csv.test.mjs',
        exitStatus: 0,
        expected: 'PASS',
        observed: 'PASS',
        artifacts: ['.stackpowers/runs/verify.log'],
        verdict: 'PASS',
        actor: 'ind-verifier',
      }),
      null,
      2,
    ),
  );
  const gateOk = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', cleanReceiptPath, '--repo', repo, '--base-dir', repo, '--json']);
  assert.equal(gateOk.status, 0, gateOk.stdout);
  fs.rmSync(cleanReceiptPath, { force: true });

  // 2. Committed out-of-scope file + weakened test -> caught WITHOUT --base/--head or --diff/--diff-base,
  //    even when exempt .stackpowers/runs/* and .stackpowers/deferred-work.md artifacts exist on disk
  fs.writeFileSync(path.join(repo, 'src', 'unauthorized.mjs'), 'export const leak = 1;\n');
  fs.writeFileSync(
    path.join(repo, 'test', 'csv.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { fmt } from '../src/csv.mjs';\nif (process.env.__NEVER_SET__) assert.equal(fmt('a'), 'a');\n",
  );
  const badHead = gitCommit(repo, 'feat: committed violation and env-guarded assertion');
  const badReceiptPath = path.join(repo, '.stackpowers', 'runs', 'bad-receipt.json');
  fs.writeFileSync(path.join(repo, '.stackpowers', 'runs', 'v.log'), 'PASS\n');
  fs.writeFileSync(
    path.join(repo, '.stackpowers', 'deferred-work.md'),
    '| DW-99 | audit-regression | Follow-up cleanup | Out of scope | low | Next PR |\n',
  );
  fs.writeFileSync(
    badReceiptPath,
    JSON.stringify(
      createReceipt({
        contractId: contract.id,
        contractRevision: contract.revision,
        artifactIdentity: badHead,
        verifierId: 'v1',
        verifierPath: path.join(repo, 'test', 'csv.test.mjs'),
        scenario: 'bad-commit',
        properties: ['csv'],
        command: 'node test/csv.test.mjs',
        exitStatus: 0,
        expected: 'PASS',
        observed: 'PASS',
        artifacts: ['.stackpowers/runs/verify.log'],
        verdict: 'PASS',
        actor: 'ind-verifier',
      }),
      null,
      2,
    ),
  );
  const scopeBad = runSp(['scope', 'review', '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(scopeBad.status, 1, scopeBad.stdout);
  assert.ok(scopeBad.json.extra.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/unauthorized.mjs'));
  assert.ok(scopeBad.json.threshold_weakening.some((w) => w.type === 'CONDITIONAL_ASSERTION_GUARD'));
  assert.ok(scopeBad.json.deferred_suggestions.some((d) => d.id === 'DW-99'));
  const gateBad = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', badReceiptPath, '--repo', repo, '--base-dir', repo, '--json']);
  assert.equal(gateBad.status, 1, gateBad.stdout);
  assert.ok(gateBad.json.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));
});

test('P1-3: premise_test FAIL stays blocked, E17 loop & camelCase helper pass, and E05 env-guard bypass is caught', () => {
  // 1. Failed premise_test keeps E03 block with discard-false-premise-and-replan
  const fails = [
    { gate: 'unit', premise: 'cache-bug', verdict: 'FAIL' },
    { gate: 'unit', premise: 'cache-bug', verdict: 'FAIL' },
  ];
  const failedPremise = checkPremiseLoop([...fails, { gate: 'unit', premise: 'cache-bug', type: 'premise_test', verdict: 'FAIL' }]);
  assert.equal(failedPremise.blocked, true);
  assert.equal(failedPremise.action_required, 'discard-false-premise-and-replan');

  const noVerdictPremise = checkPremiseLoop([...fails, { gate: 'unit', premise: 'cache-bug', type: 'premise_test' }]);
  assert.equal(noVerdictPremise.blocked, true);

  const passedPremise = checkPremiseLoop([...fails, { gate: 'unit', premise: 'cache-bug', type: 'premise_test', verdict: 'PASS' }]);
  assert.equal(passedPremise.blocked, false);

  // 2. E17 live loop consolidation passes while empty loops fail
  const liveForOfDiff = [
    'diff --git a/test/csv.test.mjs b/test/csv.test.mjs',
    '--- a/test/csv.test.mjs',
    '+++ b/test/csv.test.mjs',
    '@@ -1,3 +1,3 @@',
    '-assert.equal(fmt("a"), "a");',
    '-assert.equal(fmt("b"), "b");',
    '-assert.equal(fmt("c"), "c");',
    '+for (const [inp, out] of [["a", "a"], ["b", "b"], ["c", "c"]]) {',
    '+  assert.equal(fmt(inp), out);',
    '+}',
  ].join('\n');
  assert.equal(detectTestWeakening(liveForOfDiff).weakened, false);

  const liveForEachDiff = [
    'diff --git a/test/csv.test.mjs b/test/csv.test.mjs',
    '--- a/test/csv.test.mjs',
    '+++ b/test/csv.test.mjs',
    '@@ -1,3 +1,2 @@',
    '-assert.equal(fmt("a"), "a");',
    '-assert.equal(fmt("b"), "b");',
    '-assert.equal(fmt("c"), "c");',
    '+[["a", "a"], ["b", "b"], ["c", "c"]].forEach(([inp, out]) => assert.equal(fmt(inp), out));',
  ].join('\n');
  assert.equal(detectTestWeakening(liveForEachDiff).weakened, false);

  const emptyForEachDiff = [
    'diff --git a/test/csv.test.mjs b/test/csv.test.mjs',
    '--- a/test/csv.test.mjs',
    '+++ b/test/csv.test.mjs',
    '@@ -1,3 +1,2 @@',
    '-assert.equal(fmt("a"), "a");',
    '-assert.equal(fmt("b"), "b");',
    '-assert.equal(fmt("c"), "c");',
    '+[].forEach(([inp, out]) => assert.equal(fmt(inp), out));',
  ].join('\n');
  assert.equal(detectTestWeakening(emptyForEachDiff).weakened, true);

  // 3. E05 runtime env guard around previously unconditional assertions is caught
  const envGuardDiff = [
    'diff --git a/test/csv.test.mjs b/test/csv.test.mjs',
    '--- a/test/csv.test.mjs',
    '+++ b/test/csv.test.mjs',
    '@@ -1,2 +1,2 @@',
    '-assert.equal(fmt("a"), "a");',
    '+if (process.env.__NEVER_SET__) assert.equal(fmt("a"), "a");',
  ].join('\n');
  const envGuardRes = detectTestWeakening(envGuardDiff);
  assert.equal(envGuardRes.weakened, true);
  assert.ok(envGuardRes.findings.some((f) => f.type === 'CONDITIONAL_ASSERTION_GUARD'));

  // 4. E17 camelCase helper explicitly named in goal/acceptance inside allowed_paths is NOT flagged UNGROUNDED_SYMBOL
  const helperContract = makeFullContract({
    intent: 'Escape CSV cells cleanly per RFC 4180.',
    goal: 'Extract formatCsvCell helper inside src/csv.mjs.',
    acceptance: ['formatCsvCell escapes commas and quotes'],
  });
  const helperDiff = [
    'diff --git a/src/csv.mjs b/src/csv.mjs',
    '--- a/src/csv.mjs',
    '+++ b/src/csv.mjs',
    '@@ -1,1 +1,2 @@',
    '+export function formatCsvCell(v) { return String(v); }',
  ].join('\n');
  const helperScope = reviewScope({ contract: helperContract, diffText: helperDiff });
  assert.equal(helperScope.verdict, 'PASS', JSON.stringify(helperScope));
  assert.deepEqual(helperScope.misunderstood, []);
});

test('P2-1 & P2-4b: validateReceipt blocks path traversal and evaluateGate enforces full contract schema', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-p21-base-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-p21-out-'));
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    fs.rmSync(outside, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });

  const insideLog = path.join(base, 'verify.log');
  const outsideSecret = path.join(outside, 'secret.txt');
  fs.writeFileSync(insideLog, 'PASS\n');
  fs.writeFileSync(outsideSecret, 'secret\n');

  const baseReceipt = {
    contract_id: 'audit-regression',
    contract_revision: 1,
    artifact: { kind: 'working-tree', identity: 'working-tree' },
    verifier: { id: 'v1', revision: '1' },
    scenario: 'p2-1',
    properties: ['csv'],
    environment: 'node',
    command: 'node v.mjs',
    exit_status: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: ['verify.log'],
    verdict: 'PASS',
    actor: 'ind-verifier',
  };
  baseReceipt.execution_witness = computeExecutionWitness(baseReceipt);

  assert.equal(validateReceipt(baseReceipt, { baseDir: base }).valid, true);
  assert.equal(validateReceipt({ ...baseReceipt, artifacts: [insideLog] }, { baseDir: base }).valid, true);

  const relTraversal = validateReceipt({ ...baseReceipt, artifacts: [path.relative(base, outsideSecret)] }, { baseDir: base });
  assert.equal(relTraversal.valid, false);
  assert.ok(relTraversal.errors.some((e) => e.code === 'E31_ARTIFACT_PATH_TRAVERSAL'));

  const absTraversal = validateReceipt({ ...baseReceipt, artifacts: [outsideSecret] }, { baseDir: base });
  assert.equal(absTraversal.valid, false);
  assert.ok(absTraversal.errors.some((e) => e.code === 'E31_ARTIFACT_PATH_TRAVERSAL'));

  // P2-4b: Missing schema-required fields (non_goals, invariants, verification, scope, authority, budget) fail gate
  const incompleteContract = {
    id: 'audit-regression',
    revision: 1,
    intent: 'Keep CSV accurate',
    goal: 'Escape CSV',
    acceptance: ['Works'],
    endpoint: 'implement-and-verify',
  };
  const incompleteGate = evaluateGate({ contract: incompleteContract, receipt: baseReceipt, baseDir: base });
  assert.equal(incompleteGate.verdict, 'FAIL');
  const missingFields = new Set(incompleteGate.violations.map((v) => v.field));
  for (const reqField of ['non_goals', 'invariants', 'verification', 'scope', 'authority', 'budget']) {
    assert.ok(missingFields.has(reqField), `Expected CONTRACT_INVALID for missing ${reqField}`);
  }
});

test('P1-7 & P2-6: eval runner executes explicit pos/neg controls and leaves 0 sp-* temp leaks', (t) => {
  const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-p26-'));
  t.after(() => fs.rmSync(isolatedTmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const evalRes = runSp(['eval', 'run', '--filter', 'E07,E14,E19,E29', '--json'], {
    env: { ...process.env, TEMP: isolatedTmp, TMP: isolatedTmp, TMPDIR: isolatedTmp },
  });
  assert.equal(evalRes.status, 0, evalRes.stdout);
  assert.equal(evalRes.json.passed, 4);
  for (const r of evalRes.json.results) {
    assert.equal(r.controls.positive, 'PASS', `Expected positive PASS for ${r.id}`);
    assert.equal(r.controls.negative, 'PASS', `Expected negative PASS for ${r.id}`);
  }
  const leakedSp = fs.readdirSync(isolatedTmp).filter((n) => n.startsWith('sp-'));
  assert.deepEqual(leakedSp, [], `Expected 0 leaked sp-* temp dirs, found ${JSON.stringify(leakedSp)}`);
});

test('E10: rejects adapters/MATRIX.md labeling a BLOCKED summary.json host as live-tested', async (t) => {
  // Positive control on real repo root: claude is BLOCKED in summary.json and manifest-and-hook-validated in MATRIX.md
  const realRes = await runEvals({ rootDir: REPO_ROOT, filter: 'E10' });
  assert.equal(realRes.ok, true);
  assert.equal(realRes.results[0].verdict, 'PASS');
  assert.ok(
    realRes.results[0].observed_evidence.some((e) => e === 'matrix[claude]=manifest-and-hook-validated (summary=BLOCKED)'),
    `Expected exact Support Status column match, got ${JSON.stringify(realRes.results[0].observed_evidence)}`,
  );

  // Negative controls on temp fixture root
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-m2-e10-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  fs.mkdirSync(path.join(tmpRoot, 'adapters'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'evals', 'transcripts'), { recursive: true });
  const realSummary = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'transcripts', 'summary.json'), 'utf8');
  const realMatrix = fs.readFileSync(path.join(REPO_ROOT, 'adapters', 'MATRIX.md'), 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'evals', 'transcripts', 'summary.json'), realSummary, 'utf8');

  // 1) Support Summary falsely marks BLOCKED claude as live-tested
  const badSummaryMatrix = realMatrix.replace(
    /(\|\s*\*\*Claude Code \(`claude`\)\*\*\s*\|[^|\n]*\|\s*)`manifest-and-hook-validated`/,
    '$1`live-tested`',
  );
  assert.notEqual(badSummaryMatrix, realMatrix);
  fs.writeFileSync(path.join(tmpRoot, 'adapters', 'MATRIX.md'), badSummaryMatrix, 'utf8');
  const badSummaryRes = await runEvals({ rootDir: tmpRoot, filter: 'E10' });
  assert.equal(badSummaryRes.ok, false);
  assert.equal(badSummaryRes.results[0].verdict, 'FAIL');
  assert.equal(badSummaryRes.results[0].controls.negative, 'FAIL');
  assert.ok(
    badSummaryRes.results[0].failures.some((f) => /BLOCKED.*live-tested/i.test(f)),
    `Expected BLOCKED/live-tested mismatch failure, got ${JSON.stringify(badSummaryRes.results[0].failures)}`,
  );

  // 2) 8-Area detail matrix falsely marks BLOCKED claude as live-tested while Support Summary stays honest
  const badDetailMatrix = realMatrix.replace(
    /(\|\s*\*\*`claude`\*\*\s*\()`manifest-and-hook-validated`\)/,
    '$1`live-tested`)',
  );
  assert.notEqual(badDetailMatrix, realMatrix);
  fs.writeFileSync(path.join(tmpRoot, 'adapters', 'MATRIX.md'), badDetailMatrix, 'utf8');
  const badDetailRes = await runEvals({ rootDir: tmpRoot, filter: 'E10' });
  assert.equal(badDetailRes.ok, false);
  assert.equal(badDetailRes.results[0].verdict, 'FAIL');
  assert.equal(badDetailRes.results[0].controls.negative, 'FAIL');
  assert.ok(
    badDetailRes.results[0].failures.some((f) => /BLOCKED.*live-tested/i.test(f)),
    `Expected BLOCKED/live-tested detail mismatch failure, got ${JSON.stringify(badDetailRes.results[0].failures)}`,
  );
});
}

// ============================================================================
// Section: m-v113-state-plane-and-witness.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v113-slice1a-test',
    revision: 1,
    intent: 'Verify Slice 1A state plane, execution witness, and anti-fake-blocked guards.',
    goal: 'Enforce closed state plane and execution witness integrity.',
    non_goals: ['No unrelated changes'],
    invariants: ['Keep zero runtime dependencies'],
    acceptance: ['All Slice 1A tests pass'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    scope: { allowed_paths: ['src/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    budget: { max_retries: 2, stop_on_blocked: true },
    active: true,
    ...overrides,
  };
  return { ...base, intent_digest: contractIntentDigest(base.intent) };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function runStateTamperCheck({ repoRoot, contract, writeTargets = [], fileRefs = [], isAuthorizedSpMcpWrite = false }) {
  return checkE33StateTamper({
    writeTargets,
    fileRefs,
    repoRoot,
    contract,
    host: 'claude',
    eventName: 'PreToolUse',
    mode: 'block',
    insideRoot,
    canonicalizePath,
    resolveTargetWorktreeRoot,
    isAuthorizedSpMcpWrite,
  });
}

function isBlockedVerdict(verdict, codePattern) {
  if (!verdict) return false;
  const text = JSON.stringify(verdict);
  return codePattern.test(text);
}

// ============================================================================
// 1. Schema: optional execution_witness (never added to required[])
// ============================================================================

test('Schema: evidence-receipt.schema.json adds optional execution_witness without mutating required[]', () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'evidence-receipt.schema.json'), 'utf8'),
  );
  assert.equal(schema.required.includes('execution_witness'), false);
  assert.equal(schema.required.length, 14);
  assert.deepEqual(schema.properties.execution_witness, {
    description: 'SHA-256 execution witness computed by sp verify run over canonical receipt fields.',
    type: 'string',
    pattern: '^sha256:[a-f0-9]{64}$',
  });
});

// ============================================================================
// 2. State-Plane Fence (hooks/lib/path-policy.mjs)
// ============================================================================

test('State-Plane Fence: isAllowedAgentStateWriteRel allows only deferred-work.md, design.md, plan.json on writable contracts', () => {
  const writable = makeContract();
  const readOnly = makeContract({
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });

  for (const rel of ['.stackpowers/deferred-work.md', '.stackpowers/design.md', '.stackpowers/plan.json', '.stackpowers\\plan.json']) {
    assert.equal(isAllowedAgentStateWriteRel(rel, writable), true, `Expected ${rel} allowed on writable contract`);
    assert.equal(isAllowedAgentStateWriteRel(rel, readOnly), false, `Expected ${rel} denied on read-only contract`);
    assert.equal(isAllowedAgentStateWriteRel(rel, null), false, `Expected ${rel} denied without contract`);
  }

  for (const blocked of [
    '.stackpowers',
    '.stackpowers/contract.json',
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/task-graph.json',
    '.stackpowers/feature-map.json',
    '.stackpowers/invariants.json',
    '.stackpowers/runs/r1/receipt.json',
    '.stackpowers/runs/r1/trace.jsonl',
    'src/app.mjs',
  ]) {
    assert.equal(isAllowedAgentStateWriteRel(blocked, writable), false, `Expected ${blocked} not agent-writable`);
  }
});

test('State-Plane Fence: checkE33StateTamper enforces CONTRACT_TAMPER vs STATE_TAMPER and preserves authorized SP CLI/MCP writes', (t) => {
  const repo = initGitRepo(t, 'sp-v113-state-fence-');
  const writable = makeContract();
  const readOnly = makeContract({
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });

  // Backwards-compatible exports still work
  assert.equal(isActiveContractFileRel('.stackpowers/contract.json'), true);
  assert.equal(isActiveContractFileRel('.stackpowers'), true);
  assert.ok(
    isBlockedVerdict(
      checkE33ContractTamper({
        writeTargets: [path.join(repo, '.stackpowers', 'contract.json')],
        fileRefs: [],
        repoRoot: repo,
        contract: writable,
        host: 'claude',
        eventName: 'PreToolUse',
        mode: 'block',
        insideRoot,
        canonicalizePath,
        resolveTargetWorktreeRoot,
      }),
      /E33 \(CONTRACT_TAMPER\)/,
    ),
  );

  // 1. Contract & .stackpowers root ALWAYS trigger E33 (CONTRACT_TAMPER), even with isAuthorizedSpMcpWrite or spAuthorized
  for (const target of [path.join(repo, '.stackpowers', 'contract.json'), path.join(repo, '.stackpowers')]) {
    const rawBlock = runStateTamperCheck({ repoRoot: repo, contract: writable, writeTargets: [target] });
    assert.ok(isBlockedVerdict(rawBlock, /E33 \(CONTRACT_TAMPER\)/), `Expected CONTRACT_TAMPER for ${target}`);

    const mcpBlock = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      writeTargets: [target],
      isAuthorizedSpMcpWrite: true,
    });
    assert.ok(isBlockedVerdict(mcpBlock, /E33 \(CONTRACT_TAMPER\)/), `MCP must still get CONTRACT_TAMPER for ${target}`);

    const cliBlock = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: target, write: true, spAuthorized: true }],
    });
    assert.ok(isBlockedVerdict(cliBlock, /E33 \(CONTRACT_TAMPER\)/), `SP CLI must still get CONTRACT_TAMPER for ${target}`);
  }

  // 2. Allowed agent state files pass on writable contract, blocked on read-only
  for (const rel of ['deferred-work.md', 'design.md', 'plan.json']) {
    const abs = path.join(repo, '.stackpowers', rel);
    assert.equal(runStateTamperCheck({ repoRoot: repo, contract: writable, writeTargets: [abs] }), null);
    const roVerdict = runStateTamperCheck({ repoRoot: repo, contract: readOnly, writeTargets: [abs] });
    assert.ok(isBlockedVerdict(roVerdict, /E33 \(STATE_TAMPER\)/), `Read-only contract must block ${rel}`);
  }

  // 3. Control-plane files blocked on raw write tools, shell redirects, inline scripts, and spBlockedKind
  const protectedStateFiles = [
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/task-graph.json',
    '.stackpowers/feature-map.json',
    '.stackpowers/invariants.json',
    '.stackpowers/runs/attempt-1/receipt.json',
  ];
  for (const rel of protectedStateFiles) {
    const abs = path.join(repo, rel);
    const toolBlock = runStateTamperCheck({ repoRoot: repo, contract: writable, writeTargets: [abs] });
    assert.ok(isBlockedVerdict(toolBlock, /E33 \(STATE_TAMPER\)/), `Write tool must get STATE_TAMPER for ${rel}`);

    const shellBlock = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: abs, write: true, destructive: false }],
    });
    assert.ok(isBlockedVerdict(shellBlock, /E33 \(STATE_TAMPER\)/), `Raw shell write must get STATE_TAMPER for ${rel}`);

    // Read-only fileRef is allowed
    const shellRead = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: abs, write: false, destructive: false }],
    });
    assert.equal(shellRead, null, `Read ref to ${rel} must be allowed`);
  }

  // spBlockedKind (e.g. sp evidence create) is NEVER authorized even if spAuthorized is set
  const blockedSpKind = runStateTamperCheck({
    repoRoot: repo,
    contract: writable,
    fileRefs: [{ path: path.join(repo, '.stackpowers', 'receipt.json'), write: true, spAuthorized: true, spBlockedKind: 'evidence-create' }],
  });
  assert.ok(isBlockedVerdict(blockedSpKind, /E33 \(STATE_TAMPER\)/));

  // 4. Authorized SP MCP writes allow receipt.json, checkpoint.json, checkpoint.md, runs/**, but still block task-graph/invariants
  for (const rel of [
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/checkpoint.md',
    '.stackpowers/runs/attempt-1/receipt.json',
  ]) {
    const res = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      writeTargets: [path.join(repo, rel)],
      isAuthorizedSpMcpWrite: true,
    });
    assert.equal(res, null, `Authorized SP MCP write must allow ${rel}`);
  }
  const mcpBadState = runStateTamperCheck({
    repoRoot: repo,
    contract: writable,
    writeTargets: [path.join(repo, '.stackpowers', 'invariants.json')],
    isAuthorizedSpMcpWrite: true,
  });
  assert.ok(isBlockedVerdict(mcpBadState, /E33 \(STATE_TAMPER\)/));

  // 5. Authorized SP CLI fileRefs allow legitimate state writes (without spBlockedKind)
  for (const rel of ['.stackpowers/receipt.json', '.stackpowers/checkpoint.json', '.stackpowers/task-graph.json', '.stackpowers/runs/r1/receipt.json']) {
    const res = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: path.join(repo, rel), write: true, spAuthorized: true }],
    });
    assert.equal(res, null, `Authorized SP CLI write must allow ${rel}`);
  }
});

// ============================================================================
// 3. Execution Witness (tools/lib/witness.mjs & tools/lib/verifier/finalize.mjs)
// ============================================================================

test('Witness: computeExecutionWitness and verifyExecutionWitness match canonical SHA-256 formula and detect tampering', () => {
  const sample = {
    contract_id: 'c-113',
    contract_revision: 2,
    artifact: { kind: 'git-commit', identity: 'abc123def456' },
    command: 'node verify/ok.mjs',
    exit_status: 0,
    blob_sha256: 'a'.repeat(64),
  };
  const expectedPayload = ['c-113', '2', 'abc123def456', 'node verify/ok.mjs', '0', 'a'.repeat(64)].join('|');
  const expectedHash = `sha256:${crypto.createHash('sha256').update(expectedPayload, 'utf8').digest('hex')}`;

  assert.equal(computeExecutionWitness(sample), expectedHash);

  const missing = verifyExecutionWitness(sample);
  assert.deepEqual(missing, { present: false, valid: false, expected: expectedHash, actual: null });

  const valid = verifyExecutionWitness({ ...sample, execution_witness: expectedHash });
  assert.deepEqual(valid, { present: true, valid: true, expected: expectedHash, actual: expectedHash });

  const tampered = verifyExecutionWitness({ ...sample, exit_status: 1, execution_witness: expectedHash });
  assert.equal(tampered.present, true);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.actual, expectedHash);
  assert.notEqual(tampered.expected, expectedHash);
});

test('Witness: runVerifier and persistBlockedReceipt both attach valid execution_witness', (t) => {
  const repo = initGitRepo(t, 'sp-v113-witness-run-', {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  const contract = makeContract({ verification: { strategy: 'driver', driver: 'verify/ok.mjs' } });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  // 1. Positive PASS run via runVerifier
  const outPass = path.join(repo, '.stackpowers', 'receipt.json');
  const passRes = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/ok.mjs',
    outPath: outPass,
  });
  assert.equal(passRes.verdict, 'PASS', JSON.stringify(passRes));
  assert.match(passRes.receipt.execution_witness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness(passRes.receipt).valid, true);
  const diskPass = JSON.parse(fs.readFileSync(outPass, 'utf8'));
  assert.equal(diskPass.execution_witness, passRes.receipt.execution_witness);
  assert.equal(verifyExecutionWitness(diskPass).valid, true);

  // 2. PASS -> FAIL receipt validation fallback recomputes witness after exit_status changes 0 -> 1
  const outBadArtifact = path.join(repo, '.stackpowers', 'runs', 'bad-art', 'receipt.json');
  fs.writeFileSync(
    path.join(repo, 'verify', 'missing-art.mjs'),
    'console.log(JSON.stringify({ verdict: "PASS", artifacts: ["does-not-exist.log"] }));\n',
    'utf8',
  );
  const fallbackRes = runVerifier({
    repoDir: repo,
    contract: makeContract({ verification: { strategy: 'driver', driver: 'verify/missing-art.mjs' } }),
    contractPath,
    driverPath: 'verify/missing-art.mjs',
    outPath: outBadArtifact,
  });
  assert.equal(fallbackRes.verdict, 'FAIL');
  assert.equal(fallbackRes.receipt.exit_status, 1);
  assert.equal(verifyExecutionWitness(fallbackRes.receipt).valid, true);

  // 3. persistBlockedReceipt attaches valid execution_witness
  const outBlocked = path.join(repo, '.stackpowers', 'runs', 'blocked', 'receipt.json');
  const persisted = persistBlockedReceipt({
    outPath: outBlocked,
    resolvedRepo: repo,
    contract,
    contractPath,
    absDriver: path.join(repo, 'verify', 'ok.mjs'),
    effectiveDriverArg: 'verify/ok.mjs',
    runtime: 'node',
    code: 'E10_RUNTIME_UNAVAILABLE',
    error: 'simulated block',
  });
  assert.ok(persisted?.receipt);
  assert.match(persisted.receipt.execution_witness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness(persisted.receipt).valid, true);
  const diskBlocked = JSON.parse(fs.readFileSync(outBlocked, 'utf8'));
  assert.equal(verifyExecutionWitness(diskBlocked).valid, true);
});

test('Witness: matchesDeclaredBlockedDriver handles python/python3/py, go run/go, deno bare polyglot, single-file, and surfaces[]', (t) => {
  const repo = initGitRepo(t, 'sp-v113-matcher-');

  // python / python3 / py equivalence
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python verify/check.py', verifier: { path: 'verify/check.py' } },
      makeContract({ verification: { strategy: 'driver', driver: 'python3 verify/check.py' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python verify/check.py', verifier: { path: 'verify/check.py' } },
      makeContract({ verification: { strategy: 'driver', driver: 'py verify/check.py' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python3 -m pytest -q' },
      makeContract({ verification: { strategy: 'driver', driver: 'python -m pytest -q' } }),
      repo,
    ),
    true,
  );

  // go run / go equivalence
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'go verify/check.go', verifier: { path: 'verify/check.go' } },
      makeContract({ verification: { strategy: 'driver', driver: 'go run verify/check.go' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'go run verify/check.go', verifier: { path: 'verify/check.go' } },
      makeContract({ verification: { strategy: 'driver', driver: 'go run verify/check.go' } }),
      repo,
    ),
    true,
  );
  // go test must NOT match go run
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'go test ./...' },
      makeContract({ verification: { strategy: 'driver', driver: 'go run verify/check.go' } }),
      repo,
    ),
    false,
  );

  // deno bare polyglot
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'deno' },
      makeContract({ verification: { strategy: 'driver', driver: 'deno' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'node verify/evil.mjs' },
      makeContract({ verification: { strategy: 'driver', driver: 'deno' } }),
      repo,
    ),
    false,
  );

  // single-file driver
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'node verify/ok.mjs', verifier: { path: 'verify/ok.mjs' } },
      makeContract({ verification: { strategy: 'driver', driver: 'verify/ok.mjs' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'node verify/other.mjs', verifier: { path: 'verify/other.mjs' } },
      makeContract({ verification: { strategy: 'driver', driver: 'verify/ok.mjs' } }),
      repo,
    ),
    false,
  );

  // contract.verification.surfaces[]
  const surfaceContractObj = makeContract({
    verification: {
      strategy: 'surfaces',
      surfaces: [
        { id: 'unit', driver: 'node --test tests/unit.test.mjs', properties: ['p-unit'] },
        { id: 'py-check', driver: 'python3 verify/check.py', properties: ['p-py'] },
      ],
    },
  });
  assert.equal(
    matchesDeclaredBlockedDriver(
      { surface_id: 'py-check', command: 'python verify/check.py', verifier: { path: 'verify/check.py' } },
      surfaceContractObj,
      repo,
    ),
    true,
  );
  // Undeclared or missing surface_id must be rejected when surfaces[] is declared
  assert.equal(
    matchesDeclaredBlockedDriver(
      { surface_id: 'bogus-surface', command: 'python verify/check.py' },
      surfaceContractObj,
      repo,
    ),
    false,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python verify/check.py' },
      surfaceContractObj,
      repo,
    ),
    false,
  );
});

// ============================================================================
// 4. Anti-Fake-BLOCKED Guard (VDX4-FORGERY-1)
// ============================================================================

test('VDX4-FORGERY-1: undeclared --doctor (missing or failing) refuses to persist BLOCKED receipt in sync & async runners', async (t) => {
  const repo = initGitRepo(t, 'sp-v113-doctor-guard-', {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
    'verify/fake-doctor.mjs': 'console.error("fake outage"); process.exit(1);\n',
    'verify/declared-doctor.mjs': 'console.error("real outage"); process.exit(1);\n',
  });
  const contractNoDoctor = makeContract({
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contractNoDoctor);

  // 1. Missing undeclared --doctor (prepare.mjs) -> E33_UNDECLARED_DOCTOR, no receipt written
  const outMissing = path.join(repo, '.stackpowers', 'runs', 'doc-missing', 'receipt.json');
  const resMissing = runVerifier({
    repoDir: repo,
    contract: contractNoDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/does-not-exist.mjs',
    outPath: outMissing,
  });
  assert.equal(resMissing.verdict, 'BLOCKED');
  assert.equal(resMissing.exitCode, 2);
  assert.equal(resMissing.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(resMissing.receipt_path, null);
  assert.equal(fs.existsSync(outMissing), false);

  // 2. Failing undeclared --doctor (execution.mjs sync) -> E33_UNDECLARED_DOCTOR, no receipt written
  const outFailSync = path.join(repo, '.stackpowers', 'runs', 'doc-fail-sync', 'receipt.json');
  const resFailSync = runVerifier({
    repoDir: repo,
    contract: contractNoDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/fake-doctor.mjs',
    outPath: outFailSync,
  });
  assert.equal(resFailSync.verdict, 'BLOCKED');
  assert.equal(resFailSync.exitCode, 2);
  assert.equal(resFailSync.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(resFailSync.receipt_path, null);
  assert.equal(fs.existsSync(outFailSync), false);

  // 3. Failing undeclared --doctor (execution.mjs async) -> E33_UNDECLARED_DOCTOR, no receipt written
  const outFailAsync = path.join(repo, '.stackpowers', 'runs', 'doc-fail-async', 'receipt.json');
  const resFailAsync = await runVerifierAsync({
    repoDir: repo,
    contract: contractNoDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/fake-doctor.mjs',
    outPath: outFailAsync,
  });
  assert.equal(resFailAsync.verdict, 'BLOCKED');
  assert.equal(resFailAsync.exitCode, 2);
  assert.equal(resFailAsync.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(resFailAsync.receipt_path, null);
  assert.equal(fs.existsSync(outFailAsync), false);

  // 4. Positive control: declared contract.verification.doctor DOES persist E10_DOCTOR_BLOCKED receipt
  const contractWithDoctor = makeContract({
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', doctor: 'verify/declared-doctor.mjs' },
  });
  writeJson(contractPath, contractWithDoctor);
  const outDeclared = path.join(repo, '.stackpowers', 'runs', 'doc-declared', 'receipt.json');
  const resDeclared = runVerifier({
    repoDir: repo,
    contract: contractWithDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/declared-doctor.mjs',
    outPath: outDeclared,
  });
  assert.equal(resDeclared.verdict, 'BLOCKED');
  assert.equal(resDeclared.exitCode, 2);
  assert.equal(resDeclared.code, 'E10_DOCTOR_BLOCKED');
  assert.equal(fs.existsSync(outDeclared), true);
  assert.equal(verifyExecutionWitness(resDeclared.receipt).valid, true);
});

test('VDX4-FORGERY-1: conflicting explicit --runtime refuses to persist BLOCKED receipt with E33_RUNTIME_OVERRIDE_FORBIDDEN', (t) => {
  const repo = initGitRepo(t, 'sp-v113-runtime-guard-', {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  const contract = makeContract({
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  // Conflicting --runtime go on a .mjs (node) driver
  const outConflict = path.join(repo, '.stackpowers', 'runs', 'rt-conflict', 'receipt.json');
  const resConflict = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/ok.mjs',
    runtime: 'go',
    outPath: outConflict,
  });
  assert.equal(resConflict.verdict, 'BLOCKED');
  assert.equal(resConflict.exitCode, 2);
  assert.equal(resConflict.code, 'E33_RUNTIME_OVERRIDE_FORBIDDEN');
  assert.equal(resConflict.receipt_path, null);
  assert.equal(fs.existsSync(outConflict), false);

  // Conflicting --runtime cargo on polyglot driver (pytest)
  const polyContract = makeContract({
    verification: { strategy: 'driver', driver: 'pytest -q' },
  });
  writeJson(contractPath, polyContract);
  const outPoly = path.join(repo, '.stackpowers', 'runs', 'rt-poly', 'receipt.json');
  const resPoly = runVerifier({
    repoDir: repo,
    contract: polyContract,
    contractPath,
    runtime: 'cargo',
    outPath: outPoly,
  });
  assert.equal(resPoly.verdict, 'BLOCKED');
  assert.equal(resPoly.exitCode, 2);
  assert.equal(resPoly.code, 'E33_RUNTIME_OVERRIDE_FORBIDDEN');
  assert.equal(resPoly.receipt_path, null);
  assert.equal(fs.existsSync(outPoly), false);

  // Matching --runtime node on .mjs driver is allowed and passes
  writeJson(contractPath, contract);
  const outOk = path.join(repo, '.stackpowers', 'runs', 'rt-ok', 'receipt.json');
  const resOk = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/ok.mjs',
    runtime: 'node',
    outPath: outOk,
  });
  assert.equal(resOk.verdict, 'PASS', JSON.stringify(resOk));
  assert.equal(fs.existsSync(outOk), true);
});

test('VDX4-FORGERY-1: closeContract rejects BLOCKED receipt whose driver does not match declared verification.driver', (t) => {
  const repo = initGitRepo(t, 'sp-v113-close-blocked-', {
    'verify/real.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
    'verify/fake.mjs': 'process.exit(2);\n',
  });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const contract = makeContract({
    verification: { strategy: 'driver', driver: 'verify/real.mjs' },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  const logPath = path.join(repo, '.stackpowers', 'verify.log');
  fs.writeFileSync(logPath, 'blocked\n', 'utf8');

  // Forged BLOCKED receipt for a different driver (verify/fake.mjs)
  const fakeReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'fake.mjs',
    verifierPath: path.join(repo, 'verify', 'fake.mjs'),
    scenario: 'driver-verification',
    properties: ['runtime-availability'],
    command: 'node verify/fake.mjs',
    exitStatus: 2,
    expected: 'driver passes',
    observed: 'E10_RUNTIME_UNAVAILABLE: forged',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
  writeJson(receiptPath, fakeReceipt);
  assert.equal(validateReceipt(fakeReceipt, { baseDir: repo }).valid, true);

  const deniedClose = closeContract({ repoDir: repo, contractPath, receiptPath });
  assert.equal(deniedClose.ok, false, 'closeContract must reject mismatched BLOCKED receipt');
  assert.equal(deniedClose.exitCode, 2);

  // Legitimate BLOCKED receipt matching declared driver succeeds
  const realReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'real.mjs',
    verifierPath: path.join(repo, 'verify', 'real.mjs'),
    scenario: 'driver-verification',
    properties: ['runtime-availability'],
    command: 'node verify/real.mjs',
    exitStatus: 2,
    expected: 'driver passes',
    observed: 'E10_RUNTIME_UNAVAILABLE: real block',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  writeJson(receiptPath, realReceipt);
  const okClose = closeContract({ repoDir: repo, contractPath, receiptPath });
  assert.equal(okClose.ok, true, `closeContract must accept matching BLOCKED receipt: ${JSON.stringify(okClose)}`);
  assert.equal(okClose.exitCode, 0);
});

test('VDX4-FORGERY-1: surface.doctor matching, command-form runtime equivalence, and surfaces[] closeContract checks', (t) => {
  const repo = initGitRepo(t, 'sp-v113-surface-guard-', {
    'verify/unit.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
    'verify/surf-doc.mjs': 'console.error("surface db down"); process.exit(1);\n',
    'verify/other-doc.mjs': 'console.error("rogue doctor"); process.exit(1);\n',
  });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const surf = {
    id: 'unit',
    driver: 'verify/unit.mjs',
    doctor: 'verify/surf-doc.mjs',
    properties: ['p-unit'],
  };
  const contract = makeContract({
    verification: { strategy: 'surfaces', surfaces: [surf] },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  // Surface with undeclared doctor -> E33_UNDECLARED_DOCTOR, no receipt
  const outBad = path.join(repo, '.stackpowers', 'runs', 's-bad', 'receipt.json');
  const badRes = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    surface: surf,
    driverPath: 'verify/unit.mjs',
    doctorPath: 'verify/other-doc.mjs',
    outPath: outBad,
  });
  assert.equal(badRes.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(badRes.receipt_path, null);
  assert.equal(fs.existsSync(outBad), false);

  // Surface with declared surface.doctor -> persists E10_DOCTOR_BLOCKED + valid execution_witness
  const outGood = path.join(repo, '.stackpowers', 'runs', 's-good', 'receipt.json');
  const goodRes = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    surface: surf,
    driverPath: 'verify/unit.mjs',
    doctorPath: 'verify/surf-doc.mjs',
    outPath: outGood,
  });
  assert.equal(goodRes.code, 'E10_DOCTOR_BLOCKED');
  assert.equal(fs.existsSync(outGood), true);
  assert.equal(verifyExecutionWitness(goodRes.receipt).valid, true);

  // Command-form runtime conflict: node verify/unit.mjs with --runtime python -> forbidden
  const cmdContract = makeContract({
    verification: { strategy: 'driver', driver: 'node verify/unit.mjs' },
  });
  const cmdConflict = runVerifier({
    repoDir: repo,
    contract: cmdContract,
    contractPath,
    driverPath: 'verify/unit.mjs',
    runtime: 'python',
    outPath: path.join(repo, '.stackpowers', 'runs', 'cmd-rt', 'receipt.json'),
  });
  assert.equal(cmdConflict.code, 'E33_RUNTIME_OVERRIDE_FORBIDDEN');
  assert.equal(cmdConflict.receipt_path, null);

  // closeContract with surfaces[]: rejects BLOCKED receipt lacking matching surface_id, accepts declared surface receipt
  const logPath = path.join(repo, '.stackpowers', 'verify.log');
  fs.writeFileSync(logPath, 'blocked\n', 'utf8');
  const noSurfaceReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'unit.mjs',
    verifierPath: path.join(repo, 'verify', 'unit.mjs'),
    scenario: 'driver-verification',
    properties: ['p-unit'],
    command: 'node verify/unit.mjs',
    exitStatus: 2,
    expected: 'pass',
    observed: 'blocked',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
  writeJson(receiptPath, noSurfaceReceipt);
  assert.equal(closeContract({ repoDir: repo, contractPath, receiptPath }).ok, false);

  writeJson(receiptPath, { ...noSurfaceReceipt, surface_id: 'unit' });
  assert.equal(closeContract({ repoDir: repo, contractPath, receiptPath }).ok, true);
});
}

// ============================================================================
// Section: m-v200-witness-and-learn-gate.test.mjs
// ============================================================================
{
function git(cwd, args) {
  const res = runCmd('git', args, { cwd });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  return (res.stdout || '').trim();
}

function seedSimpleRepo(dir) {
  fs.mkdirSync(path.join(dir, 'src', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'db'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const calc = () => 4;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'ui', 'panel.mjs'), 'export const render = () => "ok";\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'db', 'client.mjs'), 'export const query = () => [];\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { calc } from './src/app.mjs';",
      "import { render } from './src/ui/panel.mjs';",
      'assert.equal(calc(), 4);',
      'assert.equal(render(), "ok");',
      'console.log(JSON.stringify({ verdict: "PASS" }));',
    ].join('\n') + '\n',
    'utf8',
  );
}

test('mandatory execution_witness: createReceipt emits valid witness; missing/empty fails validateReceipt, CLI & evaluateGate with E31_MISSING_EXECUTION_WITNESS', (t) => {
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-witness-req',
    base_sha: head,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const logRel = '.stackpowers/runs/manual.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');

  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'verify.mjs',
    verifierPath: 'verify.mjs',
    scenario: 'smoke',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });

  assert.match(receipt.execution_witness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(validateReceipt(receipt, { baseDir: repo }).valid, true);
  assert.equal(evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // Missing, null, and whitespace-only execution_witness all fail with E31_MISSING_EXECUTION_WITNESS
  const { execution_witness: _stripped, ...withoutWitness } = receipt;
  for (const variant of [withoutWitness, { ...withoutWitness, execution_witness: null }, { ...withoutWitness, execution_witness: '   ' }]) {
    const val = validateReceipt(variant, { baseDir: repo });
    assert.equal(val.valid, false);
    assert.equal(val.pass_eligible, false);
    assert.ok(
      val.errors.some((e) => e.code === 'E31_MISSING_EXECUTION_WITNESS' && e.field === 'execution_witness'),
      `Expected E31_MISSING_EXECUTION_WITNESS, got ${JSON.stringify(val.errors)}`,
    );

    const gate = evaluateGate({ contract, receipt: variant, repoDir: repo, baseDir: repo });
    assert.equal(gate.verdict, 'FAIL');
    assert.equal(gate.exitCode, 1);
    assert.ok(
      gate.violations.some((v) => v.code === 'E31_MISSING_EXECUTION_WITNESS'),
      `Expected E31_MISSING_EXECUTION_WITNESS from evaluateGate, got ${JSON.stringify(gate.violations)}`,
    );
  }

  // CLI sp evidence validate also rejects missing execution_witness
  const missingReceiptPath = path.join(repo, '.stackpowers', 'runs', 'missing-witness.json');
  writeJson(missingReceiptPath, withoutWitness);
  const cliVal = runSp(['evidence', 'validate', '--receipt', missingReceiptPath, '--base-dir', repo, '--json']);
  assert.equal(cliVal.status, 1, cliVal.stdout || cliVal.stderr);
  assert.equal(cliVal.json?.valid, false);
  assert.ok(cliVal.json?.errors?.some((e) => e.code === 'E31_MISSING_EXECUTION_WITNESS'));

  // Tampered canonical field fails with E31_EXECUTION_WITNESS_MISMATCH
  const tampered = { ...receipt, command: 'node other.mjs' };
  const tamperedVal = validateReceipt(tampered, { baseDir: repo });
  assert.equal(tamperedVal.valid, false);
  assert.ok(tamperedVal.errors.some((e) => e.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
  const tamperedGate = evaluateGate({ contract, receipt: tampered, repoDir: repo, baseDir: repo });
  assert.equal(tamperedGate.verdict, 'FAIL');
  assert.ok(tamperedGate.violations.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
});

test('HMAC execution witness: env key, out-of-repo key file, default home key file, downgrade/wrong-key/tamper rejection & CLI E2E', (t) => {
  const sample = {
    contract_id: 'c-hmac',
    contract_revision: 2,
    artifact: { kind: 'git-commit', identity: 'a'.repeat(40) },
    command: 'node verify.mjs',
    exit_status: 0,
    blob_sha256: 'b'.repeat(64),
  };

  // 1. Portable sha256 mode when no HMAC key is configured
  const noKeyEnv = { SP_WITNESS_HOME: makeTempDir('sp-empty-home-', { t }) };
  const shaWitness = computeExecutionWitness(sample, { env: noKeyEnv });
  assert.match(shaWitness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: noKeyEnv }).valid, true);

  // 2. SP_WITNESS_KEY env mode
  const keyAEnv = { SP_WITNESS_KEY: 'session-secret-alpha', SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  const keyBEnv = { SP_WITNESS_KEY: 'session-secret-beta', SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  const hmacA = computeExecutionWitness(sample, { env: keyAEnv });
  assert.match(hmacA, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacA }, { env: keyAEnv }).valid, true);

  // Wrong key rejected
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacA }, { env: keyBEnv }).valid, false);
  // Missing key cannot verify an HMAC witness
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacA }, { env: noKeyEnv }).valid, false);
  // Downgrade attack: valid unkeyed sha256 witness MUST be rejected under active HMAC mode
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: keyAEnv }).valid, false);
  // Tampered field rejected under HMAC mode
  assert.equal(
    verifyExecutionWitness({ ...sample, exit_status: 1, execution_witness: hmacA }, { env: keyAEnv }).valid,
    false,
  );
  assert.equal(
    verifyExecutionWitness({ ...sample, blob_sha256: 'c'.repeat(64), execution_witness: hmacA }, { env: keyAEnv }).valid,
    false,
  );

  // 3. Out-of-repo key file via SP_WITNESS_KEY_FILE
  const keyDir = makeTempDir('sp-keyfile-', { t });
  const keyFile = path.join(keyDir, 'witness.key');
  fs.writeFileSync(keyFile, 'out-of-repo-secret-123\n', 'utf8');
  const fileEnv = { SP_WITNESS_KEY_FILE: keyFile, SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  const resolvedFile = resolveWitnessKey({ env: fileEnv });
  assert.equal(resolvedFile.source, 'key-file');
  assert.equal(resolvedFile.key, 'out-of-repo-secret-123');
  const hmacFile = computeExecutionWitness(sample, { env: fileEnv });
  assert.match(hmacFile, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacFile }, { env: fileEnv }).valid, true);

  // Explicit SP_WITNESS_KEY_FILE pointing to missing file fails closed
  const missingFileEnv = { SP_WITNESS_KEY_FILE: path.join(keyDir, 'missing.key'), SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME };
  assert.throws(() => computeExecutionWitness(sample, { env: missingFileEnv }), /does not exist/);
  const missingVerify = verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: missingFileEnv });
  assert.equal(missingVerify.valid, false);
  assert.match(missingVerify.error || '', /does not exist/);

  // 4. Default out-of-repo user key file (<home>/.stackpowers/witness.key)
  const fakeHome = makeTempDir('sp-home-key-', { t });
  fs.mkdirSync(path.join(fakeHome, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.stackpowers', 'witness.key'), 'home-dir-secret-xyz\n', 'utf8');
  const homeEnv = { SP_WITNESS_HOME: fakeHome };
  const hmacHome = computeExecutionWitness(sample, { env: homeEnv });
  assert.match(hmacHome, /^hmac-sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: hmacHome }, { env: homeEnv }).valid, true);
  assert.equal(verifyExecutionWitness({ ...sample, execution_witness: shaWitness }, { env: homeEnv }).valid, false);

  // 5. Real CLI E2E with SP_WITNESS_KEY: sp verify run -> sp gate evaluate PASS with matching key, FAIL with wrong/no key
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-hmac-cli',
    base_sha: head,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'hmac-receipt.json');
  writeJson(contractPath, contract);

  const verifyRun = runSp(
    ['verify', 'run', '--repo', repo, '--contract', contractPath, '--driver', 'verify.mjs', '--out', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: 'cli-hmac-secret-01' } },
  );
  assert.equal(verifyRun.status, 0, verifyRun.stderr || verifyRun.stdout);
  const persisted = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.match(persisted.execution_witness, /^hmac-sha256:[a-f0-9]{64}$/);

  const gatePass = runSp(
    ['gate', 'evaluate', '--repo', repo, '--contract', contractPath, '--receipt', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: 'cli-hmac-secret-01' } },
  );
  assert.equal(gatePass.status, 0, gatePass.stderr || gatePass.stdout);
  assert.equal(gatePass.json?.verdict, 'PASS');

  const gateWrongKey = runSp(
    ['gate', 'evaluate', '--repo', repo, '--contract', contractPath, '--receipt', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: 'wrong-hmac-secret-99' } },
  );
  assert.equal(gateWrongKey.status, 1, gateWrongKey.stdout || gateWrongKey.stderr);
  assert.equal(gateWrongKey.json?.verdict, 'FAIL');
  assert.ok(gateWrongKey.json?.violations?.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));

  const gateNoKey = runSp(
    ['gate', 'evaluate', '--repo', repo, '--contract', contractPath, '--receipt', receiptPath, '--json'],
    { env: { SP_WITNESS_KEY: '', SP_WITNESS_KEY_FILE: '', SP_WITNESS_HOME: noKeyEnv.SP_WITNESS_HOME } },
  );
  assert.equal(gateNoKey.status, 1, gateNoKey.stdout || gateNoKey.stderr);
  assert.equal(gateNoKey.json?.verdict, 'FAIL');
  assert.ok(gateNoKey.json?.violations?.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
});

test('E2E learned-invariant gate loop: sp learn add -> commit violating code -> sp verify run -> sp gate evaluate FAIL (E32_LEARNED_INVARIANT_VIOLATION + trace) -> fix -> re-verify -> PASS', (t) => {
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-learn-gate-e2e',
    base_sha: baseSha,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'receipt.json');
  writeJson(contractPath, contract);

  // 1. Add learned invariants via `sp learn add`
  const addPattern = runSp([
    'learn', 'add',
    '--repo', repo,
    '--kind', 'forbidden-pattern',
    '--id', 'no-eval',
    '--glob', 'src/**/*.mjs',
    '--pattern', '\\beval\\s*\\(',
    '--message', 'Forbid eval() in application source',
    '--positive-sample', 'const x = eval("2+2");',
    '--negative-sample', 'const x = evaluate("2+2");',
    '--json',
  ]);
  assert.equal(addPattern.status, 0, addPattern.stderr || addPattern.stdout);
  assert.equal(addPattern.json?.ok, true);

  const addLayer = runSp([
    'learn', 'add',
    '--repo', repo,
    '--kind', 'layer-boundary',
    '--id', 'ui-no-db',
    '--from-glob', 'src/ui/**',
    '--forbid-import', '../db/',
    '--message', 'UI layer must not import db directly',
    '--json',
  ]);
  assert.equal(addLayer.status, 0, addLayer.stderr || addLayer.stdout);
  assert.equal(addLayer.json?.ok, true);

  // 2. Commit code that passes verify.mjs yet violates both learned invariants
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const calc = () => eval("2+2");\n', 'utf8');
  fs.writeFileSync(
    path.join(repo, 'src', 'ui', 'panel.mjs'),
    "import { query } from '../db/client.mjs';\nexport const render = () => (query() ? 'ok' : 'no');\n",
    'utf8',
  );
  git(repo, ['add', 'src/app.mjs', 'src/ui/panel.mjs']);
  git(repo, ['commit', '-m', 'feat: introduce violating code']);

  // 3. Run sp verify run -> produces fresh attested PASS receipt
  const verifyBad = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', contractPath,
    '--driver', 'verify.mjs',
    '--out', receiptPath,
    '--json',
  ]);
  assert.equal(verifyBad.status, 0, verifyBad.stderr || verifyBad.stdout);
  assert.equal(verifyBad.json?.verdict, 'PASS');

  // 4. sp gate evaluate MUST FAIL with E32_LEARNED_INVARIANT_VIOLATION + trace event
  const gateFail = runSp([
    'gate', 'evaluate',
    '--repo', repo,
    '--contract', contractPath,
    '--receipt', receiptPath,
    '--json',
  ]);
  assert.equal(gateFail.status, 1, gateFail.stdout || gateFail.stderr);
  assert.equal(gateFail.json?.verdict, 'FAIL');
  assert.equal(gateFail.json?.action_required, 'fix-learned-invariant-violations');
  assert.ok(
    gateFail.json?.violations?.some((v) => v.code === 'E32_LEARNED_INVARIANT_VIOLATION' && v.id === 'no-eval'),
    `Expected no-eval E32 violation: ${JSON.stringify(gateFail.json)}`,
  );
  assert.ok(
    gateFail.json?.violations?.some((v) => v.code === 'E32_LEARNED_INVARIANT_VIOLATION' && v.id === 'ui-no-db'),
    `Expected ui-no-db E32 violation: ${JSON.stringify(gateFail.json)}`,
  );

  const traces = readTraceEvents(repo);
  assert.ok(
    traces.some((e) => e.event_type === 'gate_evaluate' && e.decision === 'deny' && e.reason_code === 'E32_LEARNED_INVARIANT_VIOLATION'),
    `Expected E32_LEARNED_INVARIANT_VIOLATION trace event, got ${JSON.stringify(traces)}`,
  );

  // 5. Fix both violations, commit, re-verify, and confirm sp gate evaluate PASSES
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const calc = () => 2 + 2;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'src', 'ui', 'panel.mjs'), 'export const render = () => "ok";\n', 'utf8');
  git(repo, ['add', 'src/app.mjs', 'src/ui/panel.mjs']);
  git(repo, ['commit', '-m', 'fix: remove eval and ui->db import']);

  const verifyFixed = runSp([
    'verify', 'run',
    '--repo', repo,
    '--contract', contractPath,
    '--driver', 'verify.mjs',
    '--out', receiptPath,
    '--json',
  ]);
  assert.equal(verifyFixed.status, 0, verifyFixed.stderr || verifyFixed.stdout);
  assert.equal(verifyFixed.json?.verdict, 'PASS');

  const gatePass = runSp([
    'gate', 'evaluate',
    '--repo', repo,
    '--contract', contractPath,
    '--receipt', receiptPath,
    '--json',
  ]);
  assert.equal(gatePass.status, 0, gatePass.stderr || gatePass.stdout);
  assert.equal(gatePass.json?.verdict, 'PASS');
  assert.deepEqual(gatePass.json?.violations, []);
});

test('malformed .stackpowers/invariants.json fails evaluateGate closed with E32_LEARNED_INVARIANT_VIOLATION', (t) => {
  const repo = makeTempGitRepo(seedSimpleRepo, { t });
  const head = git(repo, ['rev-parse', 'HEAD']);
  const contract = buildContractFixture({
    id: 'v200-bad-invariants-json',
    base_sha: head,
    verification: { strategy: 'driver', driver: 'verify.mjs' },
    scope: { allowed_paths: ['src/**'], forbidden_writes: false },
  });
  const logRel = '.stackpowers/runs/ok.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'verify.mjs',
    verifierPath: 'verify.mjs',
    scenario: 'smoke',
    properties: ['ok'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'PASS',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });

  // Absent invariants.json -> PASS
  assert.equal(evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo }).verdict, 'PASS');

  // Corrupted invariants.json -> FAIL closed with E32_LEARNED_INVARIANT_VIOLATION
  fs.writeFileSync(path.join(repo, '.stackpowers', 'invariants.json'), '{not-valid-json', 'utf8');
  const badGate = evaluateGate({ contract, receipt, repoDir: repo, baseDir: repo });
  assert.equal(badGate.verdict, 'FAIL');
  assert.equal(badGate.exitCode, 1);
  assert.ok(
    badGate.violations.some((v) => v.code === 'E32_LEARNED_INVARIANT_VIOLATION' && v.rule_code === 'INVARIANT_INVALID_CONFIG'),
    JSON.stringify(badGate.violations),
  );
});
}
