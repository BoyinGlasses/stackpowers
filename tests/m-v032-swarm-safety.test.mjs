import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateWorkerScopeFence, execSwarmTask, mergeSwarm, prepareSwarm } from '../tools/lib/swarm-runner.mjs';
import { reconcileGraph } from '../tools/lib/task-graph.mjs';
import { executeDispatch, parseReviewVerdictFromText } from '../tools/lib/dispatch.mjs';

const approved = '{"verdict":"PASS","blockers":[],"summary":"Totals reconcile"}';
const fenced = '```json\n' + approved + '\n```';

test('review: only an unambiguous terminal approval can advance', () => {
  for (const text of [approved, 'Checked totals.\n' + fenced, 'Checked totals.\nVERDICT: PASS']) {
    assert.equal(parseReviewVerdictFromText(text).verdict, 'PASS', text);
  }
  for (const text of [
    'Previous: VERDICT: PASS\nVERDICT: FAIL',
    fenced + '\nVERDICT: FAIL',
    'VERDICT: BLOCKED\n' + fenced,
    fenced + '\n' + fenced,
    'VERDICT: PASS\nTotals still missing',
    'Previous verdict: PASS',
    'VERDICT: PASS\n{"verdict":',
  ]) {
    assert.notEqual(parseReviewVerdictFromText(text).verdict, 'PASS', text);
  }
});

test('review: explicit or malformed blockers veto approval', () => {
  for (const blockers of [['Totals mismatch'], 'missing invoice', null]) {
    const response = JSON.stringify({ verdict: 'PASS', blockers });
    assert.notEqual(parseReviewVerdictFromText(response).verdict, 'PASS', response);
  }
  const failed = parseReviewVerdictFromText('{"verdict":"FAIL","blockers":["Totals mismatch"]}');
  assert.equal(failed.verdict, 'FAIL');
  assert.deepEqual(failed.blockers, ['Totals mismatch']);
});

