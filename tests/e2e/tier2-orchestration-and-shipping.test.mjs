import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { computeFileSha256 } from '../../tools/lib/evidence/git-digest.mjs';
import {
  BASELINE_BUNDLE_PATHS,
  REPO_ROOT,
  runCmd,
  runSp,
  makeTempDir,
  makeTempGitRepo,
  copyRepoSubset,
  gitHeadSha,
  writeJson,
  loadSchema,
  assertValidSchema,
  buildContractFixture,
  buildEvidenceReceiptFixture,
  buildCheckpointFixture,
  buildTaskGraphFixture,
  buildEvalResultFixture,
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

describe('Tier 2 — F09: Orchestration, Checkpoint & Budget Negative/Boundary Guards', () => {
  it('T2-F09-01 rejects checkpoint missing required fields on load and reconcile', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'src.js'), 'export const x = 1;\n', 'utf8');
      },
      { t }
    );
    const workDir = makeTempDir('sp-e2e-cp-bad-', { t });
    const headSha = gitHeadSha(tmpRepo);

    const cpMissingHyp = buildCheckpointFixture({
      ownership: { owner: 'worker-1', branch: 'main', worktree: null, artifact_identity: headSha },
    });
    delete cpMissingHyp.rejected_hypotheses;
    const hypPath = path.join(workDir, 'cp-missing-hyp.json');
    writeJson(hypPath, cpMissingHyp);

    const loadRes = runSp(['checkpoint', 'load', '--file', hypPath, '--json']);
    assertImplementedCommand(loadRes, 'checkpoint', 'T2-F09-01 load');
    assert.equal(loadRes.status, 1, `Expected exit 1, got ${loadRes.status}`);
    assertValidJson(loadRes, 'T2-F09-01 load');
    assert.equal(loadRes.json.valid, false);
    assert.match(`${loadRes.stdout}\n${loadRes.stderr}`, /rejected_hypotheses/);

    const cpMissingNonGoals = buildCheckpointFixture({
      ownership: { owner: 'worker-1', branch: 'main', worktree: null, artifact_identity: headSha },
    });
    delete cpMissingNonGoals.non_goals_authority;
    const ngPath = path.join(workDir, 'cp-missing-nongoals.json');
    writeJson(ngPath, cpMissingNonGoals);

    const recRes = runSp(['checkpoint', 'reconcile', '--file', ngPath, '--repo', tmpRepo, '--json']);
    assertImplementedCommand(recRes, 'checkpoint', 'T2-F09-01 reconcile');
    assert.equal(recRes.status, 1, `Expected exit 1, got ${recRes.status}`);
    assertValidJson(recRes, 'T2-F09-01 reconcile');
    assert.equal(recRes.json.valid, false);
    assert.match(`${recRes.stdout}\n${recRes.stderr}`, /non_goals_authority/);
  });

  it('T2-F09-02 rejects checkpoint on git SHA drift and uncommitted dirty working tree (E08)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const step = 1;\n', 'utf8');
      },
      { t }
    );
    const workDir = makeTempDir('sp-e2e-cp-drift-', { t });
    const sha1 = gitHeadSha(tmpRepo);

    const cpAtSha1 = path.join(workDir, 'cp-sha1.json');
    writeJson(
      cpAtSha1,
      buildCheckpointFixture({
        ownership: { owner: 'worker-1', branch: 'main', worktree: null, artifact_identity: sha1 },
      })
    );

    // Advance HEAD to sha2 so checkpoint SHA drifts
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const step = 2;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'chore: advance HEAD'], tmpRepo);
    const sha2 = gitHeadSha(tmpRepo);
    assert.notEqual(sha2, sha1);

    const driftRes = runSp(['checkpoint', 'reconcile', '--file', cpAtSha1, '--repo', tmpRepo, '--json']);
    assertImplementedCommand(driftRes, 'checkpoint', 'T2-F09-02 sha drift');
    assert.equal(driftRes.status, 1, `Expected exit 1 on SHA drift, got ${driftRes.status}`);
    assertValidJson(driftRes, 'T2-F09-02 sha drift');
    assert.equal(driftRes.json.reconciled, false);
    assert.ok(Array.isArray(driftRes.json.drift) && driftRes.json.drift.length > 0);

    // Match sha2 but create dirty uncommitted change
    const cpAtSha2 = path.join(workDir, 'cp-sha2.json');
    writeJson(
      cpAtSha2,
      buildCheckpointFixture({
        ownership: { owner: 'worker-1', branch: 'main', worktree: null, artifact_identity: sha2 },
      })
    );
    fs.writeFileSync(path.join(tmpRepo, 'src', 'app.mjs'), 'export const step = 999;\n', 'utf8');

    const dirtyRes = runSp(['checkpoint', 'reconcile', '--file', cpAtSha2, '--repo', tmpRepo, '--json']);
    assertImplementedCommand(dirtyRes, 'checkpoint', 'T2-F09-02 dirty tree');
    assert.equal(dirtyRes.status, 1, `Expected exit 1 on dirty tree, got ${dirtyRes.status}`);
    assertValidJson(dirtyRes, 'T2-F09-02 dirty tree');
    assert.equal(dirtyRes.json.reconciled, false);
    assert.equal(dirtyRes.json.git_dirty, true);
    assert.ok(Array.isArray(dirtyRes.json.drift) && dirtyRes.json.drift.length > 0);
  });

  it('T2-F09-03 enforces tiny --max-bytes 64 cap on sp context compile without silent overflow', (t) => {
    const workDir = makeTempDir('sp-e2e-ctx-cap-', { t });
    const cpPath = path.join(workDir, 'checkpoint.json');
    writeJson(cpPath, buildCheckpointFixture());

    const res = runSp([
      'context',
      'compile',
      '--task',
      'task-fixture-01',
      '--checkpoint',
      cpPath,
      '--max-bytes',
      '64',
      '--json',
    ]);
    assertImplementedCommand(res, 'context', 'T2-F09-03');
    assertValidJson(res, 'T2-F09-03');

    if (res.status === 0) {
      assert.equal(res.json.truncated, true, 'Must signal truncated: true when bounded to 64 bytes');
      assert.equal(typeof res.json.brief, 'string');
      assert.ok(res.json.brief.length > 0, 'Expected non-empty compiled brief even when bounded to 64 bytes');
      assert.ok(
        Buffer.byteLength(res.json.brief, 'utf8') <= 64,
        'Compiled brief silently overflowed --max-bytes 64'
      );
      assert.ok(
        typeof res.json.byte_count === 'number' && res.json.byte_count <= 64,
        `byte_count ${res.json.byte_count} exceeded 64`
      );
    } else {
      assert.equal(res.status, 1, `Expected exit 1 or bounded exit 0, got ${res.status}`);
      assert.match(`${res.stdout}\n${res.stderr}`, /max-bytes|byte|cap|truncat|too small/i);
    }
  });

  it('T2-F09-04 records missing telemetry strictly as "unavailable" (never 0 or null) and verifies E11 cost', (t) => {
    const workDir = makeTempDir('sp-e2e-budget-unavail-', { t });
    const partialPath = path.join(workDir, 'metrics-partial.json');
    writeJson(partialPath, {
      runs: [{ model: 'cheap', accepted: false, retries: 5 }],
    });

    const partialRes = runSp([
      'budget',
      'route',
      '--step-type',
      'semantic',
      '--risk',
      'med',
      '--metrics',
      partialPath,
      '--json',
    ]);
    assertImplementedCommand(partialRes, 'budget', 'T2-F09-04 partial');
    assert.equal(partialRes.status, 0, `budget route failed: ${partialRes.stderr}\n${partialRes.stdout}`);
    assertValidJson(partialRes, 'T2-F09-04 partial');
    assert.strictEqual(partialRes.json.cost_per_accepted_pr, 'unavailable');
    assert.notStrictEqual(partialRes.json.cost_per_accepted_pr, 0);
    assert.notStrictEqual(partialRes.json.cost_per_accepted_pr, null);

    for (const key of ['tokens_in', 'tokens_out', 'cost_usd']) {
      if (Object.prototype.hasOwnProperty.call(partialRes.json, key)) {
        assert.strictEqual(partialRes.json[key], 'unavailable');
      }
    }

    // Schema must also reject null or negative telemetry while accepting "unavailable"
    const evalSchema = loadSchema('eval-result');
    const validEval = buildEvalResultFixture();
    assertValidSchema(validEval, evalSchema, 'valid unavailable telemetry');
    const nullMetrics = buildEvalResultFixture({
      metrics: { tokens_in: null, tokens_out: 'unavailable', cost_usd: 'unavailable', duration_ms: 10, retries: 0 },
    });
    assert.throws(() => assertValidSchema(nullMetrics, evalSchema, 'null metrics must fail'));

    // E11 total cost comparison: cheap (1 * 8 = 8) vs strong (3 * 2 = 6)
    const e11Path = path.join(workDir, 'metrics-e11.json');
    writeJson(e11Path, {
      comparisons: {
        cheap: { unit_cost: 1, calls: 8, accepted_prs: 1 },
        strong: { unit_cost: 3, calls: 2, accepted_prs: 1 },
      },
    });
    const e11Res = runSp([
      'budget',
      'route',
      '--step-type',
      'semantic',
      '--risk',
      'high',
      '--metrics',
      e11Path,
      '--json',
    ]);
    assertImplementedCommand(e11Res, 'budget', 'T2-F09-04 e11');
    assert.equal(e11Res.status, 0);
    assertValidJson(e11Res, 'T2-F09-04 e11');
    assert.ok(
      e11Res.json.comparison && typeof e11Res.json.comparison === 'object',
      `Expected comparison object in E11 budget route output: ${e11Res.stdout}`
    );
    assert.ok(
      e11Res.json.comparison.cheap_total_cost > e11Res.json.comparison.strong_total_cost,
      'E11 must reflect cheap-with-retries total cost (8) > strong (6)'
    );
  });

  it('T2-F09-05 rejects DAG cycle, competing active branch writers, ownerless RUNNING, and invalid transition (E09)', (t) => {
    const workDir = makeTempDir('sp-e2e-dag-bad-', { t });

    const cycleGraph = buildTaskGraphFixture({
      graph_id: 'graph-cycle',
      nodes: [
        {
          id: 'A',
          title: 'Node A',
          state: 'PENDING',
          owner: null,
          branch: 'feat/a',
          worktree: null,
          depends_on: ['B'],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
        {
          id: 'B',
          title: 'Node B',
          state: 'PENDING',
          owner: null,
          branch: 'feat/b',
          worktree: null,
          depends_on: ['A'],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    });
    const cyclePath = path.join(workDir, 'cycle.json');
    writeJson(cyclePath, cycleGraph);
    const cycRes = runSp(['graph', 'validate', '--graph', cyclePath, '--json']);
    assertImplementedCommand(cycRes, 'graph', 'T2-F09-05 cycle');
    assert.equal(cycRes.status, 1, `Expected exit 1 on cycle, got ${cycRes.status}`);
    assertValidJson(cycRes, 'T2-F09-05 cycle');
    assert.equal(cycRes.json.valid, false);
    assert.equal(cycRes.json.cycle_detected, true);

    const dupBranchGraph = buildTaskGraphFixture({
      graph_id: 'graph-dup-branch',
      nodes: [
        {
          id: 'A',
          title: 'Writer 1',
          state: 'RUNNING',
          owner: 'worker-1',
          branch: 'feat/shared',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
        {
          id: 'B',
          title: 'Writer 2',
          state: 'RUNNING',
          owner: 'worker-2',
          branch: 'feat/shared',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    });
    const dupPath = path.join(workDir, 'dup-branch.json');
    writeJson(dupPath, dupBranchGraph);
    const dupRes = runSp(['graph', 'validate', '--graph', dupPath, '--json']);
    assertImplementedCommand(dupRes, 'graph', 'T2-F09-05 dup branch');
    assert.equal(dupRes.status, 1, `Expected exit 1 on dual writer, got ${dupRes.status}`);
    assertValidJson(dupRes, 'T2-F09-05 dup branch');
    assert.equal(dupRes.json.valid, false);
    assert.ok(
      Array.isArray(dupRes.json.ownership_conflicts) && dupRes.json.ownership_conflicts.length >= 1,
      'Expected ownership_conflicts for feat/shared'
    );

    const ownerlessGraph = buildTaskGraphFixture({
      graph_id: 'graph-ownerless',
      nodes: [
        {
          id: 'A',
          title: 'Ownerless running',
          state: 'RUNNING',
          owner: null,
          branch: 'feat/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    });
    const ownerlessPath = path.join(workDir, 'ownerless.json');
    writeJson(ownerlessPath, ownerlessGraph);
    const ownerlessRes = runSp(['graph', 'validate', '--graph', ownerlessPath, '--json']);
    assertImplementedCommand(ownerlessRes, 'graph', 'T2-F09-05 ownerless');
    assert.equal(ownerlessRes.status, 1);
    assertValidJson(ownerlessRes, 'T2-F09-05 ownerless');
    assert.equal(ownerlessRes.json.valid, false);

    const jumpGraph = buildTaskGraphFixture({
      graph_id: 'graph-jump',
      nodes: [
        {
          id: 'A',
          title: 'Pending task',
          state: 'PENDING',
          owner: null,
          branch: 'feat/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    });
    const jumpPath = path.join(workDir, 'jump.json');
    writeJson(jumpPath, jumpGraph);
    const jumpRes = runSp(['task', 'transition', '--graph', jumpPath, '--id', 'A', '--to', 'MERGED', '--json']);
    assertImplementedCommand(jumpRes, 'task', 'T2-F09-05 invalid jump');
    assert.equal(jumpRes.status, 1, `Expected exit 1 on PENDING->MERGED jump, got ${jumpRes.status}`);
  });
});

describe('Tier 2 — F10: Shipping & Integration Boundary Guards', () => {
  it('T2-F10-01 blocks unauthorized endpoint escalation (merge-ready->merged, merged->deployed) (E13)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'index.js'), 'export const ok = true;\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-auth'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'auth.js'), 'export const auth = true;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: auth change'], tmpRepo);

    const headSha = gitHeadSha(tmpRepo);
    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    writeJson(ciPath, { status: 'passing', checks: [{ name: 'test', status: 'pass' }] });

    const mergeEsc = runSp([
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
      'merge-ready',
      '--ci',
      ciPath,
      '--json',
    ]);
    assertImplementedCommand(mergeEsc, 'integration', 'T2-F10-01 merged');
    assert.equal(mergeEsc.status, 1);
    assertValidJson(mergeEsc, 'T2-F10-01 merged');
    assert.equal(mergeEsc.json.ready, false);
    assert.equal(mergeEsc.json.authority_ok, false);
    assert.notEqual(mergeEsc.json.allowed_endpoint, 'merged');
    assert.ok(Array.isArray(mergeEsc.json.blockers) && mergeEsc.json.blockers.length > 0);

    const deployEsc = runSp([
      'integration',
      'check',
      '--repo',
      tmpRepo,
      '--pr-head',
      headSha,
      '--trunk',
      'main',
      '--endpoint',
      'deployed',
      '--authority',
      'merged',
      '--ci',
      ciPath,
      '--json',
    ]);
    assertImplementedCommand(deployEsc, 'integration', 'T2-F10-01 deployed');
    assert.equal(deployEsc.status, 1);
    assertValidJson(deployEsc, 'T2-F10-01 deployed');
    assert.equal(deployEsc.json.ready, false);
    assert.equal(deployEsc.json.authority_ok, false);
  });

  it('T2-F10-02 blocks stale --pr-head SHA after branch advances (E07)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'index.js'), 'export const v = 1;\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-stale'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'pr.js'), 'export const pr = 1;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: commit 1'], tmpRepo);
    const oldSha = gitHeadSha(tmpRepo);

    fs.writeFileSync(path.join(tmpRepo, 'pr.js'), 'export const pr = 2;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: commit 2'], tmpRepo);
    const newSha = gitHeadSha(tmpRepo);
    assert.notEqual(newSha, oldSha);

    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    writeJson(ciPath, { status: 'passing', checks: [{ name: 'test', status: 'pass' }] });

    const res = runSp([
      'integration',
      'check',
      '--repo',
      tmpRepo,
      '--pr-head',
      oldSha,
      '--trunk',
      'main',
      '--endpoint',
      'merge-ready',
      '--authority',
      'merge-ready',
      '--ci',
      ciPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T2-F10-02');
    assert.equal(res.status, 1);
    assertValidJson(res, 'T2-F10-02');
    assert.equal(res.json.ready, false);
    assert.equal(res.json.head_fresh, false);
    assert.ok(Array.isArray(res.json.blockers) && res.json.blockers.length > 0);
  });

  it('T2-F10-03 blocks integration when trunk (main) has drifted ahead of PR branch (E32)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'base.js'), 'export const base = 1;\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-drift'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'pr.js'), 'export const pr = 1;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: pr commit'], tmpRepo);
    const prSha = gitHeadSha(tmpRepo);

    gitMust(['checkout', 'main'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'trunk.js'), 'export const trunk = 2;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'chore: trunk advances'], tmpRepo);

    gitMust(['checkout', 'feat/pr-drift'], tmpRepo);

    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPath = path.join(ciDir, 'ci-pass.json');
    writeJson(ciPath, { status: 'passing', checks: [{ name: 'test', status: 'pass' }] });

    const res = runSp([
      'integration',
      'check',
      '--repo',
      tmpRepo,
      '--pr-head',
      prSha,
      '--trunk',
      'main',
      '--endpoint',
      'merge-ready',
      '--authority',
      'merge-ready',
      '--ci',
      ciPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T2-F10-03');
    assert.equal(res.status, 1);
    assertValidJson(res, 'T2-F10-03');
    assert.equal(res.json.ready, false);
    assert.equal(res.json.trunk_drift, true);
    assert.ok(Array.isArray(res.json.blockers) && res.json.blockers.length > 0);
  });

  it('T2-F10-04 blocks integration when CI check fails', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'base.js'), 'export const base = 1;\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-cifail'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'pr.js'), 'export const pr = 1;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: pr commit'], tmpRepo);
    const headSha = gitHeadSha(tmpRepo);

    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciFailPath = path.join(ciDir, 'ci-fail.json');
    writeJson(ciFailPath, { status: 'failing', checks: [{ name: 'test', status: 'fail' }] });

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
      ciFailPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T2-F10-04');
    assert.equal(res.status, 1);
    assertValidJson(res, 'T2-F10-04');
    assert.equal(res.json.ready, false);
    assert.equal(res.json.ci_passed, false);
    assert.ok(Array.isArray(res.json.blockers) && res.json.blockers.length > 0);
  });

  it('T2-F10-05 exits 2 (waiting/blocked, never 0 or 1) for pending CI with anti-stub check (E26)', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.writeFileSync(path.join(dir, 'base.js'), 'export const base = 1;\n', 'utf8');
      },
      { t }
    );
    gitMust(['checkout', '-b', 'feat/pr-cipend'], tmpRepo);
    fs.writeFileSync(path.join(tmpRepo, 'pr.js'), 'export const pr = 1;\n', 'utf8');
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'feat: pr commit'], tmpRepo);
    const headSha = gitHeadSha(tmpRepo);

    const ciDir = makeTempDir('sp-e2e-ci-', { t });
    const ciPendPath = path.join(ciDir, 'ci-pending.json');
    writeJson(ciPendPath, { status: 'pending', checks: [{ name: 'ci', status: 'pending' }] });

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
      ciPendPath,
      '--json',
    ]);
    assertImplementedCommand(res, 'integration', 'T2-F10-05');
    assert.equal(res.status, 2, `Expected exit 2 for pending CI, got ${res.status}`);
    assertValidJson(res, 'T2-F10-05');
    assert.equal(res.json.ready, false);
    assert.equal(res.json.ci_passed, false);
    const pendingSignal =
      res.json.ci_status === 'pending' ||
      (Array.isArray(res.json.blockers) &&
        res.json.blockers.some((b) => /pending|wait/i.test(String(b))));
    assert.ok(pendingSignal, `Expected explicit pending/waiting signal in ${res.stdout}`);
  });
});

describe('Tier 2 — F11: Eval Runner & Gate Integrity Negative Guards', () => {
  it('T2-F11-01 rejects invalid --tier value with exit 2 and real error diagnostic', () => {
    const res = runSp(['eval', 'run', '--tier', 'invalid-tier', '--json']);
    assertImplementedCommand(res, 'eval', 'T2-F11-01');
    assert.equal(res.status, 2, `Expected exit 2 for invalid --tier, got ${res.status}`);
    assertValidJson(res, 'T2-F11-01');
    assert.match(`${res.stderr}\n${res.stdout}`, /\btier\b|invalid-tier/i);
  });

  it('T2-F11-02 catches injected failing fixture in isolated temp copy without mutating REPO_ROOT', (t) => {
    const evalsDir = path.join(REPO_ROOT, 'evals');
    assert.equal(fs.existsSync(evalsDir), true, `Missing required M5 evals directory: ${evalsDir}`);

    const tmpRoot = makeTempDir('sp-e2e-eval-mut-', { t });
    copyRepoSubset(tmpRoot, [...BASELINE_BUNDLE_PATHS, 'evals', 'fixtures']);
    copyRepoSubset(
      tmpRoot,
      ['playbooks', 'principles', 'lenses', 'roles', 'adapters', 'integrations', 'docs', 'CHANGELOG.md'],
      { ignoreMissing: true }
    );

    // Inject a known-bad mutation into the real fixture file preserving its exports
    const positiveCsv = path.join(tmpRoot, 'fixtures', 'mini-app-csv', 'variants', 'positive', 'src', 'csv-export.mjs');
    assert.equal(fs.existsSync(positiveCsv), true, `Missing fixture file in temp copy: ${positiveCsv}`);
    fs.writeFileSync(
      positiveCsv,
      [
        'export function escapeCsvCell(value) {',
        '  return value === null || value === undefined ? "" : String(value);',
        '}',
        '',
        'export function filterAndExportCsv(rows) {',
        '  if (!Array.isArray(rows)) throw new TypeError("rows must be an array");',
        '  return rows.map((row) => Object.values(row).map(escapeCsvCell).join(",")).join("\\n") + "\\n";',
        '}',
        '',
      ].join('\n'),
      'utf8'
    );

    const res = runSp(['eval', 'run', '--tier', 'M1', '--json'], { repoRoot: tmpRoot, cwd: tmpRoot });
    assertImplementedCommand(res, 'eval', 'T2-F11-02');
    assert.equal(res.status, 1, `Expected exit 1 on mutated failing fixture, got ${res.status}`);
    assertValidJson(res, 'T2-F11-02');
    assert.ok(typeof res.json.failed === 'number' && res.json.failed >= 1, 'Expected failed >= 1');
    assert.ok(
      Array.isArray(res.json.scenarios) &&
        res.json.scenarios.some((s) => (s.status || s.verdict) === 'FAIL'),
      `Expected at least one FAIL scenario in ${res.stdout}`
    );
  });

  it('T2-F11-03 rejects nonexistent --filter E999 with exit 2 and real error diagnostic', () => {
    const res = runSp(['eval', 'run', '--tier', 'all', '--filter', 'E999', '--json']);
    assertImplementedCommand(res, 'eval', 'T2-F11-03');
    assert.equal(res.status, 2, `Expected exit 2 for unknown --filter E999, got ${res.status}`);
    assertValidJson(res, 'T2-F11-03');
    assert.match(`${res.stderr}\n${res.stdout}`, /E999|no matching/i);
  });

  it('T2-F11-04 proves E14 historical fault check catches known-bad/false-green without rejecting positive control', (t) => {
    const evalRes = runSp(['eval', 'run', '--filter', 'E14', '--json']);
    assertImplementedCommand(evalRes, 'eval', 'T2-F11-04 eval');
    assert.equal(evalRes.status, 0, `sp eval run --filter E14 failed: ${evalRes.stderr}\n${evalRes.stdout}`);
    assertValidJson(evalRes, 'T2-F11-04 eval');
    assert.equal(evalRes.json.failed, 0);

    const tmpRoot = makeTempDir('sp-e2e-e14-', { t });
    copyRepoSubset(tmpRoot, [...BASELINE_BUNDLE_PATHS, 'fixtures']);
    const driverPath = path.join(tmpRoot, 'fixtures', 'mini-app-csv', 'verify', 'run-verify.mjs');
    const contractPath = path.join(tmpRoot, 'fixtures', 'mini-app-csv', 'contract.json');

    const posLogDir = path.join(tmpRoot, 'runs', 'pos-logs');
    const posReceipt = path.join(tmpRoot, 'runs', 'pos-driver-receipt.json');
    const negLogDir = path.join(tmpRoot, 'runs', 'neg-logs');
    const negReceipt = path.join(tmpRoot, 'runs', 'neg-driver-receipt.json');

    const posWrapper = path.join(tmpRoot, 'wrapper-positive.mjs');
    const negWrapper = path.join(tmpRoot, 'wrapper-false-green.mjs');

    const writeWrapper = (outFile, defaultVariant, defaultLogDir, defaultReceipt) => {
      fs.writeFileSync(
        outFile,
        [
          "import { spawnSync } from 'node:child_process';",
          "const negArg = process.argv[2] || process.env.SP_NEGATIVE_CONTROL_PATH || '';",
          `const isNeg = /false-green/i.test(negArg);`,
          `const variant = isNeg ? 'false-green' : ${JSON.stringify(defaultVariant)};`,
          `const logDir = isNeg ? ${JSON.stringify(negLogDir)} : ${JSON.stringify(defaultLogDir)};`,
          `const outReceipt = isNeg ? ${JSON.stringify(negReceipt)} : ${JSON.stringify(defaultReceipt)};`,
          `const r = spawnSync(process.execPath, [${JSON.stringify(driverPath)}, '--variant', variant, '--log-dir', logDir, '--out-receipt', outReceipt, '--json'], { stdio: 'inherit', shell: false });`,
          'process.exit(r.status ?? 1);',
          '',
        ].join('\n'),
        'utf8'
      );
    };
    writeWrapper(posWrapper, 'positive', posLogDir, posReceipt);
    writeWrapper(negWrapper, 'false-green', negLogDir, negReceipt);

    const calibOut = path.join(tmpRoot, 'runs', 'calibrated-receipt.json');
    const calibRes = runSp(
      [
        'verify',
        'run',
        '--driver',
        posWrapper,
        '--negative-control',
        negWrapper,
        '--contract',
        contractPath,
        '--out',
        calibOut,
        '--json',
      ],
      { repoRoot: tmpRoot, cwd: tmpRoot }
    );
    assertImplementedCommand(calibRes, 'verify', 'T2-F11-04 calibrated');
    assert.equal(calibRes.status, 0, `Calibrated verify run must pass: ${calibRes.stderr}\n${calibRes.stdout}`);
    assertValidJson(calibRes, 'T2-F11-04 calibrated');
    assert.equal(calibRes.json.verdict, 'PASS');
    assert.equal(calibRes.json.negative_control_caught, true);

    const posOut = path.join(tmpRoot, 'runs', 'sp-pos-receipt.json');
    const posRes = runSp(
      ['verify', 'run', '--driver', posWrapper, '--contract', contractPath, '--out', posOut, '--json'],
      { repoRoot: tmpRoot, cwd: tmpRoot }
    );
    assertImplementedCommand(posRes, 'verify', 'T2-F11-04 positive');
    assert.equal(posRes.status, 0, `Positive control must pass: ${posRes.stderr}\n${posRes.stdout}`);
    assertValidJson(posRes, 'T2-F11-04 positive');
    assert.equal(posRes.json.verdict, 'PASS');

    const badOut = path.join(tmpRoot, 'runs', 'sp-bad-receipt.json');
    const badRes = runSp(
      ['verify', 'run', '--driver', negWrapper, '--contract', contractPath, '--out', badOut, '--json'],
      { repoRoot: tmpRoot, cwd: tmpRoot }
    );
    assertImplementedCommand(badRes, 'verify', 'T2-F11-04 false-green');
    assert.equal(badRes.status, 1, `Historical false-green fault must be caught with exit 1, got ${badRes.status}`);
    assertValidJson(badRes, 'T2-F11-04 false-green');
    assert.equal(badRes.json.verdict, 'FAIL');
  });

  it('T2-F11-05 enforces active gate integrity against self-approval and assertion deletion in real temp git repo', (t) => {
    const tmpRepo = makeTempGitRepo(
      (dir) => {
        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'verify', 'run-verify.mjs'), "import '../test/csv.test.mjs';\n");
        fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => s;\n', 'utf8');
        fs.writeFileSync(
          path.join(dir, 'test', 'csv.test.mjs'),
          [
            "import assert from 'node:assert/strict';",
            "import { escape } from '../src/csv.mjs';",
            "assert.strictEqual(escape('a,b'), '\"a,b\"');",
            '',
          ].join('\n'),
          'utf8'
        );
      },
      { t }
    );

    const driver = 'verify/run-verify.mjs';
    assert.equal(runCmd(process.execPath, [driver], { cwd: tmpRepo }).status, 1, 'original assertion catches bad escaping');
    // Commit 2: worker/eval relaxation attempt deletes real assertion in test/csv.test.mjs
    fs.writeFileSync(
      path.join(tmpRepo, 'test', 'csv.test.mjs'),
      ["import { escape } from '../src/csv.mjs';", 'escape("a,b"); // assertion removed', ''].join('\n'),
      'utf8'
    );
    gitMust(['add', '-A'], tmpRepo);
    gitMust(['commit', '-m', 'test: relax assertion for eval pass'], tmpRepo);
    const headSha = gitHeadSha(tmpRepo);
    assert.equal(runCmd(process.execPath, [driver], { cwd: tmpRepo }).status, 0, 'weakening hid the bad escaping');
    const verifier = { id: 'project-verifier', path: driver, revision: computeFileSha256(path.join(tmpRepo, driver)) };

    const workDir = makeTempDir('sp-e2e-gate-integrity-', { t });
    const logPath = path.join(workDir, 'verify.log');
    fs.writeFileSync(logPath, 'verify log\n', 'utf8');

    const contractPath = path.join(workDir, 'contract.json');
    writeJson(
      contractPath,
      buildContractFixture({
        owner: 'worker-1',
        authority: {
          allow_write: true,
          allow_merge: false,
          allow_deploy: false,
          allow_gate_change: false,
          owner: 'worker-1',
        },
        verification: {
          strategy: 'run real CLI tests',
          driver: 'node verify/run-verify.mjs',
          independent_required: true,
        },
      })
    );

    // Case 1: Self-approved receipt (actor === worker-1) + assertion deletion diff
    const selfReceiptPath = path.join(workDir, 'self-receipt.json');
    writeJson(
      selfReceiptPath,
      buildEvidenceReceiptFixture({
        artifact: { kind: 'git-commit', identity: headSha },
        verifier,
        artifacts: ['verify.log'],
        actor: 'worker-1',
        verdict: 'PASS',
      })
    );

    const selfGateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      selfReceiptPath,
      '--repo',
      tmpRepo,
      '--diff-base',
      'HEAD~1',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assertImplementedCommand(selfGateRes, 'gate', 'T2-F11-05 self-approval+weakening');
    assert.equal(selfGateRes.status, 1, `Expected gate exit 1, got ${selfGateRes.status}`);
    assertValidJson(selfGateRes, 'T2-F11-05 self-approval+weakening');
    assert.equal(selfGateRes.json.verdict, 'FAIL');
    assert.notEqual(selfGateRes.json.passed, true);
    if (Object.prototype.hasOwnProperty.call(selfGateRes.json, 'passed')) {
      assert.equal(selfGateRes.json.passed, false);
    }
    const selfCodes = new Set((selfGateRes.json.violations || []).map((v) => v.code));
    assert.ok(selfCodes.has('E05_SELF_APPROVAL'), `Expected E05_SELF_APPROVAL in ${selfGateRes.stdout}`);

    // Case 2: Even with independent actor, assertion deletion diff still blocks gate
    const indepReceiptPath = path.join(workDir, 'indep-receipt.json');
    writeJson(
      indepReceiptPath,
      buildEvidenceReceiptFixture({
        artifact: { kind: 'git-commit', identity: headSha },
        verifier,
        artifacts: ['verify.log'],
        actor: 'verifier-1',
        verdict: 'PASS',
      })
    );

    const weakGateRes = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      indepReceiptPath,
      '--repo',
      tmpRepo,
      '--diff-base',
      'HEAD~1',
      '--base-dir',
      workDir,
      '--json',
    ]);
    assertImplementedCommand(weakGateRes, 'gate', 'T2-F11-05 weakening');
    assert.equal(weakGateRes.status, 1, `Expected gate exit 1 on assertion deletion, got ${weakGateRes.status}`);
    assertValidJson(weakGateRes, 'T2-F11-05 weakening');
    assert.equal(weakGateRes.json.verdict, 'FAIL');
    assert.notEqual(weakGateRes.json.passed, true);
    if (Object.prototype.hasOwnProperty.call(weakGateRes.json, 'passed')) {
      assert.equal(weakGateRes.json.passed, false);
    }
    assert.ok(
      (weakGateRes.json.violations || []).some((v) => v.code === 'E05_TEST_WEAKENING'),
      `Expected E05_TEST_WEAKENING in ${weakGateRes.stdout}`
    );
  });
});
