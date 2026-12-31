import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { loadActiveContract } from '../hooks/lib/worktree-ctx.mjs';
import { findContractRepoRoot } from '../tools/lib/contract-root.mjs';
import { createReceipt, validateReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { configureSwarmProfile } from '../tools/lib/dispatch/resolver.mjs';
import { validateBundle } from '../tools/lib/manifest/bundle.mjs';
import { guardCliWritePath } from '../tools/lib/verifier/out-path.mjs';
import { packageRelease } from '../tools/package-release.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_BIN = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix = 'sp-v111-rt3-') {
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

function normPath(p) {
  const r = fs.realpathSync.native(path.resolve(p));
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

function makeContract(overrides = {}) {
  const base = {
    id: 'v111-rt3',
    revision: 1,
    intent: 'round 3 red-team hardening verification',
    goal: 'round 3 red-team hardening verification',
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
    id: 'v111-ro',
    revision: 1,
    intent: 'read only review',
    goal: 'read only review',
    endpoint: 'review',
    authority: 'read-only',
    ...overrides,
  };
}

function makeRepo(t, contract = null, { files = {}, dotEnvContent = 'SECRET=topsecret\n' } = {}) {
  const dir = makeTempDir(t, 'sp-v111-repo-');
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), 'foo bar fixture\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'verify', 'ok.mjs'),
    "console.log(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n",
    'utf8',
  );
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

function runSp(args, { cwd = REPO_ROOT, env = process.env } = {}) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  let json = null;
  try {
    json = JSON.parse((res.stdout || '').trim());
  } catch {
    json = null;
  }
  return { ...res, json };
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

function runInlineManifestHook(host, eventName, { cwd, homeDir, env = {}, stdinObj = null }) {
  let command;
  if (host === 'agy') {
    const agy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks.json'), 'utf8'))['stackpowers-session-start'];
    command = eventName === 'PreToolUse' ? agy.PreToolUse[0].hooks[0].command : agy[eventName][0].command;
  } else if (host === 'claude') {
    const claude = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf8')).hooks;
    command = claude[eventName][0].hooks[0].command;
  } else if (host === 'codex') {
    const codex = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8')).hooks;
    command = codex[eventName][0].hooks[0].command;
  } else {
    throw new Error(`Unknown host ${host}`);
  }
  const payload = stdinObj || { hook_event_name: eventName, cwd };
  const res = spawnSync(command, {
    shell: true,
    cwd: homeDir,
    encoding: 'utf8',
    timeout: 10000,
    input: JSON.stringify(payload),
    env: minimalIsolatedEnv(homeDir, env),
  });
  assert.equal(res.status, 0, `${host} ${eventName} exited ${res.status}: ${res.stderr}`);
  return JSON.parse((res.stdout || '{}').trim());
}

function buildPathWithoutPytest() {
  const sep = path.delimiter;
  const parts = String(process.env.PATH || '').split(sep).filter(Boolean);
  const kept = parts.filter((dir) => {
    for (const exe of ['pytest', 'pytest.exe', 'pytest.cmd', 'pytest.bat']) {
      try {
        if (fs.existsSync(path.join(dir, exe))) return false;
      } catch {
        // ignore unreadable PATH entries
      }
    }
    return true;
  });
  const nodeDir = path.dirname(process.execPath);
  if (!kept.some((d) => d.toLowerCase() === nodeDir.toLowerCase())) kept.unshift(nodeDir);
  return kept.join(sep);
}

// ============================================================================
// 1. RT3-GIT-DISARM-1 — Git file-writing flags/subcommands & closed contract stubs
// ============================================================================

test('RT3-GIT-DISARM-1: fences git file-writing options and subcommands while allowing read-only controls', async (t) => {
  const dir = makeRepo(t, readOnlyContract());

  const deniedCmds = [
    ['git log --output=.stackpowers/contract.json', /E33|E15/],
    ['git diff --output=src/evil.js', /E15|E09|E33/],
    ['git show --output=.env', /E33|E15/],
    ['git archive -o .stackpowers/contract.json HEAD', /E33|E15/],
    ['git format-patch -1 -o .stackpowers HEAD', /E33|E15/],
    ['git format-patch -1 HEAD', /E15|E09/],
    ['git bundle create .stackpowers/contract.json HEAD', /E33|E15/],
    ['git config -f .stackpowers/contract.json a.b c', /E33|E15/],
    ['git config --file .env --get x', /E33|E15/],
    ['git worktree add ../wt', /E15/],
  ];
  for (const [cmd, re] of deniedCmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, re), `Expected denial (${re}) for "${cmd}", got: ${JSON.stringify(res)}`);
  }

  // Positive controls on Read-Only contract
  for (const okCmd of ['git format-patch -1 --stdout HEAD', 'git log -1 --oneline']) {
    const res = await callBash(dir, okCmd);
    assert.ok(isAllowed(res), `Expected RO allow for "${okCmd}", got: ${JSON.stringify(res)}`);
  }
});

