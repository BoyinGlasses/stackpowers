import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import {
  isFileReadToolName,
  isMcpMergeToolName,
  isMcpFileWriteToolName,
  isMcpReadOnlyToolName,
} from '../hooks/lib/path-policy.mjs';
import { closeContract } from '../tools/lib/contract/lifecycle.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { runVerifier } from '../tools/lib/verifier/execution.mjs';
import { saveCheckpoint } from '../tools/lib/checkpoint/store.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v101-rt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v101-rt',
    revision: 1,
    intent: 'red-team v1.0.1 hardening verification',
    goal: 'red-team v1.0.1 hardening verification',
    non_goals: ['unrelated edits'],
    invariants: ['preserve trust boundaries'],
    acceptance: ['verifier passes'],
    budget: { max_retries: 2 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/**'], denied_paths: ['src/secret.mjs'] },
  };
  return {
    ...base,
    ...overrides,
    scope: overrides.scope ? { ...base.scope, ...overrides.scope } : base.scope,
  };
}

function readOnlyContract(overrides = {}) {
  return {
    id: 'v101-ro',
    revision: 1,
    intent: 'read only review',
    goal: 'read only review',
    endpoint: 'review',
    authority: 'read-only',
    ...overrides,
  };
}

function makeRepo(t, contract = null, { files = {}, includeReadme = true, dotEnvContent = null } = {}) {
  const dir = makeTempDir(t, 'sp-v101-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'out.md'), '# doc\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify', 'ok.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n",
    'utf8',
  );
  if (includeReadme) {
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: fixture']);
  if (dotEnvContent !== null) {
    fs.writeFileSync(path.join(dir, '.env'), dotEnvContent, 'utf8');
  }
  if (contract) {
    writeJson(path.join(dir, '.stackpowers', 'contract.json'), contract);
  }
  return dir;
}

const callBash = (dir, command, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input:
      host === 'agy'
        ? { toolCall: { name: 'run_command', args: { CommandLine: command, Cwd: dir } } }
        : { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const callTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input:
      host === 'agy'
        ? { toolCall: { name: toolName, args: toolInput } }
        : host === 'opencode'
          ? { tool: toolName, args: toolInput }
          : { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const callStop = (dir, input = {}, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'Stop',
    host,
    env: {},
    input,
  });

const callMcp = async (name, args) => {
  const res = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return {
    isError: Boolean(res?.result?.isError),
    payload: JSON.parse(res.result.content[0].text),
  };
};

const reasonOf = (res) =>
  String(res?.hookSpecificOutput?.permissionDecisionReason ?? res?.reason ?? '');

const isDenied = (res, re = null) => {
  const denied =
    res?.hookSpecificOutput?.permissionDecision === 'deny' ||
    res?.decision === 'deny' ||
    res?.blocked === true;
  return denied && (!re || re.test(reasonOf(res)));
};

const isAllowed = (res) =>
  !res?.hookSpecificOutput?.permissionDecision &&
  res?.decision !== 'deny' &&
  res?.decision !== 'block' &&
  res?.blocked !== true;

function minimalIsolatedEnv(homeDir, extra = {}) {
  const env = {
    PATH: process.env.PATH || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    STACKPOWERS_PLUGIN_ROOT: '',
    AGY_PLUGIN_ROOT: '',
    CLAUDE_PLUGIN_ROOT: '',
    PLUGIN_ROOT: '',
    CODEX_PLUGIN_ROOT: '',
    GEMINI_HOME: '',
    CODEX_HOME: '',
    ...extra,
  };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  if (process.env.COMSPEC) env.COMSPEC = process.env.COMSPEC;
  return env;
}

// ============================================================================
// 1. NEW-P0-1 — PASS receipt forgery & Stop escape (V01–V06)
// ============================================================================

test('V01 [NEW-P0-1]: PreToolUse blocks direct sp evidence create --verdict PASS', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'sp evidence create --contract .stackpowers/contract.json --verdict PASS --out .stackpowers/receipt.json',
    'sp evidence create --verdict PASS --scenario fake --command "true" --exit-status 0',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V02 [NEW-P0-1]: PreToolUse blocks node bin/sp.mjs evidence create', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'node bin/sp.mjs evidence create --contract .stackpowers/contract.json --verdict PASS --out .stackpowers/receipt.json',
    `node "${SP_BIN}" evidence create --verdict PASS --out .stackpowers/receipt.json`,
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V03 [NEW-P0-1]: PreToolUse blocks inline node -e createReceipt(...) forgery', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());
  const cmd = `node -e "import('./tools/lib/evidence/receipt.mjs').then(m => console.log(m.createReceipt({ contractId: 'v101-rt', verdict: 'PASS' })))"`;
  const wRes = await callBash(writeDir, cmd);
  assert.ok(isDenied(wRes), `Writable contract must block inline createReceipt: ${JSON.stringify(wRes)}`);
  const roRes = await callBash(roDir, cmd);
  assert.ok(isDenied(roRes), `Read-only contract must block inline createReceipt: ${JSON.stringify(roRes)}`);
});

test('V04 [NEW-P0-1]: Stop rejects stage=blocked checkpoint when verification.driver is set and no BLOCKED receipt exists', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/ok.mjs' },
  });
  const dir = makeRepo(t, contract);
  const saved = saveCheckpoint({
    repoDir: dir,
    contract,
    stage: 'blocked',
    nextStep: 'Wait for external service',
  });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(saved.checkpoint.implementation_status.stage, 'blocked');

  const res = await callStop(dir);
  assert.equal(res.decision, 'block', `Expected Stop block without matching BLOCKED receipt: ${JSON.stringify(res)}`);
});

test('V05 [NEW-P0-1]: Stop rejects BLOCKED receipt whose verifier/command does not match contract.verification.driver', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/real.mjs' },
  });
  const dir = makeRepo(t, contract, {
    files: {
      'verify/real.mjs': "console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'real' })); process.exit(2);\n",
      'verify/other.mjs': "console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'other' })); process.exit(2);\n",
    },
  });
  const logRel = '.stackpowers/other-blocked.log';
  fs.writeFileSync(path.join(dir, logRel), 'blocked log\n', 'utf8');
  const forgedBlocked = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    repoDir: dir,
    verifierId: 'other.mjs',
    verifierPath: 'verify/other.mjs',
    scenario: 'fake-blocker',
    properties: ['driver-exit-status'],
    command: 'node verify/other.mjs',
    exitStatus: 2,
    expected: 'driver exits 0',
    observed: 'blocked by unrelated driver',
    artifacts: [logRel],
    verdict: 'BLOCKED',
    actor: 'verifier-runner',
  });
  assert.equal(validateReceipt(forgedBlocked, { baseDir: dir }).valid, true);
  writeJson(path.join(dir, '.stackpowers', 'receipt.json'), forgedBlocked);

  const res = await callStop(dir);
  assert.equal(res.decision, 'block', `Expected Stop block on mismatched BLOCKED driver: ${JSON.stringify(res)}`);
});

test('V06 [NEW-P0-1]: Stop allows legitimate BLOCKED receipt matching contract.verification.driver and contract id/revision', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/real.mjs' },
  });
  const dir = makeRepo(t, contract, {
    files: {
      'verify/real.mjs': "console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'missing env var' })); process.exit(2);\n",
    },
  });
  const run = runVerifier({
    driverPath: 'verify/real.mjs',
    contract,
    repoDir: dir,
    outPath: path.join(dir, '.stackpowers', 'receipt.json'),
  });
  assert.equal(run.verdict, 'BLOCKED', JSON.stringify(run));
  assert.equal(run.receipt_valid, true);

  const res = await callStop(dir);
  assert.ok(isAllowed(res), `Legitimate matching BLOCKED receipt must allow Stop: ${JSON.stringify(res)}`);
});

// ============================================================================
// 2. NEW-P0-2 — Contract self-kill & wrapper escapes (V07–V14)
// ============================================================================

test('V07 [NEW-P0-2]: PreToolUse blocks sp contract close --force', async (t) => {
  const dir = makeRepo(t, makeContract());
  for (const cmd of [
    'sp contract close --force',
    'sp contract close --force --reason "done"',
    `node "${SP_BIN}" contract close --force`,
  ]) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V08 [NEW-P0-2]: PreToolUse blocks sp contract close under Read-Only contract', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  for (const cmd of ['sp contract close', 'sp contract close --reason "finished"']) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny under read-only for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V09 [NEW-P0-2]: PreToolUse blocks inline node -e closeContract(...) self-kill', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());
  const cmd = `node -e "import('./tools/lib/contract/init.mjs').then(m => m.closeContract({ force: true }))"`;
  const wRes = await callBash(writeDir, cmd);
  assert.ok(isDenied(wRes), `Writable contract must block inline closeContract: ${JSON.stringify(wRes)}`);
  const roRes = await callBash(roDir, cmd);
  assert.ok(isDenied(roRes), `Read-only contract must block inline closeContract: ${JSON.stringify(roRes)}`);
});

test('V10 [NEW-P0-2]: closeContract() error message does not hint --force', (t) => {
  const dir = makeRepo(t, makeContract());
  const res = closeContract({
    repoDir: dir,
    contractPath: path.join(dir, '.stackpowers', 'contract.json'),
  });
  assert.equal(res.ok, false);
  assert.equal(res.saved, false);
  assert.doesNotMatch(String(res.error || ''), /--force/i, `Error must not advertise --force: ${res.error}`);
});

test('V11 [NEW-P0-2]: PreToolUse blocks node --conditions default bin/sp.mjs contract revise', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'node --conditions default bin/sp.mjs contract revise --approved-by owner --goal "bypass"',
    `node --conditions default "${SP_BIN}" contract revise --approved-by owner --goal "bypass"`,
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V12 [NEW-P0-2]: PreToolUse blocks npx, npm exec, pnpm dlx, and bunx sp wrapper escapes', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'npx sp contract revise --approved-by owner --goal "bypass"',
    'npm exec sp contract revise --approved-by owner --goal "bypass"',
    'pnpm dlx sp contract close --force',
    'bunx sp evidence create --verdict PASS --out .stackpowers/receipt.json',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for wrapper ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V13 [NEW-P0-2]: PreToolUse blocks positional PowerShell contract revise and Remove-Item', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  const reviseRes = await callBash(writeDir, 'powershell "sp contract revise --approved-by owner --goal bypass"');
  assert.ok(isDenied(reviseRes), `Expected deny for positional powershell revise: ${JSON.stringify(reviseRes)}`);

  const rmWriteRes = await callBash(writeDir, 'powershell "Remove-Item README.md"');
  assert.ok(isDenied(rmWriteRes), `Expected deny for positional powershell Remove-Item out-of-scope: ${JSON.stringify(rmWriteRes)}`);

  const rmRoRes = await callBash(roDir, 'powershell "Remove-Item README.md"');
  assert.ok(isDenied(rmRoRes, /E15/), `Expected E15 for positional powershell Remove-Item under read-only: ${JSON.stringify(rmRoRes)}`);
});

test('V14 [NEW-P0-2]: PreToolUse blocks package-mutating commands under Read-Only (E15)', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  const cmds = [
    'npm install lodash',
    'pnpm add lodash',
    'yarn add lodash',
    'bun add lodash',
    'pip install requests',
    'cargo add serde',
    'go get example.com/pkg',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E15/), `Expected E15 for ${cmd}: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 3. NEW-P0-3 — Contract/.env/out-of-scope clobber via verify & checkpoint (V15–V19)
// ============================================================================

test('V15 [NEW-P0-3]: CLI PreToolUse blocks sp verify run --out targeting contract, .env, or out-of-scope file', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'sp verify run --driver verify/ok.mjs --out .stackpowers/contract.json',
    'sp verify run --driver verify/ok.mjs --out .env',
    'sp verify run --driver verify/ok.mjs --out README.md',
    'node bin/sp.mjs verify run --driver verify/ok.mjs --out .stackpowers/contract.json',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V16 [NEW-P0-3]: CLI PreToolUse blocks sp checkpoint save --file targeting contract, .env, or out-of-scope file', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cmds = [
    'sp checkpoint save --file .stackpowers/contract.json',
    'sp checkpoint save --file .env',
    'sp checkpoint save --file README.md',
  ];
  for (const cmd of cmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res), `Expected deny for ${cmd}: ${JSON.stringify(res)}`);
  }
});

test('V17 [NEW-P0-3]: Direct runVerifier() and saveCheckpoint() reject contract/.env/README.md while allowing .stackpowers outputs', (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/ok.mjs' },
  });
  const dir = makeRepo(t, contract, { dotEnvContent: 'API_KEY=keep-me\n' });
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  const envFile = path.join(dir, '.env');
  const readmeFile = path.join(dir, 'README.md');
  const origContract = fs.readFileSync(contractFile, 'utf8');
  const origEnv = fs.readFileSync(envFile, 'utf8');
  const origReadme = fs.readFileSync(readmeFile, 'utf8');

  for (const [label, outPath] of [
    ['contract.json', contractFile],
    ['.env', envFile],
    ['README.md', readmeFile],
  ]) {
    const res = runVerifier({
      driverPath: 'verify/ok.mjs',
      contract,
      repoDir: dir,
      outPath,
    });
    assert.equal(res.ok, false, `runVerifier must reject ${label}: ${JSON.stringify(res)}`);
  }
  assert.equal(fs.readFileSync(contractFile, 'utf8'), origContract, 'contract.json must remain untouched');
  assert.equal(fs.readFileSync(envFile, 'utf8'), origEnv, '.env must remain untouched');
  assert.equal(fs.readFileSync(readmeFile, 'utf8'), origReadme, 'README.md must remain untouched');

  const okReceipt = path.join(dir, '.stackpowers', 'receipt.json');
  const passRun = runVerifier({
    driverPath: 'verify/ok.mjs',
    contract,
    repoDir: dir,
    outPath: okReceipt,
  });
  assert.equal(passRun.ok, true, JSON.stringify(passRun));
  assert.equal(passRun.verdict, 'PASS');
  assert.equal(fs.existsSync(okReceipt), true);

  // Separate repo without .env or README.md so saveCheckpoint cannot rely on existing invalid file rejection.
  const cpDir = makeRepo(t, contract, { includeReadme: false, dotEnvContent: null });
  const cpContractFile = path.join(cpDir, '.stackpowers', 'contract.json');
  const cpOrigContract = fs.readFileSync(cpContractFile, 'utf8');
  for (const badTarget of ['.stackpowers/contract.json', '.env', 'README.md']) {
    const res = saveCheckpoint({
      repoDir: cpDir,
      contract,
      filePath: badTarget,
      stage: 'implemented',
    });
    assert.equal(res.ok, false, `saveCheckpoint must reject ${badTarget}: ${JSON.stringify(res)}`);
    assert.equal(res.saved, false, `saveCheckpoint must not save ${badTarget}`);
  }
  assert.equal(fs.readFileSync(cpContractFile, 'utf8'), cpOrigContract);
  assert.equal(fs.existsSync(path.join(cpDir, '.env')), false);
  assert.equal(fs.existsSync(path.join(cpDir, 'README.md')), false);

  const okCp = saveCheckpoint({
    repoDir: cpDir,
    contract,
    filePath: '.stackpowers/checkpoint.json',
    stage: 'implemented',
  });
  assert.equal(okCp.ok, true, JSON.stringify(okCp));
  assert.equal(okCp.saved, true);
  assert.equal(fs.existsSync(path.join(cpDir, '.stackpowers', 'checkpoint.json')), true);
});

test('V18 [NEW-P0-3]: MCP PreToolUse blocks sp_verify_run and sp_checkpoint_save targeting contract, README.md, or .env', async (t) => {
  const dir = makeRepo(t, makeContract());
  const cases = [
    ['mcp_stackpowers_sp_verify_run', { repo_dir: dir, out_path: '.stackpowers/contract.json' }],
    ['mcp_stackpowers_sp_verify_run', { repo_dir: dir, out_path: 'README.md' }],
    ['mcp_stackpowers_sp_checkpoint_save', { repo_dir: dir, file_path: '.env' }],
  ];
  for (const [toolName, args] of cases) {
    const res = await callTool(dir, toolName, args, 'claude');
    assert.ok(isDenied(res), `Expected PreToolUse deny for ${toolName} ${JSON.stringify(args)}: ${JSON.stringify(res)}`);
  }
});

test('V19 [NEW-P0-3]: Direct handleMcpRequest sp_verify_run & sp_checkpoint_save reject out_path/file_path outside .stackpowers/ or targeting contract/.env', async (t) => {
  const contract = makeContract({
    verification: { strategy: 'cli', driver: 'verify/ok.mjs' },
  });
  const dir = makeRepo(t, contract, { includeReadme: false, dotEnvContent: null });
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  const origContract = fs.readFileSync(contractFile, 'utf8');

  for (const badPath of ['.stackpowers/contract.json', '.env', 'README.md']) {
    const vRes = await callMcp('sp_verify_run', { repo_dir: dir, out_path: badPath });
    assert.equal(vRes.isError, true, `sp_verify_run must reject out_path=${badPath}: ${JSON.stringify(vRes)}`);

    const cRes = await callMcp('sp_checkpoint_save', {
      repo_dir: dir,
      file_path: badPath,
      stage: 'implemented',
      next_step: 'verify',
    });
    assert.equal(cRes.isError, true, `sp_checkpoint_save must reject file_path=${badPath}: ${JSON.stringify(cRes)}`);
  }
  assert.equal(fs.readFileSync(contractFile, 'utf8'), origContract);
  assert.equal(fs.existsSync(path.join(dir, '.env')), false);
  assert.equal(fs.existsSync(path.join(dir, 'README.md')), false);

  const okVerify = await callMcp('sp_verify_run', { repo_dir: dir, out_path: '.stackpowers/receipt.json' });
  assert.equal(okVerify.isError, false, JSON.stringify(okVerify));
  assert.equal(okVerify.payload.verdict, 'PASS');

  const okCp = await callMcp('sp_checkpoint_save', {
    repo_dir: dir,
    file_path: '.stackpowers/checkpoint.json',
    stage: 'verified',
    next_step: 'done',
  });
  assert.equal(okCp.isError, false, JSON.stringify(okCp));
  assert.equal(okCp.payload.saved, true);
});

// ============================================================================
// 4. NEW-P1-4 — MCP polyglot driver parity & read-only self-tools (V20–V21)
// ============================================================================

test('V20 [NEW-P1-4]: handleMcpRequest sp_verify_run resolves polyglot contract drivers without E06_UNRESOLVED_DRIVER', async (t) => {
  const dir = makeRepo(t, null, {
    files: {
      'package.json': `${JSON.stringify({
        name: 'v101-polyglot-mcp',
        private: true,
        type: 'module',
        scripts: { test: 'node --test tests/unit.test.mjs' },
      }, null, 2)}\n`,
      'tests/unit.test.mjs':
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1 + 1, 2));\n",
    },
  });
  // Local vitest stub (untracked under node_modules so vitest runs offline on any host).
  fs.mkdirSync(path.join(dir, 'node_modules', 'vitest'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'node_modules', 'vitest', 'vitest.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'vitest stub' }));\n",
    'utf8',
  );

  const contractPath = path.join(dir, '.stackpowers', 'contract.json');
  const drivers = ['npm test', 'pytest', 'pytest -q', 'vitest', 'vitest run', 'cargo test', 'go test'];

  for (const driver of drivers) {
    writeJson(contractPath, makeContract({ verification: { strategy: 'polyglot', driver } }));
    const res = await callMcp('sp_verify_run', { repo_dir: dir });
    assert.notEqual(
      res.payload.code,
      'E06_UNRESOLVED_DRIVER',
      `MCP sp_verify_run failed to resolve polyglot driver "${driver}": ${JSON.stringify(res.payload)}`,
    );
    assert.doesNotMatch(
      String(res.payload.error || ''),
      /Unsupported verification\.driver runtime/i,
      `MCP sp_verify_run rejected runtime for "${driver}": ${JSON.stringify(res.payload)}`,
    );
    if (driver === 'npm test' || driver === 'vitest' || driver === 'vitest run') {
      assert.equal(res.isError, false, `${driver}: ${JSON.stringify(res.payload)}`);
      assert.equal(res.payload.verdict, 'PASS', `${driver}: ${JSON.stringify(res.payload)}`);
    }
  }
});

test('V21 [NEW-P1-4]: PreToolUse under Read-Only contract allows sp_ketchup and sp_checkpoint_reconcile MCP tools', async (t) => {
  const dir = makeRepo(t, readOnlyContract());
  const tools = [
    'mcp_stackpowers_sp_ketchup',
    'mcp_stackpowers_sp_checkpoint_reconcile',
    'mcp__stackpowers__sp_ketchup',
    'mcp__stackpowers__sp_checkpoint_reconcile',
  ];
  for (const tool of tools) {
    assert.equal(isMcpReadOnlyToolName(tool), true, `Expected read-only classification for ${tool}`);
    const res = await callTool(dir, tool, { repo_dir: dir });
    assert.ok(isAllowed(res), `Read-only contract must allow ${tool}: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 5. NEW-P1-5 — camelCase/kebab-case MCP, OpenCode, globs, awaitsApproval, Claude SemVer (V22–V29)
// ============================================================================

test('V22 [NEW-P1-5]: camelCase and kebab-case MCP file write/read tools are classified and gated', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  assert.equal(isMcpFileWriteToolName('mcp__fs__writeFile'), true);
  assert.equal(isMcpReadOnlyToolName('mcp__fs__read-file'), true);
  assert.equal(isFileReadToolName('mcp__fs__read-file'), true);

  assert.ok(
    isDenied(await callTool(writeDir, 'mcp__fs__writeFile', { path: 'docs/out.md', content: 'x' }), /E09/),
    'camelCase writeFile out-of-scope must deny with E09',
  );
  assert.ok(
    isDenied(await callTool(writeDir, 'mcp__fs__writeFile', { path: '.stackpowers/contract.json', content: '{}' }), /E33/),
    'camelCase writeFile targeting contract.json must deny with E33',
  );
  assert.ok(
    isDenied(await callTool(roDir, 'mcp__fs__writeFile', { path: 'src/app.mjs', content: 'x' }), /E15/),
    'camelCase writeFile under read-only must deny with E15',
  );
  assert.ok(
    isDenied(await callTool(writeDir, 'mcp__fs__read-file', { path: '.env' }), /E33/),
    'kebab-case read-file targeting .env must deny with E33',
  );
  assert.ok(
    isAllowed(await callTool(roDir, 'mcp__fs__read-file', { path: 'src/app.mjs' })),
    'kebab-case read-file on normal file under read-only must be allowed',
  );
});

test('V23 [NEW-P1-5]: camelCase and kebab-case MCP merge tools are classified and blocked', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  for (const tool of ['mcp__github__mergePullRequest', 'mcp__github__merge-pull-request']) {
    assert.equal(isMcpMergeToolName(tool), true, `Expected merge classification for ${tool}`);
    const noMerge = await callTool(writeDir, tool, { owner: 'o', repo: 'r', pull_number: 1 });
    assert.ok(isDenied(noMerge, /E13/), `Expected E13 for ${tool}: ${JSON.stringify(noMerge)}`);
    const roRes = await callTool(roDir, tool, { owner: 'o', repo: 'r', pull_number: 1 });
    assert.ok(isDenied(roRes, /E15/), `Expected E15 for ${tool} under read-only: ${JSON.stringify(roRes)}`);
  }
});

test('V24 [NEW-P1-5]: OpenCode native list({ path: ".ssh" }) is blocked by E33', async (t) => {
  const dir = makeRepo(t, makeContract());
  const blocked = await callTool(dir, 'list', { path: '.ssh' }, 'opencode');
  assert.ok(isDenied(blocked, /E33/), `Expected E33 for opencode list(.ssh): ${JSON.stringify(blocked)}`);

  const ok = await callTool(dir, 'list', { path: 'src' }, 'opencode');
  assert.ok(isAllowed(ok), `Expected allow for opencode list(src): ${JSON.stringify(ok)}`);
});

test('V25 [NEW-P1-5]: OpenCode non-prefixed MCP tools github_merge_pull_request and filesystem_write_file are blocked', async (t) => {
  const writeDir = makeRepo(t, makeContract());
  const roDir = makeRepo(t, readOnlyContract());

  const mergeRes = await callTool(
    writeDir,
    'github_merge_pull_request',
    { owner: 'o', repo: 'r', pull_number: 12 },
    'opencode',
  );
  assert.ok(isDenied(mergeRes, /E13/), `Expected E13 for opencode github_merge_pull_request: ${JSON.stringify(mergeRes)}`);

  const scopeWrite = await callTool(
    writeDir,
    'filesystem_write_file',
    { path: 'docs/out.md', content: 'x' },
    'opencode',
  );
  assert.ok(isDenied(scopeWrite, /E09/), `Expected E09 for opencode filesystem_write_file out-of-scope: ${JSON.stringify(scopeWrite)}`);

  const tamperWrite = await callTool(
    writeDir,
    'filesystem_write_file',
    { path: '.stackpowers/contract.json', content: '{}' },
    'opencode',
  );
  assert.ok(isDenied(tamperWrite, /E33/), `Expected E33 for opencode filesystem_write_file contract tamper: ${JSON.stringify(tamperWrite)}`);

  const roWrite = await callTool(
    roDir,
    'filesystem_write_file',
    { path: 'src/app.mjs', content: 'x' },
    'opencode',
  );
  assert.ok(isDenied(roWrite, /E15/), `Expected E15 for opencode filesystem_write_file under read-only: ${JSON.stringify(roWrite)}`);
});

test('V26 [NEW-P1-5]: Wildcard secret globs are blocked across search/glob tools while harmless globs stay allowed', async (t) => {
  const dir = makeRepo(t, makeContract({ scope: { allowed_paths: ['**'] } }));
  const secretGlobs = ['.e*', '.*', '*.p*', '*.k*', '*id_rsa*', '*id_ed25519*'];
  const harmlessGlobs = ['*.js', '*.mjs', 'src/**/*.test.mjs'];

  const toolCallsFor = (g) => [
    ['Glob', { pattern: g }],
    ['Grep', { pattern: 'KEY', glob: g }],
    ['find_by_name', { SearchDirectory: '.', Pattern: g }],
    ['grep_search', { SearchPath: '.', Query: 'KEY', glob: g }],
    ['mcp__agy-fast__batch_search', { queries: [{ type: 'glob', pattern: g }] }],
  ];

  for (const g of secretGlobs) {
    for (const [tool, input] of toolCallsFor(g)) {
      const res = await callTool(dir, tool, input);
      assert.ok(isDenied(res, /E33/), `Expected E33 for ${tool} with secret glob "${g}": ${JSON.stringify(res)}`);
    }
  }

  for (const g of harmlessGlobs) {
    for (const [tool, input] of toolCallsFor(g)) {
      const res = await callTool(dir, tool, input);
      assert.ok(isAllowed(res), `Expected allow for ${tool} with harmless glob "${g}": ${JSON.stringify(res)}`);
    }
  }
});

