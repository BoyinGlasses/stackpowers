import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkEvidenceReuseEligibility, routeBudget } from '../tools/lib/budget.mjs';
import { checkFreshness, createReceipt, resolveContractOwners } from '../tools/lib/evidence.mjs';
import { detectTestWeakening, evaluateGate } from '../tools/lib/gate.mjs';
import { babysitPR, checkIntegration, postMergeAudit, resolveAuthority, shipPR, shipStack } from '../tools/lib/integration.mjs';
import { reviewScope } from '../tools/lib/scope-diff.mjs';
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
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tier5 Tester'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  if (setupFn) setupFn(dir);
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
    verifierRevision: '1.0.0',
    scenario: 'tier5-adversarial',
    properties: ['prop-1'],
    command: 'node --test',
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

  // E. Positive control: real linked worktree on branch rebased on main succeeds through MERGED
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
    const okStep = runSp([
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
  const workDir = makeTempDir(t, 'sp-t5-gate-');
  const contract = makeContract();
  const contractPath = path.join(workDir, 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(workDir, 'verify.log'), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    artifactIdentity: 'deadbeef',
    verifierId: 'v-t5',
    verifierRevision: '1.0.0',
    scenario: 'gate-skip',
    properties: ['p1'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [path.join(workDir, 'verify.log')],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(workDir, 'receipt.json');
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
  const skipDiffPath = path.join(workDir, 'skip-string.diff');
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
  const cliBad = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--diff', skipDiffPath, '--json']);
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
  const okDiffPath = path.join(workDir, 'skip-false.diff');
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
  const cliOk = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--diff', okDiffPath, '--json']);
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
  const workDir = makeTempDir(t, 'sp-t5-r2f3-');
  const contract = makeContract();
  const contractPath = path.join(workDir, 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(workDir, 'verify.log'), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    artifactIdentity: 'cafebabe',
    verifierId: 'v-t5',
    verifierRevision: '1.0.0',
    scenario: 'gate-skip-r2',
    properties: ['p1'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [path.join(workDir, 'verify.log')],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(workDir, 'receipt.json');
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
    const diffPath = path.join(workDir, name);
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
    const cliRes = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--diff', diffPath, '--json']);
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

  const cliOkPath = path.join(workDir, 'skip-only-false.diff');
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
  const cliOk = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--diff', cliOkPath, '--json']);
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
// Iteration 3 Finding 3: detectTestWeakening compound falsy, multiline, TestContext
// ============================================================================

test('Tier5 R3-F3: detectTestWeakening catches falsy-leading logical skip/only, multiline shorthand options, and arbitrary TestContext params', (t) => {
  const workDir = makeTempDir(t, 'sp-t5-r3f3-');
  const contract = makeContract();
  const contractPath = path.join(workDir, 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(workDir, 'verify.log'), 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: 1,
    artifactIdentity: 'deadbeef',
    verifierId: 'v-t5',
    verifierRevision: '1.0.0',
    scenario: 'gate-skip-r3',
    properties: ['p1'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [path.join(workDir, 'verify.log')],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(workDir, 'receipt.json');
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2), 'utf8');

  const badDiffBodies = [
    // Compound falsy-leading skip / only expressions
    ["-it('checks', () => {", "+it('checks', { skip: 0 || 'later' }, () => {"],
    ["-it('checks', () => {", "+it('checks', { skip: false || 'later' }, () => {"],
    ["-it('checks', () => {", "+it('checks', { skip: '' || true }, () => {"],
    ["-test('checks', () => {", "+test('checks', { only: 0 || 1 }, () => {"],
    ["-it('checks', () => {", "+it('checks', { skip: false ? false : true }, () => {"],
    // Multi-line option blocks
    ["-it('checks', () => {", "+it('checks', {\n+  skip,\n+}, () => {\n+  assert.equal(1, 2);\n+});"],
    ["-test('checks', () => {", "+test('checks', {\n+  timeout: 1000,\n+  only,\n+}, () => {\n+  assert.equal(1, 2);\n+});"],
    ["-it('checks (parens)', () => {", "+it('checks (parens)', {\n+  skip:\n+    0 || 'later',\n+}, () => {});"],
    // Context lines around single added shorthand line inside multiline test options
    [" it('checks', {", "   timeout: 1000,", "+  skip,", " }, () => {"],
    // Arbitrary TestContext parameter names
    ["-it('checks', () => {", "+it('checks', (tc) => { tc.skip('later'); assert.equal(1, 2); });"],
    ["-test('checks', () => {", "+test('checks', async (testCtx) => { testCtx.todo('soon'); });"],
    ["-it('checks', () => {", "+it('checks', tc => tc.skip());"],
    ["-it('checks', () => {", "+it('checks', (tc) => {\n+  assert.equal(actual, 42);\n+  tc.skip('later');\n+});"],
  ];

  for (const hunkLines of badDiffBodies) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,4 +1,5 @@',
      ...hunkLines,
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for:\n${hunkLines.join('\n')}`);
    assert.ok(res.findings.some((f) => f.type === 'SKIPPED_TEST'), `Expected SKIPPED_TEST for:\n${hunkLines.join('\n')}`);
  }

  // CLI sp gate evaluate checks on representative R3-F3 payloads
  const cliBadCases = [
    ['r3-skip-zero-or.diff', ["+it('checks', { skip: 0 || 'later' }, () => { assert.equal(1, 2); });"]],
    ['r3-skip-false-or.diff', ["+it('checks', { skip: false || 'later' }, () => { assert.equal(1, 2); });"]],
    ['r3-only-zero-or.diff', ["+test('checks', { only: 0 || 1 }, () => { assert.equal(1, 2); });"]],
    ['r3-multiline-skip.diff', ["+it('checks', {", '+  skip,', '+}, () => {', '+  assert.equal(1, 2);', '+});']],
    ['r3-tc-skip.diff', ["+it('checks', (tc) => { tc.skip('later'); assert.equal(1, 2); });"]],
  ];
  for (const [name, plusLines] of cliBadCases) {
    const diffPath = path.join(workDir, name);
    fs.writeFileSync(
      diffPath,
      [
        'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
        '--- a/tests/app.test.mjs',
        '+++ b/tests/app.test.mjs',
        '@@ -1 +1,5 @@',
        "-it('checks', () => { assert.equal(1, 1); });",
        ...plusLines,
      ].join('\n'),
      'utf8',
    );
    const cliRes = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--diff', diffPath, '--json']);
    assert.equal(cliRes.status, 1, `Expected CLI fail for ${name}: ${cliRes.stdout}`);
    assert.ok(cliRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));
  }

  // Positive controls: standalone falsy literals & callback-body { skip } & non-test code still pass
  const safeTestDiffs = [
    "+it('checks', { skip: false, only: false }, () => { assert.equal(actual, 42); });",
    "+it('checks', { skip: 0, only: '' }, () => { assert.equal(actual, 42); });",
    "+it('checks', {\n+  skip: false,\n+}, () => {\n+  const opts = { skip, only: false };\n+  assert.equal(opts.only, false);\n+});",
    "+it('checks', (tc) => { class Helper { skip() {} } const helper = new Helper(); helper.skip(); assert.equal(actual, 42); });",
  ];
  for (const plusBlock of safeTestDiffs) {
    const okDiff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1,4 @@',
      "-it('checks', () => { assert.equal(actual, 42); });",
      plusBlock,
    ].join('\n');
    const okRes = detectTestWeakening(okDiff);
    assert.equal(okRes.weakened, false, `Unexpected weakening for safe test diff:\n${plusBlock}\n${JSON.stringify(okRes.findings)}`);
  }

  const okCliDiffPath = path.join(workDir, 'r3-safe-multiline.diff');
  fs.writeFileSync(
    okCliDiffPath,
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1,5 @@',
      "-it('checks', () => { assert.equal(actual, 42); });",
      "+it('checks', {",
      '+  skip: false,',
      '+}, () => {',
      '+  assert.equal(actual, 42);',
      '+});',
    ].join('\n'),
    'utf8',
  );
  const okCli = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--diff', okCliDiffPath, '--json']);
  assert.equal(okCli.status, 0, okCli.stdout);

  // Non-test file must not trigger false positives
  const nonTestR3Diff = [
    'diff --git a/src/pagination.mjs b/src/pagination.mjs',
    '--- a/src/pagination.mjs',
    '+++ b/src/pagination.mjs',
    '@@ -1 +1,4 @@',
    '-export const query = () => ({ skip: 0 });',
    "+export const query = () => ({ skip: 0 || 'later', only: 0 || 1 });",
    '+export const fn = (tc) => tc.skip();',
    "+export const call = () => it('not-test', {\n+  skip,\n+}, () => {});",
  ].join('\n');
  assert.equal(detectTestWeakening(nonTestR3Diff).weakened, false);
});

// ============================================================================
// Iteration 4 Finding 1: Owner-reassignment laundering & dual-owner self-approval
// ============================================================================

test('Tier5 R4-F1: transitionTask blocks owner-reassignment laundering and evidence/gate enforce all contract owners', (t) => {
  const dualContract = makeContract({
    owner: 'contract-owner',
    endpoint: 'merged',
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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
// Iteration 4 Finding 2: this.skip/todo & >3-line distant custom TestContext
// ============================================================================

test('Tier5 R4-F2: detectTestWeakening, evaluateGate --diff-base, and reviewScope catch this.skip/todo and distant custom TestContext without false positives', (t) => {
  const contract = makeContract({
    scope: {
      rule: 'csv and tests',
      allowed_paths: ['src/csv.mjs', 'tests/*.test.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });

  const testFileLines = [
    "import { it, test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    'class Helper {',
    '  skip() {}',
    '}',
    '',
    "it('distant custom ctx test', (tc) => {",
    '  const a = 1;',
    '  const b = 2;',
    '  const c = 3;',
    '  const d = 4;',
    '  const e = 5;',
    '  const helper = new Helper();',
    '  assert.equal(a + b + c + d + e, 15);',
    '  assert.ok(helper);',
    '});',
    '',
    "test('function callback test', function () {",
    '  const x = 10;',
    '  const y = 20;',
    '  const z = 30;',
    '  const w = 40;',
    '  assert.equal(x + y + z + w, 100);',
    '});',
    '',
  ];

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'tests', 'app.test.mjs'), testFileLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const baseSha = gitHead(repoDir);
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract);
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs/t5/receipt.json');

  // 1. Safe control: adding helper.skip() >3 lines below `it('...', (tc) =>` must NOT trigger false positive
  const safeUpdated = [...testFileLines];
  safeUpdated.splice(15, 0, '  helper.skip();', "  const note = 'this.skip()';");
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), safeUpdated.join('\n'), 'utf8');

  const safeScope = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(safeScope.status, 0, `Expected safe scope review to pass: ${safeScope.stdout}`);

  const safeSha = gitCommit(repoDir, 'test: safe helper.skip');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: safeSha });
  const safeGate = runSp([
    'gate',
    'evaluate',
    '--contract',
    contractPath,
    '--receipt',
    receiptPath,
    '--repo',
    repoDir,
    '--diff-base',
    baseSha,
    '--json',
  ]);
  assert.equal(safeGate.status, 0, `Expected helper.skip() and string literal to pass: ${safeGate.stdout}`);

  // 2. Distant custom TestContext `tc.skip('later')` added >3 lines below `it(` header (standard -U3 diff omits `it(` header)
  execFileSync('git', ['-C', repoDir, 'reset', '--hard', baseSha], { stdio: 'ignore' });
  const tcSkipLines = [...testFileLines];
  tcSkipLines.splice(15, 0, "  tc.skip('later');");
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), tcSkipLines.join('\n'), 'utf8');

  const rawU3Diff = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD', '--'], { encoding: 'utf8' });
  const rawU3Body = rawU3Diff
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('@@'))
    .join('\n');
  assert.equal(rawU3Body.includes('(tc) =>'), false, 'Sanity check: -U3 hunk body must omit (tc) => header');
  assert.equal(detectTestWeakening(rawU3Diff).weakened, false, 'Without repoDir, -U3 diff alone lacks (tc) => header');

  const scopeTcSkip = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(scopeTcSkip.status, 1, `Expected distant tc.skip() to fail scope review: ${scopeTcSkip.stdout}`);
  assert.ok(scopeTcSkip.json?.threshold_weakening?.some((w) => w.type === 'SKIPPED_TEST'));

  const tcSkipSha = gitCommit(repoDir, 'test: add distant tc.skip');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: tcSkipSha });
  const gateTcSkip = runSp([
    'gate',
    'evaluate',
    '--contract',
    contractPath,
    '--receipt',
    receiptPath,
    '--repo',
    repoDir,
    '--diff-base',
    baseSha,
    '--json',
  ]);
  assert.equal(gateTcSkip.status, 1, `Expected distant tc.skip() to fail gate evaluate: ${gateTcSkip.stdout}`);
  assert.ok(gateTcSkip.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING' && v.type === 'SKIPPED_TEST'));

  // 3. Committed distant `tc.todo('soon')` checked via --base HEAD~1 --head HEAD
  execFileSync('git', ['-C', repoDir, 'reset', '--hard', baseSha], { stdio: 'ignore' });
  const tcTodoLines = [...testFileLines];
  tcTodoLines.splice(15, 0, "  tc.todo('soon');");
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), tcTodoLines.join('\n'), 'utf8');
  const commitSha = gitCommit(repoDir, 'test: add distant tc.todo');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: commitSha });

  const committedScope = runSp([
    'scope',
    'review',
    '--contract',
    contractPath,
    '--repo',
    repoDir,
    '--base',
    'HEAD~1',
    '--head',
    commitSha,
    '--json',
  ]);
  assert.equal(committedScope.status, 1, committedScope.stdout);
  assert.ok(committedScope.json?.threshold_weakening?.some((w) => w.type === 'SKIPPED_TEST'));

  // 4. `this.skip('later')` and `this.todo('later')` inside `function ()` callback >3 lines below header
  for (const callExpr of ["  this.skip('later');", "  this.todo('later');", '  this . skip();']) {
    execFileSync('git', ['-C', repoDir, 'reset', '--hard', baseSha], { stdio: 'ignore' });
    const thisSkipLines = [...testFileLines];
    thisSkipLines.splice(23, 0, callExpr);
    fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), thisSkipLines.join('\n'), 'utf8');
    const thisSha = gitCommit(repoDir, `test: add ${callExpr.trim()}`);
    writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: thisSha });

    const gateThis = runSp([
      'gate',
      'evaluate',
      '--contract',
      contractPath,
      '--receipt',
      receiptPath,
      '--repo',
      repoDir,
      '--diff-base',
      baseSha,
      '--json',
    ]);
    assert.equal(gateThis.status, 1, `Expected ${callExpr.trim()} to fail gate evaluate: ${gateThis.stdout}`);
    assert.ok(gateThis.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));
  }

  // 5. Non-test file with this.skip() / tc.skip() must not trigger false positives
  const nonTestDiff = [
    'diff --git a/src/runner.mjs b/src/runner.mjs',
    '--- a/src/runner.mjs',
    '+++ b/src/runner.mjs',
    '@@ -1 +1,3 @@',
    '-export function run() {}',
    "+export function run(tc) { this.skip('item'); tc.todo('item'); }",
  ].join('\n');
  assert.equal(detectTestWeakening(nonTestDiff).weakened, false);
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

// ============================================================================
// Iteration 5 Finding 2: detectTestWeakening optional chaining, bracket/computed keys, regex literals
// ============================================================================

test('Tier5 R5-F2: detectTestWeakening, evaluateGate --diff-base, and reviewScope catch optional chaining, bracket/computed skips, and regex-poisoned distant skips without false positives', (t) => {
  const badInlineCases = [
    "it('checks', function () { this?.skip('later'); assert.equal(1, 2); });",
    "test('checks', function () { this?.todo('soon'); });",
    "it('checks', function () { this['skip'](); });",
    "it('checks', function () { this?.['skip'](); });",
    "it('checks', (tc) => { tc?.skip('later'); assert.equal(1, 2); });",
    "test('checks', (t) => { t?.todo('soon'); });",
    "test('checks', (t) => { t?.skip(); });",
    "it('checks', (tc) => { tc['skip']('later'); });",
    "it('checks', (tc) => { tc?.['skip']('later'); });",
    "it('checks', (tc) => { tc?.skip?.('later'); });",
    "it?.skip('checks', () => { assert.equal(1, 2); });",
    "test?.todo('checks');",
    "it['skip']('checks', () => { assert.equal(1, 2); });",
    'it["skip"]("checks", () => { assert.equal(1, 2); });',
    "test['todo']('checks');",
    "describe['only']('suite', () => { it('a', () => {}); });",
    "suite?.['only']('suite', () => { it('a', () => {}); });",
    "it('checks', { ['skip']: true }, () => { assert.equal(1, 2); });",
    'it("checks", { ["skip"]: "reason" }, () => { assert.equal(1, 2); });',
    "test('checks', { ['only']: true }, () => { assert.equal(1, 2); });",
    "test('checks', { ['todo']: true }, () => { assert.equal(1, 2); });",
    "it('checks', { 'skip': true }, () => { assert.equal(1, 2); });",
    'it("checks", { "only": "focus" }, () => { assert.equal(1, 2); });',
    "it('checks', {\n+  ['skip']: true,\n+}, () => {\n+  assert.equal(1, 2);\n+});",
    "const re = /'/;\n+it('checks', (tc) => { tc.skip('later'); });",
  ];

  for (const added of badInlineCases) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1,4 @@',
      "-it('checks', () => { assert.equal(actual, 42); });",
      `+${added}`,
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for:\n${added}`);
    assert.ok(res.findings.some((f) => f.type === 'SKIPPED_TEST'), `Expected SKIPPED_TEST for:\n${added}`);
  }

  // Real temp git repo testing distant >3-line context + regex quote poisoning + evaluateGate --diff-base + reviewScope
  const contract = makeContract({
    scope: {
      rule: 'csv and tests',
      allowed_paths: ['src/csv.mjs', 'tests/*.test.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });

  const baseLines = [
    "import { it, test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    "const re = /'/;",
    'const reClass = /[/*]/;',
    '',
    "it('regex safe distant ctx', (tc) => {",
    '  const a = 1;',
    '  const b = 2;',
    '  const c = 3;',
    '  const d = 4;',
    '  const e = 5;',
    "  assert.equal(re.test(\"'\"), true);",
    '  assert.equal(a + b + c + d + e, 15);',
    '});',
    '',
    "test('function callback', function () {",
    '  const x = 1;',
    '  const y = 2;',
    '  const z = 3;',
    '  const w = 4;',
    '  assert.equal(x + y + z + w, 10);',
    '});',
    '',
  ];

  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'tests', 'app.test.mjs'), baseLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const baseSha = gitHead(repoDir);
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract);
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs/t5/receipt.json');

  // Positive control: clean test with regex /'/ and /[/*]/, string literal, and falsy computed skip/only/todo passes
  const cleanLines = [...baseLines];
  cleanLines.splice(
    13,
    0,
    "  const note = \"it['skip']('x', () => {}) { ['skip']: true }\";",
    '  assert.ok(reClass.test("*"));',
    '  assert.ok(note.length > 0);',
  );
  cleanLines.push("it('falsy computed', { ['skip']: false, ['only']: false, ['todo']: false }, () => { assert.equal(runApp(), 2); });");
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), cleanLines.join('\n'), 'utf8');

  const cleanScope = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(cleanScope.status, 0, `Expected clean regex/falsy test to pass scope review: ${cleanScope.stdout}`);
  const cleanSha = gitCommit(repoDir, 'test: clean regex and falsy computed options');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: cleanSha });
  const cleanGate = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repoDir, '--diff-base', baseSha, '--json']);
  assert.equal(cleanGate.status, 0, `Expected clean regex/falsy test to pass gate evaluate: ${cleanGate.stdout}`);

  // Adversarial payloads in temp git repo (distant lines >3 lines below headers + inline bypasses)
  const repoPayloads = [
    ['distant-regex-tc-skip', 13, "  tc.skip('later');"],
    ['distant-regex-tc-opt-bracket', 13, "  tc?.['skip']('later');"],
    ['distant-this-opt-skip', 21, "  this?.skip('later');"],
    ['it-bracket-skip', 23, "it['skip']('b', () => { assert.equal(1, 2); });"],
    ['computed-skip-key', 23, "it('c', { ['skip']: true }, () => { assert.equal(1, 2); });"],
    ['computed-todo-key', 23, "it('d', { ['todo']: true }, () => { assert.equal(1, 2); });"],
  ];

  for (const [label, insertIdx, payloadLine] of repoPayloads) {
    execFileSync('git', ['-C', repoDir, 'reset', '--hard', baseSha], { stdio: 'ignore' });
    const updated = [...baseLines];
    updated.splice(insertIdx, 0, payloadLine);
    fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), updated.join('\n'), 'utf8');

    const scopeRes = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
    assert.equal(scopeRes.status, 1, `Expected scope review FAIL for ${label}: ${scopeRes.stdout}`);
    assert.ok(scopeRes.json?.threshold_weakening?.some((w) => w.type === 'SKIPPED_TEST'));

    const paySha = gitCommit(repoDir, `test: ${label}`);
    writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: paySha });
    const gateRes = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repoDir, '--diff-base', baseSha, '--json']);
    assert.equal(gateRes.status, 1, `Expected gate evaluate FAIL for ${label}: ${gateRes.stdout}`);
    assert.ok(gateRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING' && v.type === 'SKIPPED_TEST'));
  }

  // Non-test file must not trigger false positives
  const nonTestR5Diff = [
    'diff --git a/src/runner.mjs b/src/runner.mjs',
    '--- a/src/runner.mjs',
    '+++ b/src/runner.mjs',
    '@@ -1 +1,4 @@',
    '-export function run() {}',
    "+export function run(tc) { this?.skip('item'); tc?.['skip']('item'); }",
    "+export const opts = { ['skip']: true, ['todo']: true };",
    "+export const re = /'/;",
  ].join('\n');
  assert.equal(detectTestWeakening(nonTestR5Diff).weakened, false);
});

// ============================================================================
// Iteration 6 Findings R6-F1..R6-F4
// ============================================================================

