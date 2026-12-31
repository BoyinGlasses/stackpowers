import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { buildCheckpointFromContext } from '../tools/lib/checkpoint/store.mjs';

const cli = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));
const csv = JSON.parse(fs.readFileSync(new URL('../fixtures/mini-app-csv/contract.json', import.meta.url), 'utf8'));

function writeMissingInputDriver(cwd) {
  // Run the actual verifier against a fixture whose required input is unavailable.
  fs.writeFileSync(path.join(cwd, 'verify.mjs'), [
    "import { existsSync } from 'node:fs';",
    "if (!existsSync('input.csv')) {",
    "  console.log(JSON.stringify({ verdict: 'BLOCKED', observed: 'Missing input.csv' }));",
    "  process.exitCode = 2;",
    "}",
  ].join('\n'));
}

function fixture(t, { withDriver = true } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stop-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, '.stackpowers', name);
  fs.mkdirSync(file(''));
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const contract = { ...csv, verification: withDriver ? { strategy: 'cli', driver: 'verify.mjs' } : { strategy: 'cli' } };
  write('contract.json', contract);
  const event = (eventName = 'Stop', input = {}) => evaluateGateHook({ cwd, eventName, input, env: {} });
  const sp = (code, ...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--repo', cwd, '--json'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, code, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  return { cwd, file, write, contract, event, sp };
}

test('Stop accepts a bound blocked checkpoint, never a stale or incomplete handoff', async t => {
  const { file, write, contract, event, sp } = fixture(t, { withDriver: false });
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--md', '.stackpowers/checkpoint.md');
  assert.equal(checkpoint.implementation_status.stage, 'blocked');
  assert.equal(Object.hasOwn(checkpoint.goal_intent, 'task_id'), false);
  assert.doesNotMatch(fs.readFileSync(file('checkpoint.md'), 'utf8'), /Task ID:/);
  assert.deepEqual(await event(), {});
  for (const change of [
    { id: 'other-task' }, { revision: 2 }, { revision: '1' }, { revision: undefined },
    { id: undefined }, { task_id: 'other-task' },
  ]) {
    write('contract.json', { ...contract, ...change });
    assert.equal((await event()).decision, 'block', JSON.stringify(change));
    assert.deepEqual(await event('Stop', { stop_hook_active: true }), {});
  }

  write('contract.json', contract);
  for (const change of [
    { goal_intent: { ...checkpoint.goal_intent, contract_id: undefined } },
    { goal_intent: { ...checkpoint.goal_intent, task_id: 'other-task' } },
    { ownership: null },
    { implementation_status: { stage: 'blocked' } },
  ]) {
    write('checkpoint.json', { ...checkpoint, ...change });
    assert.equal((await event()).decision, 'block', JSON.stringify(change));
  }
  // A stale or broken primary JSON must not fall through to an older Markdown twin.
  fs.writeFileSync(file('checkpoint.json'), '{');
  assert.equal((await event()).decision, 'block');
  fs.renameSync(file('checkpoint.json'), file('archived.json'));
  assert.deepEqual(await event(), {});
  write('contract.json', { ...contract, revision: 2 });
  assert.equal((await event()).decision, 'block');
});

test('a real BLOCKED verification may stop only its own task and never authorizes a push', async t => {
  const { cwd, file, write, contract, event, sp } = fixture(t);
  writeMissingInputDriver(cwd);
  const run = sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/receipt.json');
  assert.equal(run.verdict, 'BLOCKED');
  assert.equal(run.receipt_valid, true);
  assert.equal(Object.hasOwn(run.receipt, 'task_id'), false);
  fs.renameSync(path.join(cwd, 'verify.mjs'), path.join(cwd, 'unavailable.mjs'));
  assert.deepEqual(await event(), {});
  const gate = sp(2, 'gate', 'evaluate', '--contract', '.stackpowers/contract.json', '--receipt', '.stackpowers/receipt.json');
  assert.equal(gate.verdict, 'BLOCKED');
  const push = await event('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git push' } });
  assert.equal(push.hookSpecificOutput.permissionDecision, 'deny');

  for (const change of [{ id: 'other-task' }, { revision: 2 }, { task_id: 'other-task' }]) {
    write('contract.json', { ...contract, ...change });
    assert.equal((await event()).decision, 'block', JSON.stringify(change));
  }
  write('contract.json', contract);
  const receipt = JSON.parse(fs.readFileSync(file('receipt.json'), 'utf8'));
  for (const invalid of [{ verdict: 'BLOCKED' }, { ...receipt, actor: '' },
    { ...receipt, task_id: 'other-task' }, { ...receipt, contract_revision: '1' }]) {
    write('receipt.json', invalid);
    assert.equal((await event()).decision, 'block');
  }
});

