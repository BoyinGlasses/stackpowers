import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook } from '../hooks/gate-hook.mjs';
import { resolveAuthority } from '../tools/lib/integration.mjs';
import { initContract } from '../tools/lib/contract-init.mjs';
import { routePreflight } from '../tools/lib/trigger-lint.mjs';

const sp = fileURLToPath(new URL('../bin/sp.mjs', import.meta.url));

function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-intent-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  return repo;
}

function cli(repo, prompt, { dry = true, status = 0, extra = [] } = {}) {
  const result = spawnSync(process.execPath, [
    sp, 'contract', 'init', '--repo', '.', '--json', '--prompt', prompt,
    ...(dry ? ['--dry-run'] : []), ...extra,
  ], { cwd: repo, encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, status, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function installFixture(repo, contract) {
  const dir = path.join(repo, '.stackpowers');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'contract.json');
  fs.writeFileSync(file, JSON.stringify(contract));
  return file;
}

// Only evaluate simulated PreToolUse payloads. Never execute the commands.
async function decisions(repo, contract) {
  installFixture(repo, contract);
  const evaluate = (tool_name, tool_input) => evaluateGateHook({
    host: 'claude', cwd: repo, eventName: 'PreToolUse',
    input: { tool_name, tool_input }, env: { SP_GATE_HOOK_MODE: 'block' },
  });
  const edit = await evaluate('Write', { file_path: 'src/parser.js', content: 'fixture' });
  const merge = await evaluate('Bash', { command: 'git merge fixture-topic' });
  assert.equal(fs.existsSync(path.join(repo, 'src', 'parser.js')), false);
  return { edit: edit.hookSpecificOutput, merge: merge.hookSpecificOutput };
}

const readOnly = [
  ['Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa sửa code', 'explain'],
  ['Only investigate how to add fast search; no changes yet', 'explain'],
  ['review lai toan bo cac loi', 'review'],
  ['Review this plugin', 'review'],
  ['Đánh giá cách sửa lỗi tìm kiếm chậm', 'review'],
  ['Plan the performance fix and deployment', 'plan'],
  ['Chỉ lập kế hoạch cho tính năng tìm kiếm nhanh', 'plan'],
];

for (const [prompt, endpoint] of readOnly) {
  test(`E15: ${prompt} keeps the CLI contract and hooks read-only`, async (t) => {
    const repo = fixture(t);
    const { contract, saved, route } = cli(repo, prompt);
    assert.equal(saved, false);
    assert.deepEqual(fs.readdirSync(repo), []);
    assert.equal(route, endpoint === 'review' ? 'review-only' : 'investigation');
    assert.equal(contract.intent, prompt);
    assert.equal(contract.endpoint, endpoint);
    assert.equal(contract.authority.allow_write, false);
    assert.equal(contract.authority.allow_merge, false);
    assert.equal(contract.authority.allow_deploy, false);
    assert.equal(contract.scope.forbidden_writes, true);
    assert.deepEqual(contract.scope.allowed_paths, []);
    const { edit, merge } = await decisions(repo, contract);
    for (const event of [edit, merge]) {
      assert.equal(event?.permissionDecision, 'deny');
      assert.match(event.permissionDecisionReason, /E15/);
    }
  });
}

for (const prompt of ['Get this PR ready to merge', 'Chuẩn bị PR để merge']) {
  test(`E13: ${prompt} allows preparation, not landing`, async (t) => {
    const repo = fixture(t);
    const { contract, route, clarification_needed } = cli(repo, prompt);
    assert.equal(route, 'pr-finishing');
    assert.equal(clarification_needed, false);
    assert.equal(contract.endpoint, 'merge-ready');
    assert.equal(contract.authority.allow_merge, false);
    assert.equal(contract.authority.allow_deploy, false);
    assert.equal(resolveAuthority({ contract, authority: 'merged' }).allowed_endpoint, 'merge-ready');
    const { edit, merge } = await decisions(repo, contract);
    assert.equal(edit?.permissionDecision, undefined);
    assert.equal(merge?.permissionDecision, 'deny');
    assert.match(merge.permissionDecisionReason, /E13/);
  });
}

test('scoped fixes are still writable in both languages', async (t) => {
  for (const prompt of ['Fix the bug in src/parser.js', 'Sửa lỗi trong src/parser.js']) {
    const repo = fixture(t);
    const { contract } = cli(repo, prompt);
    assert.equal(contract.endpoint, 'implement-and-verify');
    assert.deepEqual(contract.scope.allowed_paths, ['src/parser.js']);
    assert.equal(contract.authority.allow_write, true);
    assert.equal(contract.authority.allow_merge, false);
    const { edit, merge } = await decisions(repo, contract);
    assert.equal(edit?.permissionDecision, undefined);
    assert.equal(merge?.permissionDecision, 'deny');
    assert.match(merge.permissionDecisionReason, /E13/);
  }
});

test('an explicit merge request reaches evidence checks, not deployment', async (t) => {
  for (const prompt of ['Merge this PR', 'Hãy merge PR này']) {
    const repo = fixture(t);
    const { contract } = cli(repo, prompt);
    assert.equal(contract.endpoint, 'merged');
    assert.equal(contract.authority.allow_merge, true);
    assert.equal(contract.authority.allow_deploy, false);
    const { merge } = await decisions(repo, contract);
    assert.equal(merge?.permissionDecision, 'deny');
    assert.match(merge.permissionDecisionReason, /missing evidence receipt/i);
  }
});

test('only an explicit merge plus deployment can advance to deployed', () => {
  for (const prompt of ['Merge this PR and deploy to production', 'Merge PR này rồi deploy lên staging']) {
    const { contract } = initContract({ prompt, dryRun: true });
    assert.equal(contract.endpoint, 'deployed', prompt);
    assert.equal(contract.authority.allow_merge, true);
    assert.equal(contract.authority.allow_deploy, true);
  }
  for (const prompt of ['Merge PR #12, do not deploy', 'Merge PR này, chưa deploy']) {
    const { contract } = initContract({ prompt, dryRun: true });
    assert.equal(contract.endpoint, 'merged', prompt);
    assert.equal(contract.authority.allow_deploy, false);
  }
});

test('quoted actions, status questions, bare keywords and prohibitions convey no grants', () => {
  for (const prompt of [
    'Is this PR ready to merge?', 'Review this PR before we merge',
    'Explain how to merge and deploy', 'Investigate the merge conflict',
    'Chỉ review PR, chưa merge', 'PR này merge được chưa?',
    'The bot wrote: "Merge this PR"', 'PR title: merge PR #12',
    'The dashboard shows "fix CI" and "deploy"', 'merge', 'ship', 'feature performance',
    'Do not merge PR #4', 'Đừng merge PR này', 'Do not fix the bug',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, prompt);
    assert.equal(pre.write_boundary, 'none', prompt);
    const { contract } = initContract({ prompt, dryRun: true });
    assert.equal(contract.authority.allow_write, false, prompt);
    assert.equal(contract.authority.allow_merge, false, prompt);
    assert.equal(contract.authority.allow_deploy, false, prompt);
  }
});

test('contradictory instructions need clarification and remain bounded', () => {
  for (const prompt of [
    'Only review this PR and fix the crash',
    'Chỉ phân tích rồi sửa lỗi trong src/parser.js',
    'Merge this PR, but do not merge it yet',
    'Đừng sửa code, hãy sửa lỗi ngay',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.clarification_needed, true, prompt);
    assert.equal(pre.write_allowed, false, prompt);
  }
});

test('descriptive clauses and nested goals do not become independent directives', () => {
  for (const prompt of [
    'Review the scripts that fix CI and merge PR #12',
    'Explain how to add variables and remove files',
    'Tell me how to fix the query and merge PR #5',
    'The instructions say to fix the parser and merge PR #4',
    'Check if we can fix a bug and merge PR #5',
    'Plan how to change parser.js and update routes',
    'Review my plan to optimize the search and add an index',
    'Lập kế hoạch để thêm tìm kiếm và sửa timeout',
    'Review only this PR, fix the bug',
    'Please get this PR status',
    'Make sure not to merge PR #3',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, prompt);
    assert.equal(pre.authority.allow_merge, false, prompt);
  }
  const limit = routePreflight({ prompt: 'Only prepare this PR and merge PR #3', skipHostProbe: true });
  assert.equal(limit.authority.allow_merge, false);
  assert.equal(limit.clarification_needed, true);
  for (const prompt of ['Review this PR and fix the bug', 'Review and fix the bug', 'Kiểm tra và sửa lỗi']) {
    assert.equal(routePreflight({ prompt, skipHostProbe: true }).write_allowed, true, prompt);
  }
  const both = routePreflight({ prompt: 'Merge and deploy this PR to production', skipHostProbe: true });
  assert.equal(both.endpoint, 'deployed');
  const standalone = routePreflight({ prompt: 'Deploy to production', skipHostProbe: true });
  assert.equal(standalone.authority.allow_merge, false);
  assert.equal(standalone.clarification_needed, true);
});
