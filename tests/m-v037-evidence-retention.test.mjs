import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  buildRunReceiptRelPath,
  execSwarmTask,
  mergeSwarm,
  retainWorkerEvidence,
  runSwarm,
} from '../tools/lib/swarm-runner.mjs';
import { reconcileGraph } from '../tools/lib/task-graph.mjs';
import { postMergeAudit } from '../tools/lib/integration.mjs';
import {
  containsRawCredentials,
  copyFileAtomicExclSync,
  isCredentialArtifactPath,
} from '../tools/lib/store-lock.mjs';

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
  }).trim();
}

function makeThreeSliceFixture(t, { graphId = 'p037-three-slice', cleanupWorktreeOnMerge = true } = {}) {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v037-p-'));
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  const repoDir = path.join(baseTmp, 'repo');
  const wtRoot = path.join(baseTmp, 'worktrees');
  const userProfilePath = path.join(baseTmp, 'user-profiles.json');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });

  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'dev@local');
  git(repoDir, 'config', 'user.name', 'dev');
  git(repoDir, 'config', 'commit.gpgsign', 'false');

  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'p037-fixture', type: 'module' }, null, 2));
  fs.writeFileSync(path.join(repoDir, 'src', 'a.mjs'), 'export const a = 0;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'b.mjs'), 'export const b = 0;\n');
  fs.writeFileSync(path.join(repoDir, 'src', 'c.mjs'), 'export const c = 0;\n');
  fs.writeFileSync(
    path.join(repoDir, 'test', 'check.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { a } from '../src/a.mjs';",
      "import { b } from '../src/b.mjs';",
      "import { c } from '../src/c.mjs';",
      'const target = process.argv[2];',
      "if (target === 'a') assert.equal(a, 1);",
      "if (target === 'b') assert.equal(b, 2);",
      "if (target === 'c') assert.equal(c, 3);",
      "const relArt = `.stackpowers/runs/extra/${target}/report.txt`;",
      'fs.mkdirSync(path.dirname(relArt), { recursive: true });',
      'fs.writeFileSync(relArt, `verified-${target}\\n`);',
      'console.log(JSON.stringify({ verdict: "PASS", artifacts: [relArt] }));',
      '',
    ].join('\n'),
  );
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'init');

  const contract = {
    id: `${graphId}-contract`,
    revision: 1,
    intent: 'Update a, b, c with durable retained proof',
    goal: 'Update a=1, b=2, c=3 and preserve proof across worktree cleanup',
    non_goals: ['No extra deps'],
    invariants: ['Keep exports clean'],
    acceptance: ['node test/check.mjs a|b|c exits 0'],
    verification: { strategy: 'real-node-check', independent_required: true, require_ci: false },
    scope: { allowed_paths: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'] },
    endpoint: 'merged',
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, owner: 'orchestrator' },
    budget: { max_retries: 1, stop_on_blocked: true },
  };
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));

  const graph = {
    graph_id: graphId,
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'slice-a',
        title: 'Set a = 1',
        state: 'READY',
        owner: null,
        branch: 'sp/slice-a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/a.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', 'a'] },
      },
      {
        id: 'slice-b',
        title: 'Set b = 2',
        state: 'READY',
        owner: null,
        branch: 'sp/slice-b',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/b.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', 'b'] },
      },
      {
        id: 'slice-c',
        title: 'Set c = 3',
        state: 'PENDING',
        owner: null,
        branch: 'sp/slice-c',
        worktree: null,
        depends_on: ['slice-a', 'slice-b'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
        allowed_paths: ['src/c.mjs'],
        verify_spec: { command: 'node', args: ['test/check.mjs', 'c'] },
      },
    ],
  };
  const graphPath = path.join(repoDir, '.stackpowers', 'task-graph.json');
  fs.writeFileSync(graphPath, JSON.stringify(graph, null, 2));

  fs.writeFileSync(
    userProfilePath,
    JSON.stringify({
      schema_version: 1,
      defaults: { cleanup_worktree_on_merge: cleanupWorktreeOnMerge },
      security_ceilings: { allowed_harnesses: ['mock'], max_turns_cap: 30, timeout_sec_cap: 120, enforce_read_only: true },
      actors: {
        worker_mock: { harness: 'mock', model: 'mock-w', read_only: false },
        reviewer_mock: { harness: 'mock', model: 'mock-r', read_only: true },
      },
      routes: {
        'worker-owner': { T1: 'worker_mock', T2: 'worker_mock' },
        reviewer: { T3: 'reviewer_mock', T4: 'reviewer_mock' },
      },
      fallback_chains: { worker_mock: [], reviewer_mock: [] },
    }),
  );

  const mockHandler = async ({ actor, cwd }) => {
    if (actor.read_only) {
      return { status: 'ok', final_message: '```json\n{"verdict":"PASS","blockers":[],"summary":"Looks good"}\n```' };
    }
    const name = path.basename(cwd);
    if (name === 'slice-a') fs.writeFileSync(path.join(cwd, 'src', 'a.mjs'), 'export const a = 1;\n');
    if (name === 'slice-b') fs.writeFileSync(path.join(cwd, 'src', 'b.mjs'), 'export const b = 2;\n');
    if (name === 'slice-c') fs.writeFileSync(path.join(cwd, 'src', 'c.mjs'), 'export const c = 3;\n');
    git(cwd, 'add', 'src');
    git(cwd, 'commit', '-q', '-m', `feat: ${name}`);
    return { status: 'ok', final_message: `done ${name}` };
  };

  return { baseTmp, repoDir, wtRoot, graphPath, userProfilePath, contract, mockHandler };
}

