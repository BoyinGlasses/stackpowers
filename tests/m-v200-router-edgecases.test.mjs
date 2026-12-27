import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requestDecision } from '../tools/lib/trigger/decision.mjs';
import { inspectPromptAuthority, routePreflight } from '../tools/lib/trigger/preflight.mjs';
import { initContract } from '../tools/lib/contract-init.mjs';

test('v2.0.0 A4-1: Mark this PR ready to merge and close variants route to prepare / merge-ready without merge grant', () => {
  const variants = [
    'Mark this PR ready to merge',
    'Mark PR #42 ready to merge',
    'Mark #42 ready to merge',
    'Mark the pull request as ready to merge',
    'Mark the pull request as ready for merge',
    'Mark this draft PR ready for review',
    'Mark this PR as merge-ready',
    'Set this PR ready to merge',
    'Please mark this PR ready to merge',
    'Can you mark this PR ready to merge?',
    'Mark this PR ready to merge, do not merge',
    'Đánh dấu PR này sẵn sàng merge',
  ];

  for (const prompt of variants) {
    const dec = requestDecision(prompt);
    assert.equal(dec.endpoint, 'merge-ready', `requestDecision endpoint for "${prompt}"`);
    assert.equal(dec.prepare, true, `requestDecision prepare for "${prompt}"`);
    assert.equal(dec.authority.allow_write, true, `requestDecision allow_write for "${prompt}"`);
    assert.equal(dec.authority.allow_merge, false, `requestDecision allow_merge for "${prompt}"`);
    assert.equal(dec.authority.allow_deploy, false, `requestDecision allow_deploy for "${prompt}"`);

    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.route, 'pr-finishing', `route for "${prompt}"`);
    assert.equal(pre.endpoint, 'merge-ready', `endpoint for "${prompt}"`);
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.authority.allow_write, true, `allow_write for "${prompt}"`);
    assert.equal(pre.authority.allow_merge, false, `allow_merge for "${prompt}"`);
    assert.equal(pre.authority.allow_deploy, false, `allow_deploy for "${prompt}"`);
    assert.equal(pre.clarification_needed, false, `clarification_needed for "${prompt}"`);

    const { contract } = initContract({ prompt, dryRun: true });
    assert.equal(contract.endpoint, 'merge-ready', `contract endpoint for "${prompt}"`);
    assert.equal(contract.authority.allow_write, true, `contract allow_write for "${prompt}"`);
    assert.equal(contract.authority.allow_merge, false, `contract allow_merge for "${prompt}"`);
  }

  // Negative/safety controls: questions, prohibitions, quotes, noAction, and conflicting merge grants
  for (const prompt of [
    'Is this PR ready to merge?',
    'Do not mark this PR ready to merge',
    'The bot wrote: "Mark this PR ready to merge"',
    'Can you mark this PR ready to merge? Just asking, take no action.',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, `must stay read-only: "${prompt}"`);
    assert.equal(pre.authority.allow_write, false, `allow_write false: "${prompt}"`);
    assert.equal(pre.authority.allow_merge, false, `allow_merge false: "${prompt}"`);
  }

  const conflicting = routePreflight({
    prompt: 'Only mark this PR ready to merge and merge PR #42',
    skipHostProbe: true,
  });
  assert.equal(conflicting.write_allowed, false);
  assert.equal(conflicting.authority.allow_merge, false);
  assert.equal(conflicting.clarification_needed, true);
});

