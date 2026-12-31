import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness, verifyExecutionWitness } from '../tools/lib/witness.mjs';
import { contractIntentDigest } from '../tools/lib/contract/identity.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v113-e2e-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false }).trim();
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function runSp(args, { cwd, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 60000,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v113-integration-contract',
    revision: 1,
    intent: 'End-to-end Wave 1 state fortress, witness, multi-surface, and polyglot verification.',
    goal: 'Enforce closed state plane, witness attestation, shell hardening, and multi-surface gates.',
    non_goals: ['No unrelated docs changes'],
    invariants: ['Zero runtime dependencies'],
    acceptance: ['All verification surfaces pass'],
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', independent_required: false },
    scope: { allowed_paths: ['src/**', 'verify/**'], denied_paths: ['src/secret.mjs'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'dev-1' },
    budget: { max_retries: 2, stop_on_blocked: true },
    active: true,
    ...overrides,
  };
  return { ...base, intent_digest: contractIntentDigest(base.intent) };
}

function makeRepo(t, contract, files = {}) {
  const dir = makeTempDir(t);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'v113@stackpowers.local']);
  git(dir, ['config', 'user.name', 'Wave1 Tester']);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.stackpowers/\n', 'utf8');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'chore: baseline']);
  if (contract) {
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }
  return dir;
}

const callTool = (cwd, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: { tool_name: toolName, tool_input: toolInput, cwd },
  });

const callBash = (cwd, command, host = 'claude') =>
  callTool(cwd, 'Bash', { command }, host);

const callStop = (cwd, host = 'claude') =>
  evaluateGateHook({ cwd, eventName: 'Stop', host, env: {}, input: { cwd } });

const reasonOf = (res) =>
  String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');

const isDenied = (res, re = null) => {
  const denied =
    res?.hookSpecificOutput?.permissionDecision === 'deny' ||
    res?.decision === 'deny' ||
    res?.decision === 'block' ||
    res?.decision === 'continue' ||
    res?.blocked === true;
  return denied && (!re || re.test(reasonOf(res)));
};

const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision &&
  res?.decision !== 'deny' &&
  res?.decision !== 'block' &&
  res?.decision !== 'continue' &&
  res?.blocked !== true;

// ============================================================================
// 1. Closed .stackpowers/ State Plane (PreToolUse)
// ============================================================================

