import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isActiveContractFileRel,
  isAllowedAgentStateWriteRel,
  checkE33ContractTamper,
  checkE33StateTamper,
} from '../hooks/lib/path-policy.mjs';
import { canonicalizePath, insideRoot, resolveTargetWorktreeRoot } from '../hooks/lib/worktree-ctx.mjs';
import {
  computeExecutionWitness,
  verifyExecutionWitness,
  matchesDeclaredBlockedDriver,
} from '../tools/lib/witness.mjs';
import { runVerifier, runVerifierAsync } from '../tools/lib/verifier/execution.mjs';
import { persistBlockedReceipt } from '../tools/lib/verifier/finalize.mjs';
import { closeContract } from '../tools/lib/contract/lifecycle.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { contractIntentDigest } from '../tools/lib/contract/identity.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v113-slice1a-test',
    revision: 1,
    intent: 'Verify Slice 1A state plane, execution witness, and anti-fake-blocked guards.',
    goal: 'Enforce closed state plane and execution witness integrity.',
    non_goals: ['No unrelated changes'],
    invariants: ['Keep zero runtime dependencies'],
    acceptance: ['All Slice 1A tests pass'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
    scope: { allowed_paths: ['src/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    budget: { max_retries: 2, stop_on_blocked: true },
    active: true,
    ...overrides,
  };
  return { ...base, intent_digest: contractIntentDigest(base.intent) };
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function runStateTamperCheck({ repoRoot, contract, writeTargets = [], fileRefs = [], isAuthorizedSpMcpWrite = false }) {
  return checkE33StateTamper({
    writeTargets,
    fileRefs,
    repoRoot,
    contract,
    host: 'claude',
    eventName: 'PreToolUse',
    mode: 'block',
    insideRoot,
    canonicalizePath,
    resolveTargetWorktreeRoot,
    isAuthorizedSpMcpWrite,
  });
}

function isBlockedVerdict(verdict, codePattern) {
  if (!verdict) return false;
  const text = JSON.stringify(verdict);
  return codePattern.test(text);
}

// ============================================================================
// 1. Schema: optional execution_witness (never added to required[])
// ============================================================================

test('Schema: evidence-receipt.schema.json adds optional execution_witness without mutating required[]', () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'schemas', 'evidence-receipt.schema.json'), 'utf8'),
  );
  assert.equal(schema.required.includes('execution_witness'), false);
  assert.equal(schema.required.length, 14);
  assert.deepEqual(schema.properties.execution_witness, {
    description: 'SHA-256 execution witness computed by sp verify run over canonical receipt fields.',
    type: 'string',
    pattern: '^sha256:[a-f0-9]{64}$',
  });
});

// ============================================================================
// 2. State-Plane Fence (hooks/lib/path-policy.mjs)
// ============================================================================

test('State-Plane Fence: isAllowedAgentStateWriteRel allows only deferred-work.md, design.md, plan.json on writable contracts', () => {
  const writable = makeContract();
  const readOnly = makeContract({
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });

  for (const rel of ['.stackpowers/deferred-work.md', '.stackpowers/design.md', '.stackpowers/plan.json', '.stackpowers\\plan.json']) {
    assert.equal(isAllowedAgentStateWriteRel(rel, writable), true, `Expected ${rel} allowed on writable contract`);
    assert.equal(isAllowedAgentStateWriteRel(rel, readOnly), false, `Expected ${rel} denied on read-only contract`);
    assert.equal(isAllowedAgentStateWriteRel(rel, null), false, `Expected ${rel} denied without contract`);
  }

  for (const blocked of [
    '.stackpowers',
    '.stackpowers/contract.json',
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/task-graph.json',
    '.stackpowers/feature-map.json',
    '.stackpowers/invariants.json',
    '.stackpowers/runs/r1/receipt.json',
    '.stackpowers/runs/r1/trace.jsonl',
    'src/app.mjs',
  ]) {
    assert.equal(isAllowedAgentStateWriteRel(blocked, writable), false, `Expected ${blocked} not agent-writable`);
  }
});

