import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';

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

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-stop-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, '.stackpowers', name);
  fs.mkdirSync(file(''));
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const contract = { ...csv, verification: { strategy: 'cli', driver: 'verify.mjs' } };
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
  const { file, write, contract, event, sp } = fixture(t);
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
  const { file, write, contract, event, sp } = fixture(t);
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