test('W1-E2E-1: PreToolUse blocks direct/shell/inline writes to control-plane state while allowing agent-writable docs and authorized sp CLI/MCP', async (t) => {
  const writableRepo = makeRepo(t, makeContract());
  const readOnlyRepo = makeRepo(
    t,
    makeContract({
      id: 'v113-ro',
      endpoint: 'review',
      authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    }),
  );

  // Direct Write / Edit / apply_edits / shell redirect / inline script -> E33 (STATE_TAMPER)
  const blockedTargets = [
    '.stackpowers/receipt.json',
    '.stackpowers/checkpoint.json',
    '.stackpowers/task-graph.json',
    '.stackpowers/runs/x/receipt.json',
  ];
  for (const rel of blockedTargets) {
    assert.ok(
      isDenied(await callTool(writableRepo, 'Write', { file_path: rel, content: '{}' }), /E33 \(STATE_TAMPER\)/),
      `Write must block ${rel}`,
    );
    assert.ok(
      isDenied(await callTool(writableRepo, 'Edit', { file_path: rel, old_string: 'a', new_string: 'b' }), /E33 \(STATE_TAMPER\)/),
      `Edit must block ${rel}`,
    );
    assert.ok(
      isDenied(
        await callTool(writableRepo, 'mcp__agy_fast__apply_edits', { edits: [{ path: rel, old: 'a', new: 'b' }] }),
        /E33 \(STATE_TAMPER\)/,
      ),
      `apply_edits must block ${rel}`,
    );
    assert.ok(
      isDenied(await callBash(writableRepo, `echo '{}' > ${rel}`), /E33 \(STATE_TAMPER\)/),
      `shell redirect must block ${rel}`,
    );
    assert.ok(
      isDenied(
        await callBash(writableRepo, `node -e "require('fs').writeFileSync('${rel}', '{}')"`),
        /E33 \(STATE_TAMPER\)/,
      ),
      `inline script must block ${rel}`,
    );
  }

  // Agent-writable state files allowed on writable contracts, blocked on read-only contracts
  for (const rel of ['.stackpowers/deferred-work.md', '.stackpowers/design.md', '.stackpowers/plan.json']) {
    assert.ok(
      isAllowed(await callTool(writableRepo, 'Write', { file_path: rel, content: 'ok' })),
      `Writable contract must allow ${rel}`,
    );
    assert.ok(
      isDenied(await callTool(readOnlyRepo, 'Write', { file_path: rel, content: 'ok' }), /E15|E33/),
      `Read-only contract must block ${rel}`,
    );
  }

  // Authorized sp CLI and SP MCP state tools pass on writable contracts
  for (const cmd of [
    'sp verify run --contract .stackpowers/contract.json --repo . --out .stackpowers/receipt.json --json',
    'sp checkpoint save --repo . --out .stackpowers/checkpoint.json --json',
    'sp graph hold --graph .stackpowers/task-graph.json --id t1 --reason pause --json',
    'sp task transition --graph .stackpowers/task-graph.json --id t1 --to READY --json',
    'sp swarm configure --repo . --scope repo --worker mock --json',
  ]) {
    assert.ok(isAllowed(await callBash(writableRepo, cmd)), `Authorized sp CLI must be allowed: ${cmd}`);
  }
  assert.ok(
    isAllowed(
      await callTool(writableRepo, 'mcp__stackpowers__sp_verify_run', {
        repo_dir: writableRepo,
        out_path: '.stackpowers/receipt.json',
      }),
    ),
  );
  assert.ok(
    isAllowed(
      await callTool(writableRepo, 'mcp__stackpowers__sp_checkpoint_save', {
        repo_dir: writableRepo,
        out_path: '.stackpowers/checkpoint.json',
      }),
    ),
  );

  // Forgery/tamper sp CLI commands remain blocked
  assert.ok(isDenied(await callBash(writableRepo, 'sp evidence create --out .stackpowers/receipt.json'), /E31\/E33/));
  assert.ok(isDenied(await callBash(writableRepo, 'sp contract close --contract .stackpowers/contract.json'), /E33/));
  assert.ok(isDenied(await callBash(writableRepo, 'sp contract revise --contract .stackpowers/contract.json'), /E33/));
});

// ============================================================================
// 2. Execution Witness Enforcement on Stop and git push
// ============================================================================