test('P (08/E07/E31): 3-slice merge + worktree cleanup + restart + reconcile preserves distinct graph/task/attempt proof and blocks when artifact disappears', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, contract, mockHandler } = makeThreeSliceFixture(t);

  const runRes = await runSwarm({
    repoDir,
    graphPath,
    userProfilePath,
    worktreeRoot: wtRoot,
    maxConcurrency: 2,
    noPilot: true,
    mockHandler,
  });
  assert.equal(runRes.ok, true, JSON.stringify(runRes));

  const preMergeGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const worktreesBefore = preMergeGraph.nodes.map((n) => n.worktree);
  assert.equal(worktreesBefore.every((w) => w && fs.existsSync(w)), true);

  // Verify distinct graph/task/attempt run-store paths on every slice
  const receiptPaths = new Set();
  for (const node of preMergeGraph.nodes) {
    assert.match(node.evidence_ref, /^\.stackpowers\/runs\/p037-three-slice-[a-f0-9]{8}\/slice-[abc]\/a1-[a-f0-9]+\/receipt\.json$/);
    receiptPaths.add(node.evidence_ref);
  }
  assert.equal(receiptPaths.size, 3);

  const mergeRes = mergeSwarm({
    repoDir,
    graphPath,
    authority: 'merged',
    userProfilePath,
  });
  assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes));
  assert.equal(mergeRes.merged_count, 3);
  assert.equal(mergeRes.stack_landed, true);

  // Remove the entire external worktree root to prove zero reliance on old worktrees after restart
  for (const wt of worktreesBefore) {
    assert.equal(fs.existsSync(wt), false, `Worktree should have been cleaned: ${wt}`);
  }
  fs.rmSync(wtRoot, { recursive: true, force: true });

  // Simulate fresh session restart: load only durable on-disk graph & run store
  const persistedGraph = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(persistedGraph.nodes.every((n) => n.state === 'MERGED' && n.worktree === null), true);

  const rec = reconcileGraph(persistedGraph, { repoDir });
  assert.equal(rec.reconciled, true, JSON.stringify(rec.drifts));

  for (const node of persistedGraph.nodes) {
    const absReceipt = path.resolve(repoDir, node.evidence_ref);
    assert.equal(fs.existsSync(absReceipt), true, `Missing retained receipt: ${node.evidence_ref}`);
    const receipt = JSON.parse(fs.readFileSync(absReceipt, 'utf8'));
    assert.equal(receipt.artifacts.length, 2);
    for (const art of receipt.artifacts) {
      assert.equal(fs.existsSync(path.resolve(repoDir, art)), true, `Missing retained artifact: ${art}`);
    }
    const audit = postMergeAudit({
      repoDir,
      trunk: 'main',
      mergeSha: node.merged_sha,
      receipt,
      contract,
      owner: node.owner,
      ownerHistory: node.owner_history,
    });
    assert.equal(audit.ok, true, JSON.stringify(audit));
  }

  // Removing a required retained artifact preserves historical MERGED state but blocks every clean success report
  const sliceB = persistedGraph.nodes.find((n) => n.id === 'slice-b');
  const sliceBReceipt = JSON.parse(fs.readFileSync(path.resolve(repoDir, sliceB.evidence_ref), 'utf8'));
  const requiredArtifact = path.resolve(repoDir, sliceBReceipt.artifacts[1]);
  fs.rmSync(requiredArtifact);

  const recMissing = reconcileGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir });
  assert.equal(recMissing.reconciled, false);
  assert.ok(recMissing.drifts.some((d) => d.id === 'slice-b' && d.code === 'EVIDENCE_INVALID'));
  assert.equal(JSON.parse(fs.readFileSync(graphPath, 'utf8')).nodes.find((n) => n.id === 'slice-b').state, 'MERGED');

  const auditMissing = postMergeAudit({
    repoDir,
    trunk: 'main',
    mergeSha: sliceB.merged_sha,
    receiptPath: sliceB.evidence_ref,
    contract,
    owner: sliceB.owner,
    ownerHistory: sliceB.owner_history,
  });
  assert.equal(auditMissing.ok, false);

  const dryAfterMissing = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(dryAfterMissing.ok, false);
  assert.equal(dryAfterMissing.code, 'MERGED_EVIDENCE_INVALID');
});

