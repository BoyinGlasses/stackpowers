import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { handleMcpRequest } from '../tools/lib/mcp/handlers.mjs';
import { MCP_TOOLS } from '../tools/lib/mcp/tools.mjs';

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