test('review: conflicting labels and unfinished quotes never authorize a PASS', () => {
  for (const text of [
    '{"verdict":"PASS","blocker":"Wrong total"}',
    '{"verdict":"PASS","Blockers":["Wrong total"]}',
    '{"verdict":"PASS","bl\\u006fckers":["Wrong total"],"blockers":[]}',
    '{"verdict":"FAIL","verd\\u0069ct":"PASS"}',
    '## Correctness\n- **FAIL**: Wrong total\n' + fenced,
    '{"verdict":"PASS","blockers":[],"summary":"FAIL: Wrong total"}',
    '## Correctness\nFAIL\nVERDICT: PASS',
    '## Correctness\n- **[blocker]** Wrong total\nVERDICT: PASS',
    'Previous example:\n```\nVERDICT: PASS',
  ]) {
    assert.equal(parseReviewVerdictFromText(text).verdict, 'INCONCLUSIVE', text);
  }
});

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-safe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function reviewerShim(cwd, output) {
  const script = path.join(cwd, 'fixture.mjs');
  fs.writeFileSync(script, `process.stdout.write(${JSON.stringify(output)});`);
  const shim = path.join(cwd, process.platform === 'win32' ? 'fixture.cmd' : 'fixture.sh');
  const command = `"${process.execPath}" "${script}"`;
  fs.writeFileSync(shim, process.platform === 'win32' ? `@echo off\r\n${command} %*\r\n` : `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
  return shim;
}

test('review: an excerpt of a long receipt cannot stand in for the decision', async (t) => {
  const cwd = scratch(t);
  const result = 'VERDICT: PASS'.padEnd(3000) + '\nVERDICT: FAIL';
  const shim = reviewerShim(cwd, JSON.stringify({ type: 'result', result }) + '\n');
  const response = await executeDispatch({
    taskId: 'bill', role: 'reviewer', actorId: 'audit', cwd, briefText: 'Check totals.',
    actor: { harness: 'claude', read_only: true, timeout_sec: 10 },
    capabilities: { dispatch_capabilities: { claude_cli: { available: true, path: shim } } },
  });
  assert.equal(response.ok, true, response.error);
  assert.notEqual(parseReviewVerdictFromText(response.final_message).verdict, 'PASS');
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t) {
  const base = scratch(t);
  const repoDir = path.join(base, 'repo');
  const control = path.join(repoDir, '.stackpowers');
  fs.mkdirSync(control, { recursive: true });
  git(repoDir, 'init', '-q', '-b', 'main');
  git(repoDir, 'config', 'user.email', 'fixture@local');
  git(repoDir, 'config', 'user.name', 'fixture');
  fs.mkdirSync(path.join(repoDir, 'src'));
  fs.writeFileSync(path.join(repoDir, 'src/total.txt'), '0\n');
  fs.writeFileSync(path.join(repoDir, 'src/tax.txt'), '3\n');
  fs.writeFileSync(path.join(repoDir, 'verify.mjs'), [
    "import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
    "if (readFileSync('src/total.txt', 'utf8').trim() !== '42') process.exit(1);",
    "mkdirSync('.stackpowers/runs', { recursive: true });",
    "const file = '.stackpowers/runs/total-check.txt';",
    "writeFileSync(file, 'Total: 42');",
    'console.log(JSON.stringify({ verdict: "PASS", artifacts: [file] }));',
  ].join('\n'));
  git(repoDir, 'add', 'src', 'verify.mjs');
  git(repoDir, 'commit', '-qm', 'init');
  const contract = {
    id: 'billing', revision: 1, intent: 'Update invoice total', goal: 'Set total to 42',
    endpoint: 'merged', authority: { allow_write: true, allow_merge: true, owner: 'coordinator' },
    scope: { allowed_paths: ['src/total.txt'] }, acceptance: ['total is 42'],
    non_goals: ['tax'], invariants: ['preserve tax'],
    verification: { strategy: 'node', independent_required: true, require_ci: false },
    budget: { max_retries: 1 },
  };
  const contract_ref = '.stackpowers/contract.json';
  const task = {
    id: 'bill', title: 'Update invoice', state: 'READY', owner: null, branch: 'slice/bill',
    worktree: null, depends_on: [], contract_ref, evidence_ref: null, invalidated_by: [],
    allowed_paths: ['src/**'], verify_spec: { command: 'node', args: ['verify.mjs'] },
  };
  const graph = { graph_id: 'invoices', integration_branch: 'main', contract_ref, nodes: [task] };
  const graphPath = path.join(control, 'task-graph.json');
  const userProfilePath = path.join(base, 'user.json');
  fs.writeFileSync(userProfilePath, JSON.stringify({
    schema_version: 1,
    security_ceilings: { allowed_harnesses: ['mock'], enforce_read_only: true },
    actors: { writer: { harness: 'mock' }, auditor: { harness: 'mock', read_only: true } },
    routes: { 'worker-owner': { T2: 'writer' }, reviewer: { T3: 'auditor' } },
  }));
  function save() {
    fs.writeFileSync(path.join(repoDir, contract_ref), JSON.stringify(contract));
    fs.writeFileSync(graphPath, JSON.stringify(graph));
  }
  save();
  const read = () => JSON.parse(fs.readFileSync(graphPath, 'utf8'));
  const options = { repoDir, graphPath, taskId: task.id, userProfilePath,
    worktreeRoot: path.join(base, 'worktrees'), capabilities: {} };
  return { options, task, contract, save, read };
}

function writeTotal({ cwd }) {
  fs.writeFileSync(path.join(cwd, 'src/total.txt'), '42\n');
  git(cwd, 'add', 'src');
  git(cwd, 'commit', '-qm', 'fix: update invoice');
  return { status: 'ok', final_message: 'Checked totals.' };
}

test('review: contract and task owners cannot approve even via fallback', async (t) => {
  const { options, task, contract, save, read } = fixture(t);
  contract.owner = 'accountant';
  task.owner_history = ['previous'];
  save();
  const worker = await execSwarmTask({ ...options, mockHandler: writeTotal });
  assert.equal(worker.t0_gate, 'PASS', JSON.stringify(worker));

  const profile = JSON.parse(fs.readFileSync(options.userProfilePath, 'utf8'));
  const chain = ['previous', 'orchestrator', 'accountant', ' coordinator '];
  for (const id of chain) profile.actors[id] = { harness: 'mock' };
  profile.routes.reviewer.T3 = 'writer';
  profile.fallback_chains = { writer: chain };
  fs.writeFileSync(options.userProfilePath, JSON.stringify(profile));
  let calls = 0;
  const review = () => execSwarmTask({ ...options, role: 'reviewer', mockHandler: ({ actor }) => {
    calls++;
    assert.equal(actor.read_only, true);
    return { status: 'ok', final_message: approved };
  } });
  const blocked = await review();
  assert.equal(calls, 0, JSON.stringify(blocked));
  assert.equal(blocked.code, 'E05_SELF_APPROVAL_BLOCKED');
  assert.equal(read().nodes[0].state, 'VERIFYING');

  chain.push('auditor');
  fs.writeFileSync(options.userProfilePath, JSON.stringify(profile));
  const accepted = await review();
  assert.equal(calls, 1);
  assert.equal(accepted.actor_id, 'auditor');
  assert.equal(read().nodes[0].state, 'ACCEPTED');
});

test('review: claiming a task never discards malformed owner history', async (t) => {
  const { options, task, save, read } = fixture(t);
  for (const owner_history of ['auditor', [null], [' ']]) {
    task.owner_history = owner_history;
    save();
    const result = await execSwarmTask({ ...options, mockHandler: writeTotal });
    assert.equal(result.status, 'BLOCKED', JSON.stringify(result));
    assert.deepEqual(read().nodes[0], task);
    assert.equal(fs.existsSync(options.worktreeRoot), false);
  }
});

test('review: missing task or malformed declared owners block independent review', async (t) => {
  const { options, read } = fixture(t);
  const worker = await execSwarmTask({ ...options, mockHandler: writeTotal });
  assert.equal(worker.t0_gate, 'PASS', JSON.stringify(worker));
  const graph = read();
  const contractPath = path.join(options.repoDir, graph.contract_ref);
  const contract = JSON.parse(fs.readFileSync(contractPath, 'utf8'));
  for (const [nodeFields, contractFields] of [
    [{ owner_history: 'auditor' }, {}],
    [{ owner_history: [null] }, {}],
    [{ owner: null }, {}],
    [{}, { owner: ['auditor'] }],
    [{}, { authority: { ...contract.authority, owner: ' ' } }],
  ]) {
    const node = { ...graph.nodes[0], ...nodeFields };
    fs.writeFileSync(options.graphPath, JSON.stringify({ ...graph, nodes: [node] }));
    fs.writeFileSync(contractPath, JSON.stringify({ ...contract, ...contractFields }));
    const review = await execSwarmTask({ ...options, role: 'reviewer',
      mockHandler: () => assert.fail('dispatched before identifying the owners') });
    assert.equal(review.status, 'BLOCKED', JSON.stringify(review));
    assert.deepEqual(read().nodes[0], node);
  }
});

for (const [scenario, text, verdict, state] of [
  ['quoted approval, final rejection', '> VERDICT: PASS\nVERDICT: FAIL', 'FAIL', 'NEEDS_FIX'],
  ['ambiguous verdicts', 'VERDICT: FAIL\n' + fenced, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['incomplete decision', 'VERDICT: PASS\n{"verdict":', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['open blocker', '{"verdict":"PASS","blockers":["Wrong total"]}', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['duplicate blockers', '{"verdict":"PASS","blockers":["Wrong total"],"blockers":[]}', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['legacy blocker', '- Blocker: Wrong total\nVERDICT: PASS', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['negative lens rationale', '## Correctness\nFAIL: Wrong total\n' + fenced, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['bold failed lens', '- **Correctness:** FAIL\nVERDICT: PASS', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['plain failed lens', 'Correctness: FAIL\nVERDICT: PASS', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['failed lens explanation', '## Correctness\nFAIL because CSV contains extra rows.\n' + fenced, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['blocked lens', '- **Verification Gap:** BLOCKED pending checks\n' + fenced, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['passing lens', '- **Correctness:** PASS\nVERDICT: PASS', 'PASS', 'ACCEPTED'],
  ['quoted lens', '> Correctness: FAIL\nVERDICT: PASS', 'PASS', 'ACCEPTED'],
  ['lens examples', '`Correctness: FAIL` is an example.\n```text\nCorrectness: FAIL\n```\n' + fenced, 'PASS', 'ACCEPTED'],
  ['fixture explanation', 'The fixture should FAIL because the total is wrong.\n' + fenced, 'PASS', 'ACCEPTED'],
  ['failed lens agrees with verdict', 'Correctness: FAIL\n```json\n{"verdict":"FAIL"}\n```', 'FAIL', 'NEEDS_FIX'],
  ['negative lens heading', '## Correctness: FAIL\nVERDICT: PASS', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['emphasized blocker', '- **Blocker** — Wrong total\n' + fenced, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['negative-control output', '> FAIL: fixture\n```text\nFAIL\nBlocker: bad fixture\n```\n' + fenced, 'PASS', 'ACCEPTED'],
  ['lens blocker', '## Correctness\nBlockers: Wrong total\n' + fenced, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['structured approval', '## Correctness\nPASS\n' + fenced, 'PASS', 'ACCEPTED'],
  ['reproduction then approval', '```sh\nnode verify.mjs\n```\n' + fenced, 'PASS', 'ACCEPTED'],
  ['quoted approval then structured rejection', fenced + '\n```json\n{"verdict":"FAIL"}\n```', 'FAIL', 'NEEDS_FIX'],
  ['legacy approval', 'Blockers: none\nVERDICT: PASS', 'PASS', 'ACCEPTED'],
]) {
  test('review decision reaches the graph: ' + scenario, async (t) => {
    const { options, read } = fixture(t);
    const worker = await execSwarmTask({ ...options, mockHandler: writeTotal });
    assert.equal(worker.t0_gate, 'PASS', JSON.stringify(worker));
    const review = await execSwarmTask({ ...options, role: 'reviewer',
      mockHandler: () => ({ status: 'ok', final_message: text }) });
    assert.equal(review.verdict, verdict, JSON.stringify(review));
    assert.equal(review.state, state);
    assert.equal(read().nodes[0].state, state);
    const log = path.join(options.repoDir, '.stackpowers/runs/dispatch-ledger.jsonl');
    const rows = fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map((row) => JSON.parse(row));
    assert.equal(rows.find((row) => row.kind === 'REVIEW_VERDICT').refs.verdict, verdict);
    assert.equal(rows.some((row) => row.kind === 'TASK_ACCEPTED'), state === 'ACCEPTED');
  });
}

const provisional = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: approved }] } });
const resultLine = (result) => JSON.stringify({ type: 'result', result });

const stream = (...events) => events.map((event) => JSON.stringify(event)).join('\n');
const start = { type: 'turn.started' };
const end = { type: 'turn.completed' };
const item = (text) => ({ type: 'item.completed', item: { type: 'agent_message', text } });

for (const [scenario, output, verdict, state, harness = 'claude'] of [
  ['failed result status', stream({ type: 'result', result: approved, status: 'failed' }), 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['failed turn status', stream(start, item(approved), { ...end, status: 'error' }), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['mismatched turn', stream({ ...start, turn_id: 'a' }, { ...item(approved), turn_id: 'b' }, end), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['partial turn identifiers', stream({ ...start, turn_id: 'a' }, item(approved), { ...end, turn_id: 'a' }), 'PASS', 'ACCEPTED', 'codex'],
  ['successful result status', stream({ type: 'result', result: approved, status: 'success' }), 'PASS', 'ACCEPTED'],
  ['failed result subtype', JSON.stringify({ type: 'result', subtype: 'error_max_turns', result: approved }), 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['empty final step', stream({ type: 'assistant', text: approved }, { type: 'step_finish', result: '' }), 'INCONCLUSIVE', 'NEEDS_DECISION', 'agy'],
  ['complete final step', stream({ type: 'step_start' }, { type: 'step_finish', result: approved }), 'PASS', 'ACCEPTED', 'agy'],
  ['orphan item', stream(item(approved)), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['empty next turn', stream(start, item(approved), end, start, end), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['item after close', stream(start, item('VERDICT: FAIL'), end, item(approved)), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['two decisions in one turn', stream(start, item('VERDICT: FAIL'), item(approved), end), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['conflicting turns', stream(start, item('VERDICT: FAIL'), end, start, item(approved), end), 'INCONCLUSIVE', 'NEEDS_DECISION', 'codex'],
  ['completed turn', stream(start, item('Checking'), item(approved), end), 'PASS', 'ACCEPTED', 'codex'],
  ['partial final event', provisional + '\n{"type":"result","result":', 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['empty result', provisional + '\n' + resultLine(''), 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['interim text only', provisional, 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['error result', JSON.stringify({ type: 'result', result: approved, is_error: true }), 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['two results', resultLine('VERDICT: FAIL') + '\n' + resultLine(approved), 'INCONCLUSIVE', 'NEEDS_DECISION'],
  ['final rejection', provisional + '\n' + resultLine('VERDICT: FAIL'), 'FAIL', 'NEEDS_FIX'],
  ['final approval', provisional + '\n' + resultLine(fenced), 'PASS', 'ACCEPTED'],
  ['terminal marker', resultLine('VERDICT: PASS'), 'PASS', 'ACCEPTED'],
  ['plain legacy reply', 'Checked totals.\nVERDICT: PASS', 'PASS', 'ACCEPTED'],
]) {
  test('streamed review: ' + scenario, async (t) => {
    const { options, read } = fixture(t);
    const worker = await execSwarmTask({ ...options, mockHandler: writeTotal });
    assert.equal(worker.t0_gate, 'PASS', JSON.stringify(worker));

    // Real child process and graph; only the host's event stream is a fixture.
    const profile = JSON.parse(fs.readFileSync(options.userProfilePath, 'utf8'));
    profile.actors.auditor = { harness, read_only: true, timeout_sec: 10 };
    profile.security_ceilings.allowed_harnesses.push(harness);
    fs.writeFileSync(options.userProfilePath, JSON.stringify(profile));
    const shim = reviewerShim(path.dirname(options.userProfilePath), output);
    const capabilities = { dispatch_capabilities: { [harness + '_cli']: { available: true, path: shim } } };
    const review = await execSwarmTask({ ...options, role: 'reviewer', capabilities });
    assert.equal(review.dispatch?.exit_code, 0, JSON.stringify(review));
    assert.equal(review.verdict, verdict, JSON.stringify(review));
    assert.equal(read().nodes[0].state, state);
  });
}

test('scope: disjoint, empty and read-only scopes never reach a worker', async (t) => {
  const { options, task, contract, save } = fixture(t);
  for (const [parent, child, forbid = false, allowWrite = true] of [
    [['src/total.txt'], ['src/tax.txt']],
    [[], ['src/**']],
    [['src/**'], []],
    [['src/**'], ['src/**'], true],
    [['src/**'], ['src/**'], false, false],
  ]) {
    task.allowed_paths = child;
    contract.authority.allow_write = allowWrite;
    contract.scope = { allowed_paths: parent, forbidden_writes: forbid };
    save();
    let calls = 0;
    const result = await execSwarmTask({ ...options, mockHandler: () => { calls++; return { status: 'ok' }; } });
    assert.equal(calls, 0, JSON.stringify(result));
    assert.equal(result.status, 'BLOCKED');
    assert.equal(prepareSwarm(options).status, 'BLOCKED');
    assert.equal(fs.existsSync(options.worktreeRoot), false);
  }
});

test('scope: a broader task cannot rename a file from outside the contract', async (t) => {
  const { options } = fixture(t);
  const result = await execSwarmTask({ ...options, mockHandler: ({ cwd }) => {
    git(cwd, 'mv', 'src/tax.txt', 'src/old-tax.txt');
    return writeTotal({ cwd });
  } });
  assert.equal(result.code, 'OUT_OF_SCOPE_EDIT', JSON.stringify(result));
  assert.match(result.error, /src\/tax\.txt/);
});

test('scope: missing task policy inherits the contract, explicit empty forbids edits', async (t) => {
  const { options, task, save, read } = fixture(t);
  delete task.allowed_paths;
  save();
  const result = await execSwarmTask({ ...options, mockHandler: writeTotal });
  assert.equal(result.t0_gate, 'PASS', JSON.stringify(result));
  const { worktree, base_sha } = read().nodes[0];
  assert.equal(evaluateWorkerScopeFence({ repoDir: worktree, baseSha: base_sha, allowedPaths: [] }).ok, false);
});

test('scope: overlapping globs admit an existing path only in the intersection', async (t) => {
  const { options, task, contract, save, read } = fixture(t);
  contract.scope.allowed_paths = ['src/**'];
  task.allowed_paths = ['**/*.txt'];
  save();
  const result = await execSwarmTask({ ...options, mockHandler: writeTotal });
  assert.equal(result.t0_gate, 'PASS', JSON.stringify(result));
  const review = await execSwarmTask({ ...options, role: 'reviewer',
    mockHandler: () => ({ status: 'ok', final_message: fenced + '\nVERDICT: FAIL' }) });
  assert.equal(review.verdict, 'FAIL');
  assert.equal(read().nodes[0].state, 'NEEDS_FIX');
});

test('claim: a pre-existing RUNNING task stays untouched, even if its owner looks familiar', async (t) => {
  const { options, task, save, read } = fixture(t);
  for (const owner of ['other', 'writer']) {
    task.state = 'RUNNING';
    task.owner = owner;
    save();
    let calls = 0;
    const result = await execSwarmTask({ ...options, mockHandler: () => { calls++; return { status: 'ok' }; } });
    assert.equal(calls, 0);
    assert.equal(result.status, 'BLOCKED');
    assert.deepEqual(read().nodes[0], task);
    assert.equal(fs.existsSync(options.worktreeRoot), false);
  }
});

test('claim: a second caller at a worker barrier cannot dispatch the same slice', async (t) => {
  const { options, read } = fixture(t);
  let release, entered, calls = 0;
  const barrier = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const first = execSwarmTask({ ...options, mockHandler: async (ctx) => {
    calls++;
    entered();
    await barrier;
    return writeTotal(ctx);
  } });
  await Promise.race([started, first.then((r) => assert.fail(JSON.stringify(r)))]);
  let second;
  try {
    second = await execSwarmTask({ ...options, mockHandler: () => { calls++; return { status: 'ok' }; } });
  } finally {
    release();
  }
  const result = await first;
  assert.equal(calls, 1);
  assert.equal(second.status, 'BLOCKED');
  assert.equal(result.t0_gate, 'PASS', JSON.stringify(result));
  assert.equal(read().nodes[0].state, 'VERIFYING');
});

test('claim: a superseded result cannot overwrite the next attempt by the same owner', async (t) => {
  const { options, read } = fixture(t);
  const result = await execSwarmTask({ ...options, mockHandler: (ctx) => {
    const graph = read();
    graph.nodes[0].worker_dispatch_id = 'replacement';
    fs.writeFileSync(options.graphPath, JSON.stringify(graph));
    return writeTotal(ctx);
  } });
  assert.equal(result.ok, false);
  assert.equal(read().nodes[0].state, 'RUNNING');
  assert.equal(read().nodes[0].evidence_ref, null);
});

test('claim: a failed preparation leaves the task retryable', async (t) => {
  const { options, read } = fixture(t);
  const first = await execSwarmTask({ ...options, worktreeRoot: options.repoDir, mockHandler: writeTotal });
  assert.equal(first.ok, false);
  assert.notEqual(read().nodes[0].state, 'RUNNING');
  const retry = await execSwarmTask({ ...options, mockHandler: writeTotal });
  assert.equal(retry.t0_gate, 'PASS', JSON.stringify(retry));
});

test('claim: a filesystem preparation error cannot strand a RUNNING lease', async (t) => {
  const { options, read } = fixture(t);
  const failed = await execSwarmTask({ ...options, worktreeRoot: options.userProfilePath, mockHandler: writeTotal });
  assert.equal(failed.ok, false);
  assert.equal(read().nodes[0].state, 'NEEDS_FIX');
  assert.equal(read().nodes[0].worker_dispatch_id, undefined);
});

async function verifiedInvoice(t) {
  const { options, read } = fixture(t);
  const worker = await execSwarmTask({ ...options, mockHandler: writeTotal });
  assert.equal(worker.t0_gate, 'PASS', JSON.stringify(worker));
  const review = await execSwarmTask({ ...options, role: 'reviewer',
    mockHandler: () => ({ status: 'ok', final_message: approved }) });
  assert.equal(review.state, 'ACCEPTED', JSON.stringify(review));
  const node = read().nodes[0];
  const proof = fs.readFileSync(path.resolve(node.worktree, node.evidence_ref));
  const receipt = JSON.parse(proof);
  assert.equal(receipt.artifacts.length, 2);
  return { options, read, node, receipt, proof };
}

test('proof: merge and cleanup preserve the verified slice and every referenced file', async (t) => {
  const { options, read, node, receipt, proof } = await verifiedInvoice(t);
  const files = receipt.artifacts.map((name) => fs.readFileSync(path.resolve(node.worktree, name)));
  const merged = mergeSwarm({ ...options, authority: 'merged' });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(merged.merged[0].merged_sha, receipt.artifact.identity);
  assert.equal(fs.existsSync(node.worktree), false);
  const graph = read();
  assert.equal(graph.nodes[0].worktree, null);
  const report = reconcileGraph(graph, options);
  assert.equal(report.reconciled, true, JSON.stringify(report.drifts));
  assert.deepEqual(fs.readFileSync(path.resolve(options.repoDir, graph.nodes[0].evidence_ref)), proof);
  assert.equal(mergeSwarm({ ...options, authority: 'merged', dryRun: true }).ok, true);
  for (const [i, name] of receipt.artifacts.entries()) {
    assert.deepEqual(fs.readFileSync(path.resolve(options.repoDir, name)), files[i]);
  }
  const log = path.resolve(options.repoDir, receipt.artifacts[0]);
  fs.renameSync(log, log + '.missing');
  const stale = reconcileGraph(read(), options);
  assert.equal(stale.reconciled, false);
  assert.ok(stale.drifts.some((drift) => drift.code === 'EVIDENCE_INVALID'));
  assert.equal(mergeSwarm({ ...options, authority: 'merged', dryRun: true }).code, 'MERGED_EVIDENCE_INVALID');
});

test('proof: a destination conflict holds cleanup without overwriting either copy', async (t) => {
  const { options, read, node, receipt, proof } = await verifiedInvoice(t);
  const conflict = path.resolve(options.repoDir, receipt.artifacts[1]);
  fs.mkdirSync(path.dirname(conflict), { recursive: true });
  fs.writeFileSync(conflict, 'Other run');
  const result = mergeSwarm({ ...options, authority: 'merged' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'EVIDENCE_RETENTION_FAILED');
  assert.equal(git(options.repoDir, 'show', 'main:src/total.txt'), '0');
  assert.equal(read().nodes[0].worktree, node.worktree);
  assert.equal(fs.readFileSync(conflict, 'utf8'), 'Other run');
  assert.deepEqual(fs.readFileSync(path.resolve(node.worktree, node.evidence_ref)), proof);
  assert.equal(reconcileGraph(read(), options).reconciled, true);
});

test('proof: a resumed merge cannot certify a historical node without its proof', (t) => {
  const { options, task, save } = fixture(t);
  Object.assign(task, { state: 'MERGED', owner: 'writer', branch: 'main',
    evidence_ref: '.stackpowers/runs/missing-receipt.json' });
  save();
  const result = mergeSwarm({ ...options, authority: 'merged' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.code, 'MERGED_EVIDENCE_INVALID');
  assert.ok(result.drifts.some((drift) => drift.code === 'EVIDENCE_MISSING'));
});
