// Consolidated domain test suite: mcp-server-and-parity.test.mjs
// Merged from: m6-v0311-mcp-server.test.mjs, m-v0312-mcp-hardening.test.mjs, m-v040-mcp-parity.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { resolveRepoDir } from '../tools/lib/mcp/repo-context.mjs';
import { startMcpServer } from '../tools/lib/mcp/server.mjs';
import { MCP_TOOLS } from '../tools/lib/mcp/tools.mjs';

// ============================================================================
// Section: m6-v0311-mcp-server.test.mjs
// ============================================================================
{
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepoFixture(t) {
  const repoDir = makeTempDir(t, 'sp-mcp-repo-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'mcp-test@example.com']);
  git(repoDir, ['config', 'user.name', 'MCP Test']);

  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'mcp-fixture', version: '1.0.0' }, null, 2), 'utf8');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'verify', 'run.mjs'),
    [
      "import { add } from '../src/app.mjs';",
      'const ok = add(2, 3) === 5;',
      "console.log(JSON.stringify({ verdict: ok ? 'PASS' : 'FAIL', properties: ['calc-add'] }));",
      'process.exit(ok ? 0 : 1);',
    ].join('\n') + '\n',
    'utf8',
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial fixture']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']);

  // Create second commit with contract, feature-map, and in-scope change
  fs.mkdirSync(path.join(repoDir, '.stackpowers'), { recursive: true });
  const contract = {
    id: 'mcp-e2e-1',
    revision: 1,
    intent: 'Keep add helper accurate and verified',
    goal: 'Verify src/app.mjs add helper via real driver',
    non_goals: ['Do not add telemetry or billing layers'],
    invariants: ['add(2, 3) === 5'],
    acceptance: ['verify/run.mjs exits 0 with PASS'],
    verification: { strategy: 'real-driver', driver: 'verify/run.mjs' },
    scope: { allowed_paths: ['src/**', 'verify/**', '.stackpowers/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, owner: 'worker-1' },
    budget: { max_retries: 2 },
    base_sha: baseSha,
  };
  const featureMap = {
    version: '1.0.0',
    features: [
      {
        id: 'calc-add',
        surface: 'src/app.mjs',
        watched_paths: ['src/app.mjs'],
        driver: { command: 'verify/run.mjs', runtime: 'node', args: [] },
      },
    ],
  };
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  fs.writeFileSync(path.join(repoDir, '.stackpowers', 'feature-map.json'), JSON.stringify(featureMap, null, 2), 'utf8');
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'feat: coerce numeric inputs in add']);

  return { repoDir, baseSha, headSha: git(repoDir, ['rev-parse', 'HEAD']) };
}

