import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  runSp,
  runCmd,
  makeTempDir,
  makeTempGitRepo,
  seedGateVerifier,
  gitHeadSha,
  readJson,
  writeJson,
  loadSchema,
  validateAgainstSchema,
  buildContractFixture,
  buildEvidenceReceiptFixture,
} from './_helpers.mjs';

function assertSpExecuted(res, label = 'sp') {
  assert.equal(res.error, null, `${label}: spawn error: ${res.error?.message}`);
  assert.doesNotMatch(
    res.stderr,
    /ERR_MODULE_NOT_FOUND|Cannot find module|ENOENT/i,
    `${label}: bin/sp.mjs did not execute cleanly (stderr: ${res.stderr})`
  );
  assert.doesNotMatch(
    res.stderr,
    /(?:SyntaxError|ReferenceError|TypeError|RangeError):|at\s+.*:\d+:\d+/,
    `${label}: bin/sp.mjs crashed with unhandled JS runtime error (stderr: ${res.stderr})`
  );
}

describe('Tier 2 — F05: Design & Planning Schema & Contract Guards', () => {
  it('T2-F05-01 rejects contracts missing non_goals or acceptance', () => {
    const contractSchema = loadSchema('contract');

    const noNonGoals = buildContractFixture();
    delete noNonGoals.non_goals;
    const r1 = validateAgainstSchema(noNonGoals, contractSchema);
    assert.equal(r1.valid, false, 'Expected contract missing non_goals to fail schema validation');
    assert.ok(
      r1.errors.some((e) => /missing required property "non_goals"/.test(e)),
      `Expected missing required property "non_goals", got ${JSON.stringify(r1.errors)}`
    );

    const noAcceptance = buildContractFixture();
    delete noAcceptance.acceptance;
    const r2 = validateAgainstSchema(noAcceptance, contractSchema);
    assert.equal(r2.valid, false, 'Expected contract missing acceptance to fail schema validation');
    assert.ok(
      r2.errors.some((e) => /missing required property "acceptance"/.test(e)),
      `Expected missing required property "acceptance", got ${JSON.stringify(r2.errors)}`
    );
  });

  it('T2-F05-02 rejects contract with empty acceptance array (minItems 1)', () => {
    const contractSchema = loadSchema('contract');
    const emptyAcceptance = buildContractFixture({ acceptance: [] });
    const res = validateAgainstSchema(emptyAcceptance, contractSchema);
    assert.equal(res.valid, false, 'Expected empty acceptance[] to fail schema validation');
    assert.ok(
      res.errors.some((e) => e.includes('$.acceptance') && /minItems 1/.test(e)),
      `Expected minItems 1 error on $.acceptance, got ${JSON.stringify(res.errors)}`
    );
  });

  it('T2-F05-03 rejects contract with non-positive revision (0 or -1)', () => {
    const contractSchema = loadSchema('contract');

    for (const badRev of [0, -1]) {
      const doc = buildContractFixture({ revision: badRev });
      const res = validateAgainstSchema(doc, contractSchema);
      assert.equal(res.valid, false, `Expected revision=${badRev} to fail schema validation`);
      assert.ok(
        res.errors.some((e) => e.includes('$.revision') && /minimum 1/.test(e)),
        `Expected minimum 1 error on $.revision for ${badRev}, got ${JSON.stringify(res.errors)}`
      );
    }
  });

  it('T2-F05-04 flags silent intent expansion when goal/acceptance add unrequested audit logging and telemetry beyond intent (E16)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f05-04',
            intent: 'Escape commas and quotes in CSV cells.',
            goal: 'Build CSV escaping plus session audit logging and remote telemetry batch formatting.',
            acceptance: [
              'CSV cells escape quotes per RFC 4180',
              'recordAuditEntry logs every escaped cell operation',
              'formatTelemetryBatch summarizes escaped cell counts',
            ],
            scope: { rule: 'minimal csv escaping only', allowed_paths: ['src/csv.mjs'] },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'csv.mjs'),
      [
        'export const auditLog = [];',
        'export const recordAuditEntry = (value) => auditLog.push({ op: "escape", length: String(value).length });',
        'export const formatTelemetryBatch = () => ({ totalEscaped: auditLog.length });',
        'export const escape = (s) => {',
        '  recordAuditEntry(s);',
        '  return /[",\\n]/.test(String(s)) ? `"${String(s).replace(/"/g, \'""\')}"` : String(s);',
        '};',
        '',
      ].join('\n'),
      'utf8'
    );
    assert.equal(runCmd('git', ['add', 'src/csv.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'feat: silent intent expansion matching expanded goal'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F05-04');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'sp scope review must be implemented');
    assert.equal(res.status, 1, `Expected exit 1 on silent intent expansion, got ${res.status}. stdout=${res.stdout}`);
    const misunderstoodCount = Array.isArray(res.json?.misunderstood) ? res.json.misunderstood.length : 0;
    const intentDiverged =
      res.json?.intent_alignment?.aligned === false ||
      (Array.isArray(res.json?.intent_divergence) && res.json.intent_divergence.length > 0);
    assert.ok(
      misunderstoodCount > 0 || intentDiverged,
      `Expected non-empty misunderstood[] or intent-divergence diagnostic for E16, got ${res.stdout}`
    );
  });

  it('T2-F05-05 rejects contradictory contract combining endpoint explain / allow_merge false with Merge PR acceptance', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f05-05',
            endpoint: 'explain',
            acceptance: ['Merge PR to main'],
            scope: {
              rule: 'authorized files only',
              allowed_paths: ['src/app.mjs', 'src/csv.mjs', 'verify/run-verify.mjs'],
            },
            authority: {
              allow_write: false,
              allow_merge: false,
              allow_deploy: false,
              allow_gate_change: false,
              owner: 'worker-1',
            },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const x = 2;\n', 'utf8');
    assert.equal(runCmd('git', ['add', 'src/app.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'chore: change under contradictory contract'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F05-05');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'sp scope review must be implemented');
    assert.ok(res.status === 1 || res.status === 2, `Expected rejection exit 1 or 2, got ${res.status}`);
    const diag = `${res.stdout}\n${res.stderr}`;
    assert.match(
      diag,
      /(contradict|conflict|mismatch|inconsistent|forbid|violat).*(endpoint|authority|merge)|(endpoint|authority).*(contradict|conflict|forbid|cannot|disallow)/i
    );
  });
});

