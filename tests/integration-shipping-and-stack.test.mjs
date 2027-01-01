// Consolidated domain test suite: integration-shipping-and-stack.test.mjs
// Merged from: m4-integration.test.mjs, m-v035-stack.test.mjs, m-v035-trunk.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { cloneCachedGitRepo } from './_git-fixture-cache.mjs';
import { createCachedRepoFactory } from './_helpers.mjs';
import {
  buildContractFixture,
  gitHeadSha,
  makeTempDir,
  makeTempGitRepo,
  readJson,
  runCmd,
  runSp,
  writeJson,
} from './e2e/_helpers.mjs';
import { ENDPOINT_ORDER, resolveAuthority } from '../tools/lib/authority.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { postMergeAudit } from '../tools/lib/integration/audit.mjs';
import { evaluateCiStatus } from '../tools/lib/integration/gh-probe.mjs';
import { babysitPR, checkIntegration, shipPR } from '../tools/lib/integration/merge-eligibility.mjs';
import { checkTrunkDrift } from '../tools/lib/integration/rebase.mjs';
import { shipStack } from '../tools/lib/integration/ship-stack.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';

// ============================================================================
// Section: m4-integration.test.mjs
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

function makeTempGitRepo(t, setupFn, prefix = 'sp-m4-int-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  cloneCachedGitRepo(dir, {
    userName: 'Test Worker',
    userEmail: 'test@stackpowers.local',
    commitSeed: !setupFn,
    commitMessage: 'chore: init',
  });
  if (setupFn) {
    setupFn(dir);
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'chore: init'], { cwd: dir, stdio: 'ignore' });
  }
  return dir;
}