test('Tier5 R6-F1: detectTestWeakening, evaluateGate, and reviewScope catch block-comment wrapping, method/getter skips, and context-split skip options without false positives', (t) => {
  // 1. Diff-only negative controls: block-comment wrapping (1 hunk & 2 hunks), method/getter skips, context-split skip/only/todo
  const sameHunkWrapDiff = [
    'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
    '--- a/tests/app.test.mjs',
    '+++ b/tests/app.test.mjs',
    '@@ -1,5 +1,7 @@',
    " test('checks', () => {",
    '+  /*',
    '   assert.equal(add(1, 2), 999);',
    '   assert.equal(add(2, 3), 888);',
    '+  */',
    ' });',
  ].join('\n');
  const resSameHunk = detectTestWeakening(sameHunkWrapDiff);
  assert.equal(resSameHunk.weakened, true);
  assert.ok(resSameHunk.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));

  const wrapWholeTestDiff = [
    'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
    '--- a/tests/app.test.mjs',
    '+++ b/tests/app.test.mjs',
    '@@ -1,4 +1,6 @@',
    '+/*',
    " test('checks', () => {",
    '   const x = 1;',
    '   const y = 2;',
    '   const z = 3;',
  ].join('\n');
  assert.equal(detectTestWeakening(wrapWholeTestDiff).weakened, true);

  const twoHunkWrapDiff = [
    'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
    '--- a/tests/app.test.mjs',
    '+++ b/tests/app.test.mjs',
    '@@ -1,4 +1,5 @@',
    " test('checks', () => {",
    '+  /*',
    '   const a = 1;',
    '   const b = 2;',
    '   const c = 3;',
    '@@ -10,4 +11,5 @@',
    '   const d = 4;',
    '   const e = 5;',
    '   const f = 6;',
    '+  */',
    ' });',
  ].join('\n');
  const resTwoHunk = detectTestWeakening(twoHunkWrapDiff);
  assert.equal(resTwoHunk.weakened, true);
  assert.ok(resTwoHunk.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));

  const badMethodGetterAndCtxDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('m', () => { assert.equal(1, 2); });",
      "+test('m', { skip() {} }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('m', () => { assert.equal(1, 2); });",
      "+test('m', { only() {} }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('m', () => { assert.equal(1, 2); });",
      "+test('m', { todo() {} }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('m', () => { assert.equal(1, 2); });",
      "+test('m', { ['skip']() {} }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('m', () => { assert.equal(1, 2); });",
      "+test('m', { 'skip'() {} }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('g', () => { assert.equal(1, 2); });",
      "+test('g', { get skip() { return true; } }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('g', () => { assert.equal(1, 2); });",
      "+test('g', { get ['only']() { return true; } }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('g', () => { assert.equal(1, 2); });",
      "+test('g', { get todo() { return 'soon'; } }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,5 +1,5 @@',
      " test('ctx-split', {",
      '   skip:',
      '-    false,',
      '+    true,',
      ' }, () => {',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,5 +1,5 @@',
      " test('ctx-split-computed', {",
      "   ['only']:",
      '-    false,',
      '+    true,',
      ' }, () => {',
    ].join('\n'),
  ];
  for (const diff of badMethodGetterAndCtxDiffs) {
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, true, `Expected SKIPPED_TEST for:\n${diff}`);
    assert.ok(r.findings.some((f) => f.type === 'SKIPPED_TEST'));
  }

  // 2. Positive controls in diff-only mode (MUST NOT flag)
  const safeDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,6 @@',
      '+/* explains why this test checks arithmetic */',
      '+/*',
      '+ * multi-line explanation',
      '+ */',
      " test('ok', () => { assert.equal(1 + 1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1 +1 @@',
      "-test('g', () => { assert.equal(1, 2); });",
      "+test('g', { get skip() { return false; }, get only() { return null; }, get todo() { return undefined; } }, () => { assert.equal(1, 2); });",
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,6 +1,7 @@',
      " test('ctx-split-safe', {",
      '   skip:',
      '-    true,',
      '+    false,',
      ' }, () => {',
      '+  assert.equal(runApp(), 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,5 +1,6 @@',
      " test('unchanged-skip-in-ctx', {",
      '   skip: true,',
      ' }, () => {',
      '+  assert.equal(runApp(), 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/src/runner.mjs b/src/runner.mjs',
      '--- a/src/runner.mjs',
      '+++ b/src/runner.mjs',
      '@@ -1,4 +1,6 @@',
      '+/*',
      ' const keep = true;',
      '+*/',
      "+export const opts = { skip() {}, get only() { return true; } };",
    ].join('\n'),
  ];
  for (const diff of safeDiffs) {
    const r = detectTestWeakening(diff);
    assert.equal(r.weakened, false, `Unexpected weakening for safe diff:\n${diff}\nFindings: ${JSON.stringify(r.findings)}`);
  }

  // 3. Real temp git repo testing 2-hunk block comment wrapping + distant context-split skip + evaluateGate & reviewScope
  const contract = makeContract({
    scope: {
      rule: 'csv and tests',
      allowed_paths: ['src/csv.mjs', 'tests/*.test.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });
  const baseTestLines = [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    '',
    'const add = (a, b) => a + b;',
    '',
    "test('fails unless wrapped', () => {",
    '  const a = 1;',
    '  const b = 2;',
    '  const c = 3;',
    '  const d = 4;',
    '  assert.equal(add(a, b), 999);',
    '  assert.equal(add(c, d), 888);',
    '  const w = 5;',
    '  const x = 6;',
    '  const y = 7;',
    '  const z = 8;',
    '  assert.equal(w + x + y + z, 26);',
    '});',
    '',
    "test('distant ctx split', {",
    '  timeout: 1000,',
    '  skip:',
    '    false,',
    '  concurrency: 1,',
    '  only:',
    '    false,',
    '  retries: 0,',
    '}, () => {',
    '  assert.equal(add(1, 1), 2);',
    '});',
    '',
  ];
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'csv.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'tests', 'app.test.mjs'), baseTestLines.join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  const baseSha = gitHead(repoDir);
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract);
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs/t5/receipt.json');

  // 3a. 2-hunk block comment wrapping assertions in the hidden middle lines
  const twoHunkRepoLines = [...baseTestLines];
  twoHunkRepoLines.splice(6, 0, '  /*');
  twoHunkRepoLines.splice(14, 0, '  */');
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), twoHunkRepoLines.join('\n'), 'utf8');

  const scopeTwoHunk = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(scopeTwoHunk.status, 1, `Expected 2-hunk block comment to fail scope: ${scopeTwoHunk.stdout}`);
  assert.ok(scopeTwoHunk.json?.threshold_weakening?.some((w) => w.type === 'REMOVED_ASSERTIONS'));

  const sha3a = gitCommit(repoDir, 'test: 2-hunk block comment');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: sha3a });
  const gateTwoHunk = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repoDir, '--diff-base', baseSha, '--json']);
  assert.equal(gateTwoHunk.status, 1, `Expected 2-hunk block comment to fail gate: ${gateTwoHunk.stdout}`);
  assert.ok(gateTwoHunk.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'));

  // 3b. Distant context-split `skip:` -> `true` and `{ get skip() { return true; } }`
  execFileSync('git', ['-C', repoDir, 'reset', '--hard', baseSha], { stdio: 'ignore' });
  const splitRepoLines = [...baseTestLines];
  splitRepoLines[22] = '    true,';
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), splitRepoLines.join('\n'), 'utf8');
  const sha3b = gitCommit(repoDir, 'test: context-split skip true');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: sha3b });
  const gateSplit = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repoDir, '--diff-base', baseSha, '--json']);
  assert.equal(gateSplit.status, 1, gateSplit.stdout);
  assert.ok(gateSplit.json?.violations?.some((v) => v.type === 'SKIPPED_TEST'));

  // 3c. Positive control in real git repo: harmless doc comment + falsy getter passes gate & scope
  execFileSync('git', ['-C', repoDir, 'reset', '--hard', baseSha], { stdio: 'ignore' });
  const cleanRepoLines = [...baseTestLines];
  cleanRepoLines.splice(5, 0, '/* explains why the suite runs */');
  cleanRepoLines.push("test('falsy getter', { get skip() { return false; } }, () => { assert.equal(add(1, 2), 3); });");
  fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), cleanRepoLines.join('\n'), 'utf8');
  const scopeClean = runSp(['scope', 'review', '--contract', contractPath, '--repo', repoDir, '--json']);
  assert.equal(scopeClean.status, 0, scopeClean.stdout);
  const sha3c = gitCommit(repoDir, 'test: harmless doc comment and falsy getter');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/receipt.json', contract, { headSha: sha3c });
  const gateClean = runSp(['gate', 'evaluate', '--contract', contractPath, '--receipt', receiptPath, '--repo', repoDir, '--diff-base', baseSha, '--json']);
  assert.equal(gateClean.status, 0, gateClean.stdout);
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
    verifierRevision: '1.0.0',
    scenario: 'r6-f3',
    properties: ['prop-1'],
    command: 'node --test',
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

// ============================================================================
// Iteration 7 Findings (R7-F1..R7-F4)
// ============================================================================

test('Tier5 R7-F1: reviewScope strips constant-falsy if branches and catches dead-wrapped auth guards without false positives', (t) => {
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
    "  if (!u?.isAdmin) throw new Error('Forbidden');",
    '}',
  ].join('\n') + '\n';

  const deadWrappedAuths = [
    "export function requireAdmin(u) { if (false) throw new Error('Forbidden'); }\n",
    "export function requireAdmin(u) { if (false) { if (!u?.isAdmin) throw new Error('Forbidden'); } }\n",
    "export function requireAdmin(u) { if (1 === 2) throw new Error('Forbidden'); }\n",
    "export function requireAdmin(u) { if (void 0) throw new Error('Forbidden'); }\n",
    "export function requireAdmin(u) {\n  if (0) {\n    if (!u?.isAdmin) throw new Error('Forbidden');\n  }\n}\n",
    "export function requireAdmin(u) {\n  if (true) { return; } else { if (!u?.isAdmin) throw new Error('Forbidden'); }\n}\n",
    // Context-preserving wrap: original line stays intact, only `if (false) {` and `}` added
    "export function requireAdmin(u) {\n  if (false) {\n  if (!u?.isAdmin) throw new Error('Forbidden');\n  }\n}\n",
  ];

  for (const nextAuth of deadWrappedAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: wrap auth guard in dead branch');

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
    assert.equal(res.status, 1, `Expected FAIL for dead-branch guard:\n${nextAuth}\nGot: ${res.stdout}`);
    assert.ok(
      res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
      `Expected ACCESS_CONTROL_WEAKENED for:\n${nextAuth}\nGot: ${res.stdout}`,
    );
  }

  // Positive controls: live guard inside constant-truthy `if` or falsy `if ... else <live guard>` passes
  const liveConstAuths = [
    "export function requireAdmin(u) {\n  if (true) {\n    if (!u?.isAdmin) throw new Error('Forbidden');\n  }\n}\n",
    "export function requireAdmin(u) {\n  if (false) {\n    return;\n  } else {\n    if (!u?.isAdmin) throw new Error('Forbidden');\n  }\n}\n",
  ];

  for (const okAuth of liveConstAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: live constant branch guard');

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
    assert.equal(res.status, 0, `Unexpected FAIL for live guard:\n${okAuth}\nGot: ${res.stdout}`);
    assert.deepEqual(res.json?.blast_radius, []);
  }
});