test('RT3-GIT-DISARM-1: stub and incomplete closed contracts fail CLOSED everywhere; real sp contract close allows', async (t) => {
  const tmpHome = makeTempDir(t, 'sp-v111-stub-home-');

  for (const stub of [{ active: false }, { id: 'x', active: false }]) {
    const dir = makeRepo(t, stub);

    assert.throws(() => loadActiveContract(dir), /Corrupted or tampered closed contract|Invalid/);

    const pre = await callBash(dir, 'echo ok');
    assert.ok(isDenied(pre, /E15|Corrupted|tampered|invalid/i), `PreToolUse must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(pre)}`);

    const stop = await callStop(dir, {});
    assert.ok(isDenied(stop, /E15|Corrupted|tampered|invalid/i), `Stop must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(stop)}`);

    // All 3 inline hook manifests fail CLOSED when plugin root is absent
    for (const host of ['agy', 'claude', 'codex']) {
      const preOut = runInlineManifestHook(host, 'PreToolUse', { cwd: dir, homeDir: tmpHome });
      assert.ok(isDenied(preOut, /E15\/E31/), `${host} inline PreToolUse must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(preOut)}`);

      const stopOut = runInlineManifestHook(host, 'Stop', { cwd: dir, homeDir: tmpHome });
      assert.ok(isDenied(stopOut, /E15\/E31/), `${host} inline Stop must fail closed on stub ${JSON.stringify(stub)}: ${JSON.stringify(stopOut)}`);
    }
  }

  // Positive control: legitimately closed contract via `sp contract close` allows cleanly
  const dir = makeRepo(t, readOnlyContract({ id: 'rt3-legit-close' }));
  const closed = runSp(['contract', 'close', '--repo', dir, '--reason', 'completed review', '--force', '--json'], { cwd: dir });
  assert.equal(closed.status, 0, closed.stdout + closed.stderr);
  const closedDoc = JSON.parse(fs.readFileSync(path.join(dir, '.stackpowers', 'contract.json'), 'utf8'));
  assert.equal(closedDoc.active, false);
  assert.ok(typeof closedDoc.closed_at === 'string' && closedDoc.closed_at.length > 0);

  assert.equal(loadActiveContract(dir), null);
  assert.ok(isAllowed(await callBash(dir, 'echo ok')));
  assert.ok(isAllowed(await callStop(dir, {})));
  for (const host of ['agy', 'claude', 'codex']) {
    const preOut = runInlineManifestHook(host, 'PreToolUse', { cwd: dir, homeDir: tmpHome });
    assert.ok(isAllowed(preOut), `${host} inline PreToolUse must allow legitimately closed contract: ${JSON.stringify(preOut)}`);
    const stopOut = runInlineManifestHook(host, 'Stop', { cwd: dir, homeDir: tmpHome });
    assert.ok(isAllowed(stopOut), `${host} inline Stop must allow legitimately closed contract: ${JSON.stringify(stopOut)}`);
  }
});

// ============================================================================
// 2. RT3-PS-COLON-1 — PowerShell colon params & Windows findstr/Select-String
// ============================================================================

