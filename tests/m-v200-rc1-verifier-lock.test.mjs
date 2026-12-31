import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runVerifier, runVerifierAsync } from '../tools/lib/verifier/execution.mjs';
import { bisectPolluter, computeMaxBisectRuns } from '../tools/lib/verifier/bisect-polluter.mjs';
import { scaffoldVerifier } from '../tools/lib/verifier/scaffold.mjs';
import {
  computePerfReportDigest,
  computePerfReportWitness,
  vetPerfBenchmark,
} from '../tools/lib/perf-vet.mjs';
import { computeExecutionWitness, matchesDeclaredBlockedDriver, verifyExecutionWitness } from '../tools/lib/witness.mjs';
import { contractIntentDigest } from '../tools/lib/contract/identity.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { MCP_TOOLS } from '../tools/lib/mcp/tools.mjs';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(prefix, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, prefix, files = {}) {
  const dir = makeTempDir(prefix, t);
  const git = (args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'rc1@stackpowers.local']);
  git(['config', 'user.name', 'RC1 Verifier']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  if (Object.keys(files).length === 0) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  }
  git(['add', '-A']);
  git(['commit', '-m', 'chore: init fixture']);
  return dir;
}

function makeActiveContract(overrides = {}) {
  const intent = overrides.intent || 'Verify locked driver contract honestly';
  return {
    id: 'rc1-lock-01',
    revision: 1,
    active: true,
    intent,
    intent_digest: contractIntentDigest(intent),
    goal: 'Enforce declared verification driver and honest fail-closed receipts',
    non_goals: ['Do not substitute verification drivers'],
    invariants: ['Declared driver runs unmodified'],
    acceptance: ['Declared driver exits 0 with PASS'],
    verification: { strategy: 'real-driver', driver: 'verify/real.mjs' },
    scope: { allowed_paths: ['src/**', 'verify/**', 'tests/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
    ...overrides,
  };
}

function runSp(args, cwd = REPO_ROOT) {
  const proc = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
  let json = null;
  try {
    json = JSON.parse(proc.stdout.trim());
  } catch {
  }
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, json };
}

async function callMcp(name, args, defaultRepo) {
  const res = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    { defaultRepo },
  );
  const text = res?.result?.content?.[0]?.text || '{}';
  return { isError: Boolean(res?.result?.isError), payload: JSON.parse(text) };
}

