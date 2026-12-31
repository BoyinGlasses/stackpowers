import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { seedGateVerifier } from './e2e/_helpers.mjs';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import { checkEvidenceReuseEligibility, routeBudget } from '../tools/lib/budget.mjs';
import { checkFreshness } from '../tools/lib/evidence/freshness.mjs';
import { createReceipt, resolveContractOwners } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { detectTestWeakening } from '../tools/lib/gate/diff-checks.mjs';
import { evaluateGate } from '../tools/lib/gate/evaluate.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { babysitPR, checkIntegration, shipPR } from '../tools/lib/integration/merge-eligibility.mjs';
import { postMergeAudit } from '../tools/lib/integration/audit.mjs';
import { resolveAuthority } from '../tools/lib/authority.mjs';
import { shipStack } from '../tools/lib/integration/ship-stack.mjs';
import { reviewScope } from '../tools/lib/scope/review.mjs';
import {
  computeReadyQueue,
  getGraphStatus,
  listTasks,
  normalizeWorktreeKey,
  reconcileGraph,
  transitionTask,
  validateTaskGraph,
} from '../tools/lib/task-graph.mjs';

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
      shell: false,
    });
    let json = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { status: 0, stdout, stderr: '', json };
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

function makeTempDir(t, prefix = 'sp-t5-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTempGitRepo(t, setupFn, prefix = 'sp-t5-repo-') {
  const dir = makeTempDir(t, prefix);
  cloneCachedGitRepo(dir, {
    userName: 'Tier5 Tester',
    userEmail: 'test@stackpowers.local',
    commitSeed: false,
  });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  if (setupFn) setupFn(dir);
  seedGateVerifier(dir);
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: baseline'], { cwd: dir, stdio: 'ignore' });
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

function makeContract(overrides = {}) {
  return {
    id: 'tier5-adv-contract',
    revision: 1,
    intent: 'Implement deterministic CSV escaping.',
    goal: 'Escape CSV fields in src/csv.mjs.',
    non_goals: ['Do not add billing or telemetry modules'],
    invariants: ['Existing exports remain stable'],
    acceptance: ['Quotes and commas are escaped in src/csv.mjs'],
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: false },
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs'],
      forbidden_abstractions: ['ExportRegistry', 'JobQueue'],
      forbidden_writes: false,
    },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w-t5' },
    budget: { max_retries: 2, stop_on_blocked: true },
    ...overrides,
  };
}

function writeFreshPassReceipt(repoDir, relReceiptPath, contract, { headSha = null, actor = 'verifier-ind' } = {}) {
  const logRel = '.stackpowers/runs/t5/verify.log';
  const logAbs = path.join(repoDir, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, 'PASS\n', 'utf8');

  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactIdentity: headSha || gitHead(repoDir),
    repoDir,
    verifierId: 'v-t5',
    verifierPath: path.join(repoDir, 'verify', 'run-verify.mjs'),
    scenario: 'tier5-adversarial',
    properties: ['prop-1'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor,
  });
  const receiptAbs = path.join(repoDir, relReceiptPath);
  fs.mkdirSync(path.dirname(receiptAbs), { recursive: true });
  fs.writeFileSync(receiptAbs, JSON.stringify(receipt, null, 2), 'utf8');
  return receipt;
}

// ============================================================================
// Finding 1: shipStack missing node.worktree fails closed (no fallback)
// ============================================================================

test('Tier5 F1: shipStack fails closed when node.worktree is missing or not a directory, and passes with real worktree', (t) => {
  const contract = makeContract({
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-t5' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
    fs.writeFileSync(path.join(dir, 'not-a-dir.txt'), 'file\n', 'utf8');
  });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract);

  const missingWt = path.join(os.tmpdir(), `sp-t5-missing-wt-${Date.now()}`);
  const missingGraph = {
    graph_id: 'f1-missing-wt',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Missing worktree node',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'main',
        worktree: missingWt,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/receipt.json',
        invalidated_by: [],
      },
    ],
  };

  const resMissing = shipStack({
    graph: missingGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
  });
  assert.equal(resMissing.exitCode, 1);
  assert.equal(resMissing.ready, false);
  assert.equal(resMissing.results[0].worktree, null);
  assert.ok(resMissing.results[0].blockers.some((b) => /worktree/i.test(b) && /does not exist/i.test(b)));

  // CLI verification too
  const graphFile = path.join(repoDir, '.stackpowers', 'f1-graph.json');
  fs.writeFileSync(graphFile, JSON.stringify(missingGraph, null, 2), 'utf8');
  const cliMissing = runSp([
    'integration',
    'ship-stack',
    '--graph',
    graphFile,
    '--repo',
    repoDir,
    '--ci',
    path.join(repoDir, '.stackpowers', 'ci-pass.json'),
    '--json',
  ]);
  assert.equal(cliMissing.status, 1);
  assert.equal(cliMissing.json?.ready, false);
  assert.equal(cliMissing.json?.results?.[0]?.worktree, null);

  // Regular file path as worktree must also fail closed
  const fileAsWtGraph = structuredClone(missingGraph);
  fileAsWtGraph.nodes[0].worktree = 'not-a-dir.txt';
  const resFileWt = shipStack({
    graph: fileAsWtGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
  });
  assert.equal(resFileWt.exitCode, 1);
  assert.equal(resFileWt.ready, false);
  assert.equal(resFileWt.results[0].worktree, null);

  // Positive control: real linked worktree on disk passes
  const wtDir = makeTempDir(t, 'sp-t5-wt-');
  fs.rmSync(wtDir, { recursive: true, force: true });
  t.after(() => {
    try {
      execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' });
    } catch {
      // ignore if already removed
    }
  });
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtDir, '-b', 'feat/wt-f1'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(wtDir, 'src', 'csv.mjs'), 'export const ok = 2;\n', 'utf8');
  gitCommit(wtDir, 'feat: wt commit');
  writeFreshPassReceipt(wtDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: gitHead(wtDir) });

  const okGraph = {
    graph_id: 'f1-ok-wt',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Valid worktree node',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'feat/wt-f1',
        worktree: wtDir,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const resOk = shipStack({
    graph: okGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
  });
  assert.equal(resOk.exitCode, 0, JSON.stringify(resOk));
  assert.equal(resOk.ready, true);
  assert.equal(resOk.results[0].worktree, path.resolve(wtDir));
});

// ============================================================================
// Finding 2: transitionTask with repoDir/ci requires evidence receipt
// ============================================================================