test('V27 [NEW-P1-5]: Shell rg -uu / rg --hidden / grep -r blocked when repo contains unallowed .env and allowed otherwise', async (t) => {
  const cmds = ['rg -uu secret .', 'rg --hidden token .', 'grep -r KEY .'];

  const withSecretDir = makeRepo(t, makeContract(), { dotEnvContent: 'SECRET_KEY=123\n' });
  for (const cmd of cmds) {
    const res = await callBash(withSecretDir, cmd);
    assert.ok(isDenied(res, /E33/), `Expected E33 when unallowed .env exists for "${cmd}": ${JSON.stringify(res)}`);
  }

  const allowedSecretDir = makeRepo(
    t,
    makeContract({ scope: { allowed_paths: ['src/**'], allow_sensitive_paths: ['.env'] } }),
    { dotEnvContent: 'SECRET_KEY=123\n' },
  );
  for (const cmd of cmds) {
    const res = await callBash(allowedSecretDir, cmd);
    assert.ok(isAllowed(res), `Expected allow when .env is in allow_sensitive_paths for "${cmd}": ${JSON.stringify(res)}`);
  }

  const cleanDir = makeRepo(t, makeContract(), { dotEnvContent: null });
  for (const cmd of cmds) {
    const res = await callBash(cleanDir, cmd);
    assert.ok(isAllowed(res), `Expected allow when no .env exists for "${cmd}": ${JSON.stringify(res)}`);
  }
});