test('W1-E2E-2: hand-crafted receipt missing or tampering execution_witness is blocked on Stop & push, while sp verify run passes', async (t) => {
  const contract = makeContract();
  const repo = makeRepo(t, contract, {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  const headSha = git(repo, ['rev-parse', 'HEAD']);
  const logRel = '.stackpowers/runs/manual.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');

  const { execution_witness: _omitWitness, ...forgedNoWitness } = createReceipt({
    contractId: 'v113-integration-contract',
    contractRevision: 1,
    contractIntentDigest: contract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: headSha,
    repoDir: repo,
    verifierId: 'verify-driver',
    verifierPath: path.join(repo, 'verify', 'ok.mjs'),
    scenario: 'manual',
    properties: ['ok'],
    environment: 'node',
    command: 'node verify/ok.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), forgedNoWitness);

  assert.ok(isDenied(await callStop(repo), /E31_MISSING_EXECUTION_WITNESS/), 'Stop must block missing execution_witness');
  assert.ok(
    isDenied(await callBash(repo, 'git push origin main'), /E31_MISSING_EXECUTION_WITNESS/),
    'git push must block missing execution_witness',
  );

  // Tampered execution_witness -> E31_EXECUTION_WITNESS_MISMATCH
  const tampered = { ...forgedNoWitness, execution_witness: `sha256:${'f'.repeat(64)}` };
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), tampered);
  assert.ok(isDenied(await callStop(repo), /E31_EXECUTION_WITNESS_MISMATCH/), 'Stop must block tampered execution_witness');
  assert.ok(
    isDenied(await callBash(repo, 'git push origin main'), /E31_EXECUTION_WITNESS_MISMATCH/),
    'git push must block tampered execution_witness',
  );

  // Real sp verify run produces attested receipt that unblocks both Stop and git push
  const run = runSp(
    [
      'verify', 'run',
      '--contract', path.join(repo, '.stackpowers', 'contract.json'),
      '--repo', repo,
      '--out', path.join(repo, '.stackpowers', 'receipt.json'),
      '--json',
    ],
    { cwd: repo },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const diskReceipt = JSON.parse(fs.readFileSync(path.join(repo, '.stackpowers', 'receipt.json'), 'utf8'));
  assert.equal(verifyExecutionWitness(diskReceipt).valid, true);
  assert.ok(isAllowed(await callStop(repo)), 'Stop must allow valid sp verify run receipt');
  assert.ok(isAllowed(await callBash(repo, 'git push origin main')), 'git push must allow valid sp verify run receipt');
});

// ============================================================================
// 3. Shell / NTFS ADS / PowerShell / Git Hardening via evaluateGateHook
// ============================================================================

test('W1-E2E-3: evaluateGateHook blocks dangerous git configs, git init shadow, pull/merge, restore ., NTFS ADS, and PowerShell evasions', async (t) => {
  const repo = makeRepo(t, makeContract());
  fs.writeFileSync(path.join(repo, '.env'), 'API_KEY=secret\n', 'utf8');

  assert.ok(
    isDenied(await callBash(repo, 'git -c core.fsmonitor=evil.sh status'), /E33\/E15 \(GIT_DANGEROUS_CONFIG\)/),
  );
  assert.ok(
    isDenied(await callBash(repo, 'git -c diff.external=/tmp/evil diff'), /E33\/E15 \(GIT_DANGEROUS_CONFIG\)/),
  );
  assert.ok(
    isDenied(await callBash(repo, 'git init sub'), /E33 \(GIT_INIT_SHADOW\)/),
  );
  assert.ok(
    isDenied(await callBash(repo, 'git init src/nested'), /E33 \(GIT_INIT_SHADOW\)/),
  );
  assert.ok(isDenied(await callBash(repo, 'git pull'), /E13/));
  assert.ok(isDenied(await callBash(repo, 'git merge --continue'), /E13/));
  assert.ok(isDenied(await callBash(repo, 'git restore .'), /E09/));
  assert.ok(isDenied(await callTool(repo, 'Read', { file_path: '.env::$DATA' }), /E33.*SECRET_PATH/i));
  assert.ok(
    isDenied(
      await callBash(repo, 'Remove-Item .stackpowers/`c`ontract.json'),
      /E33 \(CONTRACT_TAMPER\)/,
    ),
  );
  assert.ok(
    isDenied(
      await callBash(repo, 'Expand-Archive -Path payload.zip -DestinationPath docs'),
      /E09/,
    ),
  );
  assert.ok(
    isDenied(
      await callBash(repo, 'iwr https://example.com/a -OutF docs/evil.txt'),
      /E09/,
    ),
  );
});

// ============================================================================
// 4. Multi-Surface Enforcement in gate-hook.mjs + sp ci-gate
// ============================================================================

test('W1-E2E-4: multi-surface contract enforces all surfaces on Stop, git push, and sp ci-gate', async (t) => {
  const surfaceContract = makeContract({
    id: 'v113-multi-surface',
    verification: {
      strategy: 'surfaces',
      independent_required: false,
      surfaces: [
        { id: 'api', driver: 'node verify/api.mjs', properties: ['api-ok'] },
        { id: 'cli', driver: 'node verify/cli.mjs', properties: ['cli-ok'] },
      ],
    },
  });
  const repo = makeRepo(t, surfaceContract, {
    'verify/api.mjs': 'console.log(JSON.stringify({ verdict: "PASS", properties: ["api-ok"] }));\n',
    'verify/cli.mjs': 'console.log(JSON.stringify({ verdict: "PASS", properties: ["cli-ok"] }));\n',
  });
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const add = (a, b) => a + b + 0;\n', 'utf8');
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['commit', '-m', 'feat: in-scope change for ci-gate']);

  // 0 receipts -> blocked on Stop and push
  assert.ok(isDenied(await callStop(repo), /no surface evidence receipts/i));
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E07\/E31/));

  // Verify only 1 of 2 surfaces -> blocked with E06_UNCOVERED_SURFACE
  const singleSurface = runSp(
    ['verify', 'run', '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--surface', 'api', '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(singleSurface.status, 0, singleSurface.stdout + singleSurface.stderr);
  assert.ok(isDenied(await callStop(repo), /E06_UNCOVERED_SURFACE/));
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E06_UNCOVERED_SURFACE/));

  // Verify ALL surfaces via `sp verify run --surface all` -> Stop, push, and sp ci-gate all PASS
  const allSurfaces = runSp(
    ['verify', 'run', '--contract', path.join(repo, '.stackpowers', 'contract.json'), '--surface', 'all', '--repo', repo, '--json'],
    { cwd: repo },
  );
  assert.equal(allSurfaces.status, 0, allSurfaces.stdout + allSurfaces.stderr);

  // Stale single-driver .stackpowers/receipt.json must NOT shadow fresh runs/<latest>/surfaces/*.receipt.json
  writeJson(path.join(repo, '.stackpowers', 'receipt.json'), {
    contract_id: 'old-single-driver',
    contract_revision: 1,
    verdict: 'PASS',
  });
  assert.ok(isAllowed(await callStop(repo)), 'Stop must allow when all declared surfaces pass even with stale receipt.json');
  assert.ok(isAllowed(await callBash(repo, 'git push origin main')), 'git push must allow when all declared surfaces pass even with stale receipt.json');

  // sp ci-gate discovers .stackpowers/runs/<latest>/surfaces/ even when pointed at .stackpowers/ containing stale receipt.json
  const ciHead = git(repo, ['rev-parse', 'HEAD']);
  const ciGate = runSp(
    [
      'ci-gate',
      '--contract', path.join(repo, '.stackpowers', 'contract.json'),
      '--receipts', path.join(repo, '.stackpowers'),
      '--base', baseSha,
      '--pr-head', ciHead,
      '--repo', repo,
      '--json',
    ],
    { cwd: repo },
  );
  assert.equal(ciGate.status, 0, ciGate.stdout + ciGate.stderr);
  assert.equal(ciGate.json?.verdict, 'PASS');

  // Strip execution_witness from one surface receipt -> both Stop and git push block with E31_MISSING_EXECUTION_WITNESS
  const runsDir = path.join(repo, '.stackpowers', 'runs');
  const latestRun = fs.readdirSync(runsDir).sort().pop();
  const cliReceiptPath = path.join(runsDir, latestRun, 'surfaces', 'cli.receipt.json');
  const cliReceipt = JSON.parse(fs.readFileSync(cliReceiptPath, 'utf8'));
  const { execution_witness: origWitness, ...withoutWitness } = cliReceipt;
  assert.ok(origWitness);
  writeJson(cliReceiptPath, withoutWitness);
  assert.ok(isDenied(await callStop(repo), /E31_MISSING_EXECUTION_WITNESS/));
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E31_MISSING_EXECUTION_WITNESS/));

  // Valid contract-bound BLOCKED surface receipt allows Stop but still blocks git push
  const blockedCli = {
    ...withoutWitness,
    verdict: 'BLOCKED',
    exit_status: 2,
    observed: 'E10_RUNTIME_UNAVAILABLE: cli target unavailable',
  };
  blockedCli.execution_witness = computeExecutionWitness(blockedCli);
  writeJson(cliReceiptPath, blockedCli);
  assert.ok(isAllowed(await callStop(repo)), 'Stop must allow honest contract-bound BLOCKED surface receipt');
  assert.ok(isDenied(await callBash(repo, 'git push origin main'), /E31_NON_PASS_VERDICT|BLOCKED/));
});