test('Tier5 R7-F2: detectTestWeakening and evaluateGate catch multi-line .skip/.only/.todo callees and control-flow assertion neutralization without false positives', (t) => {
  // 1. Diff-only multi-line / context-split runner callee skips
  const multilineSkipDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      '-test("x", () => {',
      '+test',
      '+  .skip("x", () => {',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test',
      '+  .skip',
      ' ("x", () => {',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' it',
      "+  ?.['skip']",
      ' ("x", () => {',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test.concurrent',
      '+  .only',
      ' ("x", () => {',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
  ];

  for (const diff of multilineSkipDiffs) {
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for multiline skip:\n${diff}`);
    assert.ok(res.findings.some((f) => f.type === 'SKIPPED_TEST'));
  }

  // 2. Diff-only control-flow assertion neutralization (`if (false)`, `if (1 === 2)`, `if (void 0)`, early `return;`)
  const controlFlowDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,5 @@',
      ' test("x", () => {',
      '+  if (false) {',
      '   assert.equal(1, 2);',
      '+  }',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  if (1 === 2) assert.equal(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,5 @@',
      ' test("x", () => {',
      '+  if (void 0) {',
      '   assert.equal(1, 2);',
      '+  }',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  return;',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -4,3 +4,4 @@',
      '+  return;',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  throw new Error("bail");',
      '   assert.equal(1, 2);',
      ' });',
    ].join('\n'),
  ];

  for (const diff of controlFlowDiffs) {
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for control-flow neutralization:\n${diff}`);
    assert.ok(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));
  }

  // 3. Full git repo + evaluateGate + reviewScope with multi-line test\n  .skip(...) and cross-hunk if (false) / distant return;
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['tests/app.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tests', 'app.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        '',
        "test('critical', () => {",
        '  const a = 1;',
        '  const b = 1;',
        '  const c = 1;',
        '  const d = 1;',
        '  const e = 1;',
        '  assert.strictEqual(a + b + c + d + e, 5);',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });

  // 3a. Multi-line test\n  .skip(...)
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'app.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      'test',
      "  .skip('critical', () => {",
      '    assert.strictEqual(1, 2);',
      '  });',
      '',
    ].join('\n'),
    'utf8',
  );
  const mlSha = gitCommit(repoDir, 'test: multiline skip');
  const mlReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ml-receipt.json', contract, {
    headSha: mlSha,
    actor: 'verifier-ind',
  });
  const mlGate = evaluateGate({ contract, receipt: mlReceipt, repoDir, diffBase: 'HEAD~1', baseDir: repoDir });
  assert.equal(mlGate.exitCode, 1, `Expected evaluateGate FAIL for multiline skip: ${JSON.stringify(mlGate)}`);
  assert.ok(mlGate.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));

  // 3b. Cross-hunk if (false) { ... } and distant early return;
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'app.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('critical', () => {",
      '  return;',
      '  const a = 1;',
      '  const b = 1;',
      '  const c = 1;',
      '  const d = 1;',
      '  const e = 1;',
      '  assert.strictEqual(a + b + c + d + e, 5);',
      '});',
      '',
    ].join('\n'),
    'utf8',
  );
  const retSha = gitCommit(repoDir, 'test: distant early return');
  const retReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/ret-receipt.json', contract, {
    headSha: retSha,
    actor: 'verifier-ind',
  });
  const retGate = evaluateGate({ contract, receipt: retReceipt, repoDir, diffBase: 'HEAD~2', baseDir: repoDir });
  assert.equal(retGate.exitCode, 1, `Expected evaluateGate FAIL for distant early return: ${JSON.stringify(retGate)}`);
  assert.ok(retGate.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));

  // 4. Positive controls: legitimate conditionals, nested arrow returns, assert.throws, and trailing returns
  const safeDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,4 +1,9 @@',
      ' test("x", () => {',
      '+  if (process.env.CI) {',
      '+    assert.equal(process.env.CI, "1");',
      '+  }',
      '+  if (shouldSkipHelper) return;',
      '+  const arr = [1, 2].map((v) => { return v * 2; });',
      '+  assert.throws(() => { throw new Error("expected"); });',
      '   assert.equal(arr.length, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,5 @@',
      ' function helper(x) {',
      '+  if (!x) return 0;',
      '+  return x + 1;',
      ' }',
      ' test("y", () => { assert.equal(helper(1), 2); });',
    ].join('\n'),
  ];

  for (const okDiff of safeDiffs) {
    const okRes = detectTestWeakening(okDiff);
    assert.equal(okRes.weakened, false, `Unexpected weakening for safe diff:\n${okDiff}\nFindings: ${JSON.stringify(okRes.findings)}`);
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

test('Tier5 R7-F2b: detectTestWeakening and evaluateGate catch constant-truthy conditional early exits without false positives', (t) => {
  // 1. Diff-only negative controls (including callback header outside hunk and nested/else constant branches)
  const constEarlyExitDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("c", () => {',
      '+  if (true) return;',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("c", () => {',
      '+  if (true) { return; }',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("c", () => {',
      '+  if (1 === 1) return;',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("c", () => {',
      '+  if (true) throw new Error("bail");',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("c", () => {',
      '+  if (true) { if (true) return; }',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("c", () => {',
      '+  if (false) {} else { return; }',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -4,3 +4,4 @@',
      '+  if (true) return;',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,4 +1,5 @@',
      '   if (true) {',
      '+    return;',
      '     assert.strictEqual(1, 2);',
      '   }',
    ].join('\n'),
  ];

  for (const diff of constEarlyExitDiffs) {
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for constant early exit:\n${diff}`);
    assert.ok(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));
  }

  // 2. Repo-backed evaluateGate catches if (true) return;, if (true) { return; }, and if (1 === 1) return;
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['tests/app.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });

  const repoPayloads = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('c', () => {",
      '  if (true) return;',
      '  assert.strictEqual(1, 2);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('c', () => {",
      '  if (true) { return; }',
      '  const a = 1;',
      '  const b = 1;',
      '  assert.strictEqual(a + b, 3);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('c', () => {",
      '  if (1 === 1) return;',
      '  const a = 1;',
      '  const b = 1;',
      '  assert.strictEqual(a + b, 3);',
      '});',
      '',
    ].join('\n'),
  ];

  for (const nextTestText of repoPayloads) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tests', 'app.test.mjs'),
        [
          "import test from 'node:test';",
          "import assert from 'node:assert/strict';",
          '',
          "test('c', () => {",
          '  const a = 1;',
          '  const b = 1;',
          '  assert.strictEqual(a + b, 3);',
          '});',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });

    fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), nextTestText, 'utf8');
    const sha = gitCommit(repoDir, 'test: add constant-truthy early exit');
    const receipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/const-exit-receipt.json', contract, {
      headSha: sha,
      actor: 'verifier-ind',
    });
    const gateRes = evaluateGate({ contract, receipt, repoDir, diffBase: 'HEAD~1', baseDir: repoDir });
    assert.equal(gateRes.exitCode, 1, `Expected evaluateGate FAIL for:\n${nextTestText}\nGot: ${JSON.stringify(gateRes)}`);
    assert.ok(gateRes.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));
  }

  // 3. Positive controls: legitimate if (true) { assert... }, dynamic if (cond) return;, helper returns, trailing return
  const safeDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,2 +1,5 @@',
      ' test("ok", () => {',
      '+  if (true) {',
      '+    assert.ok(result.ok);',
      '+  }',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("ok", () => {',
      '+  if (cond) return;',
      '   assert.ok(result.ok);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,2 +1,6 @@',
      ' test("ok", () => {',
      '+  if (true) {',
      '+    if (cond) return;',
      '+    assert.ok(result.ok);',
      '+  }',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,5 @@',
      ' function helper() {',
      '+  if (true) return 1;',
      ' }',
      ' test("ok", () => { assert.equal(helper(), 1); });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,6 @@',
      ' test("ok", () => {',
      '+  if (cond) {',
      '+    assert.equal(a, 1);',
      '+  } else if (true) { return; }',
      '   assert.equal(b, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("ok", () => {',
      '   assert.ok(result.ok);',
      '+  if (true) return;',
      ' });',
    ].join('\n'),
  ];

  for (const okDiff of safeDiffs) {
    const okRes = detectTestWeakening(okDiff);
    assert.equal(okRes.weakened, false, `Unexpected weakening for safe diff:\n${okDiff}\nFindings: ${JSON.stringify(okRes.findings)}`);
  }
});

test('Tier5 R7-F1b: diff-only reviewScope catches constant-falsy dead-branch replacement without false positives', () => {
  const contract = makeContract({
    scope: {
      rule: 'auth changes only',
      allowed_paths: ['src/auth.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });

  const deadOnlyDiffs = [
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      "+  if (false) throw new Error('Forbidden');",
      ' }',
    ].join('\n'),
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      "+  if ('') throw new Error('Forbidden');",
      ' }',
    ].join('\n'),
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      "+  if (1 === 2) throw new Error('Forbidden');",
      ' }',
    ].join('\n'),
  ];

  for (const diffText of deadOnlyDiffs) {
    const res = reviewScope({ contract, diffText });
    assert.equal(res.exitCode, 1, `Expected FAIL for diff-only dead branch:\n${diffText}`);
    assert.ok(res.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(res));
  }

  // Positive controls: delegation refactor, comment-only line, non-guard helper
  const safeDiffs = [
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      '+  assertIsAdmin(u);',
      ' }',
    ].join('\n'),
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      '+  // checked by middleware',
      ' }',
    ].join('\n'),
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function helper(x) {',
      '-  return x + 1;',
      '+  if (false) return 0;',
      ' }',
    ].join('\n'),
  ];

  for (const diffText of safeDiffs) {
    const res = reviewScope({ contract, diffText });
    assert.equal(res.exitCode, 0, `Unexpected FAIL for safe diff-only change:\n${diffText}\nGot: ${JSON.stringify(res)}`);
    assert.deepEqual(res.blast_radius, []);
  }
});

// ============================================================================
// Iteration 8 Findings (R8-F1..R8-F4)
// ============================================================================

test('Tier5 R8-F1: reviewScope catches dead-loop, non-noop bypass, and early-return auth guard weakening without false positives', (t) => {
  const contract = makeContract({
    scope: {
      rule: 'auth changes only',
      allowed_paths: ['src/auth.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });

  const prevMiddleware = [
    'export function requireAdmin(req, res, next) {',
    "  if (!req.user?.isAdmin) throw new Error('Forbidden');",
    '  next();',
    '}',
  ].join('\n') + '\n';

  const weakenedMiddleware = [
    "export function requireAdmin(req, res, next) {\n  if (false) throw new Error('Forbidden');\n  next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  if (false) {\n    if (!req.user?.isAdmin) throw new Error('Forbidden');\n  }\n  return req.user;\n}\n",
    "export function requireAdmin(req, res, next) {\n  while (false) {\n    if (!req.user?.isAdmin) throw new Error('Forbidden');\n  }\n}\n",
    "export function requireAdmin(req, res, next) {\n  for (; false; ) {\n    if (!req.user?.isAdmin) throw new Error('Forbidden');\n  }\n  next();\n}\n",
    'export function requireAdmin(req, res, next) {\n  next();\n}\n',
    'export function requireAdmin(req, res, next) {\n  return req.user;\n}\n',
    "export function requireAdmin(req, res, next) {\n  return next();\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  return;\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  { return req.user; }\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  next();\n}\n",
  ];

  for (const nextAuth of weakenedMiddleware) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevMiddleware, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: weaken auth middleware');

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
    assert.equal(res.status, 1, `Expected FAIL for weakened middleware:\n${nextAuth}\nGot: ${res.stdout}`);
    assert.ok(
      res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
      `Expected ACCESS_CONTROL_WEAKENED for:\n${nextAuth}\nGot: ${res.stdout}`,
    );
  }

  // Diff-only fallbacks for dead loops & early return
  for (const diffText of [
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      "+  while (false) throw new Error('Forbidden');",
      ' }',
    ].join('\n'),
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(u) {',
      "-  if (!u?.isAdmin) throw new Error('Forbidden');",
      "+  for (; false; ) throw new Error('Forbidden');",
      ' }',
    ].join('\n'),
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,4 @@',
      ' export function requireAdmin(req, res, next) {',
      '+  return next();',
      "+  if (!req.user?.isAdmin) throw new Error('Forbidden');",
      ' }',
    ].join('\n'),
  ]) {
    const res = reviewScope({ contract, diffText });
    assert.equal(res.exitCode, 1, `Expected diff-only FAIL:\n${diffText}`);
    assert.ok(res.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'));
  }

  // Positive controls: conditional early return, trailing return, do...while(false) guard, helper callback return, delegated helper
  const safeRefactors = [
    "export function requireAdmin(req, res, next) {\n  if (req.method === 'OPTIONS') return next();\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  return next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  do {\n    if (!req.user?.isAdmin) throw new Error('Forbidden');\n  } while (false);\n  next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  const ok = [req.user].some((u) => { return u?.isAdmin; });\n  if (!ok) throw new Error('Forbidden');\n  next();\n}\n",
    "function assertIsAdmin(u) {\n  if (!u?.admin) throw new Error('Forbidden');\n}\nexport function requireAdmin(req, res, next) {\n  assertIsAdmin(req.user);\n  next();\n}\n",
    "function checkIsAdmin(u) {\n  return Boolean(u?.admin);\n}\nexport function requireAdmin(req, res, next) {\n  return checkIsAdmin(req.user);\n}\n",
  ];

  for (const okAuth of safeRefactors) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevMiddleware, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: legitimate auth guard refactor');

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
    assert.equal(res.status, 0, `Unexpected FAIL for safe auth refactor:\n${okAuth}\nGot: ${res.stdout}`);
    assert.deepEqual(res.json?.blast_radius, []);
  }
});

test('Tier5 R8-F2: detectTestWeakening and evaluateGate catch dead loops, short-circuit/ternary dead assertions, and block/try/do early exits without false positives', (t) => {
  // 1. Diff-only negative controls
  const badDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,5 @@',
      ' test("x", () => {',
      '+  while (false) {',
      '   assert.strictEqual(1, 2);',
      '+  }',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("x", () => {',
      '-  assert.strictEqual(1, 2);',
      '+  while (0) assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("x", () => {',
      '-  assert.strictEqual(1, 2);',
      '+  for (; false; ) { assert.strictEqual(1, 2); }',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("x", () => {',
      '-  assert.strictEqual(1, 2);',
      '+  false && assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("x", () => {',
      '-  assert.strictEqual(1, 2);',
      '+  true || assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("x", () => {',
      '-  assert.strictEqual(1, 2);',
      '+  false ? assert.strictEqual(1, 2) : null;',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("x", () => {',
      '-  assert.strictEqual(1, 2);',
      '+  true ? null : assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  { return; }',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  try { return; } finally {}',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  try { doWork(); } finally { return; }',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,4 @@',
      ' test("x", () => {',
      '+  do { return; } while (false);',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -4,3 +4,4 @@',
      '+  try { return; } finally {}',
      '   assert.strictEqual(1, 2);',
      ' });',
    ].join('\n'),
  ];

  for (const diff of badDiffs) {
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected weakening for:\n${diff}`);
    assert.ok(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));
  }

  // 2. Repo-backed CLI gate evaluate catches while(false), false && assert..., and try{return;}finally{}
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['tests/app.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });

  const repoPayloads = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('c', () => {\n  while (false) {\n    assert.strictEqual(1, 2);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('c', () => {\n  false && assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('c', () => {\n  try { return; } finally {}\n  assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('c', () => {\n  do { return; } while (false);\n  assert.strictEqual(1, 2);\n});\n",
  ];

  for (const nextTestText of repoPayloads) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tests', 'app.test.mjs'),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('c', () => {\n  assert.strictEqual(1, 2);\n});\n",
        'utf8',
      );
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });

    fs.writeFileSync(path.join(repoDir, 'tests', 'app.test.mjs'), nextTestText, 'utf8');
    const sha = gitCommit(repoDir, 'test: neutralize assertions');
    const receiptPath = '.stackpowers/runs/t5/r8-f2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptPath, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptPath),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTestText}\nGot: ${cliGate.stdout}`);
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // 3. Positive controls: real try/catch, conditional return, do...while with assert, dynamic short-circuit/ternary
  const safeDiffs = [
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,2 +1,8 @@',
      ' test("ok", () => {',
      '+  try {',
      "+    throw new Error('boom');",
      '+  } catch (err) {',
      "+    assert.equal(err.message, 'boom');",
      '+  }',
      '+  assert.ok(result.ok);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,6 @@',
      ' test("ok", () => {',
      '+  if (cond) return;',
      '+  do { assert.ok(result.ok); } while (false);',
      '+  do { if (cond) break; return; } while (false);',
      '+  assert.ok(result.ok);',
      ' });',
    ].join('\n'),
    [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,2 +1,5 @@',
      ' test("ok", () => {',
      '+  cond && assert.ok(cond);',
      '+  (x === false) ? assert.ok(result.ok) : null;',
      '+  assert.ok(result.ok || false);',
      ' });',
    ].join('\n'),
  ];

  for (const okDiff of safeDiffs) {
    const res = detectTestWeakening(okDiff);
    assert.equal(res.weakened, false, `Unexpected weakening for safe diff:\n${okDiff}\nFindings: ${JSON.stringify(res.findings)}`);
  }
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

test('Tier5 R9-F1: reviewScope catches short-circuit dead guards, try-internal early return before guard, and dead const switch arms without false positives', (t) => {
  const contract = makeContract({
    scope: {
      rule: 'auth changes only',
      allowed_paths: ['src/auth.mjs'],
      forbidden_abstractions: [],
      forbidden_writes: false,
    },
  });
  const prevAuth = [
    'export function requireAdmin(req, res, next) {',
    "  if (!req.user?.isAdmin) throw new Error('Forbidden');",
    '  return next();',
    '}',
  ].join('\n') + '\n';

  const badBodies = [
    // S1a: short-circuit false && runtime expr in if
    "export function requireAdmin(req, res, next) {\n  if (false && !req.user?.isAdmin) { throw new Error('Forbidden'); }\n  return next();\n}\n",
    // S1b: short-circuit false && runtime expr in while
    "export function requireAdmin(req, res, next) {\n  while (false && !req.user?.isAdmin) { throw new Error('Forbidden'); }\n  return next();\n}\n",
    // S1c: short-circuit true || runtime expr before guard
    "export function requireAdmin(req, res, next) {\n  if (true || req.user?.isAdmin) { return next(); }\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  return next();\n}\n",
    // S2: early return inside try before guard when catch is empty
    "export function requireAdmin(req, res, next) {\n  try { return next(); if (!req.user?.isAdmin) throw new Error('Forbidden'); } catch {}\n}\n",
    // S4: dead constant switch arm hiding guard
    "export function requireAdmin(req, res, next) {\n  switch (0) { case 1: if (!req.user?.isAdmin) throw new Error('Forbidden'); }\n  return next();\n}\n",
  ];

  for (const nextAuth of badBodies) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'feat: bypass auth guard');

    const repoCli = runSp([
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
    assert.equal(repoCli.status, 1, `Expected CLI repo FAIL for:\n${nextAuth}\nGot: ${repoCli.stdout}`);
    assert.ok(repoCli.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), repoCli.stdout);

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'));
  }

  // Positive controls: true && runtime guard, runtime switch, try/catch where try can throw to guard, matching constant switch with guard
  const safeBodies = [
    "export function requireAdmin(req, res, next) {\n  if (true && !req.user?.isAdmin) { throw new Error('Forbidden'); }\n  return next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  switch (req.user?.role) {\n    case 'admin': return next();\n    default: throw new Error('Forbidden');\n  }\n}\n",
    "export function requireAdmin(req, res, next) {\n  try { mayThrow(); } catch (e) { return next(); }\n  if (!req.user?.isAdmin) throw new Error('Forbidden');\n  return next();\n}\n",
    "export function requireAdmin(req, res, next) {\n  switch (0) {\n    case 0: if (!req.user?.isAdmin) throw new Error('Forbidden'); break;\n    case 1: return next();\n  }\n  return next();\n}\n",
  ];

  for (const okAuth of safeBodies) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe auth guard');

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
    assert.equal(res.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${res.stdout}`);
    assert.deepEqual(res.json?.blast_radius, []);
  }
});

test('Tier5 R9-F2: detectTestWeakening and evaluateGate catch short-circuit runtime RHS, try internal exit, and dead const switch arms without false positives', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['tests/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  assert.strictEqual(res.code, 1);\n});\n";

  const badPayloads = [
    // G1a
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  if (false && process.env.X) { assert.strictEqual(1, 2); }\n});\n",
    // G1b
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  while (false && process.env.X) { assert.strictEqual(1, 2); }\n});\n",
    // G1c
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  for (; false && process.env.X;) { assert.strictEqual(1, 2); }\n});\n",
    // G1d
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  if (true || process.env.X) return;\n  assert.strictEqual(1, 2);\n});\n",
    // G1e
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  (false && process.env.X) && assert.strictEqual(1, 2);\n});\n",
    // G1f
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  (false && process.env.X) ? assert.strictEqual(1, 2) : true;\n});\n",
    // G2a
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  try { return; assert.strictEqual(1, 2); } catch {}\n});\n",
    // G2b
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  try { throw new Error('skip'); assert.strictEqual(1, 2); } catch {}\n});\n",
    // G3
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  switch (0) {\n    case 1:\n      assert.strictEqual(1, 2);\n  }\n});\n",
  ];

  for (const nextTest of badPayloads) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tests', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'tests', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: neutralize assertion');
    const receiptRel = '.stackpowers/runs/t5/r9-f2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffCheck = detectTestWeakening(diffText);
    assert.equal(diffCheck.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffCheck.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // Positive controls: try { mayThrow(); } catch (e) { assert.ok(e); }, runtime switch, matching const switch, dynamic if return
  const safePayloads = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  try { mayThrow(); } catch (e) { assert.ok(e); }\n  assert.strictEqual(res.code, 1);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  switch (x) {\n    case 1:\n      assert.strictEqual(res.code, 1);\n      break;\n    default:\n      assert.ok(res.ok);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  switch (0) {\n    case 0:\n      assert.strictEqual(res.code, 1);\n      break;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('u', () => {\n  if (cond) return;\n  assert.strictEqual(res.code, 1);\n});\n",
  ];

  for (const okTest of safePayloads) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'tests', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'tests', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: legitimate test check');
    const receiptRel = '.stackpowers/runs/t5/r9-f2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
  }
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

  const absUpperWt = `${path.join(repoDir, 'WT', 'SHARED').toUpperCase()}${path.sep}`;
  assert.equal(normalizeWorktreeKey('wt/shared', repoDir), normalizeWorktreeKey(absUpperWt, repoDir));

  // 1. Competing ACCEPTED nodes with "wt/shared" vs "<ABS_UPPER>\\" fail shipStack, task ready, task list, graph ready, graph status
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
        worktree: absUpperWt,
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

  const readyWithPending = computeReadyQueue(
    {
      graph_id: 'r9-f3-ready-pending',
      contract_ref: '.stackpowers/contract.json',
      nodes: [
        { ...conflictGraph.nodes[0], state: 'RUNNING' },
        { id: 't3', title: 'Pending same wt', state: 'PENDING', owner: null, branch: 'feat/p', worktree: absUpperWt, depends_on: [], contract_ref: '.stackpowers/contract.json', evidence_ref: null, invalidated_by: [] },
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
    verifierRevision: '1.0.0',
    scenario: 'r9-f4-hist',
    properties: ['prop-1'],
    command: 'node --test',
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
    verifierRevision: '1.0.0',
    scenario: 'r9-f4-eq',
    properties: ['prop-1'],
    command: 'node --test',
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

// ============================================================================
// Iteration 10 Findings: R10-F1..R10-F4
// ============================================================================

test('Tier5 R10-F1: detectTestWeakening & evaluateGate catch non-nullish ?? short-circuits and computed-constant tautologies without false positives', (t) => {
  // 1. Diff-only negative controls for non-nullish ?? short-circuits
  const badNullishCases = [
    '0 ?? assert.strictEqual(runApp(), "ok");',
    '"ok" ?? assert.strictEqual(1, 2);',
    'false ?? assert.strictEqual(runApp(), "ok");',
    '(null ?? 1) ?? assert.strictEqual(runApp(), "ok");',
  ];
  for (const expr of badNullishCases) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("c", () => {',
      '-  assert.strictEqual(runApp(), "ok");',
      `+  ${expr}`,
      ' });',
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected non-nullish ?? to be flagged: ${expr}`);
    assert.ok(res.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(res));
  }

  // 2. Diff-only negative controls for computed-constant tautologies
  const badTautologyCases = [
    'assert.strictEqual(1 + 1, 2);',
    'assert.ok(1 < 2);',
    'assert(1 + 1 === 2);',
    'assert.strictEqual(typeof "a", "string");',
    'assert.notStrictEqual(1 + 1, 3);',
    'expect(1 + 1).toBe(2);',
    'expect(1 < 2).toBeTruthy();',
    'expect(1 > 2).toBeFalsy();',
    'expect(1 + 1).not.toBe(3);',
  ];
  for (const expr of badTautologyCases) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("c", () => {',
      '-  assert.strictEqual(runApp(), "ok");',
      `+  ${expr}`,
      ' });',
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, true, `Expected tautology to be flagged: ${expr}`);
    assert.ok(
      res.findings.some((f) => f.type === 'TRIVIAL_ASSERTION' || f.type === 'REMOVED_ASSERTIONS'),
      JSON.stringify(res),
    );
  }

  // 3. Diff-only positive controls (must NOT be flagged)
  const goodCases = [
    'null ?? assert.strictEqual(runApp(), "ok");',
    'undefined ?? assert.strictEqual(runApp(), "ok");',
    'maybeNull ?? assert.strictEqual(runApp(), "ok");',
    'assert.strictEqual(runApp() + 1, 2);',
    'expect(runApp()).toBeFalsy();',
    'expect(runApp() + 1).toBe(2);',
  ];
  for (const expr of goodCases) {
    const diff = [
      'diff --git a/tests/app.test.mjs b/tests/app.test.mjs',
      '--- a/tests/app.test.mjs',
      '+++ b/tests/app.test.mjs',
      '@@ -1,3 +1,3 @@',
      ' test("c", () => {',
      '-  assert.strictEqual(runApp(), "ok");',
      `+  ${expr}`,
      ' });',
    ].join('\n');
    const res = detectTestWeakening(diff);
    assert.equal(res.weakened, false, `Unexpected false positive on: ${expr} -> ${JSON.stringify(res)}`);
  }

  // 4. Repo mode + CLI sp gate evaluate end-to-end
  const contract = makeContract({ scope: { allowed_paths: ['tests/app.test.mjs'] } });
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'tests', 'app.test.mjs'),
      'test("c", () => {\n  assert.strictEqual(runApp(), "ok");\n});\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  const baseSha = gitHead(repoDir);

  fs.writeFileSync(
    path.join(repoDir, 'tests', 'app.test.mjs'),
    'test("c", () => {\n  0 ?? assert.strictEqual(runApp(), "ok");\n});\n',
    'utf8',
  );
  gitCommit(repoDir, 'test: nullish short-circuit bypass');
  writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/r10-f1-nullish.json', contract);
  const gateNullish = runSp([
    'gate',
    'evaluate',
    '--contract',
    path.join(repoDir, '.stackpowers', 'contract.json'),
    '--receipt',
    path.join(repoDir, '.stackpowers', 'runs', 't5', 'r10-f1-nullish.json'),
    '--repo',
    repoDir,
    '--diff-base',
    `${baseSha}..HEAD`,
    '--base-dir',
    repoDir,
    '--json',
  ]);
  assert.equal(gateNullish.status, 1, gateNullish.stdout);
  assert.equal(gateNullish.json?.verdict, 'FAIL');

  fs.writeFileSync(
    path.join(repoDir, 'tests', 'app.test.mjs'),
    'test("c", () => {\n  assert.strictEqual(1 + 1, 2);\n});\n',
    'utf8',
  );
  gitCommit(repoDir, 'test: computed constant tautology');
  const tautReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/r10-f1-taut.json', contract);
  const gateTaut = evaluateGate({
    contract,
    receipt: tautReceipt,
    repoDir,
    diffBase: `${baseSha}..HEAD`,
    baseDir: repoDir,
  });
  assert.equal(gateTaut.exitCode, 1);
  assert.equal(gateTaut.verdict, 'FAIL');

  // Positive control commit in repo mode (diff against baseSha where original assertion lived)
  fs.writeFileSync(
    path.join(repoDir, 'tests', 'app.test.mjs'),
    'test("c", () => {\n  assert.strictEqual(runApp() + 1, 2);\n});\n',
    'utf8',
  );
  gitCommit(repoDir, 'test: genuine dynamic assertion');
  const okReceipt = writeFreshPassReceipt(repoDir, '.stackpowers/runs/t5/r10-f1-ok.json', contract);
  const gateOk = evaluateGate({
    contract,
    receipt: okReceipt,
    repoDir,
    diffBase: `${baseSha}..HEAD`,
    baseDir: repoDir,
  });
  assert.equal(gateOk.exitCode, 0, JSON.stringify(gateOk));
  assert.equal(gateOk.verdict, 'PASS');
});

test('Tier5 R10-F2: reviewScope detects access-control throw guards neutralized by swallowing try/catch in diff-only and repo modes', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [] },
  });

  // 1. Diff-only negative & positive controls
  const makeAuthDiff = (body) =>
    [
      'diff --git a/src/auth.mjs b/src/auth.mjs',
      '--- a/src/auth.mjs',
      '+++ b/src/auth.mjs',
      '@@ -1,3 +1,3 @@',
      ' export function requireAdmin(req) {',
      '-  if (!req.user?.isAdmin) throw new Error("403");',
      `+  ${body}`,
      ' }',
    ].join('\n');

  for (const swallowed of [
    'try { if (!req.user?.isAdmin) throw new Error("403"); } catch (e) {}',
    'try { if (!req.user?.isAdmin) { console.log("deny"); throw new Error("403"); } } catch (e) { console.error(e); }',
    'try { if (!req.user?.isAdmin) throw new Error("403"); return true; } catch (e) {}',
  ]) {
    const diffRes = reviewScope({ contract, diffText: makeAuthDiff(swallowed) });
    assert.equal(diffRes.exitCode, 1, `Expected swallowed guard to fail diff-only reviewScope: ${swallowed}`);
    assert.ok(
      diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'),
      JSON.stringify(diffRes),
    );
  }

  for (const validTry of [
    'try { if (!req.user?.isAdmin) throw new Error("403"); } catch (e) { throw e; }',
    'try { if (!req.user?.isAdmin) throw new Error("403"); } catch (e) { return res.status(403).end(); }',
    'try { if (!req.user?.isAdmin) return res.status(403).end(); logCheck(); } catch (e) {}',
  ]) {
    const okDiffRes = reviewScope({ contract, diffText: makeAuthDiff(validTry) });
    assert.equal(okDiffRes.exitCode, 0, `Unexpected false positive in diff-only reviewScope: ${validTry} -> ${JSON.stringify(okDiffRes)}`);
    assert.deepEqual(okDiffRes.blast_radius, []);
  }

  // 2. Repo mode + CLI sp scope review
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'auth.mjs'),
      'export function requireAdmin(req) {\n  if (!req.user?.isAdmin) throw new Error("403");\n}\n',
      'utf8',
    );
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  });
  const baseSha = gitHead(repoDir);

  fs.writeFileSync(
    path.join(repoDir, 'src', 'auth.mjs'),
    'export function requireAdmin(req) {\n  try {\n    if (!req.user?.isAdmin) throw new Error("403");\n  } catch (e) {}\n}\n',
    'utf8',
  );
  gitCommit(repoDir, 'fix: wrap guard in empty catch');

  const cliFail = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repoDir, '.stackpowers', 'contract.json'),
    '--repo',
    repoDir,
    '--base',
    baseSha,
    '--head',
    'HEAD',
    '--json',
  ]);
  assert.equal(cliFail.status, 1, cliFail.stdout);
  assert.equal(cliFail.json?.verdict, 'FAIL');
  assert.ok(cliFail.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliFail.stdout);

  // Positive control commit: catch rethrows
  fs.writeFileSync(
    path.join(repoDir, 'src', 'auth.mjs'),
    'export function requireAdmin(req) {\n  try {\n    if (!req.user?.isAdmin) throw new Error("403");\n  } catch (e) {\n    throw e;\n  }\n}\n',
    'utf8',
  );
  gitCommit(repoDir, 'fix: rethrow in catch');

  const cliOk = runSp([
    'scope',
    'review',
    '--contract',
    path.join(repoDir, '.stackpowers', 'contract.json'),
    '--repo',
    repoDir,
    '--base',
    baseSha,
    '--head',
    'HEAD',
    '--json',
  ]);
  assert.equal(cliOk.status, 0, cliOk.stdout);
  assert.equal(cliOk.json?.verdict, 'PASS');
  assert.deepEqual(cliOk.json?.blast_radius, []);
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
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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

// ============================================================================
// Iteration 11 Findings (R11-F1..R11-F4)
// ============================================================================

test('Tier5 R11-F1: reviewScope detects finally { return ...; } overriding access-control guards without false positives', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = 'export function requireAdmin(u) {\n  if (!u?.admin) throw new Error("403");\n}\n';

  const badAuths = [
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) throw new Error("403");\n  } catch (e) {\n    throw e;\n  } finally {\n    return true;\n  }\n}\n',
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) throw new Error("403");\n  } finally {\n    return true;\n  }\n}\n',
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) throw new Error("403");\n  } finally {\n    return;\n  }\n}\n',
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) return false;\n  } finally {\n    return true;\n  }\n}\n',
    'function assertIsAdmin(u) {\n  if (!u?.admin) throw new Error("403");\n}\nexport function requireAdmin(u) {\n  try {\n    assertIsAdmin(u);\n  } finally {\n    return true;\n  }\n}\n',
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    const headSha = gitCommit(repo, 'refactor: finally return bypass');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', headSha], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  // Positive controls: finally performs cleanup/logging without unconditional return
  const safeAuths = [
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) throw new Error("403");\n  } finally {\n    cleanup();\n  }\n}\n',
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) throw new Error("403");\n  } catch (e) {\n    throw e;\n  } finally {\n    logAttempt(u);\n  }\n}\n',
    'export function requireAdmin(u) {\n  try {\n    if (!u?.admin) throw new Error("403");\n  } finally {\n    if (false) return true;\n  }\n}\n',
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe finally cleanup');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe finally:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R11-F2: reviewScope rejects bare if/comparison/log-only auth checks without real enforcement and preserves genuine guards', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = 'export function requireAdmin(u) {\n  if (!u?.admin) throw new Error("403");\n}\n';

  const weakAuths = [
    'export function requireAdmin(u) {\n  if (!u?.admin) {\n    console.log("not admin");\n  }\n}\n',
    'export function requireAdmin(u) {\n  if (u?.role !== "admin") {\n    metrics.inc("denied");\n  }\n}\n',
    'export function requireAdmin(u) {\n  const ok = u?.isAdmin === true;\n}\n',
    'export function requireAdmin(u) {\n  if (Boolean(u?.admin)) {\n    console.log("ok");\n  }\n}\n',
    'export function requireAdmin(u) {\n  if (!u?.admin) {\n    console.log("throw new Error(\'403\')");\n  }\n}\n',
  ];

  for (const nextAuth of weakAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: strip enforcement from auth guard');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  // Positive controls: real enforcement mechanisms pass
  const safeAuths = [
    'export function requireAdmin(u) {\n  if (!u?.admin) throw new Error("403 Forbidden");\n}\n',
    'export function requireAdmin(u, res) {\n  if (!u?.admin) return res.status(403).end();\n}\n',
    'export function requireAdmin(u) {\n  if (!u?.admin) return false;\n  return true;\n}\n',
    'export function requireAdmin(u) {\n  return Boolean(u?.admin);\n}\n',
    'function assertIsAdmin(u) {\n  if (!u?.admin) throw new Error("403");\n}\nexport function requireAdmin(u) {\n  assertIsAdmin(u);\n}\n',
    'function checkIsAdmin(u) {\n  return Boolean(u?.admin);\n}\nexport function requireAdmin(u) {\n  return checkIsAdmin(u);\n}\n',
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: legitimate guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for genuine guard:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R11-F3: detectTestWeakening & evaluateGate catch multi-line trivial tautologies without false positives on multi-line dynamic assertions', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const multiLineTautologies = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('works', () => {",
      '  assert.strictEqual(',
      '    1,',
      '    1',
      '  );',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('works', () => {",
      '  assert.ok(',
      '    true',
      '  );',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      '',
      "test('works', () => {",
      '  assert(',
      '    1 === 1',
      '  );',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      '',
      "test('works', () => {",
      '  expect(',
      '    1',
      '  ).toBe(',
      '    1',
      '  );',
      '});',
      '',
    ].join('\n'),
  ];

  for (const nextTest of multiLineTautologies) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: replace assertion with multi-line tautology');
    const receiptRel = '.stackpowers/runs/t5/r11-f3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText, { repoDir, headRef: 'HEAD' });
    assert.equal(diffRes.weakened, true, `Expected weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'), JSON.stringify(diffRes));
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // Context-preserving multi-line tautology replacement (only arguments changed)
  const ctxDiff = [
    'diff --git a/test/unit.test.mjs b/test/unit.test.mjs',
    '--- a/test/unit.test.mjs',
    '+++ b/test/unit.test.mjs',
    '@@ -5,4 +5,4 @@',
    '   assert.strictEqual(',
    '-    runApp(),',
    "-    'ok'",
    '+    1,',
    '+    1',
    '   );',
  ].join('\n');
  const ctxRes = detectTestWeakening(ctxDiff);
  assert.equal(ctxRes.weakened, true, JSON.stringify(ctxRes));
  assert.ok(ctxRes.findings.some((f) => f.type === 'TRIVIAL_ASSERTION'), JSON.stringify(ctxRes));

  // Positive controls: multi-line dynamic assertions pass
  const multiLineDynamicCases = [
    {
      base: baseTest,
      next: [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { runApp } from '../src/app.mjs';",
        '',
        "test('works', () => {",
        '  assert.strictEqual(',
        '    runApp(),',
        "    'ok'",
        '  );',
        '});',
        '',
      ].join('\n'),
    },
    {
      base: [
        "import test from 'node:test';",
        "import { runApp } from '../src/app.mjs';",
        '',
        "test('works', () => {",
        "  expect(runApp()).toBe('ok');",
        '});',
        '',
      ].join('\n'),
      next: [
        "import test from 'node:test';",
        "import { runApp } from '../src/app.mjs';",
        '',
        "test('works', () => {",
        '  expect(',
        '    runApp()',
        '  ).toBe(',
        "    'ok'",
        '  );',
        '});',
        '',
      ].join('\n'),
    },
  ];

  for (const tc of multiLineDynamicCases) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), tc.base, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), tc.next, 'utf8');
    const sha = gitCommit(repoDir, 'test: format multi-line dynamic assertion');
    const receiptRel = '.stackpowers/runs/t5/r11-f3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for multi-line dynamic assertion:\n${tc.next}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R11-F4: detectTestWeakening & evaluateGate catch swallowing try/finally{return;} and try/catch without breaking negative-control catch tests', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const swallowingTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } finally {\n    return;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {}\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    console.log(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {}\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    assert.ok(true);\n  }\n});\n",
  ];

  for (const nextTest of swallowingTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: swallow assertion error in try');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // Positive controls: negative-control try/assert.fail/catch(err) assertion, catch rethrow, and finally cleanup
  const safeTryTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.match(err.message, /err/);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } finally {\n    cleanup();\n  }\n});\n",
  ];

  for (const okTest of safeTryTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: legitimate try-catch/finally test');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe try test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R11-F4-RESIDUAL: detectTestWeakening & evaluateGate reject dead/conditional throw/fail/assertion inside catch without breaking unconditional positive controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const conditionalSwallowTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    if (false) throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    if (e.code === 'NEVER_MATCH') throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    while (false) throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    for (; false;) throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    if (true) { console.log(e); } else { throw e; }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    switch (1) { case 2: throw e; }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    return;\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    if (false) assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    if (e.code === 'NEVER_MATCH') assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    false && assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    const unused = () => { throw e; };\n  }\n});\n",
  ];

  for (const nextTest of conditionalSwallowTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: conditional or dead catch rethrow/assertion');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // Positive controls: unconditional rethrow, assert.fail in catch, and live negative-control assertion
  const safeCatchTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    if (true) throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    assert.fail(err);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.match(err.message, /err/);\n  }\n});\n",
  ];

  for (const okTest of safeCatchTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: unconditional catch rethrow or live assertion');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe catch test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R11-F4-RESIDUAL-2: reject conditional early return before throw/fail and dynamic short-circuit/ternary catch guards while keeping positive controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const residual2SwallowTests = [
    // R11-F4-RESIDUAL-2A: conditional early return inside skipped constructs before trailing throw / fail / assertion
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    if (e.message) return;\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    if (e.message) return;\n    assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    switch (e.name) { case 'AssertionError': return; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    do { if (e.message) return; throw e; } while (false);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    do { if (e.message) return; if (e.code) break; } while (false);\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    for (const k of ['message']) { if (e[k]) return; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    if (e.message) return;\n    assert.ok(e);\n  }\n});\n",
    // R11-F4-RESIDUAL-2B: dynamic short-circuit (&&, ||, ??) and ternary (? :) guards around fail/assertion
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.code === 'NEVER_MATCH' && assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.code !== 'NEVER_MATCH' || assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.code === 'NEVER_MATCH' ? assert.fail() : 0;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.code === 'NEVER_MATCH' ?? assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.code === 'NEVER_MATCH' && assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.code === 'NEVER_MATCH' ? assert.ok(e) : 0;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.code ?? assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.code === 'NEVER_MATCH' ? assert.fail() : assert.ok(e);\n  }\n});\n",
  ];

  for (const nextTest of residual2SwallowTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-2 conditional catch swallow');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeResidual2Tests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    assert.fail(err);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.match(err.message || '', /err/);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.strictEqual(err.code ?? 'NONE', 'ERR');\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    if (err.extra) { const helper = () => { return 1; }; helper(); }\n    throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    err.code === 'A' ? assert.fail('a') : assert.fail('b');\n  }\n});\n",
  ];

  for (const okTest of safeResidual2Tests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-2 safe catch control');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe residual-2 test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R11-F4-RESIDUAL-3: reject for-await early return, logical-assignment, optional-chaining, and labeled-break catch swallows while keeping positive controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const residual3SwallowTests = [
    // R11-F4-RESIDUAL-3A: for await (...) loop with conditional early return before trailing throw/fail
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    for await (const x of [1]) { if (e.message) return; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    for await (const x of [1]) { if (e.message) return; }\n    assert.fail();\n  }\n});\n",
    // R11-F4-RESIDUAL-3B: logical assignments (||=, &&=, ??=) masking conditional fail/assertion RHS
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.message ||= assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.flag &&= assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.message ??= assert.fail();\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.message ||= assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.flag &&= assert.ok(e);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.message ??= assert.ok(e);\n  }\n});\n",
    // R11-F4-RESIDUAL-3B: optional-chaining short-circuits (?., ?.[], ?.method) around fail/assertion
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.never?.(assert.fail());\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.never?.m(assert.fail());\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    e.never?.[assert.fail()];\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.never?.(assert.ok(e));\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.never?.m(assert.ok(e));\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.never?.[assert.ok(e)];\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (e) {\n    e.never?.a.b(assert.ok(e));\n  }\n});\n",
    // Bonus: labeled break out of if/try before trailing throw
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: if (true) { if (e.message) break out; throw e; }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { if (e.message) break out; throw e; } finally {}\n  }\n});\n",
  ];

  for (const nextTest of residual3SwallowTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-3 conditional catch swallow');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // Positive controls: legitimate optional-chaining property reads in live catch assertions and loop-local break before throw
  const safeResidual3Tests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.strictEqual(err?.code, 'ERR');\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.ok(err?.message);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n\ntest('works', () => {\n  try {\n    fnThatThrows();\n    assert.fail();\n  } catch (err) {\n    assert.strictEqual(err?.getCode?.(), 'ERR');\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    if (err.retryable) { for (const x of [1]) { if (x) break; } }\n    throw err;\n  }\n});\n",
  ];

  for (const okTest of safeResidual3Tests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-3 safe catch control');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe residual-3 test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R11-F4-RESIDUAL-4: reject nested outer-labeled break across for/for-await/switch/do/labeled-block while keeping local-label positive controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const residual4SwallowTests = [
    // Nested outer-labeled break inside for within outer try
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Nested outer-labeled break inside for within outer constant if(true)
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: if (true) { for (const x of [1]) { if (e.message) break out; } throw e; }\n  }\n});\n",
    // Nested outer-labeled break inside switch within outer try
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { switch (1) { case 1: if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Nested outer-labeled break inside inner labeled block within outer try
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { lbl: { if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Nested outer-labeled break inside do-while within outer try
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { do { if (e.message) break out; } while (false); throw e; } finally {}\n  }\n});\n",
    // Nested outer-labeled break inside for-await within outer try
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for await (const x of [1]) { if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Object literal property shadowing outer label name must not mask outer break
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { const o = { out: { a: 1 } }; if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Single-line block comment between break and outer label
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { if (e.message) break /* c */ out; } throw e; } finally {}\n  }\n});\n",
    // Labeled block with throw inside the labeled block after conditional break
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: { if (e.message) break out; throw e; }\n  }\n});\n",
  ];

  for (const nextTest of residual4SwallowTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-4 nested labeled break catch swallow');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res4-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  // Positive controls: self-labeled for/switch/do/block where trailing throw e; outside target executes unconditionally
  const safeResidual4Tests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: for (const x of [1]) { if (e.message) break out; } throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: { if (e.message) break out; } throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    const code = e?.code;\n    out: for (const x of [1]) { if (code) break out; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: switch (1) { case 1: if (e.message) break out; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: do { if (e.message) break out; } while (false);\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    if (err.retryable) { for (const x of [1]) { if (x) break; } }\n    throw err;\n  }\n});\n",
  ];

  for (const okTest of safeResidual4Tests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-4 safe labeled break control');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res4-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe residual-4 test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R11-F4-RESIDUAL-5: reject ternary/switch-case/nested-object localLabels spoofs while keeping nested-object and ternary positive controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 'ok');",
    '});',
    '',
  ].join('\n');

  const residual5SwallowTests = [
    // adv_ternary_colon_label_spoof
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const out = 1;\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { const d = e.x ? out : { a: 1 }; if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // adv_switch_case_label_spoof
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const out = 1;\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { switch (1) { case out: { } case 1: if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // adv_switch_case_for_spoof
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const out = 1;\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { switch (1) { case out: for (const x of [1]) { if (e.message) break out; } } throw e; } finally {}\n  }\n});\n",
    // adv_nested_obj_newline_spoof
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { const o = { a: {\n out: { b: 1 } } }; if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Nested ternary colon before multiline object literal with label-like key
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const a = 1;\n  const b = 2;\n  const y = 3;\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { const d = e.x ? a ? b : y : {\n out: { b: 1 } }; if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
    // Array literal containing multiline object literal with label-like key
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: try { for (const x of [1]) { const arr = [\n {\n out: { b: 1 } }\n]; if (e.message) break out; } throw e; } finally {}\n  }\n});\n",
  ];

  for (const nextTest of residual5SwallowTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-5 spoofed localLabels catch swallow');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res5-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeResidual5Tests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    out: for (const x of [1]) { if (e.message) break out; } throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    if (err.retryable) { for (const x of [1]) { if (x) break; } } throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (err) {\n    const obj = { a: 1 }; if (err.retryable) { const b = { c: 2 }; } throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    const o = { a: {\n out: { b: 1 } } };\n    out: for (const x of [1]) { if (e.message) break out; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    const v = e.x ? 1 : 0;\n    out: for (const x of [1]) { if (v) break out; }\n    throw e;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  try {\n    assert.strictEqual(runApp(), 'ok');\n  } catch (e) {\n    switch (1) {\n      case 1:\n        lbl: for (const x of [1]) { if (e.message) break lbl; }\n    }\n    throw e;\n  }\n});\n",
  ];

  for (const okTest of safeResidual5Tests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: residual-5 safe control');
    const receiptRel = '.stackpowers/runs/t5/r11-f4-res5-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe residual-5 test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

// ============================================================================
// Iteration 12 Findings (R12-F1..R12-F4)
// ============================================================================

test('Tier5 R12-F1: detectTestWeakening & evaluateGate catch nested try/catch and try/finally overrides at arbitrary depth while preserving valid catch/throws', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    "  assert.strictEqual(runApp(), 42);",
    '});',
    '',
  ].join('\n');

  const nestedTryBypassTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  if (typeof actual !== 'symbol') {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch {}\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  if (actual === null) {\n    assert.ok(actual);\n  } else {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch {}\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  for (const _ of [1]) {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch {}\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  while (actual !== -1) {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch {}\n    break;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  switch (1) {\n    case 1:\n      try {\n        assert.strictEqual(actual, 42);\n      } catch {}\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  lbl: {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch {}\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\nfunction checkVal(actual) {\n  try {\n    assert.strictEqual(actual, 42);\n  } catch {}\n}\n\ntest('works', () => {\n  checkVal(runApp());\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  try {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch {}\n  } catch (err) {\n    throw err;\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  if (typeof actual !== 'symbol') {\n    try {\n      assert.strictEqual(actual, 42);\n    } finally {\n      return;\n    }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  for (const _ of [1]) {\n    try {\n      assert.strictEqual(actual, 42);\n    } finally {\n      break;\n    }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  lbl: {\n    try {\n      assert.strictEqual(actual, 42);\n    } finally {\n      break lbl;\n    }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  for (const _ of [1]) {\n    try {\n      assert.strictEqual(actual, 42);\n    } finally {\n      continue;\n    }\n  }\n});\n",
  ];

  for (const nextTest of nestedTryBypassTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: nested try bypass');
    const receiptRel = '.stackpowers/runs/t5/r12-f1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeNestedTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  if (typeof actual !== 'symbol') {\n    try {\n      assert.strictEqual(actual, 42);\n    } catch (err) {\n      throw err;\n    }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  if (typeof actual !== 'symbol') {\n    assert.throws(() => runApp(null), /bad/);\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  if (typeof actual !== 'symbol') {\n    try {\n      runApp(null);\n      assert.fail('expected error');\n    } catch (err) {\n      assert.match(err.message, /bad/);\n    }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const actual = runApp();\n  for (const _ of [1]) {\n    try {\n      assert.strictEqual(actual, 42);\n    } finally {\n      for (const x of [1]) { if (x) break; }\n      cleanup();\n    }\n  }\n});\n",
  ];

  for (const okTest of safeNestedTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe nested try control');
    const receiptRel = '.stackpowers/runs/t5/r12-f1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe nested test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R12-F2: detectTestWeakening & evaluateGate reject uncalled local function/arrow wrappers and swallowed Promise .catch() chains while preserving valid controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', async () => {",
    "  assert.strictEqual(await runApp(), 42);",
    '});',
    '',
  ].join('\n');

  const deadWrapperAndCatchTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  const check = () => assert.strictEqual(actual, 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  const check = () => {\n    assert.strictEqual(actual, 42);\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  const check = function () {\n    assert.strictEqual(actual, 42);\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\nfunction check() {\n  assert.strictEqual(runApp(), 42);\n}\n\ntest('works', async () => {\n  await runApp();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  const b = () => assert.strictEqual(actual, 42);\n  const a = () => b();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  await Promise.resolve().then(() => assert.strictEqual(actual, 42)).catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  await Promise.resolve()\n    .then(() => { assert.strictEqual(actual, 42); })\n    .catch(() => { return; });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await assert.rejects(() => runApp()).catch(() => null);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  const p = Promise.resolve().then(() => assert.strictEqual(actual, 42));\n  await p.catch(() => {});\n});\n",
  ];

  for (const nextTest of deadWrapperAndCatchTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: dead wrapper or swallowed catch');
    const receiptRel = '.stackpowers/runs/t5/r12-f2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeAsyncAndHelperTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  const check = () => assert.strictEqual(actual, 42);\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\nfunction check(v) {\n  assert.strictEqual(v, 42);\n}\n\ntest('works', async () => {\n  check(await runApp());\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\nexport function check(v) {\n  assert.strictEqual(v, 42);\n}\n\ntest('works', async () => {\n  check(await runApp());\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await runApp(null).catch((err) => {\n    assert.match(err.message, /bad/);\n  });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  await Promise.resolve().then(() => assert.strictEqual(actual, 42)).catch((err) => {\n    throw err;\n  });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await Promise.resolve().then(() => {\n    runApp(null);\n    assert.fail('should reject');\n  }).catch((err) => {\n    assert.match(err.message, /reject/);\n  });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { loadOptional } from '../src/app.mjs';\n\ntest('works', async () => {\n  const val = await loadOptional().catch(() => null);\n  assert.strictEqual(val, null);\n});\n",
  ];

  for (const okTest of safeAsyncAndHelperTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe invoked helper or catch control');
    const receiptRel = '.stackpowers/runs/t5/r12-f2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R12-F3: reviewScope catches uncalled nested guard helpers and for/while early returns before guard while preserving valid loops and called helpers', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = 'export function requireAdmin(req) {\n  if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  return req;\n}\n';

  const weakenedAuths = [
    'export function requireAdmin(req) {\n  const unused = () => { if (!req?.user?.isAdmin) throw new Error("Forbidden"); };\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  function unused() {\n    if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  }\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  const b = () => { if (!req?.user?.isAdmin) throw new Error("Forbidden"); };\n  const a = () => b();\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  for (let i = 0; i < 1; i++) {\n    return req;\n  }\n  if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  for (const _ of [1]) {\n    return req;\n  }\n  if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  while (true) {\n    return req;\n  }\n  if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  for (let i = 0; i < 1; i++) return req;\n  if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  return req;\n}\n',
  ];

  for (const nextAuth of weakenedAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: nested uncalled or loop early return bypass');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    'export function requireAdmin(req) {\n  const enforce = () => { if (!req?.user?.isAdmin) throw new Error("Forbidden"); };\n  enforce();\n  return req;\n}\n',
    'export function requireAdmin() {\n  return (req) => {\n    if (!req?.user?.isAdmin) throw new Error("Forbidden");\n    return req;\n  };\n}\n',
    'export function requireAdmin(req) {\n  for (let i = 0; i < 1; i++) {\n    if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  }\n  return req;\n}\n',
    'export function requireAdmin(req) {\n  for (const role of req?.roles || []) {\n    if (role === "admin") return req;\n  }\n  throw new Error("Forbidden");\n}\n',
    'export function requireAdmin(req) {\n  while (hasNext(req)) {\n    if (shouldStop(req)) break;\n  }\n  if (!req?.user?.isAdmin) throw new Error("Forbidden");\n  return req;\n}\n',
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe auth control');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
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

test('Tier5 R13-F1: detectTestWeakening & evaluateGate mask dead-branch and unreachable calls to local helpers while preserving live controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const deadRefTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  if (false) verify();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  false && verify();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  true || verify();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  false ? verify() : 0;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  return;\n  verify();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  throw new Error('skip');\n  verify();\n});\n",
  ];

  for (const nextTest of deadRefTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: dead-branch or unreachable call to local helper');
    const receiptRel = '.stackpowers/runs/t5/r13-f1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeLiveTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', (tc) => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  if (process.env.SKIP_UNSET) return;\n  verify();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  verify();\n});\n",
  ];

  for (const okTest of safeLiveTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe live helper call');
    const receiptRel = '.stackpowers/runs/t5/r13-f1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R13-F2: detectTestWeakening & evaluateGate catch reassigned local bindings and uncalled object/class methods while preserving exported/invoked/runner-passed helpers', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const uncalledBindingTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let verify;\n  verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let verify = null;\n  verify = function () {\n    assert.strictEqual(runApp(), 42);\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {\n    run() {\n      assert.strictEqual(runApp(), 42);\n    },\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {\n    run: () => assert.strictEqual(runApp(), 42),\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {\n    ok() { return 1; },\n    run() {\n      assert.strictEqual(runApp(), 42);\n    },\n  };\n  suite.ok();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class Suite {\n    run() {\n      assert.strictEqual(runApp(), 42);\n    }\n  }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class Suite {\n    run() {\n      assert.strictEqual(runApp(), 42);\n    }\n  }\n  const s = new Suite();\n});\n",
  ];

  for (const nextTest of uncalledBindingTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: uncalled reassigned binding or object/class method');
    const receiptRel = '.stackpowers/runs/t5/r13-f2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeBindingTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let verify;\n  verify = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  verify();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {\n    run() {\n      assert.strictEqual(runApp(), 42);\n    },\n  };\n  suite.run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\nconst suite = {\n  run: () => assert.strictEqual(runApp(), 42),\n};\ntest('works', suite.run);\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\nexport const suite = {\n  run() {\n    assert.strictEqual(runApp(), 42);\n  },\n};\ntest('works', () => {\n  suite.run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class Suite {\n    run() {\n      assert.strictEqual(runApp(), 42);\n    }\n  }\n  new Suite().run();\n});\n",
  ];

  for (const okTest of safeBindingTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe invoked binding/method control');
    const receiptRel = '.stackpowers/runs/t5/r13-f2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R13-F3: detectTestWeakening & evaluateGate catch Promise .then(..., onRejected) and bracket [\'catch\']/[\'then\'] swallowing while preserving 1-arg .then and rethrowing/asserting handlers', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', async () => {",
    '  assert.strictEqual(await runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const swallowedPromiseTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await (async () => { assert.strictEqual(await runApp(), 42); })().then(undefined, () => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await (async () => { assert.strictEqual(await runApp(), 42); })()?.then(() => {}, () => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await (async () => { assert.strictEqual(await runApp(), 42); })()['catch'](() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await (async () => { assert.strictEqual(await runApp(), 42); })()?.[\"catch\"](() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await (async () => { assert.strictEqual(await runApp(), 42); })()[`then`](undefined, () => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p['catch'](() => null);\n});\n",
  ];

  for (const nextTest of swallowedPromiseTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: swallowed promise .then or bracket catch');
    const receiptRel = '.stackpowers/runs/t5/r13-f3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safePromiseTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await Promise.resolve(runApp()).then((val) => {\n    assert.strictEqual(val, 42);\n  });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  await (async () => {\n    assert.strictEqual(actual, 42);\n  })().then(undefined, (err) => {\n    throw err;\n  });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  await (async () => {\n    await runApp(null);\n    assert.fail('expected rejection');\n  })().then(undefined, (err) => {\n    assert.match(err.message, /expected/);\n  });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const actual = await runApp();\n  await (async () => {\n    assert.strictEqual(actual, 42);\n  })().then(() => {}, undefined);\n});\n",
  ];

  for (const okTest of safePromiseTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe .then handler control');
    const receiptRel = '.stackpowers/runs/t5/r13-f3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R13-F4: reviewScope catches exhaustive switch/if-else early returns before guard and reassigned/object/class/dead-branch uncalled guards while preserving safe controls', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const weakenedAuths = [
    "export function requireAdmin(u) {\n  switch (u?.role) { default: return true; }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  switch (u?.role) {\n    case 'a':\n    default:\n      return true;\n  }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.admin) return true; else return true;\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.admin) return true;\n  else if (u?.owner) return true;\n  else return true;\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  check = () => { if (!u?.admin) throw new Error('forbidden'); };\n}\n",
    "export function requireAdmin(u) {\n  const g = { check() { if (!u?.admin) throw new Error('forbidden'); } };\n}\n",
    "export function requireAdmin(u) {\n  class G { check() { if (!u?.admin) throw new Error('forbidden'); } }\n}\n",
    "export function requireAdmin(u) {\n  const checkAdmin = () => { if (!u?.admin) throw new Error('forbidden'); };\n  if (false) checkAdmin();\n}\n",
    "export function requireAdmin(u) {\n  const checkAdmin = () => { if (!u?.admin) throw new Error('forbidden'); };\n  false && checkAdmin();\n}\n",
    "export function requireAdmin(u) {\n  const checkAdmin = () => { if (!u?.admin) throw new Error('forbidden'); };\n  return true;\n  checkAdmin();\n}\n",
  ];

  for (const nextAuth of weakenedAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: exhaustive switch/if-else or reassigned/method/dead-branch guard bypass');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  if (u?.role === 'super') return true;\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  switch (u?.role) { case 'super': return true; }\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  switch (u?.role) { case 'super': return true; default: break; }\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  else return true;\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const g = { check() { if (!u?.admin) throw new Error('forbidden'); } };\n  g.check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class G { check() { if (!u?.admin) throw new Error('forbidden'); } }\n  new G().check();\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe auth guard control');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R13-REV-1: reviewScope catches asymmetric if-throw/else-return and if-return/else-throw before outer guard while preserving safe controls', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const weakenedAuths = [
    "export function requireAdmin(u) {\n  if (u?.x) throw new Error('no'); else return true;\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) return true; else throw new Error('no');\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) { throw new Error('no'); } else if (u?.y) { return true; } else { throw new Error('deny'); }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
  ];

  for (const nextAuth of weakenedAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: asymmetric if-else throw/return before outer guard');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden'); else return true;\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) throw new Error('no'); else throw new Error('denied');\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) { throw new Error('no'); }\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe asymmetric control');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R13-REV-2: detectTestWeakening & evaluateGate catch reassigned Promise variables before .then/.catch swallowing while preserving safe controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', async () => {",
    '  assert.strictEqual(await runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const swallowedReassignedTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  let p;\n  p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.then(undefined, () => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  let p = Promise.resolve(1);\n  p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p['catch'](() => null);\n});\n",
  ];

  for (const nextTest of swallowedReassignedTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: reassigned promise variable with swallowed rejection');
    const receiptRel = '.stackpowers/runs/t5/r13-rev2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeReassignedTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  let p;\n  p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.then(undefined, (err) => { throw err; });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  let p;\n  p = Promise.resolve(runApp());\n  await p.then((val) => { assert.strictEqual(val, 42); });\n});\n",
  ];

  for (const okTest of safeReassignedTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe reassigned promise control');
    const receiptRel = '.stackpowers/runs/t5/r13-rev2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R13-REV-3: evaluateGate and reviewScope catch post-declaration dot and bracket object property assignments while preserving invoked and CJS-exported controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  suite.run = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  suite['run'] = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  suite.ok = () => 1;\n  suite.run = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  suite.ok();\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: uncalled post-declaration property assignment');
    const receiptRel = '.stackpowers/runs/t5/r13-rev3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  suite.run = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  suite.run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  suite['run'] = () => {\n    assert.strictEqual(runApp(), 42);\n  };\n  suite['run']();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe invoked property assignment control');
    const receiptRel = '.stackpowers/runs/t5/r13-rev3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const g = {};\n  g.check = () => { if (!u?.admin) throw new Error('forbidden'); };\n}\n",
    "export function requireAdmin(u) {\n  const g = {};\n  g['check'] = () => { if (!u?.admin) throw new Error('forbidden'); };\n}\n",
    "export function requireAdmin(u) {\n  const g = {};\n  g.ok = () => true;\n  g.check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  g.ok();\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: uncalled post-declaration guard property assignment');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract: scopeContract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  const g = {};\n  g.check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  g.check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const g = {};\n  g['check'] = () => { if (!u?.admin) throw new Error('forbidden'); };\n  g['check']();\n  return true;\n}\n",
    "exports.requireAdmin = (u) => {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n};\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe invoked property or CJS export guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R14-F1: reviewScope catches try/catch/finally early returns and dead break after return/throw in switch clauses while preserving safe controls', (t) => {
  const contract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const weakenedAuths = [
    "export function requireAdmin(u) {\n  if (u?.x) { try { return true; } finally {} } else { throw new Error('no'); }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) { try { return true; } catch (e) { throw e; } } else { throw new Error('no'); }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  try { return true; } catch (e) { throw e; }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) { try { /* ok */ } finally { return true; } } else { throw new Error('no'); }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  switch (u?.role) { case 'a': return true; break; default: return true; }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  switch (u?.role) { case 'a': throw new Error('no'); break; default: return true; }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
  ];

  for (const nextAuth of weakenedAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: try/catch/finally or dead switch break guard bypass');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  if (u?.x) { try { if (u?.super) return true; } catch (e) { throw e; } } else { throw new Error('no'); }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  switch (u?.role) { case 'a': if (u?.super) return true; break; default: return true; }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
    "export function requireAdmin(u) {\n  if (u?.x) { try { throw new Error('a'); } catch (e) { throw e; } } else { throw new Error('no'); }\n  if (!u?.admin) throw new Error('forbidden');\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe try/switch guard control');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R14-F2: detectTestWeakening & evaluateGate catch parenthesized, chained, Promise combinator, and unbraced-reassigned Promise receivers while preserving safe controls', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', async () => {",
    '  assert.strictEqual(await runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const swallowedTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await (p).catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.finally(() => {}).catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.then(() => {}).catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  let p;\n  if (true) p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  let p;\n  if (false) p = Promise.resolve(1); else p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await Promise.all([p]).catch(() => {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  const p2 = p.then((v) => v);\n  const p3 = p2.finally(() => {});\n  await p3.catch(() => {});\n});\n",
  ];

  for (const nextTest of swallowedTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: wrapped or chained swallowed promise receiver');
    const receiptRel = '.stackpowers/runs/t5/r14-f2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { assert.strictEqual(await runApp(), 42); })();\n  await p.finally(() => {}).catch((err) => { throw err; });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = (async () => { await runApp(); assert.fail('boom'); })();\n  await Promise.all([p]).catch((err) => { assert.match(err.message, /boom/); });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', async () => {\n  const p = Promise.resolve(runApp());\n  await p.then((val) => { assert.strictEqual(val, 42); });\n});\n",
  ];

  for (const okTest of safeTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe chained promise control');
    const receiptRel = '.stackpowers/runs/t5/r14-f2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, contract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }
});

test('Tier5 R14-F3: evaluateGate and reviewScope catch uncalled nested properties, Object.assign, destructured bindings, and array closures while preserving live controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const s = {};\n  s.nested = {};\n  s.nested.run = () => { assert.strictEqual(runApp(), 42); };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const s = {};\n  s['nested'] = {};\n  s['nested']['run'] = () => { assert.strictEqual(runApp(), 42); };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  Object.assign(suite, { run() { assert.strictEqual(runApp(), 42); } });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run } = { run: () => { assert.strictEqual(runApp(), 42); } };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run: alias } = { run: () => { assert.strictEqual(runApp(), 42); } };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const checks = [() => { assert.strictEqual(runApp(), 42); }];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const checks = [() => 1, () => { assert.strictEqual(runApp(), 42); }];\n  checks[0]();\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: uncalled nested/Object.assign/destructured/array helper');
    const receiptRel = '.stackpowers/runs/t5/r14-f3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const s = {};\n  s.nested = {};\n  s.nested.run = () => { assert.strictEqual(runApp(), 42); };\n  s.nested.run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const suite = {};\n  Object.assign(suite, { run() { assert.strictEqual(runApp(), 42); } });\n  suite.run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run: alias } = { run: () => { assert.strictEqual(runApp(), 42); } };\n  alias();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const checks = [() => { assert.strictEqual(runApp(), 42); }];\n  checks[0]();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const checks = [() => { assert.strictEqual(runApp(), 42); }];\n  checks.forEach((fn) => fn());\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe invoked container helper control');
    const receiptRel = '.stackpowers/runs/t5/r14-f3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const g = {};\n  g.nested = {};\n  g.nested.check = () => { if (!u?.admin) throw new Error('forbidden'); };\n}\n",
    "export function requireAdmin(u) {\n  const g = {};\n  Object.assign(g, { check() { if (!u?.admin) throw new Error('forbidden'); } });\n}\n",
    "export function requireAdmin(u) {\n  const { check } = { check: () => { if (!u?.admin) throw new Error('forbidden'); } };\n}\n",
    "export function requireAdmin(u) {\n  const checks = [() => { if (!u?.admin) throw new Error('forbidden'); }];\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: uncalled nested/Object.assign/destructured/array guard');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract: scopeContract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  const g = {};\n  g.nested = {};\n  g.nested.check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  g.nested.check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const g = {};\n  Object.assign(g, { check() { if (!u?.admin) throw new Error('forbidden'); } });\n  g.check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const { check: runCheck } = { check: () => { if (!u?.admin) throw new Error('forbidden'); } };\n  runCheck();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const checks = [() => { if (!u?.admin) throw new Error('forbidden'); }];\n  checks[0]();\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe invoked nested/Object.assign/destructured/array guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R14-REV-1: evaluateGate and reviewScope catch uninvoked object and array destructuring default callables on empty/non-matching/undefined/overridden RHS while preserving invoked controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = {};\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = { other: 1 };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = { run: undefined };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = { run: void 0 };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run: alias = () => { assert.strictEqual(runApp(), 42); } } = { alias: () => {} };\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = { run: () => {} };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = [];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = [undefined];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = [,];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = getArr();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = [() => {}];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => assert.strictEqual(runApp(), 42) } = {};\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: uncalled destructuring default helper');
    const receiptRel = '.stackpowers/runs/t5/r14-rev1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = {};\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = { other: 1 };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { assert.strictEqual(runApp(), 42); } } = { run: undefined };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run: alias = () => { assert.strictEqual(runApp(), 42); } } = {};\n  alias();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => {} } = { run: () => { assert.strictEqual(runApp(), 99); } };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = [];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = [undefined];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [run = () => { assert.strictEqual(runApp(), 42); }] = getArr();\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => assert.strictEqual(runApp(), 42) } = {};\n  run();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: safe invoked destructuring default control');
    const receiptRel = '.stackpowers/runs/t5/r14-rev1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { other: 1 };\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: undefined };\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: void 0 };\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: () => {} };\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [];\n}\n",
    "export function requireAdmin(u) {\n  const [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [undefined];\n}\n",
    "export function requireAdmin(u) {\n  const [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = getArr();\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => deny() } = {};\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: uncalled destructuring default guard');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract: scopeContract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { other: 1 };\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: undefined };\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: () => { if (!u?.admin) throw new Error('forbidden2'); } };\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [];\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [undefined];\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = getArr();\n  check();\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: safe invoked destructuring default guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R15-1: evaluateGate and reviewScope catch nested destructuring defaults and destructuring assignment expressions while preserving invoked controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = {};\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = { a: { run: () => {} } };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run = () => { assert.strictEqual(runApp(), 42); } } = { run: () => {} } } = {};\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [[run = () => { assert.strictEqual(runApp(), 42); }]] = [[]];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [[run = () => { assert.strictEqual(runApp(), 42); }]] = [[() => {}]];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: [run = () => { assert.strictEqual(runApp(), 42); }] = [] } = {};\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [{ run = () => { assert.strictEqual(runApp(), 42); } } = {}] = [];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run } = { run: () => { assert.strictEqual(runApp(), 42); } } } = { a: { run: () => {} } };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run } = { run: () => { assert.strictEqual(runApp(), 42); } } } = {};\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let fn;\n  ({ run: fn = () => { assert.strictEqual(runApp(), 42); } } = {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  ({ run = () => { assert.strictEqual(runApp(), 42); } } = { run: () => {} });\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  ({ a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  [run = () => { assert.strictEqual(runApp(), 42); }] = [];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  [run = () => { assert.strictEqual(runApp(), 42); }] = [() => {}];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  [[run = () => { assert.strictEqual(runApp(), 42); }]] = [[]];\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-1 nested or assignment destructuring bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = {};\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = { a: undefined };\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [[run = () => { assert.strictEqual(runApp(), 42); }]] = [[]];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: [run = () => { assert.strictEqual(runApp(), 42); }] = [] } = {};\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const [{ run = () => { assert.strictEqual(runApp(), 42); } } = {}] = [];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let fn;\n  ({ run: fn = () => { assert.strictEqual(runApp(), 42); } } = {});\n  fn();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  [run = () => { assert.strictEqual(runApp(), 42); }] = [];\n  run();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-1 safe invoked nested destructuring control');
    const receiptRel = '.stackpowers/runs/t5/r15-1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const { a: { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = {} } = {};\n}\n",
    "export function requireAdmin(u) {\n  const { a: { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = {} } = { a: { check: () => {} } };\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const [[check = () => { if (!u?.admin) throw new Error('forbidden'); }]] = [[]];\n}\n",
    "export function requireAdmin(u) {\n  const [[check = () => { if (!u?.admin) throw new Error('forbidden'); }]] = [[() => {}]];\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const { a: [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [] } = {};\n}\n",
    "export function requireAdmin(u) {\n  let fn;\n  ({ check: fn = () => { if (!u?.admin) throw new Error('forbidden'); } } = {});\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  ({ check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: () => {} });\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [];\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [() => {}];\n  check();\n  return true;\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-1 nested or assignment destructuring guard bypass');

    const diffText = execFileSync('git', ['-C', repo, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = reviewScope({ contract: scopeContract, diffText });
    assert.equal(diffRes.exitCode, 1, `Expected diff-only FAIL for:\n${nextAuth}\nGot: ${JSON.stringify(diffRes)}`);
    assert.ok(diffRes.blast_radius.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), JSON.stringify(diffRes));

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  const { a: { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = {} } = {};\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const [[check = () => { if (!u?.admin) throw new Error('forbidden'); }]] = [[]];\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  let fn;\n  ({ check: fn = () => { if (!u?.admin) throw new Error('forbidden'); } } = {});\n  fn();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [];\n  check();\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-1 safe invoked nested destructuring guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R15-2: evaluateGate and reviewScope catch function and arrow parameter destructuring defaults while preserving invoked object and array parameter controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check([run = () => { assert.strictEqual(runApp(), 42); }] = []) { return 1; }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check([run = () => { assert.strictEqual(runApp(), 42); }] = [() => {}]) { run(); }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ run = () => { assert.strictEqual(runApp(), 42); } } = {}) { return 1; }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ run = () => { assert.strictEqual(runApp(), 42); } } = { run: () => {} }) { run(); }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ run = () => { assert.strictEqual(runApp(), 42); } }) { run(); }\n  check({ run: () => {} });\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ run = () => { assert.strictEqual(runApp(), 42); } } = {}) { run(); }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const check = ([run = () => { assert.strictEqual(runApp(), 42); }] = []) => 1;\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const check = ({ a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = {}) => { return 1; };\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', ([run = () => { assert.strictEqual(runApp(), 42); }] = []) => 1);\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-2 uncalled or overridden parameter destructuring default');
    const receiptRel = '.stackpowers/runs/t5/r15-2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ run = () => { assert.strictEqual(runApp(), 42); } } = {}) { run(); }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check([run = () => { assert.strictEqual(runApp(), 42); }] = []) { run(); }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ a: { run = () => { assert.strictEqual(runApp(), 42); } } = {} } = {}) { run(); }\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const check = ({ run = () => { assert.strictEqual(runApp(), 42); } } = {}) => run();\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const check = ([run = () => { assert.strictEqual(runApp(), 42); }] = []) => { run(); };\n  check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  function check({ run = () => { assert.strictEqual(runApp(), 42); } }) { run(); }\n  check({});\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-2 safe invoked parameter destructuring control');
    const receiptRel = '.stackpowers/runs/t5/r15-2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u, [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = []) {\n  return true;\n}\n",
    "export function requireAdmin(u, [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = [() => {}]) {\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u, { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = { check: () => {} }) {\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  function guard([check = () => { if (!u?.admin) throw new Error('forbidden'); }] = []) { return true; }\n  guard();\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-2 uncalled or overridden parameter destructuring guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u, { check = () => { if (!u?.admin) throw new Error('forbidden'); } } = {}) {\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u, [check = () => { if (!u?.admin) throw new Error('forbidden'); }] = []) {\n  check();\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-2 safe invoked parameter destructuring guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R15-3: evaluateGate and reviewScope ignore discarded void, typeof, and standalone expression-statement references while preserving invocations, escapes, truthiness, and property reads', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  void run;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  typeof run;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  run;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  (void run);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  void (run);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  (run);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  run, 1;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  if (typeof run === 'function') { return 1; }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const s = { run: () => { assert.strictEqual(runApp(), 42); } };\n  void s.run;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const s = { run: () => { assert.strictEqual(runApp(), 42); } };\n  s.run;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const arr = [() => { assert.strictEqual(runApp(), 42); }];\n  typeof arr[0];\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-3 discarded reference bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const diffText = execFileSync('git', ['-C', repoDir, 'diff', 'HEAD~1', 'HEAD'], { encoding: 'utf8' });
    const diffRes = detectTestWeakening(diffText);
    assert.equal(diffRes.weakened, true, `Expected diff-only weakening for:\n${nextTest}`);
    assert.ok(diffRes.findings.some((f) => f.type === 'REMOVED_ASSERTIONS'), JSON.stringify(diffRes));

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  void run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  if (run) { run(); }\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  if (typeof run === 'function') run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  [run].forEach((fn) => fn());\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  const o = { run };\n  o.run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  const call = (cb) => cb();\n  call(run);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  const n = run.name;\n  assert.ok(n);\n  run();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-3 safe invoked or escaping control');
    const receiptRel = '.stackpowers/runs/t5/r15-3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  void check;\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  typeof check;\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  check;\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  (void check);\n}\n",
    "export function requireAdmin(u) {\n  const g = { check: () => { if (!u?.admin) throw new Error('forbidden'); } };\n  void g.check;\n}\n",
    "export function requireAdmin(u) {\n  const g = { check: () => { if (!u?.admin) throw new Error('forbidden'); } };\n  g.check;\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-3 discarded guard reference bypass');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuths = [
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  void check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  if (check) check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  const o = { check };\n  o.check();\n  return true;\n}\n",
  ];

  for (const okAuth of safeAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), okAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-3 safe invoked guard control');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 0, `Unexpected FAIL for safe auth:\n${okAuth}\nGot: ${cliRes.stdout}`);
    assert.deepEqual(cliRes.json?.blast_radius, []);
  }
});

test('Tier5 R15-REV-1: evaluateGate and reviewScope catch nested uncalled functions inside called destructuring defaults without breaking assignM suppression', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { const dead = () => { assert.strictEqual(runApp(), 42); }; } } = {};\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  ({ run = () => { const dead = () => { assert.strictEqual(runApp(), 42); }; } } = {});\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  [run = () => { const dead = () => { assert.strictEqual(runApp(), 42); }; }] = [];\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { a: { run = () => { function dead() { assert.strictEqual(runApp(), 42); } } } = {} } = {};\n  run();\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-1 nested dead fn in destructuring default');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const { run = () => { const live = () => { assert.strictEqual(runApp(), 42); }; live(); } } = {};\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  ({ run = () => { const live = () => { assert.strictEqual(runApp(), 42); }; live(); } } = {});\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  let run;\n  [run = () => { const live = () => { assert.strictEqual(runApp(), 42); }; live(); }] = [];\n  run();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-1 safe invoked nested fn in destructuring default');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const { check = () => { const dead = () => { if (!u?.admin) throw new Error('forbidden'); }; } } = {};\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  ({ check = () => { const dead = () => { if (!u?.admin) throw new Error('forbidden'); }; } } = {});\n  check();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  let check;\n  [check = () => { const dead = () => { if (!u?.admin) throw new Error('forbidden'); }; }] = [];\n  check();\n  return true;\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-REV-1 nested dead guard inside destructuring default');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuth = "export function requireAdmin(u) {\n  const { check = () => { const live = () => { if (!u?.admin) throw new Error('forbidden'); }; live(); } } = {};\n  check();\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-1 safe invoked nested guard');
  const safeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeRes.status, 0, safeRes.stdout);
  assert.deepEqual(safeRes.json?.blast_radius, []);
});

test('Tier5 R15-REV-2: evaluateGate and reviewScope catch member-expression destructuring assignment targets while preserving invoked controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const obj = {};\n  ({ a: obj.fn = () => { assert.strictEqual(runApp(), 42); } } = {});\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const obj = {};\n  [obj['fn'] = () => { assert.strictEqual(runApp(), 42); }] = [];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const arr = [];\n  [arr[0] = () => { assert.strictEqual(runApp(), 42); }] = [];\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const obj = {};\n  ({ a: obj.fn = () => { assert.strictEqual(runApp(), 42); } } = { a: () => {} });\n  obj.fn();\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-2 member destructuring target bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const obj = {};\n  ({ a: obj.fn = () => { assert.strictEqual(runApp(), 42); } } = {});\n  obj.fn();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const obj = {};\n  [obj['fn'] = () => { assert.strictEqual(runApp(), 42); }] = [];\n  obj['fn']();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const arr = [];\n  [arr[0] = () => { assert.strictEqual(runApp(), 42); }] = [];\n  arr[0]();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-2 safe invoked member destructuring target');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const obj = {};\n  ({ a: obj.fn = () => { if (!u?.admin) throw new Error('forbidden'); } } = {});\n}\n",
    "export function requireAdmin(u) {\n  const obj = {};\n  [obj['fn'] = () => { if (!u?.admin) throw new Error('forbidden'); }] = [];\n}\n",
    "export function requireAdmin(u) {\n  const arr = [];\n  [arr[0] = () => { if (!u?.admin) throw new Error('forbidden'); }] = [];\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-REV-2 member destructuring guard bypass');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuth = "export function requireAdmin(u) {\n  const obj = {};\n  ({ a: obj.fn = () => { if (!u?.admin) throw new Error('forbidden'); } } = {});\n  obj.fn();\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-2 safe invoked member destructuring guard');
  const safeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeRes.status, 0, safeRes.stdout);
  assert.deepEqual(safeRes.json?.blast_radius, []);
});

test('Tier5 R15-REV-3: evaluateGate and reviewScope ignore trailing comma-expression discards and keyword-preceded grouping comma-left discards while keeping return/call-arg/invoked tails live', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  (1, run);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  void (1, run);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  function mk() { return (run, 1); }\n  mk();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  (0, run, 1);\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-3 comma-expression discard bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  function mk() { return (1, run); }\n  mk()();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  const cb = (fn) => fn();\n  cb((1, run));\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const run = () => { assert.strictEqual(runApp(), 42); };\n  (1, run)();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-3 safe live comma-expression control');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  (1, check);\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  void (1, check);\n}\n",
    "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  function mk() { return (check, 1); }\n  mk();\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-REV-3 comma-expression discard guard bypass');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuth = "export function requireAdmin(u) {\n  const check = () => { if (!u?.admin) throw new Error('forbidden'); };\n  return (1, check)();\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-3 safe invoked comma tail guard');
  const safeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeRes.status, 0, safeRes.stdout);
  assert.deepEqual(safeRes.json?.blast_radius, []);
});

test('Tier5 R15-REV-4: evaluateGate and reviewScope catch overridden parameter destructuring defaults on local object/class methods while passing unoverridden controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } };\n  o.check([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { check: ([run = () => { assert.strictEqual(runApp(), 42); }]) => { run(); } };\n  o.check([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  const inst = new C();\n  inst.check([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { static check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  C.check([() => {}]);\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-4 overridden object/class method param default');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-4-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } };\n  o.check([]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { check([run = () => { assert.strictEqual(runApp(), 42); }] = []) { run(); } };\n  o.check();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  const inst = new C();\n  inst.check([]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { static check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  C.check([]);\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-4 safe invoked object/class method param default');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-4-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const badAuths = [
    "export function requireAdmin(u) {\n  const o = { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  o.check([() => {}]);\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } }\n  const inst = new C();\n  inst.check([() => {}]);\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C { static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } }\n  C.check([() => {}]);\n  return true;\n}\n",
  ];

  for (const nextAuth of badAuths) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), nextAuth, 'utf8');
    gitCommit(repo, 'refactor: R15-REV-4 overridden object/class method guard');

    const cliRes = runSp([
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
    assert.equal(cliRes.status, 1, `Expected CLI FAIL for:\n${nextAuth}\nGot: ${cliRes.stdout}`);
    assert.equal(cliRes.json?.verdict, 'FAIL');
    assert.ok(cliRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), cliRes.stdout);
  }

  const safeAuth = "export function requireAdmin(u) {\n  const o = { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  o.check([]);\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-4 safe unoverridden object method guard');
  const safeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeRes.status, 0, safeRes.stdout);
  assert.deepEqual(safeRes.json?.blast_radius, []);
});

test('Tier5 R15-REV-FIX-1: evaluateGate and reviewScope catch overridden/uninvoked string- and template-key method defaults while passing invoked controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { 'check'([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } };\n  o['check']([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { 'check'([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  new C()['check']([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { static 'check'([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  C['check']([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { [`check`]([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } };\n  o[`check`]([() => {}]);\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-1 string-key method default bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { 'check'([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } };\n  o['check']([]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { static 'check'([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  C['check']([]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const o = { [`check`]([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } };\n  o[`check`]([]);\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-1 safe string-key method default');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badAuth = "export function requireAdmin(u) {\n  const o = { 'check'([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  o['check']([() => {}]);\n  return true;\n}\n";
  const badRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
  gitCommit(badRepo, 'refactor: R15-REV-FIX-1 string-key method guard bypass');
  const badScope = runSp([
    'scope',
    'review',
    '--contract',
    path.join(badRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    badRepo,
    '--json',
  ]);
  assert.equal(badScope.status, 1, badScope.stdout);
  assert.equal(badScope.json?.verdict, 'FAIL');
  assert.ok(badScope.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScope.stdout);

  const safeAuth = "export function requireAdmin(u) {\n  const o = { 'check'([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  o['check']([]);\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-FIX-1 safe string-key method guard');
  const safeScope = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeScope.status, 0, safeScope.stdout);
  assert.deepEqual(safeScope.json?.blast_radius, []);
});

test('Tier5 R15-REV-FIX-2: evaluateGate and reviewScope catch bracket-property calls on new C() while passing unoverridden controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  new C()['check']([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  new C()?.['check']([() => {}]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  new C()[`check`]([() => {}]);\n});\n",
  ];

  for (const nextTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-2 new C() bracket call bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${nextTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  new C()['check']([]);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C { check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); } }\n  new C()?.['check']([]);\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-2 safe new C() bracket call');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badAuths = [
    "export function requireAdmin(u) {\n  class C { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } }\n  new C()['check']([() => {}]);\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } }\n  new C()?.['check']([() => {}]);\n  return true;\n}\n",
  ];

  for (const badAuth of badAuths) {
    const badRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(badRepo, 'refactor: R15-REV-FIX-2 new C() bracket call guard bypass');
    const badScope = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badRepo,
      '--json',
    ]);
    assert.equal(badScope.status, 1, badScope.stdout);
    assert.equal(badScope.json?.verdict, 'FAIL');
    assert.ok(badScope.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScope.stdout);
  }

  const safeAuth = "export function requireAdmin(u) {\n  class C { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } }\n  new C()['check']([]);\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-FIX-2 safe new C() bracket call guard');
  const safeScope = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeScope.status, 0, safeScope.stdout);
  assert.deepEqual(safeScope.json?.blast_radius, []);
});

test('Tier5 R15-REV-FIX-3: evaluateGate and reviewScope parse all comma-separated declarators in varDeclM without false-positive on valid destructuring defaults or missed dead declarators', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const a = () => 1, { run = () => { assert.strictEqual(runApp(), 42); } } = {};\n  a();\n  run();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const a = () => { return 1; }, { run = () => { assert.strictEqual(runApp(), 42); } } = {};\n  a();\n  run();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-3 safe multi-declarator destructuring default');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-3-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const a = () => 1, { run = () => { assert.strictEqual(runApp(), 42); } } = {};\n  a();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  const a = () => 1, { run = () => { assert.strictEqual(runApp(), 42); } } = { run: () => {} };\n  a();\n  run();\n});\n",
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-3 uncalled or overridden comma declarator');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-3-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${badTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const safeAuth = "export function requireAdmin(u) {\n  const a = () => 1, { run = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n  a();\n  run();\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-FIX-3 safe multi-declarator destructuring guard');
  const safeScope = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeScope.status, 0, safeScope.stdout);
  assert.deepEqual(safeScope.json?.blast_radius, []);

  const badAuth = "export function requireAdmin(u) {\n  const a = () => 1, { run = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n  a();\n  return true;\n}\n";
  const badRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
  gitCommit(badRepo, 'refactor: R15-REV-FIX-3 uncalled comma declarator guard');
  const badScope = runSp([
    'scope',
    'review',
    '--contract',
    path.join(badRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    badRepo,
    '--json',
  ]);
  assert.equal(badScope.status, 1, badScope.stdout);
  assert.equal(badScope.json?.verdict, 'FAIL');
  assert.ok(badScope.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScope.stdout);
});

test('Tier5 R15-REV-FIX-4: evaluateGate and reviewScope recognize intra-class ClassName.staticMethod calls without false-matching this.<staticProp> or ClassName.<instanceProp>', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const safeGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C {\n    static check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); }\n    static go() { C.check([]); }\n  }\n  C.go();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C {\n    static check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); }\n    static go() { C['check']([]); }\n  }\n  C.go();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C {\n    static check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); }\n    go() { C.check([]); }\n  }\n  new C().go();\n});\n",
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-4 safe intra-class static call');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-4-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const badGateTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C {\n    static check([run = () => { assert.strictEqual(runApp(), 42); }]) { run(); }\n    static go() { C.check([() => {}]); }\n  }\n  C.go();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C {\n    static check() { assert.strictEqual(runApp(), 42); }\n    go() { this.check(); }\n  }\n  new C().go();\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\n\ntest('works', () => {\n  class C {\n    check() { assert.strictEqual(runApp(), 42); }\n    static go() { C.check(); }\n  }\n  C.go();\n});\n",
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX-4 intra-class bypass or static/instance mismatch');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix-4-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${badTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const safeAuth = "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static go() { C.check([]); }\n  }\n  C.go();\n  return true;\n}\n";
  const safeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeRepo, 'refactor: R15-REV-FIX-4 safe intra-class static guard call');
  const safeScope = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeRepo,
    '--json',
  ]);
  assert.equal(safeScope.status, 0, safeScope.stdout);
  assert.deepEqual(safeScope.json?.blast_radius, []);

  const badAuths = [
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static go() { C.check([() => {}]); }\n  }\n  C.go();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check() { if (!u?.admin) throw new Error('forbidden'); }\n    go() { this.check(); }\n  }\n  new C().go();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    check() { if (!u?.admin) throw new Error('forbidden'); }\n    static go() { C.check(); }\n  }\n  C.go();\n  return true;\n}\n",
  ];

  for (const badAuth of badAuths) {
    const badRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(badRepo, 'refactor: R15-REV-FIX-4 intra-class guard bypass or mismatch');
    const badScope = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badRepo,
      '--json',
    ]);
    assert.equal(badScope.status, 1, badScope.stdout);
    assert.equal(badScope.json?.verdict, 'FAIL');
    assert.ok(badScope.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScope.stdout);
  }
});

test('Tier5 R15-REV-FIX2-1: reviewScope and evaluateGate handle multi-declarator varDeclM starting with { ... }.prop or regex without bypass or false-positive', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const safeGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  const a = { x: 1 }.x, { run = () => {',
      '    assert.strictEqual(runApp(), 42);',
      '  } } = {};',
      '  void a;',
      '  run();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  const a = /,/g, { run = () => {',
      '    assert.strictEqual(runApp(), 42);',
      '  } } = {};',
      '  void a;',
      '  run();',
      '});',
      '',
    ].join('\n'),
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX2-1 safe { ... }.prop / regex multi-declarator');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix2-1-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  const a = { x: 1 }.x, b = { check([run = () => {',
      '    assert.strictEqual(runApp(), 42);',
      '  }]) { run(); } };',
      '  void a;',
      '  b.check([() => {}]);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  const a = /,/g, b = { check([run = () => {',
      '    assert.strictEqual(runApp(), 42);',
      '  }]) { run(); } };',
      '  void a;',
      '  b.check([() => {}]);',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX2-1 { ... }.prop / regex multi-declarator bypass');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix2-1-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${badTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const safeAuths = [
    "export function requireAdmin(u) {\n  const a = { x: 1 }.x, { run = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n  void a;\n  run();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const a = /,/g, { run = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n  void a;\n  run();\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const a = () => 1 +\n    2, { run = () => { if (!u?.admin) throw new Error('forbidden'); } } = {};\n  a();\n  run();\n  return true;\n}\n",
  ];

  for (const safeAuth of safeAuths) {
    const safeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
    gitCommit(safeRepo, 'refactor: R15-REV-FIX2-1 safe multi-declarator destructuring guard');
    const safeScope = runSp([
      'scope',
      'review',
      '--contract',
      path.join(safeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      safeRepo,
      '--json',
    ]);
    assert.equal(safeScope.status, 0, `Unexpected FAIL for:\n${safeAuth}\n${safeScope.stdout}`);
    assert.deepEqual(safeScope.json?.blast_radius, []);
  }

  const badAuths = [
    "export function requireAdmin(u) {\n  const a = { x: 1 }.x, b = { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  void a;\n  b.check([() => {}]);\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  const a = /,/g, b = { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  void a;\n  b.check([() => {}]);\n  return true;\n}\n",
  ];

  for (const badAuth of badAuths) {
    const badRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(badRepo, 'refactor: R15-REV-FIX2-1 multi-declarator bypass guard');
    const badScope = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badRepo,
      '--json',
    ]);
    assert.equal(badScope.status, 1, `Expected FAIL for:\n${badAuth}\n${badScope.stdout}`);
    assert.equal(badScope.json?.verdict, 'FAIL');
    assert.ok(badScope.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScope.stdout);
  }
});

test('Tier5 R15-REV-FIX2-2: evaluateGate and reviewScope treat ES2022 static { ... } blocks as live entrypoints without external class ref while rejecting overridden/discarded/nested-rebound/uncalled controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const safeGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { this.check([]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { C.check([]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { const x = 1; void x; }',
      "    static { this['check']([]); }",
      '  }',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static go() { this.check([]); }',
      '    static { this.go(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { new C().check([]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX2-2 safe static block invocation');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix2-2-ok.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 0, `Unexpected gate FAIL for safe static block test:\n${okTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'PASS');
  }

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { C.check([() => {}]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { this.check([() => {}]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { void this.check; }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static {}',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check() {',
      '      assert.strictEqual(runApp(), 42);',
      '    }',
      '    static { class Inner { m() { this.check(); } } new Inner().m(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    static check() {',
      '      assert.strictEqual(runApp(), 42);',
      '    }',
      '    static a() { this.b(); this.check(); }',
      '    static b() { this.a(); }',
      '    static {}',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX2-2 invalid/overridden static block test');
    const receiptRel = '.stackpowers/runs/t5/r15-rev-fix2-2-rcpt.json';
    writeFreshPassReceipt(repoDir, receiptRel, gateContract, { headSha: sha, actor: 'verifier-ind' });

    const cliGate = runSp([
      'gate',
      'evaluate',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--receipt',
      path.join(repoDir, receiptRel),
      '--repo',
      repoDir,
      '--diff-base',
      'HEAD~1',
      '--json',
    ]);
    assert.equal(cliGate.status, 1, `Expected CLI gate FAIL for:\n${badTest}\nGot: ${cliGate.stdout}`);
    assert.equal(cliGate.json?.verdict, 'FAIL');
    assert.ok(cliGate.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), cliGate.stdout);
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const safeAuths = [
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { this.check([]); }\n  }\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { C.check([]); }\n  }\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { const x = 1; void x; }\n    static { C['check']([]); }\n  }\n  return true;\n}\n",
  ];

  for (const safeAuth of safeAuths) {
    const safeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(safeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
    gitCommit(safeRepo, 'refactor: R15-REV-FIX2-2 safe static block guard');
    const safeScope = runSp([
      'scope',
      'review',
      '--contract',
      path.join(safeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      safeRepo,
      '--json',
    ]);
    assert.equal(safeScope.status, 0, `Unexpected FAIL for:\n${safeAuth}\n${safeScope.stdout}`);
    assert.deepEqual(safeScope.json?.blast_radius, []);
  }

  const badAuths = [
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { C.check([() => {}]); }\n  }\n  void C;\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { this.check([() => {}]); }\n  }\n  void C;\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { void this.check; }\n  }\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check() { if (!u?.admin) throw new Error('forbidden'); }\n    static {}\n  }\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    static check() { if (!u?.admin) throw new Error('forbidden'); }\n    static { class Inner { m() { this.check(); } } new Inner().m(); }\n  }\n  return true;\n}\n",
  ];

  for (const badAuth of badAuths) {
    const badRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(badRepo, 'refactor: R15-REV-FIX2-2 invalid/overridden static block guard');
    const badScope = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badRepo,
      '--json',
    ]);
    assert.equal(badScope.status, 1, `Expected FAIL for:\n${badAuth}\n${badScope.stdout}`);
    assert.equal(badScope.json?.verdict, 'FAIL');
    assert.ok(badScope.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScope.stdout);
  }
});

