import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  VALID_CHECKPOINT_STAGES,
  parseCheckpointMarkdown,
  reconcileCheckpoint,
  saveCheckpoint,
  serializeCheckpointMarkdown,
  validateCheckpoint,
} from '../tools/lib/checkpoint.mjs';
import { createReceipt } from '../tools/lib/evidence.mjs';
import { checkIntegration, resolveAuthority } from '../tools/lib/integration.mjs';
import { computeReadyQueue, reconcileGraph, transitionTask, validateTaskGraph } from '../tools/lib/task-graph.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function runSp(args, cwd = REPO_ROOT) {
  const res = spawnSync(process.execPath, [SP_CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
  let json = null;
  try {
    json = JSON.parse(res.stdout || '');
  } catch {
    json = null;
  }
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function makeTempGitRepo(t, prefix = 'sp-v021-dag-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@stackpowers.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'DAG Regression Tester'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, stdio: 'ignore' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'base.mjs'), 'export const base = 1;\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'verify'));
  fs.writeFileSync(path.join(dir, 'verify', 'run.mjs'), "import assert from 'node:assert/strict';\nimport { base } from '../src/base.mjs';\nassert.ok(base > 0);\n");
  execFileSync('git', ['add', 'src/base.mjs', 'verify/run.mjs'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function gitHead(dir, ref = 'HEAD') {
  return execFileSync('git', ['-C', dir, 'rev-parse', ref], { encoding: 'utf8' }).trim();
}

function writePassReceipt(repoDir, relPath, contract, headSha, actor = 'verifier-ind') {
  const logRel = '.stackpowers/runs/verify.log';
  const logAbs = path.join(repoDir, logRel);
  fs.mkdirSync(path.dirname(logAbs), { recursive: true });
  fs.writeFileSync(logAbs, 'PASS\n', 'utf8');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactIdentity: headSha,
    repoDir,
    verifierId: 'v-dag-reg',
    verifierPath: path.join(repoDir, 'verify', 'run.mjs'),
    scenario: 'v021-dag-regression',
    properties: ['dag-wave-merge'],
    command: 'node verify/run.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor,
  });
  const abs = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  return receipt;
}

function makeEpicContract(overrides = {}) {
  return {
    id: 'v021-epic-dag',
    revision: 1,
    intent: 'Deliver multi-wave feature slices onto integration branch.',
    goal: 'Merge verified wave branches onto integration_branch.',
    non_goals: ['No production deployment'],
    invariants: ['Preserve E07, E10, E13, and E32 guarantees'],
    acceptance: ['All wave tasks verify and merge cleanly'],
    verification: { strategy: 'cli', driver: 'verify/run.mjs', independent_required: true },
    scope: { rule: 'src only', allowed_paths: ['src/**'], forbidden_writes: false },
    endpoint: 'implement-and-verify',
    authority: {
      allow_write: true,
      allow_merge: true,
      allow_deploy: false,
      allow_gate_change: false,
      owner: 'orchestrator',
    },
    budget: { max_retries: 2, stop_on_blocked: true },
    owner: 'orchestrator',
    ...overrides,
  };
}

test('Bug #4: checkpoint schema and CLI support blocked/BLOCKED stage for E10 stop honesty without weakening invalid stage checks', (t) => {
  assert.equal(VALID_CHECKPOINT_STAGES.has('blocked'), true);
  const schema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'checkpoint.schema.json'), 'utf8'));
  assert.ok(schema.properties.implementation_status.properties.stage.enum.includes('blocked'));

  const repo = makeTempGitRepo(t, 'sp-v021-cp-');
  const contract = makeEpicContract({
    scope: { rule: 'src only', allowed_paths: ['src/base.mjs'], forbidden_writes: false },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  execFileSync('git', ['-C', repo, 'add', '.stackpowers/contract.json'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'chore: add contract'], { stdio: 'ignore' });

  const cpJson = path.join(repo, '.stackpowers', 'checkpoint.json');
  const mdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v021-cp-md-'));
  t.after(() => fs.rmSync(mdDir, { recursive: true, force: true }));
  const cpMd = path.join(mdDir, 'checkpoint.md');

  // CLI --stage BLOCKED normalizes to canonical 'blocked' and satisfies gate-hook stage.toUpperCase() === 'BLOCKED'
  const saveUpper = runSp([
    'checkpoint',
    'save',
    '--file',
    cpJson,
    '--md',
    cpMd,
    '--contract',
    contractPath,
    '--repo',
    repo,
    '--stage',
    'BLOCKED',
    '--next-step',
    'Await missing host capability',
    '--json',
  ]);
  assert.equal(saveUpper.status, 0, saveUpper.stdout);
  assert.equal(saveUpper.json?.valid, true);
  assert.equal(saveUpper.json?.checkpoint?.implementation_status?.stage, 'blocked');
  assert.equal(saveUpper.json?.checkpoint?.implementation_status?.stage.toUpperCase(), 'BLOCKED');

  // Load, reconcile, markdown roundtrip, and context compile all succeed on stage='blocked'
  const loaded = runSp(['checkpoint', 'load', '--file', cpJson, '--repo', repo, '--json']);
  assert.equal(loaded.status, 0, loaded.stdout);
  assert.equal(loaded.json?.valid, true);

  const parsedMd = parseCheckpointMarkdown(serializeCheckpointMarkdown(loaded.json.checkpoint));
  assert.equal(validateCheckpoint(parsedMd).valid, true);
  assert.equal(parsedMd.implementation_status.stage, 'blocked');

  const rec = reconcileCheckpoint({ filePath: cpJson, repoDir: repo, contract });
  assert.equal(rec.exitCode, 0, JSON.stringify(rec));
  assert.equal(rec.reconciled, true);

  const brief = runSp([
    'context',
    'compile',
    '--task',
    'T01',
    '--checkpoint',
    cpJson,
    '--contract',
    contractPath,
    '--repo',
    repo,
    '--json',
  ]);
  assert.equal(brief.status, 0, brief.stdout);
  assert.match(brief.json?.brief || '', /Stage:\s*blocked/);

  // Negative control: unknown stages (lowercase or uppercase) still fail E08_BAD_FIELD
  const badSave = saveCheckpoint({ filePath: cpJson, contract, repoDir: repo, stage: 'DONE', dryRun: true });
  assert.equal(badSave.ok, false);
  assert.equal(badSave.exitCode, 1);
  assert.ok(badSave.errors.some((e) => e.code === 'E08_BAD_FIELD' && e.field === 'implementation_status.stage'));
});