function createMcpProcess(t, args = []) {
  const child = spawn(process.execPath, [SP_CLI, 'mcp', ...args], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let outBuf = Buffer.alloc(0);
  let stderrText = '';
  const waiters = [];

  const notify = () => {
    while (waiters.length > 0) {
      const next = waiters[0];
      const extracted = next.tryExtract();
      if (extracted === undefined) break;
      waiters.shift();
      clearTimeout(next.timer);
      next.resolve(extracted);
    }
  };

  child.stdout.on('data', (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    notify();
  });
  child.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  const waitFor = (tryExtract, label, timeoutMs = 10000) =>
    new Promise((resolve, reject) => {
      const immediate = tryExtract();
      if (immediate !== undefined) return resolve(immediate);
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${label}. buffered=${outBuf.toString('utf8') || '<empty>'} stderr=${stderrText}`));
      }, timeoutMs);
      waiters.push({ tryExtract, resolve, reject, timer });
    });

  const readNdjson = () =>
    waitFor(() => {
      const idx = outBuf.indexOf(0x0a);
      if (idx === -1) return undefined;
      const line = outBuf.subarray(0, idx).toString('utf8').replace(/\r$/, '');
      outBuf = outBuf.subarray(idx + 1);
      return JSON.parse(line);
    }, 'NDJSON response');

  const readFramed = () =>
    waitFor(() => {
      const headerEnd = outBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return undefined;
      const headers = outBuf.subarray(0, headerEnd).toString('utf8');
      const m = headers.match(/^Content-Length:\s*(\d+)$/i);
      assert.ok(m, `Expected Content-Length header, got: ${headers}`);
      const len = Number.parseInt(m[1], 10);
      const start = headerEnd + 4;
      if (outBuf.length < start + len) return undefined;
      const body = outBuf.subarray(start, start + len).toString('utf8');
      outBuf = outBuf.subarray(start + len);
      return JSON.parse(body);
    }, 'Content-Length framed response');

  const sendNdjson = (msg) => {
    const raw = typeof msg === 'string' ? msg : JSON.stringify(msg);
    child.stdin.write(`${raw}\n`);
  };

  const sendFramed = (msg, { split = false } = {}) => {
    const raw = typeof msg === 'string' ? msg : JSON.stringify(msg);
    const frame = `Content-Length: ${Buffer.byteLength(raw, 'utf8')}\r\n\r\n${raw}`;
    if (!split) {
      child.stdin.write(frame);
      return;
    }
    const mid = Math.floor(frame.length / 2);
    child.stdin.write(frame.slice(0, mid));
    setTimeout(() => child.stdin.write(frame.slice(mid)), 10);
  };

  const close = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null) return resolve({ code: child.exitCode, stderr: stderrText, trailing: outBuf.toString('utf8') });
      child.once('close', (code) => resolve({ code, stderr: stderrText, trailing: outBuf.toString('utf8') }));
      child.stdin.end();
    });

  t.after(() => {
    if (child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  });

  return { sendNdjson, readNdjson, sendFramed, readFramed, close };
}

test('CLI: sp mcp --list-tools [--json], --help, and unknown subcommand exit cleanly', () => {
  const listJson = spawnSync(process.execPath, [SP_CLI, 'mcp', '--list-tools', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(listJson.status, 0, listJson.stderr);
  const parsed = JSON.parse(listJson.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.server, 'stackpowers');
  assert.equal(parsed.count, 9);
  assert.deepEqual(
    parsed.tools.map((t) => t.name),
    ['sp_init', 'sp_doctor', 'sp_contract_status', 'sp_verify_run', 'sp_scope_review', 'sp_gate_evaluate', 'sp_checkpoint_save', 'sp_checkpoint_reconcile', 'sp_ketchup'],
  );

  const listHuman = spawnSync(process.execPath, [SP_CLI, 'mcp', '--list-tools'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(listHuman.status, 0, listHuman.stderr);
  assert.match(listHuman.stdout, /mcp tools \(9\):/);
  assert.match(listHuman.stdout, /sp_gate_evaluate/);

  const helpRes = spawnSync(process.execPath, [SP_CLI, 'mcp', '--help', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.equal(JSON.parse(helpRes.stdout).command, 'mcp');

  const badSub = spawnSync(process.execPath, [SP_CLI, 'mcp', 'bogus', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(badSub.status, 2);
  assert.match(JSON.parse(badSub.stdout).error, /Unknown mcp subcommand/i);
});

test('E2E stdio (newline-delimited): initialize, tools/list, all 6 T0 tools, and error recovery', async (t) => {
  const { repoDir, baseSha, headSha } = initGitRepoFixture(t);
  const client = createMcpProcess(t, ['--repo', repoDir]);

  // 1. initialize + notifications/initialized (must produce NO output) + ping
  client.sendNdjson({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } } });
  const initRes = await client.readNdjson();
  assert.equal(initRes.jsonrpc, '2.0');
  assert.equal(initRes.id, 1);
  assert.equal(initRes.result.protocolVersion, '2025-03-26');
  assert.deepEqual(initRes.result.capabilities, { tools: {} });
  assert.equal(initRes.result.serverInfo.name, 'stackpowers');
  assert.ok(typeof initRes.result.serverInfo.version === 'string' && initRes.result.serverInfo.version.length > 0);

  client.sendNdjson({ jsonrpc: '2.0', method: 'notifications/initialized' });
  client.sendNdjson({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const pingRes = await client.readNdjson();
  assert.equal(pingRes.id, 2);
  assert.deepEqual(pingRes.result, {});

  // 2. tools/list
  client.sendNdjson({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const listRes = await client.readNdjson();
  assert.equal(listRes.id, 3);
  assert.equal(listRes.result.tools.length, 9);
  for (const tool of listRes.result.tools) {
    assert.equal(tool.inputSchema.type, 'object');
  }

  // 3. sp_init (against a fresh temp repo to verify .stackpowers/ + .gitignore creation)
  const freshRepo = makeTempDir(t, 'sp-mcp-fresh-');
  fs.writeFileSync(path.join(freshRepo, 'package.json'), '{"name":"fresh"}', 'utf8');
  client.sendNdjson({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'sp_init', arguments: { repo_dir: freshRepo } } });
  const initToolRes = await client.readNdjson();
  assert.equal(initToolRes.id, 4);
  assert.equal(initToolRes.result.isError, false);
  const initPayload = JSON.parse(initToolRes.result.content[0].text);
  assert.equal(initPayload.ok, true);
  assert.equal(initPayload.stackpowers_created, true);
  assert.equal(initPayload.gitignore_updated, true);
  assert.deepEqual(initPayload.detected_stacks, ['javascript']);
  assert.equal(fs.existsSync(path.join(freshRepo, '.stackpowers', 'runs')), true);

  // 4. sp_doctor
  client.sendNdjson({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'sp_doctor', arguments: { repo_dir: repoDir } } });
  const docRes = await client.readNdjson();
  assert.equal(docRes.id, 5);
  assert.equal(docRes.result.isError, false);
  const docPayload = JSON.parse(docRes.result.content[0].text);
  assert.equal(docPayload.ok, true);
  assert.equal(docPayload.node.ok, true);
  assert.equal(docPayload.repo.has_git, true);
  assert.equal(docPayload.repo.has_stackpowers_dir, true);
  assert.equal(docPayload.hooks.all_present_and_valid, true);

  // 5. sp_verify_run (async driver run writing receipt bound to clean git HEAD)
  const receiptRel = '.stackpowers/runs/mcp-receipt.json';
  client.sendNdjson({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {
      name: 'sp_verify_run',
      arguments: {
        repo_dir: repoDir,
        feature_id: 'calc-add',
        out_path: receiptRel,
        actor: 'mcp-verifier',
      },
    },
  });
  const verifyRes = await client.readNdjson();
  assert.equal(verifyRes.id, 6);
  assert.equal(verifyRes.result.isError, false);
  const verifyPayload = JSON.parse(verifyRes.result.content[0].text);
  assert.equal(verifyPayload.ok, true);
  assert.equal(verifyPayload.verdict, 'PASS');
  assert.equal(verifyPayload.receipt.artifact.kind, 'git-commit');
  assert.equal(verifyPayload.receipt.artifact.identity, headSha);
  assert.equal(verifyPayload.receipt.actor, 'mcp-verifier');
  assert.equal(fs.existsSync(path.join(repoDir, receiptRel)), true);

  // 6. sp_contract_status (reads active contract + honest ketchup validated status)
  client.sendNdjson({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'sp_contract_status', arguments: { repo_dir: repoDir } } });
  const statusRes = await client.readNdjson();
  assert.equal(statusRes.id, 7);
  assert.equal(statusRes.result.isError, false);
  const statusPayload = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusPayload.ok, true);
  assert.equal(statusPayload.has_contract, true);
  assert.equal(statusPayload.active, true);
  assert.equal(statusPayload.contract.id, 'mcp-e2e-1');
  assert.equal(statusPayload.ketchup.verdict, 'PASS');
  assert.equal(statusPayload.ketchup.receipt_valid, true);
  assert.equal(statusPayload.ketchup.receipt_fresh, true);

  // 7. sp_scope_review (clean in-scope commit diff)
  client.sendNdjson({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'sp_scope_review', arguments: { repo_dir: repoDir, diff_base: baseSha } },
  });
  const scopeRes = await client.readNdjson();
  assert.equal(scopeRes.id, 8);
  assert.equal(scopeRes.result.isError, false);
  const scopePayload = JSON.parse(scopeRes.result.content[0].text);
  assert.equal(scopePayload.ok, true);
  assert.equal(scopePayload.verdict, 'PASS');

  // 8. sp_gate_evaluate (passes against fresh receipt + contract + diff_base)
  client.sendNdjson({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: {
      name: 'sp_gate_evaluate',
      arguments: { repo_dir: repoDir, receipt_path: receiptRel, diff_base: baseSha },
    },
  });
  const gateRes = await client.readNdjson();
  assert.equal(gateRes.id, 9);
  assert.equal(gateRes.result.isError, false);
  const gatePayload = JSON.parse(gateRes.result.content[0].text);
  assert.equal(gatePayload.verdict, 'PASS');
  assert.equal(gatePayload.exitCode, 0);

  // 9. Error resilience: malformed JSON (-32700), unknown method (-32601), unknown tool (-32602), invalid params (-32602)
  client.sendNdjson('{not valid json');
  const parseErr = await client.readNdjson();
  assert.equal(parseErr.id, null);
  assert.equal(parseErr.error.code, -32700);

  client.sendNdjson({ jsonrpc: '2.0', id: 10, method: 'resources/does_not_exist' });
  const methodErr = await client.readNdjson();
  assert.equal(methodErr.id, 10);
  assert.equal(methodErr.error.code, -32601);

  client.sendNdjson({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'sp_nonexistent', arguments: {} } });
  const toolErr = await client.readNdjson();
  assert.equal(toolErr.id, 11);
  assert.equal(toolErr.error.code, -32602);

  client.sendNdjson({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'sp_doctor', arguments: { repo_dir: 12345 } } });
  const paramErr = await client.readNdjson();
  assert.equal(paramErr.id, 12);
  assert.equal(paramErr.error.code, -32602);

  // Server still alive after all errors
  client.sendNdjson({ jsonrpc: '2.0', id: 13, method: 'ping' });
  const finalPing = await client.readNdjson();
  assert.equal(finalPing.id, 13);
  assert.deepEqual(finalPing.result, {});

  const exit = await client.close();
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(exit.stderr, '');
  assert.equal(exit.trailing, '');
});

test('E2E stdio (Content-Length framed): chunked frames, UTF-8 byte lengths, errors, and tool calls', async (t) => {
  const { repoDir } = initGitRepoFixture(t);
  const client = createMcpProcess(t, ['--repo', repoDir]);

  // Split across chunks with multi-byte UTF-8 client name to verify byte-accurate Content-Length
  client.sendFramed(
    { jsonrpc: '2.0', id: 'cl-1', method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: 'cursor-kiểm-tra', version: '1.0' } } },
    { split: true },
  );
  const initRes = await client.readFramed();
  assert.equal(initRes.id, 'cl-1');
  assert.equal(initRes.result.protocolVersion, '2024-11-05');
  assert.equal(initRes.result.serverInfo.name, 'stackpowers');

  client.sendFramed({ jsonrpc: '2.0', method: 'notifications/initialized' });
  client.sendFramed({ jsonrpc: '2.0', id: 'cl-2', method: 'tools/list' });
  const listRes = await client.readFramed();
  assert.equal(listRes.id, 'cl-2');
  assert.equal(listRes.result.tools.length, 9);

  client.sendFramed({ jsonrpc: '2.0', id: 'cl-3', method: 'tools/call', params: { name: 'sp_contract_status', arguments: {} } });
  const statusRes = await client.readFramed();
  assert.equal(statusRes.id, 'cl-3');
  const statusPayload = JSON.parse(statusRes.result.content[0].text);
  assert.equal(statusPayload.has_contract, true);
  assert.equal(statusPayload.contract.id, 'mcp-e2e-1');

  client.sendFramed('{broken');
  const parseErr = await client.readFramed();
  assert.equal(parseErr.id, null);
  assert.equal(parseErr.error.code, -32700);

  client.sendFramed({ jsonrpc: '2.0', id: 'cl-4', method: 'unknown/method' });
  const methodErr = await client.readFramed();
  assert.equal(methodErr.id, 'cl-4');
  assert.equal(methodErr.error.code, -32601);

  const exit = await client.close();
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(exit.stderr, '');
  assert.equal(exit.trailing, '');
});

test('Unit exports: MCP_TOOLS, handleMcpRequest, and startMcpServer work in-process with PassThrough streams', async (t) => {
  assert.equal(MCP_TOOLS.length, 9);
  const badReq = await handleMcpRequest({ jsonrpc: '1.0', id: 1, method: 'ping' });
  assert.equal(badReq.error.code, -32600);
  const notif = await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif, null);

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks = [];
  stdout.on('data', (c) => chunks.push(c.toString('utf8')));

  const serverDone = startMcpServer({ defaultRepoDir: makeTempDir(t, 'sp-mcp-unit-'), stdin, stdout });
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  stdin.end();
  await serverDone;

  const lines = chunks.join('').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]), { jsonrpc: '2.0', id: 1, result: {} });
});

test('E2E guardrails: sp_scope_review and sp_gate_evaluate reject out-of-scope edits and sp_verify_run supports explicit driver_path', async (t) => {
  const { repoDir, baseSha } = initGitRepoFixture(t);
  const client = createMcpProcess(t, ['--repo', repoDir]);

  // Introduce and commit an out-of-scope file, then verify with explicit driver_path
  fs.mkdirSync(path.join(repoDir, 'outside'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'outside', 'rogue.mjs'), 'export const rogue = true;\n', 'utf8');
  git(repoDir, ['add', 'outside/rogue.mjs']);
  git(repoDir, ['commit', '-m', 'chore: add out-of-scope file']);

  const receiptRel = '.stackpowers/runs/direct-receipt.json';
  client.sendNdjson({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'sp_verify_run',
      arguments: { repo_dir: repoDir, driver_path: 'verify/run.mjs', out_path: receiptRel },
    },
  });
  const verifyRes = await client.readNdjson();
  const verifyPayload = JSON.parse(verifyRes.result.content[0].text);
  assert.equal(verifyPayload.verdict, 'PASS');

  client.sendNdjson({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'sp_scope_review', arguments: { repo_dir: repoDir, diff_base: baseSha } },
  });
  const scopeRes = await client.readNdjson();
  const scopePayload = JSON.parse(scopeRes.result.content[0].text);
  assert.equal(scopePayload.verdict, 'FAIL');
  assert.ok(scopePayload.extra.some((e) => e.file === 'outside/rogue.mjs'));

  client.sendNdjson({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'sp_gate_evaluate', arguments: { repo_dir: repoDir, receipt_path: receiptRel, diff_base: baseSha } },
  });
  const gateRes = await client.readNdjson();
  const gatePayload = JSON.parse(gateRes.result.content[0].text);
  assert.equal(gatePayload.verdict, 'FAIL');
  assert.equal(gatePayload.exitCode, 1);
  assert.ok(gatePayload.violations.some((v) => v.code === 'E09_OUT_OF_SCOPE_PATH'));

  const exit = await client.close();
  assert.equal(exit.code, 0, exit.stderr);
  assert.equal(exit.stderr, '');
});

test('MCP resolveRepoDir rejects omitted repo_dir when cwd defaults to non-git installed plugin root', async (t) => {
  const fakePluginRoot = makeTempDir(t, 'sp-mcp-plugin-root-');
  const blocked = resolveRepoDir({}, { defaultRepoDir: fakePluginRoot, pluginRoot: fakePluginRoot });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /Explicit repo_dir is required/i);

  const explicit = resolveRepoDir({ repo_dir: fakePluginRoot }, { defaultRepoDir: fakePluginRoot, pluginRoot: fakePluginRoot });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.repoDir, path.resolve(fakePluginRoot));

  const resp = await handleMcpRequest(
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'sp_doctor', arguments: {} } },
    { defaultRepoDir: fakePluginRoot, pluginRoot: fakePluginRoot },
  );
  assert.equal(resp.result.isError, true);
  const payload = JSON.parse(resp.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /Explicit repo_dir is required/i);
});
}

// ============================================================================
// Section: m-v0312-mcp-hardening.test.mjs
// ============================================================================
{
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SP_CLI = path.join(REPO_ROOT, 'bin', 'sp.mjs');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 }));
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const real = (p) => fs.realpathSync.native(p);

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

// A committed repo whose .stackpowers/ is ignored, so linked worktrees must inherit it.
function initRepo(t, { contract = {} } = {}) {
  const repoDir = makeTempDir(t, 'sp-mcp-hard-');
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'mcp-hard@example.com']);
  git(repoDir, ['config', 'user.name', 'MCP Hard']);
  fs.writeFileSync(path.join(repoDir, '.gitignore'), '.stackpowers/\n', 'utf8');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'verify'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'app.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'verify', 'run.mjs'),
    "import { add } from '../src/app.mjs';\nconst ok = add(2, 3) === 5;\nconsole.log(JSON.stringify({ verdict: ok ? 'PASS' : 'FAIL', properties: ['calc-add'] }));\nprocess.exit(ok ? 0 : 1);\n",
    'utf8',
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: fixture']);
  const contractPath = path.join(repoDir, '.stackpowers', 'contract.json');
  writeJson(contractPath, {
    id: 'mcp-hard-1',
    revision: 1,
    intent: 'Keep add helper accurate and verified',
    goal: 'Verify src/app.mjs add helper via real driver',
    non_goals: ['telemetry'],
    invariants: ['add(2, 3) === 5'],
    acceptance: ['verify/run.mjs exits 0 with PASS'],
    verification: { strategy: 'real-driver', driver: 'verify/run.mjs' },
    scope: { allowed_paths: ['src/**', 'verify/**'] },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, owner: 'worker-1' },
    budget: { max_retries: 2 },
    ...contract,
  });
  return { repoDir, contractPath };
}

function startServer(t) {
  const child = spawn(process.execPath, [SP_CLI, 'mcp'], { cwd: REPO_ROOT, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let out = Buffer.alloc(0);
  let stderr = '';
  let waiter = null;
  const pump = () => {
    if (!waiter) return;
    let msg;
    if (/^Content-Length:/i.test(out.subarray(0, 15).toString('utf8'))) {
      const end = out.indexOf('\r\n\r\n');
      if (end === -1) return;
      const len = Number(/Content-Length:\s*(\d+)/i.exec(out.subarray(0, end).toString('utf8'))[1]);
      if (out.length < end + 4 + len) return;
      msg = { framing: 'content-length', body: out.subarray(end + 4, end + 4 + len).toString('utf8') };
      out = out.subarray(end + 4 + len);
    } else {
      const idx = out.indexOf(0x0a);
      if (idx === -1) return;
      msg = { framing: 'ndjson', body: out.subarray(0, idx).toString('utf8') };
      out = out.subarray(idx + 1);
    }
    const { resolve, timer } = waiter;
    waiter = null;
    clearTimeout(timer);
    resolve({ ...JSON.parse(msg.body), _framing: msg.framing });
  };
  child.stdout.on('data', (chunk) => { out = Buffer.concat([out, chunk]); pump(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  t.after(() => { if (child.exitCode === null) child.kill(); });

  const read = (timeoutMs = 20000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout; exit=${child.exitCode} stderr=${stderr}`)), timeoutMs);
    waiter = { resolve, timer };
    pump();
  });
  const write = (data) => new Promise((resolve, reject) => {
    child.stdin.write(data, (err) => (err ? reject(err) : resolve()));
  });
  let nextId = 1;
  const call = async (name, args) => {
    const id = nextId++;
    await write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
    const res = await read();
    assert.equal(res.id, id);
    assert.ok(res.result, `expected tool result, got ${JSON.stringify(res)}`);
    return { isError: res.result.isError, payload: JSON.parse(res.result.content[0].text) };
  };
  return { child, read, write, call, stderr: () => stderr };
}