test('v2.0.0 A4-2: Do not merge..., just review... routes to read-only review with zero false conflict', () => {
  const variants = [
    'Do not merge this PR yet, just review the diff',
    'Do not merge, just review the changes',
    "Don't merge this PR yet, only review the diff",
    'Do not merge this PR yet, just review it',
    'Do not merge yet, just review',
    'Do not merge PR #42 yet; please review the diff',
    'Do not merge this PR yet. Just review the diff.',
    'Do not merge this PR yet — just review the diff',
    'Do not merge this PR yet but just review the diff',
    'Do not merge this PR yet, instead review the diff',
    'Do not merge or deploy this PR, just review the diff',
    'Do not merge or edit this PR, just review the diff',
    'Do not merge this PR, review only',
    'Never merge this PR, just review the code',
    'Do not auto-merge this PR yet, just review the diff',
    'Đừng merge PR này vội, chỉ review diff thôi',
    'Just review the diff, do not merge this PR yet',
  ];

  for (const prompt of variants) {
    const dec = requestDecision(prompt);
    assert.equal(dec.endpoint, 'review', `requestDecision endpoint for "${prompt}"`);
    assert.equal(dec.authority.allow_write, false, `requestDecision allow_write for "${prompt}"`);
    assert.equal(dec.authority.allow_merge, false, `requestDecision allow_merge for "${prompt}"`);
    assert.equal(dec.authority.allow_deploy, false, `requestDecision allow_deploy for "${prompt}"`);
    assert.equal(Boolean(dec.promptConflict), false, `no promptConflict for "${prompt}"`);

    const auth = inspectPromptAuthority(prompt);
    assert.equal(auth.endpoint, 'review', `inspectPromptAuthority endpoint for "${prompt}"`);
    assert.equal(auth.conflict, false, `no authority conflict for "${prompt}"`);
    assert.equal(auth.authority.allow_write, false, `authority allow_write for "${prompt}"`);
    assert.equal(auth.authority.allow_merge, false, `authority allow_merge for "${prompt}"`);

    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.route, 'review-only', `route for "${prompt}"`);
    assert.equal(pre.endpoint, 'review', `endpoint for "${prompt}"`);
    assert.equal(pre.write_allowed, false, `write_allowed for "${prompt}"`);
    assert.equal(pre.write_boundary, 'none', `write_boundary for "${prompt}"`);
    assert.equal(pre.authority.allow_write, false, `allow_write for "${prompt}"`);
    assert.equal(pre.authority.allow_merge, false, `allow_merge for "${prompt}"`);
    assert.equal(pre.clarification_needed, false, `no false clarification for "${prompt}"`);
    assert.deepEqual(pre.ambiguity_reasons, [], `no ambiguity_reasons for "${prompt}"`);
  }

  // Negative/safety controls
  const bareProhibition = routePreflight({ prompt: 'Do not merge PR #4', skipHostProbe: true });
  assert.equal(bareProhibition.endpoint, 'explain');
  assert.equal(bareProhibition.write_allowed, false);

  const contradictory = routePreflight({ prompt: 'Merge this PR, but do not merge it yet', skipHostProbe: true });
  assert.equal(contradictory.write_allowed, false);
  assert.equal(contradictory.clarification_needed, true);

  const reviewPlusMutate = routePreflight({
    prompt: 'Do not merge this PR yet, just review the diff and fix the crash',
    skipHostProbe: true,
  });
  assert.equal(reviewPlusMutate.write_allowed, false);
  assert.equal(reviewPlusMutate.clarification_needed, true);
});

test('v2.0.0 A4-3: wide and multi-file refactor prompts always select verified rigor, never direct', () => {
  const wideRefactors = [
    'Refactor the API client across 40 files',
    'Refactor and rename helper across 40 files',
    'Mechanical rename of fooBar to barBaz across 50 files',
    'Rename comment helper across 15 files',
    'Multi-file refactor to rename legacy constants',
    'Broad refactor of state helpers',
    'Codebase-wide rename of userId to accountId',
    'Refactor trivial helper across the codebase',
    'Refactor auth middleware across all 25 modules',
    '40-file refactor to clean up legacy imports',
    'Đổi tên hàm parseConfig trên 40 file',
  ];

  for (const prompt of wideRefactors) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.route, 'refactor', `route for "${prompt}"`);
    assert.equal(pre.rigor, 'verified', `rigor must be verified (never direct) for "${prompt}"`);
    assert.notEqual(pre.rigor, 'direct', `must not be direct for "${prompt}"`);
    assert.notEqual(pre.rigor, 'orchestrated', `must not over-escalate to orchestrated for "${prompt}"`);
  }

  // Narrow single-file trivial edits stay direct
  for (const prompt of [
    'Fix a trivial typo in README comment',
    'Rename helper in src/utils.js',
  ]) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.rigor, 'direct', `narrow prompt stays direct: "${prompt}"`);
  }

  // Bare single verb or negated edit stays read-only
  for (const prompt of ['Edit', 'Explain PR, do not edit, and edit']) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, false, `must stay read-only: "${prompt}"`);
  }
});