function gitHead(dir) {
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function gitCommit(dir, msg) {
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', msg], { stdio: 'ignore' });
  return gitHead(dir);
}

test('resolveAuthority enforces monotonic endpoints and contract authority boundaries (E13)', () => {
  assert.deepEqual(ENDPOINT_ORDER, [
    'explain',
    'plan',
    'review',
    'implement-and-verify',
    'accepted',
    'merge-ready',
    'merged',
    'deployed',
  ]);

  assert.equal(resolveAuthority({}).allowed_endpoint, 'merge-ready');
  assert.equal(
    resolveAuthority({
      contract: { endpoint: 'merge-ready', authority: { allow_write: true, allow_merge: true, allow_deploy: false } },
    }).allowed_endpoint,
    'merge-ready',
  );
  assert.equal(
    resolveAuthority({
      authority: 'merged',
      contract: { endpoint: 'merge-ready', authority: { allow_write: true, allow_merge: false } },
    }).allowed_endpoint,
    'merge-ready',
  );
  assert.equal(
    resolveAuthority({
      authority: 'deployed',
      contract: { endpoint: 'deployed', authority: { allow_write: true, allow_merge: true, allow_deploy: true } },
    }).allowed_endpoint,
    'deployed',
  );
  assert.equal(resolveAuthority({ authority: 'bogus' }).ok, false);
  assert.equal(
    resolveAuthority({
      authority: 'accepted',
      contract: { endpoint: 'implement-and-verify', authority: { allow_write: true, allow_merge: false } },
    }).allowed_endpoint,
    'accepted',
  );
  assert.equal(
    resolveAuthority({
      contract: { endpoint: 'implement-and-verify', authority: { allow_write: true, allow_merge: false } },
    }).allowed_endpoint,
    'accepted',
  );
});

test('evaluateCiStatus parses object checks, string checks, pending, fail, and unavailable', () => {
  const passObj = evaluateCiStatus({ status: 'passing', checks: [{ name: 'unit', status: 'pass' }] });
  assert.equal(passObj.ci_status, 'pass');
  assert.equal(passObj.ci_passed, true);

  const passStr = evaluateCiStatus({ status: 'pass', checks: ['unit', 'e2e'] });
  assert.equal(passStr.ci_status, 'pass');
  assert.equal(passStr.ci_passed, true);

  const failCheck = evaluateCiStatus({ status: 'passing', checks: [{ name: 'lint', status: 'fail' }] });
  assert.equal(failCheck.ci_status, 'fail');
  assert.equal(failCheck.ci_passed, false);

  const pendingCheck = evaluateCiStatus({ status: 'pending', checks: [{ name: 'build', status: 'queued' }] });
  assert.equal(pendingCheck.ci_status, 'pending');
  assert.equal(pendingCheck.ci_passed, false);

  const unavail = evaluateCiStatus(null);
  assert.equal(unavail.ci_status, 'unavailable');
  assert.equal(unavail.ci_passed, false);
});

test('checkIntegration passes shipping-repo fixture and blocks authority escalation, stale head (E07), trunk drift (E32), pending CI (E26), and missing CI/remote (E10)', (t) => {
  const fixtureSrc = path.join(REPO_ROOT, 'fixtures', 'shipping-repo');
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.cpSync(fixtureSrc, dir, { recursive: true });
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs', 'r1'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'r1', 'verify.log'), 'PASS\n', 'utf8');
  });

  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/ship-1'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'src', 'ship.mjs'), '// updated\nexport const v = 2;\n', 'utf8');
  const sha1 = gitCommit(repoDir, 'feat: ship slice');

  const contract = JSON.parse(fs.readFileSync(path.join(repoDir, 'contract.json'), 'utf8'));
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    repoDir,
    verifierId: 'v-ind',
    verifierPath: path.join(repoDir, 'test', 'unit.test.mjs'),
    scenario: 'shipping-fixture',
    properties: ['release-tag-format'],
    command: 'node --test test/unit.test.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/r1/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });

  // Positive: merge-ready passes
  const passRes = checkIntegration({
    repoDir,
    prHead: sha1,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
    contract,
    receipt,
  });
  assert.equal(passRes.exitCode, 0, JSON.stringify(passRes.blockers));
  assert.equal(passRes.ready, true);
  assert.equal(passRes.head_fresh, true);
  assert.equal(passRes.trunk_drift, false);
  assert.equal(passRes.ci_passed, true);
  assert.equal(passRes.authority_ok, true);
  assert.deepEqual(passRes.blockers, []);

  // E13: merged exceeds merge-ready authority
  const authRes = checkIntegration({
    repoDir,
    prHead: sha1,
    trunk: 'main',
    endpoint: 'merged',
    ciPath: path.join(repoDir, 'ci-pass.json'),
    contract,
    receipt,
  });
  assert.equal(authRes.exitCode, 1);
  assert.equal(authRes.authority_ok, false);
  assert.equal(authRes.ready, false);

  // E26: pending CI exits 2
  const pendRes = checkIntegration({
    repoDir,
    prHead: sha1,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pending.json'),
    contract,
    receipt,
  });
  assert.equal(pendRes.exitCode, 2);
  assert.equal(pendRes.ci_status, 'pending');
  assert.equal(pendRes.ready, false);
  assert.ok(pendRes.blockers.some((b) => /pending|waiting/i.test(b)));

  // Failing CI exits 1
  const failRes = checkIntegration({
    repoDir,
    prHead: sha1,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-fail.json'),
    contract,
    receipt,
  });
  assert.equal(failRes.exitCode, 1);
  assert.equal(failRes.ci_status, 'fail');

  // E10: missing CI on local repo without remote exits 2 BLOCKED
  const noCiRes = checkIntegration({
    repoDir,
    prHead: sha1,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    contract,
    receipt,
  });
  assert.equal(noCiRes.exitCode, 2);
  assert.equal(noCiRes.status, 'BLOCKED');
  assert.equal(noCiRes.blocked, true);
  assert.equal(noCiRes.ci_status, 'unavailable');
  assert.ok(noCiRes.blockers.some((b) => /remote|forge|ci|unavailable/i.test(b)));

  // E07: stale head + stale receipt exits 1
  fs.writeFileSync(path.join(repoDir, 'src', 'ship.mjs'), 'export const v = 3;\n', 'utf8');
  const sha2 = gitCommit(repoDir, 'feat: advance pr');
  const staleRes = checkIntegration({
    repoDir,
    prHead: sha1,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
    contract,
    receipt,
  });
  assert.equal(staleRes.exitCode, 1);
  assert.equal(staleRes.head_fresh, false);

  // E07: justified equivalence with current --pr-head passes
  const eqReceipt = {
    ...receipt,
    equivalence_justification: {
      reason: 'Comment-only update, verified identical AST',
      approved_by: 'independent-reviewer',
    },
  };
  const eqRes = checkIntegration({
    repoDir,
    prHead: sha2,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
    contract,
    receipt: eqReceipt,
  });
  assert.equal(eqRes.exitCode, 0);
  assert.equal(eqRes.head_fresh, true);

  // E32: advance main -> trunk_drift: true
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'trunk-note.txt'), 'advance\n', 'utf8');
  gitCommit(repoDir, 'chore: trunk move');
  execFileSync('git', ['-C', repoDir, 'checkout', 'feat/ship-1'], { stdio: 'ignore' });

  const drift = checkTrunkDrift(repoDir, sha2, 'main');
  assert.equal(drift.trunk_drift, true);
  assert.equal(drift.trunk_commits_ahead, 1);

  const driftCheck = checkIntegration({
    repoDir,
    prHead: sha2,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(driftCheck.exitCode, 1);
  assert.equal(driftCheck.trunk_drift, true);
});