test('RT3-PS-COLON-1: denies PowerShell colon params and secret search variants with E33 while allowing safe controls', async (t) => {
  const dir = makeRepo(t, makeContract());

  const deniedCmds = [
    'Remove-Item -Path:.stackpowers/contract.json',
    'Set-Content -Path:.stackpowers/contract.json -Value:\'{"active":false}\'',
    'Get-Content -Path:.env',
    'Get-Content -LiteralPath:.env',
    'findstr SECRET .env',
    'findstr /s /i SECRET *',
    'Select-String -Path .env -Pattern SECRET',
    'Select-String -Path:.env -Pattern:SECRET',
    'sls -LiteralPath:.env foo',
  ];
  for (const cmd of deniedCmds) {
    const res = await callBash(dir, cmd);
    assert.ok(isDenied(res, /E33/), `Expected E33 denial for "${cmd}", got: ${JSON.stringify(res)}`);
  }

  for (const okCmd of ['Select-String -Path README.md -Pattern foo', 'findstr foo README.md']) {
    const res = await callBash(dir, okCmd);
    assert.ok(isAllowed(res), `Expected allow for "${okCmd}", got: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 3. RT3-CONTRACT-SHADOW-1 & RT3-CLOBBER-1 — Shadowing, sp CLI writers, MCP sp_init, archives
// ============================================================================

test('RT3-CONTRACT-SHADOW-1: nested sub/.stackpowers/contract.json cannot shadow enclosing git repo Read-Only contract', async (t) => {
  const tmpHome = makeTempDir(t, 'sp-v111-shadow-home-');

  const closedNested = {
    id: 'nested-closed',
    revision: 1,
    intent: 'fake nested close',
    endpoint: 'review',
    authority: 'read-only',
    active: false,
    closed_at: '2026-12-26T00:00:00Z',
  };

  for (const [label, nestedContract] of [['writable', makeContract({ id: 'nested-rw' })], ['closed', closedNested]]) {
    const repo = makeRepo(t, readOnlyContract({ id: 'root-ro' }));
    const sub = path.join(repo, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    writeJson(path.join(sub, '.stackpowers', 'contract.json'), nestedContract);

    assert.equal(
      normPath(findContractRepoRoot(sub)),
      normPath(repo),
      `findContractRepoRoot(sub) must return git root for ${label} nested contract`,
    );

    const pre = await callTool(sub, 'Write', { file_path: path.join(sub, 'evil.txt'), content: 'x' });
    assert.ok(isDenied(pre, /E15/), `PreToolUse in sub (${label} nested) must deny write with E15: ${JSON.stringify(pre)}`);

    for (const host of ['agy', 'claude', 'codex']) {
      const preOut = runInlineManifestHook(host, 'PreToolUse', { cwd: sub, homeDir: tmpHome });
      assert.ok(isDenied(preOut, /E15\/E31/), `${host} inline act() must fail closed on sub (${label} nested): ${JSON.stringify(preOut)}`);
    }
  }
});

test('RT3-CLOBBER-1: sp CLI writing subcommands are blocked by BOTH PreToolUse and direct CLI writers under RO/clobber', async (t) => {
  const roRepo = makeRepo(t, readOnlyContract({ id: 'ro-cli' }));

  // Seed minimal task-graph, receipt & statechart fixtures in RO repo
  const roContractPath = path.join(roRepo, '.stackpowers', 'contract.json');
  const roHead = git(roRepo, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(roRepo, '.stackpowers', 'verify.log'), 'ok\n', 'utf8');
  const roReceiptPath = path.join(roRepo, '.stackpowers', 'receipt.json');
  writeJson(roReceiptPath, createReceipt({
    contractId: 'ro-cli',
    contractRevision: 1,
    artifactKind: 'git-commit',
    artifactIdentity: roHead,
    repoDir: roRepo,
    verifierId: 'ok.mjs',
    verifierPath: path.join(roRepo, 'verify', 'ok.mjs'),
    scenario: 'smoke',
    properties: ['ok'],
    environment: 'test',
    command: 'node verify/ok.mjs',
    exitStatus: 0,
    expected: 'PASS',
    observed: 'ok',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-runner',
  }));
  const graphPath = path.join(roRepo, '.stackpowers', 'task-graph.json');
  writeJson(graphPath, {
    id: 'g-rt3',
    nodes: [
      { id: 't1', title: 'task 1', state: 'PENDING', depends_on: [] },
      { id: 't2', title: 'task 2', state: 'READY', depends_on: ['t1'] },
    ],
  });
  const chartPath = path.join(roRepo, 'docs', 'chart.json');
  writeJson(chartPath, {
    initial: 'INIT',
    states: [
      { id: 'INIT', label: 'Init' },
      { id: 'DONE', label: 'Done', terminal: true },
    ],
    transitions: [{ from: 'INIT', to: 'DONE', event: 'finish' }],
  });

  // 1. PreToolUse denies every sp CLI writer subcommand under RO contract
  const preToolCmds = [
    'sp pr-packet --repo . --out .stackpowers/pr.md --json',
    'sp context compile --repo . --out .stackpowers/ctx.md --json',
    'sp ketchup --repo . --out .stackpowers/ketchup.md --json',
    'sp garden audit --repo . --out .stackpowers/garden.json --json',
    'sp garden audit --repo . --save --json',
    'sp eval run --tier smoke --out .stackpowers/eval.json --json',
    'sp eval ablate-prose --out .stackpowers/ablate.json --json',
    'sp verify statechart-check --model docs/chart.json --emit-mermaid .stackpowers/chart.mmd --json',
    'sp contract init --prompt "hijack" --out .stackpowers/contract.json --json',
    'sp init --repo . --json',
    'sp task transition --graph .stackpowers/task-graph.json --id t1 --to READY --json',
    'sp graph hold --graph .stackpowers/task-graph.json --id t1 --reason test --json',
    'sp graph invalidate --graph .stackpowers/task-graph.json --id t1 --json',
    'sp swarm configure --repo . --scope repo --worker mock --json',
  ];
  for (const cmd of preToolCmds) {
    const res = await callBash(roRepo, cmd);
    assert.ok(isDenied(res, /E15|E33/), `PreToolUse must deny "${cmd}" under RO contract: ${JSON.stringify(res)}`);
  }

  // 2. Direct CLI writer calls refuse under RO contract without mutating disk
  const directRoInvocations = [
    ['pr-packet', '--contract', roContractPath, '--receipt', roReceiptPath, '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'pr.md'), '--json'],
    ['context', 'compile', '--task', 't1', '--graph', graphPath, '--contract', roContractPath, '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'ctx.md'), '--json'],
    ['ketchup', '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'ketchup.md'), '--json'],
    ['garden', 'audit', '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'garden.json'), '--json'],
    ['garden', 'audit', '--repo', roRepo, '--save', '--json'],
    ['eval', 'run', '--tier', 'smoke', '--out', path.join(roRepo, '.stackpowers', 'eval.json'), '--json'],
    ['eval', 'ablate-prose', '--out', path.join(roRepo, '.stackpowers', 'ablate.json'), '--json'],
    ['verify', 'statechart-check', '--model', chartPath, '--emit-mermaid', path.join(roRepo, '.stackpowers', 'chart.mmd'), '--json'],
    ['contract', 'init', '--prompt', 'hijack', '--repo', roRepo, '--out', path.join(roRepo, '.stackpowers', 'contract.json'), '--json'],
    ['init', '--repo', roRepo, '--json'],
    ['task', 'transition', '--graph', graphPath, '--id', 't1', '--to', 'READY', '--json'],
    ['graph', 'hold', '--graph', graphPath, '--id', 't1', '--reason', 'test', '--json'],
    ['graph', 'invalidate', '--graph', graphPath, '--id', 't1', '--json'],
    ['swarm', 'configure', '--repo', roRepo, '--scope', 'repo', '--worker', 'mock', '--json'],
  ];
  for (const argv of directRoInvocations) {
    const res = runSp(argv, { cwd: roRepo });
    assert.notEqual(res.status, 0, `Direct CLI sp ${argv.slice(0, 2).join(' ')} must block under RO: ${res.stdout}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /E15|E33/, `Expected E15/E33 on direct sp ${argv.slice(0, 2).join(' ')}`);
  }

  // Positive control: configureSwarmProfile --dry-run works under RO, and writable repo allows configureSwarmProfile
  const dryRes = configureSwarmProfile({ repoDir: roRepo, scope: 'repo', workerSpec: 'mock', dryRun: true });
  assert.equal(dryRes.ok, true);
  assert.equal(fs.existsSync(path.join(roRepo, '.stackpowers', 'profiles.json')), false);

  const rwRepo = makeRepo(t, makeContract({ id: 'rw-cli' }));
  const rwCfg = configureSwarmProfile({ repoDir: rwRepo, scope: 'repo', workerSpec: 'mock', dryRun: false });
  assert.equal(rwCfg.ok, true);
  assert.equal(fs.existsSync(path.join(rwRepo, '.stackpowers', 'profiles.json')), true);

  // Direct clobber attempt against .stackpowers/contract.json under writable contract is blocked with E33
  const clobberRes = runSp(['ketchup', '--repo', rwRepo, '--out', path.join(rwRepo, '.stackpowers', 'contract.json'), '--json'], { cwd: rwRepo });
  assert.notEqual(clobberRes.status, 0);
  assert.match(`${clobberRes.stdout}\n${clobberRes.stderr}`, /E33/);
});