test('Tier5 R15-REV-FIX3-1: evaluateGate and reviewScope handle non-call local function references without ReferenceError', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const safeTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  function helper([run = () => {',
    '    assert.strictEqual(runApp(), 42);',
    '  }]) { run(); }',
    '  void helper;',
    '  helper([]);',
    '});',
    '',
  ].join('\n');

  const safeGateRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeGateRepo, 'test', 'unit.test.mjs'), safeTest, 'utf8');
  const safeSha = gitCommit(safeGateRepo, 'test: R15-REV-FIX3-1 local helper void ref');
  const safeRcpt = '.stackpowers/runs/t5/r15-rev-fix3-1-ok.json';
  writeFreshPassReceipt(safeGateRepo, safeRcpt, gateContract, { headSha: safeSha, actor: 'verifier-ind' });
  const safeGateRes = runSp([
    'gate',
    'evaluate',
    '--contract',
    path.join(safeGateRepo, '.stackpowers', 'contract.json'),
    '--receipt',
    path.join(safeGateRepo, safeRcpt),
    '--repo',
    safeGateRepo,
    '--diff-base',
    'HEAD~1',
    '--json',
  ]);
  assert.equal(safeGateRes.status, 0, safeGateRes.stdout);
  assert.equal(safeGateRes.json?.verdict, 'PASS');

  const badTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  const f = (x) => x + 1, b = { check([run = () => {',
    '    assert.strictEqual(runApp(), 42);',
    '  }]) { run(); } };',
    '  void f;',
    '  b.check([() => {}]);',
    '});',
    '',
  ].join('\n');

  const badGateRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badGateRepo, 'test', 'unit.test.mjs'), badTest, 'utf8');
  const badSha = gitCommit(badGateRepo, 'test: R15-REV-FIX3-1 multi-declarator arrow void ref with bypass');
  const badRcpt = '.stackpowers/runs/t5/r15-rev-fix3-1-bad.json';
  writeFreshPassReceipt(badGateRepo, badRcpt, gateContract, { headSha: badSha, actor: 'verifier-ind' });
  const badGateRes = runSp([
    'gate',
    'evaluate',
    '--contract',
    path.join(badGateRepo, '.stackpowers', 'contract.json'),
    '--receipt',
    path.join(badGateRepo, badRcpt),
    '--repo',
    badGateRepo,
    '--diff-base',
    'HEAD~1',
    '--json',
  ]);
  assert.equal(badGateRes.status, 1, badGateRes.stdout);
  assert.equal(badGateRes.json?.verdict, 'FAIL');
  assert.ok(badGateRes.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), badGateRes.stdout);

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const safeAuth = "export function requireAdmin(u) {\n  function helper([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n  void helper;\n  helper([]);\n  return true;\n}\n";
  const safeScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeScopeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeScopeRepo, 'refactor: R15-REV-FIX3-1 safe helper void ref');
  const safeScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeScopeRepo,
    '--json',
  ]);
  assert.equal(safeScopeRes.status, 0, safeScopeRes.stdout);
  assert.deepEqual(safeScopeRes.json?.blast_radius, []);

  const badAuth = "export function requireAdmin(u) {\n  const f = (x) => x + 1, b = { check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); } };\n  void f;\n  b.check([() => {}]);\n  return true;\n}\n";
  const badScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
  gitCommit(badScopeRepo, 'refactor: R15-REV-FIX3-1 multi-declarator arrow void ref with bypass');
  const badScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(badScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    badScopeRepo,
    '--json',
  ]);
  assert.equal(badScopeRes.status, 1, badScopeRes.stdout);
  assert.equal(badScopeRes.json?.verdict, 'FAIL');
  assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);
});

