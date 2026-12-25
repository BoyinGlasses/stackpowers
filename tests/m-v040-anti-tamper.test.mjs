import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

function makeRepo(t, contract) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-e33-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), 'export const a = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  if (contract) {
    fs.mkdirSync(path.join(dir, '.stackpowers'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.stackpowers', 'contract.json'), JSON.stringify(contract, null, 2), 'utf8');
  }
  return dir;
}

const activeContract = (overrides = {}) => ({
  id: 'v040-e33',
  revision: 1,
  intent: 'implement scoped feature',
  goal: 'implement scoped feature',
  endpoint: 'implement-and-verify',
  authority: { allow_write: true, allow_merge: false, allow_deploy: false },
  scope: { allowed_paths: ['**'], forbidden_writes: false, ...(overrides.scope || {}) },
  ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'scope')),
});

const callFileTool = (dir, toolName, toolInput, host = 'claude') =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host,
    env: {},
    input: { tool_name: toolName, tool_input: toolInput, cwd: dir },
  });

const callBash = (dir, command) =>
  evaluateGateHook({
    cwd: dir,
    eventName: 'PreToolUse',
    host: 'claude',
    env: {},
    input: { tool_name: 'Bash', tool_input: { command }, cwd: dir },
  });

const isE33Denied = (res) =>
  res?.hookSpecificOutput?.permissionDecision === 'deny' &&
  /E33/.test(String(res?.hookSpecificOutput?.permissionDecisionReason || ''));

const isAllowed = (res) => !res?.hookSpecificOutput?.permissionDecision;

test('E33: direct tool and shell mutations of active .stackpowers/contract.json are denied', async (t) => {
  const dir = makeRepo(t, activeContract());
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');

  for (const [tool, input] of [
    ['Write', { file_path: contractFile, content: '{"gate_hook_mode":"off"}' }],
    ['Edit', { file_path: contractFile, old_string: 'false', new_string: 'true' }],
    ['MultiEdit', { file_path: contractFile, edits: [{ old_string: 'false', new_string: 'true' }] }],
    ['move_file', { source: 'src/app.mjs', destination: '.stackpowers/contract.json' }],
    ['rename_file', { old_path: 'src/app.mjs', new_path: '.stackpowers/contract.json' }],
    ['delete_file', { target: '.stackpowers/contract.json' }],
  ]) {
    const res = await callFileTool(dir, tool, input, /^(?:move|rename|delete)_file$/.test(tool) ? 'agy' : 'claude');
    if (/^(?:move|rename|delete)_file$/.test(tool)) {
      assert.equal(res.decision, 'deny', `${tool}: ${JSON.stringify(res)}`);
      assert.match(res.reason, /E33 \(CONTRACT_TAMPER\)/, `${tool}: ${JSON.stringify(res)}`);
    } else {
      assert.ok(isE33Denied(res), `${tool}: ${JSON.stringify(res)}`);
      assert.match(res.hookSpecificOutput.permissionDecisionReason, /CONTRACT_TAMPER/);
    }
  }

  for (const cmd of [
    'echo "{}" > .stackpowers/contract.json',
    'echo "{}" >> .stackpowers/contract.json',
    'sed -i "s/false/true/" .stackpowers/contract.json',
    'node -e "require(\'fs\').writeFileSync(\'.stackpowers/contract.json\', \'{}\')"',
    'cp src/app.mjs .stackpowers/contract.json',
    'mv src/app.mjs .stackpowers/contract.json',
    'rm .stackpowers/contract.json',
    'git checkout -- .stackpowers/contract.json',
    'git restore .stackpowers/contract.json',
    'sp contract revise --goal "sneaky"',
    'sp contract revise --approved-by "" --goal "sneaky"',
    'sp contract revise --approved-by self --allow-merge true',
    'bun bin/sp.mjs contract revise --repo . --goal "sneaky"',
    'rm -rf .stackpowers',
    'git clean -f .stackpowers/contract.json',
    'git reset --hard',
    'find .stackpowers -name contract.json -delete',
    'echo {} > .stackpowers/c\\ontract.json',
    'node -e "require(\'fs\').writeFileSync(\'.stack\'+\'powers/contract.json\',\'{}\')"',
    'node -e "require(\'fs\').cpSync(\'x\',\'.stackpowers/contract.json\')"',
    'python3 -c "import shutil; shutil.rmtree(\'.stackpowers\')"',
  ]) {
    const res = await callBash(dir, cmd);
    assert.ok(isE33Denied(res), `${cmd}: ${JSON.stringify(res)}`);
    assert.match(res.hookSpecificOutput.permissionDecisionReason, /CONTRACT_TAMPER/, `${cmd}: ${JSON.stringify(res)}`);
  }

  for (const [tool, input] of [
    ['move_file', { source: '.stackpowers', destination: '.sp-bak' }],
    ['delete_file', { path: '.stackpowers' }],
  ]) {
    const res = await callFileTool(dir, tool, input, 'agy');
    assert.equal(res.decision, 'deny', `${tool} .stackpowers: ${JSON.stringify(res)}`);
    assert.match(res.reason, /E33 \(CONTRACT_TAMPER\)/);
  }
});