test('P (08): distinct graph/task/attempt identities never collide across graphs', () => {
  const g1 = buildRunReceiptRelPath('graph-alpha', 'slice-a', 1, 'dsp-slice-a-a1-deadbeef');
  const g2 = buildRunReceiptRelPath('graph-beta', 'slice-a', 1, 'dsp-slice-a-a1-deadbeef');
  const g3 = buildRunReceiptRelPath('graph/alpha', 'slice-a', 1, 'dsp-slice-a-a1-deadbeef');
  const a2 = buildRunReceiptRelPath('graph-alpha', 'slice-a', 2, 'dsp-slice-a-a2-deadbeef');
  assert.equal(new Set([g1, g2, g3, a2]).size, 4);
});

test('P (08): interrupted atomic copy retains original, leaves no partial destination, and retries cleanly', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeThreeSliceFixture(t, { graphId: 'p037-interrupt' });

  // Complete slice-a only
  const wA = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-a',
    role: 'worker-owner',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(wA.ok, true, JSON.stringify(wA));
  const rA = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-a',
    role: 'reviewer',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(rA.ok, true, JSON.stringify(rA));

  // Keep graph to slice-a so mergeSwarm can merge slice-a alone
  const g = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  g.nodes = [g.nodes[0]];
  fs.writeFileSync(graphPath, JSON.stringify(g, null, 2));
  const nodeA = g.nodes[0];
  const origProofBytes = fs.readFileSync(path.resolve(nodeA.worktree, nodeA.evidence_ref));
  const mainBefore = git(repoDir, 'rev-parse', 'main');

  // Interrupt right after temp file is written for receipt.json (before linking to destination)
  let interruptedTmp = null;
  const interrupted = mergeSwarm({
    repoDir,
    graphPath,
    authority: 'merged',
    userProfilePath,
    onRetentionTempWritten: ({ ref, tmpPath }) => {
      if (ref === nodeA.evidence_ref) {
        interruptedTmp = tmpPath;
        throw new Error('Simulated crash during evidence transfer');
      }
    },
  });
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.code, 'EVIDENCE_RETENTION_FAILED');
  assert.ok(interruptedTmp);
  assert.equal(fs.existsSync(interruptedTmp), false, 'Temp staging file must be cleaned up on failure');
  assert.equal(fs.existsSync(path.resolve(repoDir, nodeA.evidence_ref)), false, 'Destination receipt must not exist as partial file');
  assert.equal(git(repoDir, 'rev-parse', 'main'), mainBefore, 'Git target must remain untouched');
  assert.equal(fs.existsSync(nodeA.worktree), true, 'Source worktree must stay recoverable');
  assert.deepEqual(fs.readFileSync(path.resolve(nodeA.worktree, nodeA.evidence_ref)), origProofBytes);

  // Resume cleanly without conflict
  const resumed = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(reconcileGraph(JSON.parse(fs.readFileSync(graphPath, 'utf8')), { repoDir }).reconciled, true);

  // Direct helper unit check: copyFileAtomicExclSync rejects conflicting bytes without overwriting
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-copy-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const src = path.join(scratch, 'src.txt');
  const dst = path.join(scratch, 'dst.txt');
  fs.writeFileSync(src, 'payload-A');
  fs.writeFileSync(dst, 'payload-B');
  assert.throws(() => copyFileAtomicExclSync(src, dst), (err) => err?.code === 'EVIDENCE_CONFLICT');
  assert.equal(fs.readFileSync(dst, 'utf8'), 'payload-B');
});