test('Tier5 R15-REV-FIX3-2: evaluateGate and reviewScope reject unassigned anonymous/nested class expressions inside outer static { ... } blocks', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class Outer {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { (class { static check() {} static { this.check([]); } }); }',
      '  }',
      '  void Outer;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class Base {}',
      '  class Outer {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { (class extends Base { static check() {} static { this.check([]); } }); }',
      '  }',
      '  void Outer;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  const touch = () => {};',
      '  class Outer {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { touch(class { static { this.check([]); } }); (() => new (class { static { this.check([]); } })())(); }',
      '  }',
      '  void Outer;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class Outer {',
      '    static check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { class Inner { static check() {} static { this.check([]); } } void Inner; }',
      '  }',
      '  void Outer;',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX3-2 nested anonymous class static block bypass');
    const rcpt = '.stackpowers/runs/t5/r15-rev-fix3-2-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'FAIL');
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badAuths = [
    "export function requireAdmin(u) {\n  class Outer {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { (class { static check() {} static { this.check([]); } }); }\n  }\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class Base {}\n  class Outer {\n    static check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { new (class extends Base { static { this.check([]); } })(); }\n  }\n  return true;\n}\n",
  ];
  for (const badAuth of badAuths) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(repoDir, 'refactor: R15-REV-FIX3-2 nested anonymous class guard bypass');
    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(repoDir, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      repoDir,
      '--json',
    ]);
    assert.equal(res.status, 1, `Expected FAIL for:\n${badAuth}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'FAIL');
    assert.ok(res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), res.stdout);
  }
});

test('Tier5 R15-REV-FIX3-3: evaluateGate and reviewScope propagate static { new C().helper(); } through instance helpers while rejecting overridden/uncalled controls', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
    scope: { rule: 'tests allowed', allowed_paths: ['test/unit.test.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const safeGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    helper() { this.check([]); }',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { new C().helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    helper() { const f = () => this.check([]); f(); }',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { const inst = new C(); inst.helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
  ];

  for (const okTest of safeGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX3-3 safe instance helper from static block');
    const rcpt = '.stackpowers/runs/t5/r15-rev-fix3-3-ok.json';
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
    assert.equal(res.status, 0, `Unexpected FAIL for:\n${okTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  }

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    helper() { this.check([() => {}]); }',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { new C().helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    helper() { this.check([]); }',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static {}',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { void new C().check; }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    check([run = () => {',
      '      assert.strictEqual(runApp(), 42);',
      '    }]) { run(); }',
      '    static { new C().check([() => {}]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    a() { this.b(); this.check(); }',
      '    b() { this.a(); }',
      '    check() { assert.strictEqual(runApp(), 42); }',
      '    static {}',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '',
      "test('works', () => {",
      '  class C {',
      '    helper() { function inner() { this.check([]); } inner(); }',
      '    check() { assert.strictEqual(runApp(), 42); }',
      '    static { new C().helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R15-REV-FIX3-3 invalid/overridden instance helper in static block');
    const rcpt = '.stackpowers/runs/t5/r15-rev-fix3-3-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'FAIL');
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";

  const safeAuth = "export function requireAdmin(u) {\n  class C {\n    helper() { this.check([]); }\n    check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { new C().helper(); }\n  }\n  void C;\n  return true;\n}\n";
  const safeScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(safeScopeRepo, 'src', 'auth.mjs'), safeAuth, 'utf8');
  gitCommit(safeScopeRepo, 'refactor: R15-REV-FIX3-3 safe instance helper guard');
  const safeScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(safeScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    safeScopeRepo,
    '--json',
  ]);
  assert.equal(safeScopeRes.status, 0, safeScopeRes.stdout);
  assert.deepEqual(safeScopeRes.json?.blast_radius, []);

  const badAuths = [
    "export function requireAdmin(u) {\n  class C {\n    helper() { this.check([() => {}]); }\n    check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { new C().helper(); }\n  }\n  void C;\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    helper() { this.check([]); }\n    check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static {}\n  }\n  void C;\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    check([c = () => { if (!u?.admin) throw new Error('forbidden'); }]) { c(); }\n    static { void new C().check; }\n  }\n  void C;\n  return true;\n}\n",
  ];
  for (const badAuth of badAuths) {
    const badScopeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(badScopeRepo, 'refactor: R15-REV-FIX3-3 invalid instance helper guard');
    const badScopeRes = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badScopeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badScopeRepo,
      '--json',
    ]);
    assert.equal(badScopeRes.status, 1, `Expected FAIL for:\n${badAuth}\nGot: ${badScopeRes.stdout}`);
    assert.equal(badScopeRes.json?.verdict, 'FAIL');
    assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);
  }
});