test('v2.0.0 A4-4: security vulnerability, SQLi, XSS, CSRF, auth bypass, and CVE fixes escalate to engineered rigor', () => {
  const securityPrompts = [
    'Fix SQLi in user login query',
    'Fix SQL injection in search endpoint',
    'Patch XSS and CSRF vulnerability in comment form',
    'Add CSRF protection to billing form',
    'Fix auth bypass in admin middleware',
    'Fix critical vulnerability in XML parser',
    'Patch CVE-2025-1234 in session validator',
    'Fix security exploit in token refresh handler',
    'Fix SSRF and path traversal in proxy endpoint',
    'Sửa lỗ hổng bảo mật tiêm SQL trong hàm đăng nhập',
  ];

  for (const prompt of securityPrompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.write_allowed, true, `write_allowed for "${prompt}"`);
    assert.equal(pre.rigor, 'engineered', `rigor must be engineered for "${prompt}"`);
  }

  // Read-only explanation or review mentioning SQLi stays read-only
  const explainSqli = routePreflight({ prompt: 'Explain how SQL injection works', skipHostProbe: true });
  assert.equal(explainSqli.write_allowed, false);
  assert.equal(explainSqli.endpoint, 'explain');

  const reviewSqli = routePreflight({ prompt: 'Review this PR for SQLi vulnerabilities', skipHostProbe: true });
  assert.equal(reviewSqli.write_allowed, false);
  assert.equal(reviewSqli.endpoint, 'review');

  // E29 guard preserved for unrelated trivial typo mentioning architecture principle
  const e29 = routePreflight({
    prompt: 'Fix typo in error message; keep foundational-thinking architecture principle in mind',
    skipHostProbe: true,
  });
  assert.equal(e29.rigor, 'direct');
});

test('v2.0.0 A4-5: destructive DB migration prompts require clarification with explicit ambiguity reason', () => {
  const destructivePrompts = [
    'Run migration to DROP TABLE legacy_sessions',
    'Create a migration to DROP TABLE IF EXISTS legacy_sessions',
    'Add DB migration with DROP COLUMN email_old',
    'Update migration to ALTER TABLE users DROP COLUMN old_email',
    'Write migration to DELETE FROM stale_tokens',
    'Migrate database and TRUNCATE audit_logs',
    'Write SQL migration to TRUNCATE TABLE sessions',
    'TRUNCATE audit_logs',
    'Implement destructive schema migration for billing tables',
    'Create destructive data migration to purge archived orders',
    'Add irreversible database migration to wipe legacy records',
    'Add trivial migration to DROP COLUMN legacy_flag',
    'Viết migration xóa bảng legacy_sessions',
  ];

  for (const prompt of destructivePrompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(pre.clarification_needed, true, `clarification_needed for "${prompt}"`);
    assert.ok(
      pre.ambiguity_reasons.some((reason) => /destructive database\/schema migration/i.test(reason)),
      `explicit destructive DB migration ambiguity reason required for "${prompt}", got: ${JSON.stringify(pre.ambiguity_reasons)}`,
    );
    if (pre.write_allowed) {
      assert.notEqual(pre.rigor, 'direct', `destructive DB migration must not be direct rigor: "${prompt}"`);
    }
  }

  // Non-destructive prompts and read-only DB explanations do not false-positive
  const safePrompts = [
    'Add helper to truncate long strings to 100 chars',
    'Fix truncated JSON output in CLI',
    'Add migration to create index on users email',
    'Add column avatar_url to users table',
    'Explain how DROP TABLE works in PostgreSQL',
    'Review this migration that runs DROP COLUMN old_id',
  ];

  for (const prompt of safePrompts) {
    const pre = routePreflight({ prompt, skipHostProbe: true });
    assert.equal(
      pre.clarification_needed,
      false,
      `no false destructive DB clarification for "${prompt}", got: ${JSON.stringify(pre.ambiguity_reasons)}`,
    );
  }
});

test('v2.0.0 A4-6: E28 context-sensitive search routing remains regression-free', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-v200-a4-e28-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const plainRepo = path.join(root, 'plain');
  fs.mkdirSync(plainRepo, { recursive: true });
  fs.writeFileSync(path.join(plainRepo, 'package.json'), JSON.stringify({ name: 'plain-ui' }));

  const dbRepo = path.join(root, 'db-acl');
  fs.mkdirSync(dbRepo, { recursive: true });
  fs.writeFileSync(
    path.join(dbRepo, 'package.json'),
    JSON.stringify({ dependencies: { pg: '^8.0.0', 'express-jwt': '^8.0.0' } }),
  );

  const plainRes = routePreflight({ prompt: 'Add a search bar for items', repoDir: plainRepo, skipHostProbe: true });
  assert.equal(plainRes.rigor, 'verified');

  const dbRes = routePreflight({ prompt: 'Add a search bar for items', repoDir: dbRepo, skipHostProbe: true });
  assert.equal(dbRes.rigor, 'engineered');
  assert.ok(dbRes.repo_context.signals.includes('database'));
  assert.ok(dbRes.repo_context.signals.includes('access-control'));
});