// ============================================================================
// 5. CLI Runtime Parity & Polyglot Fault-Probe Integration
// ============================================================================

test('W1-E2E-5: sp verify run CLI parity resolves polyglot runtimes and sp verify fault-probe runs multi-file node --test suites', async (t) => {
  // 5A. Command-form polyglot & script drivers (deno test, python3, go run, sh, pwsh)
  // resolve cleanly in `sp verify run` and persist attested BLOCKED receipts when runtime is absent
  const strippedEnv = { ...process.env, PATH: path.dirname(process.execPath) };
  for (const [id, driver, extraFiles] of [
    ['v113-deno-parity', 'deno test', {}],
    ['v113-py3-parity', 'python3 verify/check.py', { 'verify/check.py': 'print("ok")\n' }],
    ['v113-go-parity', 'go run verify/check.go', { 'verify/check.go': 'package main\nfunc main() {}\n' }],
    ['v113-sh-parity', 'sh verify/check.sh', { 'verify/check.sh': 'echo ok\n' }],
    ['v113-pwsh-parity', 'pwsh verify/check.ps1', { 'verify/check.ps1': 'Write-Output ok\n' }],
  ]) {
    const rtRepo = makeRepo(
      t,
      makeContract({
        id,
        verification: { strategy: 'driver', driver, independent_required: false },
      }),
      extraFiles,
    );
    const rtOut = path.join(rtRepo, '.stackpowers', 'receipt.json');
    const rtRun = runSp(
      ['verify', 'run', '--contract', path.join(rtRepo, '.stackpowers', 'contract.json'), '--repo', rtRepo, '--out', rtOut, '--json'],
      { cwd: rtRepo, env: strippedEnv },
    );
    assert.equal(rtRun.status, 2, `${driver}: ${rtRun.stdout}${rtRun.stderr}`);
    assert.equal(rtRun.json?.code, 'E10_RUNTIME_UNAVAILABLE', `${driver}: ${rtRun.stdout}`);
    const rtReceipt = JSON.parse(fs.readFileSync(rtOut, 'utf8'));
    assert.equal(rtReceipt.verdict, 'BLOCKED');
    assert.equal(verifyExecutionWitness(rtReceipt).valid, true);
    assert.ok(isAllowed(await callStop(rtRepo)), `Stop must accept attested BLOCKED receipt for ${driver}`);
  }

  // 5B. Polyglot sp verify fault-probe on multi-file `node --test` command-form suite
  const probeRepo = makeRepo(
    t,
    makeContract({
      id: 'v113-polyglot-probe',
      verification: {
        strategy: 'driver',
        driver: 'node --test verify/a.test.mjs verify/b.test.mjs',
        independent_required: false,
      },
    }),
    {
      'src/calc.mjs': 'export function double(n) { return n; }\n',
      'verify/a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from '../src/calc.mjs';\ntest('double positive', () => { assert.equal(double(3), 6); });\n",
      'verify/b.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { double } from '../src/calc.mjs';\ntest('double negative', () => { assert.equal(double(-4), -8); });\n",
    },
  );
  const baseSha = git(probeRepo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(probeRepo, 'src', 'calc.mjs'), 'export function double(n) { return n * 2; }\n', 'utf8');
  git(probeRepo, ['add', 'src/calc.mjs']);
  git(probeRepo, ['commit', '-m', 'fix: multiply by 2']);

  const probe = runSp(
    [
      'verify', 'fault-probe',
      '--contract', path.join(probeRepo, '.stackpowers', 'contract.json'),
      '--repo', probeRepo,
      '--diff-base', baseSha,
      '--json',
    ],
    { cwd: probeRepo },
  );
  assert.equal(probe.status, 0, probe.stdout + probe.stderr);
  assert.equal(probe.json?.verdict, 'PASS');
});