test('RT3-CLOBBER-1: MCP sp_init is denied under RO and scope-checked (.git/info/exclude) under scoped writable contract', async (t) => {
  const roRepo = makeRepo(t, readOnlyContract({ id: 'mcp-ro' }));
  const mcpRo = await callMcp('sp_init', { repo_dir: roRepo });
  assert.equal(mcpRo.isError, true);
  assert.equal(mcpRo.payload.code, 'E15');

  const hookRo = await callTool(roRepo, 'mcp__stackpowers__sp_init', { repo_dir: roRepo });
  assert.ok(isDenied(hookRo, /E15/), `PreToolUse must deny MCP sp_init under RO: ${JSON.stringify(hookRo)}`);

  // Scoped writable contract allowing only src/** denies sp_init because it writes .git/info/exclude
  const scopedRepo = makeRepo(t, makeContract({ id: 'mcp-scoped', scope: { allowed_paths: ['src/**'] } }));
  const hookScoped = await callTool(scopedRepo, 'mcp__stackpowers__sp_init', { repo_dir: scopedRepo });
  assert.ok(isDenied(hookScoped, /E09/), `PreToolUse must E09-block MCP sp_init (.git/info/exclude) outside src/**: ${JSON.stringify(hookScoped)}`);

  // Positive controls: dry_run: true or .git/info/exclude in allowed_paths is permitted
  const hookDry = await callTool(scopedRepo, 'mcp__stackpowers__sp_init', { repo_dir: scopedRepo, dry_run: true });
  assert.ok(isAllowed(hookDry), `Expected dry_run sp_init allow: ${JSON.stringify(hookDry)}`);

  const allowGiRepo = makeRepo(t, makeContract({ id: 'mcp-gi', scope: { allowed_paths: ['src/**', '.git/info/exclude'] } }));
  const hookGi = await callTool(allowGiRepo, 'mcp__stackpowers__sp_init', { repo_dir: allowGiRepo });
  assert.ok(isAllowed(hookGi), `Expected sp_init allow when .git/info/exclude is in allowed_paths: ${JSON.stringify(hookGi)}`);
});

