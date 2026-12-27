import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateGateHook, getVerdictTraceMeta } from '../hooks/gate-hook.mjs';
import { formatHookVerdict, recordHookTrace, HOOK_TRACE_META } from '../hooks/lib/formatters.mjs';
import { readTraceEvents, traceFilePath } from '../tools/lib/trace-ledger.mjs';

function makeTempDir(t, prefix = 'sp-v200-hooks-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initGitRepo(t, prefix = 'sp-v200-repo-') {
  const dir = makeTempDir(t, prefix);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function writeContract(repoDir, overrides = {}) {
  const spDir = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(spDir, { recursive: true });
  const contract = {
    id: overrides.id || 'ctr-v200',
    revision: overrides.revision ?? 3,
    endpoint: overrides.endpoint || 'implement-and-verify',
    active: overrides.active ?? true,
    ...overrides,
  };
  fs.writeFileSync(path.join(spDir, 'contract.json'), JSON.stringify(contract, null, 2));
  return contract;
}

function enableTraceRuns(repoDir) {
  fs.mkdirSync(path.join(repoDir, '.stackpowers', 'runs'), { recursive: true });
}

function reasonOf(verdict) {
  return verdict?.hookSpecificOutput?.permissionDecisionReason
    || verdict?.hookSpecificOutput?.additionalContext
    || verdict?.reason
    || verdict?.warning
    || verdict?.systemMessage
    || '';
}

function snapshotTree(rootDir) {
  const entries = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, item.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (item.isDirectory()) {
        entries.push({ rel, kind: 'dir' });
        walk(full);
      } else {
        entries.push({ rel, kind: 'file', content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  if (fs.existsSync(rootDir)) walk(rootDir);
  return entries;
}

test('multi-root without active contracts allows read_file, read-only tools, and writes across hosts', async (t) => {
  const rootA = initGitRepo(t, 'sp-mr-a-');
  const rootB = initGitRepo(t, 'sp-mr-b-');
  const launcher = makeTempDir(t, 'sp-mr-launcher-');
  const targetFile = path.join(rootA, 'README.md');

  for (const host of ['agy', 'claude', 'codex', 'opencode']) {
    const expectedAllow = host === 'agy' ? { decision: 'allow' } : {};

    const readAbs = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'read_file',
        tool_input: { Path: targetFile },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(readAbs, expectedAllow, `${host}: multi-root absolute read_file should allow`);

    const readRel = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'Read',
        tool_input: { file_path: 'README.md' },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(readRel, expectedAllow, `${host}: multi-root relative Read should allow`);

    const listDir = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'list_dir',
        tool_input: { DirectoryPath: rootB },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(listDir, expectedAllow, `${host}: multi-root list_dir should allow`);

    const writeNoContract = await evaluateGateHook({
      host,
      eventName: 'PreToolUse',
      cwd: launcher,
      env: {},
      input: {
        tool_name: 'Write',
        tool_input: { file_path: path.join(rootB, 'note.txt'), content: 'ok' },
        workspacePaths: [rootA, rootB],
      },
    });
    assert.deepEqual(writeNoContract, expectedAllow, `${host}: multi-root Write with zero contracts should allow`);
  }
});

test('multi-root allows valid closed contract stub but fails closed on corrupt contract', async (t) => {
  const rootA = initGitRepo(t, 'sp-mr-closed-a-');
  const rootB = initGitRepo(t, 'sp-mr-closed-b-');
  const launcher = makeTempDir(t, 'sp-mr-closed-l-');

  writeContract(rootB, {
    active: false,
    intent: 'Closed review task',
    endpoint: 'review',
    closed_at: new Date().toISOString(),
    closed_by: 'human-owner',
  });

  const allowed = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootA, 'README.md') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.deepEqual(allowed, { decision: 'allow' });

  // Corrupt contract in rootB must fail closed.
  fs.writeFileSync(path.join(rootB, '.stackpowers', 'contract.json'), '{not-valid-json');
  const corruptDeny = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootA, 'README.md') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.equal(corruptDeny.decision, 'deny');
  assert.match(reasonOf(corruptDeny), /E15\/E31/);
});

test('multi-root preserves fail-closed when any root, target file, or target dir has an active contract', async (t) => {
  const rootA = initGitRepo(t, 'sp-mr-sec-a-');
  const rootB = initGitRepo(t, 'sp-mr-sec-b-');
  const repoC = initGitRepo(t, 'sp-mr-sec-c-');
  const launcher = makeTempDir(t, 'sp-mr-sec-l-');

  // Case 1: rootB has an active contract, cwd absent -> fail-closed on read_file & Write.
  writeContract(rootB, { id: 'ctr-b', endpoint: 'implement-and-verify', authority: { allow_write: true } });
  enableTraceRuns(rootB);

  const readDenied = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: '.env' },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.equal(readDenied.decision, 'deny');
  assert.match(reasonOf(readDenied), /Invalid hook input/i);
  const metaB = getVerdictTraceMeta(readDenied);
  assert.equal(metaB?.written, true);
  assert.equal(metaB?.event?.contract_id, 'ctr-b');

  // Explicit cwd resolves ambiguity and enforces E33 secret policy cleanly.
  const secretDenied = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      cwd: rootB,
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootB, '.env') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.equal(secretDenied.decision, 'deny');
  assert.match(reasonOf(secretDenied), /E33 \(SECRET_PATH\)/);

  // Case 2: Remove contract from rootB; put active contract on external repoC.
  fs.rmSync(path.join(rootB, '.stackpowers'), { recursive: true, force: true });
  writeContract(repoC, { id: 'ctr-c', endpoint: 'review' });

  // Absolute file target inside repoC triggers fail-closed.
  const extFileDeny = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(repoC, 'README.md') },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.match(reasonOf(extFileDeny), /Invalid hook input/i);

  // Directory target pointing directly at repoC root triggers fail-closed.
  const extDirDeny = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'list_dir',
      tool_input: { DirectoryPath: repoC },
      workspacePaths: [rootA, rootB],
    },
  });
  assert.match(reasonOf(extDirDeny), /Invalid hook input/i);

  // Case 3: Malformed workspacePaths fails closed even with no contracts.
  const malformedDeny = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: launcher,
    env: {},
    input: {
      tool_name: 'read_file',
      tool_input: { Path: path.join(rootA, 'README.md') },
      workspacePaths: [rootA, ''],
    },
  });
  assert.match(reasonOf(malformedDeny), /Invalid hook input/i);
});