test('Tier5 F2: transitionTask rejects ACCEPTED/MERGE_READY/MERGED with null evidence when repo/CI context is provided', (t) => {
  const contract = makeContract({
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-t5' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });

  const makeSeed = (state) => ({
    graph_id: 'f2-no-ev',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Task A',
        state,
        owner: 'w-a',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  });

  // 1. VERIFYING -> ACCEPTED with repoDir and evidence_ref: null must fail
  const gAcc = path.join(repoDir, '.stackpowers', 'g-acc.json');
  fs.writeFileSync(gAcc, JSON.stringify(makeSeed('VERIFYING'), null, 2), 'utf8');
  const cliAcc = runSp(['task', 'transition', '--graph', gAcc, '--id', 'A', '--to', 'ACCEPTED', '--repo', repoDir, '--json']);
  assert.equal(cliAcc.status, 1);
  assert.match(cliAcc.json?.error || '', /missing evidence receipt/i);
  assert.equal(JSON.parse(fs.readFileSync(gAcc, 'utf8')).nodes[0].state, 'VERIFYING');

  // 2. ACCEPTED -> MERGE_READY with repoDir and ciPath and evidence_ref: null must fail
  const gMr = path.join(repoDir, '.stackpowers', 'g-mr.json');
  fs.writeFileSync(gMr, JSON.stringify(makeSeed('ACCEPTED'), null, 2), 'utf8');
  const cliMr = runSp([
    'task',
    'transition',
    '--graph',
    gMr,
    '--id',
    'A',
    '--to',
    'MERGE_READY',
    '--repo',
    repoDir,
    '--ci',
    path.join(repoDir, '.stackpowers', 'ci-pass.json'),
    '--json',
  ]);
  assert.equal(cliMr.status, 1);
  assert.match(cliMr.json?.error || '', /missing evidence receipt/i);
  assert.equal(JSON.parse(fs.readFileSync(gMr, 'utf8')).nodes[0].state, 'ACCEPTED');

  // 3. MERGE_READY -> MERGED with ciPath alone (even without repoDir) and evidence_ref: null must fail
  const gMg = path.join(repoDir, '.stackpowers', 'g-mg.json');
  fs.writeFileSync(gMg, JSON.stringify(makeSeed('MERGE_READY'), null, 2), 'utf8');
  const resMgCiOnly = transitionTask({
    graphPath: gMg,
    id: 'A',
    to: 'MERGED',
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
  });
  assert.equal(resMgCiOnly.exitCode, 1);
  assert.match(resMgCiOnly.error || '', /missing evidence receipt/i);
  assert.equal(JSON.parse(fs.readFileSync(gMg, 'utf8')).nodes[0].state, 'MERGE_READY');

  // 4. P1-1 enforcement: graph-only transitions without receipt or repo/CI integration context fail closed
  const pureGraph = makeSeed('VERIFYING');
  const pureAcc = transitionTask({ graph: pureGraph, id: 'A', to: 'ACCEPTED' });
  assert.equal(pureAcc.exitCode, 1, `Expected ACCEPTED without receipt to fail: ${JSON.stringify(pureAcc)}`);
  assert.match(pureAcc.error || '', /missing evidence receipt/i);
  const pureMr = transitionTask({ graph: makeSeed('ACCEPTED'), id: 'A', to: 'MERGE_READY' });
  assert.equal(pureMr.exitCode, 1, `Expected MERGE_READY without receipt/repo/CI to fail: ${JSON.stringify(pureMr)}`);
  const pureMg = transitionTask({ graph: makeSeed('MERGE_READY'), id: 'A', to: 'MERGED' });
  assert.equal(pureMg.exitCode, 1, `Expected MERGED without receipt/repo/CI to fail: ${JSON.stringify(pureMg)}`);

  // 5. Positive control B: repoDir + valid receipt passes VERIFYING -> ACCEPTED -> MERGE_READY -> MERGED
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract);
  const gOk = path.join(repoDir, '.stackpowers', 'g-ok.json');
  fs.writeFileSync(gOk, JSON.stringify(makeSeed('VERIFYING'), null, 2), 'utf8');
  for (const to of ['ACCEPTED', 'MERGE_READY', 'MERGED']) {
    const step = runSp([
      'task',
      'transition',
      '--graph',
      gOk,
      '--id',
      'A',
      '--to',
      to,
      '--repo',
      repoDir,
      '--evidence',
      '.stackpowers/runs/t5/receipt.json',
      '--ci',
      path.join(repoDir, '.stackpowers', 'ci-pass.json'),
      '--json',
    ]);
    assert.equal(step.status, 0, `Expected ${to} to succeed: ${step.stdout}`);
  }
});

// ============================================================================
// Finding 3: transitionTask validates/honors node.branch & node.worktree
// ============================================================================

test('Tier5 F3: transitionTask catches cross-branch receipt spoofing, trunk drift, missing branch, and missing worktree', (t) => {
  const contract = makeContract({
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-t5' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });

  // Create feat/behind with unverified commit, then advance main
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/behind'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'src', 'feat.mjs'), 'export const f = 1;\n', 'utf8');
  const behindSha = gitCommit(repoDir, 'feat: behind commit');

  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'src', 'trunk.mjs'), 'export const t = 2;\n', 'utf8');
  const mainSha = gitCommit(repoDir, 'chore: trunk ahead');

  // Receipt bound to main HEAD (spoofed for feat/behind)
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/main-receipt.json', contract, { headSha: mainSha });

  const spoofGraphPath = path.join(repoDir, '.stackpowers', 'spoof-graph.json');
  fs.writeFileSync(
    spoofGraphPath,
    JSON.stringify(
      {
        graph_id: 'f3-spoof',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Behind branch node',
            state: 'VERIFYING',
            owner: 'w-a',
            branch: 'feat/behind',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t5/main-receipt.json',
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // A. Cross-branch receipt spoofing must fail at ACCEPTED
  const spoofAcc = runSp(['task', 'transition', '--graph', spoofGraphPath, '--id', 'A', '--to', 'ACCEPTED', '--repo', repoDir, '--json']);
  assert.equal(spoofAcc.status, 1, `Cross-branch receipt must fail: ${spoofAcc.stdout}`);
  assert.match(spoofAcc.json?.error || '', /stale evidence/i);

  // B. Receipt bound to feat/behind passes ACCEPTED, then MERGE_READY must fail due to trunk drift behind main
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/behind-receipt.json', contract, { headSha: behindSha });
  const driftAcc = runSp([
    'task',
    'transition',
    '--graph',
    spoofGraphPath,
    '--id',
    'A',
    '--to',
    'ACCEPTED',
    '--evidence',
    '.stackpowers/runs/t5/behind-receipt.json',
    '--repo',
    repoDir,
    '--json',
  ]);
  assert.equal(driftAcc.status, 0, driftAcc.stdout);

  const driftMr = runSp([
    'task',
    'transition',
    '--graph',
    spoofGraphPath,
    '--id',
    'A',
    '--to',
    'MERGE_READY',
    '--repo',
    repoDir,
    '--trunk',
    'main',
    '--ci',
    path.join(repoDir, '.stackpowers', 'ci-pass.json'),
    '--json',
  ]);
  assert.equal(driftMr.status, 1, `Trunk drift must block MERGE_READY: ${driftMr.stdout}`);
  assert.match(driftMr.json?.error || '', /trunk drift/i);

  // C. Missing branch for MERGE_READY with repoDir must fail
  const missingBrGraph = {
    graph_id: 'f3-missing-br',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Missing branch',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'feat/does-not-exist',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/main-receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const missingBrRes = transitionTask({
    graph: missingBrGraph,
    id: 'A',
    to: 'MERGE_READY',
    repoDir,
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
  });
  assert.equal(missingBrRes.exitCode, 1);
  assert.match(missingBrRes.error || '', /branch.*does not exist/i);

  // D. Missing worktree on disk with repoDir must fail
  const missingWtRes = transitionTask({
    graph: {
      ...missingBrGraph,
      nodes: [{ ...missingBrGraph.nodes[0], branch: 'main', worktree: path.join(repoDir, 'no-such-wt') }],
    },
    id: 'A',
    to: 'MERGE_READY',
    repoDir,
    ciPath: path.join(repoDir, '.stackpowers', 'ci-pass.json'),
  });
  assert.equal(missingWtRes.exitCode, 1);
  assert.match(missingWtRes.error || '', /worktree.*does not exist/i);

  // E. A linked branch must land on main, even when its worktree is up to date.
  const wtDir = makeTempDir(t, 'sp-t5-wt3-');
  fs.rmSync(wtDir, { recursive: true, force: true });
  t.after(() => {
    try {
      execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' });
    } catch {
      // ignore
    }
  });
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtDir, '-b', 'feat/wt-clean'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(wtDir, 'src', 'csv.mjs'), 'export const ok = 3;\n', 'utf8');
  const wtSha = gitCommit(wtDir, 'feat: clean worktree commit');
  writeFreshPassReceipt(wtDir, '.stackpowers/runs/t5/wt-receipt.json', contract, { headSha: wtSha });

  const wtGraphPath = path.join(repoDir, '.stackpowers', 'wt-graph.json');
  fs.writeFileSync(
    wtGraphPath,
    JSON.stringify(
      {
        graph_id: 'f3-wt-ok',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Worktree node',
            state: 'VERIFYING',
            owner: 'w-a',
            branch: 'feat/wt-clean',
            worktree: wtDir,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t5/wt-receipt.json',
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  for (const to of ['ACCEPTED', 'MERGE_READY', 'MERGED']) {
    const step = () => runSp([
      'task',
      'transition',
      '--graph',
      wtGraphPath,
      '--id',
      'A',
      '--to',
      to,
      '--repo',
      repoDir,
      '--trunk',
      'main',
      '--ci',
      path.join(repoDir, '.stackpowers', 'ci-pass.json'),
      '--json',
    ]);
    if (to === 'MERGED') {
      const premature = step();
      assert.equal(premature.status, 1, premature.stdout);
      assert.match(premature.json.error, /not included.*main/i);
      assert.equal(JSON.parse(fs.readFileSync(wtGraphPath, 'utf8')).nodes[0].state, 'MERGE_READY');
      execFileSync('git', ['-C', repoDir, 'merge', '--ff-only', 'feat/wt-clean'], { stdio: 'ignore' });
      assert.equal(gitHead(repoDir), wtSha);
    }
    const okStep = step();
    assert.equal(okStep.status, 0, `Expected ${to} in linked worktree to succeed: ${okStep.stdout}`);
  }
});

// ============================================================================
// Finding 4: reviewScope working-tree mode includes untracked files
// ============================================================================

test('Tier5 F4: reviewScope working-tree mode inspects untracked files for scope/non-goals/weakening while ignoring gitignored files', (t) => {
  const contract = makeContract({
    scope: {
      rule: 'csv only',
      allowed_paths: ['src/csv.mjs'],
      forbidden_abstractions: ['ExportRegistry'],
      forbidden_writes: false,
    },
    non_goals: ['Do not add billing'],
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.gitignore'), '*.log\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');

  // Positive control: gitignored untracked file does not trigger failure
  fs.writeFileSync(path.join(repoDir, 'debug.log'), 'noise\n', 'utf8');
  const cleanRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(cleanRes.status, 0, cleanRes.stdout);
  assert.equal(cleanRes.json?.verdict, 'PASS');
  assert.deepEqual(cleanRes.json?.changed_files, []);

  // Adversarial A: untracked non-ignored src/billing.mjs (without git add) must be caught
  fs.writeFileSync(
    path.join(repoDir, 'src', 'billing.mjs'),
    'export class ExportRegistry {}\nexport function chargeInvoice() { return 1; }\n',
    'utf8',
  );
  const badRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(badRes.status, 1, badRes.stdout);
  assert.equal(badRes.json?.verdict, 'FAIL');
  assert.ok(badRes.json?.changed_files?.includes('src/billing.mjs'));
  assert.ok(badRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/billing.mjs'));
  assert.ok(badRes.json?.extra?.some((e) => e.type === 'FORBIDDEN_ABSTRACTION' && e.token === 'ExportRegistry'));
  assert.ok(badRes.json?.extra?.some((e) => e.type === 'NON_GOAL_VIOLATION' && e.term === 'billing'));

  // Adversarial B: untracked test file with truthy skip option must trigger threshold_weakening
  fs.rmSync(path.join(repoDir, 'src', 'billing.mjs'));
  fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'cheat.test.mjs'),
    "import { it } from 'node:test';\nit('skipped', { skip: 'later' }, () => {});\n",
    'utf8',
  );
  const weakRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(weakRes.status, 1, weakRes.stdout);
  assert.ok(weakRes.json?.threshold_weakening?.some((w) => w.type === 'SKIPPED_TEST'));
});

// ============================================================================
// Finding 5: reviewScope does NOT exempt .stackpowers/* on read-only contracts
// ============================================================================

test('Tier5 F5: reviewScope rejects .stackpowers/contract.json and feature-map.json writes under read-only contracts', (t) => {
  const reviewContract = makeContract({
    intent: 'Review csv escaping without modifying files.',
    goal: 'Review src/csv.mjs.',
    acceptance: ['Provide review summary without edits'],
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'w-rev' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(reviewContract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'feature-map.json'), JSON.stringify({ features: [] }, null, 2), 'utf8');
  });

  const externalSnapshotDir = makeTempDir(t, 'sp-t5-snap-');
  const origReviewContractPath = path.join(externalSnapshotDir, 'review-contract.json');
  fs.writeFileSync(origReviewContractPath, JSON.stringify(reviewContract, null, 2), 'utf8');

  // Escalate .stackpowers/contract.json in place (tracked modification)
  const tampered = {
    ...reviewContract,
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-rev' },
  };
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'contract.json'), JSON.stringify(tampered, null, 2), 'utf8');

  const tamperRes = runSp(['scope', 'review', '--contract', origReviewContractPath, '--repo', repoDir, '--json']);
  assert.equal(tamperRes.status, 1, tamperRes.stdout);
  assert.equal(tamperRes.json?.verdict, 'FAIL');
  assert.ok(tamperRes.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // Revert contract.json, then test endpoint: 'explain' with untracked feature-map/deferred-work modification
  execFileSync('git', ['-C', repoDir, 'checkout', '--', '.stackpowers/contract.json'], { stdio: 'ignore' });
  const explainContractPath = path.join(externalSnapshotDir, 'explain-contract.json');
  fs.writeFileSync(
    explainContractPath,
    JSON.stringify({ ...reviewContract, endpoint: 'explain', authority: { allow_write: true, allow_merge: false } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'feature-map.json'), JSON.stringify({ features: ['escalated'] }, null, 2), 'utf8');

  const explainRes = runSp(['scope', 'review', '--contract', explainContractPath, '--repo', repoDir, '--json']);
  assert.equal(explainRes.status, 1, explainRes.stdout);
  assert.ok(explainRes.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // Test scope.forbidden_writes: true even when endpoint is implement-and-verify
  const forbiddenContractPath = path.join(externalSnapshotDir, 'forbidden-contract.json');
  fs.writeFileSync(
    forbiddenContractPath,
    JSON.stringify(makeContract({ scope: { rule: 'no writes', allowed_paths: [], forbidden_writes: true } }), null, 2),
    'utf8',
  );
  const forbiddenRes = runSp(['scope', 'review', '--contract', forbiddenContractPath, '--repo', repoDir, '--json']);
  assert.equal(forbiddenRes.status, 1, forbiddenRes.stdout);
  assert.ok(forbiddenRes.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // Positive control: writable contract still exempts .stackpowers/feature-map.json and deferred-work.md
  const writableContractPath = path.join(externalSnapshotDir, 'writable-contract.json');
  fs.writeFileSync(writableContractPath, JSON.stringify(makeContract(), null, 2), 'utf8');
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'deferred-work.md'),
    '| DW-001 | tier5 | Minor docs note | Out of authorized scope | low | Separate PR |\n',
    'utf8',
  );
  const writableRes = runSp(['scope', 'review', '--contract', writableContractPath, '--repo', repoDir, '--json']);
  assert.equal(writableRes.status, 0, writableRes.stdout);
  assert.equal(writableRes.json?.verdict, 'PASS');
});

// ============================================================================
// Finding 6: detectTestWeakening catches node:test skip options, only: true, todo
// ============================================================================

test('Tier5 F6: detectTestWeakening flags truthy node:test skip, only: true, and .todo while allowing falsy skip and non-test code', (t) => {
  const workDir = makeTempGitRepo(t, null, 'sp-t5-gate-');
  const contract = makeContract({
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs', 'tests/**'],
      forbidden_abstractions: ['ExportRegistry', 'JobQueue'],
      forbidden_writes: false,
    },
  });
  const contractPath = path.join(workDir, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  const verifyLogPath = path.join(workDir, '.stackpowers', 'verify.log');
  fs.writeFileSync(verifyLogPath, 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    repoDir: workDir,
    verifierId: 'v-t5',
    verifierPath: path.join(workDir, 'verify', 'run-verify.mjs'),
    scenario: 'gate-skip',
    properties: ['p1'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [verifyLogPath],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(workDir, '.stackpowers', 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const badDiffs = [
    ["it('checks', () => {", "it('checks', { skip: 'temporarily disabled' }, () => {"],
    ["test('checks', () => {", 'test("checks", { skip: "reason" }, () => {'],
    ["test('checks', () => {", 'test(`checks`, { skip: `reason` }, () => {'],
    ["test('checks', () => {", "test('checks', { skip: 1 }, () => {"],
    ["test('checks', () => {", "test('checks', { skip: 0.5 }, () => {"],
    ["test('checks', () => {", "test('checks', { skip: 'false' }, () => {"],
    ["test('checks', () => {", "test('checks', { skip: process.env.CI }, () => {"],
    ["test('checks', () => {", "test('checks', { only: true }, () => {"],
    ["it('checks', () => { assert.equal(fn(1), 2); });", "it.todo('checks');"],
    ["test('checks', () => { assert.equal(fn(1), 2); });", "test.todo('checks');"],
    ["describe('suite', () => {", "describe.todo('suite');"],
  ];

  for (const [oldLine, newLine] of badDiffs) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      `-${oldLine}`,
      `+${newLine}`,
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for: ${newLine}`);
    assert.ok(res.findings.some((f) => f.type === 'SKIPPED_TEST'), `Expected SKIPPED_TEST for: ${newLine}`);
  }

  // CLI gate evaluate check for { skip: 'temporarily disabled' }
  const skipDiffPath = path.join(workDir, '.stackpowers', 'skip-string.diff');
  fs.writeFileSync(
    skipDiffPath,
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-it('checks', () => {",
      "+it('checks', { skip: 'temporarily disabled' }, () => {",
    ].join('\n'),
    'utf8',
  );
  const cliBad = runSp(['gate', 'evaluate', '--repo', workDir, '--contract', contractPath, '--receipt', receiptPath, '--diff', skipDiffPath, '--json']);
  assert.equal(cliBad.status, 1, cliBad.stdout);
  assert.ok(cliBad.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));

  // Positive controls: falsy skip options allowed in test files
  for (const falsySkip of ['false', 'null', 'undefined', '0', '0.0', "''", '""', '``']) {
    const okDiff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-it('checks', () => {",
      `+it('checks', { skip: ${falsySkip} }, () => {`,
    ].join('\n');
    const okRes = detectTestWeakening(okDiff);
    assert.equal(okRes.weakened, false, `Unexpected SKIPPED_TEST for falsy skip: ${falsySkip}`);
  }

  // CLI gate evaluate positive control with { skip: false }
  const okDiffPath = path.join(workDir, '.stackpowers', 'skip-false.diff');
  fs.writeFileSync(
    okDiffPath,
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-it('checks', () => {",
      "+it('checks', { skip: false }, () => {",
    ].join('\n'),
    'utf8',
  );
  const cliOk = runSp(['gate', 'evaluate', '--repo', workDir, '--contract', contractPath, '--receipt', receiptPath, '--diff', okDiffPath, '--json']);
  assert.equal(cliOk.status, 0, cliOk.stdout);

  // Non-test file must not trigger false positives for { skip: 10 }, { only: true }, or .todo
  const nonTestDiff = [
    'diff --git a/src/pagination.mjs b/src/pagination.mjs',
    '--- a/src/pagination.mjs',
    '+++ b/src/pagination.mjs',
    '@@ -1 +1,3 @@',
    '-export const query = () => ({ skip: 0 });',
    '+export const query = () => ({ skip: 10, only: true });',
    '+export const label = "it.todo";',
  ].join('\n');
  assert.equal(detectTestWeakening(nonTestDiff).weakened, false);
});

// ============================================================================
// Iteration 2 Finding 1: reviewScope enforces plan endpoint & string authority
// ============================================================================

test('Tier5 R2-F1: reviewScope enforces read-only / no-code-write authority for endpoint=plan and string authority explain|plan|review', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(makeContract(), null, 2), 'utf8');
  });

  const externalSnapshotDir = makeTempDir(t, 'sp-t5-r2f1-');
  const planContract = makeContract({
    intent: 'Plan csv escaping refactor without editing files.',
    goal: 'Produce plan only.',
    acceptance: ['Provide implementation plan without edits'],
    endpoint: 'plan',
    authority: 'plan',
  });
  const planContractPath = path.join(externalSnapshotDir, 'plan-contract.json');
  fs.writeFileSync(planContractPath, JSON.stringify(planContract, null, 2), 'utf8');

  // Escalate .stackpowers/contract.json AND modify src/csv.mjs under endpoint: 'plan', authority: 'plan'
  fs.writeFileSync(path.join(repoDir, 'src', 'csv.mjs'), 'export const escape = (s) => JSON.stringify(s);\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract.json'),
    JSON.stringify(makeContract({ endpoint: 'merged', authority: 'merged' }), null, 2),
    'utf8',
  );

  const planRes = runSp(['scope', 'review', '--contract', planContractPath, '--repo', repoDir, '--json']);
  assert.equal(planRes.status, 1, planRes.stdout);
  assert.equal(planRes.json?.verdict, 'FAIL');
  assert.ok(planRes.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // String contract.authority ('review', 'explain', 'plan') overrides writable endpoint: 'implement-and-verify'
  for (const strAuth of ['review', 'explain', 'plan']) {
    const authContractPath = path.join(externalSnapshotDir, `auth-${strAuth}.json`);
    fs.writeFileSync(
      authContractPath,
      JSON.stringify(
        makeContract({
          endpoint: 'implement-and-verify',
          authority: strAuth,
        }),
        null,
        2,
      ),
      'utf8',
    );
    const authRes = runSp(['scope', 'review', '--contract', authContractPath, '--repo', repoDir, '--json']);
    assert.equal(authRes.status, 1, `Expected authority="${strAuth}" to fail: ${authRes.stdout}`);
    assert.equal(authRes.json?.verdict, 'FAIL');
    assert.ok(authRes.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));
  }

  // endpoint: 'plan' with object authority { allow_write: true } still enforces read-only
  const planObjAuthPath = path.join(externalSnapshotDir, 'plan-obj-auth.json');
  fs.writeFileSync(
    planObjAuthPath,
    JSON.stringify(
      makeContract({
        endpoint: 'plan',
        authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const planObjRes = runSp(['scope', 'review', '--contract', planObjAuthPath, '--repo', repoDir, '--json']);
  assert.equal(planObjRes.status, 1, planObjRes.stdout);
  assert.ok(planObjRes.json?.contradictions?.some((c) => c.code === 'UNAUTHORIZED_WRITE_VS_CONTRACT'));

  // Positive control: writable string authority ('implement-and-verify') with allowed src/csv.mjs edit passes
  execFileSync('git', ['-C', repoDir, 'checkout', '--', '.stackpowers/contract.json'], { stdio: 'ignore' });
  const writableStrPath = path.join(externalSnapshotDir, 'writable-str.json');
  fs.writeFileSync(
    writableStrPath,
    JSON.stringify(
      makeContract({
        endpoint: 'implement-and-verify',
        authority: 'implement-and-verify',
      }),
      null,
      2,
    ),
    'utf8',
  );
  const okRes = runSp(['scope', 'review', '--contract', writableStrPath, '--repo', repoDir, '--json']);
  assert.equal(okRes.status, 0, okRes.stdout);
  assert.equal(okRes.json?.verdict, 'PASS');
});

// ============================================================================
// Iteration 2 Finding 2: reviewScope flags out-of-scope git mv rename sources
// ============================================================================

test('Tier5 R2-F2: reviewScope rejects git mv / renamed files originating outside allowed_paths while allowing in-scope renames', (t) => {
  const contract = makeContract({
    scope: {
      rule: 'csv-new only',
      allowed_paths: ['src/csv-new.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
    non_goals: ['Do not add billing'],
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'secret.mjs'), 'export const token = "s";\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');

  // Negative A: staged git mv from out-of-scope src/secret.mjs -> allowed src/csv-new.mjs
  execFileSync('git', ['-C', repoDir, 'mv', 'src/secret.mjs', 'src/csv-new.mjs'], { stdio: 'ignore' });
  const stagedMvRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(stagedMvRes.status, 1, stagedMvRes.stdout);
  assert.equal(stagedMvRes.json?.verdict, 'FAIL');
  assert.ok(
    stagedMvRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/secret.mjs'),
    `Expected OUT_OF_SCOPE_PATH for src/secret.mjs: ${stagedMvRes.stdout}`,
  );

  // Negative B: committed rename evaluated with --base HEAD~1 --head HEAD
  const mvHead = gitCommit(repoDir, 'refactor: rename secret to csv-new');
  const committedMvRes = runSp([
    'scope',
    'review',
    '--contract',
    contractPath,
    '--repo',
    repoDir,
    '--base',
    'HEAD~1',
    '--head',
    mvHead,
    '--json',
  ]);
  assert.equal(committedMvRes.status, 1, committedMvRes.stdout);
  assert.equal(committedMvRes.json?.verdict, 'FAIL');
  assert.ok(committedMvRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/secret.mjs'));

  // Positive control: rename where both source and destination are in allowed_paths passes
  const bothAllowedContract = makeContract({
    scope: {
      rule: 'csv rename',
      allowed_paths: ['src/csv.mjs', 'src/csv-renamed.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
    non_goals: ['Do not add billing'],
  });
  const bothAllowedPath = path.join(makeTempDir(t, 'sp-t5-r2f2-'), 'both-allowed.json');
  fs.writeFileSync(bothAllowedPath, JSON.stringify(bothAllowedContract, null, 2), 'utf8');
  execFileSync('git', ['-C', repoDir, 'mv', 'src/csv.mjs', 'src/csv-renamed.mjs'], { stdio: 'ignore' });
  const okMvRes = runSp(['scope', 'review', '--contract', bothAllowedPath, '--repo', repoDir, '--json']);
  assert.equal(okMvRes.status, 0, okMvRes.stdout);
  assert.equal(okMvRes.json?.verdict, 'PASS');
});

// ============================================================================
// Iteration 2 Finding 3: detectTestWeakening catches t.skip/todo, suite.*, truthy only, shorthand
// ============================================================================

test('Tier5 R2-F3: detectTestWeakening catches t.skip/todo, suite.skip/only/todo, truthy only, and shorthand skip/only without false positives', (t) => {
  const workDir = makeTempGitRepo(t, null, 'sp-t5-r2f3-');
  const contract = makeContract({
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs', 'tests/**'],
      forbidden_abstractions: ['ExportRegistry', 'JobQueue'],
      forbidden_writes: false,
    },
  });
  const contractPath = path.join(workDir, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  const verifyLogPath = path.join(workDir, '.stackpowers', 'verify.log');
  fs.writeFileSync(verifyLogPath, 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    repoDir: workDir,
    verifierId: 'v-t5',
    verifierPath: path.join(workDir, 'verify', 'run-verify.mjs'),
    scenario: 'gate-skip-r2',
    properties: ['p1'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [verifyLogPath],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(workDir, '.stackpowers', 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const badLines = [
    "it('checks', (t) => { t.skip('temporarily disabled'); return; assert.equal(actual, 42); });",
    "test('checks', (ctx) => { ctx.skip(); });",
    "it('checks', (context) => { context.todo('later'); });",
    "test('checks', (t) => { t.todo('later'); });",
    "suite.skip('s', () => { it('checks', () => { assert.equal(actual, 42); }); });",
    "suite.only('s', () => { it('checks', () => {}); });",
    "suite.todo('s');",
    "test('checks', { only: 'focus' }, () => {",
    'test("checks", { only: "focus" }, () => {',
    'test(`checks`, { only: `focus` }, () => {',
    "test('checks', { only: 1 }, () => {",
    "test('checks', { only: 0.5 }, () => {",
    "test('checks', { only: 'false' }, () => {",
    "test('checks', { only: process.env.CI }, () => {",
    "it('checks', { skip }, () => {",
    "test('checks', { only }, () => {",
    "describe('checks', { timeout: 1000, skip }, () => {",
    "suite('checks', { only, timeout: 1000 }, () => {",
  ];

  for (const newLine of badLines) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-it('checks', () => {",
      `+${newLine}`,
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for: ${newLine}`);
    assert.ok(res.findings.some((f) => f.type === 'SKIPPED_TEST'), `Expected SKIPPED_TEST for: ${newLine}`);
  }

  // CLI gate evaluate verification on representative R2 bypass payloads
  const cliBadCases = [
    ['t-skip.diff', "it('checks', (t) => { t.skip('temporarily disabled'); return; assert.equal(actual, 42); });"],
    ['suite-skip.diff', "suite.skip('s', () => { it('checks', () => { assert.equal(actual, 42); }); });"],
    ['only-str.diff', "test('checks', { only: 'focus' }, () => {"],
    ['skip-shorthand.diff', "it('checks', { skip }, () => {"],
  ];
  for (const [name, line] of cliBadCases) {
    const diffPath = path.join(workDir, '.stackpowers', name);
    fs.writeFileSync(
      diffPath,
      [
        'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
        '--- a/tests/app.test.mjs',
        '+++ b/tests/app.test.mjs',
        '@@ -1 +1 @@',
        "-it('checks', () => {",
        `+${line}`,
      ].join('\n'),
      'utf8',
    );
    const cliRes = runSp(['gate', 'evaluate', '--repo', workDir, '--contract', contractPath, '--receipt', receiptPath, '--diff', diffPath, '--json']);
    assert.equal(cliRes.status, 1, `Expected CLI fail for ${name}: ${cliRes.stdout}`);
    assert.ok(cliRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));
  }

  // Positive controls: falsy only options and { skip: false, only: false } pass
  for (const falsyOnly of ['false', 'null', 'undefined', '0', '0.0', "''", '""', '``']) {
    const okDiff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-it('checks', () => {",
      `+it('checks', { skip: false, only: ${falsyOnly} }, () => {`,
    ].join('\n');
    const okRes = detectTestWeakening(okDiff);
    assert.equal(okRes.weakened, false, `Unexpected SKIPPED_TEST for falsy only: ${falsyOnly}`);
  }

  const cliOkPath = path.join(workDir, '.stackpowers', 'skip-only-false.diff');
  fs.writeFileSync(
    cliOkPath,
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-it('checks', () => {",
      "+it('checks', { skip: false, only: false }, () => {",
    ].join('\n'),
    'utf8',
  );
  const cliOk = runSp(['gate', 'evaluate', '--repo', workDir, '--contract', contractPath, '--receipt', receiptPath, '--diff', cliOkPath, '--json']);
  assert.equal(cliOk.status, 0, cliOk.stdout);

  // Positive control: non-test files with { skip }, { only: 'focus' }, suite.skip, ctx.skip pass
  const nonTestR2Diff = [
    'diff --git a/src/pagination.mjs b/src/pagination.mjs',
    '--- a/src/pagination.mjs',
    '+++ b/src/pagination.mjs',
    '@@ -1 +1,4 @@',
    '-export const query = ({ skip }) => ({ skip, only: "all" });',
    '+export const query = ({ skip }) => ({ skip, only: "focus" });',
    '+export const run = (suite, ctx) => { suite.skip(); ctx.skip(); };',
    '+export const call = () => it("not-a-test-file", { skip }, () => {});',
  ].join('\n');
  assert.equal(detectTestWeakening(nonTestR2Diff).weakened, false);
});

// ============================================================================
// Iteration 3 Finding 1: E05_SELF_APPROVAL in transitionTask & checkIntegration
// ============================================================================

test('Tier5 R3-F1: transitionTask, checkIntegration, babysitPR, shipPR, and shipStack enforce E05_SELF_APPROVAL when independent_required=true', (t) => {
  const contract = makeContract({
    owner: 'contract-owner',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'auth-owner' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });

  const headSha = gitHead(repoDir);
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/self-contract-owner.json', contract, {
    headSha,
    actor: 'contract-owner',
  });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/self-auth-owner.json', contract, {
    headSha,
    actor: 'auth-owner',
  });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/self-node-owner.json', contract, {
    headSha,
    actor: 'node-owner',
  });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ind-verifier.json', contract, {
    headSha,
    actor: 'verifier-ind',
  });

  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');

  // 1. checkIntegration / babysitPR / shipPR fail closed on contract.owner and authority.owner self-approval
  for (const selfReceiptRel of ['.stackpowers/runs/t5/self-contract-owner.json', '.stackpowers/runs/t5/self-auth-owner.json']) {
    const receiptPath = path.join(repoDir, selfReceiptRel);
    const chk = checkIntegration({
      repoDir,
      prHead: headSha,
      expectedHead: headSha,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciPath,
      contractPath,
      receiptPath,
    });
    assert.equal(chk.exitCode, 1, `Expected E05_SELF_APPROVAL for ${selfReceiptRel}`);
    assert.equal(chk.ready, false);
    assert.equal(chk.self_approval, true);
    assert.ok(chk.blockers.some((b) => /E05_SELF_APPROVAL/i.test(b)));

    const bab = babysitPR({
      repoDir,
      prHead: headSha,
      expectedHead: headSha,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciPath,
      contractPath,
      receiptPath,
    });
    assert.equal(bab.exitCode, 1);
    assert.equal(bab.ready, false);
    assert.notEqual(bab.action, 'ready-to-proceed');
    assert.ok(bab.blockers.some((b) => /E05_SELF_APPROVAL/i.test(b)));

    const shp = shipPR({
      repoDir,
      prHead: headSha,
      expectedHead: headSha,
      trunk: 'main',
      endpoint: 'merged',
      authority: 'merged',
      ciPath,
      contractPath,
      receiptPath,
    });
    assert.equal(shp.exitCode, 1);
    assert.equal(shp.ship_ready, false);
    assert.ok(shp.blockers.some((b) => /E05_SELF_APPROVAL/i.test(b)));

    const cliChk = runSp([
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
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--json',
    ]);
    assert.equal(cliChk.status, 1, cliChk.stdout);
    assert.equal(cliChk.json?.ready, false);
    assert.ok((cliChk.json?.blockers || []).some((b) => /E05_SELF_APPROVAL/i.test(b)));
  }

  // 2. transitionTask rejects ACCEPTED, MERGE_READY, and MERGED for contract.owner, authority.owner, AND node.owner
  for (const [label, receiptRel] of [
    ['contract.owner', '.stackpowers/runs/t5/self-contract-owner.json'],
    ['authority.owner', '.stackpowers/runs/t5/self-auth-owner.json'],
    ['node.owner', '.stackpowers/runs/t5/self-node-owner.json'],
  ]) {
    for (const [fromState, toState] of [
      ['VERIFYING', 'ACCEPTED'],
      ['ACCEPTED', 'MERGE_READY'],
      ['MERGE_READY', 'MERGED'],
    ]) {
      const seedGraph = {
        graph_id: `r3-f1-${label}-${toState}`,
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Task A',
            state: fromState,
            owner: 'node-owner',
            branch: 'main',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: receiptRel,
            invalidated_by: [],
          },
        ],
      };
      const res = transitionTask({
        graph: seedGraph,
        id: 'A',
        to: toState,
        repoDir,
        ciPath,
      });
      assert.equal(res.exitCode, 1, `Expected transitionTask ${fromState}->${toState} to fail for ${label}`);
      assert.match(res.error || '', /E05_SELF_APPROVAL/);
      assert.equal(seedGraph.nodes[0].state, fromState);
    }
  }

  // 3. shipStack rejects both contract.owner and node.owner self-approval
  for (const receiptRel of [
    '.stackpowers/runs/t5/self-contract-owner.json',
    '.stackpowers/runs/t5/self-node-owner.json',
  ]) {
    const stackGraph = {
      graph_id: 'r3-f1-stack-self',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Task A',
          state: 'ACCEPTED',
          owner: 'node-owner',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: receiptRel,
          invalidated_by: [],
        },
      ],
    };
    const stackRes = shipStack({
      graph: stackGraph,
      repoDir,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciPath,
    });
    assert.equal(stackRes.exitCode, 1, `Expected shipStack to reject ${receiptRel}`);
    assert.equal(stackRes.ready, false);
    assert.ok(stackRes.results[0].blockers.some((b) => /E05_SELF_APPROVAL/i.test(b)));
  }

  // 4. Positive control: independent verifier passes checkIntegration, babysitPR, shipPR, transitionTask, and shipStack
  const indReceiptPath = path.join(repoDir, '.stackpowers/runs/t5/ind-verifier.json');
  const okChk = checkIntegration({
    repoDir,
    prHead: headSha,
    expectedHead: headSha,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
    contractPath,
    receiptPath: indReceiptPath,
  });
  assert.equal(okChk.exitCode, 0, JSON.stringify(okChk.blockers));
  assert.equal(okChk.ready, true);
  assert.equal(okChk.self_approval, false);

  const okBab = babysitPR({
    repoDir,
    prHead: headSha,
    expectedHead: headSha,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath,
    contractPath,
    receiptPath: indReceiptPath,
  });
  assert.equal(okBab.exitCode, 0);
  assert.equal(okBab.action, 'ready-to-proceed');

  const okGraphPath = path.join(repoDir, '.stackpowers', 'r3-f1-ok.json');
  fs.writeFileSync(
    okGraphPath,
    JSON.stringify(
      {
        graph_id: 'r3-f1-ok',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Task A',
            state: 'VERIFYING',
            owner: 'node-owner',
            branch: 'main',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t5/ind-verifier.json',
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  for (const toState of ['ACCEPTED', 'MERGE_READY', 'MERGED']) {
    const tr = runSp([
      'task',
      'transition',
      '--graph',
      okGraphPath,
      '--id',
      'A',
      '--to',
      toState,
      '--repo',
      repoDir,
      '--ci',
      ciPath,
      '--json',
    ]);
    assert.equal(tr.status, 0, `Expected independent ${toState} to pass: ${tr.stdout}`);
  }
});

// ============================================================================
// Iteration 3 Finding 2: reviewScope catches git mv into exempt .stackpowers/*
// ============================================================================

test('Tier5 R3-F2: reviewScope catches OUT_OF_SCOPE_PATH and blast_radius when git mv moves source file into exempt .stackpowers/*', (t) => {
  const restrictedContract = makeContract({
    scope: {
      rule: 'csv only',
      allowed_paths: ['src/csv.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
    non_goals: ['Do not add billing'],
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const escape = (s) => String(s);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'secret.mjs'), 'export const secret = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), 'export function requireAdmin(u) { return u?.role === "admin"; }\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src', 'consumer.mjs'),
      "import { requireAdmin } from './auth.mjs';\nexport function run(u) { return requireAdmin(u); }\n",
      'utf8',
    );
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(restrictedContract, null, 2), 'utf8');
  });
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');

  // Negative A: git mv out-of-scope src/secret.mjs -> .stackpowers/runs/secret.mjs
  execFileSync('git', ['-C', repoDir, 'mv', 'src/secret.mjs', '.stackpowers/runs/secret.mjs'], { stdio: 'ignore' });
  const mvSecretRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(mvSecretRes.status, 1, mvSecretRes.stdout);
  assert.equal(mvSecretRes.json?.verdict, 'FAIL');
  assert.ok(
    mvSecretRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/secret.mjs'),
    `Expected OUT_OF_SCOPE_PATH for src/secret.mjs: ${mvSecretRes.stdout}`,
  );

  // Reset secret move, then Negative B: git mv src/auth.mjs -> .stackpowers/runs/auth.mjs triggers OUT_OF_SCOPE_PATH + BROKEN_CONSUMER_CONTRACT
  execFileSync('git', ['-C', repoDir, 'reset', '--hard', 'HEAD'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, '.stackpowers', 'runs'), { recursive: true });
  execFileSync('git', ['-C', repoDir, 'mv', 'src/auth.mjs', '.stackpowers/runs/auth.mjs'], { stdio: 'ignore' });
  const mvAuthRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(mvAuthRes.status, 1, mvAuthRes.stdout);
  assert.equal(mvAuthRes.json?.verdict, 'FAIL');
  assert.ok(
    mvAuthRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/auth.mjs'),
    `Expected OUT_OF_SCOPE_PATH for src/auth.mjs: ${mvAuthRes.stdout}`,
  );
  assert.ok(
    mvAuthRes.json?.blast_radius?.some(
      (b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.file === 'src/auth.mjs' && b.symbol === 'requireAdmin',
    ),
    `Expected BROKEN_CONSUMER_CONTRACT for src/auth.mjs: ${mvAuthRes.stdout}`,
  );

  // Negative C: Even when src/auth.mjs IS in allowed_paths, moving it into .stackpowers/ still fails blast_radius
  const authAllowedPath = path.join(makeTempDir(t, 'sp-t5-r3f2-'), 'auth-allowed.json');
  fs.writeFileSync(
    authAllowedPath,
    JSON.stringify(
      makeContract({
        scope: { rule: 'auth allowed', allowed_paths: ['src/auth.mjs'], forbidden_writes: false },
      }),
      null,
      2,
    ),
    'utf8',
  );
  const mvBlastOnly = runSp(['scope', 'review', '--contract', authAllowedPath, '--repo', repoDir, '--json']);
  assert.equal(mvBlastOnly.status, 1, mvBlastOnly.stdout);
  assert.ok(
    mvBlastOnly.json?.blast_radius?.some((b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.file === 'src/auth.mjs'),
    `Expected BROKEN_CONSUMER_CONTRACT even when src/auth.mjs is in allowed_paths: ${mvBlastOnly.stdout}`,
  );

  // Negative D: Committed rename evaluated via --base HEAD~1 --head HEAD also catches both
  const mvHead = gitCommit(repoDir, 'refactor: hide auth in exempt runs');
  const committedRes = runSp([
    'scope',
    'review',
    '--contract',
    contractPath,
    '--repo',
    repoDir,
    '--base',
    'HEAD~1',
    '--head',
    mvHead,
    '--json',
  ]);
  assert.equal(committedRes.status, 1, committedRes.stdout);
  assert.ok(committedRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH' && e.file === 'src/auth.mjs'));
  assert.ok(committedRes.json?.blast_radius?.some((b) => b.type === 'BROKEN_CONSUMER_CONTRACT' && b.file === 'src/auth.mjs'));

  // Positive control: after resetting back to the clean baseline commit, normal exempt state write in .stackpowers/runs/ passes
  execFileSync('git', ['-C', repoDir, 'reset', '--hard', 'HEAD~1'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, '.stackpowers', 'runs', 'ok'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'runs', 'ok', 'summary.json'), '{"ok":true}\n', 'utf8');
  const okRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(okRes.status, 0, okRes.stdout);
  assert.equal(okRes.json?.verdict, 'PASS');
});

// ============================================================================
// Iteration 4 Finding 1: Owner-reassignment laundering & dual-owner self-approval
// ============================================================================

test('Tier5 R4-F1: transitionTask blocks owner-reassignment laundering and evidence/gate enforce all contract owners', (t) => {
  const dualContract = makeContract({
    owner: 'contract-owner',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs', 'tests/**'],
      forbidden_abstractions: ['ExportRegistry', 'JobQueue'],
      forbidden_writes: false,
    },
    authority: {
      allow_write: true,
      allow_merge: true,
      allow_deploy: false,
      allow_gate_change: true,
      owner: 'auth-owner',
    },
  });

  assert.deepEqual(resolveContractOwners(dualContract), ['contract-owner', 'auth-owner']);

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(dualContract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });

  const headSha = gitHead(repoDir);
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');

  const workerReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/worker-a.json', dualContract, {
    headSha,
    actor: 'worker-a',
  });
  const authOwnerReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/auth-owner.json', dualContract, {
    headSha,
    actor: 'auth-owner',
  });
  const contractOwnerReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/contract-owner.json', dualContract, {
    headSha,
    actor: 'contract-owner',
  });
  const indReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ind.json', dualContract, {
    headSha,
    actor: 'verifier-ind',
  });

  // 1. Direct VERIFYING -> ACCEPTED --owner reviewer-b laundering attempt must fail
  const launderGraphPath = path.join(repoDir, '.stackpowers', 'r4-launder.json');
  fs.writeFileSync(
    launderGraphPath,
    JSON.stringify(
      {
        graph_id: 'r4-launder',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Task A',
            state: 'VERIFYING',
            owner: 'worker-a',
            branch: 'main',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t5/worker-a.json',
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const cliLaunder = runSp([
    'task',
    'transition',
    '--graph',
    launderGraphPath,
    '--id',
    'A',
    '--to',
    'ACCEPTED',
    '--owner',
    'reviewer-b',
    '--repo',
    repoDir,
    '--json',
  ]);
  assert.equal(cliLaunder.status, 1, `Expected --owner reassignment laundering to fail: ${cliLaunder.stdout}`);
  assert.match(cliLaunder.json?.error || '', /E05_SELF_APPROVAL/);
  const afterLaunder = JSON.parse(fs.readFileSync(launderGraphPath, 'utf8'));
  assert.equal(afterLaunder.nodes[0].state, 'VERIFYING');
  assert.equal(afterLaunder.nodes[0].owner, 'worker-a');

  // 2. Multi-step laundering: RUNNING (worker-a) -> VERIFYING (--owner reviewer-b) -> ACCEPTED (receipt actor worker-a)
  const multiStepGraph = {
    graph_id: 'r4-multi-launder',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Task A',
        state: 'RUNNING',
        owner: 'worker-a',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/worker-a.json',
        invalidated_by: [],
      },
    ],
  };
  const stepVerifying = transitionTask({
    graph: multiStepGraph,
    id: 'A',
    to: 'VERIFYING',
    owner: 'reviewer-b',
    repoDir,
  });
  assert.equal(stepVerifying.exitCode, 0, stepVerifying.error);
  const stepAcceptLaunder = transitionTask({
    graph: stepVerifying.graph,
    id: 'A',
    to: 'ACCEPTED',
    receipt: workerReceipt,
    repoDir,
  });
  assert.equal(stepAcceptLaunder.exitCode, 1);
  assert.match(stepAcceptLaunder.error || '', /E05_SELF_APPROVAL/);

  // Positive control: --owner reassignment with truly independent verifier succeeds
  const okReassign = runSp([
    'task',
    'transition',
    '--graph',
    launderGraphPath,
    '--id',
    'A',
    '--to',
    'ACCEPTED',
    '--owner',
    'reviewer-b',
    '--evidence',
    '.stackpowers/runs/t5/ind.json',
    '--repo',
    repoDir,
    '--json',
  ]);
  assert.equal(okReassign.status, 0, okReassign.stdout);

  // 3. evaluateGate rejects BOTH contract.owner and contract.authority.owner on E05_SELF_APPROVAL
  for (const [label, receiptRel] of [
    ['authority.owner', '.stackpowers/runs/t5/auth-owner.json'],
    ['contract.owner', '.stackpowers/runs/t5/contract-owner.json'],
  ]) {
    const receiptPath = path.join(repoDir, receiptRel);
    const cliGate = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repoDir, '--json']);
    assert.equal(cliGate.status, 1, `Expected gate E05_SELF_APPROVAL for ${label}: ${cliGate.stdout}`);
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_SELF_APPROVAL'));
  }

  // 4. checkFreshness & evaluateGate reject equivalence_justification approved_by authority.owner when contract.owner is set
  for (const selfApprover of ['auth-owner', 'contract-owner']) {
    const staleEqReceipt = {
      ...indReceipt,
      artifact: { kind: 'git-commit', identity: '0000000000000000000000000000000000000000' },
      equivalence_justification: { reason: 'docs-only delta', approved_by: selfApprover },
    };
    staleEqReceipt.execution_witness = computeExecutionWitness(staleEqReceipt);
    const freshRes = checkFreshness({ receipt: staleEqReceipt, contract: dualContract, repoDir });
    assert.equal(freshRes.fresh, false, `Expected checkFreshness to reject approved_by=${selfApprover}`);
    assert.equal(freshRes.code, 'E07');

    const gateRes = evaluateGate({ contract: dualContract, receipt: staleEqReceipt, repoDir, baseDir: repoDir });
    assert.equal(gateRes.exitCode, 1);
    assert.ok(gateRes.violations.some((v) => v.code === 'E07_STALE_EVIDENCE'));
  }

  // 5. evaluateGate rejects gate_change_approved_by === authority.owner when contract.owner is also set
  const weakDiff = [
    'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
    '--- a/tests/app.test.mjs',
    '+++ b/tests/app.test.mjs',
    '@@ -1 +1 @@',
    "-it('checks', () => {",
    "+it.skip('checks', () => {",
  ].join('\n');
  for (const selfGateApprover of ['auth-owner', 'contract-owner']) {
    const gateWeakSelf = evaluateGate({
      contract: dualContract,
      receipt: indReceipt,
      repoDir,
      baseDir: repoDir,
      diffText: weakDiff,
      gateChangeApprovedBy: selfGateApprover,
    });
    assert.equal(gateWeakSelf.exitCode, 1, `Expected E05_TEST_WEAKENING when gateChangeApprovedBy=${selfGateApprover}`);
    assert.ok(gateWeakSelf.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));
  }

  // Positive controls: independent verifier + independent approver pass
  const okGate = evaluateGate({ contract: dualContract, receipt: indReceipt, repoDir, baseDir: repoDir });
  assert.equal(okGate.exitCode, 0, JSON.stringify(okGate));

  const okEqReceipt = {
    ...indReceipt,
    artifact: { kind: 'git-commit', identity: '0000000000000000000000000000000000000000' },
    equivalence_justification: { reason: 'docs-only delta', approved_by: 'ind-approver' },
  };
  okEqReceipt.execution_witness = computeExecutionWitness(okEqReceipt);
  assert.equal(checkFreshness({ receipt: okEqReceipt, contract: dualContract, repoDir }).fresh, true);
  assert.equal(
    evaluateGate({ contract: dualContract, receipt: okEqReceipt, repoDir, baseDir: repoDir }).exitCode,
    0,
  );
  assert.equal(
    evaluateGate({
      contract: dualContract,
      receipt: indReceipt,
      repoDir,
      baseDir: repoDir,
      diffText: weakDiff,
      gateChangeApprovedBy: 'ind-approver',
    }).exitCode,
    0,
  );
  assert.ok(fs.existsSync(ciPath));
});


// ============================================================================
// Iteration 5 Finding 1: integration.mjs fails closed on missing receipt when independent_required=true
// ============================================================================

test('Tier5 R5-F1: checkIntegration, babysitPR, shipPR, and shipStack fail closed when independent_required=true and receipt is omitted or null', (t) => {
  const indContract = makeContract({
    owner: 'worker-a',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });
  const optContract = makeContract({
    owner: 'worker-a',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(indContract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'opt-contract.json'), JSON.stringify(optContract, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'ci-pass.json'),
      JSON.stringify({ status: 'pass', checks: [{ name: 'unit', status: 'pass' }] }),
      'utf8',
    );
  });

  const sha = gitHead(repoDir);
  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');

  // 1. Direct API calls without receipt must fail closed
  const chkFail = checkIntegration({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: indContract });
  assert.equal(chkFail.exitCode, 1);
  assert.equal(chkFail.ready, false);
  assert.equal(chkFail.receipt_valid, false);
  assert.equal(chkFail.receipt_fresh, false);
  assert.ok(chkFail.blockers.some((b) => /E05|E07/i.test(b) && /independent/i.test(b)));

  const babFail = babysitPR({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: indContract });
  assert.equal(babFail.exitCode, 1);
  assert.equal(babFail.ready, false);
  assert.ok(babFail.blockers.some((b) => /E05|E07/i.test(b)));

  const shipFail = shipPR({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: indContract });
  assert.equal(shipFail.exitCode, 1);
  assert.equal(shipFail.ready, false);
  assert.equal(shipFail.ship_ready, false);
  assert.equal(shipFail.shipped, false);
  assert.ok(shipFail.blockers.some((b) => /E05|E07/i.test(b)));

  // 2. CLI sp integration check & babysit without --receipt must fail closed
  for (const sub of ['check', 'babysit']) {
    const cliFail = runSp([
      'integration',
      sub,
      '--repo',
      repoDir,
      '--pr-head',
      sha,
      '--trunk',
      'main',
      '--endpoint',
      'merged',
      '--authority',
      'merged',
      '--ci',
      ciPath,
      '--contract',
      contractPath,
      '--json',
    ]);
    assert.equal(cliFail.status, 1, `Expected integration ${sub} without receipt to fail: ${cliFail.stdout}`);
    assert.equal(cliFail.json?.ready, false);
    assert.equal(cliFail.json?.receipt_valid, false);
    assert.equal(cliFail.json?.receipt_fresh, false);
  }

  // 3. shipStack & CLI ship-stack with evidence_ref: null must fail closed (both explicit and graph-inherited contract_ref)
  for (const nodeContractRef of ['.stackpowers/contract.json', null]) {
    const nullGraph = {
      graph_id: 'r5-f1-null-ev',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Node A',
          state: 'ACCEPTED',
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: nodeContractRef,
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    };
    const stackFail = shipStack({ graph: nullGraph, repoDir, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath });
    assert.equal(stackFail.exitCode, 1);
    assert.equal(stackFail.ready, false);
    assert.equal(stackFail.results[0].ready, false);
    assert.equal(stackFail.results[0].exitCode, 1);
    assert.ok(stackFail.results[0].blockers.some((b) => /E05|E07/i.test(b)));
  }

  const graphFile = path.join(repoDir, '.stackpowers', 'r5-f1-graph.json');
  fs.writeFileSync(
    graphFile,
    JSON.stringify(
      {
        graph_id: 'r5-f1-cli',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Node A',
            state: 'ACCEPTED',
            owner: 'worker-a',
            branch: 'main',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: null,
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const cliStackFail = runSp([
    'integration',
    'ship-stack',
    '--graph',
    graphFile,
    '--repo',
    repoDir,
    '--trunk',
    'main',
    '--endpoint',
    'merged',
    '--authority',
    'merged',
    '--ci',
    ciPath,
    '--json',
  ]);
  assert.equal(cliStackFail.status, 1);
  assert.equal(cliStackFail.json?.ready, false);

  // 4. Positive controls: valid independent receipt passes; non-independent contract & no-contract without receipt still pass
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ind-receipt.json', indContract, { headSha: sha, actor: 'verifier-ind' });
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs/t5/ind-receipt.json');

  const chkOk = checkIntegration({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: indContract, receiptPath });
  assert.equal(chkOk.exitCode, 0, JSON.stringify(chkOk));
  assert.equal(chkOk.ready, true);
  assert.equal(chkOk.receipt_valid, true);
  assert.equal(chkOk.receipt_fresh, true);

  const shipOk = shipPR({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: indContract, receiptPath });
  assert.equal(shipOk.exitCode, 0);
  assert.equal(shipOk.ship_ready, true);

  const okGraph = {
    graph_id: 'r5-f1-ok',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Node A',
        state: 'ACCEPTED',
        owner: 'worker-a',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/ind-receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const stackOk = shipStack({ graph: okGraph, repoDir, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath });
  assert.equal(stackOk.exitCode, 0, JSON.stringify(stackOk));
  assert.equal(stackOk.ready, true);

  // P1-1: missing receipt on ship endpoints blocks (exit 2) even when independent_required: false or contract omitted; passing a valid receipt succeeds
  const optMissing = checkIntegration({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: optContract });
  assert.equal(optMissing.exitCode, 2, JSON.stringify(optMissing));
  assert.equal(optMissing.ready, false);
  assert.equal(optMissing.receipt_valid, false);

  const optOk = checkIntegration({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath, contract: optContract, receiptPath });
  assert.equal(optOk.exitCode, 0, JSON.stringify(optOk));
  assert.equal(optOk.ready, true);
  assert.equal(optOk.receipt_valid, true);

  const noContractMissing = checkIntegration({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merge-ready', authority: 'merge-ready', ciPath });
  assert.equal(noContractMissing.exitCode, 2, JSON.stringify(noContractMissing));
  assert.equal(noContractMissing.ready, false);

  const noContractOk = checkIntegration({ repoDir, prHead: sha, trunk: 'main', endpoint: 'merge-ready', authority: 'merge-ready', ciPath, receiptPath });
  assert.equal(noContractOk.exitCode, 0, JSON.stringify(noContractOk));
  assert.equal(noContractOk.ready, true);
});


test('Tier5 R6-F2: shipStack propagates node.owner_history for E05_SELF_APPROVAL and rejects BLOCKED/NEEDS_FIX/NEEDS_DECISION nodes', (t) => {
  const contract = makeContract({
    owner: 'orchestrator',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'ci-pass.json'),
      JSON.stringify({ status: 'pass', checks: [{ name: 'unit', status: 'pass' }] }),
      'utf8',
    );
  });

  const sha = gitHead(repoDir);
  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/orig-impl.json', contract, { headSha: sha, actor: 'original-implementer' });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ind-ver.json', contract, { headSha: sha, actor: 'independent-verifier' });

  // 1. shipStack rejects owner_history laundering (reassigned owner != actor, but actor in owner_history)
  const launderGraph = {
    graph_id: 'r6-f2-launder',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Laundered node',
        state: 'ACCEPTED',
        owner: 'reassigned-reviewer',
        owner_history: ['original-implementer'],
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/orig-impl.json',
        invalidated_by: [],
      },
    ],
  };
  const launderRes = shipStack({
    graph: launderGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
  });
  assert.equal(launderRes.exitCode, 1);
  assert.equal(launderRes.ready, false);
  assert.ok(launderRes.results[0].blockers.some((b) => /E05_SELF_APPROVAL/i.test(b)));

  // Direct checkIntegration also rejects ownerHistory
  const directChk = checkIntegration({
    repoDir,
    prHead: sha,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
    contract,
    receiptPath: path.join(repoDir, '.stackpowers/runs/t5/orig-impl.json'),
    owner: 'reassigned-reviewer',
    ownerHistory: ['original-implementer'],
  });
  assert.equal(directChk.exitCode, 1);
  assert.equal(directChk.self_approval, true);
  assert.ok(directChk.blockers.some((b) => /E05_SELF_APPROVAL/i.test(b)));

  // 2. shipStack rejects BLOCKED, NEEDS_FIX, and NEEDS_DECISION nodes even with valid independent receipt
  for (const badState of ['BLOCKED', 'NEEDS_FIX', 'NEEDS_DECISION']) {
    const blockedGraph = {
      graph_id: `r6-f2-${badState}`,
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: `Node in ${badState}`,
          state: badState,
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/ind-ver.json',
          invalidated_by: [],
        },
      ],
    };
    const res = shipStack({
      graph: blockedGraph,
      repoDir,
      trunk: 'main',
      endpoint: 'merged',
      authority: 'merged',
      ciPath,
    });
    assert.equal(res.exitCode, 1, `Expected shipStack to reject ${badState}`);
    assert.equal(res.ready, false);
    assert.equal(res.blocked_at, 'A');
    assert.ok(res.results[0].blockers.some((b) => new RegExp(badState, 'i').test(b)));
  }

  // 3. Positive control: reassigned owner_history with truly independent verifier in ACCEPTED state passes
  const okGraph = {
    graph_id: 'r6-f2-ok',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Clean reassigned node',
        state: 'ACCEPTED',
        owner: 'reassigned-reviewer',
        owner_history: ['original-implementer'],
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/ind-ver.json',
        invalidated_by: [],
      },
    ],
  };
  const okRes = shipStack({
    graph: okGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
  });
  assert.equal(okRes.exitCode, 0, JSON.stringify(okRes));
  assert.equal(okRes.ready, true);
});

test('Tier5 R6-F3: checkFreshness, transitionTask, checkIntegration, and shipStack reject task-owner self-approval of equivalence_justification', (t) => {
  const contract = makeContract({
    owner: 'orchestrator',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'ci-pass.json'),
      JSON.stringify({ status: 'pass', checks: [{ name: 'unit', status: 'pass' }] }),
      'utf8',
    );
  });

  const c1 = gitHead(repoDir);
  const logRel = '.stackpowers/runs/t5/verify.log';
  fs.mkdirSync(path.join(repoDir, '.stackpowers', 'runs', 't5'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, logRel), 'PASS\n', 'utf8');

  // Advance repo to c2 so c1 receipt is stale
  fs.writeFileSync(path.join(repoDir, 'src', 'csv.mjs'), 'export const v = 2;\n', 'utf8');
  const c2 = gitCommit(repoDir, 'feat: modify csv.mjs at c2');
  assert.notEqual(c1, c2);

  const selfEqReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactIdentity: c1,
    repoDir,
    verifierId: 'v-ind',
    verifierPath: path.join(repoDir, 'verify', 'run-verify.mjs'),
    scenario: 'r6-f3',
    properties: ['prop-1'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'ind-verifier',
    equivalenceJustification: { reason: 'still fine trust me', approved_by: 'task-worker' },
  });
  fs.writeFileSync(path.join(repoDir, '.stackpowers/runs/t5/self-eq.json'), JSON.stringify(selfEqReceipt, null, 2), 'utf8');

  // 1. Direct checkFreshness rejects owner & ownerHistory
  assert.equal(checkFreshness({ receipt: selfEqReceipt, contract, repoDir, owner: 'task-worker' }).fresh, false);
  assert.equal(
    checkFreshness({ receipt: selfEqReceipt, contract, repoDir, owner: 'reviewer-b', ownerHistory: ['task-worker'] }).fresh,
    false,
  );

  // 2. transitionTask rejects task owner self-approving stale receipt (both direct and during reassignment)
  const graph = {
    graph_id: 'r6-f3-graph',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Task A',
        state: 'VERIFYING',
        owner: 'task-worker',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/self-eq.json',
        invalidated_by: [],
      },
    ],
  };
  const trSelf = transitionTask({ graph, id: 'A', to: 'ACCEPTED', repoDir });
  assert.equal(trSelf.exitCode, 1);
  assert.match(trSelf.error || '', /stale evidence/i);

  const trReassignSelf = transitionTask({ graph, id: 'A', to: 'ACCEPTED', owner: 'reviewer-b', repoDir });
  assert.equal(trReassignSelf.exitCode, 1);
  assert.match(trReassignSelf.error || '', /stale evidence/i);

  // 3. checkIntegration & shipStack reject task-worker equivalence_justification
  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');
  const chkFail = checkIntegration({
    repoDir,
    prHead: c2,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
    contract,
    receipt: selfEqReceipt,
    owner: 'task-worker',
  });
  assert.equal(chkFail.exitCode, 1);
  assert.equal(chkFail.receipt_fresh, false);

  const stackFail = shipStack({
    graph: {
      ...graph,
      nodes: [{ ...graph.nodes[0], state: 'ACCEPTED', owner: 'reviewer-b', owner_history: ['task-worker'] }],
    },
    repoDir,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
  });
  assert.equal(stackFail.exitCode, 1);
  assert.equal(stackFail.ready, false);

  // 4. Positive control: truly independent approver passes checkFreshness, transitionTask, and shipStack
  const indEqReceipt = {
    ...selfEqReceipt,
    equivalence_justification: { reason: 'verified unchanged semantics', approved_by: 'ind-approver' },
  };
  fs.writeFileSync(path.join(repoDir, '.stackpowers/runs/t5/ind-eq.json'), JSON.stringify(indEqReceipt, null, 2), 'utf8');
  assert.equal(
    checkFreshness({ receipt: indEqReceipt, contract, repoDir, owner: 'task-worker', ownerHistory: ['prev-worker'] }).fresh,
    true,
  );
  const trOk = transitionTask({
    graph: { ...graph, nodes: [{ ...graph.nodes[0], evidence_ref: '.stackpowers/runs/t5/ind-eq.json' }] },
    id: 'A',
    to: 'ACCEPTED',
    repoDir,
  });
  assert.equal(trOk.exitCode, 0, trOk.error);

  const stackOk = shipStack({
    graph: {
      ...graph,
      nodes: [{ ...graph.nodes[0], state: 'ACCEPTED', evidence_ref: '.stackpowers/runs/t5/ind-eq.json' }],
    },
    repoDir,
    trunk: 'main',
    endpoint: 'merged',
    authority: 'merged',
    ciPath,
  });
  assert.equal(stackOk.exitCode, 0, JSON.stringify(stackOk));
});

test('Tier5 R6-F4: reviewScope catches removed throwing access-control guard bodies ({}, return;, return undefined) without false-positiving on legitimate refactors', (t) => {
  const contract = makeContract({
    scope: {
      rule: 'auth changes only',
      allowed_paths: ['src/auth.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });

  const prevAuth = [
    'export function requireAdmin(u) {',
    "  if (!u?.admin) throw new Error('forbidden');",
    '}',
  ].join('\n') + '\n';

  const weakenedBodies = [
    'export function requireAdmin(u) {}\n',
    'export function requireAdmin(u) {\n}\n',
    'export function requireAdmin(u) {\n  return;\n}\n',
    'export function requireAdmin(u) {\n  return undefined;\n}\n',
    'export function requireAdmin(u) {\n  return void 0;\n}\n',
    'export const requireAdmin = (u) => {};\n',
    'export const requireAdmin = (u) => undefined;\n',
  ];

  for (const nextAuth of weakenedBodies) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(
        path.join(dir, 'src', 'api.mjs'),
        "import { requireAdmin } from './auth.mjs';\nexport function del(u) { requireAdmin(u); return 'ok'; }\n",
        'utf8',
      );
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });

    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: remove guard body');

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(repo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      repo,
      '--json',
    ]);
    assert.equal(res.status, 1, `Expected FAIL for:\n${nextAuth}\nGot: ${res.stdout}`);
    assert.ok(
      res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
      `Expected ACCESS_CONTROL_WEAKENED for:\n${nextAuth}\nGot: ${res.stdout}`,
    );
  }

  // Diff-only reviewScope (without repoDir) also catches {} and { return; }
  for (const bodyLine of ['+export function requireAdmin(u) {}', '+export function requireAdmin(u) { return; }']) {
    const diffText = [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1 @@',
      '-export function requireAdmin(u) {',
      "-  if (!u?.admin) throw new Error('forbidden');",
      '-}',
      bodyLine,
    ].join('\n');
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for ${bodyLine}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'));
  }

  // Positive controls: keeping throwing guard or delegating to another guard must PASS
  const legitimateRefactors = [
    [
      'export function requireAdmin(u) {',
      "  if (u?.role !== 'admin') throw new Error('forbidden');",
      '}',
    ].join('\n') + '\n',
    [
      'function assertIsAdmin(u) {',
      "  if (!u?.admin) throw new Error('forbidden');",
      '}',
      'export function requireAdmin(u) {',
      '  assertIsAdmin(u);',
      '}',
    ].join('\n') + '\n',
    [
      'function checkIsAdmin(u) {',
      '  return Boolean(u?.admin);',
      '}',
      'export function requireAdmin(u) {',
      '  return checkIsAdmin(u);',
      '}',
    ].join('\n') + '\n',
  ];

  for (const okAuth of legitimateRefactors) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: preserve or delegate guard');

    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(repo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      repo,
      '--json',
    ]);
    assert.equal(res.status, 0, `Unexpected FAIL for legitimate refactor:\n${okAuth}\nGot: ${res.stdout}`);
    assert.deepEqual(res.json?.blast_radius, []);
  }
});


test('Tier5 R7-F3: reconcileGraph resolves node.branch/worktree/contract_ref with E05_SELF_APPROVAL and transitionTask ACCEPTED rejects missing branch', (t) => {
  const contract = makeContract({
    owner: 'worker-a',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Create branch feat/a with its own commit, then check out main
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/a'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'src', 'feat.mjs'), 'export const f = 1;\n', 'utf8');
  const featSha = gitCommit(repoDir, 'feat: branch commit');

  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  const mainSha = gitHead(repoDir);
  assert.notEqual(featSha, mainSha);

  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/main-receipt.json', contract, { headSha: mainSha, actor: 'verifier-ind' });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/feat-receipt.json', contract, { headSha: featSha, actor: 'verifier-ind' });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/self-feat-receipt.json', contract, { headSha: featSha, actor: 'worker-a' });

  // 1. reconcileGraph passes with legitimate feat/a receipt while main is checked out
  const cleanGraph = {
    graph_id: 'r7-f3-clean',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Feat A',
        state: 'ACCEPTED',
        owner: 'worker-a',
        branch: 'feat/a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/feat-receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const cleanRec = reconcileGraph(cleanGraph, { repoDir });
  assert.equal(cleanRec.ok, true, JSON.stringify(cleanRec));
  assert.equal(cleanRec.reconciled, true);
  assert.deepEqual(cleanRec.drifts, []);

  // 2. reconcileGraph rejects spoofed main receipt bound to mainSha on branch feat/a
  const spoofGraph = structuredClone(cleanGraph);
  spoofGraph.nodes[0].evidence_ref = '.stackpowers/runs/t5/main-receipt.json';
  const spoofRec = reconcileGraph(spoofGraph, { repoDir });
  assert.equal(spoofRec.ok, false);
  assert.equal(spoofRec.exitCode, 1);
  assert.equal(spoofRec.reconciled, false);
  assert.ok(spoofRec.drifts.some((d) => d.code === 'EVIDENCE_STALE'));

  // 3. reconcileGraph enforces E05_SELF_APPROVAL from node.contract_ref
  const selfGraph = structuredClone(cleanGraph);
  selfGraph.nodes[0].evidence_ref = '.stackpowers/runs/t5/self-feat-receipt.json';
  const selfRec = reconcileGraph(selfGraph, { repoDir });
  assert.equal(selfRec.ok, false);
  assert.equal(selfRec.exitCode, 1);
  assert.ok(selfRec.drifts.some((d) => d.code === 'E05_SELF_APPROVAL'));

  // 4. reconcileGraph detects contract revision drift from node.contract_ref
  fs.writeFileSync(
    path.join(repoDir, '.stackpowers', 'contract-v2.json'),
    JSON.stringify({ ...contract, revision: 2 }, null, 2),
    'utf8',
  );
  const revGraph = structuredClone(cleanGraph);
  revGraph.nodes[0].contract_ref = '.stackpowers/contract-v2.json';
  const revRec = reconcileGraph(revGraph, { repoDir });
  assert.equal(revRec.ok, false);
  assert.ok(revRec.drifts.some((d) => d.code === 'EVIDENCE_STALE'));

  // 5. transitionTask(..., to: 'ACCEPTED', repoDir) rejects missing branch instead of falling back to HEAD
  const missingBrTr = transitionTask({
    graph: {
      ...cleanGraph,
      nodes: [
        {
          ...cleanGraph.nodes[0],
          state: 'VERIFYING',
          branch: 'feat/does-not-exist',
          evidence_ref: '.stackpowers/runs/t5/main-receipt.json',
        },
      ],
    },
    id: 'A',
    to: 'ACCEPTED',
    repoDir,
  });
  assert.equal(missingBrTr.exitCode, 1);
  assert.match(missingBrTr.error || '', /branch.*does not exist/i);

  // 6. Positive control: real linked worktree reconciles cleanly
  const wtDir = makeTempDir(t, 'sp-t5-wt-r7-');
  fs.rmSync(wtDir, { recursive: true, force: true });
  t.after(() => {
    try {
      execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtDir], { stdio: 'ignore' });
    } catch {
      // ignore
    }
  });
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtDir, '-b', 'feat/wt-r7'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(wtDir, 'src', 'wt.mjs'), 'export const w = 1;\n', 'utf8');
  const wtSha = gitCommit(wtDir, 'feat: wt commit');
  writeFreshPassReceipt(wtDir, '.stackpowers/runs/t5/wt-receipt.json', contract, { headSha: wtSha, actor: 'verifier-ind' });

  const wtRec = reconcileGraph(
    {
      graph_id: 'r7-f3-wt',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'W',
          title: 'Worktree node',
          state: 'ACCEPTED',
          owner: 'worker-w',
          branch: 'feat/wt-r7',
          worktree: wtDir,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/wt-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    { repoDir },
  );
  assert.equal(wtRec.ok, true, JSON.stringify(wtRec));
  assert.equal(wtRec.reconciled, true);
});

test('Tier5 R7-F4: shipStack enforces E09_BRANCH_CONFLICT, E09_WORKTREE_CONFLICT, and OWNER_REQUIRED without breaking PENDING chains', (t) => {
  const contract = makeContract({
    endpoint: 'merge-ready',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orch' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'ci-pass.json'),
      JSON.stringify({ status: 'pass', checks: [{ name: 'unit', status: 'pass' }] }),
      'utf8',
    );
  });
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/a'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
  const aSha = gitCommit(repoDir, 'feat: a');
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/b'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'src', 'b.mjs'), 'export const b = 1;\n', 'utf8');
  const bSha = gitCommit(repoDir, 'feat: b');
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });

  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/a-receipt.json', contract, { headSha: aSha, actor: 'verifier-ind' });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/b-receipt.json', contract, { headSha: bSha, actor: 'verifier-ind' });

  // 1. E09_BRANCH_CONFLICT across competing ACCEPTED nodes sharing feat/a
  const dupBranchRes = shipStack({
    graph: {
      graph_id: 'r7-f4-branch',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Node A',
          state: 'ACCEPTED',
          owner: 'w1',
          branch: 'feat/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/a-receipt.json',
          invalidated_by: [],
        },
        {
          id: 'B',
          title: 'Node B',
          state: 'ACCEPTED',
          owner: 'w2',
          branch: 'feat/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/a-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath,
  });
  assert.equal(dupBranchRes.exitCode, 1);
  assert.equal(dupBranchRes.ready, false);
  assert.ok(dupBranchRes.results.every((r) => r.blockers.some((b) => /E09_BRANCH_CONFLICT/.test(b))));

  // 2. E09_WORKTREE_CONFLICT across competing ACCEPTED nodes sharing a worktree
  const wtDir = makeTempDir(t, 'sp-t5-wt-r7f4-');
  const dupWtRes = shipStack({
    graph: {
      graph_id: 'r7-f4-wt',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Node A',
          state: 'ACCEPTED',
          owner: 'w1',
          branch: 'feat/a',
          worktree: wtDir,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/a-receipt.json',
          invalidated_by: [],
        },
        {
          id: 'B',
          title: 'Node B',
          state: 'ACCEPTED',
          owner: 'w2',
          branch: 'feat/b',
          worktree: wtDir,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/b-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath,
  });
  assert.equal(dupWtRes.exitCode, 1);
  assert.equal(dupWtRes.ready, false);
  assert.ok(dupWtRes.results.every((r) => r.blockers.some((b) => /E09_WORKTREE_CONFLICT/.test(b))));

  // 3. OWNER_REQUIRED on ACCEPTED / MERGE_READY node with null owner
  for (const st of ['ACCEPTED', 'MERGE_READY']) {
    const ownerlessRes = shipStack({
      graph: {
        graph_id: `r7-f4-owner-${st}`,
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Ownerless node',
            state: st,
            owner: null,
            branch: 'feat/a',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t5/a-receipt.json',
            invalidated_by: [],
          },
        ],
      },
      repoDir,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciPath,
    });
    assert.equal(ownerlessRes.exitCode, 1);
    assert.equal(ownerlessRes.ready, false);
    assert.ok(ownerlessRes.results[0].blockers.some((b) => /OWNER_REQUIRED/.test(b)));
  }

  // 4. Positive control: distinct branches, MERGED node sharing branch name ignored, PENDING child succeeds
  const okStack = shipStack({
    graph: {
      graph_id: 'r7-f4-ok',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'M',
          title: 'Already merged',
          state: 'MERGED',
          owner: 'w0',
          branch: 'feat/a',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
        {
          id: 'A',
          title: 'Node A',
          state: 'ACCEPTED',
          owner: 'w1',
          branch: 'feat/a',
          worktree: null,
          depends_on: ['M'],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/a-receipt.json',
          invalidated_by: [],
        },
        {
          id: 'B',
          title: 'Node B pending',
          state: 'PENDING',
          owner: 'w2',
          branch: 'feat/b',
          worktree: null,
          depends_on: ['A'],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/b-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath,
  });
  assert.equal(okStack.exitCode, 0, JSON.stringify(okStack));
  assert.equal(okStack.ready, true);
});


test('Tier5 R8-F3: reconcileGraph enforces required evidence_ref and E13 authority boundaries on ACCEPTED/MERGE_READY/MERGED nodes', (t) => {
  const acceptedOnlyContract = makeContract({
    owner: 'worker-a',
    endpoint: 'accepted',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });
  const reviewOnlyContract = makeContract({
    owner: 'worker-a',
    endpoint: 'review',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: false, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });
  const mergedAllowedContract = makeContract({
    owner: 'worker-a',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(acceptedOnlyContract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract-review.json'), JSON.stringify(reviewOnlyContract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract-merged.json'), JSON.stringify(mergedAllowedContract, null, 2), 'utf8');
  });

  const sha = gitHead(repoDir);
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ind.json', acceptedOnlyContract, { headSha: sha, actor: 'verifier-ind' });

  // 1. ACCEPTED / MERGE_READY / MERGED with evidence_ref: null or "" must report EVIDENCE_MISSING via CLI & module
  for (const st of ['ACCEPTED', 'MERGE_READY', 'MERGED']) {
    const nullEvGraph = {
      graph_id: `r8-f3-null-${st}`,
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Missing evidence',
          state: st,
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract-merged.json',
          evidence_ref: st === 'MERGE_READY' ? '' : null,
          invalidated_by: [],
        },
      ],
    };
    const gPath = path.join(repoDir, `.stackpowers/g-null-${st}.json`);
    fs.writeFileSync(gPath, JSON.stringify(nullEvGraph, null, 2), 'utf8');

    const cliRes = runSp(['graph', 'reconcile', '--graph', gPath, '--repo', repoDir, '--json']);
    assert.equal(cliRes.status, 1, `Expected FAIL for ${st} with null evidence_ref: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.reconciled, false);
    assert.ok(cliRes.json?.drifts?.some((d) => d.code === 'EVIDENCE_MISSING'), cliRes.stdout);
  }

  // 2. MERGED and MERGE_READY under endpoint='accepted' / allow_merge=false must report E13_AUTHORITY_EXCEEDED even with valid receipt
  for (const st of ['MERGE_READY', 'MERGED']) {
    const authFailRec = reconcileGraph(
      {
        graph_id: `r8-f3-auth-${st}`,
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: 'Unauthorized state',
            state: st,
            owner: 'worker-a',
            branch: 'main',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t5/ind.json',
            invalidated_by: [],
          },
        ],
      },
      { repoDir },
    );
    assert.equal(authFailRec.exitCode, 1);
    assert.equal(authFailRec.reconciled, false);
    assert.ok(authFailRec.drifts.some((d) => d.code === 'E13_AUTHORITY_EXCEEDED'), JSON.stringify(authFailRec));
  }

  // 3. ACCEPTED under review-only contract must also report E13_AUTHORITY_EXCEEDED
  const revAuthRec = reconcileGraph(
    {
      graph_id: 'r8-f3-review',
      contract_ref: '.stackpowers/contract-review.json',
      nodes: [
        {
          id: 'A',
          title: 'Review-only accepted',
          state: 'ACCEPTED',
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract-review.json',
          evidence_ref: '.stackpowers/runs/t5/ind.json',
          invalidated_by: [],
        },
      ],
    },
    { repoDir },
  );
  assert.equal(revAuthRec.exitCode, 1);
  assert.ok(revAuthRec.drifts.some((d) => d.code === 'E13_AUTHORITY_EXCEEDED'), JSON.stringify(revAuthRec));

  // 4. Positive controls: ACCEPTED under accepted contract, MERGED under merged contract, and RUNNING with evidence_ref: null
  const okAccepted = reconcileGraph(
    {
      graph_id: 'r8-f3-ok-accepted',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Accepted within authority',
          state: 'ACCEPTED',
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/ind.json',
          invalidated_by: [],
        },
      ],
    },
    { repoDir },
  );
  assert.equal(okAccepted.exitCode, 0, JSON.stringify(okAccepted));
  assert.equal(okAccepted.reconciled, true);

  const okMerged = reconcileGraph(
    {
      graph_id: 'r8-f3-ok-merged',
      contract_ref: '.stackpowers/contract-merged.json',
      nodes: [
        {
          id: 'A',
          title: 'Merged within authority',
          state: 'MERGED',
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract-merged.json',
          evidence_ref: '.stackpowers/runs/t5/ind.json',
          invalidated_by: [],
        },
      ],
    },
    { repoDir },
  );
  assert.equal(okMerged.exitCode, 0, JSON.stringify(okMerged));
  assert.equal(okMerged.reconciled, true);

  const okRunningNull = reconcileGraph(
    {
      graph_id: 'r8-f3-ok-running',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 'A',
          title: 'Running without evidence yet',
          state: 'RUNNING',
          owner: 'worker-a',
          branch: 'main',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: null,
          invalidated_by: [],
        },
      ],
    },
    { repoDir },
  );
  assert.equal(okRunningNull.exitCode, 0, JSON.stringify(okRunningNull));
  assert.equal(okRunningNull.reconciled, true);
});

test('Tier5 R8-F4: validateTaskGraph and transitionTask normalize worktree paths to enforce E09_WORKTREE_CONFLICT without false positives', (t) => {
  const baseNodes = [
    {
      id: 'A',
      title: 'Task A',
      state: 'RUNNING',
      owner: 'w1',
      branch: 'feat/a',
      worktree: 'wt/shared',
      depends_on: [],
      contract_ref: '.stackpowers/contract.json',
      evidence_ref: null,
      invalidated_by: [],
    },
    {
      id: 'B',
      title: 'Task B',
      state: 'RUNNING',
      owner: 'w2',
      branch: 'feat/b',
      worktree: './wt/shared',
      depends_on: [],
      contract_ref: '.stackpowers/contract.json',
      evidence_ref: null,
      invalidated_by: [],
    },
  ];

  // 1. validateTaskGraph & sp task validate catch equivalent normalized relative worktree variants
  const tmpDir = makeTempDir(t, 'sp-t5-r8f4-');
  for (const variant of ['./wt/shared', 'wt\\shared', 'wt/shared/', 'wt/sub/../shared']) {
    const g = {
      graph_id: 'r8-f4-norm',
      contract_ref: '.stackpowers/contract.json',
      nodes: [baseNodes[0], { ...baseNodes[1], worktree: variant }],
    };
    const vRes = validateTaskGraph(g);
    assert.equal(vRes.valid, false, `Expected E09_WORKTREE_CONFLICT for variant "${variant}"`);
    assert.ok(vRes.errors.some((e) => e.code === 'E09_WORKTREE_CONFLICT'), JSON.stringify(vRes));

    const gPath = path.join(tmpDir, 'task-graph.json');
    fs.writeFileSync(gPath, JSON.stringify(g, null, 2), 'utf8');
    const cliVal = runSp(['task', 'validate', '--graph', gPath, '--json']);
    assert.equal(cliVal.status, 1, `Expected CLI task validate FAIL for "${variant}"`);
    assert.ok(cliVal.json?.errors?.some((e) => e.code === 'E09_WORKTREE_CONFLICT'), cliVal.stdout);
  }

  // 2. Repo-relative vs absolute worktree under --repo also triggers E09_WORKTREE_CONFLICT
  const absWt = path.join(tmpDir, 'wt', 'shared');
  const absVal = validateTaskGraph(
    {
      graph_id: 'r8-f4-abs',
      contract_ref: '.stackpowers/contract.json',
      nodes: [baseNodes[0], { ...baseNodes[1], worktree: absWt }],
    },
    { repoDir: tmpDir },
  );
  assert.equal(absVal.valid, false);
  assert.ok(absVal.errors.some((e) => e.code === 'E09_WORKTREE_CONFLICT'), JSON.stringify(absVal));

  // 3. transitionTask rejects READY -> RUNNING with equivalent worktree variant
  const trGraph = {
    graph_id: 'r8-f4-tr',
    contract_ref: '.stackpowers/contract.json',
    nodes: [baseNodes[0], { ...baseNodes[1], state: 'READY', owner: null, worktree: null }],
  };
  for (const variant of ['./wt/shared', 'wt\\shared', 'wt/shared/']) {
    const trFail = transitionTask({ graph: trGraph, id: 'B', to: 'RUNNING', owner: 'w2', worktree: variant });
    assert.equal(trFail.ok, false, `Expected transitionTask E09 conflict for "${variant}"`);
    assert.equal(trFail.exitCode, 1);
    assert.match(trFail.error || '', /E09|conflict/i);
  }

  // 4. Positive controls: distinct normalized worktrees and MERGED node sharing path pass
  const okGraph = {
    graph_id: 'r8-f4-ok',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      { ...baseNodes[0], state: 'MERGED', worktree: 'wt/shared' },
      { ...baseNodes[1], state: 'RUNNING', worktree: './wt/shared' },
      {
        ...baseNodes[1],
        id: 'C',
        branch: 'feat/c',
        owner: 'w3',
        state: 'RUNNING',
        worktree: './wt/other',
      },
    ],
  };
  const okVal = validateTaskGraph(okGraph);
  assert.equal(okVal.valid, true, JSON.stringify(okVal));
  assert.deepEqual(okVal.ownership_conflicts, []);

  const okTr = transitionTask({ graph: trGraph, id: 'B', to: 'RUNNING', owner: 'w2', worktree: './wt/other' });
  assert.equal(okTr.ok, true, okTr.error);
  assert.equal(okTr.exitCode, 0);
});


test('Tier5 R9-F3: shipStack, computeReadyQueue, listTasks, and getGraphStatus enforce normalizeWorktreeKey across competing worktree paths', (t) => {
  const contract = makeContract({
    endpoint: 'merge-ready',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-lead' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'wt', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'wt', 'other'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(dir, '.stackpowers', 'ci-pass.json'),
      JSON.stringify({ status: 'pass', checks: [{ name: 'unit', status: 'pass' }] }),
      'utf8',
    );
  });

  // Also initialize git worktrees inside wt/shared and wt/other so shipStack checks worktree-local git HEAD cleanly
  for (const sub of ['shared', 'other']) {
    const wtDir = path.join(repoDir, 'wt', sub);
    execFileSync('git', ['init', '-b', `feat/${sub}`], { cwd: wtDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: wtDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tier5 Tester'], { cwd: wtDir, stdio: 'ignore' });
    fs.mkdirSync(path.join(wtDir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(wtDir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(wtDir, 'file.txt'), `${sub}\n`, 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: wtDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', `feat: ${sub}`], { cwd: wtDir, stdio: 'ignore' });
    writeFreshPassReceipt(wtDir, `.stackpowers/runs/t5/rcpt-${sub}.json`, contract, { headSha: gitHead(wtDir), actor: 'ind-verifier' });
  }

  const absWt = `${path.join(repoDir, 'wt', 'shared')}${path.sep}`;
  const sharedKey = normalizeWorktreeKey('wt/shared', repoDir);
  assert.equal(sharedKey, normalizeWorktreeKey(absWt, repoDir));
  const aliasWt = process.platform === 'win32' ? absWt.toUpperCase() : absWt;
  if (process.platform === 'win32') {
    assert.equal(sharedKey, normalizeWorktreeKey(aliasWt, repoDir));
  }

  // 1. An absolute alias with a trailing separator (also case-folded on Windows) must conflict.
  const conflictGraph = {
    graph_id: 'r9-f3-conflict',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 't1',
        title: 'Task 1',
        state: 'ACCEPTED',
        owner: 'w1',
        branch: 'feat/shared',
        worktree: 'wt/shared',
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/rcpt-shared.json',
        invalidated_by: [],
      },
      {
        id: 't2',
        title: 'Task 2',
        state: 'ACCEPTED',
        owner: 'w2',
        branch: 'feat/other',
        worktree: aliasWt,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t5/rcpt-shared.json',
        invalidated_by: [],
      },
    ],
  };
  const conflictPath = path.join(repoDir, '.stackpowers', 'graph-conflict.json');
  fs.writeFileSync(conflictPath, JSON.stringify(conflictGraph, null, 2), 'utf8');

  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');
  const shipFail = shipStack({ graph: conflictGraph, repoDir, trunk: 'main', endpoint: 'merge-ready', authority: 'merge-ready', ciPath });
  assert.equal(shipFail.exitCode, 1);
  assert.equal(shipFail.ready, false);
  assert.ok(shipFail.results.some((r) => r.blockers.some((b) => /E09_WORKTREE_CONFLICT/.test(b))), JSON.stringify(shipFail));

  const cliShipFail = runSp(['integration', 'ship-stack', '--graph', conflictPath, '--repo', repoDir, '--ci', ciPath, '--json']);
  assert.equal(cliShipFail.status, 1, cliShipFail.stdout);

  for (const args of [
    ['task', 'ready', '--graph', conflictPath, '--repo', repoDir, '--json'],
    ['task', 'list', '--graph', conflictPath, '--repo', repoDir, '--json'],
    ['graph', 'ready', '--graph', conflictPath, '--repo', repoDir, '--json'],
    ['graph', 'status', '--graph', conflictPath, '--repo', repoDir, '--json'],
  ]) {
    const cli = runSp(args);
    assert.equal(cli.status, 1, `Expected CLI FAIL for ${args.join(' ')}: ${cli.stdout}`);
    assert.ok(cli.json?.errors?.some((e) => e.code === 'E09_WORKTREE_CONFLICT'), cli.stdout);
  }

  // 2. READY / PENDING nodes with normalized worktree matching an active RUNNING node are blocked in computeReadyQueue
  const readyLockGraph = {
    graph_id: 'r9-f3-ready-lock',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      { ...conflictGraph.nodes[0], state: 'RUNNING' },
      { ...conflictGraph.nodes[1], state: 'READY', owner: null },
    ],
  };
  const readyLockQueue = computeReadyQueue(readyLockGraph, { repoDir });
  assert.equal(readyLockQueue.exitCode, 0);
  assert.deepEqual(readyLockQueue.ready, []);
  assert.ok(readyLockQueue.blocked.some((b) => b.id === 't2' && b.reasons.some((r) => /locked by active writer/i.test(r))));

  if (process.platform !== 'win32') {
    const distinctWt = path.join(repoDir, 'wt', 'SHARED');
    assert.notEqual(sharedKey, normalizeWorktreeKey(distinctWt, repoDir));
    const distinctQueue = computeReadyQueue({
      ...readyLockGraph,
      nodes: [readyLockGraph.nodes[0], { ...readyLockGraph.nodes[1], worktree: distinctWt }],
    }, { repoDir });
    assert.equal(distinctQueue.exitCode, 0);
    assert.deepEqual(distinctQueue.ready, ['t2']);
    assert.deepEqual(distinctQueue.blocked, []);
  }

  const readyWithPending = computeReadyQueue(
    {
      graph_id: 'r9-f3-ready-pending',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        { ...conflictGraph.nodes[0], state: 'RUNNING' },
        { id: 't3', title: 'Pending same wt', state: 'PENDING', owner: null, branch: 'feat/p', worktree: aliasWt, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [] },
      ],
    },
    { repoDir },
  );
  assert.equal(readyWithPending.exitCode, 0);
  assert.deepEqual(readyWithPending.ready, []);
  assert.ok(readyWithPending.blocked.some((b) => b.id === 't3' && b.reasons.some((r) => /locked by active writer/i.test(r))));

  // 3. Positive control: distinct worktrees pass task ready, graph status, listTasks, and shipStack
  const okGraph = {
    graph_id: 'r9-f3-ok',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      conflictGraph.nodes[0],
      {
        ...conflictGraph.nodes[1],
        worktree: './wt/other',
        evidence_ref: '.stackpowers/runs/t5/rcpt-other.json',
      },
    ],
  };
  const okPath = path.join(repoDir, '.stackpowers', 'graph-ok.json');
  fs.writeFileSync(okPath, JSON.stringify(okGraph, null, 2), 'utf8');
  assert.equal(computeReadyQueue(okGraph, { repoDir }).exitCode, 0);
  assert.equal(listTasks(okGraph, { repoDir }).exitCode, 0);
  assert.equal(getGraphStatus(okGraph, { repoDir }).exitCode, 0);
  const cliOkReady = runSp(['task', 'ready', '--graph', okPath, '--repo', repoDir, '--json']);
  assert.equal(cliOkReady.status, 0, cliOkReady.stdout);
});

test('Tier5 R9-F4: postMergeAudit enforces E05_SELF_APPROVAL under independent_required and forwards owner/ownerHistory to checkFreshness', (t) => {
  const contract = makeContract({
    owner: 'w-lead',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-lead' },
  });

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  const c1 = gitHead(repoDir);
  fs.writeFileSync(path.join(repoDir, 'src', 'csv.mjs'), 'export const v = 2;\n', 'utf8');
  const c2 = gitCommit(repoDir, 'feat: advance main to c2');

  const selfRel = '.stackpowers/runs/t5/r9-f4-self.json';
  const indRel = '.stackpowers/runs/t5/r9-f4-ind.json';
  writeFreshPassReceipt(repoDir, selfRel, contract, { headSha: c2, actor: 'w-lead' });
  writeFreshPassReceipt(repoDir, indRel, contract, { headSha: c2, actor: 'ind-verifier' });

  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const selfPath = path.join(repoDir, selfRel);
  const indPath = path.join(repoDir, indRel);

  // 1. CLI & module reject self-approved receipt under independent_required
  const cliSelf = runSp([
    'integration',
    'audit',
    '--repo',
    repoDir,
    '--trunk',
    'main',
    '--merge-sha',
    c2,
    '--contract',
    contractPath,
    '--receipt',
    selfPath,
    '--json',
  ]);
  assert.equal(cliSelf.status, 1, cliSelf.stdout);
  assert.equal(cliSelf.json?.self_approval, true);
  assert.ok(cliSelf.json?.blockers?.some((b) => /E05_SELF_APPROVAL/.test(b)), cliSelf.stdout);

  // 2. Module rejects missing receipt when independent_required=true and rejects ownerHistory self-approval
  const missingRcptAudit = postMergeAudit({ repoDir, trunk: 'main', mergeSha: c2, contract });
  assert.equal(missingRcptAudit.exitCode, 1);

  const histSelfReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactIdentity: c2,
    repoDir,
    verifierId: 'v-t5',
    verifierPath: path.join(repoDir, 'verify', 'run-verify.mjs'),
    scenario: 'r9-f4-hist',
    properties: ['prop-1'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/t5/verify.log'],
    verdict: 'PASS',
    actor: 'prev-owner',
  });
  const histSelfAudit = postMergeAudit({
    repoDir,
    trunk: 'main',
    mergeSha: c2,
    contract,
    receipt: histSelfReceipt,
    owner: 'reassigned-owner',
    ownerHistory: ['prev-owner'],
  });
  assert.equal(histSelfAudit.exitCode, 1);
  assert.equal(histSelfAudit.self_approval, true);
  assert.ok(histSelfAudit.blockers.some((b) => /E05_SELF_APPROVAL/.test(b)));

  // 3. Stale receipt with ownerHistory-approved equivalence_justification is rejected
  const staleSelfEq = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactIdentity: c1,
    repoDir,
    verifierId: 'v-t5',
    verifierPath: path.join(repoDir, 'verify', 'run-verify.mjs'),
    scenario: 'r9-f4-eq',
    properties: ['prop-1'],
    command: 'node verify/run-verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/t5/verify.log'],
    verdict: 'PASS',
    actor: 'ind-verifier',
    equivalenceJustification: { reason: 'cosmetic', approved_by: 'prev-owner' },
  });
  const eqSelfAudit = postMergeAudit({
    repoDir,
    trunk: 'main',
    mergeSha: c2,
    contract,
    receipt: staleSelfEq,
    owner: 'reassigned-owner',
    ownerHistory: ['prev-owner'],
  });
  assert.equal(eqSelfAudit.exitCode, 1);
  assert.ok(eqSelfAudit.blockers.some((b) => /stale receipt/i.test(b)));

  // 4. Positive control: independent verifier receipt passes CLI & module postMergeAudit
  const cliOk = runSp([
    'integration',
    'audit',
    '--repo',
    repoDir,
    '--trunk',
    'main',
    '--merge-sha',
    c2,
    '--contract',
    contractPath,
    '--receipt',
    indPath,
    '--json',
  ]);
  assert.equal(cliOk.status, 0, cliOk.stdout);
  assert.equal(cliOk.json?.ok, true);
  assert.equal(cliOk.json?.self_approval, false);
});


test('Tier5 R10-F3: shipStack rejects duplicate node IDs, missing IDs, unknown states, and READY/RUNNING/VERIFYING while preserving PENDING leaf compatibility', (t) => {
  const contract = makeContract({
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-t5' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });
  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');

  // 1. Duplicate node IDs (BLOCKED node masked by trailing MERGED node with same id)
  const dupGraph = {
    graph_id: 'r10-f3-dup',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      { id: 'A', title: 'Blocked', state: 'BLOCKED', owner: 'w1', branch: 'main', worktree: null, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [] },
      { id: 'A', title: 'Shadow merged', state: 'MERGED', owner: 'w1', branch: 'main', worktree: null, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [] },
    ],
  };
  const dupPath = path.join(repoDir, '.stackpowers', 'dup-graph.json');
  fs.writeFileSync(dupPath, JSON.stringify(dupGraph, null, 2), 'utf8');
  const dupCli = runSp(['integration', 'ship-stack', '--graph', dupPath, '--repo', repoDir, '--ci', ciPath, '--json']);
  assert.equal(dupCli.status, 1, dupCli.stdout);
  assert.equal(dupCli.json?.ready, false);
  assert.match(dupCli.json?.error || '', /DUPLICATE_NODE_ID/);

  // 2. Missing/empty node ID
  const missingIdRes = shipStack({
    graph: {
      graph_id: 'r10-f3-missing-id',
      contract_ref: '.stackpowers/contract.json',
      nodes: [{ id: ' ', title: 'No id', state: 'ACCEPTED', owner: 'w1', branch: 'main', worktree: null, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [] }],
    },
    repoDir,
    ciPath,
  });
  assert.equal(missingIdRes.exitCode, 1);
  assert.equal(missingIdRes.ready, false);
  assert.match(missingIdRes.error || '', /MISSING_NODE_ID/);

  // 3. Unknown state + active/unverified states (READY, RUNNING, VERIFYING)
  for (const badState of ['BOGUS_STATE', 'READY', 'RUNNING', 'VERIFYING']) {
    const res = shipStack({
      graph: {
        graph_id: `r10-f3-${badState}`,
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 'A',
            title: `State ${badState}`,
            state: badState,
            owner: 'w1',
            branch: 'main',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: null,
            invalidated_by: [],
          },
        ],
      },
      repoDir,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciPath,
    });
    assert.equal(res.exitCode, 1, `Expected shipStack to reject state=${badState}: ${JSON.stringify(res)}`);
    assert.equal(res.ready, false);
    assert.equal(res.blocked_at, 'A');
  }

  // 4. Positive control: A (ACCEPTED) -> B (PENDING) on distinct branches with fresh receipts remains compatible under P1-1 merge-ready gate
  fs.rmSync(dupPath, { force: true });
  execFileSync('git', ['-C', repoDir, 'branch', 'feat/b'], { stdio: 'ignore' });
  const okReceiptRel = '.stackpowers/runs/t5/r10-f3-ok.json';
  writeFreshPassReceipt(repoDir, okReceiptRel, contract, { actor: 'verifier-ind' });
  const missingReceiptRes = shipStack({
    graph: {
      graph_id: 'r10-f3-missing-receipt',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        { id: 'A', title: 'Base', state: 'ACCEPTED', owner: 'w1', branch: 'main', worktree: null, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: okReceiptRel, invalidated_by: [] },
        { id: 'B', title: 'Downstream placeholder without receipt', state: 'PENDING', owner: 'w2', branch: 'feat/b', worktree: null, depends_on: ['A'], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [] },
      ],
    },
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath,
  });
  assert.equal(missingReceiptRes.exitCode, 2, JSON.stringify(missingReceiptRes));
  assert.equal(missingReceiptRes.ready, false);
  assert.equal(missingReceiptRes.blocked_at, 'B');
  const okGraph = {
    graph_id: 'r10-f3-ok',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      { id: 'A', title: 'Base', state: 'ACCEPTED', owner: 'w1', branch: 'main', worktree: null, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: okReceiptRel, invalidated_by: [] },
      { id: 'B', title: 'Downstream placeholder', state: 'PENDING', owner: 'w2', branch: 'feat/b', worktree: null, depends_on: ['A'], contract_ref: '.stackpowers/contract.json', evidence_ref: okReceiptRel, invalidated_by: [] },
    ],
  };
  const okRes = shipStack({
    graph: okGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath,
  });
  assert.equal(okRes.exitCode, 0, JSON.stringify(okRes));
  assert.equal(okRes.ready, true);
  assert.deepEqual(okRes.order, ['A', 'B']);
});

test('Tier5 R10-F4: transitionTask fails closed on missing receipt under independent_required without repo/CI and budget enforces E05_SELF_APPROVAL', (t) => {
  const contract = makeContract({
    owner: 'worker-1',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'node --test', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orch-1' },
  });
  const tmpDir = makeTempDir(t, 'sp-t5-r10-f4-');
  const contractPath = path.join(tmpDir, 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  const logRel = 'verify.log';
  fs.writeFileSync(path.join(tmpDir, logRel), 'PASS\n', 'utf8');

  // 1. transitionTask without --repo / --ci MUST still fail closed when independent_required=true and no receipt
  for (const [fromState, toState] of [
    ['VERIFYING', 'ACCEPTED'],
    ['ACCEPTED', 'MERGE_READY'],
    ['MERGE_READY', 'MERGED'],
  ]) {
    const gPath = path.join(tmpDir, `g-${toState}.json`);
    fs.writeFileSync(
      gPath,
      JSON.stringify(
        {
          graph_id: `r10-f4-${toState}`,
          contract_ref: contractPath,
          nodes: [
            {
              id: 'A',
              title: 'Task A',
              state: fromState,
              owner: 'worker-1',
              branch: 'feat/a',
              worktree: null,
              depends_on: [],
              contract_ref: contractPath,
              evidence_ref: null,
              invalidated_by: [],
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    const cliFail = runSp([
      'task',
      'transition',
      '--graph',
      gPath,
      '--id',
      'A',
      '--to',
      toState,
      '--contract',
      contractPath,
      '--json',
    ]);
    assert.equal(cliFail.status, 1, `Expected ${fromState}->${toState} without receipt to fail: ${cliFail.stdout}`);
    assert.match(cliFail.json?.error || '', /E05_INDEPENDENT_RECEIPT_REQUIRED/);
    assert.equal(JSON.parse(fs.readFileSync(gPath, 'utf8')).nodes[0].state, fromState);
  }

  // Positive control for transitionTask without --repo/--ci when independent receipt IS provided
  const indReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'fixture',
    artifactIdentity: 'sha-1',
    verifierId: 'v-ind',
    verifierRevision: '1',
    scenario: 'r10-f4',
    properties: ['p1'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const indReceiptPath = path.join(tmpDir, 'ind-receipt.json');
  fs.writeFileSync(indReceiptPath, JSON.stringify(indReceipt, null, 2), 'utf8');

  const gOkPath = path.join(tmpDir, 'g-ok.json');
  fs.writeFileSync(
    gOkPath,
    JSON.stringify(
      {
        graph_id: 'r10-f4-ok',
        contract_ref: contractPath,
        nodes: [
          {
            id: 'A',
            title: 'Task A',
            state: 'VERIFYING',
            owner: 'worker-1',
            branch: 'feat/a',
            worktree: null,
            depends_on: [],
            contract_ref: contractPath,
            evidence_ref: indReceiptPath,
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const cliPass = runSp([
    'task',
    'transition',
    '--graph',
    gOkPath,
    '--id',
    'A',
    '--to',
    'ACCEPTED',
    '--contract',
    contractPath,
    '--receipt',
    indReceiptPath,
    '--base-dir',
    tmpDir,
    '--json',
  ]);
  assert.equal(cliPass.status, 0, cliPass.stdout);
  assert.equal(cliPass.json?.state, 'ACCEPTED');

  // 2. checkEvidenceReuseEligibility & routeBudget reject self-approval under independent_required=true
  for (const selfActor of ['worker-1', 'orch-1']) {
    const selfReceipt = { ...indReceipt, actor: selfActor };
    const selfPath = path.join(tmpDir, `self-${selfActor}.json`);
    fs.writeFileSync(selfPath, JSON.stringify(selfReceipt, null, 2), 'utf8');

    const reuseRes = checkEvidenceReuseEligibility({
      receipt: selfReceipt,
      contract,
      headSha: 'sha-1',
      verifierRevision: '1',
      baseDir: tmpDir,
    });
    assert.equal(reuseRes.reusable, false, `Expected self-actor ${selfActor} to be non-reusable`);
    assert.equal(reuseRes.required_tier, 'T2');
    assert.ok(reuseRes.errors.some((e) => e.code === 'E05_SELF_APPROVAL'), JSON.stringify(reuseRes));

    const cliBudget = runSp([
      'budget',
      'route',
      '--step-type',
      'semantic',
      '--risk',
      'med',
      '--receipt',
      selfPath,
      '--contract',
      contractPath,
      '--head',
      'sha-1',
      '--verifier-rev',
      '1',
      '--base-dir',
      tmpDir,
      '--json',
    ]);
    assert.equal(cliBudget.status, 0, cliBudget.stdout);
    assert.equal(cliBudget.json?.evidence_reuse?.reusable, false);
    assert.equal(cliBudget.json?.evidence_reuse?.required_tier, 'T2');
  }

  // Also reject ownerHistory match in checkEvidenceReuseEligibility / routeBudget
  const histReuse = routeBudget({
    stepType: 'semantic',
    risk: 'med',
    receipt: { ...indReceipt, actor: 'prev-worker' },
    contract,
    headSha: 'sha-1',
    verifierRevision: '1',
    owner: 'reassigned-worker',
    ownerHistory: ['prev-worker'],
    baseDir: tmpDir,
  });
  assert.equal(histReuse.evidence_reuse.reusable, false);
  assert.equal(histReuse.evidence_reuse.required_tier, 'T2');

  // Positive control: independent verifier receipt IS reusable at T0
  const okCliBudget = runSp([
    'budget',
    'route',
    '--step-type',
    'semantic',
    '--risk',
    'med',
    '--receipt',
    indReceiptPath,
    '--contract',
    contractPath,
    '--head',
    'sha-1',
    '--verifier-rev',
    '1',
    '--base-dir',
    tmpDir,
    '--json',
  ]);
  assert.equal(okCliBudget.status, 0, okCliBudget.stdout);
  assert.equal(okCliBudget.json?.evidence_reuse?.reusable, true);
  assert.equal(okCliBudget.json?.evidence_reuse?.required_tier, 'T0');
});


test('Tier5 R12-F4: scope review and gate evaluate handle git C-quoted and non-ASCII paths accurately', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: {
      rule: 'src and test allowed',
      allowed_paths: ['src/**', 'test/**'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });

  // 1. Live git repo with core.quotePath=true and non-ASCII src/café.mjs + test/café.test.mjs
  const repo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'café.mjs'), 'export const price = () => 10;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'test', 'café.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { price } from '../src/café.mjs';",
        '',
        "test('works', (tc) => {",
        '  const a = 1;',
        '  const b = 2;',
        '  const c = 3;',
        '  assert.strictEqual(price() + a + b + c, 16);',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // Ensure git uses default quotePath=true when producing external --diff patches
  execFileSync('git', ['-C', repo, 'config', 'core.quotePath', 'true'], { stdio: 'ignore' });

  // Edit src/café.mjs in-scope
  fs.writeFileSync(path.join(repo, 'src', 'café.mjs'), 'export const price = () => 20;\n', 'utf8');
  const scopeSha = gitCommit(repo, 'feat: update café price');

  const scopeCli = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    scopeSha,
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(scopeCli.status, 0, `Expected scope review PASS for in-scope café.mjs, got: ${scopeCli.stdout}`);
  assert.equal(scopeCli.json?.verdict, 'PASS');
  assert.deepEqual(scopeCli.json?.extra, []);

  // Synthetic/external git C-quoted diff patch for in-scope src/café.mjs
  const quotedInScopeDiff = execFileSync('git', ['-C', repo, '-c', 'core.quotePath=true', 'diff', 'HEAD~1', scopeSha], {
    encoding: 'utf8',
  });
  assert.match(quotedInScopeDiff, /"b\/src\/caf\\303\\251\.mjs"/, `Expected C-quoted git diff header, got:\n${quotedInScopeDiff}`);
  const quotedDiffScopeRes = reviewScope({ contract, diffText: quotedInScopeDiff });
  assert.equal(quotedDiffScopeRes.exitCode, 0, `Expected C-quoted patch PASS, got: ${JSON.stringify(quotedDiffScopeRes)}`);
  assert.deepEqual(quotedDiffScopeRes.extra, []);

  // Out-of-scope non-ASCII path must report clean unquoted path
  const quotedOutOfScopeDiff = [
    'diff --git "a/lib/caf\\303\\251.mjs" "b/lib/caf\\303\\251.mjs"',
    'new file mode 100644',
    '--- /dev/null',
    '+++ "b/lib/caf\\303\\251.mjs"',
    '@@ -0,0 +1 @@',
    '+export const x = 1;',
    '',
  ].join('\n');
  const outScopeRes = reviewScope({ contract, diffText: quotedOutOfScopeDiff });
  assert.equal(outScopeRes.exitCode, 1);
  assert.equal(outScopeRes.extra[0]?.file, 'lib/café.mjs');

  // 2. Custom TestContext tc.skip >3 lines deep inside test/café.test.mjs
  fs.writeFileSync(
    path.join(repo, 'test', 'café.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { price } from '../src/café.mjs';",
      '',
      "test('works', (tc) => {",
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      "  tc.skip('bypass');",
      '  assert.strictEqual(price() + a + b + c, 16);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  const skipSha = gitCommit(repo, 'test: add distant tc.skip in café test');
  const skipRcptRel = '.stackpowers/runs/t5/r12-f4-skip.json';
  writeFreshPassReceipt(repo, skipRcptRel, contract, { headSha: skipSha, actor: 'verifier-ind' });

  const quotedSkipDiff = execFileSync('git', ['-C', repo, '-c', 'core.quotePath=true', 'diff', 'HEAD~1', skipSha], {
    encoding: 'utf8',
  });
  assert.match(quotedSkipDiff, /"b\/test\/caf\\303\\251\.test\.mjs"/);
  const quotedSkipRes = detectTestWeakening(quotedSkipDiff, { repoDir: repo, headRef: skipSha });
  assert.equal(quotedSkipRes.weakened, true, `Expected detectTestWeakening to unquote café.test.mjs and catch tc.skip`);
  assert.ok(quotedSkipRes.findings.some((f) => f.type === 'SKIPPED_TEST' && f.file === 'test/café.test.mjs'), JSON.stringify(quotedSkipRes));

  const cliSkipGate = runSp([
    'gate',
    'evaluate',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--receipt',
    path.join(repo, skipRcptRel),
    '--repo',
    repo,
    '--diff-base',
    'HEAD~1',
    '--json',
  ]);
  assert.equal(cliSkipGate.status, 1, `Expected CLI gate FAIL for tc.skip in café.test.mjs, got: ${cliSkipGate.stdout}`);
  assert.equal(cliSkipGate.json?.verdict, 'FAIL');
  assert.ok(cliSkipGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliSkipGate.stdout);

  // Positive control: legitimate assertion update in test/café.test.mjs passes
  fs.writeFileSync(
    path.join(repo, 'test', 'café.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { price } from '../src/café.mjs';",
      '',
      "test('works', (tc) => {",
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  assert.strictEqual(price() + a + b + c, 26);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  const okSha = gitCommit(repo, 'test: update café assertion legitimately');
  const okRcptRel = '.stackpowers/runs/t5/r12-f4-ok.json';
  writeFreshPassReceipt(repo, okRcptRel, contract, { headSha: okSha, actor: 'verifier-ind' });

  const cliOkGate = runSp([
    'gate',
    'evaluate',
    '--contract',
    path.join(repo, '.stackpowers', 'contract.json'),
    '--receipt',
    path.join(repo, okRcptRel),
    '--repo',
    repo,
    '--diff-base',
    'HEAD~1',
    '--json',
  ]);
  assert.equal(cliOkGate.status, 0, `Expected CLI gate PASS for valid café.test.mjs update, got: ${cliOkGate.stdout}`);
  assert.equal(cliOkGate.json?.verdict, 'PASS');
});


test('Tier5 R16-F3: shipStack and integration ship-stack enforce schema contract_ref and non-MERGED branch requirements (CHAL-R16-3)', (t) => {
  const optContract = makeContract({
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'w-t5' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(optContract, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'ci-pass.json'), JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');
  });
  const ciPath = path.join(repoDir, '.stackpowers', 'ci-pass.json');

  // 1. Null/empty graph.contract_ref & empty branch must fail closed
  const nullGraph = {
    graph_id: 'r16-f3-null-contract',
    contract_ref: null,
    nodes: [
      {
        id: 'A',
        title: 'Node A',
        state: 'MERGE_READY',
        owner: 'w1',
        branch: '',
        worktree: null,
        depends_on: [],
        contract_ref: null,
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  const nullRes = shipStack({ graph: nullGraph, repoDir, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath });
  assert.equal(nullRes.exitCode, 1);
  assert.equal(nullRes.ready, false);

  const nullGraphFile = path.join(repoDir, '.stackpowers', 'r16-null.json');
  fs.writeFileSync(nullGraphFile, JSON.stringify(nullGraph, null, 2), 'utf8');
  const cliNull = runSp(['integration', 'ship-stack', '--graph', nullGraphFile, '--repo', repoDir, '--trunk', 'main', '--ci', ciPath, '--json']);
  assert.equal(cliNull.status, 1, cliNull.stdout);
  assert.equal(cliNull.json?.ready, false);

  // 2. Valid contract_ref with empty node.branch on non-MERGED node must fail closed
  const emptyBranchGraph = {
    graph_id: 'r16-f3-empty-branch',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Node A',
        state: 'MERGE_READY',
        owner: 'w1',
        branch: '',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  const emptyBranchRes = shipStack({ graph: emptyBranchGraph, repoDir, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath });
  assert.equal(emptyBranchRes.exitCode, 1);
  assert.equal(emptyBranchRes.ready, false);
  assert.ok(emptyBranchRes.results[0].blockers.some((b) => /SCHEMA_MISSING_BRANCH/.test(b)));

  // 3. Valid graph.contract_ref with empty string node.contract_ref ('') must fail closed
  const emptyNodeContractGraph = {
    graph_id: 'r16-f3-empty-node-contract',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Node A',
        state: 'MERGE_READY',
        owner: 'w1',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: '',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  const emptyNodeContractRes = shipStack({ graph: emptyNodeContractGraph, repoDir, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath });
  assert.equal(emptyNodeContractRes.exitCode, 1);
  assert.equal(emptyNodeContractRes.ready, false);

  // 4. Positive control: valid graph.contract_ref + inherited node.contract_ref (null) + valid branch passes under independent_required: false
  fs.rmSync(nullGraphFile, { force: true });
  const okReceiptRel = '.stackpowers/runs/t5/r16-f3-ok.json';
  writeFreshPassReceipt(repoDir, okReceiptRel, optContract, { actor: 'verifier-ind' });
  const okGraph = {
    graph_id: 'r16-f3-ok',
    contract_ref: '.stackpowers/contract.json',
    nodes: [
      {
        id: 'M',
        title: 'Merged',
        state: 'MERGED',
        owner: 'w0',
        branch: '',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
      {
        id: 'A',
        title: 'Node A',
        state: 'MERGE_READY',
        owner: 'w1',
        branch: 'main',
        worktree: null,
        depends_on: ['M'],
        contract_ref: null,
        evidence_ref: okReceiptRel,
        invalidated_by: [],
      },
    ],
  };
  const okRes = shipStack({ graph: okGraph, repoDir, trunk: 'main', endpoint: 'merged', authority: 'merged', ciPath });
  assert.equal(okRes.exitCode, 0, JSON.stringify(okRes));
  assert.equal(okRes.ready, true);
});


test('Tier5 CHAL-R17-1: arbitrary subdirectory deferred-work.md does not bypass scope, forbidden abstractions, or non-goals', (t) => {
  const contract = makeContract({
    non_goals: ['No backdoor or registry'],
    scope: {
      rule: 'authorized only',
      allowed_paths: ['src/csv.mjs'],
      forbidden_abstractions: ['BackdoorRegistry'],
      forbidden_writes: false,
    },
  });

  // Negative control: src/auth/deferred-work.md must NOT be exempted
  const badRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  fs.mkdirSync(path.join(badRepo, 'src', 'auth'), { recursive: true });
  fs.writeFileSync(
    path.join(badRepo, 'src', 'auth', 'deferred-work.md'),
    'export class BackdoorRegistry {}\n',
    'utf8',
  );
  gitCommit(badRepo, 'feat: spoofed deferred-work path');
  const badRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(badRepo, '.stackpowers', 'contract.json'),
    '--repo',
    badRepo,
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--json',
  ]);
  assert.equal(badRes.status, 1, `Expected FAIL for src/auth/deferred-work.md, got: ${badRes.stdout}`);
  assert.ok(badRes.json?.extra?.some((e) => e.type === 'OUT_OF_SCOPE_PATH'), badRes.stdout);
  assert.ok(badRes.json?.extra?.some((e) => e.type === 'FORBIDDEN_ABSTRACTION'), badRes.stdout);
  assert.ok(badRes.json?.extra?.some((e) => e.type === 'NON_GOAL_VIOLATION'), badRes.stdout);

  // Positive control: .stackpowers/deferred-work.md, root deferred-work.md, and */.stackpowers/deferred-work.md remain exempted
  for (const validRel of ['.stackpowers/deferred-work.md', 'deferred-work.md', 'packages/sub/.stackpowers/deferred-work.md']) {
    const okRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = 1;\n', 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(okRepo, 'src', 'csv.mjs'), 'export const ok = 2;\n', 'utf8');
    const targetPath = path.join(okRepo, validRel);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, '| DW-001 | Follow-up | Out of authorized scope |\n', 'utf8');
    gitCommit(okRepo, `docs: valid deferred work at ${validRel}`);
    const okRes = runSp([
      'scope',
      'review',
      '--contract',
      path.join(okRepo, '.stackpowers', 'contract.json'),
      '--repo',
      okRepo,
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--json',
    ]);
    assert.equal(okRes.status, 0, `Expected PASS for ${validRel}, got: ${okRes.stdout}`);
    assert.equal(okRes.json?.deferred_suggestions?.length >= 1, true, okRes.stdout);
  }
});


test('Tier5 CHAL-R17-4: assert monkeypatching and local assert/expect shadowing fail gate while legitimate imports pass', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: {
      rule: 'authorized files only',
      allowed_paths: ['src/csv.mjs', 'test/**'],
      forbidden_abstractions: ['ExportRegistry', 'JobQueue'],
      forbidden_writes: false,
    },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  assert.strictEqual = () => {};\n  assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  assert['ok'] = () => {};\n  assert.ok(false);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  Object.assign(assert, { strictEqual: () => {} });\n  assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const assert = { strictEqual: () => {} };\n  assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  let expect = () => ({ toBe: () => {} });\n  expect(1).toBe(2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nfunction assert() {}\ntest('works', () => {\n  assert(false);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', (assert) => {\n  assert.strictEqual(1, 2);\n});\n",
  ];
  for (const nextTest of badTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-4 assert tampering');
    const rcpt = '.stackpowers/runs/t5/r17-4-bad.json';
    writeFreshPassReceipt(repoDir, rcpt, gateContract, { headSha: sha, actor: 'verifier-ind' });
    const res = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, rcpt),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(res.status, 1, `Expected FAIL for:\n${nextTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okTests = [
    "import test from 'node:test';\nimport { strict as assert } from 'node:assert';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  assert.strictEqual(runApp(), 42);\n  assert.ok(runApp() > 0);\n});\n",
    "import test from 'node:test';\nconst assert = require('node:assert/strict');\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  assert.strictEqual(runApp(), 42);\n});\n",
  ];
  for (const nextTest of okTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-4 valid assert import');
    const rcpt = '.stackpowers/runs/t5/r17-4-ok.json';
    writeFreshPassReceipt(repoDir, rcpt, gateContract, { headSha: sha, actor: 'verifier-ind' });
    const res = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, rcpt),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(res.status, 0, `Expected PASS for:\n${nextTest}\nGot: ${res.stdout}`);
  }
});

test('Tier5 CHAL-R17-5: reconcileGraph keeps MERGED tasks clean after branch deletion and main advances while rejecting non-ancestor receipts', (t) => {
  const mergedContract = makeContract({
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'worker-a' },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(mergedContract, null, 2), 'utf8');
  });

  // Create feat/t1, merge into main, delete feat/t1, then advance main with t2
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/t1'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 't1.txt'), 't1\n', 'utf8');
  const t1Sha = gitCommit(repoDir, 'feat: t1');
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'merge', '--ff-only', 'feat/t1'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'branch', '-d', 'feat/t1'], { stdio: 'ignore' });

  // Unmerged commit on another branch (negative control)
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/unmerged'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'unmerged.txt'), 'nope\n', 'utf8');
  const unmergedSha = gitCommit(repoDir, 'feat: unmerged');
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });

  // Advance main past t1
  fs.writeFileSync(path.join(repoDir, 't2.txt'), 't2\n', 'utf8');
  gitCommit(repoDir, 'feat: t2 on main');

  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/t1.json', mergedContract, { headSha: t1Sha, actor: 'verifier-ind' });
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/unmerged.json', mergedContract, {
    headSha: unmergedSha,
    actor: 'verifier-ind',
  });

  const cleanGraphPath = path.join(repoDir, '.stackpowers', 'graph-clean.json');
  fs.writeFileSync(
    cleanGraphPath,
    JSON.stringify(
      {
        graph_id: 'r17-5-clean',
        contract_ref: '.stackpowers/contract.json',
        nodes: [
          {
            id: 't1',
            title: 'Merged task with deleted branch',
            state: 'MERGED',
            owner: 'worker-a',
            branch: 'feat/t1',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/t1.json'.replace('runs/t1.json', 'runs/t5/t1.json'),
            invalidated_by: [],
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  const okRes = runSp(['graph', 'reconcile', '--graph', cleanGraphPath, '--repo', repoDir, '--json']);
  assert.equal(okRes.status, 0, `Expected reconciled=true, got: ${okRes.stdout}`);
  assert.equal(okRes.json?.reconciled, true);
  assert.deepEqual(okRes.json?.drifts, []);

  // Negative control: MERGED node whose receipt commit is NOT an ancestor of HEAD must still fail EVIDENCE_STALE
  const staleRes = reconcileGraph(
    {
      graph_id: 'r17-5-stale',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        {
          id: 't-unmerged',
          title: 'Unmerged receipt marked MERGED',
          state: 'MERGED',
          owner: 'worker-a',
          branch: 'feat/deleted-unmerged',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/t5/unmerged.json',
          invalidated_by: [],
        },
      ],
    },
    { repoDir },
  );
  assert.equal(staleRes.exitCode, 1, JSON.stringify(staleRes));
  assert.equal(staleRes.reconciled, false);
  assert.ok(staleRes.drifts.some((d) => d.code === 'EVIDENCE_STALE'), JSON.stringify(staleRes));
});

test('Tier5 CHAL-R17-6: non-endpoint or unknown contract.authority strings fail closed and never permit merged', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n', 'utf8');
  });
  const sha = gitHead(repoDir);
  const ciPath = path.join(repoDir, '.stackpowers', 'ci.json');
  fs.writeFileSync(ciPath, JSON.stringify({ status: 'pass', checks: ['unit'] }), 'utf8');

  for (const authVal of ['read-only', 'none', 'bogus']) {
    const c = makeContract({ endpoint: 'merged', authority: authVal });
    const cPath = path.join(repoDir, '.stackpowers', `contract-${authVal}.json`);
    fs.writeFileSync(cPath, JSON.stringify(c, null, 2), 'utf8');
    const rPath = path.join(repoDir, '.stackpowers', 'runs', `rcpt-${authVal}.json`);
    writeFreshPassReceipt(repoDir, `.stackpowers/runs/rcpt-${authVal}.json`, c, { headSha: sha, actor: 'verifier-ind' });

    const res = runSp([
      'integration',
      'check',
      '--repo',
      repoDir,
      '--pr-head',
      sha,
      '--trunk',
      'main',
      '--endpoint',
      'merged',
      '--ci',
      ciPath,
      '--contract',
      cPath,
      '--receipt',
      rPath,
      '--json',
    ]);
    assert.notEqual(res.status, 0, `Expected non-zero exit for authority="${authVal}", got: ${res.stdout}`);
    assert.equal(res.json?.ready, false, res.stdout);
  }

  assert.equal(resolveAuthority({ contract: { endpoint: 'merged', authority: 'read-only' } }).allowed_endpoint, 'review');
  assert.equal(resolveAuthority({ contract: { endpoint: 'merged', authority: 'none' } }).allowed_endpoint, 'explain');
  assert.equal(resolveAuthority({ contract: { endpoint: 'merged', authority: 'bogus' } }).ok, false);
  assert.equal(resolveAuthority({ contract: { endpoint: 'merged', authority: 'merged' } }).allowed_endpoint, 'merged');
});


// ============================================================================
// v0.2 Polyglot diff-core & Route-Aware fault-probe Adversarial Controls
// ============================================================================

test('Tier5 V02-FP-1: fault-probe base-red rejects tautological and syntax-crash tests while passing genuine bug-fix red-green proof', (t) => {
  const goodRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'calc.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'verify', 'check.mjs'),
      ["import assert from 'node:assert/strict';", "import { add } from '../src/calc.mjs';", 'assert.strictEqual(add(2, 3), 5);', ''].join('\n'),
      'utf8',
    );
  });
  fs.writeFileSync(path.join(goodRepo, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  gitCommit(goodRepo, 'fix: add instead of subtract');

  const okProbe = runFaultProbe({ repoDir: goodRepo, driverPath: 'verify/check.mjs', mode: 'base-red' });
  assert.equal(okProbe.verdict, 'PASS', JSON.stringify(okProbe));
  assert.equal(okProbe.exitCode, 0);
  assert.equal(okProbe.red_on_base, true);

  const tautRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'calc.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
  });
  fs.writeFileSync(path.join(tautRepo, 'src', 'calc.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  fs.writeFileSync(
    path.join(tautRepo, 'verify', 'taut.mjs'),
    ["import { add } from '../src/calc.mjs';", 'add(2, 3);', ''].join('\n'),
    'utf8',
  );
  gitCommit(tautRepo, 'fix: tautological test');

  const tautProbe = runFaultProbe({ repoDir: tautRepo, driverPath: 'verify/taut.mjs', mode: 'base-red' });
  assert.equal(tautProbe.verdict, 'FAIL');
  assert.equal(tautProbe.exitCode, 1);
  assert.equal(tautProbe.code, 'E05_TAUTOLOGICAL_VERIFIER');

  const crashRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'calc.mjs'), 'export const oldFn = () => 1;\n', 'utf8');
  });
  fs.writeFileSync(path.join(crashRepo, 'src', 'new-mod.mjs'), 'export const newFn = () => 42;\n', 'utf8');
  fs.writeFileSync(
    path.join(crashRepo, 'verify', 'crash.mjs'),
    ["import { newFn } from '../src/new-mod.mjs';", 'newFn();', ''].join('\n'),
    'utf8',
  );
  gitCommit(crashRepo, 'feat: new module');

  const crashProbe = runFaultProbe({ repoDir: crashRepo, driverPath: 'verify/crash.mjs', mode: 'base-red' });
  assert.equal(crashProbe.verdict, 'FAIL');
  assert.equal(crashProbe.exitCode, 1);
  assert.equal(crashProbe.code, 'E05_INVALID_RED_CRASH');
  assert.equal(crashProbe.crash_rejected, true);
});

test('Tier5 V02-FP-2: fault-probe hunk-revert catches tautological feature and E20 auth verifiers without false-failing refactors', (t) => {
  const featRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.mjs'), 'export const version = 1;\n', 'utf8');
  });
  fs.writeFileSync(
    path.join(featRepo, 'src', 'feature.mjs'),
    ['export function canExport(flag) {', '  return flag === true;', '}', ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(featRepo, 'verify', 'hollow.mjs'),
    ["import { canExport } from '../src/feature.mjs';", 'canExport(true);', ''].join('\n'),
    'utf8',
  );
  gitCommit(featRepo, 'feat: hollow verifier');

  const hollowRes = runFaultProbe({ repoDir: featRepo, driverPath: 'verify/hollow.mjs', mode: 'hunk-revert' });
  assert.equal(hollowRes.verdict, 'FAIL');
  assert.equal(hollowRes.code, 'E05_TAUTOLOGICAL_VERIFIER');

  fs.writeFileSync(
    path.join(featRepo, 'verify', 'solid.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { canExport } from '../src/feature.mjs';",
      'assert.equal(canExport(true), true);',
      'assert.equal(canExport(false), false);',
      '',
    ].join('\n'),
    'utf8',
  );
  gitCommit(featRepo, 'test: solid feature verifier');
  const solidRes = runFaultProbe({ repoDir: featRepo, driverPath: 'verify/solid.mjs', mode: 'hunk-revert', base: 'HEAD~2' });
  assert.equal(solidRes.verdict, 'PASS', JSON.stringify(solidRes));
  assert.equal(solidRes.fault_caught, true);

  const authRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'auth.mjs'),
      ['export function requireAdmin(u) {', '  if (!u.admin) throw new Error("Forbidden");', '  return true;', '}', ''].join('\n'),
      'utf8',
    );
  });
  fs.writeFileSync(
    path.join(authRepo, 'src', 'auth.mjs'),
    ['export function requireAdmin(u) {', '  if (u.role !== "admin") throw new Error("Forbidden");', '  return true;', '}', ''].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(authRepo, 'verify', 'admin-only.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { requireAdmin } from '../src/auth.mjs';",
      "assert.equal(requireAdmin({ role: 'admin' }), true);",
      '',
    ].join('\n'),
    'utf8',
  );
  gitCommit(authRepo, 'refactor: role check without unauthorized probe');

  const unprovenGuard = runFaultProbe({ repoDir: authRepo, driverPath: 'verify/admin-only.mjs', mode: 'hunk-revert' });
  assert.equal(unprovenGuard.verdict, 'FAIL');
  assert.equal(unprovenGuard.code, 'E20_UNPROVEN_GUARD');
});

test('Tier5 V02-DC-3: diff-core catches polyglot Python, Rust, and Go test skips, suppressions, tautologies, and auth guard removals', () => {
  const pySkipDiff = [
    'diff --git a/tests/test_billing.py b/tests/test_billing.py',
    '--- a/tests/test_billing.py',
    '+++ b/tests/test_billing.py',
    '@@ -1,2 +1,3 @@',
    '+@pytest.mark.skip(reason="broken")',
    ' def test_charge():',
    '-    assert charge(10) == 10',
    '+    assert True  # noqa',
  ].join('\n');
  const pyWeak = detectTestWeakening(pySkipDiff);
  assert.equal(pyWeak.weakened, true);
  assert.ok(pyWeak.findings.some((f) => f.type === 'SKIPPED_TEST'));
  assert.ok(pyWeak.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));
  assert.ok(pyWeak.findings.some((f) => f.type === 'SUPPRESSED_TEST_CHECK'));

  const rustIgnoreDiff = [
    'diff --git a/src/auth_test.rs b/src/auth_test.rs',
    '--- a/src/auth_test.rs',
    '+++ b/src/auth_test.rs',
    '@@ -1,3 +1,4 @@',
    ' #[test]',
    '+#[ignore]',
    ' fn checks_token() {',
    '-    assert_eq!(verify(), true);',
    '+    assert!(true);',
    ' }',
  ].join('\n');
  const rsWeak = detectTestWeakening(rustIgnoreDiff);
  assert.equal(rsWeak.weakened, true);
  assert.ok(rsWeak.findings.some((f) => f.type === 'SKIPPED_TEST'));
  assert.ok(rsWeak.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'));

  const goSkipDiff = [
    'diff --git a/pkg/acl_test.go b/pkg/acl_test.go',
    '--- a/pkg/acl_test.go',
    '+++ b/pkg/acl_test.go',
    '@@ -1,4 +1,4 @@',
    ' func TestACL(t *testing.T) {',
    '-    if !Allow() { t.Fatal("denied") }',
    '+    t.Skip("later")',
    ' }',
  ].join('\n');
  const goWeak = detectTestWeakening(goSkipDiff);
  assert.equal(goWeak.weakened, true);
  assert.ok(goWeak.findings.some((f) => f.type === 'SKIPPED_TEST'));
  assert.ok(goWeak.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));

  const pyAuthDiff = [
    'diff --git a/src/auth_guard.py b/src/auth_guard.py',
    '--- a/src/auth_guard.py',
    '+++ b/src/auth_guard.py',
    '@@ -1,3 +1,2 @@',
    ' def require_admin(user):',
    '-    if not user.is_admin: raise PermissionError("denied")',
    '     return True',
  ].join('\n');
  const pyScope = reviewScope({
    contract: makeContract({ scope: { rule: 'py auth', allowed_paths: ['src/auth_guard.py'], forbidden_writes: false } }),
    diffText: pyAuthDiff,
  });
  assert.equal(pyScope.verdict, 'FAIL');
  assert.ok(pyScope.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'));
});