test('contract lookup: linked worktree inherits the main checkout contract', async (t) => {
  const { repoDir, contractPath } = initRepo(t);
  const wtDir = path.join(makeTempDir(t, 'sp-mcp-wt-'), 'wt');
  git(repoDir, ['worktree', 'add', '-b', 'lane', wtDir]);
  assert.equal(fs.existsSync(path.join(wtDir, '.stackpowers', 'contract.json')), false);

  const server = startServer(t);
  const status = await server.call('sp_contract_status', { repo_dir: wtDir });
  assert.equal(status.payload.has_contract, true, JSON.stringify(status.payload));
  assert.equal(real(status.payload.contract_path), real(contractPath));
  assert.equal(status.payload.contract.id, 'mcp-hard-1');

  const scope = await server.call('sp_scope_review', { repo_dir: wtDir });
  assert.doesNotMatch(String(scope.payload.error || ''), /not found/i);
  assert.ok(scope.payload.verdict, JSON.stringify(scope.payload));
});

test('sp_verify_run: command-form contract drivers run and bind the declared command', async (t) => {
  const shipDir = makeTempDir(t, 'sp-mcp-ship-');
  fs.cpSync(path.join(REPO_ROOT, 'fixtures', 'shipping-repo'), shipDir, { recursive: true });
  git(shipDir, ['init', '-b', 'main']);
  git(shipDir, ['config', 'user.email', 'mcp-hard@example.com']);
  git(shipDir, ['config', 'user.name', 'MCP Hard']);
  git(shipDir, ['add', '.']);
  git(shipDir, ['commit', '-m', 'chore: shipping fixture']);
  const declared = JSON.parse(fs.readFileSync(path.join(shipDir, 'contract.json'), 'utf8')).verification.driver;
  assert.equal(declared, 'node --test test/unit.test.mjs');

  const server = startServer(t);
  const ship = await server.call('sp_verify_run', { repo_dir: shipDir, contract_path: 'contract.json' });
  assert.equal(ship.isError, false, JSON.stringify(ship.payload));
  assert.equal(ship.payload.verdict, 'PASS', JSON.stringify(ship.payload));
  assert.equal(ship.payload.receipt.command, declared);

  // Plain "node <script> <args>" keeps the script as the verifier path.
  const { repoDir } = initRepo(t, { contract: { verification: { strategy: 'real-driver', driver: 'node verify/run.mjs' } } });
  const plain = await server.call('sp_verify_run', { repo_dir: repoDir });
  assert.equal(plain.payload.verdict, 'PASS', JSON.stringify(plain.payload));
  assert.equal(plain.payload.receipt.command, 'node verify/run.mjs');
  assert.equal(plain.payload.receipt.verifier.id, 'run.mjs');

  // Shell text is never executed.
  writeJson(path.join(repoDir, '.stackpowers', 'contract.json'), {
    ...JSON.parse(fs.readFileSync(path.join(repoDir, '.stackpowers', 'contract.json'), 'utf8')),
    verification: { driver: 'node verify/run.mjs; rm -rf src' },
  });
  const shell = await server.call('sp_verify_run', { repo_dir: repoDir });
  assert.equal(shell.isError, true);
  assert.equal(shell.payload.code, 'E06_UNRESOLVED_DRIVER');
  assert.ok(fs.existsSync(path.join(repoDir, 'src', 'app.mjs')));
});

