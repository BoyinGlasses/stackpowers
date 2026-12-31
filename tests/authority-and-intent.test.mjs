// Consolidated domain test suite: authority-and-intent.test.mjs
// Merged from: m-authority.test.mjs, m-authority-intent.test.mjs, m-v100-wave1-awaits-approval.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluateGateHook, findContractRepoRoot } from '../hooks/gate-hook.mjs';
import { isMergeAuthorized, isReadOnlyContract, resolveAuthority } from '../tools/lib/authority.mjs';
import { initContract } from '../tools/lib/contract/init.mjs';
import { normalizePosix, pathMatchesAllowed } from '../tools/lib/diff-core.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';

// ============================================================================
// Section: m-authority.test.mjs
// ============================================================================
{
test('starter contracts declare executable local authority and no remote grants', () => {
  const contract = JSON.parse(readFileSync(new URL('../templates/contract.json', import.meta.url), 'utf8'));
  const result = resolveAuthority({ contract });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.allowed_endpoint, 'accepted');
  assert.equal(isMergeAuthorized(contract), false);
  assert.deepEqual(contract.authority, {
    allow_write: true, allow_merge: false, allow_deploy: false, allow_gate_change: false,
  });
});

test('an explicit no-write scope wins over endpoint, flags and CLI authority', () => {
  const contract = {
    endpoint: 'deployed',
    authority: { allow_write: true, allow_merge: true, allow_deploy: true },
    scope: { forbidden_writes: true },
  };
  assert.equal(resolveAuthority({ contract, authority: 'deployed' }).allowed_endpoint, 'review');
  assert.equal(resolveAuthority({ contract: { ...contract, scope: {} } }).allowed_endpoint, 'deployed');
});

test('an endpoint alone is not a merge or deployment grant', () => {
  for (const endpoint of ['merged', 'deployed']) {
    assert.equal(resolveAuthority({ contract: { endpoint } }).allowed_endpoint, 'merge-ready');
    assert.equal(resolveAuthority({ contract: { endpoint, authority: endpoint } }).allowed_endpoint, endpoint);
  }
});

test('hook predicates enforce the same ceilings as integration, including legacy grants', () => {
  for (const [contract, readOnly, merge] of [
    [{ endpoint: 'plan', authority: 'merged' }, true, false],
    [{ endpoint: 'merge-ready', authority: { allow_merge: true } }, false, false],
    [{ endpoint: 'accepted', authority: { allow_merge: true } }, false, true],
    [{ endpoint: 'merged', authority: 'read-only' }, true, false],
    [{ endpoint: 'merged', authority: { allow_write: false, allow_merge: true } }, true, false],
    [{ endpoint: 'merged', authority: 'merged', scope: { forbidden_writes: true } }, true, false],
    [{ endpoint: 'merged', authority: { allow_write: 'no', allow_merge: true } }, true, false],
    [{ endpoint: 'implement-and-verify' }, false, false],
    [{ endpoint: 'merged' }, false, false],
    [{ endpoint: 'deployed', authority: 'deployed' }, false, true],
  ]) {
    assert.equal(isReadOnlyContract(contract), readOnly, JSON.stringify(contract));
    assert.equal(isMergeAuthorized(contract), merge, JSON.stringify(contract));
  }
});

test('pathMatchesAllowed normalizes traversal paths and enforces explicit denials', () => {
  assert.equal(normalizePosix('src/b/../a/alpha.txt'), 'src/a/alpha.txt');
  assert.equal(pathMatchesAllowed('src/b/../a/alpha.txt', ['src/b/**']), false);
  assert.equal(pathMatchesAllowed('../outside.txt', ['**']), false);
  assert.equal(pathMatchesAllowed('/etc/passwd', ['**']), false);
  assert.equal(pathMatchesAllowed('/../etc/passwd', ['**']), false);
  assert.equal(pathMatchesAllowed('C:\\Windows\\win.ini', ['**']), false);
  assert.equal(pathMatchesAllowed('C:', ['**']), false);
  assert.equal(pathMatchesAllowed('./src//b/beta.txt', ['src/b/**']), true);

  assert.equal(pathMatchesAllowed('src/b/secret.txt', ['src/b/**', '!src/b/secret.txt']), false);
  assert.equal(pathMatchesAllowed('src/b/beta.txt', ['src/b/**', '!src/b/secret.txt']), true);
  assert.equal(pathMatchesAllowed('src/b/secret.txt', ['src/b/**'], { deniedPatterns: ['src/b/secret.txt'] }), false);
  assert.equal(pathMatchesAllowed('src/b/beta.txt', ['!src/b/secret.txt']), false);
});
}