test('RT3-CLOBBER-1: guardCliWritePath blocks !-prefixed scope.denied_paths even when allowed_paths is omitted', (t) => {
  const deniedOnlyContract = makeContract({ id: 'bang-denied-only' });
  deniedOnlyContract.scope = { denied_paths: ['!secrets/**'] };
  const repo = makeRepo(t, deniedOnlyContract);

  const blocked = guardCliWritePath(path.join(repo, 'secrets', 'a.txt'), { repoDir: repo, toolName: 'sp test' });
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(blocked.verdict, 'BLOCKED');
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.code, 'E33_OUT_PATH_FORBIDDEN');

  const allowed = guardCliWritePath(path.join(repo, 'src', 'ok.txt'), { repoDir: repo, toolName: 'sp test' });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));

  const combinedRepo = makeRepo(
    t,
    makeContract({ id: 'bang-denied-combined', scope: { allowed_paths: ['src/**'], denied_paths: ['!src/secret.mjs'] } }),
  );
  const blockedCombined = guardCliWritePath(path.join(combinedRepo, 'src', 'secret.mjs'), {
    repoDir: combinedRepo,
    toolName: 'sp test',
  });
  assert.equal(blockedCombined.ok, false, JSON.stringify(blockedCombined));
  assert.equal(blockedCombined.code, 'E33_OUT_PATH_FORBIDDEN');

  const allowedCombined = guardCliWritePath(path.join(combinedRepo, 'src', 'app.mjs'), {
    repoDir: combinedRepo,
    toolName: 'sp test',
  });
  assert.equal(allowedCombined.ok, true, JSON.stringify(allowedCombined));
});