test('sp_verify_run: driver flag allowlist rejects inline eval, loader, require, and URI specifiers', async (t) => {
  const { repoDir, contractPath } = initRepo(t);
  const baseContract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  const server = startServer(t);
  const marker = path.join(repoDir, 'pwned.txt');

  const evilDrivers = [
    'node --import=data:text/javascript,console.log%281%29 dummy.mjs',
    'node --import ./evil.mjs d.mjs',
    'node -pe 0',
    'node -r ./evil.cjs dummy.mjs',
    'node --require ./evil.cjs dummy.mjs',
    'node --loader ./evil.mjs dummy.mjs',
    'node --experimental-loader ./evil.mjs dummy.mjs',
    'node --env-file .env dummy.mjs',
    'node --input-type=module dummy.mjs',
    'node data:text/javascript,0',
    'node file:///etc/passwd',
    'python3 -mhttp.server',
    'python3 -m http.server',
    'python -c print',
    'go run -exec=sh foo.go',
    'go run -exec sh foo.go',
  ];

  for (const driver of evilDrivers) {
    writeJson(contractPath, { ...baseContract, verification: { strategy: 'real-driver', driver } });
    const res = await server.call('sp_verify_run', { repo_dir: repoDir });
    assert.equal(res.isError, true, `${driver}: ${JSON.stringify(res.payload)}`);
    assert.equal(res.payload.code, 'E06_UNRESOLVED_DRIVER', `${driver}: ${JSON.stringify(res.payload)}`);
  }
  assert.equal(fs.existsSync(marker), false);
});