test('checkpoint save carries an explicit task ID across JSON and Markdown', async t => {
  const { file, write, contract, event, sp } = fixture(t, { withDriver: false });
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--md', '.stackpowers/checkpoint.md');
  assert.equal(checkpoint.goal_intent.task_id, 'csv-T2');
  assert.deepEqual(await event(), {});
  fs.renameSync(file('checkpoint.json'), file('archived.json'));
  const loaded = sp(0, 'checkpoint', 'load', '--file', '.stackpowers/checkpoint.md');
  assert.deepEqual(loaded.checkpoint, checkpoint);
  assert.deepEqual(await event(), {});
  write('contract.json', { ...contract, task_id: 'csv-T3' });
  assert.equal((await event()).decision, 'block');
});

test('only BLOCKED receipts echo a declared, nonempty task ID', async t => {
  const { cwd, write, contract, event, sp } = fixture(t);
  const verify = code => sp(code, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/receipt.json').receipt;
  writeMissingInputDriver(cwd);
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  assert.equal(verify(2).task_id, 'csv-T2');
  assert.deepEqual(await event(), {});
  write('contract.json', { ...contract, task_id: 'csv-T3' });
  assert.equal((await event()).decision, 'block');
  for (const task_id of [null, ' ', 2, ['csv-T2']]) {
    write('contract.json', { ...contract, task_id });
    assert.equal(Object.hasOwn(verify(2), 'task_id'), false);
    assert.equal((await event()).decision, 'block');
  }
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  fs.writeFileSync(path.join(cwd, 'input.csv'), 'name\n');
  const pass = verify(0);
  assert.equal(pass.verdict, 'PASS');
  assert.equal(Object.hasOwn(pass, 'task_id'), false);
});

test('resume preserves an old blocker instead of silently assigning it to a new task', t => {
  const { cwd, file, write, contract, sp } = fixture(t);
  const git = (...args) => {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
  };
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(cwd, 'input.csv'), 'name\n');
  git('add', 'input.csv');
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'test: seed fixture');
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--next-step', 'Wait for input');
  const bytes = () => fs.readFileSync(file('checkpoint.json'), 'utf8');
  const initial = bytes();
  assert.equal(sp(0, 'checkpoint', 'reconcile').reconciled, true);
  for (const [change, code] of [
    [{ revision: 2 }, 'CONTRACT_REVISION_DRIFT'],
    [{ id: 'other-task' }, 'CONTRACT_ID_DRIFT'],
    [{ task_id: 'csv-T2' }, 'TASK_ID_DRIFT'],
    [{ intent: 'Fix CSV header order' }, 'CONTRACT_INTENT_DRIFT'],
  ]) {
    write('contract.json', { ...contract, ...change });
    const fresh = buildCheckpointFromContext({ contract: { ...contract, ...change }, existingCheckpoint: checkpoint });
    assert.equal(fresh.implementation_status.stage, 'proposed');
    const { drift } = sp(1, 'checkpoint', 'reconcile');
    assert.ok(drift.some(d => d.code === code));
    assert.equal(sp(1, 'checkpoint', 'save').saved, false);
    assert.equal(bytes(), initial);
  }

  // A legacy unbound record remains readable for manual migration, never current.
  write('contract.json', contract);
  delete checkpoint.goal_intent.contract_id;
  write('checkpoint.json', checkpoint);
  assert.equal(sp(0, 'checkpoint', 'load').valid, true);
  assert.ok(sp(1, 'checkpoint', 'reconcile').drift.some(d => d.code === 'CONTRACT_ID_DRIFT'));
  assert.equal(sp(1, 'checkpoint', 'save').saved, false);
  assert.equal(bytes(), JSON.stringify(checkpoint));
  fs.writeFileSync(file('checkpoint.json'), '{');
  assert.equal(sp(1, 'checkpoint', 'save').saved, false);
  assert.equal(bytes(), '{');
});

test('a new checkpoint does not rediscover receipts from the previous revision', t => {
  const { cwd, write, contract, sp } = fixture(t);
  writeMissingInputDriver(cwd);
  sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/runs/r1/receipt.json');
  const before = sp(0, 'checkpoint', 'save', '--file', '.stackpowers/r1.json').checkpoint;
  assert.equal(before.verified_state.items[0].verdict, 'BLOCKED');
  write('contract.json', { ...contract, revision: 2 });
  const after = sp(0, 'checkpoint', 'save').checkpoint;
  assert.deepEqual(after.verified_state.items, []);
  assert.equal(after.implementation_status.stage, 'proposed');
});