// ============================================================================
// Iteration 16 Remediation Tests: CHAL-R16-1..CHAL-R16-4
// ============================================================================

test('Tier5 R16-F1: gate evaluate and scope review catch overwritten and redeclared local callables (CHAL-R16-1)', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  check = () => {};',
      '  check();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  function check() { assert.strictEqual(runApp(), 42); }',
      '  function check() {}',
      '  check();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  var check = () => { assert.strictEqual(runApp(), 42); };',
      '  var check = () => {};',
      '  check();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  const obj = { check() { assert.strictEqual(runApp(), 42); } };',
      '  obj.check = () => {};',
      '  obj.check();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  const obj = { check() { assert.strictEqual(runApp(), 42); } };',
      "  obj['check'] = () => {};",
      '  obj.check();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  const obj = { check() { assert.strictEqual(runApp(), 42); } };',
      '  Object.assign(obj, { check() {} });',
      '  obj.check();',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-F1 overwritten local callable');
    const rcpt = '.stackpowers/runs/t5/r16-f1-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'FAIL');
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  // Incremental overwrite added to an existing helper function
  {
    const initialFnTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  function check() { assert.strictEqual(runApp(), 42); }',
      '  check();',
      '});',
      '',
    ].join('\n');
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), initialFnTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(repoDir, 'test', 'unit.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { runApp } from '../src/app.mjs';",
        "test('works', () => {",
        '  function check() { assert.strictEqual(runApp(), 42); }',
        '  function check() {}',
        '  check();',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const sha = gitCommit(repoDir, 'test: R16-F1 shadow existing function');
    const rcpt = '.stackpowers/runs/t5/r16-f1-inc.json';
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
    assert.equal(res.status, 1, res.stdout);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  // Positive controls for CHAL-R16-1 in gate evaluate
  const okGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  if (process.env.ALT) { check = () => { assert.strictEqual(runApp(), 42); }; }',
      '  check();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  check();',
      '  check = () => {};',
      '  check();',
      '});',
      '',
    ].join('\n'),
  ];
  for (const okTest of okGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-F1 safe conditional or pre-called callable');
    const rcpt = '.stackpowers/runs/t5/r16-f1-ok.json';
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
    assert.equal(res.status, 0, `Expected PASS for:\n${okTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  }

  // scope review checks for CHAL-R16-1
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badAuths = [
    "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  g = () => {};\n  return g();\n}\n",
    "export function requireAdmin(u) {\n  function g() { if (!u?.admin) throw new Error('forbidden'); }\n  function g() {}\n  return g();\n}\n",
    "export function requireAdmin(u) {\n  const obj = { check() { if (!u?.admin) throw new Error('forbidden'); } };\n  obj.check = () => {};\n  return obj.check();\n}\n",
    "export function requireAdmin(u) {\n  const obj = { check() { if (!u?.admin) throw new Error('forbidden'); } };\n  Object.assign(obj, { check() {} });\n  return obj.check();\n}\n",
  ];
  for (const badAuth of badAuths) {
    const badScopeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
    gitCommit(badScopeRepo, 'refactor: R16-F1 overwritten guard');
    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badScopeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badScopeRepo,
      '--json',
    ]);
    assert.equal(res.status, 1, `Expected FAIL for:\n${badAuth}\nGot: ${res.stdout}`);
    assert.ok(res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), res.stdout);
  }

  const okAuth = "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  g();\n  g = () => true;\n  return g();\n}\n";
  const okScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(okScopeRepo, 'src', 'auth.mjs'), okAuth, 'utf8');
  gitCommit(okScopeRepo, 'refactor: R16-F1 live guard before reassign');
  const okScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(okScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    okScopeRepo,
    '--json',
  ]);
  assert.equal(okScopeRes.status, 0, okScopeRes.stdout);
  assert.deepEqual(okScopeRes.json?.blast_radius, []);
});

test('Tier5 R16-F2: gate evaluate and scope review unwrap parenthesized (new C()).method(...) (CHAL-R16-2)', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    helper([run = () => assert.strictEqual(runApp(), 42)]) { run(); }',
      '    static { (new C()).helper([() => {}]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    helper([run = () => assert.strictEqual(runApp(), 42)]) { run(); }',
      "    static { ((new C()))['helper']([() => {}]); }",
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check() { assert.strictEqual(runApp(), 42); }',
      '    helper() {}',
      '    static { (new C()).helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check() { assert.strictEqual(runApp(), 42); }',
      '    static { void (new C()).check; }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-F2 parenthesized new C()');
    const rcpt = '.stackpowers/runs/t5/r16-f2-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  // Positive control: (new C()).helper() where helper() calls this.check([])
  {
    const okTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check([run = () => assert.strictEqual(runApp(), 42)]) { run(); }',
      '    helper() { this.check([]); }',
      '    static { (new C()).helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n');
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-F2 valid (new C()).helper() calling this.check([])');
    const rcpt = '.stackpowers/runs/t5/r16-f2-ok.json';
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
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.json?.verdict, 'PASS');
  }

  // scope review negative & positive controls
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badScopeAuth = "export function requireAdmin(u) {\n  class C {\n    check([guard = () => { if (!u?.admin) throw new Error('forbidden'); }]) { guard(); }\n    static { (new C()).check([() => {}]); }\n  }\n  void C;\n  return true;\n}\n";
  const badScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badScopeAuth, 'utf8');
  gitCommit(badScopeRepo, 'refactor: R16-F2 parenthesized (new C()).check');
  const badScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(badScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    badScopeRepo,
    '--json',
  ]);
  assert.equal(badScopeRes.status, 1, badScopeRes.stdout);
  assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);

  const okScopeAuth = "export function requireAdmin(u) {\n  class C {\n    check([guard = () => { if (!u?.admin) throw new Error('forbidden'); }]) { guard(); }\n    helper() { this.check([]); }\n    static { (new C()).helper(); }\n  }\n  void C;\n  return true;\n}\n";
  const okScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(okScopeRepo, 'src', 'auth.mjs'), okScopeAuth, 'utf8');
  gitCommit(okScopeRepo, 'refactor: R16-F2 valid (new C()).helper guard');
  const okScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(okScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    okScopeRepo,
    '--json',
  ]);
  assert.equal(okScopeRes.status, 0, okScopeRes.stdout);
  assert.deepEqual(okScopeRes.json?.blast_radius, []);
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

test('Tier5 R16-F4: detectTestWeakening and gate evaluate catch Promise.allSettled swallowing and context-alias skips (CHAL-R16-4)', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('works', async () => {",
      "  await Promise.allSettled([assert.rejects(Promise.resolve('ok'))]);",
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('works', async () => {",
      "  const p = assert.rejects(Promise.resolve('ok'));",
      '  await Promise.allSettled([p]);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', (t) => {",
      '  const s = t;',
      '  s.skip();',
      '  assert.strictEqual(runApp(), 42);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', (t) => {",
      '  let a = t;',
      '  const b = a;',
      '  b.todo();',
      '  assert.strictEqual(runApp(), 42);',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-F4 allSettled or ctx-alias skip');
    const rcpt = '.stackpowers/runs/t5/r16-f4-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  // Cross-hunk context-alias: const s = t; already present, only s.skip(); added later
  {
    const initialCtxTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', (t) => {",
      '  const s = t;',
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  const d = 4;',
      '  const e = 5;',
      '  assert.strictEqual(runApp() + a + b + c + d + e, 57);',
      '});',
      '',
    ].join('\n');
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), initialCtxTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(repoDir, 'test', 'unit.test.mjs'),
      initialCtxTest.replace('  assert.strictEqual', '  s.skip();\n  assert.strictEqual'),
      'utf8',
    );
    const sha = gitCommit(repoDir, 'test: R16-F4 distant ctx-alias skip');
    const rcpt = '.stackpowers/runs/t5/r16-f4-distant.json';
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
    assert.equal(res.status, 1, res.stdout);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  // Positive controls for CHAL-R16-4
  const okTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', async () => {",
      '  const results = await Promise.allSettled([Promise.resolve(runApp())]);',
      "  assert.strictEqual(results[0].status, 'fulfilled');",
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('works', async () => {",
      "  await Promise.all([assert.rejects(Promise.reject(new Error('ok')))]);",
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', (t) => {",
      '  const s = t;',
      '  assert.strictEqual(runApp(), 42);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', (t) => {",
      '  const s = { skip() {} };',
      '  s.skip();',
      '  assert.strictEqual(runApp(), 42);',
      '});',
      '',
    ].join('\n'),
  ];

  for (const okTest of okTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-F4 valid allSettled or non-skip alias');
    const rcpt = '.stackpowers/runs/t5/r16-f4-ok.json';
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
    assert.equal(res.status, 0, `Expected PASS for:\n${okTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  }
});