test('static audit: all 35/35 formatHookVerdict call sites pass repoRoot and contract', () => {
  const targets = [
    { file: path.resolve('hooks/gate-hook.mjs'), expected: 31 },
    { file: path.resolve('hooks/lib/path-policy.mjs'), expected: 4 },
  ];
  let total = 0;
  let wired = 0;
  const failures = [];

  for (const { file, expected } of targets) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /formatHookVerdict\(\s*\{/g;
    let m;
    let count = 0;
    while ((m = re.exec(src))) {
      count += 1;
      total += 1;
      let depth = 0;
      let i = src.indexOf('{', m.index);
      let end = i;
      for (; i < src.length; i++) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      const callBlock = src.slice(m.index, end + 1);
      const hasRepo = /\brepoRoot\b/.test(callBlock);
      const hasContract = /\bcontract\b/.test(callBlock);
      if (hasRepo && hasContract) {
        wired += 1;
      } else {
        const line = src.slice(0, m.index).split('\n').length;
        failures.push(`${path.basename(file)}:${line} (repoRoot=${hasRepo}, contract=${hasContract})`);
      }
    }
    assert.equal(count, expected, `Expected ${expected} formatHookVerdict calls in ${path.basename(file)}, found ${count}`);
  }

  assert.equal(total, 35);
  assert.equal(wired, 35, `Unwired formatHookVerdict calls: ${failures.join(', ')}`);
});

test('runtime trace emission records denials across gate-hook and path-policy sites', async (t) => {
  const repo = initGitRepo(t, 'sp-trace-emit-');
  const contract = writeContract(repo, {
    id: 'ctr-trace-35',
    revision: 7,
    endpoint: 'implement-and-verify',
    authority: { allow_write: true, allow_merge: false },
    scope: { allowed_paths: ['src/**'], denied_paths: ['src/forbidden.txt'] },
    verification: { driver: 'node -e "process.exit(0)"' },
  });
  enableTraceRuns(repo);

  // 1. E09 denied_paths (gate-hook)
  const vDeniedPath = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: 'src/forbidden.txt', content: 'x' } },
  });
  assert.match(reasonOf(vDeniedPath), /E09/);
  assert.equal(getVerdictTraceMeta(vDeniedPath)?.written, true);

  // 2. E09 allowed_paths (gate-hook)
  const vOutsideScope = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: 'docs/other.md', content: 'x' } },
  });
  assert.match(reasonOf(vOutsideScope), /E09/);

  // 3. E33 contract tamper (path-policy)
  const vContractTamper = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/contract.json', content: '{}' } },
  });
  assert.match(reasonOf(vContractTamper), /E33 \(CONTRACT_TAMPER\)/);

  // 4. E33 state tamper (path-policy)
  const vStateTamper = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: '.stackpowers/receipt.json', content: '{}' } },
  });
  assert.match(reasonOf(vStateTamper), /E33 \(STATE_TAMPER\)/);

  // 5. E33 secret path in-repo (path-policy)
  const vSecretInRepo = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Read', tool_input: { file_path: '.env' } },
  });
  assert.match(reasonOf(vSecretInRepo), /E33 \(SECRET_PATH\)/);

  // 6. E33 secret path outside-repo (path-policy)
  const outsideDir = makeTempDir(t, 'sp-ext-secret-');
  const vSecretOutside = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Read', tool_input: { file_path: path.join(outsideDir, '.env') } },
  });
  assert.match(reasonOf(vSecretOutside), /E33 \(SECRET_PATH\)/);

  // 7. E13 unauthorized merge (gate-hook)
  const vMerge = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Bash', tool_input: { command: 'git merge feature-branch' } },
  });
  assert.match(reasonOf(vMerge), /E13/);

  // 8. invalidInput (gate-hook)
  const vInvalid = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: {} },
  });
  assert.match(reasonOf(vInvalid), /E15\/E31/);

  // 9. Stop missing receipt (gate-hook)
  const vStop = await evaluateGateHook({
    host: 'claude',
    eventName: 'Stop',
    cwd: repo,
    env: {},
    input: {},
  });
  assert.match(reasonOf(vStop), /no evidence receipt/i);

  const events = readTraceEvents(repo);
  assert.equal(events.length, 9, `Expected 9 trace events, got ${events.length}`);
  for (const ev of events) {
    assert.equal(ev.contract_id, contract.id);
    assert.equal(ev.contract_rev, 7);
    assert.equal(ev.decision, 'deny');
    assert.equal(ev.host, 'claude');
  }
  assert.deepEqual(
    events.map((e) => e.reason_code),
    ['E09', 'E09', 'E33', 'E33', 'E33', 'E33', 'E13', 'E15', 'E07'],
  );
  assert.equal(events[8].event_type, 'hook_Stop');
});