test('Stop rejects truncated or ambiguous Markdown and conflicting task labels', async t => {
  const { file, write, event, sp } = fixture(t, { withDriver: false });
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--file', '.stackpowers/checkpoint.md');
  const markdown = fs.readFileSync(file('checkpoint.md'), 'utf8');
  assert.deepEqual(await event(), {});
  for (const invalid of [
    markdown.split('## 10.')[0],
    markdown.replace('## 5.', '- **Stage:** proposed\n## 5.'),
    markdown.replace('## 5.', '## 4. Conflicting stage\n- **Stage:** blocked\n## 5.'),
    markdown.replace('(rev `1`)', '(rev `1`) (rev `2`)'),
  ]) {
    assert.notEqual(invalid, markdown);
    fs.writeFileSync(file('checkpoint.md'), invalid);
    assert.equal((await event()).decision, 'block');
  }
  write('checkpoint.json', { ...checkpoint, task_id: 'other-task' });
  assert.equal((await event()).decision, 'block');
});

test('checkpoint save preflights both destinations before updating a Markdown-only handoff', t => {
  const { file, write, contract, sp } = fixture(t);
  const md = '.stackpowers/checkpoint.md';
  sp(0, 'checkpoint', 'save', '--file', md, '--stage', 'blocked', '--next-step', 'Recover input');
  const original = fs.readFileSync(file('checkpoint.md'));
  write('contract.json', { ...contract, revision: 2 });
  assert.equal(sp(1, 'checkpoint', 'save', '--md', md).saved, false);
  assert.equal(fs.existsSync(file('checkpoint.json')), false);
  assert.deepEqual(fs.readFileSync(file('checkpoint.md')), original);

  write('contract.json', contract);
  const { checkpoint } = sp(0, 'checkpoint', 'save', '--md', md);
  assert.equal(checkpoint.budget_next_step.authorized_next_step, 'Recover input');
  assert.equal(checkpoint.implementation_status.stage, 'blocked');
  const json = fs.readFileSync(file('checkpoint.json'));
  fs.writeFileSync(file('checkpoint.md'), 'incomplete');
  assert.equal(sp(1, 'checkpoint', 'save', '--md', md, '--next-step', 'New input').saved, false);
  assert.deepEqual(fs.readFileSync(file('checkpoint.json')), json);
  assert.equal(fs.readFileSync(file('checkpoint.md'), 'utf8'), 'incomplete');
});

test('an explicit checkpoint import cannot overwrite a different task', t => {
  const { file, write, contract, sp } = fixture(t);
  const legacy = '.stackpowers/r1.json';
  sp(0, 'checkpoint', 'save', '--file', legacy, '--stage', 'blocked');
  write('contract.json', { ...contract, revision: 2 });
  sp(0, 'checkpoint', 'save', '--next-step', 'New task');
  const current = fs.readFileSync(file('checkpoint.json'));
  const args = ['checkpoint', 'save', '--in', legacy];
  assert.equal(sp(1, ...args, '--contract', '.stackpowers/contract.json').saved, false);
  assert.equal(sp(1, ...args).saved, false);
  assert.deepEqual(fs.readFileSync(file('checkpoint.json')), current);
  assert.equal(sp(1, ...args, '--contract', '.stackpowers/contract.json', '--file', '.stackpowers/new.json').saved, false);
  assert.equal(fs.existsSync(file('new.json')), false);
  const copy = sp(0, ...args, '--file', '.stackpowers/archive.md');
  assert.equal(copy.checkpoint.goal_intent.contract_revision, 1);
  const same = sp(0, 'checkpoint', 'save', '--in', '.stackpowers/checkpoint.json',
    '--contract', '.stackpowers/contract.json', '--md', '.stackpowers/checkpoint.md');
  assert.deepEqual(same.checkpoint, JSON.parse(current));
});

test('Stop rejects ambiguous JSON checkpoint bindings without confusing text or sibling objects', async t => {
  const { file, write, contract, sp, event } = fixture(t, { withDriver: false });
  write('contract.json', { ...contract, task_id: 'csv-T2' });
  const { checkpoint: cp } = sp(0, 'checkpoint', 'save', '--stage', 'blocked',
    '--next-step', 'Read {"stage":"proposed"} then check input', '--md', '.stackpowers/checkpoint.md');
  const json = JSON.stringify({ ...cp, notes: [{ stage: 'A' }, { stage: 'B' }] });
  fs.writeFileSync(file('checkpoint.json'), json);
  assert.deepEqual(await event(), {});
  for (const invalid of [
    json.replace('"contract_id":', '"contract_id":"other","contract_id":'),
    json.replace('"task_id":', '"task_id":"csv-T1","task_id":'),
    json.replace('"contract_revision":', '"contract_revision":2,"contract_revision":'),
    json.replace('"stage":', '"\\u0073tage":"proposed","stage":'),
    JSON.stringify({ ...cp, contract_id: 'other' }),
    JSON.stringify({ ...cp, contract_revision: 2 }),
    JSON.stringify({ ...cp, original_intent: 'Fix CSV footer order' }),
    'incomplete JSON\n' + fs.readFileSync(file('checkpoint.md'), 'utf8'),
  ]) {
    assert.notEqual(invalid, json);
    fs.writeFileSync(file('checkpoint.json'), invalid);
    assert.equal((await event()).decision, 'block');
    assert.equal(sp(1, 'checkpoint', 'load').valid, false);
  }
});

