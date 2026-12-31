import test from 'node:test';
import assert from 'node:assert/strict';
import { initContract } from '../tools/lib/contract/init.mjs';
import { routePreflight } from '../tools/lib/trigger/preflight.mjs';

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