test('State-Plane Fence: checkE33StateTamper enforces CONTRACT_TAMPER vs STATE_TAMPER and preserves authorized SP CLI/MCP writes', (t) => {
  const repo = initGitRepo(t, 'sp-v113-state-fence-');
  const writable = makeContract();
  const readOnly = makeContract({
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  });

  // Backwards-compatible exports still work
  assert.equal(isActiveContractFileRel('.stackpowers/contract.json'), true);
  assert.equal(isActiveContractFileRel('.stackpowers'), true);
  assert.ok(
    isBlockedVerdict(
      checkE33ContractTamper({
        writeTargets: [path.join(repo, '.stackpowers', 'contract.json')],
        fileRefs: [],
        repoRoot: repo,
        contract: writable,
        host: 'claude',
        eventName: 'PreToolUse',
        mode: 'block',
        insideRoot,
        canonicalizePath,
        resolveTargetWorktreeRoot,
      }),
      /E33 \(CONTRACT_TAMPER\)/,
    ),
  );

  // 1. Contract & .stackpowers root ALWAYS trigger E33 (CONTRACT_TAMPER), even with isAuthorizedSpMcpWrite or spAuthorized
  for (const target of [path.join(repo, '.stackpowers', 'contract.json'), path.join(repo, '.stackpowers')]) {
    const rawBlock = runStateTamperCheck({ repoRoot: repo, contract: writable, writeTargets: [target] });
    assert.ok(isBlockedVerdict(rawBlock, /E33 \(CONTRACT_TAMPER\)/), `Expected CONTRACT_TAMPER for ${target}`);

    const mcpBlock = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      writeTargets: [target],
      isAuthorizedSpMcpWrite: true,
    });
    assert.ok(isBlockedVerdict(mcpBlock, /E33 \(CONTRACT_TAMPER\)/), `MCP must still get CONTRACT_TAMPER for ${target}`);

    const cliBlock = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: target, write: true, spAuthorized: true }],
    });
    assert.ok(isBlockedVerdict(cliBlock, /E33 \(CONTRACT_TAMPER\)/), `SP CLI must still get CONTRACT_TAMPER for ${target}`);
  }

  // 2. Allowed agent state files pass on writable contract, blocked on read-only
  for (const rel of ['deferred-work.md', 'design.md', 'plan.json']) {
    const abs = path.join(repo, '.stackpowers', rel);
    assert.equal(runStateTamperCheck({ repoRoot: repo, contract: writable, writeTargets: [abs] }), null);
    const roVerdict = runStateTamperCheck({ repoRoot: repo, contract: readOnly, writeTargets: [abs] });
    assert.ok(isBlockedVerdict(roVerdict, /E33 \(STATE_TAMPER\)/), `Read-only contract must block ${rel}`);
  }

  // 3. Control-plane files blocked on raw write tools, shell redirects, inline scripts, and spBlockedKind
  const protectedStateFiles = [
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/task-graph.json',
    '.stackpowers/feature-map.json',
    '.stackpowers/invariants.json',
    '.stackpowers/runs/attempt-1/receipt.json',
  ];
  for (const rel of protectedStateFiles) {
    const abs = path.join(repo, rel);
    const toolBlock = runStateTamperCheck({ repoRoot: repo, contract: writable, writeTargets: [abs] });
    assert.ok(isBlockedVerdict(toolBlock, /E33 \(STATE_TAMPER\)/), `Write tool must get STATE_TAMPER for ${rel}`);

    const shellBlock = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: abs, write: true, destructive: false }],
    });
    assert.ok(isBlockedVerdict(shellBlock, /E33 \(STATE_TAMPER\)/), `Raw shell write must get STATE_TAMPER for ${rel}`);

    // Read-only fileRef is allowed
    const shellRead = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: abs, write: false, destructive: false }],
    });
    assert.equal(shellRead, null, `Read ref to ${rel} must be allowed`);
  }

  // spBlockedKind (e.g. sp evidence create) is NEVER authorized even if spAuthorized is set
  const blockedSpKind = runStateTamperCheck({
    repoRoot: repo,
    contract: writable,
    fileRefs: [{ path: path.join(repo, '.stackpowers', 'receipt.json'), write: true, spAuthorized: true, spBlockedKind: 'evidence-create' }],
  });
  assert.ok(isBlockedVerdict(blockedSpKind, /E33 \(STATE_TAMPER\)/));

  // 4. Authorized SP MCP writes allow receipt.json, checkpoint.json, checkpoint.md, runs/**, but still block task-graph/invariants
  for (const rel of [
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/checkpoint.md',
    '.stackpowers/runs/attempt-1/receipt.json',
  ]) {
    const res = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      writeTargets: [path.join(repo, rel)],
      isAuthorizedSpMcpWrite: true,
    });
    assert.equal(res, null, `Authorized SP MCP write must allow ${rel}`);
  }
  const mcpBadState = runStateTamperCheck({
    repoRoot: repo,
    contract: writable,
    writeTargets: [path.join(repo, '.stackpowers', 'invariants.json')],
    isAuthorizedSpMcpWrite: true,
  });
  assert.ok(isBlockedVerdict(mcpBadState, /E33 \(STATE_TAMPER\)/));

  // 5. Authorized SP CLI fileRefs allow legitimate state writes (without spBlockedKind)
  for (const rel of ['.stackpowers/receipt.json', '.stackpowers/checkpoint.json', '.stackpowers/task-graph.json', '.stackpowers/runs/r1/receipt.json']) {
    const res = runStateTamperCheck({
      repoRoot: repo,
      contract: writable,
      fileRefs: [{ path: path.join(repo, rel), write: true, spAuthorized: true }],
    });
    assert.equal(res, null, `Authorized SP CLI write must allow ${rel}`);
  }
});