test('E15: read-only active contract denies sp_init and sp_verify_run writes', async (t) => {
  const { repoDir } = initRepo(t, { contract: { endpoint: 'review', authority: 'read-only' } });
  const gitignoreBefore = fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8');
  const server = startServer(t);

  const init = await server.call('sp_init', { repo_dir: repoDir });
  assert.equal(init.isError, true, JSON.stringify(init.payload));
  assert.equal(init.payload.code, 'E15');
  assert.equal(init.payload.verdict, 'BLOCKED');
  assert.equal(fs.readFileSync(path.join(repoDir, '.gitignore'), 'utf8'), gitignoreBefore);
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers', 'runs')), false);

  const preview = await server.call('sp_init', { repo_dir: repoDir, dry_run: true });
  assert.equal(preview.isError, false, JSON.stringify(preview.payload));

  const verify = await server.call('sp_verify_run', { repo_dir: repoDir, driver_path: 'verify/run.mjs', out_path: '.stackpowers/receipt.json' });
  assert.equal(verify.isError, true, JSON.stringify(verify.payload));
  assert.equal(verify.payload.code, 'E15');
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers', 'receipt.json')), false);

  // A linked worktree inherits the read-only ceiling.
  const wtDir = path.join(makeTempDir(t, 'sp-mcp-ro-wt-'), 'wt');
  git(repoDir, ['worktree', 'add', '-b', 'ro-lane', wtDir]);
  const wtInit = await server.call('sp_init', { repo_dir: wtDir });
  assert.equal(wtInit.payload.code, 'E15');
  assert.equal(fs.existsSync(path.join(wtDir, '.stackpowers')), false);

  // Positive control: a write-authorized contract still initializes and verifies.
  const writable = initRepo(t);
  const ok = await server.call('sp_init', { repo_dir: writable.repoDir });
  assert.equal(ok.isError, false, JSON.stringify(ok.payload));
  const run = await server.call('sp_verify_run', { repo_dir: writable.repoDir });
  assert.equal(run.payload.verdict, 'PASS', JSON.stringify(run.payload));
});