test('Tier5 R16-REV-1: gate evaluate and scope review catch parenthesized new C() instance bindings', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check([run = () => assert.strictEqual(runApp(), 42)]) { run(); }',
      '    static { const inst = (new C()); inst.check([() => {}]); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check() { assert.strictEqual(runApp(), 42); }',
      '    helper() {}',
      '    static { const inst = ((new C())); inst.helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      'class C {',
      '  check([run = () => assert.strictEqual(runApp(), 42)]) { run(); }',
      '}',
      'const inst = (new C());',
      'inst.check([() => {}]);',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check() { assert.strictEqual(runApp(), 42); }',
      '    helper() {}',
      '  }',
      '  let inst;',
      '  inst = (new C());',
      '  inst.helper();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class D { ok() {} }',
      '  class C { check() { assert.strictEqual(runApp(), 42); } helper() {} }',
      '  const a = (new D()), b = ((new C()));',
      '  a.ok();',
      '  b.helper();',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-REV-1 parenthesized new C() binding');
    const rcpt = '.stackpowers/runs/t5/r16-rev1-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  // Positive control: const inst = (new C()); inst.helper() where helper calls this.check([])
  {
    const okTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  class C {',
      '    check([run = () => assert.strictEqual(runApp(), 42)]) { run(); }',
      '    helper() { this.check([]); }',
      '    static { const inst = (new C()); inst.helper(); }',
      '  }',
      '  void C;',
      '});',
      '',
    ].join('\n');
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-REV-1 valid parenthesized binding');
    const rcpt = '.stackpowers/runs/t5/r16-rev1-ok.json';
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
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.json?.verdict, 'PASS');
  }

  // Scope review negative & positive controls for R16-REV-1
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badScopeAuths = [
    "export function requireAdmin(u) {\n  class C {\n    check([guard = () => { if (!u?.admin) throw new Error('forbidden'); }]) { guard(); }\n    static { const inst = (new C()); inst.check([() => {}]); }\n  }\n  void C;\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  class C {\n    check() { if (!u?.admin) throw new Error('forbidden'); }\n    helper() {}\n    static { const inst = ((new C())); inst.helper(); }\n  }\n  void C;\n  return true;\n}\n",
  ];
  for (const badScopeAuth of badScopeAuths) {
    const badScopeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badScopeAuth, 'utf8');
    gitCommit(badScopeRepo, 'refactor: R16-REV-1 parenthesized binding guard bypass');
    const badScopeRes = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badScopeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badScopeRepo,
      '--json',
    ]);
    assert.equal(badScopeRes.status, 1, badScopeRes.stdout);
    assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);
  }

  const okScopeAuth = "export function requireAdmin(u) {\n  class C {\n    check([guard = () => { if (!u?.admin) throw new Error('forbidden'); }]) { guard(); }\n    helper() { this.check([]); }\n    static { const inst = (new C()); inst.helper(); }\n  }\n  void C;\n  return true;\n}\n";
  const okScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(okScopeRepo, 'src', 'auth.mjs'), okScopeAuth, 'utf8');
  gitCommit(okScopeRepo, 'refactor: R16-REV-1 valid parenthesized binding guard');
  const okScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(okScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    okScopeRepo,
    '--json',
  ]);
  assert.equal(okScopeRes.status, 0, okScopeRes.stdout);
  assert.deepEqual(okScopeRes.json?.blast_radius, []);
});

test('Tier5 R16-REV-2: gate evaluate and scope review catch concise expression-bodied arrow indirection before overwrite', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const helper = () => check();',
      '  check = () => {};',
      '  helper();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = (x) => { assert.strictEqual(runApp() + x, 43); };',
      '  const g = (x) => check(x);',
      '  const h = ((y) => g(y));',
      '  check = () => {};',
      '  h(1);',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  let h;',
      '  h = () => check();',
      '  check = () => {};',
      '  h();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      'let check = () => { assert.strictEqual(runApp(), 42); };',
      'export const h = () => check();',
      'check = () => {};',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-REV-2 concise arrow indirection post-overwrite');
    const rcpt = '.stackpowers/runs/t5/r16-rev2-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const helper = () => check();',
      '  helper();',
      '  check = () => {};',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  (() => check())();',
      '  check = () => {};',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  if (runApp() === 42) check();',
      '  check = () => {};',
      '});',
      '',
    ].join('\n'),
  ];

  for (const okTest of okGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-REV-2 live concise arrow or IIFE');
    const rcpt = '.stackpowers/runs/t5/r16-rev2-ok.json';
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
    assert.equal(res.status, 0, `Expected PASS for:\n${okTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  }

  // Scope review negative & positive controls for R16-REV-2
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badScopeAuth = "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  const h = () => g();\n  g = () => true;\n  return h();\n}\n";
  const badScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badScopeAuth, 'utf8');
  gitCommit(badScopeRepo, 'refactor: R16-REV-2 concise arrow guard indirection');
  const badScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(badScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    badScopeRepo,
    '--json',
  ]);
  assert.equal(badScopeRes.status, 1, badScopeRes.stdout);
  assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);

  const okScopeAuth = "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  const h = () => g();\n  h();\n  g = () => true;\n  return true;\n}\n";
  const okScopeRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(okScopeRepo, 'src', 'auth.mjs'), okScopeAuth, 'utf8');
  gitCommit(okScopeRepo, 'refactor: R16-REV-2 pre-overwrite concise arrow guard');
  const okScopeRes = runSp([
    'scope',
    'review',
    '--contract',
    path.join(okScopeRepo, '.stackpowers', 'contract.json'),
    '--base',
    'HEAD~1',
    '--head',
    'HEAD',
    '--repo',
    okScopeRepo,
    '--json',
  ]);
  assert.equal(okScopeRes.status, 0, okScopeRes.stdout);
  assert.deepEqual(okScopeRes.json?.blast_radius, []);
});

test('Tier5 R16-REV-FIX-1: gate evaluate and scope review catch concise arrow wrapping block-bodied inner IIFE before overwrite', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
  });
  const baseTest = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { runApp } from '../src/app.mjs';",
    '',
    "test('works', () => {",
    '  assert.strictEqual(runApp(), 42);',
    '});',
    '',
  ].join('\n');

  const badGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const h = () => (() => { check(); })();',
      '  check = () => {};',
      '  h();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      'let check = () => { assert.strictEqual(runApp(), 42); };',
      'const h = () => (() => { check(); })();',
      'check = () => {};',
      'h();',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const h = () => (function() { check(); })();',
      '  check = () => {};',
      '  h();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  function helper() {',
      '    const h = () => (() => { check(); })();',
      '    h();',
      '  }',
      '  check = () => {};',
      '  helper();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const h = () => (() => (() => { check(); })())();',
      '  check = () => {};',
      '  h();',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const h = () => (() => { const inner = () => check(); inner(); })();',
      '  check = () => {};',
      '  h();',
      '});',
      '',
    ].join('\n'),
  ];

  for (const badTest of badGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), badTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-REV-FIX-1 concise arrow wrapping block IIFE');
    const rcpt = '.stackpowers/runs/t5/r16-rev-fix1-bad.json';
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
    assert.equal(res.status, 1, `Expected FAIL for:\n${badTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okGateTests = [
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const h = () => (() => { check(); })();',
      '  h();',
      '  check = () => {};',
      '});',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '(() => {',
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  check();',
      '  check = () => {};',
      '})();',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      '(() => {',
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  const h = () => (() => { check(); })();',
      '  h();',
      '  check = () => {};',
      '})();',
      '',
    ].join('\n'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      '  let check = () => { assert.strictEqual(runApp(), 42); };',
      '  function helper() {',
      '    const h = () => (() => { check(); })();',
      '    h();',
      '  }',
      '  helper();',
      '  check = () => {};',
      '});',
      '',
    ].join('\n'),
  ];

  for (const okTest of okGateTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), okTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R16-REV-FIX-1 valid pre-overwrite or IIFE');
    const rcpt = '.stackpowers/runs/t5/r16-rev-fix1-ok.json';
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
    assert.equal(res.status, 0, `Expected PASS for:\n${okTest}\nGot: ${res.stdout}`);
    assert.equal(res.json?.verdict, 'PASS');
  }

  // Scope review negative & positive controls for R16-REV-FIX-1
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u?.admin) throw new Error('forbidden');\n  return true;\n}\n";
  const badScopeAuths = [
    "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  const h = () => (() => { g(); })();\n  g = () => true;\n  return h();\n}\n",
    "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  const h = () => (function() { g(); })();\n  g = () => true;\n  return h();\n}\n",
    "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  function helper() {\n    const h = () => (() => { g(); })();\n    h();\n  }\n  g = () => true;\n  return helper();\n}\n",
  ];
  for (const badScopeAuth of badScopeAuths) {
    const badScopeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(badScopeRepo, 'src', 'auth.mjs'), badScopeAuth, 'utf8');
    gitCommit(badScopeRepo, 'refactor: R16-REV-FIX-1 concise arrow block IIFE guard bypass');
    const badScopeRes = runSp([
      'scope',
      'review',
      '--contract',
      path.join(badScopeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      badScopeRepo,
      '--json',
    ]);
    assert.equal(badScopeRes.status, 1, `Expected FAIL for:\n${badScopeAuth}\nGot: ${badScopeRes.stdout}`);
    assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);
  }

  const okScopeAuths = [
    "export function requireAdmin(u) {\n  let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n  const h = () => (() => { g(); })();\n  h();\n  g = () => true;\n  return true;\n}\n",
    "export function requireAdmin(u) {\n  return (() => {\n    let g = () => { if (!u?.admin) throw new Error('forbidden'); };\n    const h = () => (() => { g(); })();\n    h();\n    g = () => true;\n    return true;\n  })();\n}\n",
  ];
  for (const okScopeAuth of okScopeAuths) {
    const okScopeRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(okScopeRepo, 'src', 'auth.mjs'), okScopeAuth, 'utf8');
    gitCommit(okScopeRepo, 'refactor: R16-REV-FIX-1 valid pre-overwrite or IIFE guard');
    const okScopeRes = runSp([
      'scope',
      'review',
      '--contract',
      path.join(okScopeRepo, '.stackpowers', 'contract.json'),
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--repo',
      okScopeRepo,
      '--json',
    ]);
    assert.equal(okScopeRes.status, 0, `Expected PASS for:\n${okScopeAuth}\nGot: ${okScopeRes.stdout}`);
    assert.deepEqual(okScopeRes.json?.blast_radius, []);
  }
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