// ============================================================================
// 3. Execution Witness (tools/lib/witness.mjs & tools/lib/verifier/finalize.mjs)
// ============================================================================

test('Witness: computeExecutionWitness and verifyExecutionWitness match canonical SHA-256 formula and detect tampering', () => {
  const sample = {
    contract_id: 'c-113',
    contract_revision: 2,
    artifact: { kind: 'git-commit', identity: 'abc123def456' },
    command: 'node verify/ok.mjs',
    exit_status: 0,
    blob_sha256: 'a'.repeat(64),
  };
  const expectedPayload = ['c-113', '2', 'abc123def456', 'node verify/ok.mjs', '0', 'a'.repeat(64)].join('|');
  const expectedHash = `sha256:${crypto.createHash('sha256').update(expectedPayload, 'utf8').digest('hex')}`;

  assert.equal(computeExecutionWitness(sample), expectedHash);

  const missing = verifyExecutionWitness(sample);
  assert.deepEqual(missing, { present: false, valid: false, expected: expectedHash, actual: null });

  const valid = verifyExecutionWitness({ ...sample, execution_witness: expectedHash });
  assert.deepEqual(valid, { present: true, valid: true, expected: expectedHash, actual: expectedHash });

  const tampered = verifyExecutionWitness({ ...sample, exit_status: 1, execution_witness: expectedHash });
  assert.equal(tampered.present, true);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.actual, expectedHash);
  assert.notEqual(tampered.expected, expectedHash);
});