test('babysitPR, shipPR, shipStack, postMergeAudit, and CLI sp integration subcommands work end-to-end', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'contract.json'),
      JSON.stringify({ id: 'stack-c1', revision: 1, endpoint: 'merge-ready', authority: { allow_write: true, allow_merge: false } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'ci-pass.json'),
      JSON.stringify({ status: 'passing', checks: [{ name: 'test', status: 'pass' }] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'ci-pending.json'),
      JSON.stringify({ status: 'pending', checks: [{ name: 'test', status: 'pending' }] }),
      'utf8',
    );
  });

  const sha = gitHead(repoDir);
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/a'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'a.mjs'), 'export const a = 1;\n', 'utf8');
  const shaA = gitCommit(repoDir, 'feat: a');
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/b'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'b.mjs'), 'export const b = 1;\n', 'utf8');
  const shaB = gitCommit(repoDir, 'feat: b');
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
  const writeRcpt = (rel, identity) => {
    const r = createReceipt({
      contractId: 'stack-c1',
      contractRevision: 1,
      artifactIdentity: identity,
      verifierId: 'v-ind',
      verifierRevision: '1.0.0',
      scenario: 'stack-ship',
      properties: ['ship'],
      command: 'node --test',
      exitStatus: 0,
      expected: 'pass',
      observed: 'pass',
      artifacts: ['.stackpowers/runs/verify.log'],
      verdict: 'PASS',
      actor: 'verifier-ind',
    });
    fs.writeFileSync(path.join(repoDir, rel), JSON.stringify(r, null, 2), 'utf8');
    return path.join(repoDir, rel);
  };
  const mainReceiptPath = writeRcpt('.stackpowers/runs/main-receipt.json', sha);
  writeRcpt('.stackpowers/runs/a-receipt.json', shaA);
  writeRcpt('.stackpowers/runs/b-receipt.json', shaB);
  const babWait = babysitPR({
    repoDir,
    prHead: sha,
    ciPath: path.join(repoDir, 'ci-pending.json'),
    receiptPath: mainReceiptPath,
  });
  assert.equal(babWait.exitCode, 2);
  assert.equal(babWait.action, 'wait-for-ci');

  const shipDenied = shipPR({
    repoDir,
    prHead: sha,
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
    receiptPath: mainReceiptPath,
  });
  assert.equal(shipDenied.exitCode, 1);
  assert.equal(shipDenied.action, 'stop-at-authority');

  const stackGraph = {
    graph_id: 'stack-1',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Base',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'feat/a',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: '.stackpowers/runs/a-receipt.json',
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'Top',
        state: 'PENDING',
        owner: 'w-b',
        branch: 'feat/b',
        worktree: null,
        depends_on: ['A'],
        contract_ref: 'contract.json',
        evidence_ref: '.stackpowers/runs/b-receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const stackOk = shipStack({
    graph: stackGraph,
    repoDir,
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(stackOk.exitCode, 0, JSON.stringify(stackOk.results));
  assert.deepEqual(stackOk.order, ['A', 'B']);

  // postMergeAudit on trunk
  const auditOk = postMergeAudit({ repoDir, trunk: 'main', mergeSha: sha });
  assert.equal(auditOk.exitCode, 0);
  assert.equal(auditOk.merged_into_trunk, true);

  // CLI human-readable and --json modes
  const cliJson = runSp([
    'integration',
    'check',
    '--repo',
    repoDir,
    '--pr-head',
    sha,
    '--trunk',
    'main',
    '--endpoint',
    'merge-ready',
    '--authority',
    'merge-ready',
    '--ci',
    path.join(repoDir, 'ci-pass.json'),
    '--receipt',
    mainReceiptPath,
    '--json',
  ]);
  assert.equal(cliJson.status, 0, cliJson.stdout);
  assert.equal(cliJson.json?.ready, true);

  const cliHuman = runSp([
    'integration',
    'check',
    '--repo',
    repoDir,
    '--pr-head',
    sha,
    '--trunk',
    'main',
    '--endpoint',
    'merge-ready',
    '--authority',
    'merge-ready',
    '--ci',
    path.join(repoDir, 'ci-pass.json'),
    '--receipt',
    mainReceiptPath,
  ]);
  assert.equal(cliHuman.status, 0, cliHuman.stdout);
  assert.match(cliHuman.stdout, /integration check: status=READY ready=true/);
});

