import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  runCmd,
  runSp,
  makeTempDir,
  makeTempGitRepo,
  copyRepoSubset,
  gitHeadSha,
  readJson,
  writeJson,
  parseSkillFrontmatter,
  loadSchema,
  assertValidSchema,
  assertValidCapabilityRegistry,
  assertValidCapabilityEntry,
  assertValidEvalResultRecord,
  buildContractFixture,
  buildCheckpointFixture,
} from './_helpers.mjs';

const SHIPPING_CAPABILITIES = [
  'verification-before-completion',
  'babysit-pr',
  'ship-pr',
  'ship-stack',
  'post-merge-audit',
];

const IMPROVEMENT_CAPABILITIES = [
  'correct',
  'automate',
  'write-skill',
  'evaluate-skill',
  'evaluate-agents',
  'optimize-workflow',
  'reflect',
  'hillclimb',
];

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

function assertImplementedCommand(res, commandName, label = 'sp') {
  assertSpExecuted(res, label);
  assert.notEqual(
    res.json?.status,
    'UNIMPLEMENTED',
    `${label}: command "${commandName}" is still UNIMPLEMENTED in bin/sp.mjs`
  );
  assert.doesNotMatch(
    `${res.stderr}\n${res.stdout}`,
    /\bUNIMPLEMENTED\b|reserved for a later milestone|not implemented in M1/i,
    `${label}: command "${commandName}" returned M1 unimplemented stub message`
  );
}

function assertValidJson(res, label = 'sp') {
  assert.equal(
    res.parseError,
    null,
    `${label}: invalid JSON output (${res.parseError?.message}); stdout=${res.stdout}`
  );
  assert.ok(res.json && typeof res.json === 'object', `${label}: expected JSON object output`);
}