test('Witness: runVerifier and persistBlockedReceipt both attach valid execution_witness', (t) => {
  const repo = initGitRepo(t, 'sp-v113-witness-run-', {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  const contract = makeContract({ verification: { strategy: 'driver', driver: 'verify/ok.mjs' } });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  // 1. Positive PASS run via runVerifier
  const outPass = path.join(repo, '.stackpowers', 'receipt.json');
  const passRes = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/ok.mjs',
    outPath: outPass,
  });
  assert.equal(passRes.verdict, 'PASS', JSON.stringify(passRes));
  assert.match(passRes.receipt.execution_witness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness(passRes.receipt).valid, true);
  const diskPass = JSON.parse(fs.readFileSync(outPass, 'utf8'));
  assert.equal(diskPass.execution_witness, passRes.receipt.execution_witness);
  assert.equal(verifyExecutionWitness(diskPass).valid, true);

  // 2. PASS -> FAIL receipt validation fallback recomputes witness after exit_status changes 0 -> 1
  const outBadArtifact = path.join(repo, '.stackpowers', 'runs', 'bad-art', 'receipt.json');
  fs.writeFileSync(
    path.join(repo, 'verify', 'missing-art.mjs'),
    'console.log(JSON.stringify({ verdict: "PASS", artifacts: ["does-not-exist.log"] }));\n',
    'utf8',
  );
  const fallbackRes = runVerifier({
    repoDir: repo,
    contract: makeContract({ verification: { strategy: 'driver', driver: 'verify/missing-art.mjs' } }),
    contractPath,
    driverPath: 'verify/missing-art.mjs',
    outPath: outBadArtifact,
  });
  assert.equal(fallbackRes.verdict, 'FAIL');
  assert.equal(fallbackRes.receipt.exit_status, 1);
  assert.equal(verifyExecutionWitness(fallbackRes.receipt).valid, true);

  // 3. persistBlockedReceipt attaches valid execution_witness
  const outBlocked = path.join(repo, '.stackpowers', 'runs', 'blocked', 'receipt.json');
  const persisted = persistBlockedReceipt({
    outPath: outBlocked,
    resolvedRepo: repo,
    contract,
    contractPath,
    absDriver: path.join(repo, 'verify', 'ok.mjs'),
    effectiveDriverArg: 'verify/ok.mjs',
    runtime: 'node',
    code: 'E10_RUNTIME_UNAVAILABLE',
    error: 'simulated block',
  });
  assert.ok(persisted?.receipt);
  assert.match(persisted.receipt.execution_witness, /^sha256:[a-f0-9]{64}$/);
  assert.equal(verifyExecutionWitness(persisted.receipt).valid, true);
  const diskBlocked = JSON.parse(fs.readFileSync(outBlocked, 'utf8'));
  assert.equal(verifyExecutionWitness(diskBlocked).valid, true);
});

test('Witness: matchesDeclaredBlockedDriver handles python/python3/py, go run/go, deno bare polyglot, single-file, and surfaces[]', (t) => {
  const repo = initGitRepo(t, 'sp-v113-matcher-');

  // python / python3 / py equivalence
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python verify/check.py', verifier: { path: 'verify/check.py' } },
      makeContract({ verification: { strategy: 'driver', driver: 'python3 verify/check.py' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python verify/check.py', verifier: { path: 'verify/check.py' } },
      makeContract({ verification: { strategy: 'driver', driver: 'py verify/check.py' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python3 -m pytest -q' },
      makeContract({ verification: { strategy: 'driver', driver: 'python -m pytest -q' } }),
      repo,
    ),
    true,
  );

  // go run / go equivalence
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'go verify/check.go', verifier: { path: 'verify/check.go' } },
      makeContract({ verification: { strategy: 'driver', driver: 'go run verify/check.go' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'go run verify/check.go', verifier: { path: 'verify/check.go' } },
      makeContract({ verification: { strategy: 'driver', driver: 'go run verify/check.go' } }),
      repo,
    ),
    true,
  );
  // go test must NOT match go run
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'go test ./...' },
      makeContract({ verification: { strategy: 'driver', driver: 'go run verify/check.go' } }),
      repo,
    ),
    false,
  );

  // deno bare polyglot
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'deno' },
      makeContract({ verification: { strategy: 'driver', driver: 'deno' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'node verify/evil.mjs' },
      makeContract({ verification: { strategy: 'driver', driver: 'deno' } }),
      repo,
    ),
    false,
  );

  // single-file driver
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'node verify/ok.mjs', verifier: { path: 'verify/ok.mjs' } },
      makeContract({ verification: { strategy: 'driver', driver: 'verify/ok.mjs' } }),
      repo,
    ),
    true,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'node verify/other.mjs', verifier: { path: 'verify/other.mjs' } },
      makeContract({ verification: { strategy: 'driver', driver: 'verify/ok.mjs' } }),
      repo,
    ),
    false,
  );

  // contract.verification.surfaces[]
  const surfaceContractObj = makeContract({
    verification: {
      strategy: 'surfaces',
      surfaces: [
        { id: 'unit', driver: 'node --test tests/unit.test.mjs', properties: ['p-unit'] },
        { id: 'py-check', driver: 'python3 verify/check.py', properties: ['p-py'] },
      ],
    },
  });
  assert.equal(
    matchesDeclaredBlockedDriver(
      { surface_id: 'py-check', command: 'python verify/check.py', verifier: { path: 'verify/check.py' } },
      surfaceContractObj,
      repo,
    ),
    true,
  );
  // Undeclared or missing surface_id must be rejected when surfaces[] is declared
  assert.equal(
    matchesDeclaredBlockedDriver(
      { surface_id: 'bogus-surface', command: 'python verify/check.py' },
      surfaceContractObj,
      repo,
    ),
    false,
  );
  assert.equal(
    matchesDeclaredBlockedDriver(
      { command: 'python verify/check.py' },
      surfaceContractObj,
      repo,
    ),
    false,
  );
});

