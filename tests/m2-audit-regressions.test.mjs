import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { checkPremiseLoop, evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { detectTestWeakening } from '../tools/lib/gate/diff-checks.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { runEvals } from '../tools/lib/eval-runner.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';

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