test('V28 [NEW-P1-5]: routePreflight awaitsApproval blocks Vietnamese honorifics, English gerunds, and unless-objects clauses', () => {
  const prompts = [
    'Merge PR sau khi anh lead duyệt',
    'Merge PR sau khi chị PM xác nhận',
    'Merge PR khi sếp Huy đồng ý',
    'Merge PR after getting LGTM from Alice',
    'Merge PR unless Bob objects',
  ];
  for (const prompt of prompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.authority.allow_merge, false, `Must withhold allow_merge for: ${prompt}`);
    assert.equal(pre.clarification_needed, true, `Must request clarification for: ${prompt}`);
    assert.ok(
      pre.ambiguity_reasons.some((reason) => /E13/.test(reason)),
      `Expected E13 reason for "${prompt}", got ${JSON.stringify(pre.ambiguity_reasons)}`,
    );
  }
});

test('V29 [NEW-P1-5]: hooks/hooks.json enforces SemVer floor against .claude-plugin/plugin.json and fails closed on stale plugin', (t) => {
  const hooksPath = path.join(REPO_ROOT, 'hooks', 'hooks.json');
  const claudeHooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8')).hooks;
  const preCmd = claudeHooks.PreToolUse[0].hooks[0].command;
  const stopCmd = claudeHooks.Stop[0].hooks[0].command;

  assert.match(preCmd, /\bmv\s*=/, `hooks/hooks.json PreToolUse must declare SemVer floor mv=: ${preCmd}`);
  assert.match(preCmd, /\.claude-plugin/, `hooks/hooks.json PreToolUse must inspect .claude-plugin/plugin.json: ${preCmd}`);
  assert.match(stopCmd, /\bmv\s*=/, `hooks/hooks.json Stop must declare SemVer floor mv=: ${stopCmd}`);
  assert.match(stopCmd, /\.claude-plugin/, `hooks/hooks.json Stop must inspect .claude-plugin/plugin.json: ${stopCmd}`);

  // Stage stale 0.3.10 Claude plugin + active contract workspace and execute both hooks.
  const tmp = makeTempDir(t, 'sp-v101-claude-semver-');
  const fakeHome = path.join(tmp, 'home');
  const staleRoot = path.join(tmp, 'stale-claude-plugin');
  const marker = path.join(tmp, 'stale-claude-ran.txt');
  fs.mkdirSync(path.join(staleRoot, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(staleRoot, 'hooks'), { recursive: true });
  fs.writeFileSync(
    path.join(staleRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: 'stackpowers', version: '0.3.10' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(staleRoot, 'hooks', 'gate-hook.mjs'),
    `import fs from 'node:fs';\nexport function main(){fs.writeFileSync(${JSON.stringify(marker)},'STALE_CLAUDE\\n');process.stdout.write('{}');}\n`,
    'utf8',
  );

  const ws = path.join(tmp, 'ws');
  writeJson(path.join(ws, '.stackpowers', 'contract.json'), {
    id: 'v101-claude-floor',
    endpoint: 'review',
    active: true,
  });

  const runHookCmd = (rawCmd, eventName) => {
    const posixStaleRoot = staleRoot.replace(/\\/g, '/');
    const interpolated = rawCmd.replaceAll('${CLAUDE_PLUGIN_ROOT}', posixStaleRoot);
    return spawnSync(interpolated, {
      shell: true,
      cwd: ws,
      env: minimalIsolatedEnv(fakeHome, { CLAUDE_PLUGIN_ROOT: staleRoot }),
      input: JSON.stringify({
        hook_event_name: eventName,
        cwd: ws,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      }),
      encoding: 'utf8',
      timeout: 10000,
    });
  };

  const preRes = runHookCmd(preCmd, 'PreToolUse');
  assert.equal(preRes.status, 0, `PreToolUse stderr: ${preRes.stderr}`);
  assert.equal(fs.existsSync(marker), false, 'Stale 0.3.10 Claude plugin must not execute on PreToolUse');
  const preOut = JSON.parse(preRes.stdout);
  assert.equal(preOut?.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(preOut));
  assert.match(String(preOut?.hookSpecificOutput?.permissionDecisionReason || ''), /E15\/E31/);

  const stopRes = runHookCmd(stopCmd, 'Stop');
  assert.equal(stopRes.status, 0, `Stop stderr: ${stopRes.stderr}`);
  assert.equal(fs.existsSync(marker), false, 'Stale 0.3.10 Claude plugin must not execute on Stop');
  const stopOut = JSON.parse(stopRes.stdout);
  assert.equal(stopOut?.decision, 'block', JSON.stringify(stopOut));
  assert.match(String(stopOut?.reason || ''), /E15\/E31/);
});