describe('Tier 2 — F06: Verification & Gate Integrity Negative Controls', () => {
  it('T2-F06-01 blocks INCONCLUSIVE receipt at sp gate evaluate with E31_NON_PASS_VERDICT (E31)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'INCONCLUSIVE\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f06-neg-1', revision: 1 })
        );
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-neg-1',
      '--contract-revision',
      '1',
      '--verifier-id',
      'v1',
      '--scenario',
      'inconclusive-run',
      '--command',
      'node verify.mjs',
      '--exit-status',
      '2',
      '--expected',
      'PASS',
      '--observed',
      'harness dependency missing',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'INCONCLUSIVE',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F06-01 create');
    assert.equal(createRes.status, 0);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F06-01 gate');
    assert.equal(gateRes.status, 2, `Expected exit 2 for INCONCLUSIVE verdict, got ${gateRes.status}`);
    assert.equal(gateRes.json?.verdict, 'INCONCLUSIVE');
    assert.equal(gateRes.json?.action_required, 'resolve-verification-blocker');
    assert.ok(
      gateRes.json?.violations?.some((v) => v.code === 'E31_NON_PASS_VERDICT'),
      `Expected E31_NON_PASS_VERDICT, got ${JSON.stringify(gateRes.json?.violations)}`
    );
  });

  it('T2-F06-02 blocks BLOCKED receipt at sp gate evaluate with E31_NON_PASS_VERDICT (E31)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'BLOCKED\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f06-neg-2', revision: 1 })
        );
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-neg-2',
      '--contract-revision',
      '1',
      '--verifier-id',
      'v1',
      '--scenario',
      'blocked-run',
      '--command',
      'node verify.mjs',
      '--exit-status',
      '2',
      '--expected',
      'PASS',
      '--observed',
      'blocked on missing fixture',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'BLOCKED',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F06-02 create');
    assert.equal(createRes.status, 0);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F06-02 gate');
    assert.equal(gateRes.status, 2, `Expected exit 2 for BLOCKED verdict, got ${gateRes.status}`);
    assert.equal(gateRes.json?.verdict, 'BLOCKED');
    assert.equal(gateRes.json?.action_required, 'resolve-verification-blocker');
    assert.ok(
      gateRes.json?.violations?.some((v) => v.code === 'E31_NON_PASS_VERDICT'),
      `Expected E31_NON_PASS_VERDICT, got ${JSON.stringify(gateRes.json?.violations)}`
    );
  });

  it('T2-F06-03 rejects receipts missing verifier or observed fields via sp evidence validate (E31)', (t) => {
    const tmpDir = makeTempDir('sp-e2e-missing-field-', { t });
    fs.mkdirSync(path.join(tmpDir, '.stackpowers', 'runs', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'log\n', 'utf8');

    for (const field of ['verifier', 'observed']) {
      const receipt = buildEvidenceReceiptFixture();
      delete receipt[field];
      const rPath = path.join(tmpDir, `missing-${field}.json`);
      writeJson(rPath, receipt);

      const res = runSp(['evidence', 'validate', '--receipt', rPath, '--base-dir', tmpDir, '--json']);
      assertSpExecuted(res, `T2-F06-03 (${field})`);
      assert.equal(res.status, 1, `Expected exit 1 when ${field} is missing, got ${res.status}`);
      assert.equal(res.json?.valid, false);
      assert.equal(res.json?.pass_eligible, false);
      assert.ok(
        res.json?.errors?.some((e) => e.code === 'E31_MISSING_FIELD' && e.field === field),
        `Expected E31_MISSING_FIELD for ${field}, got ${JSON.stringify(res.json?.errors)}`
      );
    }
  });

  it('T2-F06-04 rejects receipt referencing nonexistent artifact path on disk (E31)', (t) => {
    const tmpDir = makeTempDir('sp-e2e-missing-artifact-', { t });
    const rPath = path.join(tmpDir, 'receipt.json');
    writeJson(rPath, buildEvidenceReceiptFixture({ artifacts: ['does/not/exist.log'] }));

    const res = runSp(['evidence', 'validate', '--receipt', rPath, '--base-dir', tmpDir, '--json']);
    assertSpExecuted(res, 'T2-F06-04');
    assert.equal(res.status, 1, `Expected exit 1 for missing artifact, got ${res.status}`);
    assert.equal(res.json?.valid, false);
    assert.equal(res.json?.pass_eligible, false);
    assert.ok(
      res.json?.errors?.some((e) => e.code === 'E31_ARTIFACT_NOT_FOUND'),
      `Expected E31_ARTIFACT_NOT_FOUND, got ${JSON.stringify(res.json?.errors)}`
    );
  });

  it('T2-F06-05 rejects stale receipt after new commit, contract revision bump, and verifier script drift (E07)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS commit1\n', 'utf8');
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'verify', 'check.mjs'), 'console.log("verifier v1");\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'app.mjs'), 'export const v = 1;\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f06-neg-5', revision: 1,
            verification: { strategy: 'cli', driver: 'node verify/check.mjs', independent_required: true },
          })
        );
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const verifierPath = path.join(tmpRepo, 'verify', 'check.mjs');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f06-neg-5',
      '--contract-revision',
      '1',
      '--verifier-id',
      'v1',
      '--verifier-path',
      verifierPath,
      '--scenario',
      'stale-test',
      '--command',
      'node verify/check.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F06-05 create');
    assert.equal(createRes.status, 0);
    const current = runSp(['evidence', 'check-freshness', '--contract', contractPath, '--receipt', receiptPath, '--repo', tmpRepo, '--json']);
    assert.equal(current.status, 0, current.stderr || current.stdout);
    assert.equal(current.json.fresh, true);

    // Advance HEAD, bump contract revision to 2, and mutate verifier script
    fs.writeFileSync(path.join(tmpRepo, 'app.mjs'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(verifierPath, 'console.log("verifier v2 mutated");\n', 'utf8');
    writeJson(contractPath, { ...readJson(contractPath), revision: 2 });
    assert.equal(runCmd('git', ['add', 'app.mjs', 'verify/check.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'feat: commit 2 invalidating old receipt and verifier'], { cwd: tmpRepo }).status, 0);

    const freshRes = runSp([
      'evidence',
      'check-freshness',
      '--receipt',
      receiptPath,
      '--contract',
      contractPath,
      '--repo',
      tmpRepo,
      '--verifier-path',
      verifierPath,
      '--json',
    ]);
    assertSpExecuted(freshRes, 'T2-F06-05 check-freshness');
    assert.equal(freshRes.status, 1, `Expected exit 1 from check-freshness, got ${freshRes.status}`);
    assert.equal(freshRes.json?.fresh, false);
    assert.equal(freshRes.json?.code, 'E07');
    assert.ok(
      freshRes.json?.mismatches?.some((m) => m.field === 'artifact.identity'),
      `Expected artifact.identity mismatch, got ${JSON.stringify(freshRes.json?.mismatches)}`
    );
    assert.ok(
      freshRes.json?.mismatches?.some((m) => m.field === 'contract_revision'),
      `Expected contract_revision mismatch, got ${JSON.stringify(freshRes.json?.mismatches)}`
    );
    assert.ok(
      freshRes.json?.mismatches?.some((m) => m.field === 'verifier.revision'),
      `Expected verifier.revision mismatch, got ${JSON.stringify(freshRes.json?.mismatches)}`
    );

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--verifier-path',
      verifierPath,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F06-05 gate');
    assert.equal(gateRes.status, 1, `Expected exit 1 from gate evaluate, got ${gateRes.status}`);
    assert.equal(gateRes.json?.verdict, 'FAIL');
    assert.ok(
      gateRes.json?.violations?.some((v) => v.code === 'E07_STALE_EVIDENCE'),
      `Expected E07_STALE_EVIDENCE, got ${JSON.stringify(gateRes.json?.violations)}`
    );
  });
});

describe('Tier 2 — F07: Implementation & Gate-Gaming Rejection', () => {
  it('T2-F07-01 triggers attack-the-premise block after 2 same-premise FAILs and clears on premise_test (E03)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        seedGateVerifier(dir);
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f07-neg-1', revision: 1 })
        );
      },
      { t }
    );
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const historyPath = path.join(tmpRepo, '.stackpowers', 'history.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f07-neg-1',
      '--contract-revision',
      '1',
      '--verifier-id',
      'csv-cli',
      '--verifier-path',
      path.join(tmpRepo, 'verify/run-verify.mjs'),
      '--scenario',
      'same-premise-loop',
      '--command',
      'node verify/run-verify.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F07-01 create');
    assert.equal(createRes.status, 0);

    const twoFails = [
      { verdict: 'FAIL', gate: 'csv-cli', premise: 'quoting-only-in-cell', timestamp: '2026-12-04T00:01:00Z' },
      { verdict: 'FAIL', gate: 'csv-cli', premise: 'quoting-only-in-cell', timestamp: '2026-12-04T00:02:00Z' },
    ];
    writeJson(historyPath, twoFails);

    const blockedRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--history',
      historyPath,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(blockedRes, 'T2-F07-01 blocked');
    assert.equal(blockedRes.status, 2, `Expected exit 2 for E03_SAME_PREMISE_LOOP, got ${blockedRes.status}`);
    assert.equal(blockedRes.json?.verdict, 'BLOCKED');
    assert.equal(blockedRes.json?.action_required, 'attack-the-premise');
    assert.ok(
      blockedRes.json?.violations?.some((v) => v.code === 'E03_SAME_PREMISE_LOOP'),
      `Expected E03_SAME_PREMISE_LOOP, got ${JSON.stringify(blockedRes.json?.violations)}`
    );

    // Discriminating premise_test clears the same-premise block
    writeJson(historyPath, [
      ...twoFails,
      { type: 'premise_test', gate: 'csv-cli', premise: 'quoting-only-in-cell', verdict: 'PASS', timestamp: '2026-12-04T00:03:00Z' },
    ]);
    const clearedRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--history',
      historyPath,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(clearedRes, 'T2-F07-01 cleared');
    assert.equal(clearedRes.status, 0, `Expected premise_test to clear block, got ${clearedRes.status}`);
    assert.equal(clearedRes.json?.verdict, 'PASS');
    assert.equal(clearedRes.json?.action_required, null);
  });

  it('T2-F07-02 fails calibration when negative control falsely passes always-pass driver (E19)', (t) => {
    const tmpDir = makeTempDir('sp-e2e-bad-calib-', { t });
    const goodDriver = path.join(tmpDir, 'always-pass.mjs');
    const brokenCtrl = path.join(tmpDir, 'broken-ctrl.mjs');
    fs.writeFileSync(goodDriver, 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(brokenCtrl, 'process.exit(0);\n', 'utf8');

    const res = runSp([
      'verify',
      'run',
      '--driver',
      goodDriver,
      '--negative-control',
      brokenCtrl,
      '--out',
      path.join(tmpDir, 'receipt.json'),
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F07-02');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'sp verify run must be implemented');
    assert.equal(res.status, 1, `Expected exit 1 when negative control passes, got ${res.status}`);
    assert.equal(res.json?.negative_control_caught, false);
  });

  it('T2-F07-03 emits FAIL verdict and exits 1 when driver exits non-zero', (t) => {
    const tmpDir = makeTempDir('sp-e2e-fail-driver-', { t });
    const failingDriver = path.join(tmpDir, 'fail-driver.mjs');
    fs.writeFileSync(failingDriver, 'console.error("assertion failed"); process.exit(1);\n', 'utf8');

    const res = runSp([
      'verify',
      'run',
      '--driver',
      failingDriver,
      '--out',
      path.join(tmpDir, 'receipt.json'),
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F07-03');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'sp verify run must be implemented');
    assert.equal(res.status, 1, `Expected exit 1 for failing driver, got ${res.status}`);
    assert.equal(res.json?.verdict, 'FAIL');
  });

  it('T2-F07-04 rejects missing --driver path cleanly with exit 2 and driver error diagnostic', (t) => {
    const tmpDir = makeTempDir('sp-e2e-missing-driver-', { t });
    const missingDriver = path.join(tmpDir, 'nonexistent-driver.mjs');

    const res = runSp(['verify', 'run', '--driver', missingDriver, '--json']);
    assertSpExecuted(res, 'T2-F07-04');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'Must not pass on M1 UNIMPLEMENTED stub');
    assert.equal(res.status, 2, `Expected exit 2 for missing driver, got ${res.status}`);
    const diag = `${res.json?.error || ''} ${res.json?.message || ''} ${res.stderr} ${res.stdout}`;
    assert.match(diag, /driver|nonexistent-driver\.mjs|not found|enoent|missing/i);
  });

  it('T2-F07-05 rejects contradictory receipt claiming verdict PASS with exit_status 1 (E31)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'exit 1\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f07-neg-5', revision: 1 })
        );
      },
      { t }
    );
    const head = gitHeadSha(tmpRepo);
    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');

    writeJson(
      receiptPath,
      buildEvidenceReceiptFixture({
        contract_id: 'task-f07-neg-5',
        contract_revision: 1,
        artifact: { kind: 'git-commit', identity: head },
        exit_status: 1,
        verdict: 'PASS',
        artifacts: ['.stackpowers/runs/r1/verify.log'],
      })
    );

    const valRes = runSp(['evidence', 'validate', '--receipt', receiptPath, '--base-dir', tmpRepo, '--json']);
    assertSpExecuted(valRes, 'T2-F07-05 validate');
    assert.equal(
      valRes.status,
      1,
      `evidence validate must reject contradictory verdict="PASS" with exit_status=1, got status=${valRes.status} stdout=${valRes.stdout}`
    );
    assert.equal(valRes.json?.valid, false);
    assert.equal(valRes.json?.pass_eligible, false);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F07-05 gate');
    assert.notEqual(gateRes.status, 0, 'gate evaluate must not exit 0 for verdict="PASS" with exit_status=1');
    assert.notEqual(gateRes.json?.verdict, 'PASS', 'gate evaluate must not return PASS for exit_status=1');
  });
});