test('P (08): credential filenames and raw secret payloads are excluded while Windows/POSIX home paths in verify.log remain allowed', async (t) => {
  // Home paths must NOT trip raw credential detector (verify.log records cwd=C:\Users\...)
  assert.equal(containsRawCredentials('cwd=C:\\Users\\alice\\AppData\\Local\\Temp\\wt\nverdict=PASS\n'), false);
  assert.equal(containsRawCredentials('cwd=/Users/alice/tmp/wt\nverdict=PASS\n'), false);
  assert.equal(containsRawCredentials('token=sk-proj-1234567890abcdef123456'), true);
  assert.equal(containsRawCredentials('ghp_1234567890abcdef1234'), true);
  assert.equal(containsRawCredentials('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload12345678.sig12345678'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/.env'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/prod.key'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/credentials.json'), true);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/verify.log'), false);
  assert.equal(isCredentialArtifactPath('.stackpowers/runs/.env.example'), false);

  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeThreeSliceFixture(t, { graphId: 'p037-creds' });
  const wA = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-a',
    role: 'worker-owner',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(wA.ok, true);
  const rA = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-a',
    role: 'reviewer',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(rA.ok, true);

  const g = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  g.nodes = [g.nodes[0]];
  fs.writeFileSync(graphPath, JSON.stringify(g, null, 2));
  const nodeA = g.nodes[0];
  const headA = git(repoDir, 'rev-parse', nodeA.branch);

  // Case 1: secret payload inside existing artifact
  const receiptFile = path.resolve(nodeA.worktree, nodeA.evidence_ref);
  const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
  const reportFile = path.resolve(nodeA.worktree, receipt.artifacts[1]);
  const origReport = fs.readFileSync(reportFile, 'utf8');
  fs.writeFileSync(reportFile, 'api_key=sk-ant-secretvalue1234567890\n');

  assert.throws(
    () => retainWorkerEvidence(repoDir, nodeA, headA),
    (err) => err?.code === 'EVIDENCE_CREDENTIAL_REJECTED',
  );
  const dryCred = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(dryCred.ok, false);
  assert.equal(dryCred.code, 'EVIDENCE_CREDENTIAL_REJECTED');
  assert.equal(fs.existsSync(path.resolve(repoDir, receipt.artifacts[1])), false);

  // Case 2: credential filename (credentials.json & .env) referenced in receipt.artifacts
  fs.writeFileSync(reportFile, origReport);
  const credRel = '.stackpowers/runs/credentials.json';
  fs.writeFileSync(path.resolve(nodeA.worktree, credRel), JSON.stringify({ note: 'cred file' }));
  receipt.artifacts.push(credRel);
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));

  const mergeCred = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(mergeCred.ok, false);
  assert.equal(mergeCred.code, 'EVIDENCE_CREDENTIAL_REJECTED');
  assert.equal(fs.existsSync(path.resolve(repoDir, credRel)), false);
  assert.equal(fs.existsSync(nodeA.worktree), true);

  // Also confirm .env artifact is rejected directly by retainWorkerEvidence
  const envRel = '.stackpowers/runs/.env';
  fs.writeFileSync(path.resolve(nodeA.worktree, envRel), 'PORT=3000\n');
  receipt.artifacts[receipt.artifacts.length - 1] = envRel;
  fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
  assert.throws(
    () => retainWorkerEvidence(repoDir, nodeA, headA),
    (err) => err?.code === 'EVIDENCE_CREDENTIAL_REJECTED',
  );
  assert.equal(fs.existsSync(path.resolve(repoDir, envRel)), false);
});