test('E15 read-only contracts never mutate .stackpowers/ and expose transparent trace metadata', async (t) => {
  const repo = initGitRepo(t, 'sp-ro-trace-');
  const contract = writeContract(repo, {
    id: 'ctr-ro-15',
    revision: 2,
    endpoint: 'review',
  });
  // Pre-create `.stackpowers/runs/` so a buggy guard WOULD write `trace.jsonl`.
  enableTraceRuns(repo);

  const spDir = path.join(repo, '.stackpowers');
  const before = snapshotTree(spDir);

  // Trigger E15 write denial, E33 secret denial, and invalidInput denial across hosts.
  const vWrite = await evaluateGateHook({
    host: 'agy',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: { file_path: 'README.md', content: 'mutated' } },
  });
  assert.equal(vWrite.decision, 'deny');
  assert.match(reasonOf(vWrite), /E15/);

  const vSecret = await evaluateGateHook({
    host: 'claude',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Read', tool_input: { file_path: '.env' } },
  });
  assert.match(reasonOf(vSecret), /E33 \(SECRET_PATH\)/);

  const vInvalid = await evaluateGateHook({
    host: 'opencode',
    eventName: 'PreToolUse',
    cwd: repo,
    env: {},
    input: { tool_name: 'Write', tool_input: {} },
  });
  assert.equal(vInvalid.blocked, true);

  // Zero mutation check: `.stackpowers/` tree is byte-for-byte identical and trace.jsonl does NOT exist.
  assert.equal(fs.existsSync(traceFilePath(repo)), false, 'trace.jsonl must not be created under read-only contract');
  assert.deepEqual(readTraceEvents(repo), []);
  assert.deepEqual(snapshotTree(spDir), before);

  // Transparent in-memory trace metadata without polluting wire JSON.
  for (const [verdict, expectedCode, expectedHost] of [
    [vWrite, 'E15', 'agy'],
    [vSecret, 'E33', 'claude'],
    [vInvalid, 'E15', 'opencode'],
  ]) {
    const meta = getVerdictTraceMeta(verdict);
    assert.ok(meta, 'verdict should expose trace metadata via getVerdictTraceMeta');
    assert.equal(verdict[HOOK_TRACE_META], meta);
    assert.equal(meta.written, false);
    assert.equal(meta.skipped, true);
    assert.equal(meta.readOnly, true);
    assert.equal(meta.reason, 'read-only-contract');
    assert.equal(meta.event.host, expectedHost);
    assert.equal(meta.event.event_type, 'hook_PreToolUse');
    assert.equal(meta.event.decision, 'deny');
    assert.equal(meta.event.reason_code, expectedCode);
    assert.equal(meta.event.contract_id, contract.id);
    assert.equal(meta.event.contract_rev, 2);

    // Non-enumerable: wire JSON and Object.keys stay clean.
    assert.equal(Object.keys(verdict).includes('traceMeta'), false);
    assert.equal(JSON.stringify(verdict).includes('read-only-contract'), false);
  }

  // Direct recordHookTrace & formatHookVerdict wire equality check.
  const direct = recordHookTrace({
    host: 'codex',
    eventName: 'PreToolUse',
    mode: 'warn',
    reason: 'E15: read-only test',
    repoRoot: repo,
    contract,
  });
  assert.equal(direct.written, false);
  assert.equal(direct.readOnly, true);
  assert.equal(direct.reason, 'read-only-contract');
  assert.equal(direct.event.decision, 'warn');

  const agyWarn = formatHookVerdict({
    host: 'agy',
    eventName: 'PreToolUse',
    mode: 'warn',
    reason: 'E15: read-only test',
    repoRoot: repo,
    contract,
  });
  assert.deepEqual(agyWarn, { decision: 'allow', reason: '[Stackpowers Gate Warning] E15: read-only test' });
  assert.equal(getVerdictTraceMeta(agyWarn)?.readOnly, true);
  assert.deepEqual(snapshotTree(spDir), before);
});