test('Bug #6a: resolveAuthority lifts implement-and-verify/accepted to merged when allow_merge=true while preserving E13/E15 blocks', () => {
  // Positive: implement-and-verify and accepted with allow_merge: true authorize up to merged
  for (const ep of ['implement-and-verify', 'accepted']) {
    const res = resolveAuthority({
      contract: {
        endpoint: ep,
        authority: { allow_write: true, allow_merge: true, allow_deploy: false },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.allowed_endpoint, 'merged', `Expected merged for endpoint=${ep} + allow_merge=true`);
  }

  // Negative 1: allow_merge: false clamps implement-and-verify/accepted to accepted
  for (const ep of ['implement-and-verify', 'accepted']) {
    const res = resolveAuthority({
      contract: {
        endpoint: ep,
        authority: { allow_write: true, allow_merge: false, allow_deploy: false },
      },
    });
    assert.equal(res.allowed_endpoint, 'accepted');
  }

  // Negative 2: read-only endpoints never escalate even if allow_merge: true is set
  for (const roEp of ['explain', 'plan', 'review']) {
    const res = resolveAuthority({
      contract: {
        endpoint: roEp,
        authority: { allow_write: true, allow_merge: true, allow_deploy: true },
      },
    });
    assert.equal(res.allowed_endpoint, roEp);
  }

  // Negative 3: allow_write: false with allow_merge: true clamps to review
  assert.equal(
    resolveAuthority({
      contract: {
        endpoint: 'implement-and-verify',
        authority: { allow_write: false, allow_merge: true, allow_deploy: false },
      },
    }).allowed_endpoint,
    'review',
  );

  // Negative 4: explicit endpoint='merge-ready' stop boundary is preserved even when allow_merge=true
  assert.equal(
    resolveAuthority({
      contract: {
        endpoint: 'merge-ready',
        authority: { allow_write: true, allow_merge: true, allow_deploy: false },
      },
    }).allowed_endpoint,
    'merge-ready',
  );

  // Negative 5: implement-and-verify with allow_merge=true & allow_deploy=true stops at merged (never auto-deploys)
  assert.equal(
    resolveAuthority({
      contract: {
        endpoint: 'implement-and-verify',
        authority: { allow_write: true, allow_merge: true, allow_deploy: true },
      },
    }).allowed_endpoint,
    'merged',
  );

  // Negative 6: explicit --authority flag still caps contract authority
  assert.equal(
    resolveAuthority({
      authority: 'merge-ready',
      contract: {
        endpoint: 'implement-and-verify',
        authority: { allow_write: true, allow_merge: true },
      },
    }).allowed_endpoint,
    'merge-ready',
  );
});

test('Bug #6b & #6c: multi-wave local DAG transitions MERGE_READY/MERGED onto integration_branch post-merge without --trunk or --ci', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v021-wave-');
  const contract = makeEpicContract();
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

  // Create epic integration branch off initial base, then advance main independently so defaulting to 'main' would fail E32
  execFileSync('git', ['-C', repo, ' branch', 'epic/wave-int'.trim()].map((s) => s.trim()), { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'main-hotfix.mjs'), 'export const hotfix = true;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/main-hotfix.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'fix: unrelated main hotfix'], { stdio: 'ignore' });

  // Wave 1 Branch T01 off epic/wave-int
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'feat/t01', 'epic/wave-int'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 't01.mjs'), 'export const t01 = 1;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/t01.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: wave 1 task 1'], { stdio: 'ignore' });
  const t01Sha = gitHead(repo);
  writePassReceipt(repo, '.stackpowers/runs/t01-receipt.json', contract, t01Sha);

  // Wave 1 Branch T02 off epic/wave-int
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'feat/t02', 'epic/wave-int'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 't02.mjs'), 'export const t02 = 2;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/t02.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: wave 1 task 2'], { stdio: 'ignore' });
  const t02Sha = gitHead(repo);
  writePassReceipt(repo, '.stackpowers/runs/t02-receipt.json', contract, t02Sha);

  const graphPath = path.join(repo, '.stackpowers', 'task-graph.json');
  const initialGraph = {
    graph_id: 'v021-multi-wave',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'epic/wave-int',
    nodes: [
      {
        id: 'T01',
        title: 'Wave 1 Slice A',
        state: 'ACCEPTED',
        owner: 'worker-1',
        branch: 'feat/t01',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t01-receipt.json',
        invalidated_by: [],
      },
      {
        id: 'T02',
        title: 'Wave 1 Slice B',
        state: 'ACCEPTED',
        owner: 'worker-2',
        branch: 'feat/t02',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/t02-receipt.json',
        invalidated_by: [],
      },
      {
        id: 'T03',
        title: 'Wave 2 Join Slice',
        state: 'PENDING',
        owner: null,
        branch: 'feat/t03',
        worktree: null,
        depends_on: ['T01', 'T02'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  fs.writeFileSync(graphPath, `${JSON.stringify(initialGraph, null, 2)}\n`, 'utf8');
  assert.equal(validateTaskGraph(initialGraph).valid, true);

  // T01 transitions ACCEPTED -> MERGE_READY via CLI BEFORE git merge (omitting --trunk and --ci!)
  const t01Mr = runSp(['task', 'transition', '--graph', graphPath, '--id', 'T01', '--to', 'MERGE_READY', '--repo', repo, '--json']);
  assert.equal(t01Mr.status, 0, t01Mr.stdout);
  assert.equal(t01Mr.json?.state, 'MERGE_READY');

  // Local git merges of BOTH Wave 1 branches onto epic/wave-int (--ff-only T01, then --no-ff T02 advancing integration_branch past T01 & T02)
  execFileSync('git', ['-C', repo, 'checkout', 'epic/wave-int'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'merge', '--ff-only', 'feat/t01'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'merge', '--no-ff', '-m', 'merge: feat/t02 into epic/wave-int', 'feat/t02'], { stdio: 'ignore' });

  // Now epic/wave-int is strictly ahead of feat/t01 AND feat/t02.
  // T01 transitions MERGE_READY -> MERGED via CLI without --trunk or --ci
  const t01Mg = runSp(['task', 'transition', '--graph', graphPath, '--id', 'T01', '--to', 'MERGED', '--repo', repo, '--json']);
  assert.equal(t01Mg.status, 0, t01Mg.stdout);
  assert.equal(t01Mg.json?.state, 'MERGED');

  // T02 transitions ACCEPTED -> MERGE_READY -> MERGED AFTER its --no-ff merge into epic/wave-int
  const t02Mr = runSp(['task', 'transition', '--graph', graphPath, '--id', 'T02', '--to', 'MERGE_READY', '--repo', repo, '--json']);
  assert.equal(t02Mr.status, 0, t02Mr.stdout);
  const t02Mg = runSp(['task', 'transition', '--graph', graphPath, '--id', 'T02', '--to', 'MERGED', '--repo', repo, '--json']);
  assert.equal(t02Mg.status, 0, t02Mg.stdout);

  // Wave 2 T03 is now ready; implement, merge, and delete feat/t03 BEFORE transitioning to MERGED
  const afterWave1 = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.deepEqual(computeReadyQueue(afterWave1).ready, ['T03']);

  execFileSync('git', ['-C', repo, 'checkout', '-b', 'feat/t03', 'epic/wave-int'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 't03.mjs'), 'export const t03 = 3;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/t03.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: wave 2 join'], { stdio: 'ignore' });
  const t03Sha = gitHead(repo);
  writePassReceipt(repo, '.stackpowers/runs/t03-receipt.json', contract, t03Sha);

  for (const [to, extra] of [
    ['RUNNING', ['--owner', 'worker-3']],
    ['VERIFYING', []],
    ['ACCEPTED', ['--evidence', '.stackpowers/runs/t03-receipt.json']],
    ['MERGE_READY', []],
  ]) {
    const step = runSp(['task', 'transition', '--graph', graphPath, '--id', 'T03', '--to', to, ...extra, '--repo', repo, '--json']);
    assert.equal(step.status, 0, `Expected T03 -> ${to} to pass: ${step.stdout}`);
  }

  // Merge feat/t03 into epic/wave-int and delete all task branches; check out main to verify reconcileGraph honors integration_branch
  execFileSync('git', ['-C', repo, 'checkout', 'epic/wave-int'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'merge', '--no-ff', '-m', 'merge: feat/t03 into epic/wave-int', 'feat/t03'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'branch', '-d', 'feat/t01', 'feat/t02', 'feat/t03'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'checkout', 'main'], { stdio: 'ignore' });

  const t03Mg = runSp(['task', 'transition', '--graph', graphPath, '--id', 'T03', '--to', 'MERGED', '--repo', repo, '--json']);
  assert.equal(t03Mg.status, 0, `Expected T03 -> MERGED after branch deletion to pass: ${t03Mg.stdout}`);
  assert.equal(t03Mg.json?.state, 'MERGED');

  const finalGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const rec = reconcileGraph(finalGraph, { repoDir: repo });
  assert.equal(rec.ok, true, JSON.stringify(rec));
  assert.equal(rec.reconciled, true);
});

test('Safety proofs: E10 (require_ci / sp integration check), E13 (allow_merge:false), and E32 (divergent & 0-commit stale branches) still block', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v021-neg-');
  execFileSync('git', ['-C', repo, 'branch', 'epic/int'], { stdio: 'ignore' });
  const baseIntSha = gitHead(repo, 'epic/int');

  // Zero-commit branch sitting at old epic/int base B0 before epic/int advances
  execFileSync('git', ['-C', repo, 'branch', 'feat/zero-commit-stale', 'epic/int'], { stdio: 'ignore' });

  // Divergent branch off epic/int B0
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'feat/diverged', 'epic/int'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'div.mjs'), 'export const d = 1;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/div.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: diverged'], { stdio: 'ignore' });
  const divSha = gitHead(repo);

  // Advance epic/int linearly to B1
  execFileSync('git', ['-C', repo, 'checkout', 'epic/int'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'int-advance.mjs'), 'export const adv = 1;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/int-advance.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: advance epic/int'], { stdio: 'ignore' });

  // Clean up-to-date branch off epic/int B1
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'feat/clean', 'epic/int'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'clean.mjs'), 'export const c = 1;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/clean.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: clean'], { stdio: 'ignore' });
  const cleanSha = gitHead(repo);

  const contract = makeEpicContract();
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  writePassReceipt(repo, '.stackpowers/runs/zero-receipt.json', contract, baseIntSha);
  writePassReceipt(repo, '.stackpowers/runs/div-receipt.json', contract, divSha);
  writePassReceipt(repo, '.stackpowers/runs/clean-receipt.json', contract, cleanSha);

  // 1. Invalid empty integration_branch fails validateTaskGraph
  assert.equal(
    validateTaskGraph({ graph_id: 'bad-ib', contract_ref: '.stackpowers/contract.json', integration_branch: '  ', nodes: [] }).valid,
    false,
  );

  // 2. E32: Divergent unmerged branch behind epic/int fails both MERGE_READY and MERGED
  for (const [fromState, toState] of [
    ['ACCEPTED', 'MERGE_READY'],
    ['MERGE_READY', 'MERGED'],
  ]) {
    const res = transitionTask({
      graph: {
        graph_id: 'neg-div',
        contract_ref: '.stackpowers/contract.json',
        integration_branch: 'epic/int',
        nodes: [
          {
            id: 'D1',
            title: 'Diverged',
            state: fromState,
            owner: 'w1',
            branch: 'feat/diverged',
            worktree: null,
            depends_on: [],
            contract_ref: '.stackpowers/contract.json',
            evidence_ref: '.stackpowers/runs/div-receipt.json',
            invalidated_by: [],
          },
        ],
      },
      id: 'D1',
      to: toState,
      repoDir: repo,
    });
    assert.equal(res.exitCode, 1, `Expected E32 trunk drift for ${fromState}->${toState}`);
    assert.match(res.error || '', /trunk drift/i);
  }

  // 3. E32: Zero-commit stale branch at B0 behind linear epic/int B1 fails MERGE_READY (not mistaken for merged branch)
  const zeroStaleMr = transitionTask({
    graph: {
      graph_id: 'neg-zero',
      contract_ref: '.stackpowers/contract.json',
      integration_branch: 'epic/int',
      nodes: [
        {
          id: 'Z1',
          title: 'Zero-commit stale',
          state: 'ACCEPTED',
          owner: 'w1',
          branch: 'feat/zero-commit-stale',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/zero-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    id: 'Z1',
    to: 'MERGE_READY',
    repoDir: repo,
  });
  assert.equal(zeroStaleMr.exitCode, 1);
  assert.match(zeroStaleMr.error || '', /trunk drift/i);

  // 4. E10: contract.verification.require_ci === true blocks local DAG transition without --ci (exitCode 2)
  const reqCiContract = makeEpicContract({
    verification: { strategy: 'cli', driver: 'verify/run.mjs', independent_required: true, require_ci: true },
  });
  const reqCiRes = transitionTask({
    graph: {
      graph_id: 'neg-req-ci',
      contract_ref: '.stackpowers/contract.json',
      integration_branch: 'epic/int',
      nodes: [
        {
          id: 'C1',
          title: 'Clean branch requiring CI',
          state: 'ACCEPTED',
          owner: 'w1',
          branch: 'feat/clean',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/clean-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    id: 'C1',
    to: 'MERGE_READY',
    contract: reqCiContract,
    repoDir: repo,
  });
  assert.equal(reqCiRes.exitCode, 2);
  assert.match(reqCiRes.error || '', /E10|ci/i);

  // 5. E10: Direct checkIntegration without --ci STILL blocks with exitCode 2
  const directInt = checkIntegration({
    repoDir: repo,
    prHead: cleanSha,
    trunk: 'epic/int',
    endpoint: 'merge-ready',
    contract,
    receiptPath: path.join(repo, '.stackpowers', 'runs', 'clean-receipt.json'),
  });
  assert.equal(directInt.exitCode, 2);
  assert.equal(directInt.status, 'BLOCKED');

  // 6. E13: allow_merge: false on implement-and-verify blocks MERGE_READY and MERGED
  const noMergeContract = makeEpicContract({
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
  });
  const e13Res = transitionTask({
    graph: {
      graph_id: 'neg-e13',
      contract_ref: '.stackpowers/contract.json',
      integration_branch: 'epic/int',
      nodes: [
        {
          id: 'C1',
          title: 'No merge auth',
          state: 'ACCEPTED',
          owner: 'w1',
          branch: 'feat/clean',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/clean-receipt.json',
          invalidated_by: [],
        },
      ],
    },
    id: 'C1',
    to: 'MERGE_READY',
    contract: noMergeContract,
    repoDir: repo,
  });
  assert.equal(e13Res.exitCode, 1);
  assert.match(e13Res.error || '', /E13/);
});

test('Bare CLI from repo cwd: deleted merged branch MERGE_READY->MERGED, omitted --repo/.stackpowers unwrap, and untracked checkpoint save+reconcile', (t) => {
  const repo = makeTempGitRepo(t, 'sp-v021-bare-cli-');
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'plan/new-boss-death'], { stdio: 'ignore' });

  const contract = makeEpicContract({ id: 'boss-death-epic' });

  // Wave 1 T01 & T02 plus an unmerged branch for negative control
  execFileSync('git', ['-C', repo, 'checkout', '-b', 'boss-death/T01', 'plan/new-boss-death'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'boss-t01.mjs'), 'export const phase1 = true;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/boss-t01.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: T01 boss phase 1'], { stdio: 'ignore' });
  const t01Sha = gitHead(repo);

  execFileSync('git', ['-C', repo, 'checkout', '-b', 'boss-death/T02', 'plan/new-boss-death'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'boss-t02.mjs'), 'export const phase2 = true;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/boss-t02.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: T02 boss phase 2'], { stdio: 'ignore' });
  const t02Sha = gitHead(repo);

  execFileSync('git', ['-C', repo, 'checkout', '-b', 'boss-death/T99', 'plan/new-boss-death'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'src', 'boss-t99.mjs'), 'export const unmerged = true;\n', 'utf8');
  execFileSync('git', ['-C', repo, 'add', 'src/boss-t99.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'feat: T99 unmerged'], { stdio: 'ignore' });
  const t99Sha = gitHead(repo);

  // Octopus --no-ff merge T01 & T02 onto plan/new-boss-death and delete boss-death/T01 BEFORE transitions
  execFileSync('git', ['-C', repo, 'checkout', 'plan/new-boss-death'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'merge', '--no-ff', '-m', 'merge wave 1', 'boss-death/T01', 'boss-death/T02'], {
    stdio: 'ignore',
  });
  execFileSync('git', ['-C', repo, 'branch', '-d', 'boss-death/T01'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repo, 'branch', '-D', 'boss-death/T99'], { stdio: 'ignore' });

  // Populate untracked .stackpowers/ control-plane artifacts (never git-added)
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), `${JSON.stringify(contract, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verify.log'), 'suite ok\n', 'utf8');
  writePassReceipt(repo, '.stackpowers/receipt.json', contract, t01Sha);

  for (const [taskId, sha] of [
    ['T01', t01Sha],
    ['T02', t02Sha],
    ['T99', t99Sha],
  ]) {
    const runDir = path.join(repo, '.stackpowers', 'runs', taskId);
    fs.mkdirSync(runDir, { recursive: true });
    const logRel = `.stackpowers/runs/${taskId}/verify.log`;
    fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');
    const rcpt = createReceipt({
      contractId: contract.id,
      contractRevision: contract.revision,
      artifactIdentity: sha,
      repoDir: repo,
      verifierId: 'v-wave',
      verifierPath: path.join(repo, 'verify', 'run.mjs'),
      scenario: `verify-${taskId}`,
      properties: ['wave-1'],
      command: 'node verify/run.mjs',
      exitStatus: 0,
      expected: 'pass',
      observed: 'pass',
      artifacts: [logRel],
      verdict: 'PASS',
      actor: 'verifier-ind',
    });
    fs.writeFileSync(path.join(runDir, 'evidence.json'), `${JSON.stringify(rcpt, null, 2)}\n`, 'utf8');
  }

  const graph = {
    graph_id: 'boss-death-dag',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'plan/new-boss-death',
    nodes: [
      {
        id: 'T01',
        title: 'Wave 1 Deleted Branch',
        state: 'ACCEPTED',
        owner: 'worker-1',
        branch: 'boss-death/T01',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/T01/evidence.json',
        invalidated_by: [],
      },
      {
        id: 'T02',
        title: 'Wave 1 Existing Merged Branch',
        state: 'ACCEPTED',
        owner: 'worker-2',
        branch: 'boss-death/T02',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/T02/evidence.json',
        invalidated_by: [],
      },
      {
        id: 'T05',
        title: 'Wave 2 Pending',
        state: 'PENDING',
        owner: null,
        branch: 'boss-death/T05',
        worktree: null,
        depends_on: ['T01', 'T02'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'task-graph.json'), `${JSON.stringify(graph, null, 2)}\n`, 'utf8');

  // 1. Bare CLI transitions from cwd=repo (no --repo, --graph, --trunk, --ci) recover deleted merged T01 & transition T02
  for (const id of ['T01', 'T02']) {
    const mr = runSp(['task', 'transition', '--id', id, '--to', 'MERGE_READY', '--json'], repo);
    assert.equal(mr.status, 0, `Expected ${id} -> MERGE_READY exit 0: ${mr.stdout}\n${mr.stderr}`);
    assert.equal(mr.json?.state, 'MERGE_READY');

    const mg = runSp(['task', 'transition', '--id', id, '--to', 'MERGED', '--json'], repo);
    assert.equal(mg.status, 0, `Expected ${id} -> MERGED exit 0: ${mg.stdout}\n${mg.stderr}`);
    assert.equal(mg.json?.state, 'MERGED');
  }

  // 2. Bare sp graph reconcile from cwd=repo reports 0 drifts
  const graphRec = runSp(['graph', 'reconcile', '--json'], repo);
  assert.equal(graphRec.status, 0, graphRec.stdout);
  assert.equal(graphRec.json?.reconciled, true);
  assert.deepEqual(graphRec.json?.drifts, []);

  // 3. Negative control: deleted UNMERGED branch still fails MERGE_READY
  const unmergedGraphPath = path.join(repo, '.stackpowers', 'unmerged-graph.json');
  fs.writeFileSync(
    unmergedGraphPath,
    JSON.stringify({
      graph_id: 'neg-deleted-unmerged',
      contract_ref: '.stackpowers/contract.json',
      integration_branch: 'plan/new-boss-death',
      nodes: [
        {
          id: 'T99',
          title: 'Deleted Unmerged',
          state: 'ACCEPTED',
          owner: 'worker-9',
          branch: 'boss-death/T99',
          worktree: null,
          depends_on: [],
          contract_ref: '.stackpowers/contract.json',
          evidence_ref: '.stackpowers/runs/T99/evidence.json',
          invalidated_by: [],
        },
      ],
    }),
    'utf8',
  );
  const badDeleted = runSp(['task', 'transition', '--graph', unmergedGraphPath, '--id', 'T99', '--to', 'MERGE_READY', '--json'], repo);
  assert.equal(badDeleted.status, 1);
  assert.match(badDeleted.json?.error || '', /does not exist/i);
  fs.rmSync(unmergedGraphPath);

  // 4. Bare sp checkpoint save --stage BLOCKED + sp checkpoint reconcile with untracked .stackpowers/
  const cpSave = runSp(['checkpoint', 'save', '--stage', 'BLOCKED', '--json'], repo);
  assert.equal(cpSave.status, 0, `Expected bare checkpoint save exit 0: ${cpSave.stdout}\n${cpSave.stderr}`);
  assert.equal(cpSave.json?.checkpoint?.implementation_status?.stage, 'blocked');
  assert.equal(cpSave.json?.checkpoint?.ownership?.branch, 'plan/new-boss-death');
  assert.equal(cpSave.json?.checkpoint?.ownership?.artifact_identity, gitHead(repo));

  const cpRec = runSp(['checkpoint', 'reconcile', '--json'], repo);
  assert.equal(cpRec.status, 0, `Expected bare checkpoint reconcile exit 0: ${cpRec.stdout}\n${cpRec.stderr}`);
  assert.equal(cpRec.json?.reconciled, true);
  assert.equal(cpRec.json?.git_dirty, false);
  assert.deepEqual(cpRec.json?.drift, []);

  // 5. Negative controls: arbitrary untracked .stackpowers/extra.txt triggers GIT_DIRTY_WORKING_TREE, and empty dir fails E08_MISSING_SOURCE
  const extraFile = path.join(repo, '.stackpowers', 'extra.txt');
  fs.writeFileSync(extraFile, 'unexpected\n', 'utf8');
  const dirtyRec = runSp(['checkpoint', 'reconcile', '--json'], repo);
  assert.equal(dirtyRec.status, 1);
  assert.equal(dirtyRec.json?.git_dirty, true);
  assert.ok(dirtyRec.json?.drift?.some((d) => d.code === 'GIT_DIRTY_WORKING_TREE'));
  fs.rmSync(extraFile);

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v021-empty-cp-'));
  t.after(() => fs.rmSync(emptyDir, { recursive: true, force: true }));
  const noSourceSave = runSp(['checkpoint', 'save', '--stage', 'BLOCKED', '--json'], emptyDir);
  assert.equal(noSourceSave.status, 2);
  assert.ok(noSourceSave.json?.errors?.some((e) => e.code === 'E08_MISSING_SOURCE'));
});
