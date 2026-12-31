import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MCP_TOOLS } from '../tools/lib/mcp/tools.mjs';
import { resolveRepoDir } from '../tools/lib/mcp/repo-context.mjs';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { startMcpServer } from '../tools/lib/mcp/server.mjs';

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
