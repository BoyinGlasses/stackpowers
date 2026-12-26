import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
