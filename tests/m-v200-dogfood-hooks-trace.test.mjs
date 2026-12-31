import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { evaluateGateHook, getVerdictTraceMeta } from '../hooks/gate-hook.mjs';
import { recordHookTrace } from '../hooks/lib/formatters.mjs';
import { isAllowedAgentStateWriteRel } from '../hooks/lib/path-policy.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { runFaultProbe } from '../tools/lib/fault-probe/runner.mjs';
import { diagnoseTrace } from '../tools/lib/trace/diagnose.mjs';
import { startPlanPreviewServer } from '../tools/lib/plan/preview.mjs';
import { initPlan } from '../tools/lib/plan/init.mjs';
import { createReceipt } from '../tools/lib/evidence/receipt.mjs';
import { computeExecutionWitness } from '../tools/lib/witness.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function makeTempDir(t, prefix = 'sp-s3-dogfood-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function initGitRepo(t, files = { 'README.md': 'hello\n' }, prefix = 'sp-s3-git-') {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function runSp(args, cwd = process.cwd()) {
  const res = spawnSync(process.execPath, [SP_BIN, ...args], { cwd, encoding: 'utf8', timeout: 20000 });
  let json = null;
  try { json = JSON.parse(res.stdout); } catch { json = null; }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`, 'utf8');
}

function reasonOf(verdict) {
  return verdict?.hookSpecificOutput?.permissionDecisionReason
    || verdict?.hookSpecificOutput?.additionalContext
    || verdict?.reason
    || verdict?.warning
    || verdict?.systemMessage
    || '';
}

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: rawPath }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ============================================================================
// 1. Hooks & Remediation Hints (E07/E31 Stop prefixes, formatters, verify hints, verifiers/*.mjs)
// ============================================================================

test('S3-1: Stop missing/unreadable/gate-fail denials carry explicit E07/E31 with zero UNSPECIFIED hotspots and rich verify hints', async (t) => {
  const repo = initGitRepo(t, {
    'src/app.mjs': 'export const ok = 1;\n',
    '.stackpowers/verify/node.mjs': 'process.exit(0);\n',
  });
  fs.mkdirSync(path.join(repo, '.stackpowers', 'runs'), { recursive: true });
  const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const contract = {
    id: 'ctr-s3-hints',
    revision: 1,
    active: true,
    intent: 'Fix hints and stop codes',
    goal: 'Fix hints and stop codes',
    non_goals: ['No bloat'],
    invariants: ['Keep guards'],
    acceptance: ['Fresh HEAD passes'],
    verification: { strategy: 'cli', independent_required: false },
    scope: { allowed_paths: ['src/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false, owner: 'worker-1' },
    budget: { max_retries: 2 },
    base_sha: head,
  };
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2));

  // 1a. Missing receipt -> E07/E31 prefix + auto-detected starter driver in hint
  const vMissing = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: {} });
  const missingReason = reasonOf(vMissing);
  assert.match(missingReason, /^E07\/E31:/);
  assert.match(missingReason, /--driver "\.stackpowers\/verify\/node\.mjs"/);
  assert.equal(getVerdictTraceMeta(vMissing)?.event?.reason_code, 'E07');

  // 1b. Unreadable receipt -> E07/E31 prefix
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), '{bad json');
  const vBadJson = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: {} });
  assert.match(reasonOf(vBadJson), /^E07\/E31:/);
  assert.equal(getVerdictTraceMeta(vBadJson)?.event?.reason_code, 'E07');

  // 1c. Dirty working tree E07_STALE_EVIDENCE -> E07/E31 prefix + git commit before sp verify run
  fs.writeFileSync(path.join(repo, '.stackpowers', 'verify.log'), 'ok\n');
  const receipt = createReceipt({
    contractId: contract.id,
    contractRevision: contract.revision,
    artifactKind: 'git-commit',
    artifactIdentity: head,
    repoDir: repo,
    verifierId: 'v-node',
    verifierRevision: '1',
    scenario: 'smoke',
    properties: ['correctness'],
    command: 'node .stackpowers/verify/node.mjs',
    exitStatus: 0,
    expected: 'exit 0',
    observed: 'exit 0',
    artifacts: ['.stackpowers/verify.log'],
    verdict: 'PASS',
    actor: 'verifier-bot',
  });
  receipt.execution_witness = computeExecutionWitness(receipt);
  fs.writeFileSync(path.join(repo, '.stackpowers', 'receipt.json'), JSON.stringify(receipt, null, 2));
  // Make working tree dirty
  fs.writeFileSync(path.join(repo, 'src/app.mjs'), 'export const ok = 2;\n');

  const vDirty = await evaluateGateHook({ host: 'claude', eventName: 'Stop', cwd: repo, env: {}, input: {} });
  const dirtyReason = reasonOf(vDirty);
  assert.match(dirtyReason, /^E07\/E31:/);
  assert.match(dirtyReason, /E07_STALE_EVIDENCE/);
  assert.match(dirtyReason, /git commit[\s\S]*verify run/);
  assert.match(dirtyReason, /--driver "\.stackpowers\/verify\/node\.mjs"/);

  // trace diagnose must have ZERO UNSPECIFIED hotspots
  const diag = diagnoseTrace({ repoDir: repo });
  assert.equal(diag.ok, true);
  assert.equal(diag.hook_denial_hotspots.some((h) => h.code === 'UNSPECIFIED'), false, JSON.stringify(diag.hook_denial_hotspots));
  assert.ok(diag.hook_denial_hotspots.some((h) => h.code === 'E07' && h.count >= 3));

  // formatters.mjs extracts RECEIPT_FAIL and OUT_OF_SCOPE_PATH when no E\d{2} token appears
  const rf = recordHookTrace({ host: 'claude', eventName: 'Stop', mode: 'block', reason: 'Gate failed: RECEIPT_FAIL on unit suite' });
  assert.equal(rf.event.reason_code, 'RECEIPT_FAIL');
  const oos = recordHookTrace({ host: 'claude', eventName: 'PreToolUse', mode: 'block', reason: 'Blocked: OUT_OF_SCOPE_PATH docs/x.md' });
  assert.equal(oos.event.reason_code, 'OUT_OF_SCOPE_PATH');
});

test('S3-1c: writable contracts allow editing .stackpowers/verifiers/*.mjs and running sp verify scaffold without false E09/E33', async (t) => {
  const repo = initGitRepo(t, { 'src/index.mjs': 'export const x = 1;\n' });
  const writable = {
    id: 'ctr-verifiers',
    revision: 1,
    active: true,
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/', 'tests/'] },
  };
  const readOnly = {
    ...writable,
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
  };
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/verifiers/smoke.mjs', writable), true);
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/verifiers/smoke.mjs', readOnly), false);
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/backdoor.mjs', writable), false);
  assert.equal(isAllowedAgentStateWriteRel('.stackpowers/verifiers/../contract.json', writable), false);

  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(writable, null, 2));

  // Direct Write to .stackpowers/verifiers/smoke.mjs -> allowed (no E09/E33)
  const editVerifier = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/verifiers/smoke.mjs', content: 'process.exit(0);\n' } },
  });
  assert.deepEqual(editVerifier, {});

  // Bash sp verify scaffold -> allowed (no E09/E33)
  const scaffoldCmd = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Bash', tool_input: { command: 'sp verify scaffold --surface cli --id smoke --update-feature-map --repo . --json' } },
  });
  assert.deepEqual(scaffoldCmd, {});

  // Still blocks arbitrary .stackpowers/backdoor.mjs (E33)
  const badState = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/backdoor.mjs', content: 'x' } },
  });
  assert.match(reasonOf(badState), /E33/);

  // Under read-only contract, both edit and scaffold are blocked (E15)
  fs.writeFileSync(path.join(repo, '.stackpowers', 'contract.json'), JSON.stringify(readOnly, null, 2));
  const roEdit = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/verifiers/smoke.mjs', content: 'x' } },
  });
  assert.match(reasonOf(roEdit), /E15/);
});

// ============================================================================
// 2. Contract Auto-Driver & sp contract revise (review -> writable + --driver)
// ============================================================================

test('S3-2: initContract auto-wires .stackpowers/verify starter driver and sp contract revise upgrades read-only to writable with --driver', (t) => {
  const repo = initGitRepo(t, {
    'package.json': '{"name":"demo","type":"module"}\n',
    'src/app.mjs': 'export const v = 1;\n',
    '.stackpowers/verify/node.mjs': 'process.exit(0);\n',
  });

  // 2a. Writable contract init auto-wires .stackpowers/verify/node.mjs
  const initWritable = initContract({ prompt: 'Add search filter to src/app.mjs', repoDir: repo, dryRun: true });
  assert.equal(initWritable.ok, true);
  assert.equal(initWritable.contract.verification.driver, '.stackpowers/verify/node.mjs');

  // Explicit --driver still wins
  const initExplicit = initContract({ prompt: 'Add search filter to src/app.mjs', repoDir: repo, driver: 'node --test', dryRun: true });
  assert.equal(initExplicit.contract.verification.driver, 'node --test');

  // 2b. Save read-only review contract (must NOT auto-wire driver), then revise to writable with --driver
  const roInit = initContract({ prompt: 'Review src/app.mjs for edge cases', repoDir: repo, endpoint: 'review', saveReadonly: true });
  assert.equal(roInit.ok, true);
  assert.equal(roInit.saved, true);
  assert.equal(roInit.contract.route, 'review-only');
  assert.equal(roInit.contract.scope.forbidden_writes, true);
  assert.equal(roInit.contract.verification.strategy, 'read-only-evidence');
  assert.equal(roInit.contract.verification.driver, undefined);

  const rev = runSp([
    'contract', 'revise',
    '--repo', repo,
    '--endpoint', 'implement-and-verify',
    '--allowed-paths', 'src/,test/',
    '--driver', 'node --test test/*.test.mjs',
    '--approved-by', 'owner',
    '--json',
  ]);
  assert.equal(rev.status, 0, rev.stdout + rev.stderr);
  assert.equal(rev.json?.ok, true);
  assert.equal(rev.json.contract.endpoint, 'implement-and-verify');
  assert.equal(rev.json.contract.route, 'feature');
  assert.equal(rev.json.contract.authority.allow_write, true);
  assert.equal(rev.json.contract.scope.forbidden_writes, false);
  assert.equal(rev.json.contract.scope.rule, 'authorized paths only');
  assert.deepEqual(rev.json.contract.scope.allowed_paths, ['src/', 'test/']);
  assert.equal(rev.json.contract.verification.strategy, 'cli');
  assert.equal(rev.json.contract.verification.driver, 'node --test test/*.test.mjs');
});

// ============================================================================
// 3. Fault-Probe (contract.base_sha, contract.route, node --test glob driver)
// ============================================================================

test('S3-3: fault-probe defaults base to contract.base_sha, honors contract.route, and supports node --test glob drivers', (t) => {
  const repo = initGitRepo(t, {
    'package.json': '{"name":"calc","type":"module"}\n',
    'src/calc.mjs': 'export const add = (a, b) => a - b;\n',
    'test/calc.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('adds', () => assert.equal(add(2, 3), 5));\n",
  });
  const baseSha = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // Commit 1: actual bug fix
  fs.writeFileSync(path.join(repo, 'src/calc.mjs'), 'export const add = (a, b) => a + b;\n');
  execFileSync('git', ['-C', repo, 'add', 'src/calc.mjs']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'fix: add properly']);

  // Commit 2: test-only commit so HEAD~1 has NO product diff while contract.base_sha DOES
  fs.writeFileSync(
    path.join(repo, 'test/calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('adds two numbers', () => assert.equal(add(2, 3), 5));\n",
  );
  execFileSync('git', ['-C', repo, 'add', 'test/calc.test.mjs']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'test: refine title']);

  const contract = {
    id: 'ctr-fp-glob',
    revision: 1,
    base_sha: baseSha,
    route: 'bug-fix',
    verification: { strategy: 'cli', driver: 'node --test test/*.test.mjs' },
  };
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify(contract, null, 2));

  // Direct API call: honors contract.base_sha + contract.route ('bug-fix' -> base-red) + glob driver
  const direct = runFaultProbe({ repoDir: repo, contract });
  assert.equal(direct.ok, true, JSON.stringify(direct));
  assert.equal(direct.verdict, 'PASS');
  assert.equal(direct.mode, 'base-red');
  assert.equal(direct.red_on_base, true);
  assert.deepEqual(direct.probed_files, ['src/calc.mjs']);

  // CLI invocation without --base or --route (verify-commands passes base='HEAD~1') still honors contract.base_sha & contract.route
  const cli = runSp(['verify', 'fault-probe', '--contract', contractPath, '--repo', repo, '--json']);
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.equal(cli.json?.verdict, 'PASS');
  assert.equal(cli.json?.mode, 'base-red');
});

// ============================================================================
// 4. Multi-Host sp trace diagnose (AGY, Claude errors, Codex errors, <=450 LOC)
// ============================================================================

test('S3-4: trace diagnose parses AGY stream-json, Claude terminal/auth/API errors, and Codex error/turn.failed as non-clean E10', (t) => {
  // 4a. Native Antigravity (agy) stream-json: step_update hook denial + verify bottleneck + result print_timeout & usage
  const agyRepo = makeTempDir(t, 'sp-s3-agy-');
  const agyTranscript = path.join(agyRepo, 'agy-stream.jsonl');
  writeJsonl(agyTranscript, [
    { event: 'init', session_id: 'agy-1' },
    {
      event: 'step_update',
      timestamp: '2026-12-27T10:00:01Z',
      step: {
        status: 'denied',
        tool_info: {
          name: 'write_to_file',
          error: { message: 'E09 (OUT_OF_SCOPE_PATH): Write to "docs/nope.md" is outside allowed_paths.' },
          duration_ms: 12,
        },
      },
    },
    {
      event: 'step_update',
      timestamp: '2026-12-27T10:00:08Z',
      step: {
        status: 'completed',
        tool_info: {
          name: 'run_command',
          args: { CommandLine: 'sp verify run --contract .stackpowers/contract.json --repo . --json' },
          duration_ms: 5600,
        },
      },
    },
    {
      event: 'result',
      timestamp: '2026-12-27T10:03:00Z',
      status: 'ERROR',
      error_code: 'print_timeout',
      error: 'Execution timed out after 180s',
      duration_ms: 180000,
      usage: { input_tokens: 12000, output_tokens: 850 },
    },
  ]);

  const agyDiag = diagnoseTrace({ repoDir: agyRepo, transcriptPath: agyTranscript });
  assert.equal(agyDiag.ok, true);
  assert.equal(agyDiag.parse_errors, 0);
  assert.equal(agyDiag.summary.status, 'attention');
  assert.equal(agyDiag.hook_denial_hotspots[0]?.code, 'E09');
  assert.equal(agyDiag.verifier_bottlenecks.bottleneck_detected, true);
  assert.equal(agyDiag.verifier_bottlenecks.max_ms, 5600);
  assert.equal(agyDiag.host_errors.length, 1);
  assert.equal(agyDiag.host_errors[0].code, 'E10');
  assert.equal(agyDiag.host_errors[0].reason_code, 'E10_TIMEOUT');
  assert.equal(agyDiag.usage?.input_tokens, 12000);
  assert.equal(agyDiag.usage?.output_tokens, 850);

  // 4b. Claude stream-json auth/API errors -> NEVER "clean"
  const claudeRepo = makeTempDir(t, 'sp-s3-claude-');
  const claudeTranscript = path.join(claudeRepo, 'claude-err.jsonl');
  writeJsonl(claudeTranscript, [
    { type: 'system', subtype: 'init', session_id: 'c-1' },
    { type: 'assistant', error: 'authentication_failed', message: { role: 'assistant', content: [] } },
    { type: 'result', subtype: 'error_during_execution', is_error: true, error: 'api_error', terminal_reason: 'api_error', result: 'HTTP 401 unauthorized' },
  ]);
  const claudeDiag = diagnoseTrace({ repoDir: claudeRepo, transcriptPath: claudeTranscript });
  assert.equal(claudeDiag.summary.status, 'attention');
  assert.notEqual(claudeDiag.summary.status, 'clean');
  assert.equal(claudeDiag.host_errors.length, 2);
  assert.ok(claudeDiag.host_errors.every((e) => e.code === 'E10'));

  // 4c. Codex exec --json error + turn.failed -> NEVER "clean"
  const codexRepo = makeTempDir(t, 'sp-s3-codex-');
  const codexTranscript = path.join(codexRepo, 'codex-err.jsonl');
  writeJsonl(codexTranscript, [
    { type: 'thread.started', thread_id: 'thr_err' },
    { type: 'turn.started' },
    { type: 'error', message: '402 deactivated_workspace: workspace disabled' },
    { type: 'turn.failed', error: { message: 'Turn aborted due to API error' } },
  ]);
  const codexDiag = diagnoseTrace({ repoDir: codexRepo, transcriptPath: codexTranscript });
  assert.equal(codexDiag.summary.status, 'attention');
  assert.notEqual(codexDiag.summary.status, 'clean');
  assert.equal(codexDiag.host_errors.length, 2);
  assert.ok(codexDiag.host_errors.every((e) => e.code === 'E10'));

  // 4d. LOC guard <= 450 on both trace diagnose & transcript-parsers
  for (const rel of ['tools/lib/trace/diagnose.mjs', 'tools/lib/trace/transcript-parsers.mjs']) {
    const loc = fs.readFileSync(path.resolve(rel), 'utf8').split(/\r?\n/).length;
    assert.ok(loc <= 450, `${rel} exceeded 450 LOC (${loc})`);
  }
});

test('S3-4b: trace diagnose parses real nested AGY step_update/result wire envelopes (timings, hook denial, print_timeout, usage)', (t) => {
  // Real AGY session: init, ACTIVE/DONE step_update with duration_seconds + tool_info.parameters, hook denial, SUCCESS result
  const passRepo = makeTempDir(t, 'sp-s3-agy-real-');
  const passTranscript = path.join(passRepo, 'agy-real-session.jsonl');
  writeJsonl(passTranscript, [
    { event: 'init', conversation_id: 'conv-1', init: { model: 'gemini-4-neon-medium', cwd: '/tmp/work' } },
    { event: 'step_update', step_update: { step_index: 0, state: 'DONE', step_type: 'user_input' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'system_message', duration_seconds: 0 } },
    {
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'agent_response',
        duration_seconds: 4.28,
        usage: { input_tokens: 34000, output_tokens: 200, total_tokens: 34200 },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'node --test server.test.mjs' } },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 2.511,
        tool_info: { name: 'run_command', parameters: { CommandLine: 'node --test server.test.mjs' }, output: 'pass 11' },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'view_file',
        duration_seconds: 0.014,
        tool_info: { tool_name: 'view_file', parameters: { Path: 'src/server.mjs' }, output: 'const x = 1;' },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 5,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'write_to_file',
        duration_seconds: 0.012,
        tool_info: {
          name: 'write_to_file',
          parameters: { Path: 'docs/outside.md' },
          error: { message: 'E09 (OUT_OF_SCOPE_PATH): Write to "docs/outside.md" is outside allowed_paths.' },
        },
      },
    },
    {
      event: 'step_update',
      step_update: {
        step_index: 6,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        duration_seconds: 0.45,
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'node broken.mjs' },
          error: { message: 'Command exited with code 1' },
        },
      },
    },
    {
      event: 'result',
      result: {
        conversation_id: 'conv-1',
        status: 'SUCCESS',
        response: 'OK\n',
        duration_seconds: 136.687,
        num_turns: 1,
        usage: { input_tokens: 68966, output_tokens: 8919, thinking_tokens: 3784, cache_read_tokens: 521506, total_tokens: 77885 },
      },
    },
  ]);

  const passDiag = diagnoseTrace({ repoDir: passRepo, transcriptPath: passTranscript });
  assert.equal(passDiag.ok, true);
  assert.equal(passDiag.parse_errors, 0);
  assert.equal(passDiag.summary.events_analyzed, 5);
  assert.equal(passDiag.summary.status, 'attention');
  assert.equal(passDiag.hook_denial_hotspots[0]?.code, 'E09');
  assert.equal(passDiag.verifier_bottlenecks.count, 1);
  assert.equal(passDiag.verifier_bottlenecks.max_ms, 2511);
  assert.equal(passDiag.verifier_bottlenecks.bottleneck_detected, true);
  assert.equal(passDiag.host_errors.length, 0);
  assert.equal(passDiag.usage?.input_tokens, 68966);
  assert.equal(passDiag.usage?.output_tokens, 8919);
  assert.equal(passDiag.usage?.total_tokens, 77885);

  // Real AGY 2-line 1s print_timeout ERROR envelope -> E10_TIMEOUT + status="attention"
  const timeoutRepo = makeTempDir(t, 'sp-s3-agy-timeout-');
  const timeoutTranscript = path.join(timeoutRepo, 'agy-1s-timeout.jsonl');
  writeJsonl(timeoutTranscript, [
    { event: 'init', conversation_id: 'conv-timeout', init: { cwd: '/tmp/probe', permission_mode: 'request-review' } },
    {
      event: 'result',
      result: {
        conversation_id: 'conv-timeout',
        status: 'ERROR',
        response: '',
        error: 'print timeout after 1s with the turn still in progress; the response is partial',
        duration_seconds: 0,
        num_turns: 0,
        usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
        finished_reason: 'print_timeout',
      },
    },
  ]);

  const timeoutDiag = diagnoseTrace({ repoDir: timeoutRepo, transcriptPath: timeoutTranscript });
  assert.equal(timeoutDiag.ok, true);
  assert.equal(timeoutDiag.parse_errors, 0);
  assert.equal(timeoutDiag.summary.events_analyzed, 1);
  assert.equal(timeoutDiag.summary.status, 'attention');
  assert.equal(timeoutDiag.summary.host_errors, 1);
  assert.equal(timeoutDiag.host_errors[0]?.code, 'E10');
  assert.equal(timeoutDiag.host_errors[0]?.reason_code, 'E10_TIMEOUT');
  assert.equal(timeoutDiag.host_errors[0]?.duration_ms, 0);
  assert.ok(timeoutDiag.recommended_levers.some((l) => l.trigger === 'host_error:E10'));
  assert.equal(timeoutDiag.usage?.total_tokens, 0);

  // Real AGY nested result generic ERROR -> E10_HOST_ERROR + status="attention"
  const genericErrTranscript = path.join(timeoutRepo, 'agy-generic-err.jsonl');
  writeJsonl(genericErrTranscript, [
    {
      event: 'result',
      result: {
        status: 'ERROR',
        error: 'unexpected runtime abort',
        duration_seconds: 1.25,
      },
    },
  ]);
  const genericDiag = diagnoseTrace({ repoDir: timeoutRepo, transcriptPath: genericErrTranscript });
  assert.equal(genericDiag.summary.status, 'attention');
  assert.equal(genericDiag.host_errors.length, 1);
  assert.equal(genericDiag.host_errors[0]?.reason_code, 'E10_HOST_ERROR');
  assert.equal(genericDiag.host_errors[0]?.duration_ms, 1250);
});

test('S3-4c: repeated host reconnect/auth errors are counted only in host_errors and excluded from E03 premise loops', (t) => {
  const repo = makeTempDir(t, 'sp-s3-codex-reconnect-');
  const transcript = path.join(repo, 'codex-reconnect.jsonl');
  writeJsonl(transcript, [
    { type: 'thread.started', thread_id: 'thr_reconn' },
    { type: 'turn.started' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'error', message: 'Reconnecting... 401 unauthorized: 402 deactivated_workspace' },
    { type: 'turn.failed', error: { message: '401 unauthorized: 402 deactivated_workspace' } },
  ]);

  const diag = diagnoseTrace({ repoDir: repo, transcriptPath: transcript });
  assert.equal(diag.ok, true);
  assert.equal(diag.parse_errors, 0);
  assert.equal(diag.summary.status, 'attention');
  assert.equal(diag.host_errors.length, 7);
  assert.equal(diag.summary.host_errors, 7);
  assert.ok(diag.host_errors.every((e) => e.code === 'E10' && e.reason_code === 'E10_AUTH_FAILED'));
  assert.equal(diag.premise_traps.length, 0, JSON.stringify(diag.premise_traps));
  assert.equal(diag.summary.e03_loops, 0);
  assert.ok(diag.recommended_levers.some((l) => l.trigger === 'host_error:E10'));
});

// ============================================================================
// 5. Plan Preview Static Assets & plan init test/ vs tests/
// ============================================================================

test('S3-5a: plan preview serves contained sibling CSS/JS/PNG/JSON assets for HTML and blocks traversal/symlinks', async (t) => {
  const outer = makeTempDir(t, 'sp-s3-preview-outer-');
  const siteDir = path.join(outer, 'site');
  fs.mkdirSync(path.join(siteDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(outer, 'secret.json'), '{"secret":"nope"}\n', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><script src="app.js"></script></body></html>', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'styles.css'), 'body { color: navy; }\n', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'app.js'), 'console.log("hi");\n', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'assets', 'data.json'), '{"ok":true}\n', 'utf8');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  fs.writeFileSync(path.join(siteDir, 'assets', 'pixel.png'), pngBytes);
  fs.writeFileSync(path.join(siteDir, 'notes.txt'), 'not allowlisted\n', 'utf8');

  let symlinkCreated = false;
  try {
    fs.symlinkSync(path.join(outer, 'secret.json'), path.join(siteDir, 'leak.json'));
    symlinkCreated = true;
  } catch {
    // Some Windows environments without Developer Mode restrict file symlinks
  }

  const srv = await startPlanPreviewServer({
    repoDir: outer,
    filePath: path.join(siteDir, 'index.html'),
    host: '127.0.0.1',
    port: 0,
    noOpen: true,
    once: false,
  });
  assert.equal(srv.ok, true);
  t.after(() => srv.close({ force: true }));

  const cssRes = await fetch(`${srv.url}styles.css`);
  assert.equal(cssRes.status, 200);
  assert.match(cssRes.headers.get('content-type') || '', /text\/css/i);
  assert.match(await cssRes.text(), /color: navy/);

  const jsRes = await fetch(`${srv.url}app.js`);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get('content-type') || '', /javascript/i);

  const jsonRes = await fetch(`${srv.url}assets/data.json`);
  assert.equal(jsonRes.status, 200);
  assert.deepEqual(await jsonRes.json(), { ok: true });

  const pngRes = await rawHttpGet(srv.port, '/assets/pixel.png');
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers['content-type'], 'image/png');
  assert.deepEqual(pngRes.body, pngBytes);

  // Disallowed extension -> 404
  const txtRes = await fetch(`${srv.url}notes.txt`);
  assert.equal(txtRes.status, 404);

  // Path traversal attempts -> 403
  const trav1 = await rawHttpGet(srv.port, '/../secret.json');
  assert.equal(trav1.status, 403);
  const trav2 = await rawHttpGet(srv.port, '/%2e%2e/secret.json');
  assert.equal(trav2.status, 403);

  // Escaping symlink -> 403
  if (symlinkCreated) {
    const symRes = await rawHttpGet(srv.port, '/leak.json');
    assert.equal(symRes.status, 403);
  }
});

test('S3-5b: initPlan matches default red_test to test/ vs tests/ inside allowed_paths', (t) => {
  const repoTest = initGitRepo(t, { 'src/app.mjs': 'export const a = 1;\n', 'test/a.test.mjs': '' });
  fs.mkdirSync(path.join(repoTest, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoTest, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'ctr-test-dir',
      revision: 1,
      active: true,
      intent: 'Use singular test dir',
      goal: 'Use singular test dir',
      endpoint: 'implement-and-verify',
      authority: { allow_write: true },
      scope: { allowed_paths: ['src/', 'test/'] },
      verification: { strategy: 'cli', driver: 'node --test test/*.test.mjs' },
    }, null, 2),
  );
  const planTest = initPlan({ repoDir: repoTest, dryRun: true });
  assert.equal(planTest.ok, true);
  assert.equal(planTest.plan.slices[0].red_test, 'test/slice-1.test.mjs');

  const repoTests = initGitRepo(t, { 'src/app.mjs': 'export const a = 1;\n', 'tests/a.test.mjs': '' });
  fs.mkdirSync(path.join(repoTests, '.stackpowers'), { recursive: true });
  fs.writeFileSync(
    path.join(repoTests, '.stackpowers', 'contract.json'),
    JSON.stringify({
      id: 'ctr-tests-dir',
      revision: 1,
      active: true,
      intent: 'Use plural tests dir',
      goal: 'Use plural tests dir',
      endpoint: 'implement-and-verify',
      authority: { allow_write: true },
      scope: { allowed_paths: ['src/', 'tests/'] },
      verification: { strategy: 'cli', driver: 'node --test tests/*.test.mjs' },
    }, null, 2),
  );
  const planTests = initPlan({ repoDir: repoTests, dryRun: true });
  assert.equal(planTests.ok, true);
  assert.equal(planTests.plan.slices[0].red_test, 'tests/slice-1.test.mjs');
});