// ============================================================================
// 4. Anti-Fake-BLOCKED Guard (VDX4-FORGERY-1)
// ============================================================================

test('VDX4-FORGERY-1: undeclared --doctor (missing or failing) refuses to persist BLOCKED receipt in sync & async runners', async (t) => {
  const repo = initGitRepo(t, 'sp-v113-doctor-guard-', {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
    'verify/fake-doctor.mjs': 'console.error("fake outage"); process.exit(1);\n',
    'verify/declared-doctor.mjs': 'console.error("real outage"); process.exit(1);\n',
  });
  const contractNoDoctor = makeContract({
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contractNoDoctor);

  // 1. Missing undeclared --doctor (prepare.mjs) -> E33_UNDECLARED_DOCTOR, no receipt written
  const outMissing = path.join(repo, '.stackpowers', 'runs', 'doc-missing', 'receipt.json');
  const resMissing = runVerifier({
    repoDir: repo,
    contract: contractNoDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/does-not-exist.mjs',
    outPath: outMissing,
  });
  assert.equal(resMissing.verdict, 'BLOCKED');
  assert.equal(resMissing.exitCode, 2);
  assert.equal(resMissing.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(resMissing.receipt_path, null);
  assert.equal(fs.existsSync(outMissing), false);

  // 2. Failing undeclared --doctor (execution.mjs sync) -> E33_UNDECLARED_DOCTOR, no receipt written
  const outFailSync = path.join(repo, '.stackpowers', 'runs', 'doc-fail-sync', 'receipt.json');
  const resFailSync = runVerifier({
    repoDir: repo,
    contract: contractNoDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/fake-doctor.mjs',
    outPath: outFailSync,
  });
  assert.equal(resFailSync.verdict, 'BLOCKED');
  assert.equal(resFailSync.exitCode, 2);
  assert.equal(resFailSync.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(resFailSync.receipt_path, null);
  assert.equal(fs.existsSync(outFailSync), false);

  // 3. Failing undeclared --doctor (execution.mjs async) -> E33_UNDECLARED_DOCTOR, no receipt written
  const outFailAsync = path.join(repo, '.stackpowers', 'runs', 'doc-fail-async', 'receipt.json');
  const resFailAsync = await runVerifierAsync({
    repoDir: repo,
    contract: contractNoDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/fake-doctor.mjs',
    outPath: outFailAsync,
  });
  assert.equal(resFailAsync.verdict, 'BLOCKED');
  assert.equal(resFailAsync.exitCode, 2);
  assert.equal(resFailAsync.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(resFailAsync.receipt_path, null);
  assert.equal(fs.existsSync(outFailAsync), false);

  // 4. Positive control: declared contract.verification.doctor DOES persist E10_DOCTOR_BLOCKED receipt
  const contractWithDoctor = makeContract({
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', doctor: 'verify/declared-doctor.mjs' },
  });
  writeJson(contractPath, contractWithDoctor);
  const outDeclared = path.join(repo, '.stackpowers', 'runs', 'doc-declared', 'receipt.json');
  const resDeclared = runVerifier({
    repoDir: repo,
    contract: contractWithDoctor,
    contractPath,
    driverPath: 'verify/ok.mjs',
    doctorPath: 'verify/declared-doctor.mjs',
    outPath: outDeclared,
  });
  assert.equal(resDeclared.verdict, 'BLOCKED');
  assert.equal(resDeclared.exitCode, 2);
  assert.equal(resDeclared.code, 'E10_DOCTOR_BLOCKED');
  assert.equal(fs.existsSync(outDeclared), true);
  assert.equal(verifyExecutionWitness(resDeclared.receipt).valid, true);
});

test('VDX4-FORGERY-1: conflicting explicit --runtime refuses to persist BLOCKED receipt with E33_RUNTIME_OVERRIDE_FORBIDDEN', (t) => {
  const repo = initGitRepo(t, 'sp-v113-runtime-guard-', {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  const contract = makeContract({
    verification: { strategy: 'driver', driver: 'verify/ok.mjs' },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  // Conflicting --runtime go on a .mjs (node) driver
  const outConflict = path.join(repo, '.stackpowers', 'runs', 'rt-conflict', 'receipt.json');
  const resConflict = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/ok.mjs',
    runtime: 'go',
    outPath: outConflict,
  });
  assert.equal(resConflict.verdict, 'BLOCKED');
  assert.equal(resConflict.exitCode, 2);
  assert.equal(resConflict.code, 'E33_RUNTIME_OVERRIDE_FORBIDDEN');
  assert.equal(resConflict.receipt_path, null);
  assert.equal(fs.existsSync(outConflict), false);

  // Conflicting --runtime cargo on polyglot driver (pytest)
  const polyContract = makeContract({
    verification: { strategy: 'driver', driver: 'pytest -q' },
  });
  writeJson(contractPath, polyContract);
  const outPoly = path.join(repo, '.stackpowers', 'runs', 'rt-poly', 'receipt.json');
  const resPoly = runVerifier({
    repoDir: repo,
    contract: polyContract,
    contractPath,
    runtime: 'cargo',
    outPath: outPoly,
  });
  assert.equal(resPoly.verdict, 'BLOCKED');
  assert.equal(resPoly.exitCode, 2);
  assert.equal(resPoly.code, 'E33_RUNTIME_OVERRIDE_FORBIDDEN');
  assert.equal(resPoly.receipt_path, null);
  assert.equal(fs.existsSync(outPoly), false);

  // Matching --runtime node on .mjs driver is allowed and passes
  writeJson(contractPath, contract);
  const outOk = path.join(repo, '.stackpowers', 'runs', 'rt-ok', 'receipt.json');
  const resOk = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/ok.mjs',
    runtime: 'node',
    outPath: outOk,
  });
  assert.equal(resOk.verdict, 'PASS', JSON.stringify(resOk));
  assert.equal(fs.existsSync(outOk), true);
});

test('VDX4-FORGERY-1: closeContract rejects BLOCKED receipt whose driver does not match declared verification.driver', (t) => {
  const repo = initGitRepo(t, 'sp-v113-close-blocked-', {
    'verify/real.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
    'verify/fake.mjs': 'process.exit(2);\n',
  });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const contract = makeContract({
    verification: { strategy: 'driver', driver: 'verify/real.mjs' },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  const logPath = path.join(repo, '.stackpowers', 'verify.log');
  fs.writeFileSync(logPath, 'blocked\n', 'utf8');

  // Forged BLOCKED receipt for a different driver (verify/fake.mjs)
  const fakeReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'fake.mjs',
    verifierPath: path.join(repo, 'verify', 'fake.mjs'),
    scenario: 'driver-verification',
    properties: ['runtime-availability'],
    command: 'node verify/fake.mjs',
    exitStatus: 2,
    expected: 'driver passes',
    observed: 'E10_RUNTIME_UNAVAILABLE: forged',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
  writeJson(receiptPath, fakeReceipt);
  assert.equal(validateReceipt(fakeReceipt, { baseDir: repo }).valid, true);

  const deniedClose = closeContract({ repoDir: repo, contractPath, receiptPath });
  assert.equal(deniedClose.ok, false, 'closeContract must reject mismatched BLOCKED receipt');
  assert.equal(deniedClose.exitCode, 2);

  // Legitimate BLOCKED receipt matching declared driver succeeds
  const realReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'real.mjs',
    verifierPath: path.join(repo, 'verify', 'real.mjs'),
    scenario: 'driver-verification',
    properties: ['runtime-availability'],
    command: 'node verify/real.mjs',
    exitStatus: 2,
    expected: 'driver passes',
    observed: 'E10_RUNTIME_UNAVAILABLE: real block',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  writeJson(receiptPath, realReceipt);
  const okClose = closeContract({ repoDir: repo, contractPath, receiptPath });
  assert.equal(okClose.ok, true, `closeContract must accept matching BLOCKED receipt: ${JSON.stringify(okClose)}`);
  assert.equal(okClose.exitCode, 0);
});

test('VDX4-FORGERY-1: surface.doctor matching, command-form runtime equivalence, and surfaces[] closeContract checks', (t) => {
  const repo = initGitRepo(t, 'sp-v113-surface-guard-', {
    'verify/unit.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
    'verify/surf-doc.mjs': 'console.error("surface db down"); process.exit(1);\n',
    'verify/other-doc.mjs': 'console.error("rogue doctor"); process.exit(1);\n',
  });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  const surf = {
    id: 'unit',
    driver: 'verify/unit.mjs',
    doctor: 'verify/surf-doc.mjs',
    properties: ['p-unit'],
  };
  const contract = makeContract({
    verification: { strategy: 'surfaces', surfaces: [surf] },
  });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  writeJson(contractPath, contract);

  // Surface with undeclared doctor -> E33_UNDECLARED_DOCTOR, no receipt
  const outBad = path.join(repo, '.stackpowers', 'runs', 's-bad', 'receipt.json');
  const badRes = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    surface: surf,
    driverPath: 'verify/unit.mjs',
    doctorPath: 'verify/other-doc.mjs',
    outPath: outBad,
  });
  assert.equal(badRes.code, 'E33_UNDECLARED_DOCTOR');
  assert.equal(badRes.receipt_path, null);
  assert.equal(fs.existsSync(outBad), false);

  // Surface with declared surface.doctor -> persists E10_DOCTOR_BLOCKED + valid execution_witness
  const outGood = path.join(repo, '.stackpowers', 'runs', 's-good', 'receipt.json');
  const goodRes = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    surface: surf,
    driverPath: 'verify/unit.mjs',
    doctorPath: 'verify/surf-doc.mjs',
    outPath: outGood,
  });
  assert.equal(goodRes.code, 'E10_DOCTOR_BLOCKED');
  assert.equal(fs.existsSync(outGood), true);
  assert.equal(verifyExecutionWitness(goodRes.receipt).valid, true);

  // Command-form runtime conflict: node verify/unit.mjs with --runtime python -> forbidden
  const cmdContract = makeContract({
    verification: { strategy: 'driver', driver: 'node verify/unit.mjs' },
  });
  const cmdConflict = runVerifier({
    repoDir: repo,
    contract: cmdContract,
    contractPath,
    driverPath: 'verify/unit.mjs',
    runtime: 'python',
    outPath: path.join(repo, '.stackpowers', 'runs', 'cmd-rt', 'receipt.json'),
  });
  assert.equal(cmdConflict.code, 'E33_RUNTIME_OVERRIDE_FORBIDDEN');
  assert.equal(cmdConflict.receipt_path, null);

  // closeContract with surfaces[]: rejects BLOCKED receipt lacking matching surface_id, accepts declared surface receipt
  const logPath = path.join(repo, '.stackpowers', 'verify.log');
  fs.writeFileSync(logPath, 'blocked\n', 'utf8');
  const noSurfaceReceipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'unit.mjs',
    verifierPath: path.join(repo, 'verify', 'unit.mjs'),
    scenario: 'driver-verification',
    properties: ['p-unit'],
    command: 'node verify/unit.mjs',
    exitStatus: 2,
    expected: 'pass',
    observed: 'blocked',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
  writeJson(receiptPath, noSurfaceReceipt);
  assert.equal(closeContract({ repoDir: repo, contractPath, receiptPath }).ok, false);

  writeJson(receiptPath, { ...noSurfaceReceipt, surface_id: 'unit' });
  assert.equal(closeContract({ repoDir: repo, contractPath, receiptPath }).ok, true);
});