test('a repeated receipt revision cannot select the current task', async t => {
  const { cwd, file, event, sp } = fixture(t);
  writeMissingInputDriver(cwd);
  const { receipt } = sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
    '--driver', 'verify.mjs', '--out', '.stackpowers/receipt.json');
  assert.deepEqual(await event(), {});
  const original = JSON.stringify(receipt);
  const duplicate = original.replace('"contract_revision":', '"contract_revision":2,"contract_revision":');
  assert.notEqual(duplicate, original);
  fs.writeFileSync(file('receipt.json'), duplicate);
  assert.equal((await event()).decision, 'block');
});

for (const source of ['checkpoint', 'receipt']) {
  test('an explicit ID cannot reuse another intent’s blocked ' + source, async t => {
    const { cwd, file, write, event, sp } = fixture(t);
    fs.renameSync(file('contract.json'), file('legacy.json'));
    const init = (part, out) => sp(0, 'contract', 'init', '--id', 'csv-100',
      '--prompt', 'Fix CSV export for ' + part, '--out', out).contract;
    const first = init('header order', 'first.json');
    const second = init('embedded newlines', 'second.json');
    assert.equal(first.id, second.id);
    assert.equal(first.revision, second.revision);
    assert.notEqual(first.intent_digest, second.intent_digest);
    write('contract.json', first);
    if (source === 'checkpoint') {
      sp(0, 'checkpoint', 'save', '--stage', 'BLOCKED', '--md', '.stackpowers/checkpoint.md');
    } else {
      writeMissingInputDriver(cwd);
      const { receipt } = sp(2, 'verify', 'run', '--contract', '.stackpowers/contract.json',
        '--driver', 'verify.mjs', '--out', '.stackpowers/runs/r1/receipt.json');
      assert.equal(receipt.contract_intent_digest, first.intent_digest);
    }
    assert.deepEqual(await event(), {});
    for (const changed of [
      second, { ...first, intent: undefined }, { ...second, intent_digest: undefined },
      { ...second, intent_digest: first.intent_digest },
    ]) {
      write('contract.json', changed);
      assert.equal((await event()).decision, 'block');
      assert.deepEqual(await event('Stop', { stop_hook_active: true }), {});
    }

    assert.equal(sp(1, 'checkpoint', 'save', '--file', '.stackpowers/invalid.json').saved, false);
    assert.equal(fs.existsSync(file('invalid.json')), false);
    write('contract.json', second);
    if (source === 'checkpoint') {
      const prior = fs.readFileSync(file('checkpoint.json'));
      assert.equal(sp(1, 'checkpoint', 'save').saved, false);
      assert.deepEqual(fs.readFileSync(file('checkpoint.json')), prior);
      write('contract.json', first);
      const cp = JSON.parse(prior);
      write('checkpoint.json', { ...cp, goal_intent: { ...cp.goal_intent, original_intent: undefined } });
      assert.equal((await event()).decision, 'block');
      write('contract.json', second);
      fs.renameSync(file('checkpoint.json'), file('archived.json'));
      assert.equal((await event()).decision, 'block');
    } else {
      const fresh = sp(0, 'checkpoint', 'save', '--file', '.stackpowers/next.json').checkpoint;
      assert.deepEqual(fresh.verified_state.items, []);
    }
    write('contract.json', first);
    assert.deepEqual(await event(), {});
  });
}

test('legacy contracts without an intent still support honest JSON and Markdown handoffs', async t => {
  const { file, write, contract, event, sp } = fixture(t);
  write('contract.json', { id: contract.id, revision: 1, endpoint: contract.endpoint });
  sp(0, 'checkpoint', 'save', '--stage', 'blocked', '--md', '.stackpowers/checkpoint.md');
  assert.deepEqual(await event(), {});
  fs.renameSync(file('checkpoint.json'), file('archived.json'));
  assert.deepEqual(await event(), {});
  write('contract.json', contract);
  assert.equal((await event()).decision, 'block');
});