test('E15: sp_verify_run enforces explicit read-only contract_path, missing authority, and out_path confinement', async (t) => {
  const server = startServer(t);

  // 1. Explicit read-only contract_path in a repo without default .stackpowers/contract.json.
  const { repoDir: noDefaultDir, contractPath: defaultFile } = initRepo(t);
  fs.rmSync(defaultFile);
  const explicitRo = path.join(noDefaultDir, 'ro-contract.json');
  writeJson(explicitRo, {
    id: 'explicit-ro',
    revision: 1,
    endpoint: 'review',
    authority: 'read-only',
    verification: { strategy: 'real-driver', driver: 'verify/run.mjs' },
  });
  const byPath = await server.call('sp_verify_run', {
    repo_dir: noDefaultDir,
    contract_path: 'ro-contract.json',
    out_path: '.stackpowers/receipt.json',
  });
  assert.equal(byPath.isError, true, JSON.stringify(byPath.payload));
  assert.equal(byPath.payload.code, 'E15');
  assert.equal(fs.existsSync(path.join(noDefaultDir, '.stackpowers', 'receipt.json')), false);

  // 2. Contract missing both endpoint and authority fails closed with E15.
  const { repoDir: missingAuthDir, contractPath: missingAuthFile } = initRepo(t);
  writeJson(missingAuthFile, {
    id: 'missing-auth',
    revision: 1,
    verification: { strategy: 'real-driver', driver: 'verify/run.mjs' },
  });
  const initMissing = await server.call('sp_init', { repo_dir: missingAuthDir });
  assert.equal(initMissing.isError, true, JSON.stringify(initMissing.payload));
  assert.equal(initMissing.payload.code, 'E15');
  const verifyMissing = await server.call('sp_verify_run', { repo_dir: missingAuthDir });
  assert.equal(verifyMissing.isError, true, JSON.stringify(verifyMissing.payload));
  assert.equal(verifyMissing.payload.code, 'E15');

  // 3. out_path escaping repo_dir via ../ or absolute path is denied without writing.
  const { repoDir: writableDir } = initRepo(t);
  const outsideDir = makeTempDir(t, 'sp-mcp-escape-');
  const absOut = path.join(outsideDir, 'escaped-receipt.json');
  for (const badOut of ['../escaped-receipt.json', absOut]) {
    const escaped = await server.call('sp_verify_run', { repo_dir: writableDir, out_path: badOut });
    assert.equal(escaped.isError, true, `${badOut}: ${JSON.stringify(escaped.payload)}`);
    assert.equal(escaped.payload.code, 'E15', `${badOut}: ${JSON.stringify(escaped.payload)}`);
  }
  assert.equal(fs.existsSync(absOut), false);
  assert.equal(fs.existsSync(path.resolve(writableDir, '../escaped-receipt.json')), false);

  // 4. out_path targeting a nested read-only sub-repo inside a writable parent repo is denied.
  const nestedRo = path.join(writableDir, 'sub-ro');
  fs.mkdirSync(nestedRo, { recursive: true });
  git(nestedRo, ['init', '-b', 'main']);
  writeJson(path.join(nestedRo, '.stackpowers', 'contract.json'), {
    id: 'nested-ro',
    revision: 1,
    endpoint: 'review',
    authority: 'read-only',
  });
  const nestedDenied = await server.call('sp_verify_run', {
    repo_dir: writableDir,
    out_path: 'sub-ro/runs/receipt.json',
  });
  assert.equal(nestedDenied.isError, true, JSON.stringify(nestedDenied.payload));
  assert.equal(nestedDenied.payload.code, 'E15');
  assert.equal(fs.existsSync(path.join(nestedRo, 'runs', 'receipt.json')), false);
});

test('sp_gate_evaluate: discovers runs/ receipts and honors history_path (E03) and approved_by (E05)', async (t) => {
  const { repoDir, contractPath } = initRepo(t);
  const server = startServer(t);
  const run = await server.call('sp_verify_run', { repo_dir: repoDir, out_path: '.stackpowers/runs/attempt-1/receipt.json' });
  assert.equal(run.payload.verdict, 'PASS', JSON.stringify(run.payload));
  assert.equal(fs.existsSync(path.join(repoDir, '.stackpowers', 'receipt.json')), false);

  const gate = await server.call('sp_gate_evaluate', { repo_dir: repoDir });
  assert.equal(gate.isError, false, JSON.stringify(gate.payload));
  assert.equal(gate.payload.verdict, 'PASS', JSON.stringify(gate.payload));
  assert.equal(real(gate.payload.receipt_path), real(path.join(repoDir, '.stackpowers', 'runs', 'attempt-1', 'receipt.json')));

  // Two failures under one premise stop the loop even with a PASS receipt.
  const historyPath = path.join(repoDir, '.stackpowers', 'history.json');
  writeJson(historyPath, [
    { gate: 'unit', premise: 'add() coercion bug', verdict: 'FAIL' },
    { gate: 'unit', premise: 'add() coercion bug', verdict: 'FAIL' },
  ]);
  const looped = await server.call('sp_gate_evaluate', { repo_dir: repoDir, history_path: '.stackpowers/history.json' });
  assert.equal(looped.payload.verdict, 'BLOCKED', JSON.stringify(looped.payload));
  assert.equal(looped.payload.action_required, 'attack-the-premise');
  assert.ok(looped.payload.violations.some((v) => v.code.startsWith('E03')), JSON.stringify(looped.payload.violations));

  writeJson(historyPath, { not: 'an array' });
  const badHistory = await server.call('sp_gate_evaluate', { repo_dir: repoDir, history_path: historyPath });
  assert.equal(badHistory.isError, true);
  assert.match(badHistory.payload.error, /JSON array/);

  // Weakened assertions need an independent approver when gate changes are allowed.
  fs.mkdirSync(path.join(repoDir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), "import assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\nassert.equal(add(2, 3), 5);\nassert.equal(add(1, 1), 2);\n", 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'test: pin add']);
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repoDir, 'test', 'unit.test.mjs'), "import assert from 'node:assert/strict';\nimport { add } from '../src/app.mjs';\nassert.equal(add(2, 3), 5);\n", 'utf8');
  git(repoDir, ['commit', '-am', 'test: drop add(1, 1) check']);
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  writeJson(contractPath, {
    ...contract,
    scope: { allowed_paths: ['src/**', 'verify/**', 'test/**'] },
    authority: { ...contract.authority, allow_gate_change: true },
  });
  const rerun = await server.call('sp_verify_run', { repo_dir: repoDir, out_path: '.stackpowers/runs/attempt-2/receipt.json' });
  assert.equal(rerun.payload.verdict, 'PASS', JSON.stringify(rerun.payload));
  const receiptPath = '.stackpowers/runs/attempt-2/receipt.json';
  const weakened = await server.call('sp_gate_evaluate', { repo_dir: repoDir, receipt_path: receiptPath, diff_base: baseSha });
  assert.equal(weakened.payload.verdict, 'FAIL', JSON.stringify(weakened.payload));
  assert.ok(weakened.payload.violations.some((v) => v.code === 'E05_TEST_WEAKENING'));
  const approved = await server.call('sp_gate_evaluate', { repo_dir: repoDir, receipt_path: receiptPath, diff_base: baseSha, approved_by: 'independent-reviewer' });
  assert.equal(approved.payload.verdict, 'PASS', JSON.stringify(approved.payload));
});