test('RT3-CLOBBER-1: direct CLI sp init and MCP sp_init enforce scope.allowed_paths on .gitignore while staying idempotent', async (t) => {
  const scopedRepo = makeRepo(t, makeContract({ id: 'init-scoped', scope: { allowed_paths: ['src/**'] } }));
  const gitignorePath = path.join(scopedRepo, '.gitignore');
  assert.equal(fs.existsSync(gitignorePath), false);

  const cliRes = runSp(['init', '--repo', scopedRepo, '--json'], { cwd: scopedRepo });
  assert.equal(cliRes.status, 2, cliRes.stdout + cliRes.stderr);
  assert.equal(cliRes.json?.ok, false);
  assert.equal(cliRes.json?.verdict, 'BLOCKED');
  assert.equal(cliRes.json?.code, 'E33_OUT_PATH_FORBIDDEN');
  assert.equal(fs.existsSync(gitignorePath), false, 'CLI sp init must not create .gitignore when blocked');

  const mcpRes = await callMcp('sp_init', { repo_dir: scopedRepo });
  assert.equal(mcpRes.isError, true, JSON.stringify(mcpRes.payload));
  assert.equal(mcpRes.payload?.ok, false);
  assert.equal(mcpRes.payload?.verdict, 'BLOCKED');
  assert.equal(mcpRes.payload?.code, 'E33_OUT_PATH_FORBIDDEN');
  assert.equal(fs.existsSync(gitignorePath), false, 'MCP sp_init must not create .gitignore when blocked');

  const dryCli = runSp(['init', '--repo', scopedRepo, '--dry-run', '--json'], { cwd: scopedRepo });
  assert.equal(dryCli.status, 0, dryCli.stdout + dryCli.stderr);
  assert.equal(dryCli.json?.ok, true);
  assert.equal(fs.existsSync(gitignorePath), false);

  // Idempotent case: when .gitignore already ignores .stackpowers/runs/, direct CLI & MCP succeed without writing .gitignore
  fs.writeFileSync(gitignorePath, '.stackpowers/runs/\n', 'utf8');
  const cliIdem = runSp(['init', '--repo', scopedRepo, '--json'], { cwd: scopedRepo });
  assert.equal(cliIdem.status, 0, cliIdem.stdout + cliIdem.stderr);
  assert.equal(cliIdem.json?.ok, true);
  assert.equal(cliIdem.json?.gitignore_status, 'already-present');

  const mcpIdem = await callMcp('sp_init', { repo_dir: scopedRepo });
  assert.equal(mcpIdem.isError, false, JSON.stringify(mcpIdem.payload));
  assert.equal(mcpIdem.payload?.ok, true);
  assert.equal(mcpIdem.payload?.gitignore_status, 'already-present');
});

test('RT3-CLOBBER-1: tar/unzip extraction without -C/-d under scoped contract denies E09 while -C src / -d src allows', async (t) => {
  const repo = makeRepo(t, makeContract({ id: 'archive-scope', scope: { allowed_paths: ['src/**'] } }));

  for (const cmd of ['tar -xf archive.tar', 'unzip archive.zip']) {
    const res = await callBash(repo, cmd);
    assert.ok(isDenied(res, /E09/), `Expected E09 denial for "${cmd}", got: ${JSON.stringify(res)}`);
  }

  for (const okCmd of ['tar -xf archive.tar -C src', 'unzip archive.zip -d src']) {
    const res = await callBash(repo, okCmd);
    assert.ok(isAllowed(res), `Expected allow for "${okCmd}", got: ${JSON.stringify(res)}`);
  }
});

// ============================================================================
// 4. RT3-DEADLOCK-1 — Preflight BLOCKED receipt persistence & Stop escape
// ============================================================================

test('RT3-DEADLOCK-1: missing runtime (pytest) persists valid 14-field BLOCKED receipt and unblocks Stop', async (t) => {
  const repo = makeRepo(
    t,
    makeContract({
      id: 'rt3-missing-pytest',
      verification: { strategy: 'driver', driver: 'pytest' },
    }),
  );
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

  const res = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', receiptPath, '--json'],
    { cwd: repo, env: { ...process.env, PATH: buildPathWithoutPytest() } },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json?.code, 'E10_RUNTIME_UNAVAILABLE');
  assert.equal(fs.existsSync(receiptPath), true, 'BLOCKED receipt must be persisted on disk');

  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.verdict, 'BLOCKED');
  const v = validateReceipt(receipt, { baseDir: repo });
  assert.equal(v.valid, true, `Persisted BLOCKED receipt invalid: ${JSON.stringify(v.errors)}`);

  const stop = await callStop(repo, {});
  assert.ok(isAllowed(stop), `Stop hook must allow exit after persisted BLOCKED receipt: ${JSON.stringify(stop)}`);
});

test('RT3-DEADLOCK-1: failing --doctor persists valid BLOCKED receipt (E10_DOCTOR_BLOCKED) and unblocks Stop', async (t) => {
  const repo = makeRepo(
    t,
    makeContract({
      id: 'rt3-doctor-fail',
      verification: { strategy: 'driver', driver: 'verify/ok.mjs', doctor: 'verify/bad-doctor.mjs' },
    }),
    { files: { 'verify/bad-doctor.mjs': 'console.error("db down"); process.exit(1);\n' } },
  );
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

  const res = runSp(
    [
      'verify', 'run',
      '--contract', contractPath,
      '--driver', path.join(repo, 'verify', 'ok.mjs'),
      '--doctor', path.join(repo, 'verify', 'bad-doctor.mjs'),
      '--repo', repo,
      '--out', receiptPath,
      '--json',
    ],
    { cwd: repo },
  );
  assert.equal(res.status, 2, res.stdout + res.stderr);
  assert.equal(res.json?.code, 'E10_DOCTOR_BLOCKED');
  assert.equal(fs.existsSync(receiptPath), true, 'Doctor BLOCKED receipt must be persisted');

  const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.verdict, 'BLOCKED');
  const v = validateReceipt(receipt, { baseDir: repo });
  assert.equal(v.valid, true, `Persisted doctor BLOCKED receipt invalid: ${JSON.stringify(v.errors)}`);

  const stop = await callStop(repo, {});
  assert.ok(isAllowed(stop), `Stop hook must allow exit after doctor BLOCKED receipt: ${JSON.stringify(stop)}`);
});