test('regression E13/E07/E32: resolveAuthority contradictions, prHead without repo, shipStack missing refs & stacked branch/worktree checks', (t) => {
  // E13: allow_deploy without allow_merge must not grant deployed; string implement-and-verify maps to accepted
  const contradictAuth = resolveAuthority({
    contract: { endpoint: 'deployed', authority: { allow_write: true, allow_merge: false, allow_deploy: true } },
  });
  assert.equal(contradictAuth.ok, true);
  assert.equal(contradictAuth.allowed_endpoint, 'merge-ready');

  const strAuth = resolveAuthority({
    contract: { endpoint: 'accepted', authority: 'implement-and-verify' },
  });
  assert.equal(strAuth.ok, true);
  assert.equal(strAuth.allowed_endpoint, 'accepted');

  // E07: --pr-head without --repo must report head_fresh: false, blocked: true, exitCode: 2
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'contract.json'),
      JSON.stringify({ id: 'reg-c1', revision: 1, endpoint: 'deployed', authority: { allow_write: true, allow_merge: false, allow_deploy: true } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'ci-pass.json'),
      JSON.stringify({ status: 'pass', checks: [{ name: 'unit', status: 'pass' }] }),
      'utf8',
    );
  });

  const noRepoRes = checkIntegration({
    prHead: 'totally-unverified-sha',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(noRepoRes.exitCode, 2);
  assert.equal(noRepoRes.ready, false);
  assert.equal(noRepoRes.blocked, true);
  assert.equal(noRepoRes.head_fresh, false);

  // E13 via checkIntegration: deployed blocked when allow_merge is false
  const deployBlocked = checkIntegration({
    repoDir,
    prHead: gitHead(repoDir),
    endpoint: 'deployed',
    contractPath: path.join(repoDir, 'contract.json'),
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(deployBlocked.exitCode, 1);
  assert.equal(deployBlocked.authority_ok, false);

  // E07 + E32 in shipStack: missing evidence_ref / contract_ref must fail (exit 1), and branch behind main caught while main checked out
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat/behind'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'feat.mjs'), 'export const f = 1;\n', 'utf8');
  gitCommit(repoDir, 'feat: behind commit');

  // Advance main so feat/behind has trunk drift while main is checked out
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'trunk.mjs'), 'export const t = 2;\n', 'utf8');
  gitCommit(repoDir, 'chore: trunk move');

  const brokenRefGraph = {
    graph_id: 'broken-ref-stack',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Broken evidence',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: '.stackpowers/missing-receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const brokenRes = shipStack({
    graph: brokenRefGraph,
    repoDir,
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(brokenRes.exitCode, 1);
  assert.equal(brokenRes.ready, false);
  assert.ok(brokenRes.results[0].blockers.some((b) => /evidence_ref/i.test(b)));

  const missingContractGraph = {
    graph_id: 'missing-contract-stack',
    contract_ref: 'missing-contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Missing contract',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'main',
        worktree: null,
        depends_on: [],
        contract_ref: 'missing-contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  const missingContractRes = shipStack({
    graph: missingContractGraph,
    repoDir,
    endpoint: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(missingContractRes.exitCode, 1);
  assert.equal(missingContractRes.ready, false);
  assert.ok(missingContractRes.results[0].blockers.some((b) => /contract_ref/i.test(b)));

  const driftStackGraph = {
    graph_id: 'drift-stack',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'A',
        title: 'Behind trunk branch',
        state: 'ACCEPTED',
        owner: 'w-a',
        branch: 'feat/behind',
        worktree: null,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  };
  const driftRes = shipStack({
    graph: driftStackGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(driftRes.exitCode, 1);
  assert.equal(driftRes.ready, false);
  assert.ok(driftRes.results[0].blockers.some((b) => /trunk drift/i.test(b)));

  // Worktree resolution in shipStack: separate clean worktree ahead of main passes
  const wtDir = path.join(path.dirname(repoDir), `${path.basename(repoDir)}-wt`);
  t.after(() => fs.rmSync(wtDir, { recursive: true, force: true }));
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat/wt', wtDir, 'main'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(wtDir, 'wt.mjs'), 'export const w = 1;\n', 'utf8');
  gitCommit(wtDir, 'feat: worktree commit');
  fs.mkdirSync(path.join(wtDir, '.stackpowers', 'runs', 'wt'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, '.stackpowers', 'runs', 'wt', 'verify.log'), 'PASS\n', 'utf8');
  const wtReceipt = createReceipt({
    contractId: 'reg-c1',
    contractRevision: 1,
    repoDir: wtDir,
    verifierId: 'v-ind',
    verifierRevision: '1.0.0',
    scenario: 'wt-ship',
    properties: ['wt'],
    command: 'node --test',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/wt/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  fs.writeFileSync(path.join(wtDir, '.stackpowers', 'runs', 'wt', 'receipt.json'), JSON.stringify(wtReceipt, null, 2), 'utf8');

  const wtGraph = {
    graph_id: 'wt-stack',
    contract_ref: 'contract.json',
    nodes: [
      {
        id: 'W',
        title: 'Worktree node',
        state: 'ACCEPTED',
        owner: 'w-wt',
        branch: 'feat/wt',
        worktree: wtDir,
        depends_on: [],
        contract_ref: 'contract.json',
        evidence_ref: '.stackpowers/runs/wt/receipt.json',
        invalidated_by: [],
      },
    ],
  };
  const wtRes = shipStack({
    graph: wtGraph,
    repoDir,
    trunk: 'main',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciPath: path.join(repoDir, 'ci-pass.json'),
  });
  assert.equal(wtRes.exitCode, 0, JSON.stringify(wtRes.results));
  assert.equal(wtRes.ready, true);
  assert.equal(wtRes.results[0].worktree, wtDir);
});

test('P1-1: missing trunk ref fails closed, ship endpoints require receipt, and stale CI commit SHA is rejected', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify.mjs'), "import assert from 'node:assert/strict';\nimport { v } from './index.mjs';\nassert.equal(v, 2);\n");
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
  });
  const sha1 = gitHead(repoDir);
  fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const v = 2;\n', 'utf8');
  const sha2 = gitCommit(repoDir, 'feat: v2');

  const contract = {
    id: 'p1-1-int',
    revision: 1,
    endpoint: 'deployed',
    verification: { strategy: 'cli', driver: 'verify.mjs', independent_required: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: true },
  };
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    repoDir,
    verifierId: 'v1',
    verifierPath: path.join(repoDir, 'verify.mjs'),
    scenario: 'p1-1',
    properties: ['p1'],
    command: 'node verify.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-1',
  });

  // 1. Missing --trunk ref fails closed in checkTrunkDrift and checkIntegration
  const missingTrunk = checkTrunkDrift(repoDir, sha2, 'nonexistent-trunk');
  assert.equal(missingTrunk.ok, false);
  assert.equal(missingTrunk.trunk_exists, false);
  assert.ok(missingTrunk.blockers.some((b) => /nonexistent-trunk/.test(b)));

  const missingTrunkInt = checkIntegration({
    repoDir,
    prHead: sha2,
    trunk: 'nonexistent-trunk',
    endpoint: 'merge-ready',
    authority: 'merge-ready',
    ciData: { status: 'pass', head_sha: sha2, checks: ['unit'] },
    contract,
    receipt,
  });
  assert.equal(missingTrunkInt.exitCode, 1);
  assert.equal(missingTrunkInt.ready, false);
  assert.ok(missingTrunkInt.blockers.some((b) => /nonexistent-trunk/.test(b)));

  // 2. Omitted receipt for merge-ready, merged, and deployed fails closed even with independent_required=false
  for (const ep of ['merge-ready', 'merged', 'deployed']) {
    const noRcpt = checkIntegration({
      repoDir,
      prHead: sha2,
      trunk: 'main',
      endpoint: ep,
      authority: ep,
      ciData: { status: 'pass', head_sha: sha2, checks: ['unit'] },
      contract,
    });
    assert.equal(noRcpt.ready, false, `Expected ${ep} without receipt not ready`);
    assert.equal(noRcpt.exitCode, 2, `Expected ${ep} without receipt exitCode 2 BLOCKED`);
    assert.equal(noRcpt.receipt_valid, false);
    assert.ok(noRcpt.blockers.some((b) => /missing required evidence receipt/i.test(b)));
  }

  // 3. Stale CI commit SHA (head_sha / commit_sha / sha) rejected even when CI status is pass
  for (const field of ['head_sha', 'commit_sha', 'sha']) {
    const staleEval = evaluateCiStatus({ status: 'pass', [field]: sha1, checks: ['unit'] }, { expectedSha: sha2 });
    assert.equal(staleEval.ci_passed, false, `Expected stale CI (${field}) rejected`);
    assert.equal(staleEval.ci_status, 'fail');
    assert.equal(staleEval.ci_sha_fresh, false);

    const staleInt = checkIntegration({
      repoDir,
      prHead: sha2,
      trunk: 'main',
      endpoint: 'merge-ready',
      authority: 'merge-ready',
      ciData: { status: 'pass', [field]: sha1, checks: ['unit'] },
      contract,
      receipt,
    });
    assert.equal(staleInt.exitCode, 1);
    assert.equal(staleInt.ready, false);
    assert.equal(staleInt.ci_passed, false);
    assert.equal(staleInt.ci_sha_fresh, false);
    assert.ok(staleInt.blockers.some((b) => /stale ci report/i.test(b)));
  }

  // 4. Positive control: matching head_sha + existing trunk + fresh PASS receipt succeeds
  const freshInt = checkIntegration({
    repoDir,
    prHead: sha2,
    trunk: 'main',
    endpoint: 'deployed',
    authority: 'deployed',
    ciData: { status: 'pass', head_sha: sha2, checks: [{ name: 'unit', status: 'pass', commit_sha: sha2 }] },
    contract,
    receipt,
  });
  assert.equal(freshInt.exitCode, 0, JSON.stringify(freshInt.blockers));
  assert.equal(freshInt.ready, true);
  assert.equal(freshInt.ci_sha_fresh, true);
});

test('Bug #6a: resolveAuthority lifts implement-and-verify/accepted to merged when allow_merge=true while preserving E13/E15 blocks', () => {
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

  for (const ep of ['implement-and-verify', 'accepted']) {
    const res = resolveAuthority({
      contract: {
        endpoint: ep,
        authority: { allow_write: true, allow_merge: false, allow_deploy: false },
      },
    });
    assert.equal(res.allowed_endpoint, 'accepted');
  }

  for (const roEp of ['explain', 'plan', 'review']) {
    const res = resolveAuthority({
      contract: {
        endpoint: roEp,
        authority: { allow_write: true, allow_merge: true, allow_deploy: true },
      },
    });
    assert.equal(res.allowed_endpoint, roEp);
  }

  assert.equal(
    resolveAuthority({
      contract: {
        endpoint: 'implement-and-verify',
        authority: { allow_write: false, allow_merge: true, allow_deploy: false },
      },
    }).allowed_endpoint,
    'review',
  );

  assert.equal(
    resolveAuthority({
      contract: {
        endpoint: 'merge-ready',
        authority: { allow_write: true, allow_merge: true, allow_deploy: false },
      },
    }).allowed_endpoint,
    'merge-ready',
  );

  assert.equal(
    resolveAuthority({
      contract: {
        endpoint: 'implement-and-verify',
        authority: { allow_write: true, allow_merge: true, allow_deploy: true },
      },
    }).allowed_endpoint,
    'merged',
  );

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

test('E10: direct checkIntegration without --ci blocks with exitCode 2 even on clean verified branch', (t) => {
  const repoDir = makeTempGitRepo(t, (dir) => {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
    fs.mkdirSync(path.join(dir, '.stackpowers', 'runs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'clean.mjs'), 'export const c = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'verify', 'run.mjs'), 'process.exit(0);\n', 'utf8');
    fs.writeFileSync(path.join(dir, '.stackpowers', 'runs', 'verify.log'), 'PASS\n', 'utf8');
  }, 'sp-v021-e10-noci-');
  const cleanSha = gitHead(repoDir);
  const contract = {
    id: 'v021-direct-int-noci',
    revision: 1,
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, allow_gate_change: false, owner: 'orchestrator' },
  };
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactIdentity: cleanSha,
    repoDir,
    verifierId: 'v-int-reg',
    verifierPath: path.join(repoDir, 'verify', 'run.mjs'),
    scenario: 'v021-direct-noci',
    properties: ['ci-required'],
    command: 'node verify/run.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: ['.stackpowers/runs/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  const receiptPath = path.join(repoDir, '.stackpowers', 'runs', 'clean-receipt.json');
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  const directInt = checkIntegration({
    repoDir,
    prHead: cleanSha,
    trunk: 'main',
    endpoint: 'merge-ready',
    contract,
    receiptPath,
  });
  assert.equal(directInt.exitCode, 2);
  assert.equal(directInt.status, 'BLOCKED');
});
}

// ============================================================================
// Section: m-v035-stack.test.mjs
// ============================================================================
{
// Both branches have genuine, different, verified commits. Only A is accepted.
// The offline CI file simulates forge checks; no remote or live model is used.
const cloneStackRepo = createCachedRepoFactory('sp-v035-stack-', (repo) => {
  const seed = makeTempGitRepo((dir) => {
    fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\n');
    // Receipts bind exact verifier bytes across Git worktree checkouts.
    fs.writeFileSync(path.join(dir, '.gitattributes'), '/verify.mjs text eol=lf\n');
    fs.writeFileSync(path.join(dir, 'verify.mjs'), [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "assert.match(fs.readFileSync('fields.csv', 'utf8').trim(), /^id,name(,note)?$/);",
    ].join('\n'));
  });
  try {
    fs.cpSync(seed, repo, { recursive: true });
  } finally {
    fs.rmSync(seed, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const contract_ref = '.stackpowers/contract.json';
  const contract = buildContractFixture({
    endpoint: 'merged', authority: { allow_write: true, allow_merge: true },
    verification: { strategy: 'cli', driver: 'node verify.mjs', independent_required: true },
  });
  const graphPath = path.join(repo, '.stackpowers/task-graph.json');
  const ciPath = path.join(repo, '.stackpowers/ci.json');
  writeJson(path.join(repo, contract_ref), contract);
  writeJson(ciPath, { status: 'pass', checks: [{ name: 'unit', status: 'pass' }] });

  function slice(id, state, depends_on, fields) {
    const branch = 'feature/' + id;
    git('checkout', '-qb', branch);
    fs.writeFileSync(path.join(repo, 'fields.csv'), fields + '\n');
    git('add', 'fields.csv');
    git('commit', '-qm', 'feat: add ' + id);
    const evidence_ref = '.stackpowers/runs/' + id + '/receipt.json';
    const proof = runVerifier({ repoDir: repo, contract, driverPath: 'verify.mjs', outPath: path.join(repo, evidence_ref) });
    assert.equal(proof.verdict, 'PASS', JSON.stringify(proof));
    assert.equal(proof.receipt.artifact.identity, git('rev-parse', branch));
    return { id, title: id, state, branch, owner: 'owner-' + id, worktree: null,
      contract_ref, evidence_ref, depends_on, invalidated_by: [] };
  }
  const a = slice('A', 'ACCEPTED', [], 'id,name');
  const b = slice('B', 'PENDING', ['A'], 'id,name,note');
  const graph = { graph_id: 'fields', integration_branch: 'main', contract_ref, nodes: [b, a] };
  writeJson(graphPath, graph);
  return { a, b, graph };
});

function stack(t) {
  const cloned = cloneStackRepo(t);
  const repo = cloned.repoDir;
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const a = structuredClone(cloned.a);
  const b = structuredClone(cloned.b);
  const graph = { ...structuredClone(cloned.graph), nodes: [b, a] };
  const graphPath = path.join(repo, '.stackpowers/task-graph.json');
  const ciPath = path.join(repo, '.stackpowers/ci.json');
  const save = () => writeJson(graphPath, graph);

  function cli(args, expected = 0) {
    const result = runSp([...args, '--repo', repo, '--json'], { cwd: repo });
    assert.equal(result.status, expected, result.stdout + result.stderr);
    assert.ok(result.json, result.stdout);
    return result.json;
  }
  return { repo, git, a, b, graph, graphPath, ciPath, save, cli };
}

test('E09: readiness inspects the pending leaf without putting it in the merge order', (t) => {
  const { repo, git, a, b, graph, graphPath, ciPath, cli, save } = stack(t);
  const inspect = ['integration', 'ship-stack', '--ci', ciPath];
  const report = cli(inspect);
  assert.equal(report.ready, true);
  assert.deepEqual(report.order, ['A', 'B']);
  assert.deepEqual(report.merge_order, [{ id: 'A', branch: a.branch }]);
  assert.deepEqual(report.pending, ['B']);
  assert.equal(git('branch', '--show-current'), b.branch);
  assert.deepEqual(readJson(graphPath), graph);

  b.evidence_ref = null;
  save();
  const contractPath = path.join(repo, graph.contract_ref);
  const contract = readJson(contractPath);
  for (const [independent, exit] of [[true, 1], [false, 2]]) {
    contract.verification.independent_required = independent;
    writeJson(contractPath, contract);
    const missing = cli(inspect, exit);
    assert.equal(missing.blocked_at, 'B');
    assert.match(missing.results[1].blockers.join(' '), /evidence receipt/);
    assert.deepEqual(missing.merge_order, []);
  }
});

test('E27: unresolved edges block ship-stack inspection before any checkout', (t) => {
  const { a, b, git, graph, graphPath, ciPath, save, cli } = stack(t);
  const base = git('rev-parse', 'main');
  const pending = { ...a, state: 'PENDING' };
  for (const [upstream, downstream] of [
    [pending, { ...b, state: 'ACCEPTED' }],
    [pending, { ...b, state: 'MERGED' }],
    [a, { ...b, state: 'MERGED', depends_on: ['missing'] }],
    [a, { ...b, state: 'MERGED', invalidated_by: ['A'] }],
    [a, { ...b, state: 'ACCEPTED', depends_on: null }],
    [a, { ...b, state: 'ACCEPTED', depends_on: 'A' }],
    [a, { ...b, state: 'ACCEPTED', depends_on: ['missing'] }],
  ]) {
    graph.nodes = [downstream, upstream];
    save();
    const report = cli(['integration', 'ship-stack', '--ci', ciPath], 1);
    assert.equal(report.blocked_at, 'B');
    assert.equal(report.ready, false);
    assert.deepEqual(report.merge_order, []);
    assert.equal(git('branch', '--show-current'), b.branch);
    assert.equal(git('rev-parse', 'main'), base);
    assert.deepEqual(readJson(graphPath), graph);
  }
});

test('CLI integration ship-stack human output reports order, candidates, and pending slices without mutating main', (t) => {
  const { repo, git, ciPath } = stack(t);
  const start = git('rev-parse', 'main');
  const out = runSp(['integration', 'ship-stack', '--ci', ciPath, '--repo', repo], { cwd: repo });
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /order=\[A, B\].*candidates=\[A\].*pending=\[B\]/);
  assert.equal(git('rev-parse', 'main'), start);
});

test('E13: ship-stack allows readiness inspection for a merge-ready contract and audit checks trunk inclusion', (t) => {
  const { repo, git, a, b, graph, save, cli, ciPath } = stack(t);
  const contract = readJson(path.join(repo, graph.contract_ref));
  contract.endpoint = 'merge-ready';
  contract.authority.allow_merge = false;
  a.contract_ref = '.stackpowers/prepare-only.json';
  writeJson(path.join(repo, a.contract_ref), contract);
  save();
  assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);

  // integration audit confirms unmerged branches are not in main
  for (const node of [a, b]) {
    const audit = cli(['integration', 'audit', '--trunk', 'main', '--merge-sha', git('rev-parse', node.branch),
      '--receipt', node.evidence_ref, '--contract', node.contract_ref], 1);
    assert.equal(audit.merged_into_trunk, false);
  }
});

test('E07: ship-stack accepts equivalence-justified receipt on B while preserving commit binding', (t) => {
  const { repo, git, a, b, graph, save, cli, ciPath } = stack(t);
  const proofPath = path.join(repo, b.evidence_ref);
  graph.nodes = [{ ...b, state: 'ACCEPTED' }, a];
  fs.writeFileSync(path.join(repo, 'notes.md'), 'Documentation only.\n');
  git('add', 'notes.md');
  git('commit', '-qm', 'docs: add notes');
  const proof = readJson(proofPath);
  proof.equivalence_justification = { reason: 'documentation only', approved_by: 'external-reviewer' };
  writeJson(proofPath, proof);
  save();
  assert.equal(cli(['integration', 'ship-stack', '--ci', ciPath]).ready, true);
});
}

// ============================================================================
// Section: m-v035-trunk.test.mjs
// ============================================================================
{
function candidate(t) {
  const repo = makeTempGitRepo((dir) => fs.writeFileSync(path.join(dir, 'base'), 'base\n'), { t });
  const git = (...args) => {
    const res = runCmd('git', args, { cwd: repo });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout.trim();
  };
  const base = gitHeadSha(repo);
  git('checkout', '-b', 'candidate');
  fs.writeFileSync(path.join(repo, 'change'), 'candidate\n');
  git('add', 'change');
  git('commit', '-m', 'feat: add candidate');
  const head = gitHeadSha(repo);
  const audit = (trunk, sha = head) => {
    const res = runSp(['integration', 'audit', '--repo', repo, '--trunk', trunk, '--merge-sha', sha, '--json']);
    assert.ok(res.json, res.stderr || res.stdout);
    assert.equal(res.status, res.json.exitCode);
    return res.json;
  };
  return { repo, git, base, head, audit };
}

test('E32: drift and landing checks use the target branch, not a same-name tag', (t) => {
  const { repo, git, base, head, audit } = candidate(t);
  git('tag', 'main', head);
  git('update-ref', 'refs/pull/7/merge', head);
  const unlanded = audit('main');
  assert.equal(unlanded.trunk_head, base);
  assert.equal(unlanded.merged_into_trunk, false);
  for (const trunk of ['HEAD', 'refs/tags/main', 'refs/pull/7/merge', 'candidate~0']) {
    assert.equal(checkTrunkDrift(repo, head, trunk).ok, false, trunk);
    assert.equal(audit(trunk).ok, false, trunk);
  }
  git('update-ref', 'refs/remotes/origin/main', head);
  git('branch', 'release/test', head);
  for (const trunk of ['release/test', 'refs/heads/release/test', 'refs/remotes/origin/main']) {
    assert.equal(checkTrunkDrift(repo, head, trunk).ok, true, trunk);
    assert.equal(audit(trunk).merged_into_trunk, true, trunk);
  }
});

test('E32: audit verifies the exact commit, never a moving ref or peeled tag object', (t) => {
  const { git, head, audit } = candidate(t);
  git('checkout', 'main');
  git('merge', '--ff-only', 'candidate');
  git('tag', '-a', 'annotated', '-m', 'not a commit object', head);
  assert.equal(audit('main').ok, true);
  for (const ref of ['main', 'HEAD', head.slice(0, 10), git('rev-parse', 'refs/tags/annotated')]) {
    assert.equal(audit('main', ref).ok, false, ref);
  }
});

test('E07: non-commit artifacts cannot authorize Git shipping or audit by copying the SHA', (t) => {
  const { repo, git } = candidate(t);
  fs.writeFileSync(path.join(repo, 'verify.mjs'), `import assert from 'node:assert/strict';
import fs from 'node:fs';
assert.equal(fs.readFileSync('change', 'utf8').trim(), 'candidate');
`);
  git('add', 'verify.mjs');
  git('commit', '-m', 'test: verify the candidate');
  git('checkout', 'main');
  git('merge', '--ff-only', 'candidate');
  const head = gitHeadSha(repo);
  const contract = buildContractFixture({
    endpoint: 'merge-ready', verification: { strategy: 'node', driver: 'verify.mjs' },
  });
  const verified = runVerifier({
    repoDir: repo, contract, driverPath: 'verify.mjs', outPath: path.join(repo, '.stackpowers', 'receipt.json'),
  });
  assert.equal(verified.verdict, 'PASS', verified.error);
  assert.equal(verified.receipt.artifact.kind, 'git-commit');
  assert.equal(verified.receipt.artifact.identity, head);
  assert.match(verified.receipt.artifact.tree_sha || '', /^[0-9a-f]{40}$/);
  const opts = { repoDir: repo, contract, mergeSha: head, ciData: { status: 'pass', checks: ['unit'], head_sha: head } };
  for (const check of [checkIntegration, postMergeAudit]) {
    const control = check({ ...opts, receipt: verified.receipt });
    assert.equal(control.ok, true, JSON.stringify(control.blockers));
    for (const kind of ['fixture', 'pr', 'build']) {
      const receipt = { ...verified.receipt, artifact: { kind, identity: head } };
      const result = check({ ...opts, receipt });
      assert.equal(result.ok, false, check.name + ': ' + kind);
      assert.match(result.blockers.join(' '), /git-commit/);
    }
  }
});
}