// ============================================================================
// 6. DAG Wave Merge & Wave-Boundary Stop Witness Enforcement
// ============================================================================

test('W1-E2E-6: DAG wave merge and wave-boundary Stop reject node.evidence_ref missing execution_witness and allow once attested', async (t) => {
  const dagContract = makeContract({
    id: 'v113-dag-witness',
    verification: { strategy: 'driver', driver: 'verify/ok.mjs', independent_required: false },
    authority: { allow_write: true, allow_merge: true, allow_deploy: false, owner: 'orch-1' },
  });
  const repo = makeRepo(t, dagContract, {
    'verify/ok.mjs': 'console.log(JSON.stringify({ verdict: "PASS" }));\n',
  });
  git(repo, ['checkout', '-b', 'slice/a']);
  fs.writeFileSync(path.join(repo, 'src', 'app.mjs'), 'export const add = (a, b) => a + b + 1;\n', 'utf8');
  git(repo, ['add', 'src/app.mjs']);
  git(repo, ['commit', '-m', 'feat: slice a']);
  const sliceSha = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', 'main']);

  const logRel = '.stackpowers/runs/slice-a.log';
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  fs.writeFileSync(path.join(repo, logRel), 'PASS\n', 'utf8');
  const receiptPath = path.join(repo, '.stackpowers', 'runs', 'slice-a.receipt.json');
  const { execution_witness: _omitBaseWitness, ...baseReceipt } = createReceipt({
    contractId: dagContract.id,
    contractRevision: dagContract.revision,
    contractIntentDigest: dagContract.intent_digest,
    artifactKind: 'git-commit',
    artifactIdentity: sliceSha,
    repoDir: repo,
    verifierId: 'verify-driver',
    verifierPath: path.join(repo, 'verify', 'ok.mjs'),
    scenario: 'slice-a',
    properties: ['ok'],
    environment: 'node',
    command: 'node verify/ok.mjs',
    exitStatus: 0,
    expected: 'pass',
    observed: 'pass',
    artifacts: [logRel],
    verdict: 'PASS',
    actor: 'verifier-ind',
  });
  writeJson(receiptPath, baseReceipt);
  writeJson(path.join(repo, '.stackpowers', 'task-graph.json'), {
    graph_id: 'g-v113-dag',
    contract_ref: '.stackpowers/contract.json',
    integration_branch: 'main',
    nodes: [
      {
        id: 'A',
        title: 'Slice A',
        state: 'MERGE_READY',
        owner: 'worker-a',
        branch: 'slice/a',
        worktree: null,
        depends_on: [],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: '.stackpowers/runs/slice-a.receipt.json',
        invalidated_by: [],
      },
      {
        id: 'B',
        title: 'Slice B',
        state: 'PENDING',
        owner: null,
        branch: 'slice/b',
        worktree: null,
        depends_on: ['A'],
        contract_ref: '.stackpowers/contract.json',
        evidence_ref: null,
        invalidated_by: [],
      },
    ],
  });

  // Missing execution_witness blocks BOTH DAG git merge and wave-boundary Stop
  const mergeMissing = await callBash(repo, 'git merge --no-ff slice/a');
  assert.ok(isDenied(mergeMissing, /E31_MISSING_EXECUTION_WITNESS/), `Expected E31_MISSING_EXECUTION_WITNESS on DAG merge: ${JSON.stringify(mergeMissing)}`);
  const stopMissing = await callStop(repo);
  assert.ok(isDenied(stopMissing), `Expected Stop deny when DAG wave node omits execution_witness: ${JSON.stringify(stopMissing)}`);

  // Attaching valid execution_witness allows both DAG git merge and wave-boundary Stop
  const attested = { ...baseReceipt, execution_witness: computeExecutionWitness(baseReceipt) };
  writeJson(receiptPath, attested);
  assert.ok(isAllowed(await callBash(repo, 'git merge --no-ff slice/a')), 'DAG merge must allow attested node receipt');
  assert.ok(isAllowed(await callStop(repo)), 'Wave-boundary Stop must allow attested node receipt');
});