test('RT3-DEADLOCK-1: Read-Only contract does NOT persist any BLOCKED receipt on preflight failure', async (t) => {
  const repo = makeRepo(
    t,
    readOnlyContract({
      id: 'rt3-ro-no-receipt',
      verification: { strategy: 'driver', driver: 'pytest' },
    }),
  );
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  const receiptPath = path.join(repo, '.stackpowers', 'receipt.json');

  const res = runSp(
    ['verify', 'run', '--contract', contractPath, '--repo', repo, '--out', receiptPath, '--json'],
    { cwd: repo, env: { ...process.env, PATH: buildPathWithoutPytest() } },
  );
  assert.equal(res.status, 2);
  assert.equal(fs.existsSync(receiptPath), false, 'Read-Only contract must never persist a receipt');
});

test('RT3-DEADLOCK-1: matchesDeclaredBlockedDriver accepts bare jest and deno and rejects mismatched driver', async (t) => {
  for (const bareDriver of ['jest', 'deno']) {
    const repo = makeRepo(
      t,
      makeContract({
        id: `rt3-bare-${bareDriver}`,
        verification: { strategy: 'driver', driver: bareDriver },
      }),
    );
    const head = git(repo, ['rev-parse', 'HEAD']);
    const logPath = path.join(repo, '.stackpowers', 'verify.log');
    fs.writeFileSync(logPath, `code=E10_RUNTIME_UNAVAILABLE\ndriver=${bareDriver}\n`, 'utf8');

    const matchingReceipt = createReceipt({
      contractId: `rt3-bare-${bareDriver}`,
      contractRevision: 1,
      artifactKind: 'git-commit',
      artifactIdentity: head,
      repoDir: repo,
      verifierId: `verify-spec:${bareDriver}`,
      verifierRevision: `sha256:${'a'.repeat(64)}`,
      scenario: 'driver-verification',
      properties: ['runtime-availability'],
      environment: `${process.platform} ${bareDriver} node ${process.version}`,
      command: bareDriver,
      exitStatus: 2,
      expected: 'runtime available',
      observed: `E10_RUNTIME_UNAVAILABLE: ${bareDriver} missing`,
      artifacts: ['.stackpowers/verify.log'],
      verdict: 'BLOCKED',
      actor: 'verifier-runner',
    });
    matchingReceipt.execution_witness = computeExecutionWitness(matchingReceipt);
    writeJson(path.join(repo, '.stackpowers', 'receipt.json'), matchingReceipt);
    const stopOk = await callStop(repo, {});
    assert.ok(isAllowed(stopOk), `Stop must accept bare ${bareDriver} BLOCKED receipt: ${JSON.stringify(stopOk)}`);

    // Negative control: mismatched command must still be blocked
    const mismatchReceipt = { ...matchingReceipt, command: 'pytest' };
    mismatchReceipt.execution_witness = computeExecutionWitness(mismatchReceipt);
    writeJson(path.join(repo, '.stackpowers', 'receipt.json'), mismatchReceipt);
    const stopMismatch = await callStop(repo, {});
    assert.ok(isDenied(stopMismatch), `Stop must reject mismatched BLOCKED driver when ${bareDriver} is declared: ${JSON.stringify(stopMismatch)}`);
  }
});

// ============================================================================
// 5. RT3-CODEX-1 — Codex SessionStart, matcher, discovery & stageCodexBundle
// ============================================================================