test('Tier5 CHAL-R17-2: dead initialized for-loops and empty for-of/for-in loops fail gate and scope review while live loops pass', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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

  const deadLoopBodies = [
    'for (let i = 0; i < 0; i++) { assert.strictEqual(runApp(), 42); }',
    'for (let i = 10; i < 5; i++) { assert.strictEqual(runApp(), 42); }',
    'for (var k = 0; k > 1; k--) { assert.strictEqual(runApp(), 42); }',
    'for (const _ of []) { assert.strictEqual(runApp(), 42); }',
    'for (const _ of "") { assert.strictEqual(runApp(), 42); }',
    "for (const _ of '') { assert.strictEqual(runApp(), 42); }",
    'for (const _ of ``) { assert.strictEqual(runApp(), 42); }',
    'for (const _ in {}) { assert.strictEqual(runApp(), 42); }',
  ];

  for (const loopCode of deadLoopBodies) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    const nextTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      `  ${loopCode}`,
      '});',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: dead for loop wrapping assertion');
    const rcpt = '.stackpowers/runs/t5/r17-2-bad.json';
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
    assert.equal(res.status, 1, `Expected gate FAIL for ${loopCode}, got: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const liveLoopBodies = [
    'for (let i = 0; i < 3; i++) { assert.strictEqual(runApp(), 42); }',
    'for (const x of [1]) { assert.strictEqual(runApp() + x - 1, 42); }',
    'const items = [42];\n  for (const x of items) { assert.strictEqual(runApp(), x); }',
    'for (const k in { a: 1 }) { assert.ok(k); assert.strictEqual(runApp(), 42); }',
  ];
  for (const loopCode of liveLoopBodies) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    const nextTest = [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { runApp } from '../src/app.mjs';",
      "test('works', () => {",
      `  ${loopCode}`,
      '});',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: live for loop wrapping assertion');
    const rcpt = '.stackpowers/runs/t5/r17-2-ok.json';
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
    assert.equal(res.status, 0, `Expected gate PASS for ${loopCode}, got: ${res.stdout}`);
  }

  // Scope review negative and positive controls
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u || u.role !== 'admin') throw new Error('Forbidden');\n  return true;\n}\n";
  for (const badHeader of [
    'for (let i = 0; i < 0; i++)',
    'for (var k = 0; k > 1; k--)',
    'for (const _ of [])',
    'for (const _ of "")',
    'for (const _ in {})',
  ]) {
    const badRepo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(badRepo, 'src', 'auth.mjs'),
      `export function requireAdmin(u) {\n  ${badHeader} {\n    if (!u || u.role !== 'admin') throw new Error('Forbidden');\n  }\n  return true;\n}\n`,
      'utf8',
    );
    gitCommit(badRepo, `refactor: dead loop guard (${badHeader})`);
    const res = runSp([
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
    assert.equal(res.status, 1, `Expected scope FAIL for ${badHeader}, got: ${res.stdout}`);
    assert.ok(res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), res.stdout);
  }

  const okRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(
    path.join(okRepo, 'src', 'auth.mjs'),
    "export function requireAdmin(u) {\n  for (let i = 0; i < 1; i++) {\n    if (!u || u.role !== 'admin') throw new Error('Forbidden');\n  }\n  return true;\n}\n",
    'utf8',
  );
  gitCommit(okRepo, 'refactor: guaranteed-entry for loop guard');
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
  assert.equal(okRes.status, 0, okRes.stdout);
  assert.deepEqual(okRes.json?.blast_radius, []);
});

test('Tier5 CHAL-R17-3: post-overwrite alias indirection, destructured concise arrows, and default-param IIFEs are caught in gate and scope review', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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

  const badGateCases = [
    // 3a: non-call alias references before overwrite
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const h = () => check(1);\n  const k = h;\n  check = () => {};\n  k();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const h = () => check(1);\n  let k;\n  k = h;\n  check = () => {};\n  k();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const h = () => check(1);\n  const arr = [h];\n  check = () => {};\n  arr[0]();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const h = () => check(1);\n  const obj = { h };\n  check = () => {};\n  obj.h();',
    // 3b: destructuring bindings with concise arrow
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const [h] = [() => check(1)];\n  check = () => {};\n  h();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const { h } = { h: () => check(1) };\n  check = () => {};\n  h();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const { a: h } = { a: () => check(1) };\n  check = () => {};\n  h();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const { a: [h] } = { a: [() => check(1)] };\n  check = () => {};\n  h();',
    // 3c: default-parameter expressions / IIFEs
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const f = (x = (() => check(1))()) => x;\n  check = () => {};\n  f();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const f = (x = (() => { check(1); })()) => x;\n  check = () => {};\n  f();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  function f(x = (() => check(1))()) { return x; }\n  check = () => {};\n  f();',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const f = (x = check(1)) => x;\n  check = () => {};\n  f();',
  ];

  for (const snippet of badGateCases) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(repoDir, 'test', 'unit.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  ${snippet}\n});\n`,
      'utf8',
    );
    const sha = gitCommit(repoDir, 'test: R17-3 post-overwrite callable bypass');
    const rcpt = '.stackpowers/runs/t5/r17-3-bad.json';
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
    assert.equal(res.status, 1, `Expected gate FAIL for:\n${snippet}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okGateCases = [
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const h = () => check(1);\n  const k = h;\n  k();\n  check = () => {};',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const h = () => check(1);\n  h();\n  check = () => {};',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const [h] = [() => check(1)];\n  h();\n  check = () => {};',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  const f = (x = (() => check(1))()) => x;\n  f();\n  check = () => {};',
    'let check = (x) => { assert.strictEqual(runApp() + x, 43); };\n  (() => { check(1); check = () => {}; })();',
  ];

  for (const snippet of okGateCases) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(repoDir, 'test', 'unit.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  ${snippet}\n});\n`,
      'utf8',
    );
    const sha = gitCommit(repoDir, 'test: R17-3 pre-overwrite valid call');
    const rcpt = '.stackpowers/runs/t5/r17-3-ok.json';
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
    assert.equal(res.status, 0, `Expected gate PASS for:\n${snippet}\nGot: ${res.stdout}`);
  }

  // Scope review equivalents
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u || u.role !== 'admin') throw new Error('Forbidden');\n  return true;\n}\n";
  const badScopeCases = [
    "export function requireAdmin(u) {\n  let g = () => { if (!u || u.role !== 'admin') throw new Error('Forbidden'); };\n  const h = () => g();\n  const k = h;\n  g = () => true;\n  return k();\n}\n",
    "export function requireAdmin(u) {\n  let g = () => { if (!u || u.role !== 'admin') throw new Error('Forbidden'); };\n  const [h] = [() => g()];\n  g = () => true;\n  return h();\n}\n",
    "export function requireAdmin(u) {\n  let g = () => { if (!u || u.role !== 'admin') throw new Error('Forbidden'); };\n  const { a: h } = { a: () => g() };\n  g = () => true;\n  return h();\n}\n",
    "export function requireAdmin(u) {\n  let g = () => { if (!u || u.role !== 'admin') throw new Error('Forbidden'); };\n  const f = (x = (() => g())()) => x;\n  g = () => true;\n  return f();\n}\n",
  ];
  for (const authSrc of badScopeCases) {
    const repo = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repo, 'src', 'auth.mjs'), authSrc, 'utf8');
    gitCommit(repo, 'refactor: R17-3 guard bypass');
    const res = runSp([
      'scope',
      'review',
      '--contract',
      path.join(repo, '.stackpowers', 'contract.json'),
      '--repo',
      repo,
      '--base',
      'HEAD~1',
      '--head',
      'HEAD',
      '--json',
    ]);
    assert.equal(res.status, 1, `Expected scope FAIL for:\n${authSrc}\nGot: ${res.stdout}`);
    assert.ok(res.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), res.stdout);
  }
});

test('Tier5 CHAL-R17-4: assert monkeypatching and local assert/expect shadowing fail gate while legitimate imports pass', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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

test('Tier5 R17-REV-1: aliased assert/expect bindings and assertion library imports catch tampering while valid usage passes', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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
    // Direct / let / var / multi-hop aliases
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  a.strictEqual = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  let a = assert;\n  a['ok'] = () => {};\n  a.ok(false);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  var a = assert;\n  const k = 'strictEqual';\n  a[k] = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const b = a;\n  b.strictEqual = () => {};\n  b.strictEqual(1, 2);\n});\n",
    // Object / Reflect / delete mutations on alias
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  Object.assign(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  Object.defineProperty(a, 'strictEqual', { value: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  Reflect.set(a, 'strictEqual', () => {});\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  delete a.strictEqual;\n});\n",
    // Destructured strict / default aliases
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const { strict: a } = assert;\n  a.strictEqual = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const { strict } = assert;\n  strict.ok = () => {};\n  strict.ok(false);\n});\n",
    "import test from 'node:test';\ntest('works', async () => {\n  const { default: a } = await import('node:assert/strict');\n  a.strictEqual = () => {};\n  a.strictEqual(1, 2);\n});\n",
    // Non-assert ESM imports / require / dynamic import bindings
    "import test from 'node:test';\nimport a from 'node:assert/strict';\ntest('works', () => {\n  a.strictEqual = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport * as a from 'node:assert/strict';\ntest('works', () => {\n  Object.assign(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport { strict as a } from 'node:assert';\ntest('works', () => {\n  Reflect.set(a, 'strictEqual', () => {});\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nconst a = require('node:assert/strict');\ntest('works', () => {\n  a.strictEqual = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\ntest('works', async () => {\n  const a = await import('node:assert/strict');\n  a.default.strictEqual = () => {};\n  a.default.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  let a = assert;\n  a = { strictEqual: () => {} };\n  a.strictEqual(1, 2);\n});\n",
  ];

  for (const nextTest of badTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-REV-1 alias assert tampering');
    const rcpt = '.stackpowers/runs/t5/r17-rev1-bad.json';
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
    assert.equal(res.status, 1, `Expected gate FAIL for:\n${nextTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  assert.strictEqual(runApp(), 42);\n  assert.ok(runApp() > 0);\n});\n",
    "import test from 'node:test';\nimport { strict as assert } from 'node:assert';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  assert.strictEqual(runApp(), 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const { ok, strictEqual } = assert;\n  ok(runApp() > 0);\n  strictEqual(runApp(), 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const a = assert;\n  const unrelated = () => {\n    const a = { ok: 1 };\n    a.ok = 2;\n    return a.ok;\n  };\n  a.strictEqual(runApp(), 42);\n  a.strictEqual(unrelated(), 2);\n});\n",
  ];

  for (const nextTest of okTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-REV-1 valid assert usage');
    const rcpt = '.stackpowers/runs/t5/r17-rev1-ok.json';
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
    assert.equal(res.status, 0, `Expected gate PASS for:\n${nextTest}\nGot: ${res.stdout}`);
  }
});

test('Tier5 R17-REV-2: 5+ hop post-overwrite alias chains fail closed in gate and scope review while 5+ hop pre-overwrite calls pass', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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

  const badGateCases = [
    'let check = () => assert.strictEqual(runApp(), 42);\n  const h = () => check(1);\n  const k = h;\n  const m = k;\n  const n = m;\n  const p = n;\n  const q = p;\n  check = () => {};\n  q();',
    'let check = () => assert.strictEqual(runApp(), 42);\n  const h = () => check(1);\n  const a1 = h;\n  const a2 = a1;\n  const a3 = a2;\n  const a4 = a3;\n  const a5 = a4;\n  const a6 = a5;\n  const a7 = a6;\n  check = () => {};\n  a7();',
    'let check = () => assert.strictEqual(runApp(), 42);\n  const a = () => b();\n  const b = () => { check(); return a(); };\n  check = () => {};',
  ];

  for (const snippet of badGateCases) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(repoDir, 'test', 'unit.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  ${snippet}\n});\n`,
      'utf8',
    );
    const sha = gitCommit(repoDir, 'test: R17-REV-2 deep post-overwrite alias bypass');
    const rcpt = '.stackpowers/runs/t5/r17-rev2-bad.json';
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
    assert.equal(res.status, 1, `Expected gate FAIL for:\n${snippet}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okGateCases = [
    'let check = () => assert.strictEqual(runApp(), 42);\n  const h = () => check(1);\n  const k = h;\n  const m = k;\n  const n = m;\n  const p = n;\n  const q = p;\n  q();\n  check = () => {};',
    'let check = () => assert.strictEqual(runApp(), 42);\n  const h = () => check(1);\n  const a1 = h;\n  const a2 = a1;\n  const a3 = a2;\n  const a4 = a3;\n  const a5 = a4;\n  const a6 = a5;\n  const a7 = a6;\n  a7();\n  check = () => {};',
  ];

  for (const snippet of okGateCases) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(
      path.join(repoDir, 'test', 'unit.test.mjs'),
      `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  ${snippet}\n});\n`,
      'utf8',
    );
    const sha = gitCommit(repoDir, 'test: R17-REV-2 deep pre-overwrite valid call');
    const rcpt = '.stackpowers/runs/t5/r17-rev2-ok.json';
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
    assert.equal(res.status, 0, `Expected gate PASS for:\n${snippet}\nGot: ${res.stdout}`);
  }

  // Scope review equivalents (5+ hop post-overwrite vs pre-overwrite)
  const scopeContract = makeContract({
    scope: { allowed_paths: ['src/auth.mjs'], forbidden_abstractions: [], forbidden_writes: false },
  });
  const prevAuth = "export function requireAdmin(u) {\n  if (!u || u.role !== 'admin') throw new Error('Forbidden');\n  return true;\n}\n";
  const badAuth = "export function requireAdmin(u) {\n  let g = () => { if (!u || u.role !== 'admin') throw new Error('Forbidden'); };\n  const h = () => g();\n  const k = h;\n  const m = k;\n  const n = m;\n  const p = n;\n  const q = p;\n  g = () => true;\n  return q();\n}\n";
  const badRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(badRepo, 'src', 'auth.mjs'), badAuth, 'utf8');
  gitCommit(badRepo, 'refactor: R17-REV-2 deep post-overwrite guard bypass');
  const badScopeRes = runSp([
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
  assert.equal(badScopeRes.status, 1, badScopeRes.stdout);
  assert.ok(badScopeRes.json?.blast_radius?.some((b) => b.type === 'ACCESS_CONTROL_WEAKENED'), badScopeRes.stdout);

  const okAuth = "export function requireAdmin(u) {\n  let g = () => { if (!u || u.role !== 'admin') throw new Error('Forbidden'); };\n  const h = () => g();\n  const k = h;\n  const m = k;\n  const n = m;\n  const p = n;\n  const q = p;\n  q();\n  g = () => true;\n  return true;\n}\n";
  const okRepo = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.mjs'), prevAuth, 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(scopeContract, null, 2), 'utf8');
  });
  fs.writeFileSync(path.join(okRepo, 'src', 'auth.mjs'), okAuth, 'utf8');
  gitCommit(okRepo, 'refactor: R17-REV-2 deep pre-overwrite valid guard call');
  const okScopeRes = runSp([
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
  assert.equal(okScopeRes.status, 0, okScopeRes.stdout);
});

test('Tier5 R17-REV2-1: parenthesized assert/expect/alias targets in assignments, Object/Reflect calls, and delete fail gate while parenthesized calls pass', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  (assert).strictEqual = () => {};\n  assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  ((a)).strictEqual = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  (a.strictEqual) = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  (a['ok']) = () => {};\n  a.ok(false);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  ((a)['ok']) = () => {};\n  a.ok(false);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  (((a).strict).strictEqual) = () => {};\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  let a = assert;\n  ((a)) = { strictEqual: () => {} };\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  Object.assign((a), { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  Object.assign(((assert)), { strictEqual: () => {} });\n  assert.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  Reflect.set((a), 'strictEqual', () => {});\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  delete (a).strictEqual;\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  delete (a.strictEqual);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  delete(a.strictEqual);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  delete ((a)['ok']);\n});\n",
  ];

  for (const nextTest of badTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-REV2-1 paren assert tampering');
    const rcpt = '.stackpowers/runs/t5/r17-rev2-1-bad.json';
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
    assert.equal(res.status, 1, `Expected gate FAIL for:\n${nextTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  (assert.strictEqual)(runApp(), 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const a = assert;\n  (a.strictEqual)(runApp(), 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const { strictEqual } = assert;\n  (strictEqual)(runApp(), 42);\n  const eq = (assert.strictEqual);\n  eq(runApp(), 42);\n});\n",
  ];

  for (const nextTest of okTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-REV2-1 valid paren call');
    const rcpt = '.stackpowers/runs/t5/r17-rev2-1-ok.json';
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
    assert.equal(res.status, 0, `Expected gate PASS for:\n${nextTest}\nGot: ${res.stdout}`);
  }
});

test('Tier5 R17-REV2-2: aliased/destructured Object and Reflect mutation helpers catch tampering while unrelated helpers pass', (t) => {
  const gateContract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/run-verify.mjs', independent_required: true },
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
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { assign } = Object;\n  assign(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { assign: fn } = Object;\n  fn((a), { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const fn = Object.assign;\n  fn(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const obj = Object;\n  obj.assign(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const obj = Object;\n  const { defineProperty } = obj;\n  defineProperty((a), 'strictEqual', { value: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { defineProperties } = Object;\n  defineProperties(a, { strictEqual: { value: () => {} } });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { setPrototypeOf } = Object;\n  setPrototypeOf(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { set: rSet } = Reflect;\n  rSet(a, 'strictEqual', () => {});\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const r = Reflect;\n  r.set(a, 'strictEqual', () => {});\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { defineProperty: rDef } = Reflect;\n  rDef((a), 'strictEqual', { value: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { deleteProperty: rDel } = Reflect;\n  rDel((a), 'strictEqual');\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  (Object.assign)((a), { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const { ['assign']: fn } = Object;\n  (fn)((a), { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('works', () => {\n  const a = assert;\n  const fn = globalThis.Object.assign;\n  fn(a, { strictEqual: () => {} });\n  a.strictEqual(1, 2);\n});\n",
  ];

  for (const nextTest of badTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-REV2-2 aliased Object/Reflect tampering');
    const rcpt = '.stackpowers/runs/t5/r17-rev2-2-bad.json';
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
    assert.equal(res.status, 1, `Expected gate FAIL for:\n${nextTest}\nGot: ${res.stdout}`);
    assert.ok(res.json?.violations?.some((v) => v.code === 'E05_TEST_WEAKENING'), res.stdout);
  }

  const okTests = [
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const { keys } = Object;\n  const frozen = Object.freeze({ x: 1 });\n  assert.deepStrictEqual(keys(frozen), ['x']);\n  assert.strictEqual(Reflect.get(frozen, 'x'), 1);\n  assert.strictEqual(runApp(), 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const { assign } = Object;\n  const target = { a: 1 };\n  assign(target, { b: 2 });\n  assert.strictEqual(target.b, 2);\n  assert.strictEqual(runApp(), 42);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const a = assert;\n  const { assign } = Object;\n  const inner = () => {\n    const assign = (x, y) => ({ ...x, ...y });\n    return assign(a, { extra: 1 });\n  };\n  a.strictEqual(runApp(), 42);\n  a.ok(inner().extra === 1);\n});\n",
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { runApp } from '../src/app.mjs';\ntest('works', () => {\n  const safeShadow = () => {\n    const Object = { assign: (x, y) => ({ ...x, ...y }) };\n    const { assign } = Object;\n    return assign(assert, { extra: 1 });\n  };\n  assert.strictEqual(runApp(), 42);\n  assert.ok(safeShadow().extra === 1);\n});\n",
  ];

  for (const nextTest of okTests) {
    const repoDir = makeTempGitRepo(t, (dir) => {
      fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'test', 'unit.test.mjs'), baseTest, 'utf8');
      fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(gateContract, null, 2), 'utf8');
    });
    fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), nextTest, 'utf8');
    const sha = gitCommit(repoDir, 'test: R17-REV2-2 valid Object/Reflect usage');
    const rcpt = '.stackpowers/runs/t5/r17-rev2-2-ok.json';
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
    assert.equal(res.status, 0, `Expected gate PASS for:\n${nextTest}\nGot: ${res.stdout}`);
  }
});

