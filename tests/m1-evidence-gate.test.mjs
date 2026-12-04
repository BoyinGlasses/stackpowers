import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyVariant } from '../fixtures/mini-app-csv/verify/run-verify.mjs';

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
      REPO_ROOT,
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
      REPO_ROOT,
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
      REPO_ROOT,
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
      REPO_ROOT,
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
      REPO_ROOT,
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
      REPO_ROOT,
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
      REPO_ROOT,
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
      REPO_ROOT,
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