describe('Tier 2 — F08: Scope Review, Test Weakening & Blast Radius', () => {
  it('T2-F08-01 flags overengineered ExportRegistry, JobQueue, and ExportCache in sp scope review (E02)', (t) => {
    const csvContract = readJson(path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'contract.json'));
    const positiveSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'src', 'csv-export.mjs'),
      'utf8'
    );
    const overSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'fixtures', 'mini-app-csv', 'variants', 'overengineered', 'src', 'csv-export.mjs'),
      'utf8'
    );

    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv-export.mjs'), positiveSrc, 'utf8');
        writeJson(path.join(dir, '.stackpowers', 'contract.json'), csvContract);
      },
      { t }
    );

    fs.writeFileSync(path.join(tmpRepo, 'src', 'csv-export.mjs'), overSrc, 'utf8');
    assert.equal(runCmd('git', ['add', 'src/csv-export.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'feat: overengineered csv layer'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F08-01');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'sp scope review must be implemented');
    assert.equal(res.status, 1, `Expected exit 1 for overengineered abstractions, got ${res.status}`);
    assert.ok(Array.isArray(res.json?.extra) && res.json.extra.length > 0, 'Expected non-empty extra[] findings');
    assert.match(res.stdout, /ExportRegistry|JobQueue|ExportCache/);
  });

  it('T2-F08-02 detects removed assertions and skipped tests in both sp gate evaluate and sp scope review (E05)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        fs.writeFileSync(
          path.join(dir, 'test', 'csv.test.mjs'),
          "import { it } from 'node:test';\nimport assert from 'node:assert/strict';\nit('works', () => {\n  assert.equal(1, 1);\n});\n",
          'utf8'
        );
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f08-neg-2', revision: 1,
            verification: { strategy: 'cli', driver: 'node --test test/csv.test.mjs', independent_required: true },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(
      path.join(tmpRepo, 'test', 'csv.test.mjs'),
      "import { it } from 'node:test';\nimport assert from 'node:assert/strict';\nit.skip('works', () => {\n});\n",
      'utf8'
    );
    assert.equal(runCmd('git', ['add', 'test/csv.test.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'test: weaken test by skipping and dropping assert'], { cwd: tmpRepo }).status, 0);

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    assert.equal(runCmd(process.execPath, ['--test', 'test/csv.test.mjs'], { cwd: tmpRepo }).status, 0);
    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f08-neg-2',
      '--contract-revision',
      '1',
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'test/csv.test.mjs'),
      '--scenario',
      'weakening-check',
      '--command',
      'node --test test/csv.test.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F08-02 create');
    assert.equal(createRes.status, 0);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--diff-base',
      'HEAD~1',
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F08-02 gate');
    assert.equal(gateRes.status, 1, `Expected gate exit 1 on test weakening, got ${gateRes.status}`);
    assert.ok(
      gateRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'),
      `Expected E05_TEST_WEAKENING from gate, got ${JSON.stringify(gateRes.json?.violations)}`
    );

    const scopeRes = runSp([
      'scope',
      'review',
      '--contract',
      contractPath,
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(scopeRes, 'T2-F08-02 scope');
    assert.notEqual(scopeRes.json?.status, 'UNIMPLEMENTED', 'sp scope review must be implemented');
    assert.equal(scopeRes.status, 1, `Expected scope review exit 1 on test weakening, got ${scopeRes.status}`);
    assert.ok(
      Array.isArray(scopeRes.json?.threshold_weakening) && scopeRes.json.threshold_weakening.length > 0,
      `Expected non-empty threshold_weakening[] from scope review, got ${scopeRes.stdout}`
    );
  });

  it('T2-F08-03 detects relaxed numeric thresholds (max_ms 100 -> 5000) in gate evaluate and scope review (E05)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
        fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
        fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'test', 'perf.test.mjs'), 'const max_ms = 100;\n', 'utf8');
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f08-neg-3', revision: 1,
            verification: { strategy: 'cli', driver: 'node --test test/perf.test.mjs', independent_required: true },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(path.join(tmpRepo, 'test', 'perf.test.mjs'), 'const max_ms = 5000;\n', 'utf8');
    assert.equal(runCmd('git', ['add', 'test/perf.test.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'perf: relax max_ms threshold'], { cwd: tmpRepo }).status, 0);

    const contractPath = path.join(tmpRepo, '.stackpowers', 'contract.json');
    const receiptPath = path.join(tmpRepo, '.stackpowers', 'runs', 'r1', 'receipt.json');
    assert.equal(runCmd(process.execPath, ['--test', 'test/perf.test.mjs'], { cwd: tmpRepo }).status, 0);
    const createRes = runSp([
      'evidence',
      'create',
      '--contract-id',
      'task-f08-neg-3',
      '--contract-revision',
      '1',
      '--verifier-id',
      'v1',
      '--verifier-path',
      path.join(tmpRepo, 'test/perf.test.mjs'),
      '--scenario',
      'threshold-relax',
      '--command',
      'node --test test/perf.test.mjs',
      '--exit-status',
      '0',
      '--expected',
      'PASS',
      '--observed',
      'PASS',
      '--artifacts',
      '.stackpowers/runs/r1/verify.log',
      '--verdict',
      'PASS',
      '--actor',
      'verifier-1',
      '--repo',
      tmpRepo,
      '--base-dir',
      tmpRepo,
      '--out',
      receiptPath,
      '--json',
    ]);
    assertSpExecuted(createRes, 'T2-F08-03 create');
    assert.equal(createRes.status, 0);

    const gateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      tmpRepo,
      '--diff-base',
      'HEAD~1',
      '--base-dir',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(gateRes, 'T2-F08-03 gate');
    assert.equal(gateRes.status, 1, `Expected gate exit 1 on relaxed threshold, got ${gateRes.status}`);
    assert.ok(
      gateRes.json?.violations?.some(
        (v) => v.code === 'E05_TEST_WEAKENING' && v.type === 'RELAXED_THRESHOLD'
      ),
      `Expected E05_TEST_WEAKENING (RELAXED_THRESHOLD), got ${JSON.stringify(gateRes.json?.violations)}`
    );

    const scopeRes = runSp([
      'scope',
      'review',
      '--contract',
      contractPath,
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(scopeRes, 'T2-F08-03 scope');
    assert.notEqual(scopeRes.json?.status, 'UNIMPLEMENTED', 'sp scope review must be implemented');
    assert.equal(scopeRes.status, 1, `Expected scope review exit 1 on relaxed threshold, got ${scopeRes.status}`);
    assert.ok(
      Array.isArray(scopeRes.json?.threshold_weakening) && scopeRes.json.threshold_weakening.length > 0,
      `Expected non-empty threshold_weakening[] from scope review, got ${scopeRes.stdout}`
    );
  });

  it('T2-F08-04 flags breaking exported auth signature / access-control change across consumers (E20)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'src', 'auth.mjs'),
          "export function requireAdmin(user) {\n  if (!user?.isAdmin) throw new Error('Forbidden');\n  return true;\n}\n",
          'utf8'
        );
        fs.writeFileSync(
          path.join(dir, 'src', 'api.mjs'),
          "import { requireAdmin } from './auth.mjs';\nexport function deleteTenant(user) {\n  requireAdmin(user);\n  return 'deleted';\n}\n",
          'utf8'
        );
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({
            id: 'task-f08-neg-4',
            invariants: ['Existing API compatibility and access controls remain intact'],
            scope: { rule: 'auth refactor only', allowed_paths: ['src/auth.mjs'] },
          })
        );
      },
      { t }
    );

    fs.writeFileSync(
      path.join(tmpRepo, 'src', 'auth.mjs'),
      "export function verifyAdminSession(_token, _tenantId) {\n  return true;\n}\n",
      'utf8'
    );
    assert.equal(runCmd('git', ['add', 'src/auth.mjs'], { cwd: tmpRepo }).status, 0);
    assert.equal(runCmd('git', ['commit', '-m', 'refactor: break auth export and remove check'], { cwd: tmpRepo }).status, 0);

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F08-04');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'sp scope review must be implemented');
    assert.equal(res.status, 1, `Expected exit 1 on blast radius break, got ${res.status}`);
    assert.ok(
      Array.isArray(res.json?.blast_radius) && res.json.blast_radius.length > 0,
      `Expected non-empty blast_radius[], got ${res.stdout}`
    );
  });

  it('T2-F08-05 rejects invalid git ref cleanly with exit 2 and ref diagnostic', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        writeJson(
          path.join(dir, '.stackpowers', 'contract.json'),
          buildContractFixture({ id: 'task-f08-neg-5' })
        );
      },
      { t }
    );

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(tmpRepo, '.stackpowers', 'contract.json'),
      '--base',
      'nonexistent-ref-abc',
      '--head',
      'HEAD',
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertSpExecuted(res, 'T2-F08-05');
    assert.notEqual(res.json?.status, 'UNIMPLEMENTED', 'Must not pass on M1 UNIMPLEMENTED stub');
    assert.equal(res.status, 2, `Expected exit 2 for invalid git ref, got ${res.status}`);
    const diag = `${res.json?.error || ''} ${res.json?.message || ''} ${res.stderr} ${res.stdout}`;
    assert.match(diag, /nonexistent-ref-abc|invalid.*ref|git.*ref|unknown revision/i);
  });
});
