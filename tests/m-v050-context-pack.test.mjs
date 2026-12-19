import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { packContextAnchor } from '../tools/lib/context-compiler.mjs';
import { runPreCompactHook } from '../hooks/pre-compact.mjs';

const SP_BIN = path.resolve('bin/sp.mjs');

test('sp context pack stays <=500 tokens on large contracts and preserves authority and premise locks', (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v050-pack-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.stackpowers'), { recursive: true });
  const contractPath = path.join(repo, '.stackpowers', 'contract.json');
  fs.writeFileSync(contractPath, JSON.stringify({
    id: 'big-contract',
    revision: 3,
    intent: `Review authentication flow carefully without modifying code ${'detail '.repeat(80)}`,
    endpoint: 'review',
    authority: { allow_write: false, allow_merge: false, allow_deploy: false },
    non_goals: ['No code edits', 'No merge', 'No deploy', 'No DB schema change', 'No new deps'],
    scope: { allowed_paths: [] },
  }), 'utf8');
  const historyPath = path.join(repo, '.stackpowers', 'history.json');
  fs.writeFileSync(historyPath, JSON.stringify([
    { gate: 'auth-test', premise: 'cookie-domain', verdict: 'FAIL' },
    { gate: 'auth-test', premise: 'cookie-domain', verdict: 'FAIL' },
  ]), 'utf8');

  const packed = packContextAnchor({ repoDir: repo, contractPath, historyPath, maxTokens: 500 });
  assert.equal(packed.ok, true);
  assert.ok(packed.estimated_tokens <= 500, `Exceeded 500 tokens: ${packed.estimated_tokens}`);
  assert.match(packed.anchor, /endpoint: review/);
  assert.match(packed.anchor, /write=false,merge=false,deploy=false/);
  assert.match(packed.anchor, /premise_lock: auth-test:cookie-domain/);

  const cli = spawnSync(process.execPath, [SP_BIN, 'context', 'pack', '--repo', repo, '--history', historyPath, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.ok(JSON.parse(cli.stdout).estimated_tokens <= 500);

  const hookOut = runPreCompactHook({ cwd: repo, host: 'claude' });
  assert.equal(hookOut.hookSpecificOutput.hookEventName, 'PreCompact');
  assert.match(hookOut.hookSpecificOutput.additionalContext, /endpoint: review/);
});