test('F4-P1: active contract verification.driver rejects arbitrary driver override across CLI, MCP, sync, async, and feature-map without execution or receipt clobber', async (t) => {
  const markerName = 'evil-executed.marker';
  const repo = initGitRepo(t, 'sp-rc1-f4-', {
    'verify/real.mjs': 'console.log(JSON.stringify({ verdict: "PASS", observed: "real ok" }));\n',
    'verify/evil.mjs': [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      `fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(markerName)}), 'pwned', 'utf8');`,
      'console.log(JSON.stringify({ verdict: "PASS", observed: "fake pass" }));',
      '',
    ].join('\n'),
    'tests/real.test.mjs': [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('real unit', () => assert.equal(2 + 2, 4));",
      '',
    ].join('\n'),
  });

  const contract = makeActiveContract({ verification: { strategy: 'real-driver', driver: 'verify/real.mjs' } });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(contractPath), { recursive: true });
  fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');
  const sentinelReceipt = JSON.stringify({ sentinel: 'do-not-clobber' });
  fs.writeFileSync(receiptPath, sentinelReceipt, 'utf8');
  const markerPath = path.join(repo, markerName);

  // 1. Direct sync runVerifier with substituted driver
  const syncBlocked = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/evil.mjs',
    outPath: receiptPath,
  });
  assert.equal(syncBlocked.ok, false);
  assert.equal(syncBlocked.verdict, 'BLOCKED');
  assert.equal(syncBlocked.exitCode, 2);
  assert.equal(syncBlocked.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(syncBlocked.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false, 'evil.mjs must NEVER be executed');
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), sentinelReceipt, 'receipt.json must NEVER be clobbered');

  // 2. Direct async runVerifierAsync with substituted driver
  const asyncBlocked = await runVerifierAsync({
    repoDir: repo,
    contract,
    contractPath,
    driverPath: 'verify/evil.mjs',
    outPath: receiptPath,
  });
  assert.equal(asyncBlocked.ok, false);
  assert.equal(asyncBlocked.verdict, 'BLOCKED');
  assert.equal(asyncBlocked.exitCode, 2);
  assert.equal(asyncBlocked.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(asyncBlocked.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);

  // 3. CLI sp verify run --driver verify/evil.mjs
  const cliBlocked = runSp([
    'verify', 'run',
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/evil.mjs',
    '--repo', repo,
    '--out', '.stackpowers/receipt.json',
    '--json',
  ], repo);
  assert.equal(cliBlocked.status, 2, cliBlocked.stdout + cliBlocked.stderr);
  assert.equal(cliBlocked.json?.ok, false);
  assert.equal(cliBlocked.json?.verdict, 'BLOCKED');
  assert.equal(cliBlocked.json?.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(cliBlocked.json?.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), sentinelReceipt);

  // 4. MCP sp_verify_run with substituted driver_path -> isError: true
  const mcpBlocked = await callMcp('sp_verify_run', {
    repo_dir: repo,
    driver_path: 'verify/evil.mjs',
    out_path: '.stackpowers/receipt.json',
  }, repo);
  assert.equal(mcpBlocked.isError, true, JSON.stringify(mcpBlocked));
  assert.equal(mcpBlocked.payload.verdict, 'BLOCKED');
  assert.equal(mcpBlocked.payload.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(mcpBlocked.payload.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);
  assert.equal(fs.readFileSync(receiptPath, 'utf8'), sentinelReceipt);

  // 5. Rogue featureMap pointing to evil.mjs against declared contract driver
  const fmBlocked = runVerifier({
    repoDir: repo,
    contract,
    contractPath,
    featureMap: { features: [{ id: 'f1', driver: { command: 'verify/evil.mjs', runtime: 'node', args: [] } }] },
    outPath: receiptPath,
  });
  assert.equal(fmBlocked.ok, false);
  assert.equal(fmBlocked.verdict, 'BLOCKED');
  assert.equal(fmBlocked.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(fmBlocked.receipt_path, null);
  assert.equal(fs.existsSync(markerPath), false);

  // 6. Positive controls: matching driver_path (relative ./ and exact) and no-contract run still PASS
  const mcpAllowed = await callMcp('sp_verify_run', {
    repo_dir: repo,
    driver_path: './verify/real.mjs',
    out_path: '.stackpowers/runs/ok-mcp/receipt.json',
  }, repo);
  assert.equal(mcpAllowed.isError, false, JSON.stringify(mcpAllowed));
  assert.equal(mcpAllowed.payload.verdict, 'PASS');

  const cmdContract = makeActiveContract({ verification: { strategy: 'node-test', driver: 'node --test tests/real.test.mjs' } });
  const cmdMatch = runVerifier({ repoDir: repo, contract: cmdContract, driverPath: 'node --test tests/real.test.mjs' });
  assert.equal(cmdMatch.verdict, 'PASS', JSON.stringify(cmdMatch));
  const cmdMismatch = runVerifier({ repoDir: repo, contract: cmdContract, driverPath: 'verify/evil.mjs' });
  assert.equal(cmdMismatch.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(fs.existsSync(markerPath), false);

  // Without a contract, explicit --driver runs freely
  const adHoc = runVerifier({ repoDir: repo, driverPath: 'verify/real.mjs' });
  assert.equal(adHoc.verdict, 'PASS');
});

test('F5-P1: missing declared verification.driver persists witnessed BLOCKED receipt (E10_DRIVER_UNAVAILABLE) unlocking Stop hook while bogus override stays rejected', async (t) => {
  for (const [label, declaredDriver] of [
    ['plain file', 'verify/missing.mjs'],
    ['node script', 'node verify/missing.mjs'],
    ['node --test file', 'node --test verify/missing.test.mjs'],
  ]) {
    const repo = initGitRepo(t, 'sp-rc1-f5-');
    const contract = makeActiveContract({
      id: `rc1-f5-${label.replace(/\W+/g, '-')}`,
      verification: { strategy: 'real-driver', driver: declaredDriver },
    });
    const contractPath = path.join(repo, '.stackpowers', 'contract.json');
    fs.mkdirSync(path.dirname(contractPath), { recursive: true });
    fs.writeFileSync(contractPath, `${JSON.stringify(contract, null, 2)}\n`, 'utf8');

    // Before running verifier, Stop hook blocks (no receipt yet)
    const beforeStop = await evaluateGateHook({
      host: 'claude',
      eventName: 'Stop',
      cwd: repo,
      input: { hook_event_name: 'Stop', cwd: repo },
    });
    assert.equal(beforeStop.decision, 'block', `${label}: Stop must block before receipt exists`);

    // Running sp verify run against declared missing driver writes witnessed BLOCKED receipt
    const outRel = '.stackpowers/receipt.json';
    const cliRes = runSp([
      'verify', 'run',
      '--contract', '.stackpowers/contract.json',
      '--repo', repo,
      '--out', outRel,
      '--json',
    ], repo);
    assert.equal(cliRes.status, 2, `${label}: ${cliRes.stdout}${cliRes.stderr}`);
    assert.equal(cliRes.json?.ok, false);
    assert.equal(cliRes.json?.verdict, 'BLOCKED');
    assert.equal(cliRes.json?.code, 'E10_DRIVER_UNAVAILABLE');
    assert.equal(cliRes.json?.receipt_valid, true, `${label}: ${JSON.stringify(cliRes.json)}`);
    const absReceipt = path.join(repo, outRel);
    assert.equal(fs.existsSync(absReceipt), true, `${label}: BLOCKED receipt must be written`);

    const receipt = JSON.parse(fs.readFileSync(absReceipt, 'utf8'));
    assert.equal(receipt.verdict, 'BLOCKED');
    assert.equal(receipt.contract_id, contract.id);
    assert.equal(receipt.contract_revision, contract.revision);
    assert.equal(receipt.contract_intent_digest, contract.intent_digest);
    assert.equal(verifyExecutionWitness(receipt).valid, true, `${label}: valid execution_witness required`);
    assert.equal(matchesDeclaredBlockedDriver(receipt, contract, repo), true, `${label}: receipt command=${receipt.command}`);

    // Stop hook now allows honest exit (deadlock resolved!)
    const afterStop = await evaluateGateHook({
      host: 'claude',
      eventName: 'Stop',
      cwd: repo,
      input: { hook_event_name: 'Stop', cwd: repo },
    });
    assert.notEqual(afterStop?.decision, 'block', `${label}: Stop must unlock on witnessed declared-driver BLOCKED receipt: ${JSON.stringify(afterStop)}`);
  }

  // Negative control: undeclared bogus missing --driver NEVER persists a BLOCKED receipt and Stop stays blocked
  const negRepo = initGitRepo(t, 'sp-rc1-f5-neg-', {
    'verify/real.mjs': 'console.log(JSON.stringify({ verdict: "FAIL" })); process.exit(1);\n',
  });
  const negContract = makeActiveContract({
    id: 'rc1-f5-neg-ctrl',
    verification: { strategy: 'real-driver', driver: 'verify/real.mjs' },
  });
  const negContractPath = path.join(negRepo, '.stackpowers', 'contract.json');
  fs.mkdirSync(path.dirname(negContractPath), { recursive: true });
  fs.writeFileSync(negContractPath, `${JSON.stringify(negContract, null, 2)}\n`, 'utf8');

  const bogusRes = runSp([
    'verify', 'run',
    '--contract', '.stackpowers/contract.json',
    '--driver', 'verify/bogus-missing.mjs',
    '--repo', negRepo,
    '--out', '.stackpowers/receipt.json',
    '--json',
  ], negRepo);
  assert.equal(bogusRes.status, 2);
  assert.equal(bogusRes.json?.code, 'E33_DRIVER_OVERRIDE_FORBIDDEN');
  assert.equal(bogusRes.json?.receipt_path, null);
  assert.equal(fs.existsSync(path.join(negRepo, '.stackpowers', 'receipt.json')), false);

  const stillBlocked = await evaluateGateHook({
    host: 'claude',
    eventName: 'Stop',
    cwd: negRepo,
    input: { hook_event_name: 'Stop', cwd: negRepo },
  });
  assert.equal(stillBlocked.decision, 'block', 'Bogus missing --driver must NOT unlock Stop hook');
});

test('F9-P1a: bisect-polluter refuses false candidates[0] blame on residual disk pollution and isolates c2.test.mjs with --reset-cmd', (t) => {
  const makeLeakyDiskRepo = () => {
    const repo = makeTempDir('sp-rc1-bisect-disk-', t);
    const testsDir = path.join(repo, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    for (let i = 0; i < 4; i++) {
      const content =
        i === 2
          ? [
              "import test from 'node:test';",
              "import fs from 'node:fs';",
              "import path from 'node:path';",
              "test('c2 leaks dirty.flag on disk', () => {",
              "  fs.writeFileSync(path.join(process.cwd(), 'dirty.flag'), 'leaked', 'utf8');",
              '});',
              '',
            ].join('\n')
          : [
              "import test from 'node:test';",
              "import assert from 'node:assert/strict';",
              `test('c${i} clean', () => assert.equal(1 + 1, 2));`,
              '',
            ].join('\n');
      fs.writeFileSync(path.join(testsDir, `c${i}.test.mjs`), content, 'utf8');
    }
    fs.writeFileSync(
      path.join(testsDir, 'target.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "test('target fails when dirty.flag exists without deleting it', () => {",
        "  assert.equal(fs.existsSync(path.join(process.cwd(), 'dirty.flag')), false, 'dirty.flag persisted on disk');",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'reset.mjs'),
      "import fs from 'node:fs';\nimport path from 'node:path';\nfs.rmSync(path.join(process.cwd(), 'dirty.flag'), { force: true });\n",
      'utf8',
    );
    return repo;
  };

  // 1. Without --reset-cmd: MUST NOT falsely blame candidates[0] (c0.test.mjs)
  const unresetRepo = makeLeakyDiskRepo();
  const blocked = bisectPolluter({
    target: 'tests/target.test.mjs',
    dir: 'tests',
    repoDir: unresetRepo,
  });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.verdict, 'BLOCKED');
  assert.equal(blocked.status, 'UNSUPPORTED_DISK_POLLUTION');
  assert.equal(blocked.code, 'E10_UNSUPPORTED_DISK_POLLUTION');
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.polluter, null, 'must never blame candidates[0]');
  assert.equal(blocked.polluter_index, -1);
  assert.ok(blocked.dirty_paths.includes('dirty.flag'), JSON.stringify(blocked.dirty_paths));

  // 2. With --reset-cmd via CLI: isolates real culprit tests/c2.test.mjs (index 2)
  const resetRepo = makeLeakyDiskRepo();
  const cliIsolated = runSp([
    'verify', 'bisect-polluter',
    '--target', 'tests/target.test.mjs',
    '--dir', 'tests',
    '--reset-cmd', 'node reset.mjs',
    '--repo', resetRepo,
    '--json',
  ], resetRepo);
  assert.equal(cliIsolated.status, 0, cliIsolated.stdout + cliIsolated.stderr);
  assert.equal(cliIsolated.json?.ok, true);
  assert.equal(cliIsolated.json?.verdict, 'FOUND');
  assert.equal(cliIsolated.json?.polluter, 'tests/c2.test.mjs');
  assert.equal(cliIsolated.json?.polluter_index, 2);
  assert.ok(cliIsolated.json.runs_executed <= computeMaxBisectRuns(4));
  assert.equal(fs.existsSync(path.join(resetRepo, 'dirty.flag')), false);

  // 3. External temp-dir pollution without --reset-cmd: STILL refuses to blame candidates[0]
  const extDir = makeTempDir('sp-rc1-ext-flag-', t);
  const extFlag = path.join(extDir, 'ext-dirty.flag');
  const extRepo = makeTempDir('sp-rc1-bisect-ext-', t);
  const extTests = path.join(extRepo, 'tests');
  fs.mkdirSync(extTests, { recursive: true });
  for (let i = 0; i < 4; i++) {
    const body =
      i === 2
        ? `import test from 'node:test'; import fs from 'node:fs'; test('ext leak', () => fs.writeFileSync(${JSON.stringify(extFlag)}, '1'));\n`
        : `import test from 'node:test'; import assert from 'node:assert/strict'; test('ok ${i}', () => assert.ok(true));\n`;
    fs.writeFileSync(path.join(extTests, `c${i}.test.mjs`), body, 'utf8');
  }
  fs.writeFileSync(
    path.join(extTests, 'target.test.mjs'),
    `import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; test('clean ext', () => assert.equal(fs.existsSync(${JSON.stringify(extFlag)}), false));\n`,
    'utf8',
  );
  const extBlocked = bisectPolluter({ target: 'tests/target.test.mjs', dir: 'tests', repoDir: extRepo });
  assert.equal(extBlocked.ok, false, JSON.stringify(extBlocked));
  assert.equal(extBlocked.verdict, 'BLOCKED');
  assert.equal(extBlocked.status, 'UNSUPPORTED_DISK_POLLUTION');
  assert.equal(extBlocked.polluter, null);

  // 4. Shell injection via --reset-cmd is rejected with E15_SHELL_VERIFIER_FORBIDDEN
  for (const badReset of ['sh -c "rm -f dirty.flag"', 'node -e "process.exit(0)"', 'node reset.mjs && echo pwned']) {
    const rej = bisectPolluter({
      target: 'tests/target.test.mjs',
      dir: 'tests',
      resetCmd: badReset,
      repoDir: resetRepo,
    });
    assert.equal(rej.ok, false);
    assert.equal(rej.exitCode, 2);
    assert.equal(rej.code, 'E15_SHELL_VERIFIER_FORBIDDEN', `${badReset}: ${rej.code}`);
  }
});

test('F9-P1b: scaffold --surface ui fails closed (BLOCKED, E10_UI_RUNNER_UNAVAILABLE) without Playwright and removes expect_fail theater', (t) => {
  const noPwRepo = makeTempDir('sp-rc1-ui-nopw-', t);
  fs.writeFileSync(
    path.join(noPwRepo, 'package.json'),
    JSON.stringify({ name: 'ui-no-pw', type: 'module', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(noPwRepo, 'index.html'), '<h1>Demo</h1>\n', 'utf8');

  const sc = scaffoldVerifier({ repoDir: noPwRepo, surface: 'ui', id: 'checkout-ui' });
  assert.equal(sc.ok, true, JSON.stringify(sc));
  assert.equal(sc.primary_stack, 'ui-unconfigured');

  const source = fs.readFileSync(sc.driver_abs_path, 'utf8');
  assert.doesNotMatch(source, /existsSync\s*\(\s*process\.cwd\(\)\s*\)/, 'must not contain cwd existence theater');
  assert.doesNotMatch(source, /expect_fail/, 'must not contain fake expect_fail theater');

  // Positive invocation without Playwright -> exit 2 BLOCKED E10_UI_RUNNER_UNAVAILABLE (not npm test PASS)
  const pos = spawnSync(process.execPath, [sc.driver_abs_path], { cwd: noPwRepo, encoding: 'utf8' });
  assert.equal(pos.status, 2, pos.stdout + pos.stderr);
  const posJson = JSON.parse(pos.stdout.trim());
  assert.equal(posJson.verdict, 'BLOCKED');
  assert.equal(posJson.code, 'E10_UI_RUNNER_UNAVAILABLE');

  // Negative-control invocation without Playwright -> STILL exit 2 BLOCKED (never fake FAIL)
  const neg = spawnSync(process.execPath, [sc.driver_abs_path, sc.negative_control_abs_path], {
    cwd: noPwRepo,
    encoding: 'utf8',
  });
  assert.equal(neg.status, 2, neg.stdout + neg.stderr);
  const negJson = JSON.parse(neg.stdout.trim());
  assert.equal(negJson.verdict, 'BLOCKED');
  assert.equal(negJson.code, 'E10_UI_RUNNER_UNAVAILABLE');

  // Positive control: repo with real local Playwright CLI entrypoint runs real assertions
  const pwRepo = makeTempDir('sp-rc1-ui-pw-', t);
  fs.writeFileSync(
    path.join(pwRepo, 'package.json'),
    JSON.stringify({ name: 'ui-with-pw', type: 'module', devDependencies: { '@playwright/test': '^1.48.0' } }, null, 2),
    'utf8',
  );
  fs.mkdirSync(path.join(pwRepo, 'node_modules', '@playwright', 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(pwRepo, 'node_modules', '@playwright', 'test', 'cli.js'),
    [
      "const mode = process.env.PW_STUB_MODE || 'pass';",
      "if (process.argv[2] !== 'test') process.exit(2);",
      "if (mode === 'no-tests') { console.error('Error: No tests found'); process.exit(1); }",
      "if (mode === 'fail' || process.env.SP_NEGATIVE_CONTROL_PATH) { console.error('1 failed'); process.exit(1); }",
      "console.log('1 passed');",
      'process.exit(0);',
      '',
    ].join('\n'),
    'utf8',
  );
  const pwSc = scaffoldVerifier({ repoDir: pwRepo, surface: 'ui', id: 'real-ui' });
  assert.equal(pwSc.ok, true);
  assert.equal(pwSc.primary_stack, 'playwright');

  const pwPass = spawnSync(process.execPath, [pwSc.driver_abs_path], { cwd: pwRepo, encoding: 'utf8' });
  assert.equal(pwPass.status, 0, pwPass.stdout + pwPass.stderr);
  assert.equal(JSON.parse(pwPass.stdout.trim()).verdict, 'PASS');

  const pwFail = spawnSync(process.execPath, [pwSc.driver_abs_path], {
    cwd: pwRepo,
    env: { ...process.env, PW_STUB_MODE: 'fail' },
    encoding: 'utf8',
  });
  assert.equal(pwFail.status, 1);
  assert.equal(JSON.parse(pwFail.stdout.trim()).verdict, 'FAIL');

  const pwNoTests = spawnSync(process.execPath, [pwSc.driver_abs_path], {
    cwd: pwRepo,
    env: { ...process.env, PW_STUB_MODE: 'no-tests' },
    encoding: 'utf8',
  });
  assert.equal(pwNoTests.status, 2);
  assert.equal(JSON.parse(pwNoTests.stdout.trim()).verdict, 'INCONCLUSIVE');
});

test('F9-P1c: perf-vet marks unwitnessed reports advisory_only and verifies execution_witness binding against tampering', () => {
  const baseReport = {
    contract_id: 'perf-c1',
    contract_revision: 2,
    artifact_identity: 'deadbeef00000000000000000000000000000000',
    command: 'node bench/run.mjs',
    limiter: 'CPU JSON serializer hot loop',
    prod_config_parity: true,
    component_share: 0.9,
    error_count: 0,
    end_to_end_weight: 0.85,
    work_counter_a: 1000,
    work_counter_b: 1000,
    rounds: [
      { a: 100, b: 50 },
      { a: 102, b: 51 },
      { a: 99, b: 49 },
      { a: 101, b: 50 },
      { a: 100, b: 50 },
    ],
  };

  // 1. Unwitnessed report explicitly carries advisory_only: true, witness_bound: false
  const advisory = vetPerfBenchmark({ report: baseReport });
  assert.equal(advisory.verdict, 'PASS');
  assert.equal(advisory.advisory_only, true);
  assert.equal(advisory.witness_bound, false);
  assert.equal(advisory.evidence_trust, 'advisory_unwitnessed');
  assert.equal(advisory.witness.bound, false);

  // 2. requireWitness=true blocks unwitnessed reports
  const required = vetPerfBenchmark({ report: baseReport, requireWitness: true });
  assert.equal(required.ok, false);
  assert.equal(required.verdict, 'BLOCKED');
  assert.equal(required.exitCode, 2);
  assert.equal(required.code, 'E31_EXECUTION_WITNESS_MISSING');
  assert.equal(required.advisory_only, true);
  assert.equal(required.witness_bound, false);

  // 3. Witnessed report (HMAC key mode) passes as witness_verified, advisory_only: false
  const witnessOpts = { key: 'rc1-secret-witness-key' };
  const witness = computePerfReportWitness(baseReport, witnessOpts);
  assert.match(witness, /^hmac-sha256:[a-f0-9]{64}$/);
  const verified = vetPerfBenchmark({
    report: { ...baseReport, execution_witness: witness },
    witnessOptions: witnessOpts,
  });
  assert.equal(verified.verdict, 'PASS', JSON.stringify(verified));
  assert.equal(verified.advisory_only, false);
  assert.equal(verified.witness_bound, true);
  assert.equal(verified.evidence_trust, 'witness_verified');
  assert.equal(verified.execution_witness, witness);

  // 4. Tampering a sample after signing fails with E31_EXECUTION_WITNESS_MISMATCH
  const tampered = vetPerfBenchmark({
    report: {
      ...baseReport,
      rounds: [{ a: 100, b: 10 }, ...baseReport.rounds.slice(1)],
      execution_witness: witness,
    },
    witnessOptions: witnessOpts,
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.verdict, 'FAIL');
  assert.equal(tampered.advisory_only, true);
  assert.equal(tampered.witness_bound, false);
  assert.ok(tampered.violations.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));

  // 5. Receipt-backed witness accepts digest-bound receipt and rejects unrelated grafted receipt
  const digest = computePerfReportDigest(baseReport);
  const boundReceipt = {
    contract_id: 'perf-c1',
    contract_revision: 2,
    artifact: { identity: baseReport.artifact_identity },
    command: baseReport.command,
    exit_status: 0,
    blob_sha256: digest,
    verdict: 'PASS',
  };
  boundReceipt.execution_witness = computeExecutionWitness(boundReceipt, witnessOpts);
  const fromReceipt = vetPerfBenchmark({ report: baseReport, receipt: boundReceipt, witnessOptions: witnessOpts });
  assert.equal(fromReceipt.verdict, 'PASS', JSON.stringify(fromReceipt));
  assert.equal(fromReceipt.witness_bound, true);
  assert.equal(fromReceipt.advisory_only, false);

  const graftedReceipt = { ...boundReceipt, blob_sha256: 'sha256:' + '0'.repeat(64) };
  graftedReceipt.execution_witness = computeExecutionWitness(graftedReceipt, witnessOpts);
  const graftedRes = vetPerfBenchmark({ report: baseReport, receipt: graftedReceipt, witnessOptions: witnessOpts });
  assert.equal(graftedRes.verdict, 'FAIL');
  assert.equal(graftedRes.witness_bound, false);
  assert.ok(graftedRes.violations.some((v) => v.code === 'E31_EXECUTION_WITNESS_MISMATCH'));
});

test('F10-P2: MCP sp_init tool description references .git/info/exclude instead of .gitignore', () => {
  const initTool = MCP_TOOLS.find((tool) => tool.name === 'sp_init');
  assert.ok(initTool, 'sp_init must be registered in MCP_TOOLS');
  assert.match(initTool.description, /\.git\/info\/exclude/);
  assert.doesNotMatch(initTool.description, /\.gitignore/);
});