test('P (08): mergeSwarm respects user profile retention policy cleanup_worktree_on_merge=false', async (t) => {
  const { repoDir, wtRoot, graphPath, userProfilePath, mockHandler } = makeThreeSliceFixture(t, {
    graphId: 'p037-retain-wt',
    cleanupWorktreeOnMerge: false,
  });
  const wA = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-a',
    role: 'worker-owner',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(wA.ok, true);
  const rA = await execSwarmTask({
    repoDir,
    graphPath,
    taskId: 'slice-a',
    role: 'reviewer',
    userProfilePath,
    worktreeRoot: wtRoot,
    mockHandler,
  });
  assert.equal(rA.ok, true);

  const g = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  g.nodes = [g.nodes[0]];
  fs.writeFileSync(graphPath, JSON.stringify(g, null, 2));
  const wtA = g.nodes[0].worktree;

  const merged = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.cleanup_worktrees, false);
  assert.equal(fs.existsSync(wtA), true, 'Worktree must be preserved when cleanup_worktree_on_merge=false');
  const after = JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  assert.equal(after.nodes[0].state, 'MERGED');
  assert.equal(after.nodes[0].worktree, wtA);
  // Retained proof MUST still exist in main repo so reconcileGraph succeeds even if worktree is removed later
  assert.equal(fs.existsSync(path.resolve(repoDir, after.nodes[0].evidence_ref)), true);
  assert.equal(reconcileGraph(after, { repoDir }).reconciled, true);

  // B4: with cleanup_worktree_on_merge=false, dry-run must NOT emit cleanup_pending and
  // an unstarted pending downstream must return NO_MERGE_CANDIDATES rather than ok=true.
  const dryNoCleanup = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath, dryRun: true });
  assert.equal(dryNoCleanup.ok, true, JSON.stringify(dryNoCleanup));
  assert.equal(dryNoCleanup.cleanup_pending, undefined);

  after.nodes.push({
    id: 'slice-next',
    title: 'Deferred downstream',
    state: 'PENDING',
    owner: null,
    branch: 'sp/slice-next',
    worktree: null,
    depends_on: ['slice-a'],
    input_dependencies: ['slice-a'],
    contract_ref: '.stackpowers/contract.json',
    evidence_ref: null,
    invalidated_by: [],
    allowed_paths: ['src/b.mjs'],
    verify_spec: { command: 'node', args: ['test/check.mjs', 'b'] },
  });
  fs.writeFileSync(graphPath, JSON.stringify(after, null, 2));

  const noCandidates = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath });
  assert.equal(noCandidates.ok, false);
  assert.equal(noCandidates.exitCode, 2);
  assert.equal(noCandidates.code, 'NO_MERGE_CANDIDATES');
  assert.equal(fs.existsSync(wtA), true);

  // B4: explicit corrupt/invalid profilePath must fail closed without defaulting cleanupWorktrees=true
  const badProfile = path.join(path.dirname(userProfilePath), 'broken-profile.json');
  fs.writeFileSync(badProfile, '{not-valid-json');
  const failClosed = mergeSwarm({ repoDir, graphPath, authority: 'merged', userProfilePath: badProfile });
  assert.equal(failClosed.ok, false);
  assert.equal(fs.existsSync(wtA), true, 'Broken explicit profile must fail closed without deleting worktree');
});