test('stdio framing: frames over 4 MiB are rejected and the server keeps serving', async (t) => {
  const server = startServer(t);
  const pad = 'x'.repeat(4 * 1024 * 1024 + 16);
  const expectTooLarge = (res) => {
    assert.equal(res.id, null, JSON.stringify(res).slice(0, 300));
    assert.equal(res.error?.code, -32600);
    assert.match(res.error.message, /4194304-byte limit/);
  };
  const ping = async (id) => {
    await server.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n`);
    const res = await server.read();
    assert.deepEqual(res, { jsonrpc: '2.0', id, result: {}, _framing: 'ndjson' });
  };

  // Oversized NDJSON line: rejected once, rest of the line discarded, never executed.
  await server.write(`${JSON.stringify({ jsonrpc: '2.0', id: 98, method: 'ping', params: { pad } })}\n`);
  expectTooLarge(await server.read());
  await ping(1);

  // Oversized Content-Length body: rejected from the header, body skipped unparsed.
  const body = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping', params: { pad } });
  await server.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  const framed = await server.read();
  assert.equal(framed._framing, 'content-length');
  delete framed._framing;
  expectTooLarge(framed);
  await ping(2);

  // Unterminated flood: rejected once the cap is crossed, not buffered until the newline.
  await server.write('{"jsonrpc":"2.0","id":97,"method":"ping","params":"');
  for (let i = 0; i < 96; i++) await server.write('y'.repeat(64 * 1024));
  expectTooLarge(await server.read());
  await server.write('"}\n');
  await ping(3);
  assert.equal(server.child.exitCode, null, server.stderr());
});

test('stdio framing: header overflow and huge Content-Length recover cleanly without spurious errors', async (t) => {
  const server = startServer(t);
  const expectTooLargeFramed = (res) => {
    assert.equal(res._framing, 'content-length', JSON.stringify(res));
    assert.equal(res.id, null, JSON.stringify(res));
    assert.equal(res.error?.code, -32600, JSON.stringify(res));
    assert.match(res.error.message, /4194304-byte limit/);
  };
  const pingNdjson = async (id) => {
    await server.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' })}\n`);
    const res = await server.read(5000);
    assert.deepEqual(res, { jsonrpc: '2.0', id, result: {}, _framing: 'ndjson' });
  };
  const pingFramed = async (id) => {
    const raw = JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
    await server.write(`Content-Length: ${Buffer.byteLength(raw, 'utf8')}\r\n\r\n${raw}`);
    const res = await server.read(5000);
    assert.deepEqual(res, { jsonrpc: '2.0', id, result: {}, _framing: 'content-length' });
  };

  // 1. Multi-line CRLF-CRLF header overflow streamed across chunks: no spurious -32700.
  await server.write('Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nX-Pad: ');
  for (let i = 0; i < 4; i++) await server.write('a'.repeat(4096));
  await server.write('\r\nX-Tail: 1\r\n\r\n');
  expectTooLargeFramed(await server.read(5000));
  await pingNdjson(10);

  // 2. Multi-line LF-LF header overflow.
  await server.write(`Content-Type: text/plain\nX-Pad: ${'b'.repeat(12000)}\n\n`);
  expectTooLargeFramed(await server.read(5000));
  await pingNdjson(11);

  // 3. Single-line invalid overflowing header ending with single \n (no blank line).
  await server.write(`Content-Length: ${'9'.repeat(12000)}\n`);
  expectTooLargeFramed(await server.read(5000));
  await pingNdjson(12);

  // 4. Huge multi-MiB headed header flood (exceeding 4 MiB + 8 KiB) does not leak trailing NDJSON errors.
  await server.write('Content-Type: application/json\r\nX-Flood: ');
  for (let i = 0; i < 70; i++) await server.write('z'.repeat(64 * 1024));
  await server.write('\r\n\r\n');
  expectTooLargeFramed(await server.read(5000));
  await pingNdjson(13);

  // 5. Finite huge Content-Length with no body: rejects immediately without locking session.
  await server.write('Content-Length: 999999999999\r\n\r\n');
  expectTooLargeFramed(await server.read(5000));
  await pingNdjson(14);

  // 6. Slightly-over-limit Content-Length with no body followed by framed and NDJSON pings.
  await server.write('Content-Length: 5000000\r\n\r\n');
  expectTooLargeFramed(await server.read(5000));
  await pingFramed(15);

  await server.write('Content-Length: 5000000\r\n\r\n');
  expectTooLargeFramed(await server.read(5000));
  await pingNdjson(16);

  assert.equal(server.child.exitCode, null, server.stderr());
});
}