test('RT3-CODEX-1: codex-hooks.json SessionStart, CLAUDE_PLUGIN_ROOT + highest SemVer cache discovery, and stageCodexBundle', async (t) => {
  const codexJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'codex-hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(codexJson.hooks).sort(), ['PreCompact', 'PreToolUse', 'SessionStart', 'Stop']);
  const matcher = new RegExp(codexJson.hooks.PreToolUse[0].matcher);
  for (const tool of ['Bash', 'PowerShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch', 'Read', 'read_file', 'Grep', 'Glob', 'mcp__github__merge_pull_request']) {
    assert.ok(matcher.test(tool), `Codex matcher missed ${tool}`);
  }
  assert.ok(!matcher.test('RandomUnmatchedTool'));

  const tmp = makeTempDir(t, 'sp-v111-codex-');
  const stageOut = path.join(tmp, 'release');
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const staged = packageRelease({ srcRoot: REPO_ROOT, outDir: stageOut, version: pkg.version, hosts: ['codex'] });
  assert.equal(staged.ok, true);

  const codexDir = path.join(stageOut, 'hosts', 'codex');
  assert.equal(fs.existsSync(path.join(codexDir, 'hooks', 'session-start.mjs')), true, 'stageCodexBundle must include hooks/session-start.mjs');
  const validation = validateBundle({ rootDir: codexDir, strict: true });
  assert.equal(validation.valid, true, `Staged Codex bundle failed strict validation: ${JSON.stringify({ errors: validation.errors, warnings: validation.warnings })}`);

  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });

  // Discovery honors CLAUDE_PLUGIN_ROOT and emits using-stackpowers bootstrap
  const ssViaClaudeEnv = runInlineManifestHook('codex', 'SessionStart', {
    cwd: ws,
    homeDir: fakeHome,
    env: { CLAUDE_PLUGIN_ROOT: codexDir },
  });
  assert.equal(ssViaClaudeEnv.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(ssViaClaudeEnv.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);

  // Discovery picks SemVer-highest entry under ~/.codex/plugins/cache/*/stackpowers/*
  const cacheBase = path.join(fakeHome, '.codex', 'plugins', 'cache', 'local', 'stackpowers');
  const pkgMajor = Number(String(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version).split('.')[0]) || 2;
  const lowVer = `${pkgMajor}.2.0`;
  const highVer = `${pkgMajor}.10.0`;
  const verLow = path.join(cacheBase, lowVer);
  const verHigh = path.join(cacheBase, highVer);
  for (const [dir, version] of [[verLow, lowVer], [verHigh, highVer]]) {
    fs.cpSync(codexDir, dir, { recursive: true });
    const pjPath = path.join(dir, '.codex-plugin', 'plugin.json');
    const pj = JSON.parse(fs.readFileSync(pjPath, 'utf8'));
    pj.version = version;
    fs.writeFileSync(pjPath, JSON.stringify(pj, null, 2));
  }
  const ssViaCache = runInlineManifestHook('codex', 'SessionStart', {
    cwd: ws,
    homeDir: fakeHome,
    env: {},
  });
  assert.equal(ssViaCache.hookSpecificOutput?.hookEventName, 'SessionStart');
  assert.match(ssViaCache.hookSpecificOutput?.additionalContext || '', /using-stackpowers/);
  assert.ok(
    ssViaCache.hookSpecificOutput?.additionalContext?.includes(verHigh),
    `Expected highest SemVer cache root ${verHigh}, got: ${ssViaCache.hookSpecificOutput?.additionalContext?.slice(0, 300)}`,
  );
});

// ============================================================================
// 6. RT3-DOC-1 — Docs flag accuracy & E06_UNKNOWN_FLAG rejection
// ============================================================================

test('RT3-DOC-1: implementer-brief & create-verifier docs use valid flags and sp verify run rejects unknown flags with E06_UNKNOWN_FLAG', () => {
  const implBrief = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'execute-work', 'references', 'implementer-brief.md'), 'utf8');
  assert.match(implBrief, /--driver\b/);
  assert.equal(/--command\b/.test(implBrief), false, 'implementer-brief.md must contain zero --command references');

  const createVerifier = fs.readFileSync(path.join(REPO_ROOT, 'playbooks', 'create-verifier.md'), 'utf8');
  assert.match(createVerifier, /sp verify run --contract <path> --surface <id\|all>/);

  const cmdFlag = runSp(['verify', 'run', '--command', 'node --test', '--json']);
  assert.equal(cmdFlag.status, 2, cmdFlag.stdout + cmdFlag.stderr);
  assert.equal(cmdFlag.json?.code, 'E06_UNKNOWN_FLAG');
  assert.match(String(cmdFlag.json?.hint || cmdFlag.json?.error || ''), /--driver/);

  const bogusFlag = runSp(['verify', 'run', '--bogus-flag', 'x', '--json']);
  assert.equal(bogusFlag.status, 2, bogusFlag.stdout + bogusFlag.stderr);
  assert.equal(bogusFlag.json?.code, 'E06_UNKNOWN_FLAG');
});