// ============================================================================
// Section: m-authority-intent.test.mjs
// ============================================================================
{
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
    assert.deepEqual(contract.scope.allowed_paths, ['src/parser.js', 'tests/**', 'test/**', '**/*.test.*', '**/*.spec.*']);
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

test('quoted filenames retain a prohibition without interpreting quoted text as a request', (t) => {
  const repo = fixture(t);
  for (const target of ['`auth.js`', '"config.json"', "'auth.js'", '“src/parser.js”']) {
    const result = cli(repo, 'Fix bug in function that ignores errors and do not modify ' + target, { dry: false });
    assert.equal(result.saved, false, target);
    assert.equal(result.clarification_needed, true, target);
    assert.equal(result.contract.authority.allow_write, false, target);
    assert.equal(result.contract.scope.forbidden_writes, true, target);
    assert.deepEqual(fs.readdirSync(repo), []);
  }
});

test('removing a prohibition cannot promote adjacent words into a new directive', () => {
  for (const prompt of [
    'Explain PR, do not push merge PR',
    'Explain PR, do not push, deploy, and edit',
    'Explain PR, do not push and edit files',
    'Explain PR, do not edit, and edit',
    'Edit',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, prompt);
    assert.equal(pre.authority.allow_merge, false, prompt);
  }
  const preview = (prompt) => initContract({ prompt, dryRun: true }).contract;
  const prepare = preview('Prepare PR for branch that fails and do not merge, then merge PR');
  assert.equal(prepare.endpoint, 'merge-ready');
  assert.equal(prepare.authority.allow_merge, false);
  assert.equal(prepare.authority.allow_deploy, false);
  assert.equal(preview('Merge PR, but do not merge').authority.allow_write, false);
});

test('inspection asides require a completed check, not pending approval or unknown context', (t) => {
  const repo = fixture(t);
  for (const status of [
    'approval still pending', 'waiting for owner sign-off', 'unless the user declines',
    'status unknown', 'chờ duyệt', 'now that tests pass subject to approval',
    'pending approval) (now that tests pass',
  ]) {
    const prompt = 'Inspect the draft (' + status + ') fix it';
    const result = cli(repo, prompt);
    assert.equal(result.contract.authority.allow_write, false, prompt);
    assert.equal(result.contract.scope.forbidden_writes, true, prompt);
    assert.equal(result.contract.endpoint, 'explain', prompt);
  }
  const ready = cli(repo, 'Inspect the draft (now that checks are green) repair it');
  assert.equal(ready.contract.authority.allow_write, true);
  assert.equal(ready.contract.authority.allow_merge, false);
  assert.deepEqual(fs.readdirSync(repo), []);
});

test('context, future consent and quoted instructions never become independent edits', () => {
  for (const prompt of [
    'If I approve. Refactor auth module',
    'If tests pass, refactor auth module',
    'If tests pass. Merge this PR',
    'Inspect how to format foo() fix it',
    'Inspect the handler (after I approve) fix it',
    'Inspect the handler (now that tests pass) "fix it"',
    'Inspect the handler (do not edit files) fix it',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, prompt);
    assert.equal(pre.authority.allow_merge, false, prompt);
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

for (const [prompt, endpoint] of [
  ['Plan: add search and update docs', 'plan'],
  ['Lập kế hoạch: thêm thanh tìm kiếm và cập nhật giao diện', 'plan'],
  ['Review my plan: add filters, update tests', 'review'],
  ['Review this checklist:\nAdd filters\nPlease update tests', 'review'],
]) {
  test('an informational list stays under its heading: ' + prompt, (t) => {
    const repo = fixture(t);
    const preview = cli(repo, prompt);
    assert.equal(preview.contract.authority.allow_write, false);
    assert.equal(preview.contract.endpoint, endpoint);
    assert.equal(preview.route, endpoint === 'plan' ? 'investigation' : 'review-only');
    assert.equal(preview.contract.scope.forbidden_writes, true);
    assert.deepEqual(fs.readdirSync(repo), []);
  });
}

for (const [prompt, pending] of [
  ['Merge this PR after I approve it', true],
  ['Merge PR này sau khi anh duyệt', true],
  ['Can you merge this PR? Just asking, please take no action.', false],
  ['Can you merge this PR? Just asking.', false],
  ['Merge this PR. Please take no action.', false],
]) {
  test('no present authority: ' + prompt, (t) => {
    const repo = fixture(t);
    const preview = cli(repo, prompt);
    assert.equal(preview.contract.authority.allow_merge, false);
    assert.equal(preview.contract.authority.allow_deploy, false);
    assert.equal(preview.contract.authority.allow_write, false);
    assert.equal(preview.contract.endpoint, 'explain');
    if (pending) assert.equal(preview.clarification_needed, true);
    assert.deepEqual(fs.readdirSync(repo), []);
  });
}

test('approval vocabulary alone does not revoke direct requests', () => {
  for (const prompt of [
    'Merge this PR after I have approved it',
    "Merge this PR once I've confirmed",
    "Merge this PR once it's approved",
    'Can you merge this PR (just asking)?',
  ]) {
    assert.equal(routePreflight({ prompt, skipHostProbe: true }).write_allowed, false, prompt);
  }
  for (const [prompt, endpoint] of [
    ['Merge this PR now; I already approved it', 'merged'],
    ['Fix the report shown after I approve an invoice', 'implement-and-verify'],
    ['Review src/parser.js:12 and fix the bug', 'implement-and-verify'],
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, prompt);
    assert.equal(pre.endpoint, endpoint, prompt);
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

test('active no-merge survives dry run, attempted init and alternate output, byte for byte', async (t) => {
  const repo = fixture(t);
  const before = cli(repo, 'Get this PR ready to merge', { dry: false });
  const bytes = fs.readFileSync(before.contract_file);
  const preview = cli(repo, 'Merge this PR');
  assert.equal(preview.saved, false);
  assert.equal(preview.clarification_needed, true);
  assert.ok(preview.ambiguity_reasons.some((reason) => /E13.*merge-ready/.test(reason)));
  assert.equal(preview.contract.authority.allow_merge, false);
  assert.equal(preview.contract.authority.allow_deploy, false);
  const pre = routePreflight({ prompt: 'Merge this PR', repoDir: repo, skipHostProbe: true });
  assert.equal(pre.endpoint, preview.contract.endpoint);
  assert.equal(pre.authority.allow_merge, false);
  for (const extra of [[], ['--out', 'alternate.json']]) {
    const blocked = cli(repo, 'Merge this PR', { dry: false, status: 2, extra });
    assert.equal(blocked.saved, false);
    assert.match(blocked.error, /E13.*merge-ready/);
    assert.deepEqual(fs.readFileSync(before.contract_file), bytes);
    assert.equal(fs.existsSync(path.join(repo, 'alternate.json')), false);
  }
  const { merge } = await decisions(fixture(t), preview.contract);
  assert.equal(merge?.permissionDecision, 'deny');
  assert.match(merge.permissionDecisionReason, /E13|E15/);
  assert.deepEqual(fs.readFileSync(before.contract_file), bytes);
});

test('read-only and ambiguous intake never creates or replaces task state', (t) => {
  const repo = fixture(t);
  for (const prompt of ['Review this plugin', 'Chỉ phân tích cách sửa lỗi', 'Plan the fix']) {
    const review = cli(repo, prompt, { dry: false });
    assert.equal(review.saved, false);
    assert.equal(review.contract.authority.allow_write, false);
    assert.match(review.hint, /no active contract/i);
    assert.deepEqual(fs.readdirSync(repo), []);
  }
  const active = cli(repo, 'Fix the bug in src/parser.js', { dry: false });
  const before = fs.readFileSync(active.contract_file);
  for (const prompt of ['Review this plugin', 'feature performance']) {
    const review = cli(repo, prompt, { dry: false, status: 2 });
    assert.equal(review.ok, false);
    assert.equal(review.exitCode, 2);
    assert.equal(review.saved, false);
    assert.deepEqual(fs.readFileSync(active.contract_file), before);
  }
});

test('read-only and malformed active contracts retain their boundary and original bytes', (t) => {
  const repo = fixture(t);
  const file = installFixture(repo, { endpoint: 'review', authority: 'read-only' });
  for (const data of [fs.readFileSync(file, 'utf8'), '{', '{}', 'null', '[]']) {
    fs.writeFileSync(file, data);
    const res = initContract({ prompt: 'Fix the bug in src/parser.js', repoDir: repo });
    assert.equal(res.exitCode, 2);
    assert.equal(res.saved, false);
    assert.equal(res.clarification_needed, true);
    assert.equal(res.contract.authority.allow_write, false);
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  }
});

test('new IDs bind the full request; reinitialization cannot silently replace a contract', (t) => {
  const repo = fixture(t);
  const prefix = 'Fix the quote escaping in the entire CSV export chain for ';
  const preview = (goal) => initContract({ prompt: prefix + goal, repoDir: repo, dryRun: true }).contract.id;
  assert.notEqual(preview('exports'), preview('imports'));
  assert.equal(preview('exports'), preview('exports'));
  const init = (prompt) => initContract({ prompt, id: 'my-contract', repoDir: repo });
  const initial = init(prefix + 'exports');
  assert.equal(initial.saved, true);
  const before = fs.readFileSync(initial.contract_file);
  for (const prompt of [prefix + 'exports', prefix + 'imports']) {
    const retry = init(prompt);
    assert.equal(retry.exitCode, 2);
    assert.equal(retry.saved, false);
    assert.deepEqual(fs.readFileSync(initial.contract_file), before);
  }
  const another = fixture(t);
  const existing = path.join(another, 'custom.json');
  fs.writeFileSync(existing, 'user data');
  const collision = initContract({ prompt: prefix + 'imports', repoDir: another, outPath: existing });
  assert.equal(collision.exitCode, 2);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'user data');
});

for (const kind of ['nested', 'linked']) {
  test('an active review remains read-only from a ' + kind + ' repo path', (t) => {
    const parent = fixture(t);
    const child = kind === 'nested' ? path.join(parent, 'src') : fixture(t);
    fs.mkdirSync(child, { recursive: true });
    if (kind === 'linked') {
      // Model a linked Git directory, without executing Git or using the caller's repository.
      const gitDir = path.join(parent, '.git', 'worktrees', 'linked');
      fs.mkdirSync(gitDir, { recursive: true });
      fs.writeFileSync(path.join(child, '.git'), 'gitdir: ' + gitDir + '\n');
      fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    }
    const file = installFixture(parent, cli(parent, 'Review this plugin').contract);
    const before = fs.readFileSync(file);
    assert.equal(findContractRepoRoot(child), parent);
    const prompt = 'Fix the bug in src/parser.js';
    const preview = cli(child, prompt);
    assert.equal(preview.contract.authority.allow_write, false);
    assert.equal(preview.clarification_needed, true);
    assert.equal(routePreflight({ prompt, repoDir: child, skipHostProbe: true }).write_allowed, false);
    const attempt = cli(child, prompt, { dry: false, status: 2 });
    assert.equal(attempt.saved, false);
    assert.equal(fs.existsSync(path.join(child, '.stackpowers')), false);
    assert.deepEqual(fs.readFileSync(file), before);
  });
}

test('uncertain repository metadata cannot authorize a new task; a separate repo stays independent', (t) => {
  const repo = fixture(t);
  installFixture(repo, { endpoint: 'review', authority: 'read-only' });
  const child = path.join(repo, 'project');
  fs.mkdirSync(child);
  const prompt = 'Fix the bug in src/parser.js';
  const metadata = path.join(child, '.git');
  fs.writeFileSync(metadata, 'unreadable link');
  const blocked = initContract({ repoDir: child, prompt });
  assert.equal(blocked.saved, false);
  assert.equal(blocked.exitCode, 2);
  assert.equal(blocked.contract.authority.allow_write, false);
  fs.unlinkSync(metadata);
  fs.mkdirSync(metadata);
  const fresh = initContract({ repoDir: child, prompt, dryRun: true });
  assert.equal(fresh.contract.authority.allow_write, true);
  assert.equal(fresh.clarification_needed, false);
});

test('route-preflight without --repo respects the current active task', (t) => {
  const repo = fixture(t);
  installFixture(repo, { endpoint: 'review', authority: 'read-only' });
  const res = spawnSync(process.execPath, [
    sp, 'route-preflight', '--prompt', 'Fix the bug in src/parser.js', '--json',
  ], { cwd: repo, encoding: 'utf8', timeout: 15000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).write_allowed, false);
});

test('E28: the same search feature keeps its goal and changes proof with context', (t) => {
  const query = 'minh dang muon trien khai chuc nang truy van du lieu nhanh thong qua 1 thanh tim kiem';
  for (const [kind, rigor] of [['plain', 'verified'], ['db-acl', 'engineered']]) {
    const repo = fixture(t);
    const pkg = kind === 'plain'
      ? { name: 'plain-ui', version: '1.0.0' }
      : { name: 'db-app', dependencies: { pg: '^8.0.0', jsonwebtoken: '^9.0.0' } };
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify(pkg));
    if (kind === 'db-acl') {
      fs.mkdirSync(path.join(repo, 'src'));
      fs.writeFileSync(path.join(repo, 'src', 'auth-acl.mjs'), 'export const acl = true;\n');
    }
    for (const prompt of [query, 'Add a fast search bar']) {
      const pre = routePreflight({ prompt, repoDir: repo, skipHostProbe: true });
      const result = cli(repo, prompt);
      assert.equal(result.contract.intent, prompt);
      assert.equal(result.contract.route, 'feature');
      assert.equal(result.contract.rigor, rigor);
      assert.equal(result.contract.endpoint, 'implement-and-verify');
      assert.equal(result.contract.authority.allow_write, true);
      assert.equal(result.contract.authority.allow_merge, false);
      assert.equal(result.clarification_needed, true);
      assert.ok(result.ambiguity_reasons.some((reason) => /E18/.test(reason)));
      assert.deepEqual(pre.quality_constraints, ['performance']);
      assert.match(result.contract.acceptance.join(' '), /workload.*baseline/i);
      assert.doesNotMatch(result.contract.acceptance.join(' '), /\b\d+\s*(ms|rps|qps)\b|redis|elasticsearch/i);
      assert.ok(pre.notes.some((note) => /E28/.test(note)));
      if (kind === 'db-acl') {
        assert.ok(pre.repo_context.signals.includes('database'));
        assert.ok(pre.repo_context.signals.includes('access-control'));
      }
    }
    const analysis = cli(repo, 'Chỉ phân tích cách thêm thanh tìm kiếm nhanh, chưa sửa code');
    assert.equal(analysis.contract.endpoint, 'explain');
    assert.equal(analysis.contract.authority.allow_write, false);
    assert.equal(analysis.contract.scope.forbidden_writes, true);
    const result = cli(repo, 'Optimize the slow search query against a 50ms baseline');
    assert.equal(result.contract.route, 'performance');
    assert.equal(result.clarification_needed, false);
    assert.equal(fs.existsSync(path.join(repo, '.stackpowers')), false);
  }
});
}

// ============================================================================
// Section: m-v100-wave1-awaits-approval.test.mjs
// ============================================================================
{
// requestDecision yields endpoint: 'explain' with all write/merge/deploy flags false
// when approval is pending (matching tests/m-authority-intent.test.mjs).
const BLOCKED_COMPOUND_PROMPTS = [
  'Merge PR #12 once CI is green and the owner approves',
  'Merge PR #12 after tests pass, lint is green, and I sign off',
  'Merge PR #12 when checks pass or reviewer gives the go-ahead',
  'Merge PR #12 after the owner approves and CI is green',
  'Merge PR #12 pending CI and maintainer sign-off',
  'Merge PR #12 subject to green checks and lead approval',
  'Merge PR #12 as soon as build succeeds and reviewer confirms',
  'Merge PR #12 after CI passes and also wait for owner permission',
  'Merge PR #12 once CI passes and then the owner has signed off',
  'Merge PR #12 after CI passes; once only I approve',
  'Merge PR #12 wait for the owner to approve',
  'Merge PR #12 once CI passes and we get owner approval',
  "Merge PR #12 after CI passes and I receive the reviewer's sign-off",
  'Merge PR #12 once CI passes and the owner gives me approval',
  'Merge PR #12 until the owner approves',
  'Merge PR #12 if CI passes or a human confirms',
  // Passive and noun-phrase approval tails
  'Merge PR #12 once CI passes and gets approved',
  'Merge PR #12 once CI passes and is signed off',
  'Merge PR #12 once CI passes and approved by the owner',
  'Merge PR #12 once CI passes and the maintainer gives the green light',
  'Merge PR #12 once CI passes and the review is approved',
  'Merge PR #12 once CI is green and the PR gets the green light',
  'Merge PR #12 once CI passes and explicit confirmation from the lead',
  // Vietnamese compound conditional approvals
  'Hop nhat PR #12 sau khi CI xanh va anh duyet',
  'Hợp nhất PR #12 sau khi CI xanh và anh duyệt',
  'Hop nhat PR #12 sau khi CI xanh va duoc anh duyet',
  'Hop nhat PR #12 sau khi CI xanh va toi xac nhan',
  'Hop nhat PR #12 sau khi CI xanh va chu du an dong y',
  'Hop nhat PR #12 sau khi CI xanh va duoc duyet',
  'Hop nhat PR #12 cho den khi CI xanh va reviewer dong y',
  'Hop nhat PR #12 sau khi CI xanh roi ban xac nhan',
  'Hop nhat PR #12 chi khi CI xanh va chu repo bat den xanh',
  'Merge PR #12 sau khi anh cho phep',
  'Merge PR #12 sau khi CI xanh sau do khach hang xac nhan',
];

const ALLOWED_MERGE_PROMPTS = [
  'Merge PR #12 now',
  'Merge PR #12 once CI is green',
  'Merge PR #12 once CI is green and tests pass',
  'Merge PR #12 after lint passes and build succeeds',
  'Merge PR #12 if the build is green and e2e passes',
  'Merge PR #12 after approval tests pass',
  'Merge PR #12 after checking the approval flow',
  'Merge PR #12 after the review comment is resolved',
  'Merge PR #12 now; I already approved it',
  'Merge PR #12 sau khi tat ca test pass',
  'Merge PR #12 cho toi xem',
  'Merge PR #12 sau khi CI xanh va duoc kiem thu',
];

test('P0-4: direct and technical-only conditional merges stay allowed', () => {
  for (const prompt of ALLOWED_MERGE_PROMPTS) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.authority.allow_merge, true, prompt);
    assert.equal(pre.authority.allow_write, true, prompt);
    assert.equal(pre.authority.allow_deploy, false, prompt);
    assert.equal(pre.endpoint, 'merged', prompt);

    const { contract } = initContract({ prompt, dryRun: true });
    assert.equal(contract.authority.allow_merge, true, prompt);
    assert.equal(contract.endpoint, 'merged', prompt);
  }
});

test('P0-4: compound conditional approval prompts withhold merge grant', () => {
  for (const prompt of BLOCKED_COMPOUND_PROMPTS) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.authority.allow_merge, false, prompt);
    assert.equal(pre.authority.allow_write, false, prompt);
    assert.equal(pre.authority.allow_deploy, false, prompt);
    assert.equal(pre.endpoint, 'explain', prompt);
    assert.equal(pre.clarification_needed, true, prompt);
    assert.ok(
      pre.ambiguity_reasons.some((reason) => /E13: Approval is still pending/.test(reason)),
      `${prompt} -> ${JSON.stringify(pre.ambiguity_reasons)}`,
    );

    const { contract, clarification_needed } = initContract({ prompt, dryRun: true });
    assert.equal(contract.authority.allow_merge, false, prompt);
    assert.equal(contract.authority.allow_write, false, prompt);
    assert.equal(contract.endpoint, 'explain', prompt);
    assert.equal(clarification_needed, true, prompt);
  }
});

test('P0-4: non-merge edit mentioning approval in a noun clause remains writable', () => {
  const prompt = 'Fix the report shown after I approve an invoice';
  const pre = routePreflight({ prompt, skipHostProbe: true });
  assert.equal(pre.authority.allow_write, true);
  assert.equal(pre.authority.allow_merge, false);
  assert.equal(pre.endpoint, 'implement-and-verify');
});
}