// ============================================================================
// Section: m-v040-mcp-parity.test.mjs
// ============================================================================
{
function makeRepo(t, contract) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'verify'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'verify', 'csv.mjs'), "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'verify', 'api.mjs'), "process.stdout.write(JSON.stringify({ verdict: 'PASS', observed: 'ok' }));\n", 'utf8');
  if (contract) {
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  }
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

const callTool = async (name, args) => {
  const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { isError: res.result.isError, payload: JSON.parse(res.result.content[0].text) };
};

test('MCP_TOOLS exposes 9 parity tools with explicit readOnlyHint/destructiveHint/idempotentHint annotations', () => {
  assert.equal(MCP_TOOLS.length, 9);
  const byName = new Map(MCP_TOOLS.map((t) => [t.name, t]));
  for (const name of ['sp_doctor', 'sp_contract_status', 'sp_scope_review', 'sp_gate_evaluate', 'sp_checkpoint_reconcile', 'sp_ketchup']) {
    assert.equal(byName.get(name)?.annotations?.readOnlyHint, true, `${name} should be readOnlyHint: true`);
    assert.equal(typeof byName.get(name)?.annotations?.destructiveHint, 'boolean');
    assert.equal(typeof byName.get(name)?.annotations?.idempotentHint, 'boolean');
  }
  for (const name of ['sp_init', 'sp_verify_run', 'sp_checkpoint_save']) {
    assert.equal(byName.get(name)?.annotations?.readOnlyHint, false, `${name} should be readOnlyHint: false`);
  }
});

test('sp_verify_run surface + sp_gate_evaluate receipts + checkpoint save/reconcile + ketchup work over MCP', async (t) => {
  const dir = makeRepo(t, {
    id: 'mcp-surfaces',
    revision: 1,
    intent: 'verify surfaces and checkpoints over MCP',
    goal: 'verify surfaces and checkpoints over MCP',
    non_goals: ['unrelated changes'],
    invariants: ['keep zero runtime deps'],
    acceptance: ['csv passes', 'api passes'],
    budget: { max_retries: 1 },
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false, allow_deploy: false },
    scope: { allowed_paths: ['src/**', 'verify/**'] },
    verification: {
      strategy: 'claim-indexed-surfaces',
      surfaces: [
        { id: 'csv', driver: 'verify/csv.mjs', properties: ['csv'] },
        { id: 'api', driver: 'verify/api.mjs', properties: ['api'] },
      ],
    },
  });

  const vRes = await callTool('sp_verify_run', { repo_dir: dir, surface: 'all' });
  assert.equal(vRes.isError, false);
  assert.equal(vRes.payload.verdict, 'PASS');
  assert.ok(vRes.payload.receipts_dir);

  const gRes = await callTool('sp_gate_evaluate', { repo_dir: dir, receipts: vRes.payload.receipts_dir });
  assert.equal(gRes.isError, false);
  assert.equal(gRes.payload.verdict, 'PASS', JSON.stringify(gRes.payload));

  const ckSave = await callTool('sp_checkpoint_save', { repo_dir: dir, owner: 'agent', stage: 'verified', next_step: 'ship' });
  assert.equal(ckSave.isError, false, JSON.stringify(ckSave.payload));
  assert.equal(ckSave.payload.saved, true);

  const ckRec = await callTool('sp_checkpoint_reconcile', { repo_dir: dir });
  assert.equal(ckRec.isError, false, JSON.stringify(ckRec.payload));
  assert.equal(ckRec.payload.reconciled, true);

  const ket = await callTool('sp_ketchup', { repo_dir: dir });
  assert.equal(ket.isError, false);
  assert.equal(ket.payload.ok, true);
});

test('sp_checkpoint_save denies writes under active read-only contracts (E15) and rejects path escape', async (t) => {
  const dir = makeRepo(t, {
    id: 'mcp-ro',
    revision: 1,
    intent: 'review only',
    goal: 'review only',
    endpoint: 'review',
    authority: 'read-only',
  });
  const denied = await callTool('sp_checkpoint_save', { repo_dir: dir, stage: 'review', next_step: 'none' });
  assert.equal(denied.isError, true);
  assert.equal(denied.payload.code, 'E15');

  const dry = await callTool('sp_checkpoint_save', { repo_dir: dir, stage: 'review', next_step: 'none', dry_run: true });
  assert.equal(dry.payload.code !== 'E15', true);

  const writable = makeRepo(t, {
    id: 'mcp-w',
    revision: 1,
    intent: 'implement',
    goal: 'implement',
    endpoint: 'implement-and-verify',
    authority: { allow_write: true },
  });
  const esc = await callTool('sp_checkpoint_save', { repo_dir: writable, file_path: '../escape.json' });
  assert.equal(esc.isError, true);
  assert.equal(esc.payload.code, 'E15');

  // sp_gate_evaluate confines receipts/receipt_path/contract_path/history_path and hides parse snippets.
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-ext-'));
  t.after(() => fs.rmSync(extDir, { recursive: true, force: true }));
  const extBad = path.join(extDir, 'bad.json');
  fs.writeFileSync(extBad, 'SECRET_TOKEN=abc123', 'utf8');
  const trav = await callTool('sp_gate_evaluate', { repo_dir: writable, receipts: extBad });
  assert.equal(trav.isError, true);
  assert.equal(trav.payload.code, 'E15');
  assert.equal(JSON.stringify(trav.payload).includes('SECRET_TOKEN'), false);
  const inRepoBad = path.join(writable, '.stackpowers', 'bad.json');
  fs.mkdirSync(path.dirname(inRepoBad), { recursive: true });
  fs.writeFileSync(inRepoBad, 'SECRET_TOKEN=abc123', 'utf8');
  const leak = await callTool('sp_gate_evaluate', { repo_dir: writable, contract_path: inRepoBad });
  assert.equal(leak.isError, true);
  assert.equal(JSON.stringify(leak.payload).includes('SECRET_TOKEN'), false);
});
}