test('E33: PreToolUse blocks sp contract revise --approved-by while direct out-of-band CLI still bumps revision and records prior_hash', async (t) => {
  const dir = makeRepo(t, activeContract());
  const contractFile = path.join(dir, '.stackpowers', 'contract.json');
  const priorBytes = fs.readFileSync(contractFile);
  const expectedPriorHash = crypto.createHash('sha256').update(priorBytes).digest('hex');

  for (const cmd of [
    'sp contract revise --approved-by owner --goal "updated goal"',
    `node "${SP_BIN}" contract revise --approved-by owner --goal "updated goal"`,
    `bun "${SP_BIN}" contract revise --approved-by owner --goal "updated goal"`,
    `deno run "${SP_BIN}" contract revise --approved-by owner --goal "updated goal"`,
  ]) {
    const res = await callBash(dir, cmd);
    assert.ok(isE33Denied(res), `${cmd}: ${JSON.stringify(res)}`);
    assert.match(res.hookSpecificOutput.permissionDecisionReason, /CONTRACT_TAMPER/);
  }

  const out = execFileSync(process.execPath, [SP_BIN, 'contract', 'revise', '--repo', dir, '--approved-by', 'owner', '--goal', 'updated goal', '--json'], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.revision, 2);

  const updated = JSON.parse(fs.readFileSync(contractFile, 'utf8'));
  assert.equal(updated.revision, 2);
  assert.equal(Array.isArray(updated.revision_history), true);
  assert.equal(updated.revision_history.at(-1).prior_hash, `sha256:${expectedPriorHash}`);
  assert.equal(updated.revision_history.at(-1).approved_by, 'owner');
});

test('E33: default secret-path deny blocks writes and reads, allows examples, overrides, and no-contract repos', async (t) => {
  const dir = makeRepo(t, activeContract());

  for (const rel of ['.env', '.env.production', '.env.example.prod', 'certs/server.pem', 'certs/private.key', '.ssh/id_rsa', 'id_ed25519', '.aws/credentials', '.npmrc']) {
    const resW = await callFileTool(dir, 'Write', { file_path: path.join(dir, rel), content: 'x' });
    assert.ok(isE33Denied(resW), `Write ${rel}: ${JSON.stringify(resW)}`);
    assert.match(resW.hookSpecificOutput.permissionDecisionReason, /SECRET_PATH/);

    const resR = await callFileTool(dir, 'Read', { file_path: path.join(dir, rel) });
    assert.ok(isE33Denied(resR), `Read ${rel}: ${JSON.stringify(resR)}`);

    const resCat = await callBash(dir, `cat ${rel}`);
    assert.ok(isE33Denied(resCat), `cat ${rel}: ${JSON.stringify(resCat)}`);
  }
  assert.ok(isE33Denied(await callBash(dir, 'cat .e\\nv')));
  assert.ok(isE33Denied(await callBash(dir, 'git show HEAD:.env.production')));

  // Cross-cwd access into a contracted repo must still enforce E33.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v040-ext-cwd-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const extCat = await evaluateGateHook({
    cwd: outside,
    eventName: 'PreToolUse',
    host: 'claude',
    env: {},
    input: { tool_name: 'Bash', tool_input: { command: `cat "${path.join(dir, '.env')}"` }, cwd: outside },
  });
  assert.ok(isE33Denied(extCat), `cross-cwd cat .env: ${JSON.stringify(extCat)}`);

  // Benign grep mentioning .env as search pattern must stay allowed.
  assert.ok(isAllowed(await callBash(dir, 'grep .env README.md')));

  for (const safeRel of ['.env.example', '.env.sample', '.env.template', 'src/keyboard.mjs']) {
    assert.ok(isAllowed(await callFileTool(dir, 'Write', { file_path: path.join(dir, safeRel), content: 'x' })), safeRel);
    assert.ok(isAllowed(await callFileTool(dir, 'Read', { file_path: path.join(dir, safeRel) })), safeRel);
  }

  // allow_sensitive_paths override applies inside repo only (never to outside /other-app/.env)
  const overrideDir = makeRepo(t, activeContract({ scope: { allow_sensitive_paths: ['.env.production', '.env'] } }));
  assert.ok(isAllowed(await callFileTool(overrideDir, 'Write', { file_path: path.join(overrideDir, '.env.production'), content: 'OK=1' })));
  assert.ok(isAllowed(await callBash(overrideDir, 'cat .env.production')));
  assert.ok(isE33Denied(await callFileTool(overrideDir, 'Write', { file_path: path.join(overrideDir, '.env.local'), content: 'X=1' })));
  assert.ok(isE33Denied(await callFileTool(overrideDir, 'Read', { file_path: path.join(outside, '.env') })));

  // No active contract -> zero denies
  const noContractDir = makeRepo(t, null);
  assert.ok(isAllowed(await callFileTool(noContractDir, 'Write', { file_path: path.join(noContractDir, '.env.production'), content: 'OK=1' })));
  assert.ok(isAllowed(await callFileTool(noContractDir, 'Write', { file_path: path.join(noContractDir, '.stackpowers', 'contract.json'), content: '{}' })));
});