function gitMust(args, cwd) {
  const res = runCmd('git', args, { cwd });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed in ${cwd}: ${res.stderr}`);
  return res;
}

describe('Tier 1 — F09: Orchestration, Checkpoint, Context Brief & Budget Routing', () => {
  it('T1-F09-01 saves and loads a valid 10-field checkpoint matching checkpoint.schema.json', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escapeCsv = (v) => String(v);\n', 'utf8');
      },
      { t }
    );
    const workDir = makeTempDir('sp-e2e-cp-save-', { t });
    const headSha = gitHeadSha(tmpRepo);

    const cpIn = buildCheckpointFixture({
      ownership: {
        owner: 'worker-1',
        branch: 'main',
        worktree: null,
        artifact_identity: headSha,
      },
      verified_state: {
        items: [
          {
            what: 'csv escaping',
            how: 'node verify/run-verify.mjs',
            revision: headSha,
            evidence_pointer: '.stackpowers/runs/r1/receipt.json',
            verdict: 'PASS',
          },
        ],
      },
    });
    const cpInPath = path.join(workDir, 'cp-in.json');
    const cpSavedPath = path.join(workDir, 'cp-saved.json');
    writeJson(cpInPath, cpIn);

    const saveRes = runSp([
      'checkpoint',
      'save',
      '--file',
      cpSavedPath,
      '--in',
      cpInPath,
      '--repo',
      tmpRepo,
      '--json',
    ]);
    assertImplementedCommand(saveRes, 'checkpoint', 'T1-F09-01 save');
    assert.equal(saveRes.status, 0, `checkpoint save failed: ${saveRes.stderr}\n${saveRes.stdout}`);
    assertValidJson(saveRes, 'T1-F09-01 save');

    const loadRes = runSp(['checkpoint', 'load', '--file', cpSavedPath, '--json']);
    assertImplementedCommand(loadRes, 'checkpoint', 'T1-F09-01 load');
    assert.equal(loadRes.status, 0, `checkpoint load failed: ${loadRes.stderr}\n${loadRes.stdout}`);
    assertValidJson(loadRes, 'T1-F09-01 load');
    assert.equal(loadRes.json.valid, true);

    const loaded = loadRes.json.checkpoint || readJson(cpSavedPath);
    assertValidSchema(loaded, loadSchema('checkpoint'), 'T1-F09-01 checkpoint');
    assert.deepEqual(loaded.decisions, cpIn.decisions);
    assert.deepEqual(loaded.rejected_hypotheses, cpIn.rejected_hypotheses);
  });

  it('T1-F09-02 reconciles clean checkpoint against matching git HEAD and clean working tree', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
      },
      { t }
    );
    const workDir = makeTempDir('sp-e2e-cp-reconcile-', { t });
    const headSha = gitHeadSha(tmpRepo);

    const cpPath = path.join(workDir, 'checkpoint.json');
    writeJson(
      cpPath,
      buildCheckpointFixture({
        ownership: {
          owner: 'worker-1',
          branch: 'main',
          worktree: null,
          artifact_identity: headSha,
        },
      })
    );

    const res = runSp(['checkpoint', 'reconcile', '--file', cpPath, '--repo', tmpRepo, '--json']);
    assertImplementedCommand(res, 'checkpoint', 'T1-F09-02');
    assert.equal(res.status, 0, `checkpoint reconcile failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F09-02');
    assert.equal(res.json.reconciled, true);
    assert.equal(res.json.git_head, headSha);
    assert.equal(res.json.git_dirty, false);
    assert.deepEqual(res.json.drift, []);
  });

  it('T1-F09-03 compiles minimal context brief within --max-bytes preserving non-goals and pointers', (t) => {
    const workDir = makeTempDir('sp-e2e-ctx-', { t });
    const contractPath = path.join(workDir, 'contract.json');
    const cpPath = path.join(workDir, 'checkpoint.json');

    writeJson(contractPath, buildContractFixture());
    writeJson(
      cpPath,
      buildCheckpointFixture({
        files_to_read: ['src/csv.mjs', '.stackpowers/contract.json'],
      })
    );

    const res = runSp([
      'context',
      'compile',
      '--task',
      'task-fixture-01',
      '--checkpoint',
      cpPath,
      '--contract',
      contractPath,
      '--max-bytes',
      '2048',
      '--json',
    ]);
    assertImplementedCommand(res, 'context', 'T1-F09-03');
    assert.equal(res.status, 0, `context compile failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F09-03');
    assert.equal(res.json.task_id, 'task-fixture-01');
    assert.equal(typeof res.json.brief, 'string');
    assert.ok(res.json.brief.length > 0, 'Expected non-empty compiled brief');
    assert.ok(Buffer.byteLength(res.json.brief, 'utf8') <= 2048, 'Brief exceeded 2048 byte limit');
    assert.ok(typeof res.json.byte_count === 'number' && res.json.byte_count <= 2048);
    assert.equal(res.json.truncated, false);
    assert.ok(res.json.brief.includes('Do not add database storage'), 'Brief must preserve non-goals');
    assert.ok(res.json.brief.includes('src/csv.mjs'), 'Brief must preserve files_to_read pointers');
  });

  it('T1-F09-04 routes deterministic tool steps to T0 and high-risk semantic steps to T3/T4 with unavailable telemetry', () => {
    const toolRes = runSp(['budget', 'route', '--step-type', 'tool', '--risk', 'low', '--json']);
    assertImplementedCommand(toolRes, 'budget', 'T1-F09-04 tool');
    assert.equal(toolRes.status, 0, `budget route tool failed: ${toolRes.stderr}\n${toolRes.stdout}`);
    assertValidJson(toolRes, 'T1-F09-04 tool');
    assert.equal(toolRes.json.tier, 'T0');
    assert.equal(toolRes.json.executor, 'tool');
    assert.strictEqual(toolRes.json.cost_per_accepted_pr, 'unavailable');

    const semRes = runSp(['budget', 'route', '--step-type', 'semantic', '--risk', 'high', '--json']);
    assertImplementedCommand(semRes, 'budget', 'T1-F09-04 semantic');
    assert.equal(semRes.status, 0, `budget route semantic failed: ${semRes.stderr}\n${semRes.stdout}`);
    assertValidJson(semRes, 'T1-F09-04 semantic');
    assert.ok(['T3', 'T4'].includes(semRes.json.tier), `Expected T3 or T4, got ${semRes.json.tier}`);
    assert.equal(semRes.json.executor, 'agent');
    assert.strictEqual(semRes.json.cost_per_accepted_pr, 'unavailable');
  });
});

describe('Tier 1 — F10: Shipping & Integration Capabilities', () => {
  it('T1-F10-01 authorizes accepted endpoint with fresh head, passing CI, and accepted authority', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n', 'utf8');
      },
      { t }
    );
    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    writeJson(ciPath, { status: 'passing', checks: [{ name: 'test', status: 'pass' }] });

    const headSha = gitHeadSha(tmpRepo);
    const res = runSp([
      'integration',
      'check',
      '--repo',
      tmpRepo,
      '--pr-head',
      headSha,
      '--trunk',
      'main',
      '--endpoint',
      'accepted',
      '--authority',
      'accepted',
      '--ci',
      ciPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T1-F10-01');
    assert.equal(res.status, 0, `integration check failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F10-01');
    assert.equal(res.json.ready, true);
    assert.equal(res.json.authority_ok, true);
    assert.equal(res.json.head_fresh, true);
    assert.equal(res.json.requested_endpoint, 'accepted');
    assert.deepEqual(res.json.blockers, []);
  });

  it('T1-F10-02 authorizes merge-ready endpoint on clean feature branch with no trunk drift', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-2'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'feature.js'), 'export const feature = true;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: add feature'], tmpRepo);

    const headSha = gitHeadSha(tmpRepo);
    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    const receiptPath = path.join(ciDir, 'receipt.json');
    writeJson(ciPath, { status: 'passing', head_sha: headSha, checks: [{ name: 'test', status: 'pass' }] });
    const mk = runSp([
      'evidence', 'create', '--contract-id', 't1-f10-02', '--contract-revision', '1',
      '--repo', tmpRepo, '--verifier-id', 'v1', '--verifier-revision', '1.0.0',
      '--scenario', 't1-f10-02', '--command', 'node --test', '--exit-status', '0',
      '--expected', 'pass', '--observed', 'pass', '--artifacts', 'feature.js',
      '--verdict', 'PASS', '--actor', 'verifier-ind', '--out', receiptPath, '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const res = runSp([
      'integration',
      'check',
      '--repo',
      tmpRepo,
      '--pr-head',
      headSha,
      '--trunk',
      'main',
      '--endpoint',
      'merge-ready',
      '--authority',
      'merge-ready',
      '--ci',
      ciPath,
      '--receipt',
      receiptPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T1-F10-02');
    assert.equal(res.status, 0, `integration check failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F10-02');
    assert.equal(res.json.ready, true);
    assert.equal(res.json.head_fresh, true);
    assert.equal(res.json.trunk_drift, false);
    assert.equal(res.json.ci_passed, true);
    assert.equal(res.json.authority_ok, true);
    assert.equal(res.json.requested_endpoint, 'merge-ready');
  });

  it('T1-F10-03 authorizes merged endpoint when authority explicitly grants merged', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'README.md'), '# Repo\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-3'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'feature.js'), 'export const mergeable = true;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: mergeable change'], tmpRepo);

    const headSha = gitHeadSha(tmpRepo);
    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    const receiptPath = path.join(ciDir, 'receipt.json');
    writeJson(ciPath, { status: 'passing', head_sha: headSha, checks: [{ name: 'test', status: 'pass' }] });
    const mk = runSp([
      'evidence', 'create', '--contract-id', 't1-f10-03', '--contract-revision', '1',
      '--repo', tmpRepo, '--verifier-id', 'v1', '--verifier-revision', '1.0.0',
      '--scenario', 't1-f10-03', '--command', 'node --test', '--exit-status', '0',
      '--expected', 'pass', '--observed', 'pass', '--artifacts', 'feature.js',
      '--verdict', 'PASS', '--actor', 'verifier-ind', '--out', receiptPath, '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const res = runSp([
      'integration',
      'check',
      '--repo',
      tmpRepo,
      '--pr-head',
      headSha,
      '--trunk',
      'main',
      '--endpoint',
      'merged',
      '--authority',
      'merged',
      '--ci',
      ciPath,
      '--receipt',
      receiptPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T1-F10-03');
    assert.equal(res.status, 0, `integration check failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F10-03');
    assert.equal(res.json.ready, true);
    assert.equal(res.json.authority_ok, true);
    assert.equal(res.json.requested_endpoint, 'merged');
    assert.equal(res.json.allowed_endpoint, 'merged');
  });

  it('T1-F10-04 registers all 5 shipping capabilities in registry/capabilities.json with valid paths', () => {
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    assertValidCapabilityRegistry(registry, 'registry/capabilities.json');

    for (const id of SHIPPING_CAPABILITIES) {
      const entry = (registry.capabilities || []).find((c) => c.id === id);
      assert.ok(entry, `Missing shipping capability "${id}" in registry/capabilities.json`);
      assertValidCapabilityEntry(entry, id);
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, entry.path)),
        true,
        `Missing disk path for shipping capability "${id}": ${entry.path}`
      );
    }

    const valRes = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(valRes, 'T1-F10-04 validate');
    assert.equal(valRes.status, 0, `sp validate --strict failed: ${valRes.stderr}\n${valRes.stdout}`);
    assert.equal(valRes.json?.valid, true);
  });

  it('T1-F10-05 validates fixtures/shipping-repo positive integration state', (t) => {
    const fixtureRoot = path.join(REPO_ROOT, 'fixtures', 'shipping-repo');
    assert.equal(
      fs.existsSync(fixtureRoot),
      true,
      `Missing required M4 fixture directory: ${fixtureRoot}`
    );

    const workDir = makeTempDir('sp-e2e-shipping-fixture-', { t });
    copyRepoSubset(workDir, ['fixtures/shipping-repo']);
    const copiedFixture = path.join(workDir, 'fixtures', 'shipping-repo');

    const repoDir = makeTempGitRepo(
      (dir) => {
        fs.cpSync(copiedFixture, dir, { recursive: true });
      },
      { t }
    );
    const headSha = gitHeadSha(repoDir);
    const ciDir = makeTempDir('sp-e2e-shipping-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    const receiptPath = path.join(ciDir, 'receipt.json');
    const existingCi = path.join(copiedFixture, 'ci-pass.json');
    if (fs.existsSync(existingCi)) {
      fs.copyFileSync(existingCi, ciPath);
    } else {
      writeJson(ciPath, { status: 'passing', checks: [{ name: 'test', status: 'pass' }] });
    }
    const mk = runSp([
      'evidence', 'create', '--contract-id', 'shipping-repo-fixture', '--contract-revision', '1',
      '--repo', repoDir, '--verifier-id', 'v1', '--verifier-revision', '1.0.0',
      '--scenario', 't1-f10-05', '--command', 'node --test test/unit.test.mjs', '--exit-status', '0',
      '--expected', 'pass', '--observed', 'pass', '--artifacts', 'src/ship.mjs',
      '--verdict', 'PASS', '--actor', 'verifier-ind', '--out', receiptPath, '--json',
    ]);
    assert.equal(mk.status, 0, mk.stdout);

    const res = runSp([
      'integration',
      'check',
      '--repo',
      repoDir,
      '--pr-head',
      headSha,
      '--trunk',
      'main',
      '--endpoint',
      'merge-ready',
      '--authority',
      'merge-ready',
      '--ci',
      ciPath,
      '--receipt',
      receiptPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T1-F10-05');
    assert.equal(res.status, 0, `shipping-repo integration check failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F10-05');
    assert.equal(res.json.ready, true);
    assert.equal(res.json.head_fresh, true);
    assert.equal(res.json.trunk_drift, false);
  });
});

describe('Tier 1 — F11: Continuous Improvement & Eval Harness', () => {
  it('T1-F11-01 runs sp eval run --tier structural with zero failures', () => {
    const res = runSp(['eval', 'run', '--tier', 'structural', '--json']);
    assertImplementedCommand(res, 'eval', 'T1-F11-01');
    assert.equal(res.status, 0, `sp eval run --tier structural failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F11-01');
    assert.ok(typeof res.json.total === 'number' && res.json.total > 0, 'Expected total > 0');
    assert.equal(res.json.passed, res.json.total);
    assert.equal(res.json.failed, 0);
    assert.equal(res.json.skipped, 0);
    assert.ok(
      Array.isArray(res.json.scenarios) &&
        res.json.scenarios.length === res.json.total &&
        res.json.scenarios.length >= 1,
      'Expected non-empty scenarios array matching total'
    );
    for (const s of res.json.scenarios) {
      assert.equal(
        s.status === 'PASS' || s.verdict === 'PASS',
        true,
        `Expected PASS for scenario ${s.id || s.eval_id}, got ${s.status || s.verdict}`
      );
    }
  });

  it('T1-F11-02 runs sp eval run --tier M1 with passing M1 scenarios', () => {
    const res = runSp(['eval', 'run', '--tier', 'M1', '--json']);
    assertImplementedCommand(res, 'eval', 'T1-F11-02');
    assert.equal(res.status, 0, `sp eval run --tier M1 failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F11-02');
    assert.ok(typeof res.json.total === 'number' && res.json.total > 0, 'Expected total > 0');
    assert.equal(res.json.passed, res.json.total);
    assert.equal(res.json.failed, 0);
    assert.equal(res.json.skipped, 0);
    assert.ok(
      Array.isArray(res.json.scenarios) &&
        res.json.scenarios.length === res.json.total &&
        res.json.scenarios.length >= 1,
      'Expected non-empty scenarios array matching total'
    );
    for (const s of res.json.scenarios) {
      assert.equal(
        s.status === 'PASS' || s.verdict === 'PASS',
        true,
        `Expected PASS for scenario ${s.id || s.eval_id}, got ${s.status || s.verdict}`
      );
    }
  });

  it('T1-F11-03 runs sp eval run --tier all covering 31 active scenarios and unavailable telemetry semantics', () => {
    const res = runSp(['eval', 'run', '--tier', 'all', '--json'], { timeout: 60000 });
    assertImplementedCommand(res, 'eval', 'T1-F11-03');
    assert.equal(res.status, 0, `sp eval run --tier all failed: ${res.stderr}\n${res.stdout}`);
    assertValidJson(res, 'T1-F11-03');
    assert.equal(res.json.total, 31, 'Expected 31 active eval scenarios (E01..E33 excluding cut E09/E27)');
    assert.equal(res.json.passed, res.json.total, 'Expected all scenarios to pass');
    assert.equal(res.json.failed, 0);
    assert.equal(res.json.skipped, 0);
    assert.ok(
      Array.isArray(res.json.scenarios) && res.json.scenarios.length === 31,
      'Expected 31 scenarios in res.json.scenarios'
    );

    const scenarios = res.json.scenarios;
    const byId = new Map();
    for (const s of scenarios) {
      const id = s.eval_id || s.id;
      assert.ok(id, 'Scenario entry missing eval_id/id');
      byId.set(id, s);
      assert.equal(
        s.status === 'PASS' || s.verdict === 'PASS',
        true,
        `Expected PASS for scenario ${id}, got ${s.status || s.verdict}`
      );
    }
    const cutScenarios = new Set(['E09', 'E27']);
    for (let i = 1; i <= 33; i += 1) {
      const id = `E${String(i).padStart(2, '0')}`;
      if (cutScenarios.has(id)) continue;
      const entry = byId.get(id);
      assert.ok(entry, `Missing eval scenario ${id} in --tier all output`);
      assert.equal(
        entry.status === 'PASS' || entry.verdict === 'PASS',
        true,
        `Expected PASS for scenario ${id}, got ${entry.status || entry.verdict}`
      );
    }

    const detailedRecords = Array.isArray(res.json.results)
      ? res.json.results
      : Array.isArray(res.json.records)
        ? res.json.records
        : [];
    for (const rec of detailedRecords) {
      assertValidEvalResultRecord(rec, `eval-result ${rec.eval_id || rec.id}`);
      if (rec?.metrics && typeof rec.metrics === 'object') {
        for (const k of ['tokens_in', 'tokens_out', 'cost_usd']) {
          if (Object.prototype.hasOwnProperty.call(rec.metrics, k) && typeof rec.metrics[k] !== 'number') {
            assert.strictEqual(
              rec.metrics[k],
              'unavailable',
              `Missing telemetry "${k}" in ${rec.eval_id || rec.id} must be literal "unavailable"`
            );
          }
        }
      }
    }
    for (const s of scenarios) {
      if (s && (s.run_id || s.controls || s.actor_execution_steps)) {
        assertValidEvalResultRecord(s, `eval-result ${s.eval_id || s.id}`);
      }
      if (s?.metrics && typeof s.metrics === 'object') {
        for (const k of ['tokens_in', 'tokens_out', 'cost_usd']) {
          if (Object.prototype.hasOwnProperty.call(s.metrics, k) && typeof s.metrics[k] !== 'number') {
            assert.strictEqual(
              s.metrics[k],
              'unavailable',
              `Missing telemetry "${k}" in ${s.eval_id || s.id} must be literal "unavailable"`
            );
          }
        }
      }
    }
  });

  it('T1-F11-04 registers all 8 improvement capabilities in registry/capabilities.json with valid paths', () => {
    const registry = readJson(path.join(REPO_ROOT, 'registry', 'capabilities.json'));
    assertValidCapabilityRegistry(registry, 'registry/capabilities.json');

    for (const id of IMPROVEMENT_CAPABILITIES) {
      const entry = (registry.capabilities || []).find((c) => c.id === id);
      assert.ok(entry, `Missing improvement capability "${id}" in registry/capabilities.json`);
      assertValidCapabilityEntry(entry, id);
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, entry.path)),
        true,
        `Missing disk path for improvement capability "${id}": ${entry.path}`
      );
    }

    const valRes = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(valRes, 'T1-F11-04 validate');
    assert.equal(valRes.status, 0, `sp validate --strict failed: ${valRes.stderr}\n${valRes.stdout}`);
    assert.equal(valRes.json?.valid, true);
  });

  it('T1-F11-05 verifies skills/improve-workflow/SKILL.md frontmatter compliance and strict validation', () => {
    const skillPath = path.join(REPO_ROOT, 'skills', 'improve-workflow', 'SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, `Missing skill file: ${skillPath}`);

    const parsed = parseSkillFrontmatter(skillPath);
    assert.equal(parsed.hasFrontmatter, true, 'Missing YAML frontmatter in improve-workflow/SKILL.md');
    assert.deepEqual([...parsed.keys].sort(), ['description', 'name']);
    assert.equal(parsed.frontmatter.name, 'improve-workflow');
    assert.ok(parsed.frontmatter.description.length > 0, 'Expected non-empty description');

    const valRes = runSp(['validate', '--strict', '--json']);
    assertSpExecuted(valRes, 'T1-F11-05 validate');
    assert.equal(valRes.status, 0, `sp validate --strict failed: ${valRes.stderr}\n${valRes.stdout}`);
    assert.equal(valRes.json?.valid, true);
  });
});
